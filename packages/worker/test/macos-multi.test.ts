import { applyD1Migrations, env, fetchMock } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import type { AgentLikeState } from '../src/lib/tool.ts'
import type { FermiMCP } from '../src/mcp/index.ts'
import { registerMacOSBridgeTools } from '../src/mcp/tools/macos-bridge.ts'
import { registerRetrieverTools } from '../src/mcp/tools/retrievers.ts'
import { callApproved } from './contract/approval.ts'
import {
	type MacReply,
	type MacRequest,
	macBridgeReply,
	setMacBridge,
} from './contract/fake-mac.ts'
import { type McpClient, type ToolResult, resultJson } from './contract/mcp-client.ts'

// Two Macs behind the mac_* tools: the default one and "second" from
// MACOS_MCP_EXTRA_MACS, which also has "broken" (no token). Each fake accepts only
// its own token and session id, like two real servers. The tools run with the real
// guardrails and D1, without the MCP transport: the contract project shares one
// worker, and every session there slows its later tests.

type MacName = 'default' | 'second'
type Rpc = {
	id?: number
	method: string
	params: { name: string; arguments: Record<string, unknown> }
}

const TOKENS = { default: 'mac-contract-token', second: 'second-contract-token' }
const SECRETS = [
	...Object.values(TOKENS),
	'mac.test',
	'second-mac.example.com',
	'broken-mac.example.com',
]
// The browser session id both fakes hand out, so only the prefix tells them apart.
const BROWSER_ID = '11111111-2222-4333-8444-555555555555'

let client: McpClient
const schemas = new Map<string, z.ZodRawShape>()
let requests: Record<MacName, MacRequest[]>

const toolCalls = (mac: MacName) =>
	requests[mac].map((r) => r.body as Rpc | undefined).filter((b) => b?.method === 'tools/call')
const outbound = () => requests.default.length + requests.second.length

function reply(rpc: Rpc): unknown {
	const { name, arguments: args } = rpc.params
	if (name === 'mac_browser_launch') return { session_id: BROWSER_ID, label: args.label }
	if (name === 'mac_browser_list') {
		return { sessions: [{ session_id: BROWSER_ID, label: 'a' }], count: 1 }
	}
	if (name === 'mac_browser_close') return { ok: true, session_id: args.session_id }
	return { echoed: name }
}

function online(mac: MacName, text: (rpc: Rpc) => string = (rpc) => JSON.stringify(reply(rpc))) {
	setMacBridge((req): MacReply => {
		requests[mac].push(req)
		if (req.path === '/health') return { statusCode: 200, data: '{"ok":true}' }
		if (req.headers.authorization !== `Bearer ${TOKENS[mac]}`) return { statusCode: 401 }
		const rpc = req.body as Rpc
		if (rpc.method === 'initialize') {
			return {
				statusCode: 200,
				data: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { capabilities: {} } }),
				responseOptions: { headers: { 'mcp-session-id': `${mac}-rpc-session` } },
			}
		}
		if (req.headers['mcp-session-id'] !== `${mac}-rpc-session`) return { statusCode: 404 }
		if (rpc.method === 'notifications/initialized') return { statusCode: 202 }
		const result = { content: [{ type: 'text', text: text(rpc) }] }
		return { statusCode: 200, data: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) }
	}, mac)
}

function offline(mac: MacName) {
	setMacBridge((req) => {
		requests[mac].push(req)
		return { statusCode: 530 }
	}, mac)
}

async function audit(tool: string) {
	const { results } = await env.FERMI_DB.prepare(
		'SELECT outcome, target FROM audit WHERE tool = ? ORDER BY id',
	)
		.bind(tool)
		.all()
	return results
}

async function approvals(): Promise<number> {
	const row = await env.FERMI_DB.prepare('SELECT COUNT(*) AS n FROM approval_tokens').first<{
		n: number
	}>()
	return row?.n ?? -1
}

type Handler = (args: Record<string, unknown>) => Promise<ToolResult>

/** The registered tools behind the one McpClient method these tests use. */
function connect(state: AgentLikeState = {}): McpClient {
	const handlers = new Map<string, Handler>()
	const agent = {
		principal: 'owner',
		bindings: {
			...env,
			MACOS_MCP_URL: 'http://mac.test',
			MACOS_MCP_TOKEN: TOKENS.default,
			MACOS_MCP_EXTRA_MACS: JSON.stringify({
				second: { url: 'https://second-mac.example.com', token: TOKENS.second },
				broken: { url: 'https://broken-mac.example.com' },
			}),
		},
		state,
		server: {
			tool: (name: string, _description: string, schema: z.ZodRawShape, handler: Handler) => {
				schemas.set(name, schema)
				handlers.set(name, handler)
			},
		},
	} as unknown as FermiMCP
	registerMacOSBridgeTools(agent)
	registerRetrieverTools(agent)
	const callTool = async (name: string, args: Record<string, unknown>) => {
		const handler = handlers.get(name)
		if (!handler) throw new Error(`${name} is not registered`)
		return handler(args)
	}
	return { callTool } as McpClient
}

beforeAll(async () => {
	await applyD1Migrations(env.FERMI_DB, env.TEST_MIGRATIONS)
	fetchMock.activate()
	fetchMock.disableNetConnect()
	for (const [origin, mac] of [
		['http://mac.test', 'default'],
		['https://second-mac.example.com', 'second'],
	] as const) {
		fetchMock
			.get(origin)
			.intercept({ path: /.*/, method: /.*/ })
			.reply((opts) => macBridgeReply(opts, mac))
			.persist()
	}
	client = connect()
})

beforeEach(async () => {
	requests = { default: [], second: [] }
	// The worker's remote sessions outlive a test; a failed call to each Mac drops them.
	offline('default')
	offline('second')
	await client.callTool('mac_app_list', {})
	await client.callTool('mac_app_list', { mac: 'second' })
	await env.FERMI_DB.prepare('DELETE FROM audit').run()
	requests = { default: [], second: [] }
	online('default')
	online('second')
})

afterEach(() => {
	setMacBridge(undefined)
	setMacBridge(undefined, 'second')
})

describe('mac selector', () => {
	it('is optional on every mac_* tool and absent from mac_list', () => {
		const macTools = [...schemas].filter(([name]) => name.startsWith('mac_'))
		expect(macTools).toHaveLength(27)
		for (const [name, schema] of macTools) {
			expect(schema.mac?.isOptional(), name).toBe(name === 'mac_list' ? undefined : true)
		}
	})

	it('sends the call to the second Mac with its token and session, without `mac`', async () => {
		const args = { path: '/tmp/a.txt' }
		expect(resultJson(await client.callTool('mac_file_read', { ...args, mac: 'second' }))).toEqual({
			echoed: 'mac_file_read',
		})
		expect(requests.default).toHaveLength(0)
		const call = requests.second.at(-1)
		expect(call?.path).toBe('/mcp')
		expect(call?.headers).toMatchObject({
			authorization: `Bearer ${TOKENS.second}`,
			'mcp-session-id': 'second-rpc-session',
		})
		expect((call?.body as Rpc).params).toEqual({ name: 'mac_file_read', arguments: args })
	})

	it('treats mac: "default" like no selector', async () => {
		await client.callTool('mac_file_read', { path: '/tmp/a.txt', mac: 'default' })
		expect(requests.second).toHaveLength(0)
		expect(toolCalls('default')[0]?.params.arguments).toEqual({ path: '/tmp/a.txt' })
	})

	it.each([
		['unknown_mac', 'third'],
		['unknown_mac', 'constructor'],
		['unknown_mac', ''],
		['mac_not_configured', 'broken'],
	])('answers %s for "%s" without an approval or a request', async (error, mac) => {
		const calls = [
			['mac_file_read', { path: '/tmp/a.txt' }],
			['mac_shell', { command: 'echo hi' }],
			['mac_shell', { command: 'echo hi', approval_token: 'nope' }],
		] as const
		for (const [name, args] of calls) {
			const result = await client.callTool(name, { ...args, mac })
			expect(resultJson(result)).toMatchObject({ error, mac })
			for (const secret of SECRETS) expect(JSON.stringify(result)).not.toContain(secret)
		}
		expect(await approvals()).toBe(0)
		expect(outbound()).toBe(0)
		expect(await audit('mac_file_read')).toEqual([{ outcome: 'denied', target: mac }])
	})
})

describe('one Mac offline', () => {
	it.each([
		['second', 'default'],
		['default', 'second'],
	] as const)('%s offline is named and %s keeps working', async (down, up) => {
		await client.callTool('mac_app_list', { mac: up })
		await client.callTool('mac_app_list', { mac: down })
		offline(down)
		const args = { path: '/tmp' }
		for (let i = 0; i < 2; i++) {
			expect(
				resultJson(await client.callTool('mac_file_list', { ...args, mac: down })),
			).toMatchObject({ error: 'agent_offline', mac: down })
			expect(resultJson(await client.callTool('mac_file_list', { ...args, mac: up }))).toEqual({
				echoed: 'mac_file_list',
			})
		}
		// The working Mac kept its session: one handshake for all its calls.
		const handshakes = requests[up].filter((r) => (r.body as Rpc).method === 'initialize')
		expect(handshakes).toHaveLength(1)
	})
})

describe('remote sessions', () => {
	it.each([[['default', 'second']], [['second', 'default']]] as Array<[MacName[]]>)(
		'are kept apart in the order %j',
		async (order) => {
			for (const mac of [...order, ...order]) {
				expect(resultJson(await client.callTool('mac_app_list', { mac }))).toEqual({
					echoed: 'mac_app_list',
				})
			}
			for (const mac of order) {
				const ids = requests[mac].map((r) => r.headers['mcp-session-id']).filter(Boolean)
				expect(new Set(ids)).toEqual(new Set([`${mac}-rpc-session`]))
				expect(toolCalls(mac)).toHaveLength(2)
			}
		},
	)
})

describe('browser session ids', () => {
	const actions = [{ type: 'extract' }]

	it('carry the name of a non-default Mac, and lose it on the way there', async () => {
		const id = `second:${BROWSER_ID}`
		const mac = 'second'
		const launched = await callApproved(client, 'mac_browser_launch', { label: 'a', mac })
		expect(resultJson(launched)).toEqual({ session_id: id, label: 'a' })
		expect(resultJson(await client.callTool('mac_browser_list', { mac }))).toEqual({
			sessions: [{ session_id: id, label: 'a' }],
			count: 1,
		})
		await callApproved(client, 'mac_browser_action', { session_id: id, actions, mac })
		expect(toolCalls('second').at(-1)?.params.arguments).toEqual({
			session_id: BROWSER_ID,
			actions,
		})
		const closed = await client.callTool('mac_browser_close', { session_id: id, mac })
		expect(resultJson(closed)).toEqual({ ok: true, session_id: id })
		expect(toolCalls('second').at(-1)?.params.arguments).toEqual({ session_id: BROWSER_ID })
	})

	it('of the default Mac stay as they are', async () => {
		expect(resultJson(await callApproved(client, 'mac_browser_launch', {}))).toEqual({
			session_id: BROWSER_ID,
		})
		expect(resultJson(await client.callTool('mac_browser_list', {}))).toMatchObject({
			sessions: [{ session_id: BROWSER_ID }],
		})
		const closed = await client.callTool('mac_browser_close', { session_id: BROWSER_ID })
		expect(resultJson(closed)).toEqual({ ok: true, session_id: BROWSER_ID })
	})

	it('mac_browser_action prefixes the id in an error but leaves page data alone', async () => {
		const args = { session_id: `second:${BROWSER_ID}`, actions, mac: 'second' }
		online('second', () => JSON.stringify({ error: 'session_not_found', session_id: BROWSER_ID }))
		expect(resultJson(await callApproved(client, 'mac_browser_action', args))).toEqual({
			error: 'session_not_found',
			session_id: `second:${BROWSER_ID}`,
		})
		const page = '{ "session_id": "from-the-page", "sessions": [{ "session_id": "x" }] }'
		online('second', () => page)
		const result = await callApproved(client, 'mac_browser_action', args)
		expect(result.content[0]?.text).toBe(page)
	})

	it.each([
		['a second-Mac id without mac', `second:${BROWSER_ID}`, undefined, 'default', 'second'],
		['a second-Mac id with mac: default', `second:${BROWSER_ID}`, 'default', 'default', 'second'],
		['a default id with mac: second', BROWSER_ID, 'second', 'second', 'default'],
	])('answer wrong_mac for %s', async (_case, session_id, mac, selected, owner) => {
		const calls = [
			['mac_browser_action', { session_id, actions }],
			['mac_browser_close', { session_id }],
		] as const
		for (const [name, args] of calls) {
			expect(
				resultJson(await client.callTool(name, { ...args, ...(mac && { mac }) })),
			).toMatchObject({ error: 'wrong_mac', mac: selected, belongs_to: owner })
			expect(await audit(name)).toEqual([{ outcome: 'denied', target: selected }])
		}
		expect(await approvals()).toBe(0)
		expect(outbound()).toBe(0)
	})
})

describe('approval and audit', () => {
	const args = { command: 'echo hi' }

	it.each([
		['the default Mac', {}, { mac: 'second' }, 'default', 'second'],
		['the second Mac', { mac: 'second' }, {}, 'second', 'default'],
	] as const)(
		'an approval for %s works only there and every row names the Mac',
		async (_case, own, other, ownName, otherName) => {
			const pending = resultJson<{ token: string; target: string; prompt: string }>(
				await client.callTool('mac_shell', { ...args, ...own }),
			)
			expect(pending).toMatchObject({ status: 'pending_approval', target: ownName })
			expect(pending.prompt).toContain(`"mac_shell" on "${ownName}"`)

			const approval_token = pending.token
			expect(
				resultJson(await client.callTool('mac_shell', { ...args, ...other, approval_token })),
			).toEqual({ status: 'denied', reason: 'Invalid or expired approval token' })
			expect(outbound()).toBe(0)

			expect(
				resultJson(await client.callTool('mac_shell', { ...args, ...own, approval_token })),
			).toEqual({ echoed: 'mac_shell' })
			expect(toolCalls(ownName)).toHaveLength(1)
			expect(requests[otherName]).toHaveLength(0)

			expect(await audit('mac_shell')).toEqual([
				{ outcome: 'pending', target: ownName },
				{ outcome: 'denied', target: otherName },
				{ outcome: 'ok', target: ownName },
			])
		},
	)

	it('a plan-mode denial and a hook denial name the Mac', async () => {
		await env.FERMI_DB.prepare(
			"INSERT INTO hooks (id, event, matcher, scope, trust_level) VALUES ('deny-info', 'tool:before', 'mac_file_info', 'user', 'deny')",
		).run()
		await client.callTool('mac_file_info', { path: '/tmp', mac: 'second' })
		expect(await audit('mac_file_info')).toEqual([{ outcome: 'denied', target: 'second' }])

		await connect({ mode: 'plan' }).callTool('mac_clipboard_set', { text: 'x', mac: 'second' })
		expect(await audit('mac_clipboard_set')).toEqual([{ outcome: 'denied', target: 'second' }])
		expect(outbound()).toBe(0)
	})

	it('other tools keep a null target and an unchanged approval answer', async () => {
		await client.callTool('retriever_list', {})
		const pending = resultJson(
			await client.callTool('retriever_set', { name: 'contract_mac', sql: 'SELECT 1' }),
		)
		expect(pending).not.toHaveProperty('target')
		expect(pending.prompt).toBe(
			'Tool "retriever_set" requires approval. Re-invoke with the same arguments and approval_token set to the approval_id value to proceed.',
		)
		expect(await audit('retriever_list')).toEqual([{ outcome: 'ok', target: null }])
		expect(await audit('retriever_set')).toEqual([{ outcome: 'pending', target: null }])
	})
})

describe('mac_list', () => {
	it.each(['default', 'second'] as const)('shows %s offline and the other online', async (down) => {
		offline(down)
		const result = await client.callTool('mac_list', {})
		expect(resultJson(result)).toEqual({
			macs: [
				{ name: 'default', default: true, configured: true, online: down !== 'default' },
				{ name: 'second', default: false, configured: true, online: down !== 'second' },
				{ name: 'broken', default: false, configured: false, online: false },
			],
		})
		for (const secret of SECRETS) expect(JSON.stringify(result)).not.toContain(secret)
		for (const req of [...requests.default, ...requests.second]) {
			expect([req.method, req.path]).toEqual(['GET', '/health'])
			expect(req.headers).not.toHaveProperty('authorization')
		}
		expect(await audit('mac_list')).toEqual([{ outcome: 'ok', target: null }])
	})
})
