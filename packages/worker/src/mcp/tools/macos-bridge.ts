import { z } from 'zod'
import { type ToolDef, type ToolTarget, defineTool } from '../../lib/tool.ts'
import type { FermiMCP } from '../index.ts'

const DEFAULT_MAC = 'default'
const MAC_NAME = /^[a-z][a-z0-9-]{0,31}$/
const HEALTH_TIMEOUT_MS = 3000
const UNEXPECTED_REPLY = 'Unexpected response from MacOS MCP'

interface Mac {
	name: string
	url?: string
	token?: string
}

/**
 * A failed request to a Mac. `message` may quote the error or the reply, so only the
 * default Mac shows it; `fixed` never does.
 */
class MacError extends Error {
	constructor(
		readonly fixed: string,
		message = fixed,
	) {
		super(message)
	}
}

type ToolContent = { content: Array<{ type: 'text'; text: string }> }

/** An http(s) base URL without a trailing slash; undefined when fetch could not use it. */
function usableUrl(value: unknown): string | undefined {
	let url: URL
	try {
		url = new URL(value as string)
	} catch {
		return undefined
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
	if (url.username || url.password || url.search || url.hash) return undefined
	return url.href.replace(/\/+$/, '')
}

/** A token that fits in a header: fetch quotes an invalid header value in its error. */
function usableToken(value: unknown): string | undefined {
	return typeof value === 'string' && /^[\x21-\x7e]+$/.test(value) ? value : undefined
}

/**
 * The default Mac first, then the entries of MACOS_MCP_EXTRA_MACS. A malformed secret
 * adds no Mac and is never reported with its content; an entry with a bad url or token
 * stays listed without it.
 */
function listMacs(env: Env): Mac[] {
	const macs: Mac[] = [{ name: DEFAULT_MAC, url: env.MACOS_MCP_URL, token: env.MACOS_MCP_TOKEN }]
	let extra: unknown
	try {
		extra = JSON.parse(env.MACOS_MCP_EXTRA_MACS ?? '{}')
	} catch {
		return macs
	}
	if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return macs
	for (const [name, entry] of Object.entries(extra)) {
		if (name === DEFAULT_MAC || !MAC_NAME.test(name)) continue
		macs.push({ name, url: usableUrl(entry?.url), token: usableToken(entry?.token) })
	}
	return macs
}

/** The Mac a browser session id belongs to: `<mac>:<id>`, or a bare id of the default Mac. */
function splitSessionId(sessionId: string): { mac: string; id: string } {
	const colon = sessionId.indexOf(':')
	const mac = sessionId.slice(0, Math.max(colon, 0))
	if (!MAC_NAME.test(mac)) return { mac: DEFAULT_MAC, id: sessionId }
	return { mac, id: sessionId.slice(colon + 1) }
}

/** Names the Mac a call is for, and rejects the call when it cannot go to that Mac. */
function macTarget(args: Record<string, unknown>, env: Env): ToolTarget {
	const name = (args.mac as string | undefined) ?? DEFAULT_MAC
	const reject = (error: string, message: string, extra = {}): ToolTarget => ({
		name,
		rejection: { error, mac: name, ...extra, message },
	})

	const mac = listMacs(env).find((m) => m.name === name)
	if (!mac) return reject('unknown_mac', `No Mac is named "${name}". mac_list shows the names.`)
	// The default Mac without a token keeps answering agent_offline from mcpRequest.
	if (name !== DEFAULT_MAC && (!mac.url || !mac.token)) {
		return reject('mac_not_configured', `Mac "${name}" has no usable url or token.`)
	}
	if (typeof args.session_id === 'string') {
		const owner = splitSessionId(args.session_id).mac
		if (owner !== name) {
			return reject(
				'wrong_mac',
				`This browser session belongs to Mac "${owner}", not "${name}". Repeat the call with mac set to "${owner}".`,
				{ belongs_to: owner },
			)
		}
	}
	return { name }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** The agent_offline answer. For an extra Mac it holds no raw error text or reply body. */
function agentOffline(mac: Mac, err: unknown): ToolContent {
	const fixed = err instanceof MacError ? err.fixed : UNEXPECTED_REPLY
	const message = mac.name === DEFAULT_MAC ? errorText(err) : fixed
	return {
		content: [
			{
				type: 'text' as const,
				text: JSON.stringify({ error: 'agent_offline', mac: mac.name, message }),
			},
		],
	}
}

async function mcpRequest(
	mac: Mac,
	method: string,
	params: Record<string, unknown>,
	id: number,
	sessionId?: string,
): Promise<{ data: Record<string, unknown>; sessionId?: string }> {
	const { url, token } = mac
	if (!url || !token) {
		throw new Error('MACOS_MCP_URL and MACOS_MCP_TOKEN must be configured')
	}

	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
	}
	if (sessionId) headers['mcp-session-id'] = sessionId

	const res = await fetch(`${url}/mcp`, {
		method: 'POST',
		headers,
		body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
		// Following a redirect could take the token of an extra Mac to another host.
		...(mac.name !== DEFAULT_MAC && { redirect: 'manual' as const }),
	}).catch((err) => {
		throw new MacError('MacOS MCP is unreachable', errorText(err))
	})

	if (res.status === 401) {
		const secret = mac.name === DEFAULT_MAC ? 'MACOS_MCP_TOKEN' : 'MACOS_MCP_EXTRA_MACS'
		throw new MacError(`MacOS MCP auth failed — check ${secret}`)
	}
	if (!res.ok) throw new MacError(`MacOS MCP returned ${res.status}`)

	const newSessionId = res.headers.get('mcp-session-id') ?? sessionId
	const raw = await res.text()
	const dataLine = raw.split('\n').find((l) => l.startsWith('data: '))
	if (!dataLine) {
		try {
			return { data: JSON.parse(raw), sessionId: newSessionId }
		} catch {
			throw new MacError(UNEXPECTED_REPLY, `${UNEXPECTED_REPLY}: ${raw.slice(0, 200)}`)
		}
	}

	return { data: JSON.parse(dataLine.slice(6)), sessionId: newSessionId }
}

// Remote MCP session id per Mac name.
const cachedSessionIds = new Map<string, string>()

async function getSessionId(mac: Mac): Promise<string> {
	const cached = cachedSessionIds.get(mac.name)
	if (cached) return cached

	const { data, sessionId } = await mcpRequest(
		mac,
		'initialize',
		{
			protocolVersion: '2025-03-26',
			capabilities: {},
			clientInfo: { name: 'fermi-worker', version: '1.0' },
		},
		1,
	)

	if (!sessionId) throw new MacError('MacOS MCP did not return session ID')

	// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC dynamic response
	if (!(data as any).result?.capabilities) {
		throw new MacError(
			'MacOS MCP initialize failed',
			`MacOS MCP initialize failed: ${JSON.stringify(data)}`,
		)
	}

	await mcpRequest(mac, 'notifications/initialized', {}, 0, sessionId).catch(() => {})

	cachedSessionIds.set(mac.name, sessionId)
	return sessionId
}

export async function callRemoteTool(
	env: Env,
	toolName: string,
	args: Record<string, unknown>,
	macName = DEFAULT_MAC,
): Promise<ToolContent> {
	const mac = listMacs(env).find((m) => m.name === macName)
	if (!mac) throw new Error(`No Mac is named "${macName}"`)

	let sessionId: string
	try {
		sessionId = await getSessionId(mac)
	} catch (err) {
		return agentOffline(mac, err)
	}

	try {
		const { data } = await mcpRequest(
			mac,
			'tools/call',
			{ name: toolName, arguments: args },
			Date.now(),
			sessionId,
		)

		// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC dynamic response
		const result = (data as any).result
		if (!result) {
			// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC error response
			const error = (data as any).error
			const body = mac.name === DEFAULT_MAC ? JSON.stringify(data) : UNEXPECTED_REPLY
			return {
				content: [
					{
						type: 'text' as const,
						text: JSON.stringify({
							error: 'remote_error',
							message: error?.message ?? body,
						}),
					},
				],
			}
		}

		const content = result.content.map(
			(c: { type: string; text?: string; data?: string; mimeType?: string }) => {
				if (c.type === 'image') {
					return {
						type: 'text' as const,
						text: JSON.stringify({
							image: true,
							mimeType: c.mimeType,
							data: c.data,
						}),
					}
				}
				return { type: 'text' as const, text: c.text ?? '' }
			},
		)

		return { content }
	} catch (err) {
		cachedSessionIds.delete(mac.name)
		return agentOffline(mac, err)
	}
}

/**
 * Prefix the browser session ids in a reply with the Mac's name. Only the ids MacOSMCP
 * itself reports are touched (`session_id`, and `sessions[].session_id` of the list): the
 * other blocks of mac_browser_action hold page data, so there only the id sent counts.
 */
function prefixSessionIds(result: ToolContent, mac: string, sentId?: string): ToolContent {
	const prefix = (entry: Record<string, unknown> | null) => {
		if (typeof entry?.session_id !== 'string') return false
		if (sentId !== undefined && entry.session_id !== sentId) return false
		entry.session_id = `${mac}:${entry.session_id}`
		return true
	}
	return {
		content: result.content.map((block) => {
			if (!block.text.includes('"session_id"')) return block
			try {
				const reply = JSON.parse(block.text)
				const list = sentId === undefined && Array.isArray(reply?.sessions) ? reply.sessions : []
				const changed = [reply, ...list].map(prefix).some(Boolean)
				return changed ? { ...block, text: JSON.stringify(reply) } : block
			} catch {
				return block
			}
		}),
	}
}

/** Define a tool that MacOSMCP implements under the same name, on the Mac `mac` selects. */
function defineMacTool<T extends Record<string, z.ZodType>>(
	agent: FermiMCP,
	def: Omit<ToolDef<T>, 'handler' | 'target'>,
) {
	defineTool(agent, {
		...def,
		schema: {
			...def.schema,
			mac: z.string().optional().describe('Mac to use, by its mac_list name'),
		},
		target: macTarget,
		handler: async (args, env) => {
			const { mac = DEFAULT_MAC, ...remoteArgs } = args as Record<string, unknown> & {
				mac?: string
			}
			if (mac === DEFAULT_MAC) return callRemoteTool(env, def.name, remoteArgs)

			let sentId: string | undefined
			if (typeof remoteArgs.session_id === 'string') {
				sentId = splitSessionId(remoteArgs.session_id).id
				remoteArgs.session_id = sentId
			}
			const result = await callRemoteTool(env, def.name, remoteArgs, mac)
			return def.name.startsWith('mac_browser_') ? prefixSessionIds(result, mac, sentId) : result
		},
	})
}

/** GET /health with a short time limit. Any failure only means "not online". */
async function isOnline(mac: Mac): Promise<boolean> {
	if (!mac.url || !mac.token) return false
	try {
		const res = await fetch(`${mac.url}/health`, {
			// A redirect is a login page in front of the tunnel, not MacOSMCP.
			redirect: 'manual',
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
		})
		await res.body?.cancel()
		return res.ok
	} catch {
		return false
	}
}

export function registerMacOSBridgeTools(agent: FermiMCP) {
	if (!agent.bindings.MACOS_MCP_URL) return

	defineTool(agent, {
		name: 'mac_list',
		description:
			'List the Macs the mac_* tools can use: name (the value for their `mac` argument), whether it is the default, configured and online.',
		schema: {},
		scope: ['read'],
		risk: 'low',
		mutates: false,
		handler: async (_args, env) => {
			const macs = await Promise.all(
				listMacs(env).map(async (mac) => ({
					name: mac.name,
					default: mac.name === DEFAULT_MAC,
					configured: Boolean(mac.url && mac.token),
					online: await isOnline(mac),
				})),
			)
			return { content: [{ type: 'text' as const, text: JSON.stringify({ macs }) }] }
		},
	})

	defineMacTool(agent, {
		name: 'mac_shell',
		description:
			'[Local Mac] Execute a shell command via /bin/zsh on a local macOS machine. Returns stdout, stderr, and exit code.',
		schema: {
			command: z.string().describe('The shell command to execute'),
			cwd: z.string().optional().describe('Working directory'),
			timeout_ms: z.number().optional().describe('Timeout in ms (default: 30000)'),
		},
		scope: ['shell'],
		risk: 'high',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_applescript',
		description: '[Local Mac] Execute AppleScript via osascript on a local macOS machine.',
		schema: {
			script: z.string().describe('AppleScript source code'),
			timeout_ms: z.number().optional().describe('Timeout in ms'),
		},
		scope: ['shell'],
		risk: 'high',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_jxa',
		description:
			'[Local Mac] Execute JavaScript for Automation (JXA) via osascript on a local macOS machine.',
		schema: {
			script: z.string().describe('JavaScript for Automation source code'),
			timeout_ms: z.number().optional().describe('Timeout in ms'),
		},
		scope: ['shell'],
		risk: 'high',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_file_read',
		description: '[Local Mac] Read a file from the macOS filesystem.',
		schema: {
			path: z.string().describe('Absolute path to the file'),
			encoding: z.enum(['utf8', 'base64']).optional().describe('Encoding (default: utf8)'),
		},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_file_write',
		description: '[Local Mac] Write content to a file on the macOS filesystem.',
		schema: {
			path: z.string().describe('Absolute path'),
			content: z.string().describe('Content to write'),
			append: z.boolean().optional().describe('Append instead of overwrite'),
		},
		scope: ['write:filesystem'],
		risk: 'med',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_file_list',
		description: '[Local Mac] List directory contents on the macOS filesystem.',
		schema: {
			path: z.string().describe('Absolute path to directory'),
			recursive: z.boolean().optional().describe('List recursively'),
		},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_file_search',
		description: '[Local Mac] Search for files using macOS Spotlight (mdfind).',
		schema: {
			query: z.string().describe('Search query'),
			path: z.string().optional().describe('Limit search to this directory'),
		},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_file_move',
		description: '[Local Mac] Move or rename a file on the macOS filesystem.',
		schema: {
			source: z.string().describe('Source path'),
			destination: z.string().describe('Destination path'),
		},
		scope: ['write:filesystem'],
		risk: 'med',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_file_delete',
		description: '[Local Mac] Delete a file by moving it to the macOS Trash.',
		schema: {
			path: z.string().describe('Absolute path to delete'),
		},
		scope: ['write:filesystem'],
		risk: 'med',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_file_info',
		description: '[Local Mac] Get metadata about a file on the macOS filesystem.',
		schema: {
			path: z.string().describe('Absolute path'),
		},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_system_info',
		description:
			'[Local Mac] Get system information: hostname, macOS version, CPU, memory, disk, uptime.',
		schema: {},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_browser_launch',
		description:
			'[Local Mac] Launch a real Chrome browser session with Cloudflare Turnstile bypass on a local macOS machine. Returns session_id.',
		schema: {
			label: z.string().optional().describe('Session label for cookie persistence'),
			headless: z.boolean().optional().describe('Headless mode (default: false for stealth)'),
			proxy: z.string().optional().describe('Proxy URL'),
		},
		scope: ['browser:local'],
		risk: 'high',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_browser_action',
		description:
			'[Local Mac] Execute actions in a browser session: goto, click, type, select, hover, scrollTo, waitFor, screenshot, extract, evaluate, getCookies, setCookies, wait.',
		schema: {
			session_id: z.string().describe('Browser session ID from mac_browser_launch'),
			actions: z
				.array(z.record(z.unknown()))
				.min(1)
				.describe('Array of actions to execute sequentially'),
		},
		scope: ['browser:local'],
		risk: 'high',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_browser_close',
		description: '[Local Mac] Close a browser session and clean up resources.',
		schema: {
			session_id: z.string().describe('Browser session ID to close'),
		},
		scope: ['browser:local'],
		risk: 'med',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_browser_list',
		description: '[Local Mac] List all active browser sessions on the local Mac.',
		schema: {},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_screenshot',
		description: '[Local Mac] Capture a screenshot. Returns base64 PNG, max 1568px wide.',
		schema: {
			region: z.string().optional().describe('Region as "x,y,width,height"'),
			app: z.string().optional().describe('App name to capture its window'),
		},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_screen_ocr',
		description:
			'[Local Mac] Capture screenshot and OCR via macOS Vision framework. Returns text lines with clickable screen-point x,y centers.',
		schema: {
			region: z.string().optional().describe('Region as "x,y,width,height"'),
		},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_clipboard_get',
		description: '[Local Mac] Read clipboard contents (text or image as base64).',
		schema: {
			format: z.enum(['text', 'image']).optional().describe('Format (default: text)'),
		},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_clipboard_set',
		description: '[Local Mac] Set clipboard text.',
		schema: {
			text: z.string().describe('Text to copy to clipboard'),
		},
		scope: ['write:clipboard'],
		risk: 'low',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_notification',
		description: '[Local Mac] Display a native macOS notification.',
		schema: {
			title: z.string().describe('Notification title'),
			message: z.string().describe('Notification message'),
			sound: z.boolean().optional().describe('Play sound'),
		},
		scope: ['write:notification'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_open',
		description: '[Local Mac] Open a file, URL, or application.',
		schema: {
			target: z.string().describe('File path, URL, or app name'),
			app: z.string().optional().describe('App to open with'),
		},
		scope: ['shell'],
		risk: 'med',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_chrome_open',
		description:
			'[Local Mac] Open a URL in plain Chrome on a named persistent profile (no debug port). Drive it with mac_click / mac_keystroke / mac_screen_ocr. Use for sites that flag CDP-driven browsers.',
		schema: {
			label: z.string().describe('Profile label (same namespace as mac_browser_launch)'),
			url: z.string().describe('URL to open'),
		},
		scope: ['browser:local'],
		risk: 'med',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_keystroke',
		description: '[Local Mac] Simulate keyboard input via AppleScript System Events.',
		schema: {
			keys: z
				.string()
				.describe(
					'Text to type, or a named key (return, tab, escape, space, delete, up, down, ...)',
				),
			modifiers: z.array(z.string()).optional().describe('Modifier keys'),
			app: z.string().optional().describe('Target application'),
			human: z.boolean().optional().describe('Type with randomized human-like delays'),
		},
		scope: ['shell'],
		risk: 'high',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_click',
		description: '[Local Mac] Click at screen coordinates using cliclick.',
		schema: {
			x: z.number().describe('X coordinate'),
			y: z.number().describe('Y coordinate'),
			button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button'),
			double: z.boolean().optional().describe('Double click'),
			human: z.boolean().optional().describe('Glide the pointer with easing before clicking'),
		},
		scope: ['shell'],
		risk: 'high',
		mutates: true,
	})

	defineMacTool(agent, {
		name: 'mac_app_list',
		description: '[Local Mac] List currently running applications.',
		schema: {},
		scope: ['read'],
		risk: 'low',
		mutates: false,
	})

	defineMacTool(agent, {
		name: 'mac_app_activate',
		description: '[Local Mac] Bring an application to the foreground.',
		schema: {
			name: z.string().describe('Application name'),
		},
		scope: ['shell'],
		risk: 'low',
		mutates: false,
	})
}
