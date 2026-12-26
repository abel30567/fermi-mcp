import { env } from 'cloudflare:test'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { listActiveBoxes, listReaperAgents } from '../src/lib/fleet-store.ts'
import { clearFleet, setupFleetSchema } from './setup-d1.ts'

/** The queries before #118: slow, but the definition of the right rows. */
const REFERENCE_AGENTS = `SELECT ca.* FROM cloud_agents ca
	WHERE ca.status IN ('launching','running','waiting_human')
	   OR (ca.box_id IS NOT NULL AND EXISTS (
	        SELECT 1 FROM boxes b WHERE b.box_id = ca.box_id AND b.status != 'destroyed'))`
const REFERENCE_BOXES = "SELECT * FROM boxes WHERE status != 'destroyed'"

const BOX_STATUSES = ['provisioning', 'online', 'offline', 'destroyed']
const AGENT_STATUSES = ['launching', 'running', 'waiting_human', 'done', 'failed', 'destroyed']

type Row = Record<string, unknown>

async function rows(sql: string): Promise<Row[]> {
	return (await env.FERMI_DB.prepare(sql).all<Row>()).results
}

const sorted = (list: object[]) => list.map((r) => JSON.stringify(r)).sort()

/** Query plan of the statement a store function really prepares. */
async function planOf(list: (db: D1Database) => Promise<unknown>): Promise<string[]> {
	const prepared: string[] = []
	await list({
		prepare(sql: string) {
			prepared.push(sql)
			return env.FERMI_DB.prepare(sql)
		},
	} as D1Database)
	expect(prepared).toHaveLength(1)
	return (await rows(`EXPLAIN QUERY PLAN ${prepared[0]}`)).map((r) => String(r.detail))
}

describe('reaper queries (#118)', () => {
	beforeAll(async () => {
		await setupFleetSchema()
	})

	// Every agent status without a box, alone on a box of every status, and
	// sharing a box; plus one box of every status without an agent.
	beforeEach(async () => {
		await clearFleet()
		const box = env.FERMI_DB.prepare(
			'INSERT INTO boxes (box_id, status, created_at) VALUES (?1, ?2, 1)',
		)
		const agent = env.FERMI_DB.prepare(
			"INSERT INTO cloud_agents (id, box_id, queue, status, prompt, proof_contract, created_at) VALUES (?1, ?2, 'q', ?3, 'p', 'c', 1)",
		)
		const boxes: D1PreparedStatement[] = []
		const agents = AGENT_STATUSES.map((a) => agent.bind(`${a}/none`, null, a))
		for (const b of BOX_STATUSES) {
			boxes.push(box.bind(`empty-${b}`, b), box.bind(`shared-${b}`, b))
			for (const a of AGENT_STATUSES) {
				boxes.push(box.bind(`${a}-${b}`, b))
				agents.push(agent.bind(`${a}/${b}`, `${a}-${b}`, a))
				agents.push(agent.bind(`${a}/shared-${b}`, `shared-${b}`, a))
			}
		}
		await env.FERMI_DB.batch([...boxes, ...agents])
	})

	it('listReaperAgents returns the reference rows, each once', async () => {
		const got = await listReaperAgents(env.FERMI_DB)
		expect(sorted(got)).toEqual(sorted(await rows(REFERENCE_AGENTS)))
		// 3 live without a box, 6 on destroyed boxes, 36 on the other boxes.
		expect(got).toHaveLength(45)
		expect(new Set(got.map((a) => a.id)).size).toBe(45)
	})

	it('listActiveBoxes returns the reference rows, each once', async () => {
		const got = await listActiveBoxes(env.FERMI_DB)
		expect(sorted(got)).toEqual(sorted(await rows(REFERENCE_BOXES)))
		expect(got).toHaveLength(24)
		expect(new Set(got.map((b) => b.box_id)).size).toBe(24)
	})

	it('returns nothing from empty tables', async () => {
		await clearFleet()
		expect(await listReaperAgents(env.FERMI_DB)).toEqual([])
		expect(await listActiveBoxes(env.FERMI_DB)).toEqual([])
	})

	it('listReaperAgents reads both tables through indexes', async () => {
		const plan = await planOf(listReaperAgents)
		expect(plan.filter((d) => d.startsWith('SCAN'))).toEqual([])
		expect(plan).toContain('SEARCH cloud_agents USING INDEX cloud_agents_status (status=?)')
		expect(plan).toContain('SEARCH cloud_agents USING INDEX cloud_agents_box_id (box_id=?)')
	})

	it('listActiveBoxes reads boxes through the status index', async () => {
		const plan = await planOf(listActiveBoxes)
		expect(plan.filter((d) => d.startsWith('SCAN'))).toEqual([])
		expect(plan).toContain('SEARCH boxes USING INDEX boxes_status (status<?)')
		expect(plan).toContain('SEARCH boxes USING INDEX boxes_status (status>?)')
	})
})
