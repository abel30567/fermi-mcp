import { env, fetchMock } from 'cloudflare:test'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { handleFleetReaper } from '../src/cron/fleet-reaper.ts'
import {
	COLAB_OAUTH_SECRET,
	type SocketLike,
	assignRuntime,
	bootLauncherCode,
	bootstrapRuntime,
	colabAccessToken,
	isRuntimeGone,
	notebookHash,
	unassignRuntime,
} from '../src/lib/colab.ts'
import { getFleetConfig, validateFleetConfigPatch } from '../src/lib/fleet-config.ts'
import { launchCloudAgent } from '../src/lib/fleet-launch.ts'
import { createCloudAgent, getBox, getCloudAgent, registerBox } from '../src/lib/fleet-store.ts'
import { colabBootScript, dispatchProvision, dispatchTeardown } from '../src/lib/provisioner.ts'
import { putSecret } from '../src/lib/secrets-store.ts'
import { clearFleet, clearSecrets, setupFleetSchema, setupSecretsSchema } from './setup-d1.ts'

const ACCESS = 'ya29.access-token'
const REFRESH = 'refresh-token-secret'
const PROXY = { url: 'https://8080-m-s-1.colab.dev', token: 'proxy-token' }

type Reply = { status: number; body: string }

/** In-memory Colab + Google token + EC2 endpoint, served through fetchMock. */
class FakeColab {
	assignments = new Map<string, { nbh: string }>()
	assignStatus = 200
	kernelStatus = 201
	listStatus = 200
	unassignKeeps = false
	/** POST assign answers 500 (GET still hands out the XSRF token). */
	assignPostStatus = 200
	/** GET assign returns an existing assignment for the notebook hash. */
	existing = false
	/** POST assign returns an endpoint but no runtimeProxyInfo. */
	noProxy = false
	/** Serve /tun/m/* bodies without the XSSI prefix. */
	rawJson = false
	tokenStatus = 200
	calls: { method: string; url: string; headers: Record<string, string> }[] = []
	private n = 0

	/** Synchronous so fetchMock can serve it; returns the status and raw body. */
	handle(url: URL, method: string, headers: Record<string, string>): Reply {
		this.calls.push({ method, url: url.toString(), headers })
		const xssi = (body: unknown, status = 200) => ({
			status,
			body: `${this.rawJson ? '' : ")]}'\n"}${JSON.stringify(body)}`,
		})
		// Error bodies echo credentials, so a test can prove they never reach a result.
		const leaky = (status: number) => ({ status, body: `denied ${ACCESS} ${REFRESH}` })
		const json = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) })
		const empty = (status: number) => ({ status, body: '' })
		if (url.hostname === 'oauth2.googleapis.com') {
			if (this.tokenStatus !== 200) return leaky(this.tokenStatus)
			return json({ access_token: ACCESS, expires_in: 3599 })
		}
		if (url.hostname.endsWith('amazonaws.com'))
			return { status: 200, body: '<instanceId>i-fallback</instanceId>' }
		if (url.hostname === PROXY.url.slice(8)) {
			if (method === 'POST' && url.pathname === '/api/kernels')
				return json({ id: 'k1' }, this.kernelStatus)
			return empty(204)
		}
		const path = url.pathname.replace('/tun/m/', '')
		if (path === 'assign') {
			if (this.assignStatus !== 200) return leaky(this.assignStatus)
			if (method === 'GET' && this.existing)
				return xssi({ endpoint: 'm-s-old', runtimeProxyInfo: { ...PROXY } })
			if (method === 'GET')
				return xssi({
					acc: 'NONE',
					nbh: url.searchParams.get('nbh'),
					token: 'xsrf-1',
					variant: 'DEFAULT',
				})
			if (this.assignPostStatus !== 200) return leaky(this.assignPostStatus)
			const endpoint = `m-s-${++this.n}`
			this.assignments.set(endpoint, { nbh: url.searchParams.get('nbh') ?? '' })
			if (this.noProxy) return xssi({ endpoint, accelerator: 'NONE' })
			return xssi({
				endpoint,
				accelerator: 'NONE',
				variant: 0,
				runtimeProxyInfo: { ...PROXY, tokenExpiresInSeconds: 3600 },
			})
		}
		if (path === 'assignments') {
			if (this.listStatus !== 200) return empty(this.listStatus)
			return xssi({ assignments: [...this.assignments.keys()].map((endpoint) => ({ endpoint })) })
		}
		if (path.startsWith('unassign/')) {
			const endpoint = decodeURIComponent(path.slice('unassign/'.length))
			if (!this.assignments.has(endpoint)) return empty(404)
			if (method === 'GET') return xssi({ token: 'xsrf-2' })
			if (!this.unassignKeeps) this.assignments.delete(endpoint)
			return xssi({})
		}
		return { status: 599, body: 'unexpected' }
	}
}

/** A kernel socket that answers the execute_request with `status`. */
function fakeSocket(status: 'ok' | 'error' = 'ok') {
	const sent: { header: { msg_id: string }; content: { code: string } }[] = []
	const open = async (url: string, headers: Record<string, string>) => {
		open.url = url
		open.headers = headers
		const listeners: Record<string, ((e: { data: unknown }) => void)[]> = {}
		const ws: SocketLike = {
			send(data) {
				const msg = JSON.parse(data)
				sent.push(msg)
				queueMicrotask(() => {
					for (const fn of listeners.message ?? [])
						fn({
							data: JSON.stringify({
								msg_type: 'execute_reply',
								parent_header: { msg_id: msg.header.msg_id },
								content: status === 'ok' ? { status } : { status, ename: 'OSError' },
							}),
						})
				})
			},
			close() {},
			addEventListener(type: string, fn: (e: { data: unknown }) => void) {
				listeners[type] = [...(listeners[type] ?? []), fn]
			},
		}
		return ws
	}
	open.url = ''
	open.headers = {} as Record<string, string>
	return { open, sent }
}

const PIN = { runner_ref: 'a'.repeat(40), runner_sha256: 'b'.repeat(64) }
const PROOF = '{"kind":"artifact","name":"out.txt","min_bytes":1}'
let fake: FakeColab

async function useColab(config: Record<string, unknown> = {}) {
	await env.FERMI_KV.put(
		'fleet:config',
		JSON.stringify({ ...PIN, provider: 'colab', mcp_base_url: 'https://fermi.example', ...config }),
	)
	await putSecret(
		{
			name: COLAB_OAUTH_SECRET,
			scope: 'app',
			value: JSON.stringify({ client_id: 'cid', client_secret: 'cs', refresh_token: REFRESH }),
		},
		env,
	)
}

async function newAgent(id: string, route: 'claude' | 'antigravity' | 'codex' | 'grok' = 'claude') {
	return createCloudAgent(env.FERMI_DB, {
		id,
		queue: `agent:${id}`,
		prompt: 'p',
		proofContract: PROOF,
		route,
	})
}

const ORIGINS = [
	'https://oauth2.googleapis.com',
	'https://colab.research.google.com',
	PROXY.url,
	'https://ec2.us-east-1.amazonaws.com',
]

/** undici hands headers over as an object or a flat [k, v, ...] list. */
function headerRecord(h: unknown): Record<string, string> {
	const out: Record<string, string> = {}
	if (Array.isArray(h))
		for (let i = 0; i < h.length; i += 2) out[String(h[i]).toLowerCase()] = String(h[i + 1])
	else if (h && typeof h === 'object')
		for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v)
	return out
}

beforeAll(async () => {
	await setupFleetSchema()
	await setupSecretsSchema()
	fetchMock.activate()
	fetchMock.disableNetConnect()
	// One persisted interceptor per origin, delegating to the current test's fake.
	for (const origin of ORIGINS)
		fetchMock
			.get(origin)
			.intercept({ path: () => true, method: () => true })
			.reply((opts) => {
				const r = fake.handle(new URL(opts.path, origin), opts.method, headerRecord(opts.headers))
				return { statusCode: r.status, data: r.body }
			})
			.persist()
})

beforeEach(async () => {
	await clearFleet()
	await clearSecrets()
	await env.FERMI_KV.delete('fleet:config')
	fake = new FakeColab()
})

describe('colab client', () => {
	it('pads the notebook hash like google-colab-cli', () => {
		expect(notebookHash('12345678-1234-1234-1234-123456789abc')).toBe(
			'12345678_1234_1234_1234_123456789abc........',
		)
	})

	it('refreshes the access token from the stored bundle', async () => {
		expect(
			await colabAccessToken({ client_id: 'c', client_secret: 's', refresh_token: 'r' }),
		).toEqual({
			ok: true,
			token: ACCESS,
		})
	})

	it('assigns with a GET for the XSRF token, then a POST carrying it', async () => {
		const res = await assignRuntime(ACCESS, { notebookHash: 'nbh-1' })
		expect(res).toMatchObject({ ok: true, endpoint: 'm-s-1', proxy: PROXY })
		const tun = fake.calls.filter((c) => c.url.includes('/tun/m/assign'))
		expect(tun.map((c) => c.method)).toEqual(['GET', 'POST'])
		expect(tun[1].headers['x-goog-colab-token']).toBe('xsrf-1')
		expect(tun[1].headers.authorization).toBe(`Bearer ${ACCESS}`)
		expect(new URL(tun[1].url).searchParams.get('authuser')).toBe('0')
	})

	it('maps 412 to colab_too_many_assignments', async () => {
		fake.assignStatus = 412
		expect(await assignRuntime(ACCESS, { notebookHash: 'n' })).toEqual({
			ok: false,
			error: 'colab_too_many_assignments',
		})
	})

	it('reuses an existing assignment from the GET without a POST', async () => {
		fake.existing = true
		expect(await assignRuntime(ACCESS, { notebookHash: 'n' })).toEqual({
			ok: true,
			endpoint: 'm-s-old',
			proxy: PROXY,
		})
		const tun = fake.calls.filter((c) => c.url.includes('/tun/m/assign'))
		expect(tun.map((c) => c.method)).toEqual(['GET'])
	})

	it('maps an assign 5xx to its status without the access token', async () => {
		fake.assignStatus = 503
		const pre = await assignRuntime(ACCESS, { notebookHash: 'n' })
		fake.assignStatus = 200
		fake.assignPostStatus = 500
		const post = await assignRuntime(ACCESS, { notebookHash: 'n' })
		expect([pre, post]).toEqual([
			{ ok: false, error: 'colab_http_503' },
			{ ok: false, error: 'colab_http_500' },
		])
		expect(JSON.stringify([pre, post])).not.toContain(ACCESS)
	})

	it('parses a body without the XSSI prefix', async () => {
		fake.rawJson = true
		expect(await assignRuntime(ACCESS, { notebookHash: 'n' })).toMatchObject({
			ok: true,
			endpoint: 'm-s-1',
			proxy: PROXY,
		})
	})

	it('hands back the endpoint of an assign body without runtimeProxyInfo', async () => {
		fake.noProxy = true
		expect(await assignRuntime(ACCESS, { notebookHash: 'n' })).toEqual({
			ok: false,
			error: 'colab_bad_assign_response',
			endpoint: 'm-s-1',
		})
	})

	it('surfaces a token refresh failure without the refresh token', async () => {
		fake.tokenStatus = 401
		const res = await colabAccessToken({
			client_id: 'c',
			client_secret: 's',
			refresh_token: REFRESH,
		})
		expect(res).toEqual({ ok: false, error: 'google_token_http_401' })
		expect(JSON.stringify(res)).not.toContain(REFRESH)
	})

	it('maps a failed WebSocket upgrade without the thrown text', async () => {
		const thrower = (message: string) => async () => {
			throw new Error(message)
		}
		const upgrade = await bootstrapRuntime(PROXY, 'echo hi', {
			openSocket: thrower(`colab_ws_upgrade_502 ${PROXY.token}`),
		})
		const generic = await bootstrapRuntime(PROXY, 'echo hi', {
			openSocket: thrower(`boom ${PROXY.token}`),
		})
		expect([upgrade, generic]).toEqual([
			{ ok: false, error: 'colab_ws_upgrade_502' },
			{ ok: false, error: 'colab_ws_failed' },
		])
		expect(JSON.stringify([upgrade, generic])).not.toContain(PROXY.token)
	})

	it('times out when no execute_reply arrives', async () => {
		const silent: SocketLike = { send() {}, close() {}, addEventListener() {} }
		expect(
			await bootstrapRuntime(PROXY, 'echo hi', { openSocket: async () => silent, timeoutMs: 30 }),
		).toEqual({ ok: false, error: 'colab_exec_timeout' })
	})

	it('unassigns with the XSRF token and confirms against the assignment list', async () => {
		fake.assignments.set('m-s-9', { nbh: 'n' })
		expect(await unassignRuntime(ACCESS, 'm-s-9')).toEqual({ ok: true })
		const post = fake.calls.find((c) => c.method === 'POST' && c.url.includes('/unassign/'))
		expect(post?.headers['x-goog-colab-token']).toBe('xsrf-2')
		expect(await isRuntimeGone(ACCESS, 'm-s-9')).toEqual({ confirmed: true })
		// Already gone: unassign is a no-op success.
		expect(await unassignRuntime(ACCESS, 'm-s-9')).toEqual({ ok: true })
	})

	it('reports unconfirmed when the assignment list fails to load', async () => {
		fake.listStatus = 500
		expect(await isRuntimeGone(ACCESS, 'm-s-1')).toEqual({
			confirmed: false,
			error: 'colab_http_500',
		})
	})

	it('boots by running a detached launcher in a fresh kernel', async () => {
		const sock = fakeSocket()
		const res = await bootstrapRuntime(PROXY, 'echo hi', { openSocket: sock.open })
		expect(res).toEqual({ ok: true })
		expect(sock.open.url).toBe(
			`${PROXY.url}/api/kernels/k1/channels?session_id=${sock.open.url.split('=')[1]}`,
		)
		expect(sock.open.headers['x-colab-runtime-proxy-token']).toBe(PROXY.token)
		expect(sock.sent[0].content.code).toBe(bootLauncherCode('echo hi'))
		expect(sock.sent[0].content.code).toContain('start_new_session=True')
		expect(fake.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/kernels/k1'))).toBe(
			true,
		)
	})

	it('surfaces a failed launcher without leaking the proxy token', async () => {
		const res = await bootstrapRuntime(PROXY, 'echo hi', { openSocket: fakeSocket('error').open })
		expect(res).toEqual({ ok: false, error: 'colab_exec_OSError' })
		fake.kernelStatus = 403
		const denied = await bootstrapRuntime(PROXY, 'echo hi', { openSocket: fakeSocket().open })
		expect(denied).toEqual({ ok: false, error: 'colab_kernel_http_403' })
		expect(JSON.stringify([res, denied])).not.toContain(PROXY.token)
	})
})

describe('colab boot script', () => {
	const pin = { ref: 'a'.repeat(40), files: { 'box-runner.mjs': 'b'.repeat(64) } }
	const base = {
		boxId: 'box-1',
		agentId: 'ca_1',
		queue: 'agent:ca_1',
		ttlSeconds: 3600,
		mcpBaseUrl: 'https://fermi.example',
		boxToken: 'box-1.secret',
		claudeModel: null,
		runnerPin: pin,
	}

	it('verifies the pinned runner before the box token lands, as on EC2', () => {
		const script = colabBootScript({ ...base, route: 'claude', claudeModel: 'm' })
		expect(script.indexOf('sha256sum -c')).toBeGreaterThan(0)
		expect(script.indexOf('sha256sum -c')).toBeLessThan(script.indexOf('FERMI_BOX_TOKEN='))
		expect(script.indexOf('rm -f "$0"')).toBeLessThan(script.indexOf('FERMI_BOX_TOKEN='))
		expect(script).toContain('FERMI_SANDBOX_PROC=bind')
		expect(script).toContain('CLAUDE_MODEL=m')
		expect(script).toContain('npm install -g --silent @anthropic-ai/claude-code@')
		expect(script).toContain('runuser -u fermi')
		expect(script).not.toContain('antigravity')
	})

	it('installs the SHA-512-verified Antigravity CLI and model for the antigravity route', () => {
		const script = colabBootScript({
			...base,
			route: 'antigravity',
			antigravityModel: 'gemini-4-neon',
		})
		expect(script).toContain('ANTIGRAVITY_MODEL=gemini-4-neon')
		expect(script).toContain('sha512sum -c -')
		expect(script).toContain('/opt/fermi/antigravity/antigravity')
		expect(script).not.toContain('claude-code')
	})
})

describe('colab provisioning', () => {
	it('provisions a colab box: endpoint as instance_ref, booted, agent started', async () => {
		await useColab()
		const agent = await newAgent('ca_colab1')
		const sock = fakeSocket()
		const out = await dispatchProvision(env, agent, { openSocket: sock.open })
		expect(out).toMatchObject({ dispatched: true, provider: 'colab', instance_ref: 'm-s-1' })
		const box = await getBox(env.FERMI_DB, out.box_id as string)
		expect(box).toMatchObject({ provider: 'colab', instance_ref: 'm-s-1', status: 'provisioning' })
		expect(JSON.parse(box?.meta ?? '{}').token_hash).toMatch(/^[0-9a-f]{64}$/)
		expect((await getCloudAgent(env.FERMI_DB, 'ca_colab1'))?.box_id).toBe(out.box_id)
		expect(sock.sent).toHaveLength(1)
	})

	it('carries the antigravity install and model into the colab boot', async () => {
		await useColab({ antigravity_model: 'gemini-4-carbon' })
		const sock = fakeSocket()
		await dispatchProvision(env, await newAgent('ca_agy1', 'antigravity'), {
			openSocket: sock.open,
		})
		const code = sock.sent[0].content.code
		const b64 = code.match(/b64decode\("([^"]+)"\)/)?.[1] ?? ''
		const script = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))
		expect(script).toContain('ANTIGRAVITY_MODEL=gemini-4-carbon')
		expect(script).toContain('sha512sum -c -')
		expect(script).toContain('ROUTE=antigravity')
	})

	it('fails a strict colab launch on 412 and leaves no box row', async () => {
		await useColab()
		fake.assignStatus = 412
		const out = await dispatchProvision(env, await newAgent('ca_full'), {
			openSocket: fakeSocket().open,
		})
		expect(out).toEqual({
			dispatched: false,
			reason: 'colab_too_many_assignments',
			provider: 'colab',
		})
		expect(await getBox(env.FERMI_DB, 'box-full')).toBeNull()
	})

	it('falls back to EC2 on 412 in colab-with-aws-fallback mode', async () => {
		await useColab({ provider: 'colab-with-aws-fallback', default_env: 'base' })
		await env.FERMI_KV.put('cloudenv:base', JSON.stringify({ image_ref: 'ami-1' }))
		await putSecret({ name: 'AWS_ACCESS_KEY_ID', scope: 'app', value: 'AKIA' }, env)
		await putSecret({ name: 'AWS_SECRET_ACCESS_KEY', scope: 'app', value: 'sk' }, env)
		fake.assignStatus = 412
		const out = await dispatchProvision(env, await newAgent('ca_fb', 'antigravity'), {
			openSocket: fakeSocket().open,
		})
		expect(out).toMatchObject({ dispatched: true, provider: 'aws', instance_ref: 'i-fallback' })
		expect(await getBox(env.FERMI_DB, out.box_id as string)).toMatchObject({ provider: 'aws' })
	})

	it('treats colab_max_concurrent as a cap before calling Colab', async () => {
		await useColab({ colab_max_concurrent: 1 })
		await registerBox(env.FERMI_DB, { boxId: 'box-busy', provider: 'colab', instanceRef: 'm-s-0' })
		const out = await dispatchProvision(env, await newAgent('ca_cap'), {
			openSocket: fakeSocket().open,
		})
		expect(out).toMatchObject({ dispatched: false, reason: 'colab_concurrency_cap' })
		expect(fake.calls.some((c) => c.url.includes('/tun/m/assign'))).toBe(false)
	})

	it('unassigns and destroys the box when the boot fails', async () => {
		await useColab()
		const out = await dispatchProvision(env, await newAgent('ca_bootfail'), {
			openSocket: fakeSocket('error').open,
		})
		expect(out).toMatchObject({
			dispatched: false,
			reason: 'colab_exec_OSError',
			provider: 'colab',
		})
		expect(fake.assignments.size).toBe(0)
		expect((await getBox(env.FERMI_DB, out.box_id as string))?.status).toBe('destroyed')
	})

	it('needs the COLAB_OAUTH secret', async () => {
		await useColab()
		await clearSecrets()
		const out = await dispatchProvision(env, await newAgent('ca_nocreds'))
		expect(out).toMatchObject({ dispatched: false, reason: 'colab_credentials_missing' })
	})

	it('rejects an unsupported route at launch on a colab-only fleet', async () => {
		await useColab()
		expect(
			await launchCloudAgent(env, { prompt: 'p', proof_contract: PROOF, route: 'codex' }),
		).toEqual({
			ok: false,
			error: 'colab_route_unsupported',
			route: 'codex',
			supported: ['claude', 'antigravity'],
		})
	})

	it('still checks the alternate antigravity account token at launch on colab', async () => {
		await useColab()
		const res = await launchCloudAgent(env, {
			prompt: 'p',
			proof_contract: PROOF,
			route: 'antigravity',
			account: 'alt',
		})
		expect(res).toEqual({
			ok: false,
			error: 'account_token_not_configured',
			missing: ['AGY_ACP_TOKEN_ALT'],
		})
	})

	it('tears a colab box down by unassigning its runtime', async () => {
		await useColab()
		fake.assignments.set('m-s-7', { nbh: 'n' })
		await registerBox(env.FERMI_DB, { boxId: 'box-td', provider: 'colab', instanceRef: 'm-s-7' })
		await newAgent('ca_td')
		await env.FERMI_DB.prepare("UPDATE cloud_agents SET box_id = 'box-td' WHERE id = 'ca_td'").run()
		const agent = await getCloudAgent(env.FERMI_DB, 'ca_td')
		const out = await dispatchTeardown(env, agent as NonNullable<typeof agent>)
		expect(out).toMatchObject({ dispatched: true, box_id: 'box-td', instance_ref: 'm-s-7' })
		expect(fake.assignments.has('m-s-7')).toBe(false)
		expect((await getBox(env.FERMI_DB, 'box-td'))?.status).toBe('destroyed')
	})
})

describe('colab provisioning edge cases', () => {
	async function awsFallback(config: Record<string, unknown> = {}) {
		await useColab({ provider: 'colab-with-aws-fallback', default_env: 'base', ...config })
		await env.FERMI_KV.put('cloudenv:base', JSON.stringify({ image_ref: 'ami-1' }))
		await putSecret({ name: 'AWS_ACCESS_KEY_ID', scope: 'app', value: 'AKIA' }, env)
		await putSecret({ name: 'AWS_SECRET_ACCESS_KEY', scope: 'app', value: 'sk' }, env)
	}
	const assignCalls = () => fake.calls.filter((c) => c.url.includes('/tun/m/assign')).length
	const unassignPosts = () =>
		fake.calls.filter((c) => c.method === 'POST' && c.url.includes('/tun/m/unassign/')).length
	const backdate = (boxId: string) =>
		env.FERMI_DB.prepare('UPDATE boxes SET created_at = ?1 WHERE box_id = ?2')
			.bind(Date.now() - 60 * 60_000, boxId)
			.run()

	it('treats a malformed or incomplete COLAB_OAUTH as missing credentials', async () => {
		for (const value of ['not-json cs-secret', JSON.stringify({ client_id: 'cid-secret' })]) {
			await useColab()
			await putSecret({ name: COLAB_OAUTH_SECRET, scope: 'app', value }, env)
			const out = await dispatchProvision(env, await newAgent(`ca_bad${value.length}`))
			expect(out).toEqual({
				dispatched: false,
				reason: 'colab_credentials_missing',
				provider: 'colab',
			})
			expect(JSON.stringify(out)).not.toMatch(/secret/)
		}
		expect(fake.calls).toHaveLength(0)
	})

	it('fails a token refresh non-200 without the refresh token and leaves no box row', async () => {
		await useColab()
		fake.tokenStatus = 401
		const out = await dispatchProvision(env, await newAgent('ca_tok'))
		expect(out).toEqual({ dispatched: false, reason: 'google_token_http_401', provider: 'colab' })
		expect(JSON.stringify(out)).not.toContain(REFRESH)
		expect(await getBox(env.FERMI_DB, 'box-tok')).toBeNull()
	})

	it('rejects the grok route at launch on a colab-only fleet', async () => {
		await useColab()
		expect(
			await launchCloudAgent(env, { prompt: 'p', proof_contract: PROOF, route: 'grok' }),
		).toEqual({
			ok: false,
			error: 'colab_route_unsupported',
			route: 'grok',
			supported: ['claude', 'antigravity'],
		})
	})

	for (const route of ['codex', 'grok'] as const)
		it(`sends the ${route} route to EC2 in fallback mode without calling Colab`, async () => {
			await awsFallback()
			const out = await dispatchProvision(env, await newAgent(`ca_fb${route}`, route), {
				openSocket: fakeSocket().open,
			})
			expect(out).toMatchObject({ dispatched: true, provider: 'aws', instance_ref: 'i-fallback' })
			expect(assignCalls()).toBe(0)
		})

	it('sends a launch over the local colab cap to EC2 in fallback mode', async () => {
		await awsFallback({ colab_max_concurrent: 1 })
		await registerBox(env.FERMI_DB, { boxId: 'box-busy', provider: 'colab', instanceRef: 'm-s-0' })
		const out = await dispatchProvision(env, await newAgent('ca_fbcap'), {
			openSocket: fakeSocket().open,
		})
		expect(out).toMatchObject({ dispatched: true, provider: 'aws', box_id: 'box-fbcap' })
		expect(assignCalls()).toBe(0)
		expect(await getBox(env.FERMI_DB, 'box-fbcap')).toMatchObject({
			provider: 'aws',
			status: 'provisioning',
		})
	})

	it('unassigns the endpoint of a proxy-less assign before returning the error (F2)', async () => {
		await useColab()
		fake.noProxy = true
		const out = await dispatchProvision(env, await newAgent('ca_noproxy'), {
			openSocket: fakeSocket().open,
		})
		expect(out).toEqual({
			dispatched: false,
			reason: 'colab_bad_assign_response',
			provider: 'colab',
			box_id: 'box-noproxy',
		})
		expect(unassignPosts()).toBe(1)
		expect(fake.assignments.size).toBe(0)
		expect(await getBox(env.FERMI_DB, 'box-noproxy')).toMatchObject({
			instance_ref: 'm-s-1',
			status: 'destroyed',
		})
	})

	it('fails a box register before assigning any runtime (F1)', async () => {
		await useColab()
		// A leftover row for the same box id makes the INSERT fail.
		await registerBox(env.FERMI_DB, { boxId: 'box-dup', provider: 'colab' })
		await env.FERMI_DB.prepare(
			"UPDATE boxes SET status = 'destroyed' WHERE box_id = 'box-dup'",
		).run()
		const out = await dispatchProvision(env, await newAgent('ca_dup'), {
			openSocket: fakeSocket().open,
		})
		expect(out).toEqual({ dispatched: false, reason: 'box_register_failed', provider: 'colab' })
		expect(assignCalls()).toBe(0)
	})

	it('keeps a failed boot offline until the reaper confirms the unassign (F1)', async () => {
		await useColab()
		fake.unassignKeeps = true
		const out = await dispatchProvision(env, await newAgent('ca_bootkeep'), {
			openSocket: fakeSocket('error').open,
		})
		expect(out).toMatchObject({ dispatched: false, reason: 'colab_exec_OSError' })
		expect(fake.assignments.has('m-s-1')).toBe(true)
		expect((await getBox(env.FERMI_DB, 'box-bootkeep'))?.status).toBe('offline')

		fake.unassignKeeps = false
		await backdate('box-bootkeep')
		await handleFleetReaper(env)
		expect(unassignPosts()).toBe(2)
		expect(fake.assignments.size).toBe(0)
		expect((await getBox(env.FERMI_DB, 'box-bootkeep'))?.status).toBe('destroyed')
	})

	it('keeps a torn-down box out of destroyed until the reaper confirms the unassign (F1)', async () => {
		await useColab()
		fake.unassignKeeps = true
		fake.assignments.set('m-s-7', { nbh: 'n' })
		await registerBox(env.FERMI_DB, { boxId: 'box-tdk', provider: 'colab', instanceRef: 'm-s-7' })
		await newAgent('ca_tdk')
		// As cloud_agent_destroy does: agent and box destroyed before the teardown.
		await env.FERMI_DB.prepare(
			"UPDATE cloud_agents SET box_id = 'box-tdk', status = 'destroyed' WHERE id = 'ca_tdk'",
		).run()
		await env.FERMI_DB.prepare(
			"UPDATE boxes SET status = 'destroyed' WHERE box_id = 'box-tdk'",
		).run()
		const agent = await getCloudAgent(env.FERMI_DB, 'ca_tdk')
		const out = await dispatchTeardown(env, agent as NonNullable<typeof agent>)
		expect(out).toEqual({
			dispatched: false,
			reason: 'colab_unassign_unconfirmed',
			box_id: 'box-tdk',
		})
		expect((await getBox(env.FERMI_DB, 'box-tdk'))?.status).toBe('offline')

		fake.unassignKeeps = false
		await handleFleetReaper(env)
		expect(unassignPosts()).toBe(2)
		expect(fake.assignments.has('m-s-7')).toBe(false)
		expect((await getBox(env.FERMI_DB, 'box-tdk'))?.status).toBe('destroyed')
	})
})

describe('colab reaping', () => {
	async function staleColabBox(id: string, endpoint: string) {
		fake.assignments.set(endpoint, { nbh: 'n' })
		await registerBox(env.FERMI_DB, { boxId: id, provider: 'colab', instanceRef: endpoint })
		// Never heartbeated and past the provisioning grace.
		await env.FERMI_DB.prepare('UPDATE boxes SET created_at = ?1 WHERE box_id = ?2')
			.bind(Date.now() - 60 * 60_000, id)
			.run()
	}

	it('unassigns a reaped colab box and destroys it once Colab confirms', async () => {
		await useColab()
		await staleColabBox('box-r1', 'm-s-r1')
		await handleFleetReaper(env)
		expect(fake.assignments.has('m-s-r1')).toBe(false)
		expect((await getBox(env.FERMI_DB, 'box-r1'))?.status).toBe('destroyed')
	})

	it('keeps the box offline (retry next tick) while Colab still lists the runtime', async () => {
		await useColab()
		fake.unassignKeeps = true
		await staleColabBox('box-r2', 'm-s-r2')
		await handleFleetReaper(env)
		expect((await getBox(env.FERMI_DB, 'box-r2'))?.status).toBe('offline')
	})

	it('without Colab credentials, unassigns nothing and keeps the box live', async () => {
		await useColab()
		fake.assignments.set('m-s-human', { nbh: 'n' })
		await staleColabBox('box-r4', 'm-s-r4')
		await clearSecrets()
		await handleFleetReaper(env)
		expect(fake.calls.some((c) => c.url.includes('/tun/m/unassign/'))).toBe(false)
		expect((await getBox(env.FERMI_DB, 'box-r4'))?.status).toBe('offline')
		expect([...fake.assignments.keys()].sort()).toEqual(['m-s-human', 'm-s-r4'])
	})

	it('never touches Colab runtimes no box row names (interactive sessions)', async () => {
		await useColab()
		fake.assignments.set('m-s-human', { nbh: 'n' })
		await staleColabBox('box-r3', 'm-s-r3')
		await handleFleetReaper(env)
		expect(fake.assignments.has('m-s-human')).toBe(true)
	})
})

describe('colab fleet config', () => {
	it('defaults to aws and validates provider and colab_max_concurrent', async () => {
		const config = await getFleetConfig(env)
		expect(config).toMatchObject({ provider: 'aws', colab_max_concurrent: 2 })
		expect(validateFleetConfigPatch(config, { provider: 'gcp' })).toMatchObject({ ok: false })
		expect(validateFleetConfigPatch(config, { colab_max_concurrent: 0 })).toMatchObject({
			ok: false,
		})
		expect(
			validateFleetConfigPatch(config, {
				provider: 'colab-with-aws-fallback',
				colab_max_concurrent: 4,
			}),
		).toMatchObject({
			ok: true,
			patch: { provider: 'colab-with-aws-fallback', colab_max_concurrent: 4 },
		})
	})
})
