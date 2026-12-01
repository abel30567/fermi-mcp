import { applyD1Migrations, env } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'

// 0029 rebuilds `boxes`, which cloud_agents.box_id references. Every other
// suite migrates an empty database, so this one seeds rows at 0028 first.
const TARGET = '0029_colab_provider.sql'
const before = env.TEST_MIGRATIONS.filter((m) => m.name < TARGET)
const target = env.TEST_MIGRATIONS.filter((m) => m.name === TARGET)

const BOXES = [
	"('box-aws', 'aws', 'online', 'i-0abc', 'https://box-aws.example/mcp', 'client-a', 'us-east-1', 'ami-1', 1700000100, 1700000000, NULL, '{\"agent_id\":\"ag-1\"}')",
	"('box-cf', 'cloudflare', 'offline', NULL, NULL, NULL, NULL, NULL, NULL, 1700000001, NULL, '{}')",
	"('box-priv', 'private', 'destroyed', 'ref-p', NULL, NULL, 'eu-west-1', NULL, 1700000200, 1700000002, 1700000300, '{\"note\":\"it''s \\\"quoted\\\"\"}')",
]
const AGENTS = [
	"('ag-1', 'box-aws', 'task-1', 'q', 'running', 'claude', 'p1', 'c1', 5, 3600, 0.5, NULL, 'art/1', 1700000010, 1700000011, NULL, 0.1, 't3.small', 1700000012, 1, NULL)",
	"('ag-2', 'box-priv', NULL, 'q', 'done', 'antigravity', 'p2', 'c2', NULL, NULL, 0, 'ok', NULL, 1700000020, 1700000021, 1700000022, 0, NULL, NULL, 0, 'alt')",
	"('ag-3', NULL, NULL, 'q', 'launching', 'codex', 'p3', 'c3', NULL, NULL, 0, NULL, NULL, 1700000030, NULL, NULL, 0, NULL, NULL, 0, NULL)",
]
const AGENT_COLS =
	'id, box_id, task_id, queue, status, route, prompt, proof_contract, budget_usd, ttl_seconds, cost_usd, exit_reason, artifacts_prefix, created_at, started_at, ended_at, inference_usd, instance_type, last_working_event_at, restart_count, account'
const BOX_COLS =
	'box_id, provider, status, instance_ref, mcp_url, oauth_client_id, region, snapshot_ref, last_heartbeat_at, created_at, destroyed_at, meta'

async function dump(table: 'boxes' | 'cloud_agents') {
	const key = table === 'boxes' ? 'box_id' : 'id'
	const { results } = await env.FERMI_DB.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all()
	return results
}

describe('migration 0029 on a populated database', () => {
	let boxesBefore: unknown[]
	let agentsBefore: unknown[]

	beforeAll(async () => {
		expect(target).toHaveLength(1)
		await applyD1Migrations(env.FERMI_DB, before)
		await env.FERMI_DB.batch([
			env.FERMI_DB.prepare(`INSERT INTO boxes (${BOX_COLS}) VALUES ${BOXES.join(', ')}`),
			env.FERMI_DB.prepare(`INSERT INTO cloud_agents (${AGENT_COLS}) VALUES ${AGENTS.join(', ')}`),
		])
		boxesBefore = await dump('boxes')
		agentsBefore = await dump('cloud_agents')
		expect(boxesBefore).toHaveLength(3)
		expect(agentsBefore).toHaveLength(3)
		await applyD1Migrations(env.FERMI_DB, target)
	})

	it('records 0029 as applied', async () => {
		const row = await env.FERMI_DB.prepare('SELECT name FROM d1_migrations WHERE name = ?1')
			.bind(TARGET)
			.first<{ name: string }>()
		expect(row?.name).toBe(TARGET)
	})

	it('keeps every boxes and cloud_agents row unchanged', async () => {
		expect(await dump('boxes')).toEqual(boxesBefore)
		expect(await dump('cloud_agents')).toEqual(agentsBefore)
		const meta = await env.FERMI_DB.prepare(
			"SELECT meta FROM boxes WHERE box_id = 'box-priv'",
		).first<{
			meta: string
		}>()
		expect(meta?.meta).toBe('{"note":"it\'s \\"quoted\\""}')
	})

	it('leaves no foreign key violations', async () => {
		const { results } = await env.FERMI_DB.prepare('PRAGMA foreign_key_check').all()
		expect(results).toEqual([])
	})

	it('keeps the boxes_status index and adds cloud_agents_box_id for FK checks', async () => {
		const boxIdx = await env.FERMI_DB.prepare(
			"SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'boxes_status'",
		).first<{ tbl_name: string }>()
		expect(boxIdx?.tbl_name).toBe('boxes')
		const fkIdx = await env.FERMI_DB.prepare(
			"SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'cloud_agents_box_id'",
		).first<{ tbl_name: string }>()
		expect(fkIdx?.tbl_name).toBe('cloud_agents')
	})

	it("accepts provider 'colab'", async () => {
		await env.FERMI_DB.prepare(
			"INSERT INTO boxes (box_id, provider, created_at) VALUES ('box-colab', 'colab', 1700000400)",
		).run()
		const row = await env.FERMI_DB.prepare(
			"SELECT provider, status FROM boxes WHERE box_id = 'box-colab'",
		).first()
		expect(row).toEqual({ provider: 'colab', status: 'provisioning' })
	})

	it('rejects an unknown provider through the CHECK', async () => {
		await expect(
			env.FERMI_DB.prepare(
				"INSERT INTO boxes (box_id, provider, created_at) VALUES ('box-gcp', 'gcp', 1700000500)",
			).run(),
		).rejects.toThrow(/CHECK constraint failed/)
	})

	it('still enforces cloud_agents.box_id against boxes', async () => {
		await expect(
			env.FERMI_DB.prepare(
				"INSERT INTO cloud_agents (id, box_id, queue, prompt, proof_contract, created_at) VALUES ('ag-orphan', 'box-missing', 'q', 'p', 'c', 1700000600)",
			).run(),
		).rejects.toThrow(/FOREIGN KEY constraint failed/)
		await env.FERMI_DB.prepare(
			"INSERT INTO boxes (box_id, provider, created_at) VALUES ('box-colab', 'colab', 1700000400)",
		).run()
		await env.FERMI_DB.prepare(
			"INSERT INTO cloud_agents (id, box_id, queue, prompt, proof_contract, created_at) VALUES ('ag-colab', 'box-colab', 'q', 'p', 'c', 1700000700)",
		).run()
	})
})
