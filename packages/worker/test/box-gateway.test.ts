import { env } from 'cloudflare:test'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
	authBox,
	handleBoxArtifact,
	handleBoxComplete,
	handleBoxHeartbeat,
	handleBoxInferenceAuth,
	handleBoxInferenceAuthUpdate,
	handleBoxPoll,
	handleBoxReport,
	handleBoxSessionLease,
	listAgentArtifacts,
	sha256Hex,
} from '../src/channels/box-gateway.ts'
import { handleFleetReaper } from '../src/cron/fleet-reaper.ts'
import {
	createCloudAgent,
	getBox,
	getCloudAgent,
	registerBox,
	updateBox,
	updateCloudAgent,
} from '../src/lib/fleet-store.ts'
import { getSecret, putSecret } from '../src/lib/secrets-store.ts'
import { enqueueTask, listTasks } from '../src/lib/task-store.ts'
import {
	clearFleet,
	clearSecrets,
	clearTasks,
	clearWebSessions,
	setupFleetSchema,
	setupSecretsSchema,
	setupTasksSchema,
	setupWebSessionSchema,
} from './setup-d1.ts'

const SECRET = 'test-secret'
const AGENT_ID = 'ca_boxtest'
const QUEUE = `agent:${AGENT_ID}`

function req(path: string, body: unknown = {}, token = `box-1.${SECRET}`): Request {
	return new Request(`https://fermi.test${path}`, {
		method: 'POST',
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		body: JSON.stringify(body),
	})
}

async function seedBoxAndAgent(extraPayload: Record<string, unknown> = {}) {
	await registerBox(env.FERMI_DB, {
		boxId: 'box-1',
		provider: 'aws',
		meta: {
			agent_id: AGENT_ID,
			instance_type: 't3.small',
			token_hash: await sha256Hex(SECRET),
		},
	})
	const task = await enqueueTask(env.FERMI_DB, {
		channel: 'cloud',
		sender: `cloud_agent:${AGENT_ID}`,
		chatId: 'cloud',
		payload: JSON.stringify({ prompt: 'do it', proof_contract: 'show it', ...extraPayload }),
		queue: QUEUE,
	})
	await createCloudAgent(env.FERMI_DB, {
		id: AGENT_ID,
		queue: QUEUE,
		prompt: 'do it',
		proofContract: 'show it',
		taskId: task.id,
	})
	return task
}

describe('box gateway', () => {
	beforeAll(async () => {
		await setupFleetSchema()
		await setupTasksSchema()
		await setupWebSessionSchema()
	})

	beforeEach(async () => {
		await clearFleet()
		await clearTasks()
		await clearWebSessions()
	})

	it('rejects missing, malformed, and wrong-secret tokens', async () => {
		await seedBoxAndAgent()
		const noAuth = new Request('https://fermi.test/box/poll', { method: 'POST', body: '{}' })
		expect((await handleBoxPoll(noAuth, env)).status).toBe(401)
		expect((await handleBoxPoll(req('/box/poll', {}, 'garbage'), env)).status).toBe(401)
		expect((await handleBoxPoll(req('/box/poll', {}, 'box-1.wrong'), env)).status).toBe(401)
	})

	it('authBox gates the MCP mount: valid token passes, revoked box does not', async () => {
		await seedBoxAndAgent()
		expect(await authBox(req('/box/mcp'), env)).not.toBeNull()
		expect(await authBox(req('/box/mcp', {}, 'box-1.wrong'), env)).toBeNull()
		await updateBox(env.FERMI_DB, 'box-1', { status: 'destroyed', destroyedAt: Date.now() })
		expect(await authBox(req('/box/mcp'), env)).toBeNull()
	})

	it('destroying the box revokes its token', async () => {
		await seedBoxAndAgent()
		expect((await handleBoxHeartbeat(req('/box/heartbeat'), env)).status).toBe(200)
		await updateBox(env.FERMI_DB, 'box-1', { status: 'destroyed', destroyedAt: Date.now() })
		expect((await handleBoxHeartbeat(req('/box/heartbeat'), env)).status).toBe(401)
	})

	it('poll leases the work task, flips the agent to running, and delivers control exactly once', async () => {
		const task = await seedBoxAndAgent()
		await enqueueTask(env.FERMI_DB, {
			channel: 'cloud',
			sender: `followup:${AGENT_ID}`,
			chatId: 'cloud',
			payload: JSON.stringify({ type: 'followup', message: 'also check dark mode' }),
			queue: `${QUEUE}:ctl`,
		})

		const first = (await (await handleBoxPoll(req('/box/poll'), env)).json()) as {
			task: { id: string } | null
			control: { message: string }[]
		}
		expect(first.task?.id).toBe(task.id)
		expect(first.control).toEqual([{ type: 'followup', message: 'also check dark mode' }])
		expect((await getCloudAgent(env.FERMI_DB, AGENT_ID))?.status).toBe('running')

		// A re-poll from the same box (runner restarted mid-task, #42/#7) hands the
		// held task back as a resume instead of leaving the box idle until TTL.
		const second = (await (await handleBoxPoll(req('/box/poll'), env)).json()) as {
			task: { id: string } | null
			resumed: boolean
			control: unknown[]
		}
		expect(second.task?.id).toBe(task.id)
		expect(second.resumed).toBe(true)
		expect(second.control).toEqual([])
		expect(first.resumed).toBe(false)
	})

	it("a stranger box never receives another box's held task", async () => {
		await seedBoxAndAgent()
		await registerBox(env.FERMI_DB, {
			boxId: 'box-2',
			meta: { agent_id: AGENT_ID, token_hash: await sha256Hex('other-secret') },
		})
		await handleBoxPoll(req('/box/poll'), env)
		const other = (await (
			await handleBoxPoll(req('/box/poll', {}, 'box-2.other-secret'), env)
		).json()) as { task: unknown; resumed: boolean }
		expect(other.task).toBeNull()
		expect(other.resumed).toBe(false)
	})

	it('progress notes stamp last_working_event_at; a resume announcement counts a restart (#42)', async () => {
		await seedBoxAndAgent()
		await handleBoxPoll(req('/box/poll'), env)
		await handleBoxReport(req('/box/report', { note: 'runner up, route=claude' }), env)
		let agent = await getCloudAgent(env.FERMI_DB, AGENT_ID)
		expect(agent?.last_working_event_at).toBeNull()
		expect(agent?.status).toBe('running') // fresh boot: nothing to fail

		await handleBoxReport(req('/box/report', { note: 'working: turns=12, last tool=Bash' }), env)
		agent = await getCloudAgent(env.FERMI_DB, AGENT_ID)
		expect(agent?.last_working_event_at).toBeTypeOf('number')

		await handleBoxReport(req('/box/report', { note: 'runner restarted; resuming t1' }), env)
		agent = await getCloudAgent(env.FERMI_DB, AGENT_ID)
		expect(agent).toMatchObject({ status: 'running', restart_count: 1, exit_reason: null })
	})

	it('a fresh-boot "runner up" after progress fails the agent and its task as runner_restarted (#42)', async () => {
		const task = await seedBoxAndAgent()
		await handleBoxPoll(req('/box/poll'), env)
		await handleBoxReport(req('/box/report', { note: 'working: turns=60, last tool=Bash' }), env)

		const res = (await (
			await handleBoxReport(req('/box/report', { note: 'runner up, route=claude' }), env)
		).json()) as { agent_failed?: boolean }
		expect(res.agent_failed).toBe(true)
		const agent = await getCloudAgent(env.FERMI_DB, AGENT_ID)
		expect(agent).toMatchObject({
			status: 'failed',
			exit_reason: 'runner_restarted',
			restart_count: 1,
		})
		const [row] = await listTasks(env.FERMI_DB, { queue: QUEUE })
		expect(row.id).toBe(task.id)
		expect(row).toMatchObject({ status: 'failed', result: 'runner_restarted' })
		expect((await getBox(env.FERMI_DB, 'box-1'))?.status).toBe('offline')
		// The announcement itself is still logged.
		const events = await listTasks(env.FERMI_DB, { queue: `${QUEUE}:events` })
		expect(events.map((e) => e.payload)).toContain('runner up, route=claude')
	})

	it('completing the main task finishes the agent; a stranger box cannot complete it', async () => {
		const task = await seedBoxAndAgent()
		await registerBox(env.FERMI_DB, {
			boxId: 'box-2',
			meta: { agent_id: 'ca_other', token_hash: await sha256Hex('other-secret') },
		})
		await handleBoxPoll(req('/box/poll'), env)

		const stranger = await handleBoxComplete(
			req('/box/complete', { task_id: task.id, result: 'hijack' }, 'box-2.other-secret'),
			env,
		)
		expect(stranger.status).toBe(409)

		const done = await handleBoxComplete(
			req('/box/complete', { task_id: task.id, status: 'done', result: 'proof attached' }),
			env,
		)
		expect(done.status).toBe(200)
		const agent = await getCloudAgent(env.FERMI_DB, AGENT_ID)
		expect(agent).toMatchObject({ status: 'done', exit_reason: 'completed' })
		// Completion flips the box off "online" immediately (runner is powering
		// off); the reaper finalizes offline -> destroyed after EC2 confirms.
		const box = await getBox(env.FERMI_DB, 'box-1')
		expect(box?.status).toBe('offline')
	})

	it('inference spend goes to inference_usd telemetry, never the AWS budget (cost_usd)', async () => {
		const task = await seedBoxAndAgent()
		await handleBoxPoll(req('/box/poll'), env)
		const res = await handleBoxComplete(
			req('/box/complete', {
				task_id: task.id,
				status: 'done',
				result: 'ok',
				inference_cost_usd: 5,
			}),
			env,
		)
		expect(res.status).toBe(200)
		const agent = await getCloudAgent(env.FERMI_DB, AGENT_ID)
		expect(agent?.inference_usd).toBe(5)
		// cost_usd = EC2 wall-clock only; this run lasted milliseconds.
		expect(agent?.cost_usd ?? 0).toBeLessThan(0.01)
	})

	it('report transitions status and records the artifacts prefix', async () => {
		await seedBoxAndAgent()
		await handleBoxReport(
			req('/box/report', { status: 'waiting_human', artifacts_prefix: 'artifacts/ca_boxtest/' }),
			env,
		)
		const agent = await getCloudAgent(env.FERMI_DB, AGENT_ID)
		expect(agent).toMatchObject({
			status: 'waiting_human',
			artifacts_prefix: 'artifacts/ca_boxtest/',
		})
	})

	it('report notes become a readable events log', async () => {
		await seedBoxAndAgent()
		await handleBoxReport(req('/box/report', { note: 'cloned repo, starting tests' }), env)
		await handleBoxReport(req('/box/report', { note: 'tests green, capturing proof' }), env)
		const events = await listTasks(env.FERMI_DB, { queue: `${QUEUE}:events` })
		expect(events).toHaveLength(2)
		expect(events.every((e) => e.status === 'done')).toBe(true)
		expect(events.map((e) => e.payload)).toContain('cloned repo, starting tests')
	})

	it('serves route credentials from secrets and 409s when unconfigured', async () => {
		await setupSecretsSchema()
		await clearSecrets()
		await seedBoxAndAgent() // route defaults to claude

		const missing = await handleBoxInferenceAuth(req('/box/inference-auth'), env)
		expect(missing.status).toBe(409)
		expect(await missing.json()).toMatchObject({ missing: ['CLAUDE_CODE_OAUTH_TOKEN'] })

		await putSecret(
			{ name: 'CLAUDE_CODE_OAUTH_TOKEN', scope: 'app', value: 'sk-ant-oat-test' },
			env,
		)
		const ok = await handleBoxInferenceAuth(req('/box/inference-auth'), env)
		expect(ok.status).toBe(200)
		expect(await ok.json()).toMatchObject({
			route: 'claude',
			secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-test' },
		})
	})

	it('serves an alternate account token under the standard name', async () => {
		await setupSecretsSchema()
		await clearSecrets()
		await putSecret({ name: 'CLAUDE_CODE_OAUTH_TOKEN', scope: 'app', value: 'oat-default' }, env)
		await seedBoxAndAgent()
		await env.FERMI_DB.prepare("UPDATE cloud_agents SET account = 'kayo' WHERE id = ?1")
			.bind(AGENT_ID)
			.run()

		const missing = await handleBoxInferenceAuth(req('/box/inference-auth'), env)
		expect(missing.status).toBe(409)
		expect(await missing.json()).toMatchObject({ missing: ['CLAUDE_CODE_OAUTH_TOKEN_KAYO'] })

		await putSecret({ name: 'CLAUDE_CODE_OAUTH_TOKEN_KAYO', scope: 'app', value: 'oat-kayo' }, env)
		const ok = (await (await handleBoxInferenceAuth(req('/box/inference-auth'), env)).json()) as {
			secrets: Record<string, string>
		}
		expect(ok.secrets).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'oat-kayo' })
	})

	it('serves GITHUB_TOKEN only to missions whose task payload names a repo', async () => {
		await setupSecretsSchema()
		await clearSecrets()
		await putSecret({ name: 'CLAUDE_CODE_OAUTH_TOKEN', scope: 'app', value: 'oat' }, env)
		await putSecret({ name: 'GITHUB_TOKEN', scope: 'app', value: 'ghp_test' }, env)

		// No repo in the payload → no repo credential
		await seedBoxAndAgent()
		const plain = (await (
			await handleBoxInferenceAuth(req('/box/inference-auth'), env)
		).json()) as {
			secrets: Record<string, string>
		}
		expect(plain.secrets.GITHUB_TOKEN).toBeUndefined()

		// Repo mission → token included
		await clearFleet()
		await clearTasks()
		const task = await enqueueTask(env.FERMI_DB, {
			channel: 'cloud',
			sender: `cloud_agent:${AGENT_ID}`,
			chatId: 'cloud',
			payload: JSON.stringify({ prompt: 'p', proof_contract: 'pc', repo: 'owner/name' }),
			queue: QUEUE,
		})
		await registerBox(env.FERMI_DB, {
			boxId: 'box-1',
			meta: { agent_id: AGENT_ID, token_hash: await sha256Hex(SECRET) },
		})
		await createCloudAgent(env.FERMI_DB, {
			id: AGENT_ID,
			queue: QUEUE,
			prompt: 'p',
			proofContract: 'pc long enough',
			taskId: task.id,
		})
		const withRepo = (await (
			await handleBoxInferenceAuth(req('/box/inference-auth'), env)
		).json()) as { secrets: Record<string, string> }
		expect(withRepo.secrets.GITHUB_TOKEN).toBe('ghp_test')
	})

	it('session-lease is bound to the launch: refuses a session not named in payload.sessions', async () => {
		await setupWebSessionSchema()
		await clearWebSessions()
		await clearFleet()
		await clearTasks()
		const { captureWebSession } = await import('../src/lib/web-session-store.ts')
		await setupSecretsSchema()
		await captureWebSession(env, {
			name: 'chatgpt',
			site: 'https://chatgpt.com',
			storageState: '{"cookies":[],"origins":[]}',
		})
		// agent whose launch named NO sessions
		const task = await enqueueTask(env.FERMI_DB, {
			channel: 'cloud',
			sender: `cloud_agent:${AGENT_ID}`,
			chatId: 'cloud',
			payload: JSON.stringify({ prompt: 'p', proof_contract: 'pc', sessions: [] }),
			queue: QUEUE,
		})
		await registerBox(env.FERMI_DB, {
			boxId: 'box-1',
			meta: { agent_id: AGENT_ID, token_hash: await sha256Hex(SECRET) },
		})
		await createCloudAgent(env.FERMI_DB, {
			id: AGENT_ID,
			queue: QUEUE,
			prompt: 'p',
			proofContract: 'pc long',
			taskId: task.id,
		})
		const denied = await handleBoxSessionLease(req('/box/session-lease', { name: 'chatgpt' }), env)
		expect(denied.status).toBe(403)
		expect(await denied.json()).toMatchObject({ error: 'session_not_in_launch' })
	})

	it('a granted lease returns a broker handle, never storageState (#32)', async () => {
		const task = await enqueueTask(env.FERMI_DB, {
			channel: 'cloud',
			sender: `cloud_agent:${AGENT_ID}`,
			chatId: 'cloud',
			payload: JSON.stringify({ prompt: 'p', proof_contract: 'pc', sessions: ['sess'] }),
			queue: QUEUE,
		})
		await registerBox(env.FERMI_DB, {
			boxId: 'box-1',
			meta: { agent_id: AGENT_ID, token_hash: await sha256Hex(SECRET) },
		})
		await createCloudAgent(env.FERMI_DB, {
			id: AGENT_ID,
			queue: QUEUE,
			prompt: 'p',
			proofContract: 'pc long',
			taskId: task.id,
		})
		const { captureWebSession } = await import('../src/lib/web-session-store.ts')
		await captureWebSession(env, {
			name: 'sess',
			site: 'https://example.com',
			storageState: JSON.stringify({ cookies: [{ name: 'sid', value: 'SECRETCOOKIE' }] }),
		})
		const res = await handleBoxSessionLease(req('/box/session-lease', { name: 'sess' }), env)
		expect(res.status).toBe(200)
		const text = await res.text()
		expect(text).not.toContain('SECRETCOOKIE')
		expect(text).not.toContain('storage_state')
		expect(JSON.parse(text)).toMatchObject({ ok: true, mode: 'broker', session: 'sess' })
	})

	it('stores artifacts under the agent prefix with sanitized names', async () => {
		await seedBoxAndAgent()
		const up = (body: string, name: string, token = `box-1.${SECRET}`) =>
			handleBoxArtifact(
				new Request('https://fermi.test/box/artifact', {
					method: 'POST',
					headers: {
						authorization: `Bearer ${token}`,
						'x-artifact-name': name,
						'content-length': String(body.length),
						'content-type': 'text/plain',
					},
					body,
				}),
				env,
			)

		expect((await up('proof', 'shot.png', 'box-1.wrong')).status).toBe(401)
		expect((await up('proof', '../../etc/passwd')).status).toBe(400) // traversal rejected outright
		expect((await up('proof', 'screenshot 1.png')).status).toBe(200)

		const listed = await listAgentArtifacts(env, AGENT_ID)
		const keys = listed.map((a) => a.key)
		expect(keys).toContain(`artifacts/${AGENT_ID}/screenshot_1.png`)
		expect(keys.every((k) => k.startsWith(`artifacts/${AGENT_ID}/`))).toBe(true)
		expect(keys.some((k) => k.includes('..'))).toBe(false)

		const obj = await env.FERMI_BUCKET.get(`artifacts/${AGENT_ID}/screenshot_1.png`)
		expect(await obj?.text()).toBe('proof')
		expect((await getCloudAgent(env.FERMI_DB, AGENT_ID))?.artifacts_prefix).toBe(
			`artifacts/${AGENT_ID}/`,
		)
	})

	it('heartbeat reports pending work counts', async () => {
		await seedBoxAndAgent()
		const body = (await (await handleBoxHeartbeat(req('/box/heartbeat'), env)).json()) as {
			ok: boolean
			pending: number
			pending_control: number
		}
		expect(body).toMatchObject({ ok: true, pending: 1, pending_control: 0 })
	})
})

describe('box inference-auth writeback', () => {
	const OLD = '{"refresh_token":"old"}'

	async function seedRouteBox(
		boxId: string,
		route?: 'claude' | 'codex' | 'grok' | 'antigravity',
		account?: string,
	): Promise<void> {
		const agentId = `ca_${boxId}`
		await registerBox(env.FERMI_DB, {
			boxId,
			meta: { ...(route ? { agent_id: agentId } : {}), token_hash: await sha256Hex(SECRET) },
		})
		if (route) {
			await createCloudAgent(env.FERMI_DB, {
				id: agentId,
				queue: `agent:${agentId}`,
				prompt: 'p',
				proofContract: 'pc',
				route,
				...(account ? { account } : {}),
			})
		}
	}

	async function servedVersion(boxId: string, name: string): Promise<number> {
		const res = await handleBoxInferenceAuth(
			req('/box/inference-auth', {}, `${boxId}.${SECRET}`),
			env,
		)
		const json = (await res.json()) as { versions: Record<string, number> }
		return json.versions[name]
	}

	function update(boxId: string, body: unknown): Promise<Response> {
		return handleBoxInferenceAuthUpdate(
			req('/box/inference-auth/update', body, `${boxId}.${SECRET}`),
			env,
		)
	}

	const storedValue = async (name: string) => (await getSecret(name, 'app', '', env))?.value

	beforeAll(async () => {
		await setupFleetSchema()
		await setupSecretsSchema()
	})

	beforeEach(async () => {
		await clearFleet()
		await clearSecrets()
		await putSecret(
			{ name: 'CPA_AUTH_CODEX', scope: 'app', value: OLD, allowedHosts: ['auth.openai.com'] },
			env,
		)
		await putSecret({ name: 'CPA_AUTH_XAI', scope: 'app', value: OLD }, env)
		await putSecret({ name: 'CPA_API_KEY', scope: 'app', value: 'k' }, env)
	})

	it('a codex box updates CPA_AUTH_CODEX only, preserving allowlists and advancing the version', async () => {
		await seedRouteBox('box-cx', 'codex')
		const v = await servedVersion('box-cx', 'CPA_AUTH_CODEX')
		expect(Number.isSafeInteger(v)).toBe(true)

		const rotated = '{"refresh_token":"rotated"}'
		const res = await update('box-cx', {
			secrets: { CPA_AUTH_CODEX: rotated },
			versions: { CPA_AUTH_CODEX: v },
		})
		expect(res.status).toBe(200)
		const json = (await res.json()) as { updated: string[]; versions: Record<string, number> }
		expect(json.updated).toEqual(['CPA_AUTH_CODEX'])
		expect(json.versions.CPA_AUTH_CODEX).toBeGreaterThan(v)

		const stored = await getSecret('CPA_AUTH_CODEX', 'app', '', env)
		expect(stored?.value).toBe(rotated)
		expect(stored?.metadata.allowed_hosts).toEqual(['auth.openai.com'])
		expect(stored?.metadata.updated_at).toBe(json.versions.CPA_AUTH_CODEX)
		expect(await storedValue('CPA_AUTH_XAI')).toBe(OLD)
	})

	it('a codex box writing CPA_AUTH_XAI (or any other bundle) gets 403 and nothing changes', async () => {
		await seedRouteBox('box-cx', 'codex')
		const xaiVersion = (await getSecret('CPA_AUTH_XAI', 'app', '', env))?.metadata.updated_at
		for (const name of ['CPA_AUTH_XAI', 'CLAUDE_CODE_OAUTH_TOKEN', 'CPA_API_KEY']) {
			const res = await update('box-cx', {
				secrets: { [name]: '{"refresh_token":"hijack"}' },
				versions: { [name]: xaiVersion },
			})
			expect(res.status).toBe(403)
			expect(await res.json()).toMatchObject({ error: 'bundle_not_assigned_to_box' })
		}
		expect(await storedValue('CPA_AUTH_XAI')).toBe(OLD)
		expect(await storedValue('CPA_API_KEY')).toBe('k')
		expect(await getSecret('CLAUDE_CODE_OAUTH_TOKEN', 'app', '', env)).toBeNull()
	})

	it('a stale write (version already superseded) gets 409 and never clobbers the newer bundle', async () => {
		await seedRouteBox('box-cx', 'codex')
		const v = await servedVersion('box-cx', 'CPA_AUTH_CODEX')
		const first = await update('box-cx', {
			secrets: { CPA_AUTH_CODEX: '{"refresh_token":"newer"}' },
			versions: { CPA_AUTH_CODEX: v },
		})
		expect(first.status).toBe(200)
		const { versions } = (await first.json()) as { versions: Record<string, number> }

		const stale = await update('box-cx', {
			secrets: { CPA_AUTH_CODEX: '{"refresh_token":"older"}' },
			versions: { CPA_AUTH_CODEX: v },
		})
		expect(stale.status).toBe(409)
		expect(await stale.json()).toMatchObject({
			error: 'stale_bundle',
			current_version: versions.CPA_AUTH_CODEX,
		})
		expect(await storedValue('CPA_AUTH_CODEX')).toBe('{"refresh_token":"newer"}')
	})

	it('a box with no writable route (no mission, or the claude route) gets 403', async () => {
		await seedRouteBox('box-none')
		await seedRouteBox('box-cl', 'claude')
		const v = (await getSecret('CPA_AUTH_CODEX', 'app', '', env))?.metadata.updated_at
		for (const boxId of ['box-none', 'box-cl']) {
			const res = await update(boxId, {
				secrets: { CPA_AUTH_CODEX: '{"refresh_token":"x"}' },
				versions: { CPA_AUTH_CODEX: v },
			})
			expect(res.status).toBe(403)
		}
		expect(await storedValue('CPA_AUTH_CODEX')).toBe(OLD)
	})

	it('concurrent updates from the same version: exactly one wins, the other gets 409', async () => {
		await seedRouteBox('box-a', 'codex')
		await seedRouteBox('box-b', 'codex')
		const v = await servedVersion('box-a', 'CPA_AUTH_CODEX')
		expect(await servedVersion('box-b', 'CPA_AUTH_CODEX')).toBe(v)

		const [a, b] = await Promise.all(
			['box-a', 'box-b'].map((boxId) =>
				update(boxId, {
					secrets: { CPA_AUTH_CODEX: `{"refresh_token":"${boxId}"}` },
					versions: { CPA_AUTH_CODEX: v },
				}),
			),
		)
		expect([a.status, b.status].sort()).toEqual([200, 409])
		const winner = a.status === 200 ? 'box-a' : 'box-b'
		expect(await storedValue('CPA_AUTH_CODEX')).toBe(`{"refresh_token":"${winner}"}`)
	})

	it('a token from a destroyed box gets 401 and writes nothing', async () => {
		await seedRouteBox('box-cx', 'codex')
		const v = await servedVersion('box-cx', 'CPA_AUTH_CODEX')
		await updateBox(env.FERMI_DB, 'box-cx', { status: 'destroyed', destroyedAt: Date.now() })
		const res = await update('box-cx', {
			secrets: { CPA_AUTH_CODEX: '{"refresh_token":"ghost"}' },
			versions: { CPA_AUTH_CODEX: v },
		})
		expect(res.status).toBe(401)
		expect(await storedValue('CPA_AUTH_CODEX')).toBe(OLD)
	})

	it('a malformed bundle payload gets 400 and writes nothing', async () => {
		await seedRouteBox('box-cx', 'codex')
		const v = await servedVersion('box-cx', 'CPA_AUTH_CODEX')
		const good = '{"refresh_token":"ok"}'
		const bodies: unknown[] = [
			'not an object',
			{},
			{ secrets: [good], versions: { CPA_AUTH_CODEX: v } },
			{ secrets: {}, versions: {} },
			{ secrets: { CPA_AUTH_CODEX: good, CPA_AUTH_XAI: good }, versions: { CPA_AUTH_CODEX: v } },
			{ secrets: { CPA_AUTH_CODEX: 42 }, versions: { CPA_AUTH_CODEX: v } },
			{ secrets: { CPA_AUTH_CODEX: 'not json' }, versions: { CPA_AUTH_CODEX: v } },
			{ secrets: { CPA_AUTH_CODEX: '["array"]' }, versions: { CPA_AUTH_CODEX: v } },
			{
				secrets: { CPA_AUTH_CODEX: `{"t":"${'x'.repeat(70_000)}"}` },
				versions: { CPA_AUTH_CODEX: v },
			},
			{ secrets: { CPA_AUTH_CODEX: good } },
			{ secrets: { CPA_AUTH_CODEX: good }, versions: { CPA_AUTH_CODEX: String(v) } },
		]
		for (const body of bodies) {
			const res = await update('box-cx', body)
			expect(res.status, JSON.stringify(body).slice(0, 120)).toBe(400)
		}
		const raw = await handleBoxInferenceAuthUpdate(
			new Request('https://fermi.test/box/inference-auth/update', {
				method: 'POST',
				headers: { authorization: `Bearer box-cx.${SECRET}` },
				body: '{not json',
			}),
			env,
		)
		expect(raw.status).toBe(400)
		expect(await storedValue('CPA_AUTH_CODEX')).toBe(OLD)
	})

	it('serves and CAS-updates AGY_ACP_TOKEN for antigravity boxes, isolating alternate accounts', async () => {
		const DEFAULT_TOK = '{"refresh_token":"agy-default"}'
		const ALT_TOK = '{"refresh_token":"agy-alt"}'
		await seedRouteBox('box-agy', 'antigravity')
		await seedRouteBox('box-agy-alt', 'antigravity', 'alt')

		const missingDefault = await handleBoxInferenceAuth(
			req('/box/inference-auth', {}, `box-agy.${SECRET}`),
			env,
		)
		expect(missingDefault.status).toBe(409)
		expect(await missingDefault.json()).toMatchObject({ missing: ['AGY_ACP_TOKEN'] })

		await putSecret({ name: 'AGY_ACP_TOKEN', scope: 'app', value: DEFAULT_TOK }, env)
		const missingAlt = await handleBoxInferenceAuth(
			req('/box/inference-auth', {}, `box-agy-alt.${SECRET}`),
			env,
		)
		expect(missingAlt.status).toBe(409)
		expect(await missingAlt.json()).toMatchObject({ missing: ['AGY_ACP_TOKEN_ALT'] })

		await putSecret({ name: 'AGY_ACP_TOKEN_ALT', scope: 'app', value: ALT_TOK }, env)
		const altRes = await handleBoxInferenceAuth(
			req('/box/inference-auth', {}, `box-agy-alt.${SECRET}`),
			env,
		)
		expect(altRes.status).toBe(200)
		const altJson = (await altRes.json()) as {
			route: string
			secrets: Record<string, string>
			versions: Record<string, number>
		}
		expect(altJson.route).toBe('antigravity')
		expect(altJson.secrets).toEqual({ AGY_ACP_TOKEN: ALT_TOK })
		expect(Number.isSafeInteger(altJson.versions.AGY_ACP_TOKEN)).toBe(true)

		// Alternate-account writeback updates AGY_ACP_TOKEN_ALT only.
		const rotatedAlt = '{"refresh_token":"agy-alt-v2"}'
		const up = await update('box-agy-alt', {
			secrets: { AGY_ACP_TOKEN: rotatedAlt },
			versions: { AGY_ACP_TOKEN: altJson.versions.AGY_ACP_TOKEN },
		})
		expect(up.status).toBe(200)
		expect(await storedValue('AGY_ACP_TOKEN_ALT')).toBe(rotatedAlt)
		expect(await storedValue('AGY_ACP_TOKEN')).toBe(DEFAULT_TOK)

		// Stale version gets 409, and cross-route bundle gets 403.
		const stale = await update('box-agy-alt', {
			secrets: { AGY_ACP_TOKEN: '{"refresh_token":"stale"}' },
			versions: { AGY_ACP_TOKEN: altJson.versions.AGY_ACP_TOKEN },
		})
		expect(stale.status).toBe(409)
		const wrongBundle = await update('box-agy-alt', {
			secrets: { CPA_AUTH_CODEX: '{"refresh_token":"hijack"}' },
			versions: { CPA_AUTH_CODEX: 1 },
		})
		expect(wrongBundle.status).toBe(403)
	})
})

describe('old-runner guard for tasks with an effort (#104) or a harness (#125)', () => {
	const REASON = 'runner_lacks_effort_support'
	type Poll = { ok: boolean; task: { id: string } | null; resumed: boolean; control: unknown[] }
	const poll = async (body: unknown = {}) =>
		(await (await handleBoxPoll(req('/box/poll', body), env)).json()) as Poll
	/** env whose FleetDO records the agents it is asked to release. */
	const releases: string[] = []
	const spyEnv = {
		...env,
		FLEET_DO: {
			idFromName: () => 'global',
			get: () => ({
				fetch: async (url: string, init: { body: string }) => {
					if (url.endsWith('/release')) releases.push(JSON.parse(init.body).agent_id)
					return Response.json({ ok: true })
				},
			}),
		},
	} as unknown as Env

	beforeAll(async () => {
		await setupFleetSchema()
		await setupTasksSchema()
		await setupSecretsSchema()
	})

	beforeEach(async () => {
		await clearFleet()
		await clearTasks()
		await clearSecrets()
		releases.length = 0
	})

	async function expectFailedAndReleased(taskId: string, reason = REASON) {
		expect(await getCloudAgent(env.FERMI_DB, AGENT_ID)).toMatchObject({
			status: 'failed',
			exit_reason: reason,
			ended_at: expect.any(Number),
		})
		const [row] = await listTasks(env.FERMI_DB, { queue: QUEUE })
		expect(row).toMatchObject({ id: taskId, status: 'failed', result: reason })
		expect((await getBox(env.FERMI_DB, 'box-1'))?.status).toBe('offline')
	}

	it('fails the task, agent and box, frees the slot, and still delivers control', async () => {
		const task = await seedBoxAndAgent({ effort: 'high' })
		await enqueueTask(env.FERMI_DB, {
			channel: 'cloud',
			sender: `stop:${AGENT_ID}`,
			chatId: 'cloud',
			payload: JSON.stringify({ type: 'stop' }),
			queue: `${QUEUE}:ctl`,
		})
		const res = await handleBoxPoll(req('/box/poll', { lease_minutes: 60 }), spyEnv)
		expect(await res.json()).toEqual({
			ok: true,
			task: null,
			resumed: false,
			control: [{ type: 'stop' }],
		})
		await expectFailedAndReleased(task.id)
		expect(releases).toEqual([AGENT_ID])
	})

	it('only the exact declaration counts as support', async () => {
		for (const supports of [undefined, null, [], ['other'], 'effort', { effort: true }]) {
			await clearFleet()
			await clearTasks()
			const task = await seedBoxAndAgent({ effort: 'low' })
			expect((await poll({ supports })).task, JSON.stringify(supports)).toBeNull()
			await expectFailedAndReleased(task.id)
		}
	})

	it('hands the task to a runner that declares support, first and resumed', async () => {
		const task = await seedBoxAndAgent({ effort: 'high' })
		const supports = ['effort']
		expect(await poll({ supports })).toMatchObject({ task: { id: task.id }, resumed: false })
		expect(await poll({ supports })).toMatchObject({ task: { id: task.id }, resumed: true })
		expect((await getCloudAgent(env.FERMI_DB, AGENT_ID))?.status).toBe('running')
	})

	it('withholds a resumed task when the runner that comes back lacks support', async () => {
		const task = await seedBoxAndAgent({ effort: 'high' })
		await poll({ supports: ['effort'] })
		expect(await poll()).toEqual({ ok: true, task: null, resumed: false, control: [] })
		await expectFailedAndReleased(task.id)
	})

	it('a task without effort is handed out whatever the poll declares', async () => {
		for (const body of [{}, { supports: ['effort'] }]) {
			await clearFleet()
			await clearTasks()
			const task = await seedBoxAndAgent()
			expect((await poll(body)).task?.id).toBe(task.id)
			expect((await getCloudAgent(env.FERMI_DB, AGENT_ID))?.status).toBe('running')
		}
	})

	it('fails a grok-build task when the runner does not declare that harness', async () => {
		const reason = 'runner_lacks_harness_support'
		for (const [payload, supports] of [
			[{}, undefined],
			[{}, ['effort', 'grok-build']],
			[{}, 'harness:grok-build'],
			[{ effort: 'high' }, ['effort']],
		]) {
			await clearFleet()
			await clearTasks()
			releases.length = 0
			const task = await seedBoxAndAgent({ harness: 'grok-build', ...(payload as object) })
			const res = await handleBoxPoll(req('/box/poll', { supports }), spyEnv)
			expect(await res.json()).toEqual({ ok: true, task: null, resumed: false, control: [] })
			await expectFailedAndReleased(task.id, reason)
			expect(releases).toEqual([AGENT_ID])
		}
	})

	it('hands a grok-build task out while the runner declares all it needs, resumed too', async () => {
		for (const [supports, reason] of [
			[['effort'], 'runner_lacks_harness_support'],
			[['harness:grok-build'], REASON],
		] as const) {
			await clearFleet()
			await clearTasks()
			const task = await seedBoxAndAgent({ harness: 'grok-build', effort: 'high' })
			const both = { supports: ['effort', 'harness:grok-build'] }
			expect(await poll(both)).toMatchObject({ task: { id: task.id }, resumed: false })
			expect(await poll(both)).toMatchObject({ task: { id: task.id }, resumed: true })
			expect((await poll({ supports })).task).toBeNull()
			await expectFailedAndReleased(task.id, reason)
		}
	})

	it('the old runner is not left looping: later calls change nothing and the reaper revokes the box', async () => {
		const task = await seedBoxAndAgent({ effort: 'high' })
		await updateCloudAgent(env.FERMI_DB, AGENT_ID, { boxId: 'box-1' })
		await poll()
		// What today's runner does next: announce itself, heartbeat (box shows online again), re-poll.
		await handleBoxReport(req('/box/report', { note: 'runner up, route=claude' }), env)
		expect((await handleBoxHeartbeat(req('/box/heartbeat'), env)).status).toBe(200)
		expect(await poll()).toEqual({ ok: true, task: null, resumed: false, control: [] })
		expect(await getCloudAgent(env.FERMI_DB, AGENT_ID)).toMatchObject({
			status: 'failed',
			exit_reason: REASON,
			restart_count: 0,
		})
		const [row] = await listTasks(env.FERMI_DB, { queue: QUEUE })
		expect(row).toMatchObject({ id: task.id, status: 'failed' })

		await handleFleetReaper(env)
		expect((await getBox(env.FERMI_DB, 'box-1'))?.status).toBe('destroyed')
		// 401 is what makes the runner power off.
		expect((await handleBoxPoll(req('/box/poll'), env)).status).toBe(401)
	})
})
