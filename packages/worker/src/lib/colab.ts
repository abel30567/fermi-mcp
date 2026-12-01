import { getSecret } from './secrets-store.ts'

/**
 * Minimal Google Colab runtime client (fermi-mcp#99), the Colab counterpart of
 * aws-ec2.ts. It speaks the same `/tun/m/*` protocol as Google's
 * `google-colab-cli`: assign/unassign need an XSRF token from a GET first, and
 * every body starts with the `)]}'\n` XSSI prefix. Errors never carry the
 * OAuth, proxy or box tokens.
 */

export const COLAB_DOMAIN = 'https://colab.research.google.com'
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
/** Fermi secret holding an `authorized_user` OAuth bundle with the `colaboratory` scope. */
export const COLAB_OAUTH_SECRET = 'COLAB_OAUTH'
const XSSI_PREFIX = ")]}'\n"
const CLIENT_AGENT = 'fermi'

export interface ColabCreds {
	client_id: string
	client_secret: string
	refresh_token: string
}

export interface RuntimeProxy {
	url: string
	token: string
}

export interface ColabAssignment {
	endpoint: string
	proxy: RuntimeProxy
}

export async function getColabCreds(env: Env): Promise<ColabCreds | null> {
	const secret = await getSecret(COLAB_OAUTH_SECRET, 'app', '', env)
	if (!secret) return null
	try {
		const b = JSON.parse(secret.value)
		if (
			typeof b.client_id !== 'string' ||
			typeof b.client_secret !== 'string' ||
			typeof b.refresh_token !== 'string'
		)
			return null
		return {
			client_id: b.client_id,
			client_secret: b.client_secret,
			refresh_token: b.refresh_token,
		}
	} catch {
		return null
	}
}

/** Exchange the refresh token for a short-lived access token. */
export async function colabAccessToken(
	creds: ColabCreds,
): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
	const res = await fetch(GOOGLE_TOKEN_URL, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			client_id: creds.client_id,
			client_secret: creds.client_secret,
			refresh_token: creds.refresh_token,
		}).toString(),
	})
	if (!res.ok) return { ok: false, error: `google_token_http_${res.status}` }
	const body = (await res.json()) as { access_token?: unknown }
	if (typeof body.access_token !== 'string') return { ok: false, error: 'google_token_missing' }
	return { ok: true, token: body.access_token }
}

type TunResult = { ok: true; body: Record<string, unknown> } | { ok: false; status: number }

async function tun(
	accessToken: string,
	path: string,
	init: { method?: string; xsrf?: string; params?: Record<string, string> } = {},
): Promise<TunResult> {
	const url = new URL(`/tun/m/${path}`, COLAB_DOMAIN)
	for (const [k, v] of Object.entries(init.params ?? {})) url.searchParams.set(k, v)
	url.searchParams.set('authuser', '0')
	const headers: Record<string, string> = {
		authorization: `Bearer ${accessToken}`,
		accept: 'application/json',
		'x-colab-client-agent': CLIENT_AGENT,
	}
	if (init.xsrf) headers['x-goog-colab-token'] = init.xsrf
	const res = await fetch(url.toString(), { method: init.method ?? 'GET', headers })
	if (!res.ok) return { ok: false, status: res.status }
	let text = await res.text()
	if (text.startsWith(XSSI_PREFIX)) text = text.slice(XSSI_PREFIX.length)
	try {
		return { ok: true, body: text ? JSON.parse(text) : {} }
	} catch {
		return { ok: false, status: 502 }
	}
}

const tunError = (status: number) =>
	status === 412 ? 'colab_too_many_assignments' : `colab_http_${status}`

/** Colab's notebook hash: a UUID made web-safe and padded to 44 chars with '.'. */
export function notebookHash(uuid: string): string {
	return uuid.replaceAll('-', '_').padEnd(44, '.')
}

function proxyFrom(body: Record<string, unknown>): RuntimeProxy | null {
	const info = body.runtimeProxyInfo as { url?: unknown; token?: unknown } | undefined
	if (typeof info?.url !== 'string' || typeof info.token !== 'string') return null
	return { url: info.url, token: info.token }
}

/**
 * Assign a CPU runtime. GET returns either an XSRF token (POST to assign) or an
 * existing assignment for this notebook hash. 412 means the account is at its
 * concurrent-assignment limit.
 */
export async function assignRuntime(
	accessToken: string,
	opts: { notebookHash: string; highMem?: boolean },
): Promise<({ ok: true } & ColabAssignment) | { ok: false; error: string; endpoint?: string }> {
	const params: Record<string, string> = { nbh: opts.notebookHash }
	if (opts.highMem) params.shape = 'hm'
	const pre = await tun(accessToken, 'assign', { params })
	if (!pre.ok) return { ok: false, error: tunError(pre.status) }
	let body = pre.body
	if (typeof body.endpoint !== 'string') {
		if (typeof body.token !== 'string') return { ok: false, error: 'colab_no_xsrf_token' }
		const post = await tun(accessToken, 'assign', { method: 'POST', xsrf: body.token, params })
		if (!post.ok) return { ok: false, error: tunError(post.status) }
		body = post.body
	}
	if (typeof body.endpoint !== 'string') return { ok: false, error: 'colab_bad_assign_response' }
	const proxy = proxyFrom(body)
	// The runtime exists without a usable proxy: hand the endpoint back so the caller releases it.
	if (!proxy) return { ok: false, error: 'colab_bad_assign_response', endpoint: body.endpoint }
	return { ok: true, endpoint: body.endpoint, proxy }
}

export async function unassignRuntime(
	accessToken: string,
	endpoint: string,
): Promise<{ ok: boolean; error?: string }> {
	const path = `unassign/${encodeURIComponent(endpoint)}`
	const pre = await tun(accessToken, path)
	// 404: Colab no longer knows the runtime, so there is nothing to release.
	if (!pre.ok) return pre.status === 404 ? { ok: true } : { ok: false, error: tunError(pre.status) }
	if (typeof pre.body.token !== 'string') return { ok: false, error: 'colab_no_xsrf_token' }
	const post = await tun(accessToken, path, { method: 'POST', xsrf: pre.body.token })
	if (!post.ok && post.status !== 404) return { ok: false, error: tunError(post.status) }
	return { ok: true }
}

export async function listAssignments(
	accessToken: string,
): Promise<{ ok: true; endpoints: string[] } | { ok: false; error: string }> {
	const res = await tun(accessToken, 'assignments')
	if (!res.ok) return { ok: false, error: tunError(res.status) }
	const list = (res.body.assignments as { endpoint?: unknown }[] | undefined) ?? []
	return {
		ok: true,
		endpoints: list.map((a) => a.endpoint).filter((e): e is string => typeof e === 'string'),
	}
}

/** True only when the assignment list loads and no longer holds `endpoint`. */
export async function isRuntimeGone(
	accessToken: string,
	endpoint: string,
): Promise<{ confirmed: boolean; error?: string }> {
	const list = await listAssignments(accessToken)
	if (!list.ok) return { confirmed: false, error: list.error }
	return { confirmed: !list.endpoints.includes(endpoint) }
}

/** Unassign, then confirm against the assignment list: `confirmed` only once Colab no longer lists it. */
export async function releaseRuntime(
	accessToken: string,
	endpoint: string,
): Promise<{ confirmed: boolean; error?: string }> {
	const un = await unassignRuntime(accessToken, endpoint)
	if (!un.ok) return { confirmed: false, error: un.error }
	return isRuntimeGone(accessToken, endpoint)
}

/** The slice of a WebSocket that bootstrapRuntime uses; injectable for tests. */
export interface SocketLike {
	send(data: string): void
	close(): void
	addEventListener(type: 'message', fn: (e: { data: unknown }) => void): void
	addEventListener(type: 'close' | 'error', fn: () => void): void
}
export type OpenSocket = (url: string, headers: Record<string, string>) => Promise<SocketLike>

/** Workers outbound WebSocket: an https fetch with Upgrade, accepted locally. */
export const workersOpenSocket: OpenSocket = async (url, headers) => {
	const res = await fetch(url, { headers: { ...headers, upgrade: 'websocket' } })
	const ws = res.webSocket
	if (!ws) throw new Error(`colab_ws_upgrade_${res.status}`)
	ws.accept()
	return ws as unknown as SocketLike
}

function base64(text: string): string {
	const bytes = new TextEncoder().encode(text)
	let bin = ''
	for (let i = 0; i < bytes.length; i += 0x8000)
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
	return btoa(bin)
}

export const BOOT_SCRIPT_PATH = '/var/tmp/fermi-boot.sh'
export const BOOT_LOG_PATH = '/var/log/fermi-boot.log'

/** Python run in the kernel: write the script 0700 and start it detached, so it outlives the kernel. */
export function bootLauncherCode(script: string): string {
	return [
		'import base64, os, subprocess',
		`p = ${JSON.stringify(BOOT_SCRIPT_PATH)}`,
		'fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o700)',
		`os.write(fd, base64.b64decode(${JSON.stringify(base64(script))}))`,
		'os.close(fd)',
		`log = open(${JSON.stringify(BOOT_LOG_PATH)}, 'ab')`,
		"subprocess.Popen(['bash', p], stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)",
		"print('fermi-boot started')",
	].join('\n')
}

/**
 * Start `script` on the runtime: create a kernel, run the launcher over the
 * kernel WebSocket, wait for its execute_reply, then delete the kernel. The
 * script keeps running in its own session after the kernel is gone.
 */
export async function bootstrapRuntime(
	proxy: RuntimeProxy,
	script: string,
	opts: { openSocket?: OpenSocket; timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
	const base = proxy.url.replace(/\/$/, '')
	const headers = {
		'x-colab-runtime-proxy-token': proxy.token,
		'x-colab-client-agent': CLIENT_AGENT,
	}
	const created = await fetch(`${base}/api/kernels`, {
		method: 'POST',
		headers: { ...headers, 'content-type': 'application/json' },
		body: JSON.stringify({ name: 'python3' }),
	})
	if (!created.ok) return { ok: false, error: `colab_kernel_http_${created.status}` }
	const kernelId = ((await created.json()) as { id?: unknown }).id
	if (typeof kernelId !== 'string') return { ok: false, error: 'colab_kernel_no_id' }

	const session = crypto.randomUUID()
	const msgId = crypto.randomUUID()
	let result: { ok: boolean; error?: string }
	try {
		const ws = await (opts.openSocket ?? workersOpenSocket)(
			`${base}/api/kernels/${kernelId}/channels?session_id=${session}`,
			headers,
		)
		result = await new Promise((resolve) => {
			const timer = setTimeout(
				() => resolve({ ok: false, error: 'colab_exec_timeout' }),
				opts.timeoutMs ?? 60_000,
			)
			const finish = (r: { ok: boolean; error?: string }) => {
				clearTimeout(timer)
				resolve(r)
			}
			ws.addEventListener('message', (e) => {
				let msg: {
					msg_type?: string
					parent_header?: { msg_id?: string }
					content?: { status?: string; ename?: string }
				}
				try {
					msg = JSON.parse(String(e.data))
				} catch {
					return
				}
				if (msg.parent_header?.msg_id !== msgId || msg.msg_type !== 'execute_reply') return
				finish(
					msg.content?.status === 'ok'
						? { ok: true }
						: { ok: false, error: `colab_exec_${msg.content?.ename ?? msg.content?.status}` },
				)
			})
			ws.addEventListener('close', () => finish({ ok: false, error: 'colab_ws_closed' }))
			ws.addEventListener('error', () => finish({ ok: false, error: 'colab_ws_error' }))
			ws.send(
				JSON.stringify({
					header: {
						msg_id: msgId,
						username: CLIENT_AGENT,
						session,
						msg_type: 'execute_request',
						version: '5.3',
						date: new Date().toISOString(),
					},
					parent_header: {},
					metadata: {},
					content: {
						code: bootLauncherCode(script),
						silent: false,
						store_history: false,
						user_expressions: {},
						allow_stdin: false,
						stop_on_error: true,
					},
					channel: 'shell',
					buffers: [],
				}),
			)
		})
		try {
			ws.close()
		} catch {}
	} catch (err) {
		const m = String(err).match(/colab_ws_upgrade_\d+/)
		result = { ok: false, error: m ? m[0] : 'colab_ws_failed' }
	}
	// Best effort: an orphan kernel dies with the runtime anyway.
	await fetch(`${base}/api/kernels/${kernelId}`, { method: 'DELETE', headers }).catch(() => {})
	return result
}
