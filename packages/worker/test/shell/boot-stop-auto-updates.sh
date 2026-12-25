#!/usr/bin/env bash
# Harness for ISSUE-111: the EC2 user-data must stop and mask Ubuntu's automatic
# updates, and still reach the runner start when every systemctl call fails.
# Run from anywhere:
#   bash packages/worker/test/shell/boot-stop-auto-updates.sh
set -u
cd "$(dirname "$0")/../.."

WORK=$(mktemp -d) || exit 1
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/root/etc"
fail=0
bad() { echo "FAIL: $1"; fail=$((fail + 1)); }
stub() { printf '#!/bin/sh\n%s\n' "$2" > "$WORK/bin/$1" && chmod +x "$WORK/bin/$1"; }

stub systemctl "echo \"\$*\" >> '$WORK/calls'; exit 5"
stub shutdown 'exit 0'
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

bash "$WORK/userdata.sh" 2>/dev/null || bad 'the boot script exited non-zero'
UNITS='apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service unattended-upgrades.service'
printf 'stop %s\nmask %s\ndaemon-reload\nstart fermi-runner\n' "$UNITS" "$UNITS" > "$WORK/want"
diff "$WORK/want" "$WORK/calls" || bad 'systemctl calls differ (want <, got >)'
grep -q '^BOX_ID=box-test$' "$WORK/root/etc/fermi/box.env" || bad 'box.env not written'

echo "$fail failure(s)"
[ "$fail" -eq 0 ]
