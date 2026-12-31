import { sendOwnerNotice } from '../channels/owner-notice.ts'
import { decryptSecret, encryptSecret } from './crypto.ts'
import { getFleetConfig } from './fleet-config.ts'
import { getSecret, updateAppSecretIfVersion } from './secrets-store.ts'

// The stored grok login (#122): a CLIProxyAPI xAI auth file. Only the server
// renews it, inside one FleetDO instance; boxes get access without the refresh
// token. The request mirrors CLIProxyAPI v8.0.51 internal/auth/xai.
//
// Nothing here may log or return a token or a provider response body: failures
// are reported as the fixed words of XaiFailure, in the log also with xAI's
// numeric HTTP status.

export const XAI_LOGIN_SECRET = 'CPA_AUTH_XAI'
const XAI_DISCOVERY_URL = 'https://auth.x.ai/.well-known/openid-configuration'
/** Public OAuth client id of the Grok CLI, as CLIProxyAPI sends it. */
const XAI_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
const XAI_API_BASE_URL = 'https://api.x.ai/v1'
/** Below the box runner's own 30 s, so a box hears the cause. */
const REQUEST_TIMEOUT_MS = 20_000
/** Access must outlast the longest allowed agent by this much. */
const LIFE_MARGIN_MS = 30 * 60_000
/** Pause after a renewal that did not help, so a burst of boxes costs one attempt. */
const RETRY_PAUSE_MS = 60_000
const STORE_RETRY_DELAYS_MS = [250, 500, 1000, 2000]

const MARK_KEY = 'xai_login_mark'
const RENEWED_KEY = 'xai_login_renewed'

export type XaiFailure =
	| 'timeout'
	| 'network_error'
	| 'provider_error'
	| 'bad_provider_answer'
	| 'bad_token_endpoint'
	| 'no_refresh_token'
	| 'access_too_short'
	| 'store_failed'
	| 'interrupted'
	| 'not_configured'

export type XaiRenewal =
	| { state: 'ready' }
	/** xAI answered `invalid_grant`: only a new sign-in by the owner helps. */
	| { state: 'refused' }
	| { state: 'failed'; cause: XaiFailure }

/** What is known about one stored version (`updated_at`) of the login. */
interface LoginMark {
	version: number
	/** Set once xAI refused this version; it is never sent again. */
	refused?: { notified: boolean; status?: number }
	/** No new attempt before this time. */
	retry_at: number
	cause: XaiFailure
}

/** A renewed login on its way into the secrets store. */
interface RenewedLogin {
	from: string
	to: string
}

type Login = Record<string, unknown>

function parseLogin(value: string): Login {
	try {
		const parsed = JSON.parse(value)
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
	} catch {
		return {}
	}
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** When the login's access ends (ms); 0 when it does not say. */
export function xaiAccessExpiry(value: string): number {
	const login = parseLogin(value)
	return text(login.access_token) ? Date.parse(text(login.expired)) || 0 : 0
}

/** How long access must still last to be handed out without a renewal. */
export function xaiMinLifeMs(maxTtlSeconds: number): number {
	return maxTtlSeconds * 1000 + LIFE_MARGIN_MS
}

/** The login as a box gets it: access it can use but not renew. */
export function xaiLoginForBox(value: string): string {
	const { refresh_token: _refresh, id_token: _id, ...rest } = parseLogin(value)
	return JSON.stringify(rest)
}

class RenewalError extends Error {
	constructor(
		readonly cause: XaiFailure | 'invalid_grant',
		/** xAI clearly issued nothing, so the refresh token is still good. */
		readonly nothingIssued = false,
		/** HTTP status of xAI's answer, when there was one. */
		readonly status?: number,
	) {
		super(cause)
	}
}

/** What a warning says about a failure: the fixed word and the status only. */
const logCause = (cause: string, status?: number) =>
	status === undefined ? cause : `${cause}, status ${status}`

/** The refresh token may only ever travel to x.ai over https. */
function checkedEndpoint(raw: string, status?: number): string {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		throw new RenewalError('bad_token_endpoint', false, status)
	}
	const onXai = url.hostname === 'x.ai' || url.hostname.endsWith('.x.ai')
	if (url.protocol !== 'https:' || !onXai)
		throw new RenewalError('bad_token_endpoint', false, status)
	return url.href
}

/** One provider request; redirects are not followed, so a token cannot leave x.ai. */
async function providerJson(
	url: string,
	init: RequestInit,
): Promise<{ status: number; body: Login }> {
	const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	try {
		const res = await fetch(url, { ...init, redirect: 'manual', signal })
		return { status: res.status, body: parseLogin(await res.text()) }
	} catch {
		throw new RenewalError(signal.aborted ? 'timeout' : 'network_error')
	}
}

async function tokenEndpoint(login: Login): Promise<string> {
	const stored = text(login.token_endpoint)
	if (stored) return checkedEndpoint(stored)
	const { status, body } = await providerJson(XAI_DISCOVERY_URL, {
		headers: { Accept: 'application/json' },
	})
	if (status !== 200) throw new RenewalError('provider_error', false, status)
	return checkedEndpoint(text(body.token_endpoint), status)
}

/** Spend the refresh token once and return the login that replaces `login`. */
async function requestRenewal(
	endpoint: string,
	login: Login,
	refreshToken: string,
): Promise<Login> {
	const askedAt = Date.now()
	const { status, body } = await providerJson(endpoint, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded',
			Accept: 'application/json',
		},
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			client_id: XAI_CLIENT_ID,
			refresh_token: refreshToken,
		}).toString(),
	})
	if (status !== 200) {
		const refused = status < 500 && body.error === 'invalid_grant'
		if (refused) throw new RenewalError('invalid_grant', false, status)
		// A 5xx may follow a spent token (a 504, say); a redirect or a 4xx does not.
		throw new RenewalError('provider_error', status >= 300 && status < 500, status)
	}
	const accessToken = text(body.access_token)
	if (!accessToken) throw new RenewalError('bad_provider_answer', false, status)

	const rfc3339 = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')
	const life = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : null
	return {
		...login,
		type: 'xai',
		auth_kind: 'oauth',
		access_token: accessToken,
		refresh_token: text(body.refresh_token) || refreshToken,
		...(text(body.id_token) ? { id_token: text(body.id_token) } : {}),
		...(text(body.token_type) ? { token_type: text(body.token_type) } : {}),
		...(life ? { expires_in: life, expired: rfc3339(askedAt + life * 1000) } : {}),
		base_url: text(login.base_url) || XAI_API_BASE_URL,
		last_refresh: rfc3339(askedAt),
	}
}

/**
 * Store a renewed login over the one it was renewed from. Returns the new
 * version, or null when the stored login is another one by now (the owner
 * signed in again), which then wins. Throws when the store stays unreachable.
 */
async function storeRenewed(env: Env, renewed: RenewedLogin): Promise<number | null> {
	for (let attempt = 0; ; attempt++) {
		try {
			const current = await getSecret(XAI_LOGIN_SECRET, 'app', '', env)
			if (current?.value !== renewed.from) return null
			const version = await updateAppSecretIfVersion(
				XAI_LOGIN_SECRET,
				renewed.to,
				current.metadata.updated_at,
				env,
			)
			if (version !== null) return version
			// The row moved between the read and the write: look again.
		} catch (err) {
			if (attempt >= STORE_RETRY_DELAYS_MS.length) throw err
			await new Promise((r) => setTimeout(r, STORE_RETRY_DELAYS_MS[attempt]))
		}
	}
}

/**
 * Make sure the stored login's access lasts `xaiMinLifeMs`, renewing it at xAI
 * if not. Must only run inside the FleetDO, which runs one call at a time.
 */
export async function renewXaiLogin(env: Env, storage: DurableObjectStorage): Promise<XaiRenewal> {
	const minLife = xaiMinLifeMs((await getFleetConfig(env)).max_ttl_seconds)

	// A renewed login an earlier call could not store: the old refresh token may
	// be spent, so this one is stored before anything else happens.
	const parked = await storage.get<{ encrypted: ArrayBuffer; iv: ArrayBuffer }>(RENEWED_KEY)
	if (parked) {
		const plain = await decryptSecret({ encrypted_value: parked.encrypted, iv: parked.iv }, env)
		return settle(env, storage, JSON.parse(plain), minLife)
	}

	const stored = await getSecret(XAI_LOGIN_SECRET, 'app', '', env)
	if (!stored) return { state: 'failed', cause: 'not_configured' }
	if (xaiAccessExpiry(stored.value) >= Date.now() + minLife) return { state: 'ready' }

	const version = stored.metadata.updated_at
	const mark = await storage.get<LoginMark>(MARK_KEY)
	if (mark?.version === version) {
		if (mark.refused) return refuse(env, storage, mark)
		if (Date.now() < mark.retry_at) {
			console.warn(`xai login: not asked again yet (${mark.cause})`)
			return { state: 'failed', cause: mark.cause }
		}
	}

	const setMark = (cause: XaiFailure, retryAt: number) =>
		storage.put<LoginMark>(MARK_KEY, { version, cause, retry_at: retryAt })
	const login = parseLogin(stored.value)
	const soon = Date.now() + RETRY_PAUSE_MS
	// Once the token was sent and xAI did not clearly turn it down, it may be used
	// up, and sending it again could cancel the access running agents still hold.
	// So the next attempt waits until that access has ended.
	const afterAccessEnds = Math.max(soon, xaiAccessExpiry(stored.value))
	let sent = false
	let renewed: RenewedLogin
	try {
		const refreshToken = text(login.refresh_token)
		if (!refreshToken) throw new RenewalError('no_refresh_token')
		const endpoint = await tokenEndpoint(login)
		// Written before the token leaves, so a restart in between counts as sent.
		await setMark('interrupted', afterAccessEnds)
		sent = true
		const next = await requestRenewal(endpoint, login, refreshToken)
		renewed = { from: stored.value, to: JSON.stringify(next) }
	} catch (err) {
		if (!(err instanceof RenewalError)) throw err
		if (err.cause === 'invalid_grant') {
			const current = await getSecret(XAI_LOGIN_SECRET, 'app', '', env)
			// The owner signed in again meanwhile: that login decides.
			if (current && current.value !== stored.value) return renewXaiLogin(env, storage)
			return refuse(env, storage, {
				version: current?.metadata.updated_at ?? version,
				cause: 'provider_error',
				retry_at: 0,
				refused: { notified: false, status: err.status },
			})
		}
		await setMark(err.cause, sent && !err.nothingIssued ? afterAccessEnds : soon)
		console.warn(`xai login: renewal failed (${logCause(err.cause, err.status)})`)
		return { state: 'failed', cause: err.cause }
	}
	const { encrypted, iv } = await encryptSecret(JSON.stringify(renewed), env)
	await storage.put(RENEWED_KEY, { encrypted, iv })
	return settle(env, storage, renewed, minLife)
}

/** Move a renewed login from the object's storage into the secrets store. */
async function settle(
	env: Env,
	storage: DurableObjectStorage,
	renewed: RenewedLogin,
	minLife: number,
): Promise<XaiRenewal> {
	let version: number | null
	try {
		version = await storeRenewed(env, renewed)
	} catch {
		console.warn('xai login: renewed, but storing it failed; kept for the next call')
		return { state: 'failed', cause: 'store_failed' }
	}
	await storage.delete(RENEWED_KEY)
	if (version === null) return renewXaiLogin(env, storage)
	if (xaiAccessExpiry(renewed.to) >= Date.now() + minLife) return { state: 'ready' }

	console.warn('xai login: renewed access is shorter than the longest allowed agent needs')
	const cause = 'access_too_short'
	await storage.put<LoginMark>(MARK_KEY, { version, cause, retry_at: Date.now() + RETRY_PAUSE_MS })
	return { state: 'failed', cause }
}

/** Remember a refused login and tell the owner once, however many boxes ask. */
async function refuse(
	env: Env,
	storage: DurableObjectStorage,
	mark: LoginMark,
): Promise<XaiRenewal> {
	await storage.put(MARK_KEY, mark)
	if (!mark.refused?.notified) {
		const cause = logCause('invalid_grant', mark.refused?.status)
		console.warn(`xai login: refused by xAI (${cause}), a new sign-in is needed`)
		try {
			// No underscores: Telegram drops messages with unbalanced Markdown.
			await sendOwnerNotice(
				env,
				'Fermi: xAI refused the stored grok login. Grok agents cannot start until you sign in to xAI again and store the new login.',
			)
			await storage.put<LoginMark>(MARK_KEY, {
				...mark,
				refused: { ...mark.refused, notified: true },
			})
		} catch {
			console.warn('xai login: the notice about the refused login could not be sent')
		}
	}
	return { state: 'refused' }
}
