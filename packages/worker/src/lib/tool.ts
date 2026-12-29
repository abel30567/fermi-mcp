import { z } from 'zod'
import type { FermiMCP } from '../mcp/index.ts'
import { executeHooks } from '../orchestration/hooks.ts'
import { hashArgs, measureResultBytes, writeAudit } from './audit.ts'
import { isBoxAllowedTool } from './box-scope.ts'

export type ToolScope =
	| 'read'
	| `write:${string}`
	| 'network'
	| 'shell'
	| 'browser:cloud'
	| 'browser:local'

export type RiskLevel = 'low' | 'med' | 'high'

/** The machine a call is aimed at; `rejection` is the answer when the call cannot go there. */
export interface ToolTarget {
	name: string
	rejection?: Record<string, unknown>
}

export interface ToolDef<T extends Record<string, z.ZodType>> {
	name: string
	description: string
	schema: T
	scope: ToolScope[]
	risk: RiskLevel
	mutates: boolean
	/** Names the call's target for the approval answer and the audit row. */
	target?: (args: Record<string, unknown>, env: Env) => ToolTarget
	handler: (
		args: z.infer<z.ZodObject<T>>,
		env: Env,
	) => Promise<{
		content: Array<{ type: 'text'; text: string }>
	}>
}

const PLAN_MODE_EXEMPT = new Set(['plan_draft', 'plan_approve', 'session_set_mode'])

export interface GuardrailDef {
	name: string
	scope: ToolScope[]
	risk: RiskLevel
	mutates: boolean
}

export interface AgentLikeState {
	mode?: 'chat' | 'plan' | 'execute'
	sessionId?: string
}

// Approval tokens expire 300 s after they are minted.
const APPROVAL_TTL_MS = 300_000

export type ApprovalPolicy = 'pending_token' | 'require_token' | 'none'

export type GuardrailResult<R> =
	| { kind: 'ok'; value: R }
	| { kind: 'pending_approval'; token: string }
	| {
			kind: 'denied'
			reason:
				| 'plan_mode_restricted'
				| 'requires_approval'
				| 'invalid_or_expired_token'
				| 'blocked_by_hook'
				| 'target_rejected'
			details?: Record<string, unknown>
	  }

export interface RunWithGuardrailsOpts<R> {
	def: GuardrailDef
	args: Record<string, unknown>
	env: Env
	agentState?: AgentLikeState
	approvalToken?: string
	planModeExempt?: boolean
	approvalPolicy: ApprovalPolicy
	target?: ToolTarget
	handler: (args: Record<string, unknown>) => Promise<R>
}

export async function runWithGuardrails<R>(
	opts: RunWithGuardrailsOpts<R>,
): Promise<GuardrailResult<R>> {
	const {
		def,
		args,
		env,
		agentState,
		approvalToken,
		planModeExempt,
		approvalPolicy,
		target,
		handler,
	} = opts
	const argsHash = await hashArgs(args)

	if (agentState?.mode === 'plan' && def.mutates && !planModeExempt) {
		await writeAudit(env.FERMI_DB, {
			tool: def.name,
			args_hash: argsHash,
			target: target?.name,
			outcome: 'denied',
			risk: def.risk,
			session_id: agentState.sessionId,
		})
		return {
			kind: 'denied',
			reason: 'plan_mode_restricted',
			details: { tool: def.name },
		}
	}

	// Before the approval: a call that cannot reach its target must not mint a token.
	if (target?.rejection) {
		await writeAudit(env.FERMI_DB, {
			tool: def.name,
			args_hash: argsHash,
			target: target.name,
			outcome: 'denied',
			risk: def.risk,
			session_id: agentState?.sessionId,
		})
		return { kind: 'denied', reason: 'target_rejected', details: target.rejection }
	}

	if (def.risk === 'high' && approvalPolicy !== 'none') {
		if (!approvalToken) {
			if (approvalPolicy === 'require_token') {
				return {
					kind: 'denied',
					reason: 'requires_approval',
					details: { tool: def.name, scope: def.scope, risk: def.risk },
				}
			}
			const token = crypto.randomUUID()
			const now = Date.now()
			await env.FERMI_DB.batch([
				env.FERMI_DB.prepare('DELETE FROM approval_tokens WHERE expires_at <= ?').bind(now),
				env.FERMI_DB.prepare(
					'INSERT INTO approval_tokens (token, tool, args_hash, expires_at) VALUES (?, ?, ?, ?)',
				).bind(token, def.name, argsHash, now + APPROVAL_TTL_MS),
			])
			await writeAudit(env.FERMI_DB, {
				tool: def.name,
				args_hash: argsHash,
				target: target?.name,
				outcome: 'pending',
				risk: def.risk,
			})
			return { kind: 'pending_approval', token }
		}

		// A token is bound to the exact tool and args it was minted for. `args` never
		// carries approval_token (defineTool strips it), so the hashes are comparable.
		// One DELETE ... RETURNING checks and consumes it atomically: of concurrent redeems
		// only one gets the row back, and a mismatched attempt leaves the token in place.
		const redeemed = await env.FERMI_DB.prepare(
			'DELETE FROM approval_tokens WHERE token = ? AND tool = ? AND args_hash = ? AND expires_at > ? RETURNING token',
		)
			.bind(approvalToken, def.name, argsHash, Date.now())
			.first()
		if (!redeemed) {
			await writeAudit(env.FERMI_DB, {
				tool: def.name,
				args_hash: argsHash,
				target: target?.name,
				outcome: 'denied',
				risk: def.risk,
			})
			return { kind: 'denied', reason: 'invalid_or_expired_token' }
		}
	}

	const hookCtx = { tool: def.name, args }
	const preHook = await executeHooks('tool:before', hookCtx, env)
	if (preHook.decision === 'deny') {
		await writeAudit(env.FERMI_DB, {
			tool: def.name,
			args_hash: argsHash,
			target: target?.name,
			outcome: 'denied',
			risk: def.risk,
		})
		return {
			kind: 'denied',
			reason: 'blocked_by_hook',
			details: { hooks: preHook.messages },
		}
	}

	const startedAt = Date.now()
	try {
		const value = await handler(args)
		executeHooks('tool:after', hookCtx, env).catch(() => {})
		await writeAudit(env.FERMI_DB, {
			tool: def.name,
			args_hash: argsHash,
			target: target?.name,
			outcome: 'ok',
			risk: def.risk,
			approved_by: def.risk === 'high' && approvalPolicy !== 'none' ? 'token' : undefined,
			duration_ms: Date.now() - startedAt,
			result_bytes: measureResultBytes(value),
			session_id: agentState?.sessionId,
		})
		return { kind: 'ok', value }
	} catch (err) {
		await writeAudit(env.FERMI_DB, {
			tool: def.name,
			args_hash: argsHash,
			target: target?.name,
			outcome: 'denied',
			risk: def.risk,
			duration_ms: Date.now() - startedAt,
			session_id: agentState?.sessionId,
		})
		throw err
	}
}

// Guardrail metadata of every tool passed to defineTool(), for any principal.
// tools/list does not carry risk or mutates; the tool-surface contract test reads them here.
export const TOOL_REGISTRY = new Map<string, GuardrailDef>()

export function defineTool<T extends Record<string, z.ZodType>>(agent: FermiMCP, def: ToolDef<T>) {
	TOOL_REGISTRY.set(def.name, {
		name: def.name,
		scope: def.scope,
		risk: def.risk,
		mutates: def.mutates,
	})

	const schema =
		def.risk === 'high'
			? {
					...def.schema,
					approval_token: z
						.string()
						.optional()
						.describe('Approval token for high-risk tool execution'),
				}
			: def.schema

	const wrappedHandler = async (args: Record<string, unknown>) => {
		const env = agent.bindings
		const { approval_token, ...handlerArgs } = args

		const target = def.target?.(handlerArgs, env)

		const result = await runWithGuardrails({
			def: { name: def.name, scope: def.scope, risk: def.risk, mutates: def.mutates },
			args: handlerArgs,
			env,
			agentState: agent.state,
			approvalToken: approval_token as string | undefined,
			planModeExempt: PLAN_MODE_EXEMPT.has(def.name),
			approvalPolicy: def.risk === 'high' ? 'pending_token' : 'none',
			target,
			handler: (a) => def.handler(a as z.infer<z.ZodObject<T>>, env),
		})

		if (result.kind === 'ok') return result.value

		if (result.kind === 'pending_approval') {
			return {
				content: [
					{
						type: 'text' as const,
						text: JSON.stringify({
							status: 'pending_approval',
							token: result.token,
							// Same value under a neutral name: some hosts mask any field called "token".
							approval_id: result.token,
							...(target && { target: target.name }),
							prompt: `Tool "${def.name}"${target ? ` on "${target.name}"` : ''} requires approval. Re-invoke with the same arguments and approval_token set to the approval_id value to proceed.`,
							scope: def.scope,
							risk: def.risk,
						}),
					},
				],
			}
		}

		// kind === 'denied'
		switch (result.reason) {
			case 'plan_mode_restricted':
				return {
					content: [
						{
							type: 'text' as const,
							text: JSON.stringify({
								error: 'plan_mode_restricted',
								message: `Tool "${def.name}" is not available in plan mode. Only read-only tools and plan management tools can be used. Switch to chat or execute mode first.`,
							}),
						},
					],
				}
			case 'invalid_or_expired_token':
				return {
					content: [
						{
							type: 'text' as const,
							text: JSON.stringify({
								status: 'denied',
								reason: 'Invalid or expired approval token',
							}),
						},
					],
				}
			case 'target_rejected':
				return {
					content: [{ type: 'text' as const, text: JSON.stringify(result.details) }],
				}
			case 'blocked_by_hook':
				return {
					content: [
						{
							type: 'text' as const,
							text: JSON.stringify({
								status: 'denied',
								reason: 'Blocked by hook',
								hooks: (result.details?.hooks as string[]) ?? [],
							}),
						},
					],
				}
			default:
				return {
					content: [
						{
							type: 'text' as const,
							text: JSON.stringify({ status: 'denied', reason: result.reason }),
						},
					],
				}
		}
	}

	// Box sessions (bearer-token cloud agents) get an ALLOWLIST-only surface:
	// a leaked box token cannot escalate, move laterally, read the owner's
	// machine or transcripts, or persist — because those tools never register.
	if (agent.principal === 'box' && !isBoxAllowedTool(def.name)) return

	// biome-ignore lint/suspicious/noExplicitAny: generic MCP callback bridge
	agent.server.tool(def.name, def.description, schema, wrappedHandler as any)
}
