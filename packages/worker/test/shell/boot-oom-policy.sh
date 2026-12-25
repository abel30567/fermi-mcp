#!/usr/bin/env bash
# Harness for ISSUE-114: the EC2 user-data must write the OOMPolicy=continue drop-in
# and load it before the runner starts; when systemctl fails or is missing, the boot
# still goes on with the safety shutdown armed. Run from anywhere:
#   bash packages/worker/test/shell/boot-oom-policy.sh
set -u
cd "$(dirname "$0")/../.."

WORK=$(mktemp -d) || exit 1
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin"
fail=0
bad() { echo "FAIL: $1"; fail=$((fail + 1)); }
stub() { printf '#!/bin/sh\n%s\n' "$2" > "$WORK/bin/$1" && chmod +x "$WORK/bin/$1"; }

CONF="$WORK/root/etc/systemd/system/fermi-runner.service.d/oom-policy.conf"
stub shutdown "echo \"shutdown \$*\" >> '$WORK/calls'"
# The runner download: write a fixed body to the path after -o (the last argument).
stub curl 'for a; do :; done; printf runner > "$a"'
# macOS lacks sha256sum and timeout; shim them.
command -v sha256sum >/dev/null 2>&1 || stub sha256sum 'exec shasum -a 256 "$@"'
command -v timeout >/dev/null 2>&1 || stub timeout 'shift; exec "$@"'
export PATH="$WORK/bin:$PATH"
SHA=$(printf runner | sha256sum | cut -d' ' -f1)

# The whole generated boot script, with its absolute paths moved under $WORK/root.
node --experimental-strip-types --no-warnings -e "
import('./src/lib/provisioner.ts').then(m => console.log(m.bootstrapUserData({
  boxId: 'box-test', agentId: 'ca_test', queue: 'default', route: 'codex', ttlSeconds: 3600,
  mcpBaseUrl: null, boxToken: 'box-test.supersecret', claudeModel: null,
  runnerPin: { ref: 'a'.repeat(40), files: { 'box-runner.mjs': '$SHA' } },
})))" | sed "s#/etc/fermi#$WORK/root/etc/fermi#g; s#/opt/fermi#$WORK/root/opt/fermi#g; s#/etc/systemd#$WORK/root/etc/systemd#g" > "$WORK/userdata.sh"
grep -q '^set -euo pipefail$' "$WORK/userdata.sh" || bad 'user-data generation failed'

# Boot once and check that the shutdown is armed first and the boot reaches its end.
boot() {
	rm -rf "$WORK/root" "$WORK/calls"
	mkdir -p "$WORK/root/etc"
	[ -z "${2:-}" ] || : > "$WORK/root/etc/systemd"
	bash "$WORK/userdata.sh" 2>/dev/null || bad "$1: the boot script exited non-zero"
	[ "$(head -n 1 "$WORK/calls")" = 'shutdown -h +65' ] || bad "$1: the safety shutdown is not armed first"
	[ "$(grep -c '^shutdown' "$WORK/calls")" = 1 ] || bad "$1: the safety shutdown was changed"
	grep -q '^BOX_ID=box-test$' "$WORK/root/etc/fermi/box.env" || bad "$1: box.env not written"
}
drop_in() { printf '[Service]\nOOMPolicy=continue\n' | cmp -s - "$CONF" || bad "$1: wrong or missing drop-in"; }
# daemon-reload, with the drop-in on disk at that moment, then the start.
order() {
	printf 'daemon-reload loaded\nstart fermi-runner loaded\n' > "$WORK/want"
	grep -E '^(daemon-reload|start)' "$WORK/calls" | diff "$WORK/want" - || bad "$1: systemctl calls differ (want <, got >)"
}

for rc in 0 1; do
	stub systemctl "[ -f '$CONF' ] && s=loaded || s=absent; echo \"\$* \$s\" >> '$WORK/calls'; exit $rc"
	boot "systemctl exits $rc"
	drop_in "systemctl exits $rc"
	order "systemctl exits $rc"
done

# /etc/systemd is a file: the drop-in cannot be written, the runner still starts.
boot 'unwritable drop-in' blocked
grep -q '^start fermi-runner absent$' "$WORK/calls" || bad 'unwritable drop-in: the runner was not started'

# A missing command: every systemctl call answers 127.
stub systemctl 'exec systemctl-is-not-installed'
boot 'systemctl missing'
drop_in 'systemctl missing'

echo "$fail failure(s)"
[ "$fail" -eq 0 ]
