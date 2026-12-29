import { applyD1Migrations, env } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FermiMCP } from '../src/mcp/index.ts'
import { registerMacOSBridgeTools } from '../src/mcp/tools/macos-bridge.ts'

// MACOS_MCP_EXTRA_MACS as the owner may get it wrong, and mac_list when a Mac fails:
// the default Mac keeps working and nothing of the secret shows up in an answer.

const HOST = 'second-mac.example.com'
const TOKEN = 'placeholder-second-token'
const GOOD = { url: `https://${HOST}`, token: TOKEN }

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
type Fetch = (url: string, init?: RequestInit) => Promise<Response>

let fetchSpy: ReturnType<typeof vi.fn<Fetch>>

function tools(extra?: string) {
	const handlers = new Map<string, Handler>()
	const agent = {
		principal: 'owner',
		bindings: {
			...env,
			MACOS_MCP_URL: 'https://mac.example.com',
			MACOS_MCP_TOKEN: 'placeholder-default-token',
			MACOS_MCP_EXTRA_MACS: extra,
		},
		state: {},
		server: {
			tool: (name: string, _description: string, _schema: unknown, handler: Handler) => {
				handlers.set(name, handler)
			},
		},
	} as unknown as FermiMCP
	registerMacOSBridgeTools(agent)
	return async (name: string, args: Record<string, unknown> = {}) => {
		const text = (await handlers.get(name)?.(args))?.content[0]?.text ?? ''
		return { text, json: JSON.parse(text) }
	}
}

const bridge: Fetch = async (url, init) => {
	if (url.endsWith('/health')) return new Response('{"ok":true}')
	const rpc = JSON.parse(String(init?.body))
	const result =
		rpc.method === 'initialize'
			? { capabilities: {} }
			: { content: [{ type: 'text', text: '{"ok":true}' }] }
	return new Response(JSON.stringify({ result }), { headers: { 'mcp-session-id': 's' } })
}

beforeAll(() => applyD1Migrations(env.FERMI_DB, env.TEST_MIGRATIONS))

beforeEach(() => {
	fetchSpy = vi.fn<Fetch>(bridge)
	vi.stubGlobal('fetch', fetchSpy)
})

afterEach(() => vi.unstubAllGlobals())

describe('a malformed MACOS_MCP_EXTRA_MACS', () => {
	it.each([
		['not JSON', `{"second":{"url":"https://${HOST}","token":"${TOKEN}"`, 'unknown_mac'],
		['null', 'null', 'unknown_mac'],
		['a string', JSON.stringify(TOKEN), 'unknown_mac'],
		['an array', JSON.stringify([GOOD]), 'unknown_mac'],
		['an empty secret', '', 'unknown_mac'],
		['an invalid name', JSON.stringify({ [`Second ${TOKEN}`]: GOOD }), 'unknown_mac'],
		['a null entry', '{"second":null}', 'mac_not_configured'],
		['a string entry', JSON.stringify({ second: TOKEN }), 'mac_not_configured'],
		['no url', JSON.stringify({ second: { token: TOKEN } }), 'mac_not_configured'],
		['a bare host', JSON.stringify({ second: { ...GOOD, url: HOST } }), 'mac_not_configured'],
		[
			'credentials in the url',
			JSON.stringify({ second: { ...GOOD, url: `https://u:${TOKEN}@${HOST}` } }),
			'mac_not_configured',
		],
		[
			'a token no header can carry',
			JSON.stringify({ second: { ...GOOD, token: `${TOKEN}\n` } }),
			'mac_not_configured',
		],
	])('%s: the default Mac works and nothing leaks', async (_case, extra, error) => {
		const call = tools(extra)
		expect((await call('mac_app_list')).json).toEqual({ ok: true })
		const sent = fetchSpy.mock.calls.length

		const rejected = await call('mac_app_list', { mac: 'second' })
		expect(rejected.json).toMatchObject({ error, mac: 'second' })
		expect(fetchSpy.mock.calls.length).toBe(sent)

		const listed = await call('mac_list')
		expect(listed.json.macs[0]).toEqual({
			name: 'default',
			default: true,
			configured: true,
			online: true,
		})
		for (const { text } of [rejected, listed]) {
			expect(text).not.toContain(HOST)
			expect(text).not.toContain(TOKEN)
		}
	})

	it('one bad entry leaves the good ones usable', async () => {
		const call = tools(JSON.stringify({ third: null, second: GOOD }))
		expect((await call('mac_app_list', { mac: 'second' })).json).toEqual({ ok: true })
	})

	it('cannot redefine the default Mac', async () => {
		const call = tools(JSON.stringify({ default: GOOD }))
		await call('mac_app_list')
		for (const [url] of fetchSpy.mock.calls) expect(url).toBe('https://mac.example.com/mcp')
		expect((await call('mac_list')).json.macs).toHaveLength(1)
	})
})

describe('mac_list', () => {
	const second = { name: 'second', default: false, configured: true, online: false }

	it('shows a failing Mac as offline without its error text', async () => {
		fetchSpy.mockImplementation(async (url, init) => {
			if (url.includes(HOST)) throw new Error(`connect to https://${HOST} with ${TOKEN} failed`)
			return bridge(url, init)
		})
		const { json, text } = await tools(JSON.stringify({ second: GOOD }))('mac_list')
		expect(json.macs[0].online).toBe(true)
		expect(json.macs[1]).toEqual(second)
		expect(text).not.toContain(HOST)
		expect(text).not.toContain(TOKEN)
	})

	it('does not take a redirect to a login page for a healthy Mac', async () => {
		fetchSpy.mockImplementation(async (url, init) => {
			if (!url.includes(HOST)) return bridge(url, init)
			expect(init?.redirect).toBe('manual')
			return new Response(null, { status: 302, headers: { location: '/login' } })
		})
		const { json } = await tools(JSON.stringify({ second: GOOD }))('mac_list')
		expect(json.macs[1]).toEqual(second)
	})

	it('gives up on Macs that do not answer, all within one time limit', async () => {
		fetchSpy.mockImplementation(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
				}),
		)
		const started = Date.now()
		const { json } = await tools(JSON.stringify({ second: GOOD, third: GOOD }))('mac_list')
		expect(json.macs.map((m: { online: boolean }) => m.online)).toEqual([false, false, false])
		expect(Date.now() - started).toBeLessThan(4500)
	})

	it('sets no time limit on a normal call', async () => {
		await tools(JSON.stringify({ second: GOOD }))('mac_app_list', { mac: 'second' })
		for (const [, init] of fetchSpy.mock.calls) expect(init?.signal).toBeUndefined()
	})
})

describe('a failing tool call', () => {
	const LEAK = `connect to https://${HOST} with ${TOKEN} failed`
	const PAGE = `<html>Sign in to ${HOST}</html>`
	const NO_RESULT = { jsonrpc: '2.0', id: 1, detail: LEAK }
	const RPC_ERROR = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Unknown tool' } }
	const json = (body: unknown) => async () =>
		new Response(JSON.stringify(body), { headers: { 'mcp-session-id': 's' } })
	const fail = async () => {
		throw new Error(LEAK)
	}
	const page = async () => new Response(PAGE, { headers: { 'content-type': 'text/html' } })
	// A cut-off event: JSON.parse quotes the text in its error.
	const badEvent = async () => new Response(`data: ${HOST}`)
	const redirect: Fetch = async (url, init) => {
		if (init?.redirect !== 'manual') throw new Error(`Too many redirects.${url}`)
		return new Response(null, { status: 302, headers: { location: `https://${HOST}/login` } })
	}

	/** Answers one JSON-RPC method with `reply` and the others like a healthy Mac. */
	const failOn = (method: string, reply: Fetch) =>
		fetchSpy.mockImplementation((url, init) =>
			JSON.parse(String(init?.body)).method === method ? reply(url, init) : bridge(url, init),
		)

	// Remote sessions are cached per name, so every case gets a Mac of its own.
	let count = 0
	const callExtra = async () => {
		const mac = `extra-${++count}`
		const answer = await tools(JSON.stringify({ [mac]: GOOD }))('mac_app_list', { mac })
		return { mac, ...answer }
	}

	const both = ['initialize', 'tools/call'] as const
	it.each([
		...both.flatMap((method) => [
			[method, 'a redirect', redirect, 'MacOS MCP returned 302'] as const,
			[method, 'an HTML page', page, 'Unexpected response from MacOS MCP'] as const,
			[method, 'a broken event', badEvent, 'Unexpected response from MacOS MCP'] as const,
			[method, 'a fetch error', fail, 'MacOS MCP is unreachable'] as const,
		]),
		['initialize', 'a reply without result', json(NO_RESULT), 'MacOS MCP initialize failed'],
	] as const)(
		'%s, %s: an extra Mac answers a fixed message',
		async (method, _case, reply, message) => {
			failOn(method, reply)
			const { mac, json, text } = await callExtra()
			expect(json).toEqual({ error: 'agent_offline', mac, message })
			expect(text).not.toContain(HOST)
			expect(text).not.toContain(TOKEN)
			for (const [url, init] of fetchSpy.mock.calls) {
				expect(url).toBe(`https://${HOST}/mcp`)
				expect(init?.redirect).toBe('manual')
			}
		},
	)

	it('an extra Mac shows its own JSON-RPC error, but not a reply that is none', async () => {
		failOn('tools/call', json(RPC_ERROR))
		expect((await callExtra()).json).toEqual({ error: 'remote_error', message: 'Unknown tool' })
		failOn('tools/call', json(NO_RESULT))
		expect((await callExtra()).json).toEqual({
			error: 'remote_error',
			message: 'Unexpected response from MacOS MCP',
		})
	})

	it('the default Mac keeps its requests and messages', async () => {
		const call = tools(JSON.stringify({ second: GOOD }))
		const offline = (message: string) => ({ error: 'agent_offline', mac: 'default', message })
		fetchSpy.mockImplementation(fail)
		await call('mac_app_list') // drops the session an earlier test left

		for (const method of both) {
			failOn(method, fail)
			expect((await call('mac_app_list')).json).toEqual(offline(LEAK))
			failOn(method, page)
			expect((await call('mac_app_list')).json).toEqual(
				offline(`Unexpected response from MacOS MCP: ${PAGE}`),
			)
			failOn(method, badEvent)
			expect((await call('mac_app_list')).json.message).toContain('is not valid JSON')
		}
		failOn('initialize', json(NO_RESULT))
		expect((await call('mac_app_list')).json).toEqual(
			offline(`MacOS MCP initialize failed: ${JSON.stringify(NO_RESULT)}`),
		)
		failOn('tools/call', json(NO_RESULT))
		expect((await call('mac_app_list')).json).toEqual({
			error: 'remote_error',
			message: JSON.stringify(NO_RESULT),
		})
		for (const [, init] of fetchSpy.mock.calls) {
			expect(Object.keys(init ?? {})).toEqual(['method', 'headers', 'body'])
		}
	})
})
