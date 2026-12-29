import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider'

declare global {
	interface Env {
		FERMI_DB: D1Database
		FERMI_BUCKET: R2Bucket
		FERMI_KV: KVNamespace
		OAUTH_KV: KVNamespace
		OAUTH_PROVIDER: OAuthHelpers
		AI: Ai
		FERMI_VECTORIZE?: VectorizeIndex
		MCP_OBJECT: DurableObjectNamespace
		CANVAS_DO: DurableObjectNamespace
		SANDBOX_STORAGE: DurableObjectNamespace
		BROWSER_SESSION: DurableObjectNamespace
		PHONE_CALL: DurableObjectNamespace
		MYBROWSER?: Fetcher
		LOADER?: WorkerLoader
		GATEWAY?: Fetcher
		FERMI_ENV: string
		FERMI_BEARER_TOKEN?: string
		FERMI_SECRETS_KEY: string
		FERMI_OWNER_SECRET?: string
		FERMI_AUTH_ENABLED?: string
		// Local-only auth bypass: exactly 'true' serves /mcp and /sse without OAuth. Never set it in a
		// deployed config; unset or any other value keeps auth on (see src/lib/auth-mode.ts).
		FERMI_LOCAL_DEV?: string
		CF_ACCOUNT_ID?: string
		CF_BROWSER_API_TOKEN?: string
		ANTHROPIC_API_KEY?: string
		TELEGRAM_BOT_TOKEN?: string
		TELEGRAM_WEBHOOK_SECRET?: string
		WA_WEBHOOK_SECRET?: string
		DISCORD_BOT_TOKEN?: string
		DISCORD_BRIDGE_SECRET?: string
		SLACK_BOT_TOKEN?: string
		SLACK_SIGNING_SECRET?: string
		SLACK_BRIDGE_SECRET?: string
		MACOS_MCP_URL?: string
		MACOS_MCP_TOKEN?: string
		// JSON object: Mac name -> { url, token }. See src/mcp/tools/macos-bridge.ts.
		MACOS_MCP_EXTRA_MACS?: string
		FERMI_PUBLIC_URL?: string
		SLACK_API_BASE?: string
		TELEGRAM_API_BASE?: string
		DISCORD_API_BASE?: string
		ANTHROPIC_API_BASE?: string
	}
}
