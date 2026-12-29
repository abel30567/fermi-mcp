// #129: @cloudflare/vitest-pool-workers wraps its wrapper prototype in one more Proxy on every
// SELF.fetch() and Durable Object construction, so contract tests slow down until they time out.
// patches/ makes it wrap once; bun drops the patch silently when the package version changes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'

const INSTALLED = join(
	dirname(fileURLToPath(import.meta.url)),
	'../packages/worker/node_modules/@cloudflare/vitest-pool-workers/dist/worker/lib/cloudflare/test-internal.mjs',
)

it('the installed vitest-pool-workers wraps the prototype once, not per construction', () => {
	const src = readFileSync(INSTALLED, 'utf8')
	assert.match(src, /function createProxyPrototypeClass\(/)
	assert.doesNotMatch(src, /Class\.prototype = new Proxy\(Class\.prototype/)
})
