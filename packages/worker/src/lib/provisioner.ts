import { sha256Hex } from '../channels/box-gateway.ts'
import { getAwsCreds, runInstance, terminateInstances } from './aws-ec2.ts'
import {
	type OpenSocket,
	assignRuntime,
	bootstrapRuntime,
	colabAccessToken,
	getColabCreds,
	notebookHash,
	releaseRuntime,
} from './colab.ts'
import { type FleetConfig, getFleetConfig, monthSpendUsd } from './fleet-config.ts'
import type { CloudAgentRow } from './fleet-store.ts'
import { activeBoxCounts, getBox, registerBox, updateBox, updateCloudAgent } from './fleet-store.ts'
import { type HarnessPin, harnessInstallScript, harnessPinFromConfig } from './harness-pin.ts'
import { type RunnerPin, runnerFetchScript, runnerPinFromConfig } from './runner-pin.ts'

export interface ProvisionOutcome {
	dispatched: boolean
	reason?: string
	box_id?: string
	instance_ref?: string
	/** Where the box was (or would have been) provisioned. */
	provider?: 'aws' | 'colab'
}

interface BootOpts {
	boxId: string
	agentId: string
	queue: string
	route: string
	ttlSeconds: number
	mcpBaseUrl: string | null
	boxToken: string
	claudeModel: string | null
	antigravityModel?: string | null
	runnerPin: RunnerPin
	harness?: HarnessPin | null
}

/** The `/etc/fermi/box.env` heredoc, shared by every provider so the runner sees one contract. */
function boxEnvLines(opts: BootOpts, extra: string[] = []): string[] {
	return [
		'cat > /etc/fermi/box.env <<EOF',
		`BOX_ID=${opts.boxId}`,
		`AGENT_ID=${opts.agentId}`,
		`QUEUE=${opts.queue}`,
		`ROUTE=${opts.route}`,
		`TTL_SECONDS=${opts.ttlSeconds}`,
		`FERMI_BOX_TOKEN=${opts.boxToken}`,
		...(opts.mcpBaseUrl ? [`FERMI_URL=${opts.mcpBaseUrl}`] : []),
		...(opts.route === 'claude' && opts.claudeModel ? [`CLAUDE_MODEL=${opts.claudeModel}`] : []),
		...(opts.route === 'antigravity' && opts.antigravityModel
			? [`ANTIGRAVITY_MODEL=${opts.antigravityModel}`]
			: []),
		...extra,
		'EOF',
	]
}

/** hbar (ISSUE-89): claude route only, and only when the box can reach the server. */
function harnessLines(opts: BootOpts): string[] {
	return opts.harness && opts.route === 'claude' && opts.mcpBaseUrl
		? [harnessInstallScript(opts.harness, { baseUrl: opts.mcpBaseUrl, boxToken: opts.boxToken })]
		: []
}

/**
 * Antigravity CLI v1.5.14: no-op when already installed (baked AMIs), otherwise
 * fetches the official SHA-512-verified single binary (~101 MB). Shared by the
 * EC2 and Colab boots so the pin cannot drift between them.
 */
export function antigravityInstallLines(): string[] {
	return [
		'if [ ! -x /opt/fermi/antigravity/antigravity ]; then',
		'  case "$(uname -m)" in',
		'    x86_64|amd64) AGY_URL="https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.14-5302690847260672/linux-x64/cli_linux_x64.tar.gz"; AGY_SHA512="83311d3f354567612dc16c1ae2ea9b503d6f6833aa4e138d39aa229da3f3bb99b0e4d7cca0bce4796b0060d6a51d8113eb7449ed5dc0e7900bf217107ea5bff9" ;;',
		'    aarch64|arm64) AGY_URL="https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.14-5302690847260672/linux-arm/cli_linux_arm64.tar.gz"; AGY_SHA512="c9b29bba475f63a1a80161ae93ba72b221c7a586d9851e4d0061546704bab66d6b2760b25d716d191724fc7564f3246456ee151e28aa37af48dbcd72bdc6c463" ;;',
		'    *) echo "unsupported arch for antigravity: $(uname -m)" >&2; exit 1 ;;',
		'  esac',
		'  AGY_TMP=$(mktemp -d)',
		'  curl -fsSL --retry 4 --retry-delay 2 "$AGY_URL" -o "$AGY_TMP/agy.tar.gz"',
		'  echo "$AGY_SHA512  $AGY_TMP/agy.tar.gz" | sha512sum -c -',
		'  mkdir -p /opt/fermi/antigravity',
		'  tar -xzf "$AGY_TMP/agy.tar.gz" -C /opt/fermi/antigravity',
		'  chmod 0755 /opt/fermi/antigravity/antigravity && chmod -R a+rX /opt/fermi/antigravity',
		'  rm -rf "$AGY_TMP"',
		'fi',
	]
}

const AUTO_UPDATE_UNITS =
	'apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service unattended-upgrades.service'

/**
 * Ubuntu's automatic updates restart services, the runner included, mid-task (ISSUE-111).
 * Updates belong in the image. Best effort: a missing unit never stops the boot, and
 * the stop is bounded because unattended-upgrades may take up to 30 min to stop.
 */
const STOP_AUTO_UPDATES = [
	`timeout 60 systemctl stop ${AUTO_UPDATE_UNITS} || true`,
	`systemctl mask ${AUTO_UPDATE_UNITS} || true`,
]

const RUNNER_DROP_IN = '/etc/systemd/system/fermi-runner.service.d'

/**
 * By default systemd stops the whole runner when the kernel kills one of its children
 * for memory, e.g. a browser tab (ISSUE-114). Best effort: a failure never stops the boot.
 */
const CONTINUE_ON_CHILD_OOM = [
	`mkdir -p ${RUNNER_DROP_IN} && printf '[Service]\\nOOMPolicy=continue\\n' > ${RUNNER_DROP_IN}/oom-policy.conf || true`,
	'systemctl daemon-reload || true',
]

export function bootstrapUserData(opts: BootOpts): string {
	// Belt-and-braces shutdown: the instance halts itself even if the reaper
	// and the runner both die (InstanceInitiatedShutdownBehavior=terminate).
	const shutdownMinutes = Math.ceil(opts.ttlSeconds / 60) + 5
	return [
		'#!/bin/bash',
		'set -euo pipefail',
		`shutdown -h +${shutdownMinutes}`,
		...STOP_AUTO_UPDATES,
		...CONTINUE_ON_CHILD_OOM,
		'mkdir -p /etc/fermi /opt/fermi',
		// Fetch+verify the pinned runner BEFORE the box token exists on disk:
		// a tampered download aborts here (set -e), credentials never land, the
		// box never heartbeats, and the provision-grace reaper reclaims it.
		runnerFetchScript(opts.runnerPin),
		...boxEnvLines(opts),
		...harnessLines(opts),
		...(opts.route === 'antigravity' ? antigravityInstallLines() : []),
		// Baked AMIs ship a fermi-runner systemd unit that reads /etc/fermi/box.env.
		'systemctl start fermi-runner 2>/dev/null || true',
	].join('\n')
}

/** Routes a Colab box can run: codex/grok need the AMI's cliproxyapi binary. */
export const COLAB_ROUTES = new Set(['claude', 'antigravity'])
/** Claude Code installed on Colab boxes (no baked image there). */
export const COLAB_CLAUDE_CODE_VERSION = '2.1.332'
// Colab images ship node under /tools/node; the runner and harness need it on PATH.
const COLAB_PATH = '/tools/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

/**
 * Colab boot (fermi-mcp#99), run detached from a kernel by bootstrapRuntime.
 * Same pinned-runner gate and box.env as EC2. Colab has no systemd and no
 * baked image, so it installs what the AMI would carry and runs a loop that
 * stands in for fermi-runner.service: an unprivileged `fermi` user, restart
 * on failure after 15 s, stop on a clean exit (the reaper then unassigns).
 */
export function colabBootScript(opts: BootOpts): string {
	const killAfter = opts.ttlSeconds + 300
	return [
		'#!/bin/bash',
		'set -euo pipefail',
		// The script carries the box token; bash keeps reading from its open fd.
		'rm -f "$0"',
		`export PATH=${COLAB_PATH} DEBIAN_FRONTEND=noninteractive`,
		'BOOT_START=$(date +%s)',
		'mkdir -p /etc/fermi /opt/fermi',
		runnerFetchScript(opts.runnerPin),
		// Docker masks /proc on Colab, so bwrap cannot mount a fresh one; the
		// runner's sandbox bind-mounts it instead (opt-in, never set on EC2).
		...boxEnvLines(opts, ['FERMI_SANDBOX_PROC=bind']),
		'apt-get -qq update >/dev/null && apt-get -qq install -y bubblewrap >/dev/null',
		'id fermi >/dev/null 2>&1 || useradd --system --home-dir /var/fermi/home --shell /usr/sbin/nologin fermi',
		'install -d -o fermi -g fermi -m 0700 /var/fermi /var/fermi/work /var/fermi/home',
		...(opts.route === 'claude'
			? [`npm install -g --silent @anthropic-ai/claude-code@${COLAB_CLAUDE_CODE_VERSION}`]
			: []),
		...harnessLines(opts),
		...(opts.route === 'antigravity' ? antigravityInstallLines() : []),
		'echo "fermi-boot: tools ready in $(( $(date +%s) - BOOT_START ))s"',
		// TTL guard: the reaper unassigns at TTL; this stops the work even if it cannot.
		`( sleep ${killAfter}; pkill -KILL -u fermi || true ) &`,
		'while :; do',
		`  if runuser -u fermi -- env PATH=${COLAB_PATH} WORKDIR=/var/fermi/work HOME=/var/fermi/home CPA_DIR=/var/fermi/cli-proxy-api node /opt/fermi/box-runner.mjs; then break; fi`,
		'  sleep 15',
		'done',
	].join('\n')
}

/** Colab outcomes that send a `colab-with-aws-fallback` launch to EC2 instead. */
const COLAB_FALLBACK = new Set([
	'colab_too_many_assignments',
	'colab_concurrency_cap',
	'colab_route_unsupported',
])

function newBoxIdentity(agent: CloudAgentRow, config: FleetConfig) {
	return {
		ttlSeconds: Math.min(agent.ttl_seconds ?? config.default_ttl_seconds, config.max_ttl_seconds),
		boxId: `box-${agent.id.replace(/^ca_/, '').slice(0, 8)}`,
		// Per-box credential: the secret only ever exists in the boot script; hash at rest.
		// Destroying the box revokes it (authBox refuses destroyed boxes).
		boxSecret: `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', ''),
	}
}

function bootOpts(
	agent: CloudAgentRow,
	config: FleetConfig,
	runnerPin: RunnerPin,
	id: ReturnType<typeof newBoxIdentity>,
): BootOpts {
	return {
		boxId: id.boxId,
		agentId: agent.id,
		queue: agent.queue,
		route: agent.route,
		ttlSeconds: id.ttlSeconds,
		mcpBaseUrl: config.mcp_base_url ?? null,
		claudeModel: agent.route === 'claude' ? config.claude_model : null,
		antigravityModel: agent.route === 'antigravity' ? config.antigravity_model : null,
		boxToken: `${id.boxId}.${id.boxSecret}`,
		runnerPin,
		harness: harnessPinFromConfig(config),
	}
}

export async function dispatchProvision(
	env: Env,
	agent: CloudAgentRow,
	/** Test seam: the kernel WebSocket opener for the Colab boot. */
	opts: { openSocket?: OpenSocket } = {},
): Promise<ProvisionOutcome> {
	if (agent.box_id)
		return { dispatched: false, reason: 'existing_box_targeted', box_id: agent.box_id }

	const config = await getFleetConfig(env)
	const spend = await monthSpendUsd(env.FERMI_DB, Date.now())
	if (spend >= config.monthly_budget_usd) {
		return { dispatched: false, reason: 'budget_exceeded' }
	}

	// Supply-chain gate (#34): never boot a box without a pinned, hash-verified
	// runner. Set via POST /admin/fleet/pin-runner.
	const runnerPin = runnerPinFromConfig(config)
	if (!runnerPin) return { dispatched: false, reason: 'runner_pin_unset' }

	if (config.provider !== 'aws') {
		const colab = await provisionColab(env, agent, config, runnerPin, opts.openSocket)
		const fallback =
			config.provider === 'colab-with-aws-fallback' && COLAB_FALLBACK.has(colab.reason ?? '')
		if (!fallback) return colab
	}
	return provisionAws(env, agent, config, runnerPin)
}

async function provisionAws(
	env: Env,
	agent: CloudAgentRow,
	config: FleetConfig,
	runnerPin: RunnerPin,
): Promise<ProvisionOutcome> {
	if (!config.default_env) return { dispatched: false, reason: 'no_environment_configured' }
	const envRaw = await env.FERMI_KV.get(`cloudenv:${config.default_env}`)
	const imageId = envRaw ? (JSON.parse(envRaw).image_ref as string | undefined) : undefined
	if (!imageId) return { dispatched: false, reason: 'environment_missing_image_ref' }

	const creds = await getAwsCreds(env)
	if (!creds) return { dispatched: false, reason: 'aws_credentials_missing' }

	const id = newBoxIdentity(agent, config)
	// Per-launch size (#43) recorded on the agent at launch; fleet default otherwise.
	const instanceType = agent.instance_type ?? config.instance_type
	await registerBox(env.FERMI_DB, {
		boxId: id.boxId,
		provider: 'aws',
		region: config.region,
		snapshotRef: imageId,
		meta: {
			instance_type: instanceType,
			agent_id: agent.id,
			token_hash: await sha256Hex(id.boxSecret),
		},
	})

	const launched = await runInstance(creds, config.region, {
		imageId,
		instanceType,
		userData: bootstrapUserData(bootOpts(agent, config, runnerPin, id)),
		tagName: `fermi-${id.boxId}`,
	})
	if (!launched.ok) {
		await updateBox(env.FERMI_DB, id.boxId, { status: 'destroyed', destroyedAt: Date.now() })
		return {
			dispatched: false,
			reason: launched.error ?? 'run_instances_failed',
			box_id: id.boxId,
			provider: 'aws',
		}
	}

	await updateBox(env.FERMI_DB, id.boxId, { instanceRef: launched.instanceId })
	await updateCloudAgent(env.FERMI_DB, agent.id, { boxId: id.boxId, startedAt: Date.now() })
	return { dispatched: true, box_id: id.boxId, instance_ref: launched.instanceId, provider: 'aws' }
}

/**
 * Colab path (fermi-mcp#99). The box row is written before the assign, so every
 * assigned runtime has a row the reaper can retry. A failed assign that created
 * no runtime deletes the row again, so a 412 leaves the box id free for the AWS
 * fallback. A release that Colab does not confirm leaves the box `offline`.
 */
async function provisionColab(
	env: Env,
	agent: CloudAgentRow,
	config: FleetConfig,
	runnerPin: RunnerPin,
	openSocket?: OpenSocket,
): Promise<ProvisionOutcome> {
	const fail = (reason: string, box_id?: string): ProvisionOutcome => ({
		dispatched: false,
		reason,
		provider: 'colab',
		...(box_id ? { box_id } : {}),
	})
	if (!COLAB_ROUTES.has(agent.route)) return fail('colab_route_unsupported')
	const creds = await getColabCreds(env)
	if (!creds) return fail('colab_credentials_missing')
	if (((await activeBoxCounts(env.FERMI_DB)).colab ?? 0) >= config.colab_max_concurrent)
		return fail('colab_concurrency_cap')
	const access = await colabAccessToken(creds)
	if (!access.ok) return fail(access.error)

	const id = newBoxIdentity(agent, config)
	try {
		await registerBox(env.FERMI_DB, {
			boxId: id.boxId,
			provider: 'colab',
			meta: { agent_id: agent.id, token_hash: await sha256Hex(id.boxSecret) },
		})
	} catch {
		return fail('box_register_failed')
	}
	const release = async (endpoint: string) => {
		const gone = await releaseRuntime(access.token, endpoint)
		await updateBox(
			env.FERMI_DB,
			id.boxId,
			gone.confirmed ? { status: 'destroyed', destroyedAt: Date.now() } : { status: 'offline' },
		)
	}

	const assigned = await assignRuntime(access.token, {
		notebookHash: notebookHash(crypto.randomUUID()),
	})
	if (!assigned.ok) {
		if (assigned.endpoint) {
			await updateBox(env.FERMI_DB, id.boxId, { instanceRef: assigned.endpoint })
			await release(assigned.endpoint)
			return fail(assigned.error, id.boxId)
		}
		await env.FERMI_DB.prepare('DELETE FROM boxes WHERE box_id = ?1').bind(id.boxId).run()
		return fail(assigned.error)
	}
	await updateBox(env.FERMI_DB, id.boxId, { instanceRef: assigned.endpoint })

	const boot = await bootstrapRuntime(
		assigned.proxy,
		colabBootScript(bootOpts(agent, config, runnerPin, id)),
		{ openSocket },
	)
	if (!boot.ok) {
		await release(assigned.endpoint)
		return fail(boot.error ?? 'colab_bootstrap_failed', id.boxId)
	}
	await updateCloudAgent(env.FERMI_DB, agent.id, { boxId: id.boxId, startedAt: Date.now() })
	return { dispatched: true, box_id: id.boxId, instance_ref: assigned.endpoint, provider: 'colab' }
}

/** Release a Colab box's runtime: confirmed only once Colab no longer lists it. */
async function releaseColabBox(
	env: Env,
	endpoint: string,
): Promise<{ confirmed: boolean; error?: string }> {
	const creds = await getColabCreds(env)
	if (!creds) return { confirmed: false, error: 'colab_credentials_missing' }
	const access = await colabAccessToken(creds)
	if (!access.ok) return { confirmed: false, error: access.error }
	return releaseRuntime(access.token, endpoint)
}

export async function dispatchTeardown(env: Env, agent: CloudAgentRow): Promise<ProvisionOutcome> {
	if (!agent.box_id) return { dispatched: false, reason: 'no_box' }
	const box = await getBox(env.FERMI_DB, agent.box_id)
	if (!box) return { dispatched: false, reason: 'box_not_found' }
	if (!box.instance_ref || (box.provider !== 'aws' && box.provider !== 'colab')) {
		// Private workers and never-launched boxes have no compute to reclaim.
		await updateBox(env.FERMI_DB, box.box_id, { status: 'destroyed', destroyedAt: Date.now() })
		return { dispatched: false, reason: 'no_compute_attached', box_id: box.box_id }
	}
	if (box.provider === 'colab') {
		const gone = await releaseColabBox(env, box.instance_ref)
		if (!gone.confirmed) {
			// Back into the reaper's live set (destroyed rows drop out of it) so the
			// next tick unassigns again. A scrubbed token hash stays revoked.
			await updateBox(env.FERMI_DB, box.box_id, { status: 'offline' })
			return {
				dispatched: false,
				reason: gone.error ?? 'colab_unassign_unconfirmed',
				box_id: box.box_id,
			}
		}
	} else {
		const config = await getFleetConfig(env)
		const creds = await getAwsCreds(env)
		if (!creds) return { dispatched: false, reason: 'aws_credentials_missing', box_id: box.box_id }
		const result = await terminateInstances(creds, box.region ?? config.region, [box.instance_ref])
		if (!result.ok) return { dispatched: false, reason: result.error, box_id: box.box_id }
	}
	await updateBox(env.FERMI_DB, box.box_id, { status: 'destroyed', destroyedAt: Date.now() })
	return { dispatched: true, box_id: box.box_id, instance_ref: box.instance_ref }
}
