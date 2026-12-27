import { env } from 'cloudflare:test'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
	getFleetConfig,
	resolveInstanceType,
	updateFleetConfig,
	validateFleetConfigPatch,
} from '../src/lib/fleet-config.ts'
import {
	type LaunchInput,
	claudeModelSupportsEffort,
	launchCloudAgent,
} from '../src/lib/fleet-launch.ts'
import {
	LIST_PROMPT_CHARS,
	createCloudAgent,
	getBox,
	getCloudAgent,
	heartbeatBox,
	listCloudAgents,
	registerBox,
	routeHealth,
	updateBox,
	updateCloudAgent,
} from '../src/lib/fleet-store.ts'
import type { CloudAgentRow, CloudAgentView } from '../src/lib/fleet-store.ts'
import {
	claimTasks,
	completeTask,
	enqueueTask,
	failOpenTask,
	waitForTask,
} from '../src/lib/task-store.ts'
import { runWithGuardrails } from '../src/lib/tool.ts'
import { agentStall, cloudAgentLaunchSchema } from '../src/mcp/tools/cloud-agents.ts'
import {
	clearAudit,
	clearFleet,
	clearSecrets,
	clearTasks,
	setupAuditSchema,
	setupFleetSchema,
	setupSecretsSchema,
	setupSkillsSchema,
	setupTasksSchema,
} from './setup-d1.ts'

describe('fleet-store', () => {
	beforeAll(async () => {
		await setupFleetSchema()
	})

	beforeEach(async () => {
		await clearFleet()
	})

	it('registers a box, heartbeats it online, and refuses heartbeats after destroy', async () => {
		const box = await registerBox(env.FERMI_DB, {
			boxId: 'box-alpha',
			provider: 'aws',
			region: 'us-east-1',
			snapshotRef: 'ami-test',
		})
		expect(box).toMatchObject({ box_id: 'box-alpha', status: 'provisioning' })

		expect((await heartbeatBox(env.FERMI_DB, 'box-alpha')).ok).toBe(true)
		const online = await getBox(env.FERMI_DB, 'box-alpha')
		expect(online?.status).toBe('online')
		expect(online?.last_heartbeat_at).toBeTypeOf('number')

		await updateBox(env.FERMI_DB, 'box-alpha', { status: 'destroyed', destroyedAt: Date.now() })
		expect((await heartbeatBox(env.FERMI_DB, 'box-alpha')).ok).toBe(false)
		expect((await getBox(env.FERMI_DB, 'box-alpha'))?.status).toBe('destroyed')
		expect((await heartbeatBox(env.FERMI_DB, 'missing')).ok).toBe(false)
	})

	it('creates and transitions a cloud agent record', async () => {
		const created = await createCloudAgent(env.FERMI_DB, {
			id: 'ca_test',
			queue: 'agent:ca_test',
			prompt: 'build the thing',
			proofContract: 'screenshot of the thing working',
			route: 'grok',
			budgetUsd: 5,
			ttlSeconds: 1200,
		})
		expect(created).toMatchObject({
			id: 'ca_test',
			status: 'launching',
			route: 'grok',
			proof_contract: 'screenshot of the thing working',
		})

		await updateCloudAgent(env.FERMI_DB, 'ca_test', { status: 'running', startedAt: Date.now() })
		await updateCloudAgent(env.FERMI_DB, 'ca_test', {
			status: 'done',
			endedAt: Date.now(),
			costUsd: 1.25,
			exitReason: 'proof_verified',
		})
		const row = await getCloudAgent(env.FERMI_DB, 'ca_test')
		expect(row).toMatchObject({ status: 'done', cost_usd: 1.25, exit_reason: 'proof_verified' })

		expect(await listCloudAgents(env.FERMI_DB, { status: 'done' })).toHaveLength(1)
		expect(await listCloudAgents(env.FERMI_DB, { status: 'running' })).toHaveLength(0)
	})

	it('lists only the start of each prompt and leaves every other column as stored (#120)', async () => {
		const long = `repo owner/name ${'é'.repeat(20_000)}`
		for (const [id, prompt] of [
			['ca_long', long],
			['ca_short', 'build the thing'],
		]) {
			await createCloudAgent(env.FERMI_DB, {
				id,
				queue: `agent:${id}`,
				prompt,
				proofContract: 'x'.repeat(1000),
				budgetUsd: 5,
				account: 'alt',
			})
		}
		const full = await getCloudAgent(env.FERMI_DB, 'ca_long')
		expect(full?.prompt).toBe(long)
		for (const opts of [{}, { status: 'launching' as const }]) {
			const rows = await listCloudAgents(env.FERMI_DB, opts)
			expect(rows).toHaveLength(2)
			expect(rows.find((r) => r.id === 'ca_long')).toEqual({
				...full,
				prompt: long.slice(0, LIST_PROMPT_CHARS),
			})
			expect(rows.find((r) => r.id === 'ca_short')).toEqual(
				await getCloudAgent(env.FERMI_DB, 'ca_short'),
			)
		}
	})

	it('lists every column of the cloud_agents table (#120)', async () => {
		await createCloudAgent(env.FERMI_DB, {
			id: 'ca_columns',
			queue: 'agent:ca_columns',
			prompt: 'build the thing',
			proofContract: 'proof',
		})
		const { results } = await env.FERMI_DB.prepare('PRAGMA table_info(cloud_agents)').all<{
			name: string
		}>()
		const columns = results.map((c) => c.name)
		for (const opts of [{}, { status: 'launching' as const }]) {
			const [row] = await listCloudAgents(env.FERMI_DB, opts)
			expect(Object.keys(row)).toEqual(columns)
		}
	})
})

describe('cloud_agent_launch schema (proof contract required)', () => {
	const schema = z.object(cloudAgentLaunchSchema)

	it('rejects a launch without a proof contract', () => {
		const parsed = schema.safeParse({ prompt: 'build feature X end to end' })
		expect(parsed.success).toBe(false)
	})

	it('rejects a trivially short proof contract', () => {
		const parsed = schema.safeParse({
			prompt: 'build feature X end to end',
			proof_contract: 'trust me',
		})
		expect(parsed.success).toBe(false)
	})

	it('accepts a launch with a real proof contract and defaults the route', () => {
		const parsed = schema.parse({
			prompt: 'build feature X end to end',
			proof_contract: 'before/after screenshots plus passing test output',
		})
		expect(parsed.route).toBe('claude')
		expect(parsed.instance_type).toBeUndefined()
	})

	it('accepts an alternate Claude account and rejects malformed ids', () => {
		const base = {
			prompt: 'build feature X end to end',
			proof_contract: '{"kind":"artifact","name":"a"}',
		}
		expect(schema.parse({ ...base, account: 'kayo' }).account).toBe('kayo')
		expect(schema.safeParse({ ...base, account: 'KAYO' }).success).toBe(false)
		expect(schema.safeParse({ ...base, account: '../x' }).success).toBe(false)
	})

	it('accepts a per-launch instance_type (#43)', () => {
		const parsed = schema.parse({
			prompt: 'cdk synth + jest on the platform repo',
			proof_contract: '{"kind":"artifact","name":"out.diff","min_bytes":1}',
			instance_type: 't3.medium',
		})
		expect(parsed.instance_type).toBe('t3.medium')
	})
})

describe('fleet:config sizing and operator edits (#43)', () => {
	beforeEach(async () => {
		await env.FERMI_KV.delete('fleet:config')
	})

	it('resolves the fleet default when no instance_type is requested, allowlists explicit ones', async () => {
		const config = await getFleetConfig(env)
		expect(resolveInstanceType(config, undefined)).toEqual({ ok: true, instance_type: 't3.small' })
		expect(resolveInstanceType(config, 't3.medium')).toEqual({
			ok: true,
			instance_type: 't3.medium',
		})
		expect(resolveInstanceType(config, 'p4d.24xlarge')).toMatchObject({
			ok: false,
			error: 'instance_type_not_allowed',
		})
	})

	it('validates operator patches: editable fields only, typed, pin untouchable', async () => {
		const config = await getFleetConfig(env)
		expect(validateFleetConfigPatch(config, { runner_ref: 'abc' })).toMatchObject({ ok: false })
		expect(validateFleetConfigPatch(config, { max_concurrent: 0 })).toMatchObject({ ok: false })
		expect(validateFleetConfigPatch(config, { instance_type: 'c7g.xl' })).toMatchObject({
			ok: false,
		})
		expect(validateFleetConfigPatch(config, {})).toMatchObject({ ok: false })
		const ok = validateFleetConfigPatch(config, { instance_type: 't3.medium', max_concurrent: 8 })
		expect(ok).toMatchObject({
			ok: true,
			config: { instance_type: 't3.medium', max_concurrent: 8 },
		})
	})

	it('updateFleetConfig merges into KV without disturbing the runner pin', async () => {
		await env.FERMI_KV.put(
			'fleet:config',
			JSON.stringify({ runner_ref: 'a'.repeat(40), runner_sha256: 'b'.repeat(64) }),
		)
		const res = await updateFleetConfig(env, { instance_type: 't3.medium', monthly_budget_usd: 75 })
		expect(res.ok).toBe(true)
		const stored = JSON.parse((await env.FERMI_KV.get('fleet:config')) ?? '{}')
		expect(stored).toMatchObject({
			instance_type: 't3.medium',
			monthly_budget_usd: 75,
			runner_ref: 'a'.repeat(40),
		})
		expect((await getFleetConfig(env)).instance_type).toBe('t3.medium')
	})
})

describe('agent stall detection for cloud_agent_followup (#42)', () => {
	const NOW = 1_800_000_000_000
	const view = (p: Partial<CloudAgentView>): CloudAgentView =>
		({
			id: 'ca_v',
			box_id: 'box-v',
			task_id: 't',
			queue: 'agent:ca_v',
			status: 'running',
			route: 'claude',
			prompt: 'p',
			proof_contract: 'c',
			budget_usd: null,
			ttl_seconds: null,
			cost_usd: 0,
			inference_usd: 0,
			exit_reason: null,
			artifacts_prefix: null,
			created_at: NOW,
			started_at: NOW,
			ended_at: null,
			instance_type: null,
			last_working_event_at: null,
			restart_count: 0,
			last_heartbeat_at: NOW,
			...p,
		}) as CloudAgentView

	it('flags control-plane stall exits and stale heartbeats, not healthy or plainly finished agents', () => {
		const stale = 10 * 60_000
		expect(agentStall(view({}), NOW, stale)).toEqual({ stalled: false })
		expect(agentStall(view({ status: 'done', exit_reason: 'completed' }), NOW, stale)).toEqual({
			stalled: false,
		})
		expect(
			agentStall(view({ status: 'failed', exit_reason: 'runner_restarted' }), NOW, stale),
		).toEqual({ stalled: true, reason: 'runner_restarted' })
		expect(agentStall(view({ last_heartbeat_at: NOW - stale - 1 }), NOW, stale)).toEqual({
			stalled: true,
			reason: 'heartbeat_stale',
		})
	})
})

describe('high-risk approval flow (guardrails)', () => {
	beforeAll(async () => {
		await setupAuditSchema()
		await setupSkillsSchema() // hooks table, read by tool:before
	})

	beforeEach(async () => {
		await clearAudit()
	})

	const highRiskDef = {
		name: 'cloud_agent_launch',
		scope: ['write:fleet'],
		risk: 'high' as const,
		mutates: true,
	}

	it('denies without a token, proceeds exactly once with it, then rejects reuse', async () => {
		let calls = 0
		const run = (approvalToken?: string) =>
			runWithGuardrails({
				def: highRiskDef,
				args: { prompt: 'x', proof_contract: 'y' },
				env,
				approvalToken,
				approvalPolicy: 'pending_token',
				handler: async () => {
					calls++
					return 'launched'
				},
			})

		const first = await run()
		expect(first.kind).toBe('pending_approval')
		expect(calls).toBe(0)
		const token = first.kind === 'pending_approval' ? first.token : ''
		expect(token).toBeTruthy()

		const second = await run(token)
		expect(second.kind).toBe('ok')
		expect(calls).toBe(1)

		const third = await run(token)
		expect(third.kind).toBe('denied')
		expect(third.kind === 'denied' && third.reason).toBe('invalid_or_expired_token')
		expect(calls).toBe(1)
	})

	it('rejects a made-up token outright', async () => {
		const result = await runWithGuardrails({
			def: highRiskDef,
			args: {},
			env,
			approvalToken: 'not-a-real-token',
			approvalPolicy: 'pending_token',
			handler: async () => 'nope',
		})
		expect(result.kind).toBe('denied')
	})
})

describe('task_wait semantics', () => {
	beforeAll(async () => {
		await setupTasksSchema()
	})

	beforeEach(async () => {
		await clearTasks()
	})

	it('resolves when the task completes while waiting', async () => {
		const { id } = await enqueueTask(env.FERMI_DB, {
			channel: 'cloud',
			sender: 'orch',
			chatId: 'cloud',
			payload: 'work',
			queue: 'agent:ca_wait',
		})
		const finishLater = (async () => {
			await new Promise((r) => setTimeout(r, 300))
			await claimTasks(env.FERMI_DB, { queue: 'agent:ca_wait', claimedBy: 'box-w' })
			await completeTask(env.FERMI_DB, id, { result: 'proof attached', claimedBy: 'box-w' })
		})()
		const outcome = await waitForTask(env.FERMI_DB, id, { timeoutMs: 5_000, pollMs: 100 })
		await finishLater
		expect(outcome).toEqual({ status: 'done', result: 'proof attached' })
	})

	it('times out on a task that never completes', async () => {
		const { id } = await enqueueTask(env.FERMI_DB, {
			channel: 'cloud',
			sender: 'orch',
			chatId: 'cloud',
			payload: 'work',
			queue: 'agent:ca_stall',
		})
		const outcome = await waitForTask(env.FERMI_DB, id, { timeoutMs: 400, pollMs: 100 })
		expect(outcome.status).toBe('timeout')
	})

	it('reports not_found for an unknown task id', async () => {
		const outcome = await waitForTask(env.FERMI_DB, 'missing', { timeoutMs: 200, pollMs: 100 })
		expect(outcome.status).toBe('not_found')
	})

	it('failOpenTask fails a claimed task so a waiter returns, and ignores finished ones', async () => {
		const { id } = await enqueueTask(env.FERMI_DB, {
			channel: 'cloud',
			sender: 'orch',
			chatId: 'cloud',
			payload: 'work',
			queue: 'agent:ca_reap',
		})
		await claimTasks(env.FERMI_DB, { queue: 'agent:ca_reap', claimedBy: 'box-r' })
		expect((await failOpenTask(env.FERMI_DB, id, 'runner_stalled')).ok).toBe(true)
		expect(await waitForTask(env.FERMI_DB, id, { timeoutMs: 200, pollMs: 100 })).toEqual({
			status: 'failed',
			result: 'runner_stalled',
		})
		expect((await failOpenTask(env.FERMI_DB, id, 'again')).ok).toBe(false)
	})
})

describe('routeHealth (#47)', () => {
	const agent = (p: Partial<CloudAgentRow>): CloudAgentRow =>
		({ route: 'claude', status: 'failed', ended_at: 1, exit_reason: null, ...p }) as CloudAgentRow
	const cap = 'harness api_error 429: You have hit your org monthly spend limit'

	it('flags a route after three consecutive same-status API errors, newest first', () => {
		const agents = [
			agent({ ended_at: 30, exit_reason: cap }),
			agent({ ended_at: 20, exit_reason: cap }),
			agent({ ended_at: 10, exit_reason: cap }),
			agent({ ended_at: 5, status: 'done', exit_reason: 'completed' }),
			agent({ route: 'grok', ended_at: 40, exit_reason: 'completed', status: 'done' }),
			agent({ ended_at: null, status: 'running' }),
		]
		expect(routeHealth(agents, 'claude')).toEqual({
			route: 'claude',
			unavailable: true,
			consecutive_api_errors: 3,
			api_error_status: '429',
			last_error: cap,
			since: 10,
		})
		expect(routeHealth(agents, 'grok')).toMatchObject({
			unavailable: false,
			consecutive_api_errors: 0,
		})
	})

	it('tracks each Claude account separately', () => {
		const agents = [
			agent({ ended_at: 30, exit_reason: cap }),
			agent({ ended_at: 20, exit_reason: cap }),
			agent({ ended_at: 10, exit_reason: cap }),
			agent({ account: 'kayo', ended_at: 40, status: 'done', exit_reason: 'completed' }),
		]
		expect(routeHealth(agents, 'claude').unavailable).toBe(true)
		expect(routeHealth(agents, 'claude', 'kayo')).toMatchObject({
			unavailable: false,
			consecutive_api_errors: 0,
		})
	})

	it('resets the streak on a different status or a non-API failure, and ignores ordering of input', () => {
		const mixed = [
			agent({ ended_at: 10, exit_reason: cap }),
			agent({ ended_at: 30, exit_reason: cap }),
			agent({ ended_at: 20, exit_reason: 'harness api_error 401: bad key' }),
		]
		expect(routeHealth(mixed, 'claude')).toMatchObject({
			unavailable: false,
			consecutive_api_errors: 1,
			api_error_status: '429',
		})
		const stalled = [
			agent({ ended_at: 30, exit_reason: 'runner_stalled' }),
			agent({ ended_at: 20, exit_reason: cap }),
		]
		expect(routeHealth(stalled, 'claude')).toMatchObject({
			unavailable: false,
			consecutive_api_errors: 0,
			api_error_status: null,
		})
	})
})

describe('alternate Claude account launch checks', () => {
	const base = {
		prompt: 'build feature X end to end',
		proof_contract: '{"kind":"artifact","name":"out.txt","min_bytes":1}',
	}
	beforeAll(setupSecretsSchema)
	beforeEach(clearSecrets)

	it('rejects an account on a non-claude route', async () => {
		expect(await launchCloudAgent(env, { ...base, route: 'grok', account: 'kayo' })).toMatchObject({
			ok: false,
			error: 'account_requires_claude_route',
		})
	})

	it('rejects a malformed account from the admin path', async () => {
		expect(await launchCloudAgent(env, { ...base, account: 'Kayo!' })).toMatchObject({
			ok: false,
			error: 'invalid_account',
		})
	})

	it('fails at launch when the account token secret is missing', async () => {
		expect(await launchCloudAgent(env, { ...base, account: 'kayo' })).toEqual({
			ok: false,
			error: 'account_token_not_configured',
			missing: ['CLAUDE_CODE_OAUTH_TOKEN_KAYO'],
		})
	})
})

describe('antigravity route support', () => {
	const base = {
		prompt: 'build feature X end to end',
		proof_contract: '{"kind":"artifact","name":"out.txt","min_bytes":1}',
	}
	beforeAll(async () => {
		await setupFleetSchema()
		await setupSecretsSchema()
	})
	beforeEach(async () => {
		await clearFleet()
		await clearSecrets()
		await env.FERMI_KV.delete('fleet:config')
	})

	it('persists route="antigravity" in cloud_agents via migration 0028', async () => {
		const row = await createCloudAgent(env.FERMI_DB, {
			id: 'ca_agy',
			queue: 'agent:ca_agy',
			prompt: 'run subagents',
			proofContract: base.proof_contract,
			route: 'antigravity',
			account: 'alt',
		})
		expect(row).toMatchObject({ id: 'ca_agy', route: 'antigravity', account: 'alt' })
		expect((await getCloudAgent(env.FERMI_DB, 'ca_agy'))?.route).toBe('antigravity')
	})

	it('accepts route="antigravity" and account in cloudAgentLaunchSchema', () => {
		const schema = z.object(cloudAgentLaunchSchema)
		const parsed = schema.parse({ ...base, route: 'antigravity', account: 'alt' })
		expect(parsed.route).toBe('antigravity')
		expect(parsed.account).toBe('alt')
	})

	it('fails at launch when an alternate antigravity account token secret is missing', async () => {
		expect(await launchCloudAgent(env, { ...base, route: 'antigravity', account: 'alt' })).toEqual({
			ok: false,
			error: 'account_token_not_configured',
			missing: ['AGY_ACP_TOKEN_ALT'],
		})
	})

	it('validates and stores antigravity_model in fleet:config', async () => {
		const config = await getFleetConfig(env)
		expect(config.antigravity_model).toBe('gemini-4-neon')
		expect(validateFleetConfigPatch(config, { antigravity_model: '' })).toMatchObject({ ok: false })
		const res = await updateFleetConfig(env, { antigravity_model: 'gemini-4-carbon' })
		expect(res.ok).toBe(true)
		expect((await getFleetConfig(env)).antigravity_model).toBe('gemini-4-carbon')
	})

	it('tracks antigravity and antigravity:<account> health independently', () => {
		const agy = (p: Partial<CloudAgentRow>): CloudAgentRow =>
			({
				route: 'antigravity',
				status: 'failed',
				ended_at: 1,
				exit_reason: 'harness api_error 429: quota exceeded',
				account: null,
				...p,
			}) as CloudAgentRow
		const agents = [
			agy({ ended_at: 30 }),
			agy({ ended_at: 20 }),
			agy({ ended_at: 10 }),
			agy({ account: 'alt', ended_at: 40, status: 'done', exit_reason: 'completed' }),
		]
		expect(routeHealth(agents, 'antigravity').unavailable).toBe(true)
		expect(routeHealth(agents, 'antigravity', 'alt')).toMatchObject({
			unavailable: false,
			consecutive_api_errors: 0,
		})
	})
})

describe('launch effort (#104)', () => {
	const base = {
		prompt: 'build feature X end to end',
		proof_contract: '{"kind":"artifact","name":"out.txt","min_bytes":1}',
	}
	/** The admin endpoint hands launchCloudAgent raw JSON, so tests bypass the input type. */
	const launch = (input: Record<string, unknown>) =>
		launchCloudAgent(env, { ...base, ...input } as unknown as LaunchInput)
	const taskPayloads = async () =>
		(
			await env.FERMI_DB.prepare('SELECT payload FROM tasks').all<{ payload: string }>()
		).results.map((r) => r.payload)

	beforeAll(async () => {
		await setupFleetSchema()
		await setupTasksSchema()
		await setupSecretsSchema()
	})
	beforeEach(async () => {
		await clearFleet()
		await clearTasks()
		await clearSecrets()
		await env.FERMI_KV.delete('fleet:config')
	})

	it('without effort, the payload string and the launch result are exactly as before', async () => {
		const res = await launch({ model: 'claude-haiku-4-5', repo: 'o/r' })
		expect(await taskPayloads()).toEqual([
			'{"prompt":"build feature X end to end","proof_contract":"{\\"kind\\":\\"artifact\\",\\"name\\":\\"out.txt\\",\\"min_bytes\\":1}","route":"claude","model":"claude-haiku-4-5","skills":[],"sessions":[],"repo":"o/r","branch":null}',
		])
		expect(Object.keys(res)).toEqual(['ok', 'agent_id', 'queue', 'task_id', 'status', 'provision'])
	})

	it('puts a valid effort in the payload and the result, changing nothing else', async () => {
		for (const [route, effort] of [
			['claude', 'low'],
			['claude', 'medium'],
			['antigravity', 'high'],
		]) {
			await clearTasks()
			const plain = await launch({ route })
			const res = await launch({ route, effort })
			expect(res).toMatchObject({ ok: true, effort })
			const [before, after] = (await taskPayloads()).map((p) => JSON.parse(p))
			expect([before, after].filter((p) => 'effort' in p)).toHaveLength(1)
			const withEffort = 'effort' in before ? before : after
			const without = 'effort' in before ? after : before
			expect(withEffort).toEqual({ ...without, effort })
			if (!plain.ok || !res.ok) throw new Error('launch refused')
			const a = await getCloudAgent(env.FERMI_DB, plain.agent_id)
			const b = await getCloudAgent(env.FERMI_DB, res.agent_id)
			expect([b?.route, b?.account]).toEqual([a?.route, a?.account])
		}
	})

	it('refuses bad levels, routes and models before creating anything', async () => {
		const levels = { ok: false, error: 'invalid_effort', allowed: ['low', 'medium', 'high'] }
		for (const effort of ['max', 'xhigh', 'HIGH', '', null, 2, true, ['high'], { level: 'high' }]) {
			expect(await launch({ effort }), JSON.stringify(effort)).toEqual(levels)
		}
		for (const route of ['codex', 'grok']) {
			expect(await launch({ route, effort: 'high' })).toEqual({
				ok: false,
				error: 'effort_route_unsupported',
				route,
				supported: ['claude', 'antigravity'],
			})
		}
		expect(await launch({ model: 'claude-haiku-4-5', effort: 'high' })).toEqual({
			ok: false,
			error: 'effort_model_unsupported',
			model: 'claude-haiku-4-5',
			supported: ['Fable', 'Opus 4.6+', 'Sonnet 4.6+', 'Haiku 5.5+'],
		})
		expect(await taskPayloads()).toEqual([])
		expect(await listCloudAgents(env.FERMI_DB)).toEqual([])
	})

	it('judges the fleet default model when the launch names none', async () => {
		await env.FERMI_KV.put('fleet:config', JSON.stringify({ claude_model: 'claude-opus-4-5' }))
		for (const model of [undefined, '']) {
			expect(await launch({ model, effort: 'low' })).toMatchObject({
				ok: false,
				error: 'effort_model_unsupported',
				model: 'claude-opus-4-5',
			})
		}
		// The launch model wins over the default, and antigravity ignores the claude default.
		expect(await launch({ model: 'claude-opus-5-6', effort: 'low' })).toMatchObject({ ok: true })
		expect(await launch({ route: 'antigravity', effort: 'low' })).toMatchObject({ ok: true })
	})

	it('knows which Claude models support effort', async () => {
		const table: [string, boolean][] = [
			[(await getFleetConfig(env)).claude_model, true],
			['claude-fable-5', true],
			['claude-fable-5-1', true],
			['claude-opus-5-6', true],
			['claude-opus-5-6[1m]', true],
			['claude-opus-5', true],
			['claude-opus-4-6', true],
			['claude-opus-4-6-20260205', true],
			['claude-opus-4-5', false],
			['claude-opus-4-5-20251101', false],
			['claude-opus-4-20250514', false],
			['claude-sonnet-5-6', true],
			['claude-sonnet-4-6[1m]', true],
			['claude-sonnet-4-5', false],
			['claude-sonnet-4-20250514', false],
			['claude-haiku-5-5', true],
			['claude-haiku-6', true],
			['claude-haiku-5', false],
			['claude-haiku-4-5', false],
			['claude-haiku-4-5-20251001', false],
			['claude-3-7-sonnet-20250219', false],
			['claude-opus-4-6[2m]', false],
			['opus', false],
			['gpt-6-astra', false],
			['', false],
		]
		for (const [model, supported] of table) {
			expect(claudeModelSupportsEffort(model), model).toBe(supported)
		}
	})

	it('the MCP schema takes the three levels and leaves an absent effort absent', () => {
		const schema = z.object(cloudAgentLaunchSchema)
		expect(schema.parse({ ...base, effort: 'medium' }).effort).toBe('medium')
		expect(schema.parse(base)).not.toHaveProperty('effort')
		for (const effort of ['max', null, 1]) {
			expect(schema.safeParse({ ...base, effort }).success).toBe(false)
		}
	})
})

describe('grok harness choice (#125)', () => {
	const base = {
		prompt: 'build feature X end to end',
		proof_contract: '{"kind":"artifact","name":"out.txt","min_bytes":1}',
	}
	const ROUTES = ['claude', 'codex', 'grok', 'antigravity']
	const PLAIN_KEYS = ['ok', 'agent_id', 'queue', 'task_id', 'status', 'provision']
	const plainPayload = (route: string) =>
		`{"prompt":"build feature X end to end","proof_contract":"{\\"kind\\":\\"artifact\\",\\"name\\":\\"out.txt\\",\\"min_bytes\\":1}","route":"${route}","model":null,"skills":[],"sessions":[],"repo":null,"branch":null}`
	/** The admin endpoint hands launchCloudAgent raw JSON, so tests bypass the input type. */
	const launch = (input: Record<string, unknown>) =>
		launchCloudAgent(env, { ...base, ...input } as unknown as LaunchInput)
	/** Launches and returns the answer with the raw payload of the task it made. */
	const launched = async (input: Record<string, unknown>) => {
		const res = await launch(input)
		if (!res.ok) throw new Error(`launch refused: ${res.error}`)
		const task = await env.FERMI_DB.prepare('SELECT payload FROM tasks WHERE id = ?1')
			.bind(res.task_id)
			.first<{ payload: string }>()
		return { res, payload: task?.payload ?? '' }
	}
	const expectNothingCreated = async () => {
		for (const table of ['tasks', 'cloud_agents', 'boxes']) {
			const row = await env.FERMI_DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()
			expect(row, table).toEqual({ n: 0 })
		}
	}

	beforeAll(async () => {
		await setupFleetSchema()
		await setupTasksSchema()
		await setupSecretsSchema()
	})
	beforeEach(async () => {
		await clearFleet()
		await clearTasks()
		await clearSecrets()
		await env.FERMI_KV.delete('fleet:config')
	})

	it('without a harness, payload and answer are exactly as before on every route', async () => {
		expect((await getFleetConfig(env)).grok_harness).toBe('claude-code')
		for (const route of ROUTES) {
			const { res, payload } = await launched({ route })
			expect(payload).toBe(plainPayload(route))
			expect(Object.keys(res)).toEqual(PLAIN_KEYS)
		}
	})

	it('carries a named harness in the payload and the answer, changing nothing else', async () => {
		for (const harness of ['claude-code', 'grok-build']) {
			const { res, payload } = await launched({ route: 'grok', harness })
			expect(JSON.parse(payload)).toEqual({ ...JSON.parse(plainPayload('grok')), harness })
			expect(res).toMatchObject({ harness })
		}
	})

	it('refuses an unknown harness or another route before creating anything', async () => {
		for (const harness of ['hbar', 'Grok-Build', '', null, 1, true, ['grok-build']]) {
			expect(await launch({ route: 'grok', harness }), JSON.stringify(harness)).toEqual({
				ok: false,
				error: 'invalid_harness',
				allowed: ['claude-code', 'grok-build'],
			})
		}
		for (const route of [undefined, 'claude', 'codex', 'antigravity']) {
			for (const harness of ['claude-code', 'grok-build']) {
				expect(await launch({ route, harness })).toEqual({
					ok: false,
					error: 'harness_route_unsupported',
					route: route ?? 'claude',
					supported: ['grok'],
				})
			}
		}
		await expectNothingCreated()
	})

	it('takes effort on route grok only with grok-build', async () => {
		const { res, payload } = await launched({
			route: 'grok',
			harness: 'grok-build',
			effort: 'high',
		})
		expect(res).toMatchObject({ effort: 'high', harness: 'grok-build' })
		expect(JSON.parse(payload)).toMatchObject({ effort: 'high', harness: 'grok-build' })
		await clearFleet()
		await clearTasks()

		for (const harness of [undefined, 'claude-code']) {
			expect(await launch({ route: 'grok', harness, effort: 'high' })).toEqual({
				ok: false,
				error: 'effort_route_unsupported',
				route: 'grok',
				supported: ['claude', 'antigravity'],
			})
		}
		expect(await launch({ route: 'grok', harness: 'grok-build', effort: 'max' })).toMatchObject({
			error: 'invalid_effort',
		})
		await expectNothingCreated()
	})

	it('the fleet setting picks grok-build for plain grok launches; an explicit choice wins', async () => {
		expect(await updateFleetConfig(env, { grok_harness: 'grok-build' })).toMatchObject({ ok: true })
		const plain = await launched({ route: 'grok', effort: 'low' })
		expect(plain.res).toMatchObject({ harness: 'grok-build', effort: 'low' })
		expect(JSON.parse(plain.payload)).toMatchObject({ harness: 'grok-build', effort: 'low' })

		const explicit = await launched({ route: 'grok', harness: 'claude-code' })
		expect(explicit.res).toMatchObject({ harness: 'claude-code' })
		expect(JSON.parse(explicit.payload).harness).toBe('claude-code')
		expect(await launch({ route: 'grok', harness: 'claude-code', effort: 'low' })).toMatchObject({
			error: 'effort_route_unsupported',
		})

		for (const route of ROUTES.filter((r) => r !== 'grok')) {
			expect((await launched({ route })).payload).toBe(plainPayload(route))
		}

		// The way back, without a deploy.
		expect(await updateFleetConfig(env, { grok_harness: 'claude-code' })).toMatchObject({
			ok: true,
		})
		expect((await launched({ route: 'grok' })).payload).toBe(plainPayload('grok'))
	})

	it('grok_harness accepts only the two harnesses', async () => {
		const config = await getFleetConfig(env)
		for (const grok_harness of ['hbar', '', null, 1]) {
			expect(validateFleetConfigPatch(config, { grok_harness })).toEqual({
				ok: false,
				error: 'grok_harness must be one of claude-code, grok-build',
			})
		}
	})

	it('the MCP schema takes the two harnesses and leaves an absent one absent', () => {
		const schema = z.object(cloudAgentLaunchSchema)
		expect(schema.parse({ ...base, route: 'grok', harness: 'grok-build' }).harness).toBe(
			'grok-build',
		)
		expect(schema.parse(base)).not.toHaveProperty('harness')
		for (const harness of ['hbar', null, 1]) {
			expect(schema.safeParse({ ...base, route: 'grok', harness }).success).toBe(false)
		}
	})
})
