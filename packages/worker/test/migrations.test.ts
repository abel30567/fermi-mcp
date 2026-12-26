import { env } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'
import { applyMigrations } from './setup-d1.ts'

async function ftsIds(query: string) {
	const { results } = await env.FERMI_DB.prepare(
		'SELECT rowid AS id FROM messages_fts WHERE messages_fts MATCH ?1 ORDER BY rowid',
	)
		.bind(query)
		.all<{ id: number }>()
	return results.map((r) => r.id)
}

describe('migrations', () => {
	beforeAll(async () => {
		await applyMigrations()
	})

	it('indexes the message seeded before the FTS triggers existed', async () => {
		expect(await ftsIds('Hello')).toEqual([1])
	})

	it('deletes the seeded message without corrupting the FTS index', async () => {
		await env.FERMI_DB.prepare('DELETE FROM messages WHERE id = 1').run()
		expect(await ftsIds('Hello')).toEqual([])
		const check = env.FERMI_DB.prepare(
			"INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1)",
		)
		await expect(check.run()).resolves.toBeDefined()
	})

	it('indexes messages inserted after migrations', async () => {
		await env.FERMI_DB.prepare(
			"INSERT INTO messages (id, session_id, role, body, created_at) VALUES (2, 'seed-session-001', 'user', 'quasar ping', 0)",
		).run()
		expect(await ftsIds('quasar')).toEqual([2])
	})

	it('seeds no allowlist rows', async () => {
		const row = await env.FERMI_DB.prepare('SELECT COUNT(*) AS n FROM allowlist').first<{
			n: number
		}>()
		expect(row?.n).toBe(0)
	})

	it.each([
		[
			'SELECT * FROM cloud_agents ORDER BY created_at DESC LIMIT 50',
			'SCAN cloud_agents USING INDEX cloud_agents_created',
		],
		[
			'SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cloud_agents WHERE created_at >= 1',
			'SEARCH cloud_agents USING COVERING INDEX cloud_agents_created (created_at>?)',
		],
		[
			'SELECT * FROM boxes ORDER BY created_at DESC LIMIT 50',
			'SCAN boxes USING INDEX boxes_created',
		],
	])('reads the fleet by created_at through an index: %s', async (sql, plan) => {
		const { results } = await env.FERMI_DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{
			detail: string
		}>()
		expect(results.map((r) => r.detail)).toEqual([plan])
	})
})
