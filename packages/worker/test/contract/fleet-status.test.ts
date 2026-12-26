import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import worker from '../../src/index.ts'
import { createCloudAgent, updateCloudAgent } from '../../src/lib/fleet-store.ts'

// GET /admin/fleet/status (#120), through the real fetch entry.

const ADMIN = 'status-admin-bearer'
const testEnv = { ...env, FERMI_BEARER_TOKEN: ADMIN } as Env
const PROMPT = 'Clone owner/name. '.padEnd(20 * 1024, 'x')

async function status(query = '') {
	const ctx = createExecutionContext()
	const res = await worker.fetch(
		new Request(`http://fermi.test/admin/fleet/status${query}`, {
			headers: { authorization: `Bearer ${ADMIN}` },
		}),
		testEnv,
		ctx,
	)
	await waitOnExecutionContext(ctx)
	return res.text()
}

const clear = () => env.FERMI_DB.prepare('DELETE FROM cloud_agents').run()
beforeEach(clear)
afterEach(clear)

describe('GET /admin/fleet/status', () => {
	it('lists 50 agents with 20 KB prompts in under 100 KB; ?id= returns the full prompt', async () => {
		for (let i = 0; i < 50; i++) {
			await createCloudAgent(env.FERMI_DB, {
				id: `ca_status${i}`,
				queue: `agent:ca_status${i}`,
				prompt: PROMPT,
				proofContract: '{"kind":"artifact","name":"result.md","min_bytes":20}',
			})
		}
		for (let i = 0; i < 3; i++) {
			await updateCloudAgent(env.FERMI_DB, `ca_status${i}`, {
				status: 'failed',
				endedAt: 1000 + i,
				exitReason: 'harness api_error 429',
			})
		}

		const text = await status()
		const list = JSON.parse(text)
		expect(list.agents).toHaveLength(50)
		for (const a of list.agents) expect(a.prompt).toBe(PROMPT.slice(0, 400))
		expect(list.routes.claude).toMatchObject({ unavailable: true, consecutive_api_errors: 3 })
		expect(text.length).toBeLessThan(100_000)

		expect(JSON.parse(await status('?id=ca_status0')).agent.prompt).toBe(PROMPT)
	})
})
