import { SELF, env, fetchMock, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sha256Hex } from '../../src/channels/box-gateway.ts'
import { createCloudAgent, registerBox } from '../../src/lib/fleet-store.ts'
import { getSecret, putSecret } from '../../src/lib/secrets-store.ts'
import type { TaskRow } from '../../src/lib/task-store.ts'

// The server renews the stored grok login itself, once at a time, and boxes get
// access they cannot renew (#122). Every login below is made up.

const SECRET = 'f'.repeat(64)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const MAX_TTL_S = 14_400

const at = (fromNow: number) => new Date(Date.now() + fromNow).toISOString().replace(/\.\d+Z$/, 'Z')

const login = (life: number, over: Record<string, unknown> = {}) => ({
	type: 'xai',
	access_token: 'fake-access-old',
	refresh_token: 'fake-refresh-old',
	id_token: 'fake-id-old',
	token_type: 'Bearer',
	expires_in: 21_600,
	expired: at(life),
	last_refresh: at(life - 6 * HOUR),
	email: 'owner@example.com',
	base_url: 'https://api.x.ai/v1',
	token_endpoint: 'https://auth.x.ai/oauth2/token',
	auth_kind: 'oauth',
	...over,
})

const answer = (over: Record<string, unknown> = {}) => ({
	access_token: 'fake-access-new',
	refresh_token: 'fake-refresh-new',
	id_token: 'fake-id-new',
	token_type: 'Bearer',
	expires_in: 21_600,
	...over,
})

const db = env.FERMI_DB
const store = (value: unknown) =>
	putSecret({ name: 'CPA_AUTH_XAI', scope: 'app', value: JSON.stringify(value) }, env)
const storedLogin = async () =>
	JSON.parse((await getSecret('CPA_AUTH_XAI', 'app', '', env))?.value ?? 'null')

const loginObject = () => {
	const ns = (env as unknown as { FLEET_DO: DurableObjectNamespace }).FLEET_DO
	return ns.get(ns.idFromName('xai-login'))
}

let boxes = 0
async function seedBox(
	opts: { route?: 'claude' | 'codex' | 'grok' | 'antigravity'; ttl?: number } = {},
): Promise<string> {
	const boxId = `box-login-${++boxes}`
	const agentId = `ca_${boxId}`
	await registerBox(db, {
		boxId,
		meta: { agent_id: agentId, token_hash: await sha256Hex(SECRET) },
	})
	await createCloudAgent(db, {
		id: agentId,
		queue: `agent:${agentId}`,
		prompt: 'p',
		proofContract: 'pc',
		route: opts.route ?? 'grok',
		ttlSeconds: opts.ttl ?? MAX_TTL_S,
	})
	return boxId
}

const post = (boxId: string, path: string, body: unknown = {}) =>
	SELF.fetch(`https://fermi.test${path}`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${boxId}.${SECRET}`, 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})

interface Answer {
	status: number
	raw: string
	error?: string
	login?: Record<string, unknown>
}

async function ask(boxId: string): Promise<Answer> {
	const res = await post(boxId, '/box/inference-auth')
	const raw = await res.text()
	const json = JSON.parse(raw) as { error?: string; secrets?: Record<string, string> }
	return {
		status: res.status,
		raw,
		error: json.error,
		login: json.secrets && JSON.parse(json.secrets.CPA_AUTH_XAI),
	}
}

/** Answer the next token requests with `reply`; returns the form bodies xAI saw. */
function onRenewal(
	reply: () => { statusCode: number; data?: unknown },
	delayMs = 1,
	origin = 'https://auth.x.ai',
	path = '/oauth2/token',
): URLSearchParams[] {
	const seen: URLSearchParams[] = []
	fetchMock
		.get(origin)
		.intercept({ path, method: 'POST' })
		.reply((opts) => {
			seen.push(new URLSearchParams(String(opts.body)))
			const { statusCode, data } = reply()
			return { statusCode, data: JSON.stringify(data ?? {}) }
		})
		.delay(delayMs)
		.persist()
	return seen
}

/** Messages posted to the owner's Telegram chat. */
async function onNotice(): Promise<string[]> {
	await env.FERMI_KV.put('config:daily_brief:chat_id', '1')
	const seen: string[] = []
	fetchMock
		.get('https://api.telegram.org')
		.intercept({ path: /sendMessage$/, method: 'POST' })
		.reply((opts) => {
			seen.push(String(JSON.parse(String(opts.body)).text))
			return { statusCode: 200, data: '{"ok":true}' }
		})
		.persist()
	return seen
}

const failStores = () =>
	db
		.prepare(
			"CREATE TRIGGER fail_login_store BEFORE UPDATE ON secrets BEGIN SELECT RAISE(ABORT, 'store down'); END",
		)
		.run()
const healStores = () => db.prepare('DROP TRIGGER IF EXISTS fail_login_store').run()

const failNotes = () =>
	db
		.prepare(
			"CREATE TRIGGER fail_login_note BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'fake-db down'); END",
		)
		.run()
const healNotes = () => db.prepare('DROP TRIGGER IF EXISTS fail_login_note').run()

/** The rows on the events queue of a box's agent, oldest first. */
const notes = async (boxId: string) =>
	(
		await db
			.prepare('SELECT * FROM tasks WHERE queue = ?1 ORDER BY created_at, rowid')
			.bind(`agent:ca_${boxId}:events`)
			.all<TaskRow>()
	).results
const noteTexts = async (boxId: string) => (await notes(boxId)).map((n) => n.payload)

const warnings = (about: RegExp) => logged.filter((line) => about.test(line))

/** Let the pause after a failed attempt run out. */
const endPause = () =>
	runInDurableObject(loginObject(), async (_o, state) => {
		const mark = await state.storage.get<Record<string, unknown>>('xai_login_mark')
		await state.storage.put('xai_login_mark', { ...mark, retry_at: 0 })
	})

/** Move the clock on; the mock is undone after each test. */
const passTime = (ms: number) => {
	const real = Date.now.bind(Date)
	vi.spyOn(Date, 'now').mockImplementation(() => real() + ms)
}

let logged: string[] = []

beforeEach(async () => {
	logged = []
	for (const level of ['log', 'info', 'warn', 'error'] as const) {
		vi.spyOn(console, level).mockImplementation((...args) => {
			logged.push(args.map(String).join(' '))
		})
	}
	await healStores()
	await healNotes()
	await db.batch(['cloud_agents', 'secrets', 'tasks'].map((t) => db.prepare(`DELETE FROM ${t}`)))
	for (const key of ['channel', 'chat_id', 'slack_channel']) {
		await env.FERMI_KV.delete(`config:daily_brief:${key}`)
	}
	await env.FERMI_KV.delete('fleet:config')
	await runInDurableObject(loginObject(), (_o, state) => state.storage.deleteAll())
	await putSecret({ name: 'CPA_API_KEY', scope: 'app', value: 'k' }, env)
})

afterEach(async () => {
	vi.restoreAllMocks()
	await healStores()
	await healNotes()
	await db.prepare('DELETE FROM cloud_agents').run()
	await db.prepare('DELETE FROM secrets').run()
	// Interceptors here persist; drop them so each test sees only its own.
	for (const origin of ['https://auth.x.ai', 'https://login.x.ai', 'https://api.telegram.org']) {
		const pool = fetchMock.get(origin) as unknown as Record<symbol, unknown[]>
		for (const key of Object.getOwnPropertySymbols(pool)) {
			if (String(key) === 'Symbol(dispatches)') pool[key].length = 0
		}
	}
	// No login, token or provider answer in any log line, whatever the test did.
	expect(logged.join('\n')).not.toMatch(/fake-/)
})

describe('grok login renewal', () => {
	it('renews once for several boxes at the same moment and gives all the same access', async () => {
		await store(login(5 * MINUTE))
		const seen = onRenewal(() => ({ statusCode: 200, data: answer() }), 50)
		const ids = await Promise.all(Array.from({ length: 6 }, () => seedBox()))

		const answers = await Promise.all(ids.map(ask))

		expect(seen.map((f) => Object.fromEntries(f))).toEqual([
			{
				grant_type: 'refresh_token',
				client_id: 'b1a00492-073a-47ea-816f-4c329264a828',
				refresh_token: 'fake-refresh-old',
			},
		])
		for (const a of answers) {
			expect(a.status).toBe(200)
			expect(a.login).toEqual(answers[0].login)
			expect(a.login?.access_token).toBe('fake-access-new')
			expect(a.raw).not.toMatch(/refresh_token|id_token|fake-refresh|fake-id/)
		}
		const stored = await storedLogin()
		expect(stored).toMatchObject({
			access_token: 'fake-access-new',
			refresh_token: 'fake-refresh-new',
			id_token: 'fake-id-new',
			email: 'owner@example.com',
			token_endpoint: 'https://auth.x.ai/oauth2/token',
		})
		const { refresh_token: _r, id_token: _i, ...rest } = stored
		expect(answers[0].login).toEqual(rest)
	})

	it('no agent can outlast its access, even at the largest allowed time limit', async () => {
		// Enough for the agent itself, but not for the 30 min margin.
		await store(login(MAX_TTL_S * 1000 + 20 * MINUTE))
		const seen = onRenewal(() => ({ statusCode: 200, data: answer() }))
		const { login: given } = await ask(await seedBox({ ttl: MAX_TTL_S }))
		expect(seen).toHaveLength(1)
		expect(Date.parse(String(given?.expired))).toBeGreaterThan(
			Date.now() + MAX_TTL_S * 1000 + 30 * MINUTE,
		)
	})

	it('leaves a login that lasts alone and strips only what could renew it', async () => {
		const fresh = login(MAX_TTL_S * 1000 + 31 * MINUTE)
		await store(fresh)
		const seen = onRenewal(() => ({ statusCode: 200, data: answer() }))
		const a = await ask(await seedBox())
		const { refresh_token: _r, id_token: _i, ...rest } = fresh
		expect(a.login).toEqual(rest)
		expect(seen).toHaveLength(0)
		expect(await storedLogin()).toEqual(fresh)
	})

	it('keeps the refresh token when xAI returns none', async () => {
		await store(login(0))
		onRenewal(() => ({ statusCode: 200, data: answer({ refresh_token: undefined }) }))
		expect((await ask(await seedBox())).login?.access_token).toBe('fake-access-new')
		expect((await storedLogin()).refresh_token).toBe('fake-refresh-old')
	})

	it('finds the token address by discovery when the login has none', async () => {
		await store(login(0, { token_endpoint: undefined }))
		fetchMock
			.get('https://auth.x.ai')
			.intercept({ path: '/.well-known/openid-configuration' })
			.reply(200, JSON.stringify({ token_endpoint: 'https://login.x.ai/token' }))
		const seen = onRenewal(
			() => ({ statusCode: 200, data: answer() }),
			1,
			'https://login.x.ai',
			'/token',
		)
		expect((await ask(await seedBox())).status).toBe(200)
		expect(seen).toHaveLength(1)
	})

	it.each(['http://auth.x.ai/oauth2/token', 'https://evil-x.ai/token', 'https://x.ai.test/token'])(
		'never sends the login to %s',
		async (token_endpoint) => {
			await store(login(0, { token_endpoint }))
			const outbound = vi.spyOn(globalThis, 'fetch')
			const a = await ask(await seedBox())
			expect(a).toMatchObject({ status: 503, error: 'xai_login_unavailable: bad_token_endpoint' })
			expect(outbound).not.toHaveBeenCalled()
		},
	)

	it('retries a failed store and only then answers', async () => {
		await store(login(0))
		const seen = onRenewal(() => ({ statusCode: 200, data: answer() }))
		await failStores()
		const pending = ask(await seedBox())
		await new Promise((r) => setTimeout(r, 400))
		await healStores()
		expect((await pending).login?.access_token).toBe('fake-access-new')
		expect((await storedLogin()).refresh_token).toBe('fake-refresh-new')
		expect(seen).toHaveLength(1)
	})

	it('hands out nothing unstored, and stores it later without asking xAI again', async () => {
		await store(login(0))
		const seen = onRenewal(() => ({ statusCode: 200, data: answer() }))
		const boxId = await seedBox()
		await failStores()
		const failed = await ask(boxId)
		expect(failed).toMatchObject({ status: 503, error: 'xai_login_unavailable: store_failed' })
		expect(failed.raw).not.toMatch(/fake-/)
		expect((await storedLogin()).access_token).toBe('fake-access-old')

		await healStores()
		expect((await ask(boxId)).login?.access_token).toBe('fake-access-new')
		expect((await storedLogin()).refresh_token).toBe('fake-refresh-new')
		expect(seen).toHaveLength(1)
	}, 15_000)

	it('an allowlist edit during the renewal does not lose the new login', async () => {
		await store(login(0))
		onRenewal(() => ({ statusCode: 200, data: answer() }), 150)
		const pending = ask(await seedBox())
		await new Promise((r) => setTimeout(r, 50))
		await db
			.prepare("UPDATE secrets SET updated_at = updated_at + 5 WHERE name = 'CPA_AUTH_XAI'")
			.run()
		expect((await pending).login?.access_token).toBe('fake-access-new')
		expect((await storedLogin()).refresh_token).toBe('fake-refresh-new')
	})

	it('invalid_grant: one attempt, one notice, a clear error, until the owner signs in', async () => {
		await store(login(5 * MINUTE))
		const notices = await onNotice()
		const seen = onRenewal(() => ({
			statusCode: 400,
			data: { error: 'invalid_grant', error_description: 'fake-refresh-old was revoked' },
		}))
		const ids = await Promise.all(Array.from({ length: 4 }, () => seedBox({ ttl: 60 })))
		const answers = [...(await Promise.all(ids.map(ask))), await ask(ids[0])]
		for (const a of answers) {
			expect(a).toMatchObject({ status: 409, error: 'xai_login_refused: invalid_grant' })
			expect(a.raw).not.toMatch(/fake-/)
		}
		expect(seen).toHaveLength(1)
		expect(notices).toHaveLength(1)
		// Telegram drops a message with unbalanced Markdown.
		expect(notices[0]).toMatch(/grok login/)
		expect(notices[0]).not.toMatch(/[_*`[]|fake-/)

		await store(login(6 * HOUR, { access_token: 'fake-access-owner' }))
		expect((await ask(ids[0])).login?.access_token).toBe('fake-access-owner')
	})

	it('a timeout is not repeated: short agents get the stored access, long ones an error', async () => {
		await store(login(HOUR))
		const real = AbortSignal.timeout.bind(AbortSignal)
		vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(50))
		const seen = onRenewal(() => ({ statusCode: 200, data: answer() }), 500)
		const short = await ask(await seedBox({ ttl: 1800 }))
		expect(short.status).toBe(200)
		expect(short.login?.access_token).toBe('fake-access-old')
		expect(await ask(await seedBox())).toMatchObject({
			status: 503,
			error: 'xai_login_unavailable: timeout',
		})
		expect(seen).toHaveLength(1)
		// The pause lasts until the stored access ends.
		const mark = await runInDurableObject(loginObject(), (_o, state) =>
			state.storage.get<{ retry_at: number }>('xai_login_mark'),
		)
		expect(mark?.retry_at).toBe(Date.parse((await storedLogin()).expired))
	})

	it('renews again once the pause is over', async () => {
		await store(login(0))
		let status = 503
		const seen = onRenewal(() => ({ statusCode: status, data: answer() }))
		const boxId = await seedBox()
		expect((await ask(boxId)).status).toBe(503)
		status = 200
		expect((await ask(boxId)).status).toBe(503)
		expect(seen).toHaveLength(1)
		await endPause()
		expect((await ask(boxId)).login?.access_token).toBe('fake-access-new')
	})

	it.each([
		[429, {}],
		[400, { error: 'invalid_client' }],
		[307, {}],
	])('asks again a minute after a %i, which issued no token', async (rejection, data) => {
		await store(login(4 * HOUR))
		let first = true
		const seen = onRenewal(() => {
			if (!first) return { statusCode: 200, data: answer() }
			first = false
			return { statusCode: rejection, data }
		})
		const boxId = await seedBox()
		const failed = { status: 503, error: 'xai_login_unavailable: provider_error' }
		expect(await ask(boxId)).toMatchObject(failed)
		expect(await ask(boxId)).toMatchObject(failed)
		expect(seen).toHaveLength(1)
		passTime(61_000)
		expect((await ask(boxId)).login?.access_token).toBe('fake-access-new')
		expect(seen).toHaveLength(2)
	})

	it.each([500, 503, 504])('does not ask again a minute after a %i', async (statusCode) => {
		await store(login(4 * HOUR))
		const seen = onRenewal(() => ({ statusCode }))
		const boxId = await seedBox()
		const failed = { status: 503, error: 'xai_login_unavailable: provider_error' }
		expect(await ask(boxId)).toMatchObject(failed)
		passTime(61_000)
		expect(await ask(boxId)).toMatchObject(failed)
		expect(seen).toHaveLength(1)
	})

	it('a restart while xAI has the token does not send it again', async () => {
		await store(login(HOUR))
		const seen = onRenewal(() => ({ statusCode: 200, data: answer() }), 500)
		const boxId = await seedBox()
		const interrupted = { status: 503, error: 'xai_login_unavailable: interrupted' }
		const pending = ask(boxId)
		await vi.waitFor(() => expect(seen).toHaveLength(1))
		await runInDurableObject(loginObject(), (_o, state) => state.abort()).catch(() => {})
		expect(await pending).toMatchObject(interrupted)

		expect(await ask(boxId)).toMatchObject(interrupted)
		expect(seen).toHaveLength(1)
		expect((await storedLogin()).refresh_token).toBe('fake-refresh-old')
	})

	it.each([
		['provider_error', 502],
		['network_error', null],
	])('%s: the stored access goes only to an agent it outlasts', async (cause, status) => {
		await store(login(HOUR))
		let calls = 0
		if (status === null) {
			fetchMock
				.get('https://auth.x.ai')
				.intercept({ path: '/oauth2/token', method: 'POST' })
				.replyWithError(new Error('fake-refresh-old: connection reset'))
		} else {
			onRenewal(() => {
				calls++
				return { statusCode: status, data: { error: 'fake-refresh-old' } }
			})
		}
		const long = await ask(await seedBox())
		expect(long).toMatchObject({ status: 503, error: `xai_login_unavailable: ${cause}` })
		expect(long.raw).not.toMatch(/fake-/)
		expect((await ask(await seedBox({ ttl: 1800 }))).login?.access_token).toBe('fake-access-old')
		if (status !== null) expect(calls).toBe(1)
	})

	it.each([
		['a renewal', 200, answer()],
		['a refusal', 400, { error: 'invalid_grant' }],
	])('an owner sign-in during %s wins', async (_what, statusCode, data) => {
		await store(login(0))
		const notices = await onNotice()
		const owner = login(8 * HOUR, {
			access_token: 'fake-access-owner',
			refresh_token: 'fake-refresh-owner',
		})
		const seen = onRenewal(() => ({ statusCode, data }), 200)
		const pending = ask(await seedBox())
		await vi.waitFor(() => expect(seen).toHaveLength(1))
		await store(owner)
		expect((await pending).login?.access_token).toBe('fake-access-owner')
		expect(await storedLogin()).toEqual(owner)
		expect(seen).toHaveLength(1)
		expect(notices).toHaveLength(0)
	})

	it('reports access that xAI made too short instead of failing silently', async () => {
		await store(login(0))
		const seen = onRenewal(() => ({ statusCode: 200, data: answer({ expires_in: 3600 }) }))
		expect(await ask(await seedBox())).toMatchObject({
			status: 503,
			error: 'xai_login_unavailable: access_too_short',
		})
		expect(logged.join('\n')).toMatch(/shorter than the longest allowed agent/)
		expect((await ask(await seedBox({ ttl: 1800 }))).login?.access_token).toBe('fake-access-new')
		expect(seen).toHaveLength(1)
	})

	it('refuses a grok box that writes the login back', async () => {
		await store(login(6 * HOUR))
		const before = await getSecret('CPA_AUTH_XAI', 'app', '', env)
		const res = await post(await seedBox(), '/box/inference-auth/update', {
			secrets: { CPA_AUTH_XAI: '{"refresh_token":"hijack"}' },
			versions: { CPA_AUTH_XAI: before?.metadata.updated_at },
		})
		expect(res.status).toBe(403)
		expect(await res.json()).toMatchObject({ error: 'bundle_not_assigned_to_box' })
		expect(await getSecret('CPA_AUTH_XAI', 'app', '', env)).toEqual(before)
	})

	it('answers codex, antigravity and claude boxes exactly as before', async () => {
		// Expired logins with refresh tokens: neither renewed nor stripped.
		const bundle = JSON.stringify({ ...login(0), type: 'codex' })
		const put = async (name: string, value: string) =>
			(await putSecret({ name, scope: 'app', value }, env)).updated_at
		const codex = await put('CPA_AUTH_CODEX', bundle)
		const agy = await put('AGY_ACP_TOKEN', bundle)
		await put('CLAUDE_CODE_OAUTH_TOKEN', 'fake-claude')
		const raw = async (route: 'claude' | 'codex' | 'antigravity') =>
			(await post(await seedBox({ route }), '/box/inference-auth')).text()

		expect(await raw('codex')).toBe(
			JSON.stringify({
				ok: true,
				route: 'codex',
				secrets: { CPA_AUTH_CODEX: bundle, CPA_API_KEY: 'k' },
				versions: { CPA_AUTH_CODEX: codex },
			}),
		)
		expect(await raw('antigravity')).toBe(
			JSON.stringify({
				ok: true,
				route: 'antigravity',
				secrets: { AGY_ACP_TOKEN: bundle },
				versions: { AGY_ACP_TOKEN: agy },
			}),
		)
		expect(await raw('claude')).toBe(
			JSON.stringify({
				ok: true,
				route: 'claude',
				secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'fake-claude' },
				versions: {},
			}),
		)
	})
})

describe('the cause of a missing grok login (#124)', () => {
	it('notes a 503 for the agent in the row shape of a box note', async () => {
		await store(login(0))
		onRenewal(() => ({ statusCode: 403 }))
		const boxId = await seedBox()
		expect(await ask(boxId)).toMatchObject({
			status: 503,
			error: 'xai_login_unavailable: provider_error',
		})
		await post(boxId, '/box/report', { note: 'path=runner-error' })

		const [ours, theirs, ...more] = await notes(boxId)
		expect(more).toEqual([])
		expect(ours.payload).toBe('xai_login_unavailable: provider_error')
		expect(theirs.payload).toBe('path=runner-error')
		const shape = (row: TaskRow) => ({
			...row,
			id: typeof row.id,
			payload: '',
			created_at: typeof row.created_at,
			claimed_at: typeof row.claimed_at,
			completed_at: typeof row.completed_at,
			lease_expires_at: typeof row.lease_expires_at,
		})
		expect(shape(ours)).toEqual(shape(theirs))
		expect(ours).toMatchObject({ status: 'done', result: 'noted' })
	})

	it('notes a 409 for each refused agent', async () => {
		await store(login(0))
		await onNotice()
		onRenewal(() => ({ statusCode: 400, data: { error: 'invalid_grant' } }))
		for (const boxId of [await seedBox(), await seedBox()]) {
			expect((await ask(boxId)).status).toBe(409)
			expect((await ask(boxId)).status).toBe(409)
			expect(await noteTexts(boxId)).toEqual(['xai_login_refused: invalid_grant'])
		}
		expect(warnings(/refused by xAI/)).toEqual([
			'xai login: refused by xAI (invalid_grant, status 400), a new sign-in is needed',
		])
	})

	it('writes a repeated note once and a different cause as a second one', async () => {
		await store(login(0))
		onRenewal(() => ({ statusCode: 403 }))
		const boxId = await seedBox()
		for (let i = 0; i < 3; i++) expect((await ask(boxId)).status).toBe(503)
		await Promise.all(Array.from({ length: 5 }, () => ask(boxId)))
		expect(await noteTexts(boxId)).toEqual(['xai_login_unavailable: provider_error'])

		await store(login(0, { refresh_token: undefined }))
		for (let i = 0; i < 2; i++) expect((await ask(boxId)).status).toBe(503)
		expect(await noteTexts(boxId)).toEqual([
			'xai_login_unavailable: provider_error',
			'xai_login_unavailable: no_refresh_token',
		])
	})

	it('looks earlier notes up by the queue index', async () => {
		await store(login(0))
		onRenewal(() => ({ statusCode: 403 }))
		const boxId = await seedBox()
		const prepare = vi.spyOn(Object.getPrototypeOf(db), 'prepare')
		await ask(boxId)
		const statements = prepare.mock.calls.map(([sql]) => String(sql))
		prepare.mockRestore()
		const written = statements.filter((sql) => /INSERT INTO tasks/.test(sql))
		expect(written).toHaveLength(1)
		const { results } = await db
			.prepare(`EXPLAIN QUERY PLAN ${written[0]}`)
			.bind(...Array(7).fill('x'))
			.all<{ detail: string }>()
		const plan = results.map((r) => r.detail).join('\n')
		expect(plan).toMatch(/SEARCH tasks USING INDEX tasks_queue_status_created \(queue=\?\)/)
		expect(plan).not.toMatch(/SCAN tasks/)
	})

	it('answers the box the same when the note cannot be written', async () => {
		await store(login(0))
		onRenewal(() => ({ statusCode: 403 }))
		const boxId = await seedBox()
		const before = await ask(boxId)
		await db.prepare('DELETE FROM tasks').run()
		await failNotes()
		expect(await ask(boxId)).toEqual(before)
		expect(before).toMatchObject({
			status: 503,
			raw: JSON.stringify({
				ok: false,
				error: 'xai_login_unavailable: provider_error',
				detail: 'the stored grok access ends before this agent does and was not renewed',
			}),
		})
		expect(await notes(boxId)).toEqual([])
		expect(warnings(/note/)).toEqual(['xai login: the note for the agent could not be written'])
	})

	it.each([
		[403, {}, 'provider_error, status 403'],
		[502, {}, 'provider_error, status 502'],
		[200, {}, 'bad_provider_answer, status 200'],
	])('names the status of a %i in the warning', async (statusCode, data, cause) => {
		await store(login(0))
		onRenewal(() => ({ statusCode, data }))
		await ask(await seedBox())
		expect(warnings(/^xai login/)).toEqual([`xai login: renewal failed (${cause})`])
	})

	it.each([
		[404, 'provider_error'],
		[200, 'bad_token_endpoint'],
	])('names the status of a failed discovery (%i)', async (status, cause) => {
		await store(login(0, { token_endpoint: undefined }))
		fetchMock
			.get('https://auth.x.ai')
			.intercept({ path: '/.well-known/openid-configuration' })
			.reply(status, '{}')
		await ask(await seedBox())
		expect(warnings(/^xai login/)).toEqual([
			`xai login: renewal failed (${cause}, status ${status})`,
		])
	})

	it.each(['timeout', 'network_error'])('a %s has no status; the pause names it', async (cause) => {
		await store(login(HOUR))
		if (cause === 'timeout') {
			const real = AbortSignal.timeout.bind(AbortSignal)
			vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(50))
			onRenewal(() => ({ statusCode: 200, data: answer() }), 500)
		} else {
			fetchMock
				.get('https://auth.x.ai')
				.intercept({ path: '/oauth2/token', method: 'POST' })
				.replyWithError(new Error('fake-refresh-old: connection reset'))
		}
		const boxId = await seedBox()
		await ask(boxId)
		await ask(boxId)
		expect(warnings(/^xai login/)).toEqual([
			`xai login: renewal failed (${cause})`,
			`xai login: not asked again yet (${cause})`,
		])
	})

	it('warns once for each call answered from the pause', async () => {
		await store(login(0))
		const seen = onRenewal(() => ({ statusCode: 403 }))
		const boxId = await seedBox()
		await ask(boxId)
		expect(warnings(/not asked again/)).toEqual([])
		await ask(boxId)
		expect(warnings(/not asked again/)).toEqual(['xai login: not asked again yet (provider_error)'])
		expect(seen).toHaveLength(1)
	})

	it.each([
		[403, 'MARKER-7c1', 'xai_login_unavailable: provider_error', 'provider_error, status 403'],
		[400, 'invalid_grant', 'xai_login_refused: invalid_grant', 'invalid_grant, status 400'],
	])(
		'nothing of a %i answer body reaches the log or the note',
		async (statusCode, error, note, cause) => {
			await store(login(0))
			await onNotice()
			onRenewal(() => ({
				statusCode,
				data: { error, error_description: 'MARKER-7c1', access_token: 'MARKER-7c1' },
			}))
			const boxId = await seedBox()
			const answers = [await ask(boxId), await ask(boxId)]
			expect(await noteTexts(boxId)).toEqual([note])
			expect(logged.join('\n')).toContain(`(${cause})`)
			const mark = await runInDurableObject(loginObject(), (_o, state) =>
				state.storage.get('xai_login_mark'),
			)
			expect(JSON.stringify([logged, await notes(boxId), answers, mark])).not.toContain('MARKER')
		},
	)
})
