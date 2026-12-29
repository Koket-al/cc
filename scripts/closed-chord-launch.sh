#!/usr/bin/env bash
set -euo pipefail

SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
REPO_DIR="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"
ELECTRON_BIN="$REPO_DIR/node_modules/.bin/electron"

if [[ ! -x "$ELECTRON_BIN" ]]; then
  echo "Closed Chord error: Electron binary not found at $ELECTRON_BIN" >&2
  exit 1
fi

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      cat <<'EOF'
Closed Chord launcher
Usage:
  cc                 Launch/focus Closed Chord (live mode, background)
  cc --dry-run       Launch/focus Closed Chord in safe dry-run mode
  cc --hidden        Launch Closed Chord in tray-only mode
  cc --recover       Restore lid/power settings from crash recovery state
  cc --debug         Enable debug logging
EOF
      exit 0
      ;;
  esac
done

has_recover=0
has_dry_run=0
has_live=0
for arg in "$@"; do
  case "$arg" in
    --recover) has_recover=1 ;;
    --dry-run) has_dry_run=1 ;;
    --live) has_live=1 ;;
  esac
done

if [[ "$has_recover" -eq 1 ]]; then
  exec env -u ELECTRON_RUN_AS_NODE "$ELECTRON_BIN" "$REPO_DIR" "$@"
fi

launch_args=("--class=closed-chord")
if [[ "$has_dry_run" -eq 0 && "$has_live" -eq 0 ]]; then
  launch_args+=("--live")
fi

# Detach from the invoking terminal so `cc` returns the prompt immediately.
nohup env -u ELECTRON_RUN_AS_NODE "$ELECTRON_BIN" "$REPO_DIR" "${launch_args[@]}" "$@" >/dev/null 2>&1 </dev/null &
disown 2>/dev/null || true
