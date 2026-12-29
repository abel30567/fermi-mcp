import { env } from 'cloudflare:test'
import { afterEach, expect, it } from 'vitest'
import { describeTool } from './describe-tool.ts'
import { type MacRequest, setMacBridge } from './fake-mac.ts'
import { McpClient, resultJson } from './mcp-client.ts'
import { registeredTools } from './registry.ts'

// The extra Mac "second" of wrangler.test.jsonc over the real MCP transport, in one
// session. The full set of two-Mac cases is in test/macos-multi.test.ts.

afterEach(() => setMacBridge(undefined, 'second'))

describeTool('mac_list', () => {
	it('is read-only and low-risk', async () => {
		const def = (await registeredTools()).find((d) => d.name === 'mac_list')
		expect(def).toMatchObject({ scope: ['read'], risk: 'low', mutates: false })
	})

	it('offers mac on every other mac_* tool, lists the second Mac and reaches it by name', async () => {
		const requests: MacRequest[] = []
		setMacBridge((req) => {
			requests.push(req)
			if (req.path === '/health') return { statusCode: 200, data: '{"ok":true}' }
			const result = { capabilities: {}, content: [{ type: 'text', text: '{"ok":true}' }] }
			return {
				statusCode: 200,
				data: JSON.stringify({ result }),
				responseOptions: { headers: { 'mcp-session-id': 'second-rpc-session' } },
			}
		}, 'second')
		const client = new McpClient()
		await client.initialize()

		const macTools = (await client.listTools()).filter((t) => t.name.startsWith('mac_'))
		expect(macTools).toHaveLength(27)
		for (const tool of macTools) {
			expect('mac' in (tool.inputSchema.properties ?? {}), tool.name).toBe(tool.name !== 'mac_list')
			expect(tool.inputSchema.required ?? []).not.toContain('mac')
		}
		expect(resultJson(await client.callTool('mac_list', {}))).toEqual({
			macs: [
				{ name: 'default', default: true, configured: true, online: false },
				{ name: 'second', default: false, configured: true, online: true },
				{ name: 'broken', default: false, configured: false, online: false },
			],
		})
		const args = { path: '/tmp/a.txt' }
		await client.callTool('mac_file_read', { ...args, mac: 'second' })
		expect(requests.at(-1)?.headers.authorization).toBe('Bearer second-contract-token')
		expect(requests.at(-1)?.body).toMatchObject({
			params: { name: 'mac_file_read', arguments: args },
		})
		const { results } = await env.FERMI_DB.prepare(
			'SELECT tool, target FROM audit ORDER BY id',
		).all()
		expect(results).toEqual([
			{ tool: 'mac_list', target: null },
			{ tool: 'mac_file_read', target: 'second' },
		])
	})
})
