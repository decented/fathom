#!/usr/bin/env bash
# Runs the desktop device set-up spec (test/desktop-spike/device-setup.spec.ts) in a session of its own: a private D-Bus session bus with a private Secret Service (gnome-keyring-daemon,
# its data, config and runtime folders under a temporary folder), so nothing lands in the owner's real keyring and the spec may lock or stop the keychain. The shells run on a
# private X display (Xvfb, through xvfb-run), so a window of the person at this machine cannot cover or hide them: a hidden page pauses a set-up by design (spec 02 §3); the fixture relays and the browser devices are the spec's.
#   VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=desktop VITE_FATHOM_SIGNER_RELAYS=wss://127.0.0.1:14261 npx vite build   (the shell's build: its signer relay is the spec's fixture, port 14261)
#   (cd src-tauri && cargo build --features probe)
#   VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=web npx vite build --outDir <dir>   (the browser devices' build; FATHOM_DEVICE_SETUP_WEB=<dir>, default build-web-test)
#   scripts/desktop-device-setup.sh [playwright arguments, e.g. --grep "no keychain"]
# Environment the spec reads: FATHOM_DEVICE_SETUP_WEB, FATHOM_KEYRING_PASSWORD and FATHOM_KEYRING_RUNTIME (set here), PW_PORT is not used (no web server).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ "${1:-}" != "--inside" ]; then
  base="$(mktemp -d "${FATHOM_SMOKE_DIR:-${TMPDIR:-/tmp}}/fathom-device-setup-XXXXXX")"
  mkdir -p "$base/data" "$base/config" "$base/run"
  chmod 700 "$base/run"
  trap 'sleep 1; rm -rf "$base" 2>/dev/null || { sleep 3; rm -rf "$base"; }' EXIT
  env XDG_DATA_HOME="$base/data" XDG_CONFIG_HOME="$base/config" XDG_RUNTIME_DIR="$base/run" xvfb-run -a -s "-screen 0 1920x1200x24" dbus-run-session -- "$0" --inside "$@"
  exit $?
fi
shift

secrets() { gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Service Collections; }
# The service's own process, asked of the private bus and checked to be one of this session's (its runtime folder is this session's) before anything is done to it.
keyring_pid() {
  local pid
  pid="$(gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.GetConnectionUnixProcessID org.freedesktop.secrets 2>/dev/null | sed -n 's/.*uint32 \([0-9][0-9]*\).*/\1/p' | head -1 || true)"
  [ -n "$pid" ] && tr '\0' '\n' < "/proc/$pid/environ" | grep -qx "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" && echo "$pid"
}
export FATHOM_KEYRING_PASSWORD="device-setup-test-keyring"
export FATHOM_KEYRING_RUNTIME="$XDG_RUNTIME_DIR"
# The first unlock makes the login keyring file; the daemon reads it only when it starts again.
secrets > /dev/null 2>&1
printf '%s' "$FATHOM_KEYRING_PASSWORD" | gnome-keyring-daemon --unlock > /dev/null
pid="$(keyring_pid || true)"; [ -z "$pid" ] || kill "$pid"
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(keyring_pid || true)" ] && break; sleep 0.3; done
secrets > /dev/null 2>&1
printf '%s' "$FATHOM_KEYRING_PASSWORD" | gnome-keyring-daemon --unlock > /dev/null
sleep 1
locked="$(gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets/collection/login --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked 2>&1 || true)"
if [ "$locked" != "(<false>,)" ]; then echo "the private keyring is not unlocked: $locked" >&2; exit 2; fi

cd "$root"
status=0
npx playwright test -c test/desktop-spike/playwright.config.ts "${FATHOM_DEVICE_SETUP_SPEC:-device-setup.spec.ts}" --workers=1 "$@" || status=$?
pid="$(keyring_pid || true)"; [ -z "$pid" ] || kill "$pid"
exit $status
