import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import worker from '../../src/index.ts'
import {
	HOURLY_RATES,
	accruedCostUsd,
	getFleetConfig,
	hourlyRate,
} from '../../src/lib/fleet-config.ts'
import { launchCloudAgent } from '../../src/lib/fleet-launch.ts'

// Every launchable instance type has a price (#107).

const ADMIN = 'prices-admin-bearer'
const UNPRICED = 'm5.large'

/** The admin config endpoint, through the real fetch entry. */
async function config(body?: unknown) {
	const ctx = createExecutionContext()
	const res = await worker.fetch(
		new Request('http://fermi.test/admin/fleet/config', {
			method: body === undefined ? 'GET' : 'POST',
			headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		{ ...env, FERMI_BEARER_TOKEN: ADMIN } as Env,
		ctx,
	)
	await waitOnExecutionContext(ctx)
	return { status: res.status, body: await res.json() }
}

const store = (value: unknown) => env.FERMI_KV.put('fleet:config', JSON.stringify(value))

beforeEach(async () => {
	await env.FERMI_KV.delete('fleet:config')
})

describe('hourly rates (#107)', () => {
	it('prices each known type at its on-demand rate', () => {
		expect(HOURLY_RATES).toEqual({
			't3.micro': 0.0104,
			't3.small': 0.0208,
			't3.medium': 0.0416,
			't3.large': 0.0832,
			't3.xlarge': 0.1664,
		})
		expect(hourlyRate('t3.xlarge')).toBe(0.1664)
		expect(hourlyRate('t3.small')).toBe(0.0208)
	})

	it('counts an unknown type at the highest price in the table', () => {
		const highest = Math.max(...Object.values(HOURLY_RATES))
		for (const type of [UNPRICED, '', 'constructor']) expect(hourlyRate(type)).toBe(highest)
		expect(accruedCostUsd(0, 10 * 3_600_000, UNPRICED)).toBe(1.664)
	})

	it('has a price for every type in the default config', async () => {
		const { allowed_instance_types, instance_type } = await getFleetConfig(env)
		for (const type of [...allowed_instance_types, instance_type]) {
			expect(HOURLY_RATES, type).toHaveProperty([type])
		}
	})
})

describe('launch with an unpriced instance type (#107)', () => {
	const launch = (instance_type?: string) =>
		launchCloudAgent(env, {
			prompt: 'build feature X end to end',
			proof_contract: '{"kind":"artifact","name":"out.txt","min_bytes":1}',
			instance_type,
		})
	const count = async (table: string) =>
		(await env.FERMI_DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n

	it('is refused, requested or by default, before anything is created', async () => {
		await store({ instance_type: UNPRICED, allowed_instance_types: ['t3.small', UNPRICED] })
		const tables = ['cloud_agents', 'boxes', 'tasks']
		const before = await Promise.all(tables.map(count))
		const fleetCalls: string[] = []
		const FLEET_DO = {
			idFromName: (name: string) => name,
			get: () => ({
				fetch: async (url: string) => {
					fleetCalls.push(url)
					return Response.json({ ok: true })
				},
			}),
		}
		const original = env.FLEET_DO
		Object.assign(env, { FLEET_DO })
		try {
			for (const requested of [UNPRICED, undefined]) {
				expect(await launch(requested)).toEqual({
					ok: false,
					error: 'instance_type_not_priced',
					instance_type: UNPRICED,
					priced: Object.keys(HOURLY_RATES),
				})
			}
		} finally {
			Object.assign(env, { FLEET_DO: original })
		}
		expect(fleetCalls).toEqual([])
		expect(await Promise.all(tables.map(count))).toEqual(before)
	})
})

describe('admin config endpoint and unpriced instance types (#107)', () => {
	it('refuses an unpriced value and stores nothing', async () => {
		await store({ max_concurrent: 7 })
		for (const patch of [
			{ allowed_instance_types: ['t3.small', UNPRICED] },
			{ instance_type: UNPRICED },
			{ instance_type: UNPRICED, allowed_instance_types: [UNPRICED], max_concurrent: 9 },
		]) {
			expect(await config(patch)).toEqual({
				status: 400,
				body: { ok: false, error: `instance_type_not_priced: ${UNPRICED}` },
			})
		}
		expect(await env.FERMI_KV.get('fleet:config')).toBe('{"max_concurrent":7}')
	})

	it('accepts t3.xlarge', async () => {
		const patch = { instance_type: 't3.xlarge', allowed_instance_types: ['t3.small', 't3.xlarge'] }
		expect(await config(patch)).toMatchObject({ status: 200, body: { ok: true, config: patch } })
	})

	it('still reads and edits a stored config that holds an unpriced type', async () => {
		const stored = { instance_type: UNPRICED, allowed_instance_types: ['t3.small', UNPRICED] }
		await store(stored)
		expect(await config()).toMatchObject({ status: 200, body: { config: stored } })
		expect(await config({ max_concurrent: 9 })).toMatchObject({ status: 200 })
		expect(await env.FERMI_KV.get('fleet:config', 'json')).toEqual({ ...stored, max_concurrent: 9 })
	})
})
