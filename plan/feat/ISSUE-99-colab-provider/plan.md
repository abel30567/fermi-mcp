# fermi-mcp#99: Google Colab compute provider for fleet boxes

Branch `feat/ISSUE-99-colab-provider` (fermi-mcp), plus fermi-daemon DMN-70 for the sandbox.

## Spike findings (live CPU runtime, 2026-11-28)
- Protocol is the one Google's own `google-colab-cli` 0.8.0 uses: `GET/POST /tun/m/assign?nbh=…`
  (GET returns an XSRF token, POST with `X-Goog-Colab-Token` assigns; 412 = too many assignments),
  `GET /tun/m/assignments`, `GET/POST /tun/m/unassign/<endpoint>`. Bodies carry the `)]}'\n` XSSI prefix.
- Auth: an `authorized_user` OAuth bundle (client_id, client_secret, refresh_token) with the
  `colaboratory` scope, refreshed at `oauth2.googleapis.com/token`.
- Runtime: Ubuntu 24.04, root, 2 vCPU / 12 GB, docker-init as PID 1 (no systemd).
  node 22, gh and git are preinstalled. No bwrap (apt install takes ~18 s).
- Worker → runtime path works: `POST {proxy}/api/kernels`, then a kernel WebSocket `execute_request`
  that `Popen(start_new_session=True)` a script, then `DELETE` the kernel. The process outlives the kernel.
  The proxy token goes in the `X-Colab-Runtime-Proxy-Token` header.
- bwrap `--proc /proc` fails (Docker masks /proc), but `--bind /proc /proc` works with `--unshare-pid`,
  including for an unprivileged user. ptrace_scope=1.

## Design
- `fleet:config.provider`: `aws` (default, unchanged) | `colab` | `colab-with-aws-fallback`; `colab_max_concurrent` (default 2).
- Colab supports routes `claude` and `antigravity`. codex/grok need the AMI's cliproxyapi binary → `colab_route_unsupported`.
- Boot script (Colab) mirrors the EC2 user-data: runner fetch + sha256 gate before `box.env`, same env lines,
  shared antigravity install helper (SHA-512), claude CLI install for the claude route, bubblewrap, a `fermi` user,
  and a supervisor loop that stands in for the systemd unit (exit 0 → stop, failure → restart after 15 s), plus a TTL kill guard.
- Fallback per box: a 412 or the local colab cap → AWS when the mode is `colab-with-aws-fallback`, else fail.
- Teardown / reaper: unassign; confirm the endpoint is absent from `/tun/m/assignments` before marking destroyed.
  No orphan sweep for Colab: the account's interactive sessions share the assignment list and carry no tag.
- Spend: Colab boxes never accrue AWS cost (reaper already accrues only `aws` boxes).
- Sandbox: fermi-daemon `harness/sandbox.mjs` adds an opt-in `FERMI_SANDBOX_PROC=bind` (set only by the Colab
  boot) that swaps `--proc /proc` for `--bind /proc /proc`. EC2 is unchanged.

## Orchestration (agent-dev-pattern kit)
- Wave 0 (verification tooling): orchestrator-only live check against a real Colab runtime, covering assign, boot,
  runner start, sandbox and unassign. It lives outside the repo because it needs real credentials.
- Wave 1, run in parallel because the files don't overlap:
  - ISSUE-99 (fermi-mcp): builder → `[VERIFIER]` (grok-4.7) + `[BLAST-RADIUS]` (migration, index.ts) → fixer → re-verify.
  - DMN-70 (fermi-daemon): builder → `[VERIFIER]` + `[BLAST-RADIUS]` (sandbox security) → fixer → re-verify.
- Each PR carries `merge:hold` until the owner approves, because a fermi-mcp merge deploys production and migrates remotely.
- After merges: re-pin the runner to the DMN-70 merge, run the live wave gate (tier 5), then do a first real `provider: colab` launch.
- The builder pass was done in the orchestrator session before the kit was engaged. It is declared as such on the PR,
  and the verifiers are independent of it.

## Checklist
- [x] migration 0029: boxes.provider allows `colab`
- [x] `src/lib/colab.ts` client (token refresh, assign/412, unassign + XSRF, list, isRuntimeGone, bootstrap over kernel WS)
- [x] provisioner: provider dispatch, colab path, fallback, teardown; shared antigravity helper
- [x] reaper: unassign + confirm for colab boxes
- [x] fleet-config: `provider`, `colab_max_concurrent` + validation
- [x] fleet status: boxes per provider
- [x] tests (colab.ts, provisioner, reaper, config)
- [x] fermi-daemon: `FERMI_SANDBOX_PROC=bind`
- [x] live end-to-end check against a real runtime (bootstrap + unassign through colab.ts)
- [x] typecheck, biome, full test suite

## Review (2026-11-28)
- Worker: `npm test` 415 unit + 314 contract tests pass (24 new in `test/colab.test.ts`); tsc and biome clean
  (the `tool-surface.json` biome error predates this branch).
- EC2 user-data is byte-identical to master for claude+hbar, antigravity and codex routes (snapshot diff).
- Migration 0029 checked with sqlite3 on FK-linked rows: data kept, `foreign_key_check` clean, FKs still enforced.
  The first draft (copy into `boxes_new`, then rename) failed with FOREIGN KEY constraint failed. Re-inserting into `boxes` fixes it.
- Live against the real account: token refresh, assign (GET+XSRF POST), kernel WebSocket boot, unassign and
  gone-confirmation all work through `colab.ts`. A full antigravity boot on a fresh runtime installed bubblewrap,
  checked the pinned runner (fermi-daemon 4917f9b manifest) and the Antigravity tarball (SHA-512 OK), and started
  the runner as `fermi` in the restart loop within about 40 s. Claude Code 2.1.332 installs in 13 s and runs as `fermi`.
- fermi-daemon `FERMI_SANDBOX_PROC=bind`: on Colab the default bwrap fails (`Can't mount proc`), bind mode writes
  the workdir and is refused outside it (read-only file system). Daemon suite: 806 pass, 0 fail.
- Open questions: one test runtime's container was recreated about 6 min into its first boot, while broken exec
  probes were hitting it. Not reproduced on a second runtime. The idle limit is unverified past ~20 min without client contact.
- Follow-ups: store the `COLAB_OAUTH` secret, re-pin the runner once the daemon change merges, then do a first real launch with `provider: colab`.

## Findings log (V100 @ 6ca04e5)
- F1: colab box row is now registered before the assign (a register failure assigns nothing; a failed assign with no
  runtime deletes the row so the 412 fallback reuses the id). Boot-failure release and `dispatchTeardown` unassign
  and then confirm via `releaseRuntime`; unconfirmed leaves the box `offline` for the reaper to retry.
- F2: `assignRuntime` returns the endpoint of a proxy-less body; `provisionColab` records it and releases it.
- F3: 18 new tests in `test/colab.test.ts`, one per missing row; each fails with its behaviour mutated.
- Residual: if the `instance_ref` UPDATE right after a successful assign throws (D1 outage), the runtime has a row
  without its endpoint. Same class as the BR100 note on a double D1/Colab failure.

## Findings log (V100 @ 1975924)
- F1: `packages/worker/test/migration-0029.test.ts` applies 0001-0028, seeds 3 boxes (aws online, cloudflare offline,
  private destroyed with a quoted meta) and 3 agents (two box FKs, one NULL), applies 0029 via `applyD1Migrations`,
  and checks rows unchanged, `foreign_key_check` empty, the index kept, `colab` accepted, `gcp` rejected, orphan FK rejected.
  Fails when 0029 drops the INSERT ... SELECT, drops `defer_foreign_keys`, uses copy+rename, skips a row, or loses `meta`.
