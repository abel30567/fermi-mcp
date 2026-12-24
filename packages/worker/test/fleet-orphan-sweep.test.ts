import { env } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleFleetReaper } from '../src/cron/fleet-reaper.ts'
import {
	createCloudAgent,
	getBox,
	getCloudAgent,
	registerBox,
	updateCloudAgent,
} from '../src/lib/fleet-store.ts'
import { putSecret } from '../src/lib/secrets-store.ts'
import { clearFleet, clearSecrets, setupFleetSchema } from './setup-d1.ts'

const MIN = 60_000

/** Fleet-tagged instances EC2 lists: id → raw launchTime (null omits the element). */
let instances: Map<string, string | null>
let terminated: string[]
/** Runs while the reaper waits for the fleet listing, after it read the rows. */
let duringList: () => Promise<void>

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

function instanceXml([id, launchTime]: [string, string | null]): string {
	const launch = launchTime === null ? '' : `<launchTime>${launchTime}</launchTime>`
	return `<item><instancesSet><item><instanceId>${id}</instanceId><instanceState><code>16</code><name>running</name></instanceState>${launch}<blockDeviceMapping><item><ebs><attachTime>2020-01-01T00:00:00.000Z</attachTime></ebs></item></blockDeviceMapping></item></instancesSet></item>`
}

async function fakeEc2(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const req = new Request(input, init)
	if (!new URL(req.url).hostname.startsWith('ec2.')) throw new Error(`unexpected ${req.url}`)
	const form = new URLSearchParams(await req.text())
	if (form.get('Action') === 'TerminateInstances') {
		for (const [key, id] of form) {
			if (!key.startsWith('InstanceId.')) continue
			terminated.push(id)
			instances.delete(id)
		}
		return new Response('<TerminateInstancesResponse/>')
	}
	if (form.get('Action') !== 'DescribeInstances') throw new Error(`unexpected ${form}`)
	const only = form.get('InstanceId.1')
	if (!only) await duringList()
	const listed = [...instances].filter(([id]) => !only || id === only)
	return new Response(
		`<DescribeInstancesResponse><reservationSet>${listed.map(instanceXml).join('')}</reservationSet></DescribeInstancesResponse>`,
	)
}

describe('fleet reaper orphan sweep (#106)', () => {
	beforeAll(async () => {
		await setupFleetSchema()
	})

	beforeEach(async () => {
		await clearFleet()
		await clearSecrets()
		await putSecret({ name: 'AWS_ACCESS_KEY_ID', scope: 'app', value: 'test-id' }, env)
		await putSecret({ name: 'AWS_SECRET_ACCESS_KEY', scope: 'app', value: 'test-key' }, env)
		instances = new Map([['i-claimed', ago(60 * MIN)]])
		terminated = []
		duringList = async () => {}
		vi.stubGlobal('fetch', fakeEc2)
		// A healthy box, so the tick has a fleet to look at.
		await registerBox(env.FERMI_DB, { boxId: 'box-claimed', instanceRef: 'i-claimed' })
	})

	afterEach(() => {
		vi.unstubAllGlobals()
		vi.restoreAllMocks()
	})

	it('spares a box launched between the row read and the EC2 list', async () => {
		duringList = async () => {
			await registerBox(env.FERMI_DB, { boxId: 'box-new', instanceRef: 'i-new' })
			instances.set('i-new', ago(0))
		}
		await handleFleetReaper(env)
		expect(instances.has('i-new')).toBe(true)
		expect(terminated).toEqual([])
	})

	it('spares a young instance whose row has no instance_ref yet', async () => {
		await registerBox(env.FERMI_DB, { boxId: 'box-booting' })
		instances.set('i-booting', ago(4 * MIN))
		await handleFleetReaper(env)
		expect(terminated).toEqual([])
	})

	it('terminates an unclaimed instance past the grace period, and only that one', async () => {
		instances.set('i-young', ago(4 * MIN))
		instances.set('i-orphan', ago(6 * MIN))
		await handleFleetReaper(env)
		expect(terminated).toEqual(['i-orphan'])
	})

	it('skips and logs instances without a readable launch time', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		instances.set('i-missing', null)
		instances.set('i-garbled', 'not-a-date')
		// Listed right after them: its launch time must not be read as theirs.
		instances.set('i-orphan', ago(6 * MIN))
		await handleFleetReaper(env)
		expect(terminated).toEqual(['i-orphan'])
		const logged = warn.mock.calls.map(([line]) => String(line))
		expect(logged).toHaveLength(2)
		expect(logged[0]).toContain('i-missing')
		expect(logged[1]).toContain('i-garbled')
	})

	it('still terminates planned boxes whatever the age of their instance', async () => {
		const reasons = {
			ttl: 'ttl_exceeded',
			budget: 'budget_exceeded',
			stale: 'runner_stalled',
		}
		for (const key of Object.keys(reasons)) {
			await registerBox(env.FERMI_DB, { boxId: `box-${key}`, instanceRef: `i-${key}` })
			instances.set(`i-${key}`, ago(MIN))
			await createCloudAgent(env.FERMI_DB, {
				id: `ca_${key}`,
				queue: `agent:ca_${key}`,
				prompt: 'p',
				proofContract: 'proof here',
				budgetUsd: 1,
				ttlSeconds: 3600,
			})
			await updateCloudAgent(env.FERMI_DB, `ca_${key}`, { status: 'running', boxId: `box-${key}` })
		}
		await env.FERMI_DB.prepare("UPDATE cloud_agents SET created_at = ?1 WHERE id = 'ca_ttl'")
			.bind(Date.now() - 61 * MIN)
			.run()
		await updateCloudAgent(env.FERMI_DB, 'ca_budget', { costUsd: 1 })
		await env.FERMI_DB.prepare("UPDATE boxes SET last_heartbeat_at = ?1 WHERE box_id = 'box-stale'")
			.bind(Date.now() - 60 * MIN)
			.run()

		await handleFleetReaper(env)
		expect(terminated.sort()).toEqual(['i-budget', 'i-stale', 'i-ttl'])
		for (const [key, reason] of Object.entries(reasons)) {
			expect((await getCloudAgent(env.FERMI_DB, `ca_${key}`))?.exit_reason).toBe(reason)
			expect((await getBox(env.FERMI_DB, `box-${key}`))?.status).toBe('destroyed')
		}
		expect((await getBox(env.FERMI_DB, 'box-claimed'))?.status).not.toBe('destroyed')
	})
})
