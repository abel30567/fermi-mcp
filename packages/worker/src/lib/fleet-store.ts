export interface BoxRow {
	box_id: string
	provider: 'aws' | 'cloudflare' | 'private' | 'colab'
	status: 'provisioning' | 'online' | 'offline' | 'destroyed'
	instance_ref: string | null
	mcp_url: string | null
	oauth_client_id: string | null
	region: string | null
	snapshot_ref: string | null
	last_heartbeat_at: number | null
	created_at: number
	destroyed_at: number | null
	meta: string
}

export interface CloudAgentRow {
	id: string
	box_id: string | null
	task_id: string | null
	queue: string
	status: 'launching' | 'running' | 'waiting_human' | 'done' | 'failed' | 'destroyed'
	route: 'claude' | 'codex' | 'grok' | 'antigravity'
	prompt: string
	proof_contract: string
	budget_usd: number | null
	ttl_seconds: number | null
	cost_usd: number
	inference_usd: number
	exit_reason: string | null
	artifacts_prefix: string | null
	created_at: number
	started_at: number | null
	ended_at: number | null
	/** Per-launch EC2 size (#43); null = fleet default at provision time. */
	instance_type: string | null
	/** Liveness (#42): last `working:` progress note, and runner restarts seen. */
	last_working_event_at: number | null
	restart_count: number
	/** Alternate subscription account (claude or antigravity route); null = default token. */
	account: string | null
}

/** Alternate Claude account ids: lowercase, map 1:1 onto a secret name suffix. */
export const CLAUDE_ACCOUNT_RE = /^[a-z][a-z0-9_]{0,31}$/

/** Fermi secret holding the Claude Code OAuth token for an account (null = default). */
export function claudeTokenSecretName(account: string | null): string {
	return account ? `CLAUDE_CODE_OAUTH_TOKEN_${account.toUpperCase()}` : 'CLAUDE_CODE_OAUTH_TOKEN'
}

/** Fermi secret holding the Antigravity ACP OAuth bundle for an account (null = default). */
export function antigravityTokenSecretName(account: string | null): string {
	return account ? `AGY_ACP_TOKEN_${account.toUpperCase()}` : 'AGY_ACP_TOKEN'
}

/** Agent record plus its box's heartbeat, so clients check liveness without parsing events (#42). */
export type CloudAgentView = CloudAgentRow & { last_heartbeat_at: number | null }

export async function registerBox(
	db: D1Database,
	input: {
		boxId: string
		provider?: BoxRow['provider']
		region?: string
		snapshotRef?: string
		instanceRef?: string
		mcpUrl?: string
		oauthClientId?: string
		meta?: Record<string, unknown>
	},
): Promise<BoxRow> {
	const createdAt = Date.now()
	await db
		.prepare(
			`INSERT INTO boxes (box_id, provider, region, snapshot_ref, instance_ref, mcp_url, oauth_client_id, created_at, meta)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
		)
		.bind(
			input.boxId,
			input.provider ?? 'aws',
			input.region ?? null,
			input.snapshotRef ?? null,
			input.instanceRef ?? null,
			input.mcpUrl ?? null,
			input.oauthClientId ?? null,
			createdAt,
			JSON.stringify(input.meta ?? {}),
		)
		.run()
	return (await getBox(db, input.boxId)) as BoxRow
}

export async function updateBox(
	db: D1Database,
	boxId: string,
	patch: {
		status?: BoxRow['status']
		instanceRef?: string
		mcpUrl?: string
		oauthClientId?: string
		lastHeartbeatAt?: number
		destroyedAt?: number
	},
): Promise<{ ok: boolean }> {
	const sets: string[] = []
	const binds: unknown[] = []
	const add = (col: string, val: unknown) => {
		binds.push(val)
		sets.push(`${col} = ?${binds.length}`)
	}
	if (patch.status !== undefined) add('status', patch.status)
	if (patch.instanceRef !== undefined) add('instance_ref', patch.instanceRef)
	if (patch.mcpUrl !== undefined) add('mcp_url', patch.mcpUrl)
	if (patch.oauthClientId !== undefined) add('oauth_client_id', patch.oauthClientId)
	if (patch.lastHeartbeatAt !== undefined) add('last_heartbeat_at', patch.lastHeartbeatAt)
	if (patch.destroyedAt !== undefined) add('destroyed_at', patch.destroyedAt)
	if (sets.length === 0) return { ok: true }
	binds.push(boxId)
	const { meta } = await db
		.prepare(`UPDATE boxes SET ${sets.join(', ')} WHERE box_id = ?${binds.length}`)
		.bind(...binds)
		.run()
	return { ok: meta.changes > 0 }
}

/** Heartbeat marks a live box online; destroyed boxes stay destroyed. */
export async function heartbeatBox(db: D1Database, boxId: string): Promise<{ ok: boolean }> {
	const { meta } = await db
		.prepare(
			`UPDATE boxes SET status = 'online', last_heartbeat_at = ?1
			 WHERE box_id = ?2 AND status != 'destroyed'`,
		)
		.bind(Date.now(), boxId)
		.run()
	return { ok: meta.changes > 0 }
}

/** Revocation must survive SQL status flips: destroy scrubs the token hash. */
export async function scrubBoxToken(db: D1Database, boxId: string): Promise<void> {
	const box = await getBox(db, boxId)
	if (!box) return
	let meta: Record<string, unknown> = {}
	try {
		meta = JSON.parse(box.meta)
	} catch {}
	meta.token_hash = null
	await db
		.prepare('UPDATE boxes SET meta = ?1 WHERE box_id = ?2')
		.bind(JSON.stringify(meta), boxId)
		.run()
}

export async function getBox(db: D1Database, boxId: string): Promise<BoxRow | null> {
	return await db.prepare('SELECT * FROM boxes WHERE box_id = ?1').bind(boxId).first<BoxRow>()
}

/** Live (not destroyed) boxes per provider: fleet status, and the Colab cap (#99). */
export async function activeBoxCounts(db: D1Database): Promise<Record<string, number>> {
	const { results } = await db
		.prepare(
			"SELECT provider, COUNT(*) AS n FROM boxes WHERE status != 'destroyed' GROUP BY provider",
		)
		.all<{ provider: string; n: number }>()
	return Object.fromEntries(results.map((r) => [r.provider, r.n]))
}

/** Reaper-scope queries: UNBOUNDED and status-filtered. The 2026-09-06 review
 * showed LIMIT windows filling with destroyed rows, emptying the live set and
 * turning the orphan sweep into a fleet massacre. Never LIMIT these.
 *
 * They run every five minutes, so they must not scan (#118). SQLite uses no index
 * for `!=`; the two ranges below mean the same and use boxes_status. Do not list
 * the live statuses instead: a status added later would be missing from the result. */
const BOX_NOT_DESTROYED = "(status < 'destroyed' OR status > 'destroyed')"

export async function listActiveBoxes(db: D1Database): Promise<BoxRow[]> {
	const { results } = await db
		.prepare(`SELECT * FROM boxes WHERE ${BOX_NOT_DESTROYED}`)
		.all<BoxRow>()
	return results
}

export async function listReaperAgents(db: D1Database): Promise<CloudAgentRow[]> {
	const { results } = await db
		.prepare(
			`SELECT * FROM cloud_agents
			 WHERE status IN ('launching','running','waiting_human')
			    OR box_id IN (SELECT box_id FROM boxes WHERE ${BOX_NOT_DESTROYED})`,
		)
		.all<CloudAgentRow>()
	return results
}

export async function listBoxes(
	db: D1Database,
	opts: { status?: BoxRow['status']; limit?: number } = {},
): Promise<BoxRow[]> {
	const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
	if (opts.status) {
		const { results } = await db
			.prepare('SELECT * FROM boxes WHERE status = ?1 ORDER BY created_at DESC LIMIT ?2')
			.bind(opts.status, limit)
			.all<BoxRow>()
		return results
	}
	const { results } = await db
		.prepare('SELECT * FROM boxes ORDER BY created_at DESC LIMIT ?1')
		.bind(limit)
		.all<BoxRow>()
	return results
}

export async function createCloudAgent(
	db: D1Database,
	input: {
		id?: string
		queue: string
		prompt: string
		proofContract: string
		route?: CloudAgentRow['route']
		boxId?: string
		taskId?: string
		budgetUsd?: number
		ttlSeconds?: number
		instanceType?: string
		account?: string
	},
): Promise<CloudAgentRow> {
	const id = input.id ?? `ca_${crypto.randomUUID()}`
	await db
		.prepare(
			`INSERT INTO cloud_agents (id, box_id, task_id, queue, route, prompt, proof_contract, budget_usd, ttl_seconds, created_at, instance_type, account)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
		)
		.bind(
			id,
			input.boxId ?? null,
			input.taskId ?? null,
			input.queue,
			input.route ?? 'claude',
			input.prompt,
			input.proofContract,
			input.budgetUsd ?? null,
			input.ttlSeconds ?? null,
			Date.now(),
			input.instanceType ?? null,
			input.account ?? null,
		)
		.run()
	return (await getCloudAgent(db, id)) as CloudAgentRow
}

export async function updateCloudAgent(
	db: D1Database,
	id: string,
	patch: {
		status?: CloudAgentRow['status']
		boxId?: string
		taskId?: string
		startedAt?: number
		endedAt?: number
		exitReason?: string
		costUsd?: number
		inferenceUsd?: number
		artifactsPrefix?: string
		lastWorkingEventAt?: number
		/** Adds to restart_count (atomic in SQL). */
		restartsDelta?: number
	},
): Promise<{ ok: boolean }> {
	const sets: string[] = []
	const binds: unknown[] = []
	const add = (col: string, val: unknown) => {
		binds.push(val)
		sets.push(`${col} = ?${binds.length}`)
	}
	if (patch.status !== undefined) add('status', patch.status)
	if (patch.boxId !== undefined) add('box_id', patch.boxId)
	if (patch.taskId !== undefined) add('task_id', patch.taskId)
	if (patch.startedAt !== undefined) add('started_at', patch.startedAt)
	if (patch.endedAt !== undefined) add('ended_at', patch.endedAt)
	if (patch.exitReason !== undefined) add('exit_reason', patch.exitReason)
	if (patch.costUsd !== undefined) add('cost_usd', patch.costUsd)
	if (patch.inferenceUsd !== undefined) add('inference_usd', patch.inferenceUsd)
	if (patch.artifactsPrefix !== undefined) add('artifacts_prefix', patch.artifactsPrefix)
	if (patch.lastWorkingEventAt !== undefined) add('last_working_event_at', patch.lastWorkingEventAt)
	if (patch.restartsDelta) {
		binds.push(patch.restartsDelta)
		sets.push(`restart_count = restart_count + ?${binds.length}`)
	}
	if (sets.length === 0) return { ok: true }
	binds.push(id)
	const { meta } = await db
		.prepare(`UPDATE cloud_agents SET ${sets.join(', ')} WHERE id = ?${binds.length}`)
		.bind(...binds)
		.run()
	return { ok: meta.changes > 0 }
}

export async function getCloudAgent(db: D1Database, id: string): Promise<CloudAgentRow | null> {
	return await db
		.prepare('SELECT * FROM cloud_agents WHERE id = ?1')
		.bind(id)
		.first<CloudAgentRow>()
}

export async function withBoxHeartbeat(
	db: D1Database,
	row: CloudAgentRow,
): Promise<CloudAgentView> {
	const box = row.box_id ? await getBox(db, row.box_id) : null
	return { ...row, last_heartbeat_at: box?.last_heartbeat_at ?? null }
}

/** Characters of each prompt that the list returns; `getCloudAgent` returns all of it. */
export const LIST_PROMPT_CHARS = 400

// Every cloud_agents column in table order; a test compares them with the table.
const LIST_COLUMNS = [
	'id',
	'box_id',
	'task_id',
	'queue',
	'status',
	'route',
	'prompt',
	'proof_contract',
	'budget_usd',
	'ttl_seconds',
	'cost_usd',
	'exit_reason',
	'artifacts_prefix',
	'created_at',
	'started_at',
	'ended_at',
	'inference_usd',
	'instance_type',
	'last_working_event_at',
	'restart_count',
	'account',
] as const satisfies readonly (keyof CloudAgentRow)[]

const LIST_SELECT = LIST_COLUMNS.map((c) =>
	c === 'prompt' ? `substr(prompt, 1, ${LIST_PROMPT_CHARS}) AS prompt` : c,
).join(', ')

/** Newest agents first, with only the start of each prompt: full ones made the list 1 MB (#120). */
export async function listCloudAgents(
	db: D1Database,
	opts: { status?: CloudAgentRow['status']; limit?: number } = {},
): Promise<CloudAgentRow[]> {
	const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100)
	if (opts.status) {
		const { results } = await db
			.prepare(
				`SELECT ${LIST_SELECT} FROM cloud_agents WHERE status = ?1 ORDER BY created_at DESC LIMIT ?2`,
			)
			.bind(opts.status, limit)
			.all<CloudAgentRow>()
		return results
	}
	const { results } = await db
		.prepare(`SELECT ${LIST_SELECT} FROM cloud_agents ORDER BY created_at DESC LIMIT ?1`)
		.bind(limit)
		.all<CloudAgentRow>()
	return results
}

/** Consecutive same-status API failures on a route before it is flagged unavailable. */
export const ROUTE_UNAVAILABLE_THRESHOLD = 3
const API_ERROR_RE = /^harness api_error ([^\s:]+)/

export interface RouteHealth {
	route: CloudAgentRow['route']
	unavailable: boolean
	/** Leading run of ended agents on this route that failed with the same API error. */
	consecutive_api_errors: number
	api_error_status: string | null
	/** exit_reason of the most recent such failure (the message the API returned). */
	last_error: string | null
	since: number | null
}

/**
 * Fleet-wide route health from the agent list (#47): if the N most recently
 * ended agents on a route all died with the same `harness api_error <status>`
 * (spend cap, 429, auth), orchestrators should stop relaunching into it.
 */
export function routeHealth(
	agents: CloudAgentRow[],
	route: CloudAgentRow['route'],
	account: string | null = null,
): RouteHealth {
	// Each Claude account has its own spend cap, so health is per account.
	const ended = agents
		.filter((a) => a.route === route && (a.account ?? null) === account && a.ended_at != null)
		.sort((a, b) => (b.ended_at ?? 0) - (a.ended_at ?? 0))
	let status: string | null = null
	let count = 0
	let since: number | null = null
	let lastError: string | null = null
	for (const a of ended) {
		const m = a.exit_reason ? API_ERROR_RE.exec(a.exit_reason) : null
		if (!m || (status !== null && m[1] !== status)) break
		status = m[1]
		count++
		since = a.ended_at
		lastError ??= a.exit_reason
	}
	return {
		route,
		unavailable: count >= ROUTE_UNAVAILABLE_THRESHOLD,
		consecutive_api_errors: count,
		api_error_status: status,
		last_error: lastError,
		since,
	}
}
