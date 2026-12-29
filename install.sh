#!/usr/bin/env bash
# pi-opencode-bridge installer. Idempotent. Never restarts OpenCode, never runs /reload.
# Source of truth for versions: compat.json (VERSION is kept in sync with it).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Pi agent dir mirrors Pi's getAgentDir(): $PI_CODING_AGENT_DIR (tilde-expanded)
# else ~/.pi/agent. There is no PI_AGENT_DIR variable in Pi. The live extension
# itself uses getAgentDir(); this installer only chooses where to place the
# symlink. Per-invocation --agent-dir is not discoverable by the installer.
if [ -n "${PI_CODING_AGENT_DIR:-}" ]; then
  PI_DIR="${PI_CODING_AGENT_DIR/#\~/$HOME}"
else
  PI_DIR="$HOME/.pi/agent"
fi
# OpenCode config dir: ask the executable first (`opencode debug paths`, which
# respects OPENCODE_CONFIG_DIR itself); fall back to the env chain on failure.
warn() { echo "WARNING: $*" >&2; }
OC_DIR=""
if command -v opencode >/dev/null 2>&1; then
  _oc_paths=""
  if command -v timeout >/dev/null 2>&1; then
    _oc_paths="$(timeout 10 opencode debug paths 2>/dev/null || true)"
  else
    _oc_paths="$(opencode debug paths 2>/dev/null || true)"
  fi
  OC_DIR="$(printf '%s\n' "$_oc_paths" | awk '$1 == "config" {print $2; exit}')"
  [ -n "$OC_DIR" ] || { warn "opencode debug paths lookup failed; falling back to OPENCODE_CONFIG_DIR/XDG_CONFIG_HOME defaults"; OC_DIR=""; }
fi
if [ -z "$OC_DIR" ]; then
  if [ -n "${OPENCODE_CONFIG_DIR:-}" ]; then OC_DIR="$OPENCODE_CONFIG_DIR"
  elif [ -n "${XDG_CONFIG_HOME:-}" ]; then OC_DIR="$XDG_CONFIG_HOME/opencode"
  else OC_DIR="$HOME/.config/opencode"; fi
fi
unset _oc_paths
AGENTS_DIR="$HOME/.config/agents"
XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
REGISTRY_DIR="$XDG_DATA_HOME/pi-opencode-session-sync"
REGISTRY_FILE="$REGISTRY_DIR/models.json"
LEGACY_REGISTRY="$HOME/.config/agents/shared-models.json"  # migration source only

fail() { echo "ERROR: $*" >&2; exit 1; }

# --- version helpers (python3 for semver compare; bash-only parsing is fragile) ---
version_check() {
  # $1=label $2=actual $3=minimum $4=comma-separated tested list
  python3 - "$1" "$2" "$3" "$4" <<'PY'
import sys
label, actual, minimum, tested = sys.argv[1:5]
def parse(v):
    v = v.strip().lstrip("v")
    parts = []
    for p in v.split(".")[:3]:
        try: parts.append(int(p))
        except ValueError: parts.append(0)
    return tuple(parts + [0]*(3-len(parts)))
if parse(actual) < parse(minimum):
    print(f"FAIL: {label} {actual} is below minimum {minimum}", file=sys.stderr); sys.exit(1)
if actual not in [t.strip() for t in tested.split(",") if t.strip()]:
    print(f"WARNING: {label} {actual} is outside tested range ({tested}); minimum is {minimum}. Continuing.")
else:
    print(f"OK: {label} {actual} (tested)")
PY
}

extract_version() { # $1=command output, strip leading 'v' handled by python parse
  printf '%s\n' "$1" | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -1
}

check_versions() {
  local bridge pi_min oc_min pi_tested oc_tested pi_v oc_v pi_out oc_out
  bridge="$(python3 -c "import json,sys; print(json.load(open('$REPO_DIR/compat.json'))['bridge'])")"
  pi_min="$(python3 -c "import json; print(json.load(open('$REPO_DIR/compat.json'))['minimum']['pi'])")"
  oc_min="$(python3 -c "import json; print(json.load(open('$REPO_DIR/compat.json'))['minimum']['opencode'])")"
  pi_tested="$(python3 -c "import json; print(','.join(json.load(open('$REPO_DIR/compat.json'))['tested']['pi']))")"
  oc_tested="$(python3 -c "import json; print(','.join(json.load(open('$REPO_DIR/compat.json'))['tested']['opencode']))")"
  echo "Bridge version (compat.json): $bridge"
  if command -v pi >/dev/null 2>&1; then
    pi_out="$(pi --version 2>&1 || true)"; pi_v="$(extract_version "$pi_out")"
    [ -n "$pi_v" ] || { warn "could not parse pi --version output: $pi_out"; pi_v="0.0.0"; }
    version_check "pi" "$pi_v" "$pi_min" "$pi_tested"
  else warn "pi not found on PATH; skipping pi version check"; fi
  if command -v opencode >/dev/null 2>&1; then
    oc_out="$(opencode --version 2>&1 || true)"; oc_v="$(extract_version "$oc_out")"
    [ -n "$oc_v" ] || { warn "could not parse opencode --version output: $oc_out"; oc_v="0.0.0"; }
    version_check "opencode" "$oc_v" "$oc_min" "$oc_tested"
  else warn "opencode not found on PATH; skipping opencode version check"; fi
}

install_link() { # $1=repo source $2=destination
  local src="$1" dst="$2" stamp
  mkdir -p "$(dirname "$dst")"
  if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ]; then
    echo "OK: $dst already symlinks to repo"; return 0
  fi
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    stamp="$(date +%Y%m%d)"
    if [ -L "$dst" ]; then rm -f "$dst"; else
      echo "Backing up existing file: $dst -> $dst.bak.$stamp"
      cp -p "$dst" "$dst.bak.$stamp"
      rm -f "$dst"
    fi
  fi
  ln -s "$src" "$dst"
  echo "Linked $dst -> $src"
}

do_check() {
  local fail=0
  echo "== pi-opencode-bridge --check =="
  python3 -c "import json; json.load(open('$REPO_DIR/compat.json'))" && echo "PASS: compat.json parses" || { echo "FAIL: compat.json"; fail=1; }
  local v; v="$(cat "$REPO_DIR/VERSION" | tr -d '[:space:]')"
  [ "$v" = "$(python3 -c "import json; print(json.load(open('$REPO_DIR/compat.json'))['bridge'])")" ] && echo "PASS: VERSION matches compat.json ($v)" || { echo "FAIL: VERSION ($v) != compat.json bridge"; fail=1; }
  for pair in "$REPO_DIR/pi/extension/opencode-bridge.ts:$PI_DIR/extensions/opencode-bridge.ts" "$REPO_DIR/opencode/plugin/pi-live-bridge.js:$OC_DIR/plugins/pi-live-bridge.js"; do
    local src="${pair%%:*}" dst="${pair#*:}"
    if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ] && [ -e "$dst" ]; then echo "PASS: $dst -> repo"; else echo "FAIL: $dst is not a symlink to $src"; fail=1; fi
  done
  [ -f "$AGENTS_DIR/generate-opencode-config.py" ] && echo "PASS: generator installed at $AGENTS_DIR/generate-opencode-config.py" || { echo "FAIL: generator missing"; fail=1; }
  if [ -f "$REGISTRY_FILE" ]; then
    python3 -c "import json; d=json.load(open('$REGISTRY_FILE')); assert 'providers' in d" && echo "PASS: registry $REGISTRY_FILE parses" || { echo "FAIL: registry does not parse / lacks providers"; fail=1; }
  else echo "FAIL: registry missing"; fail=1; fi
  check_versions || fail=1
  [ "$fail" -eq 0 ] && echo "RESULT: PASS" || echo "RESULT: FAIL"
  return "$fail"
}

do_install() {
  [ -f "$REPO_DIR/compat.json" ] || fail "compat.json not found in $REPO_DIR"
  check_versions

  install_link "$REPO_DIR/pi/extension/opencode-bridge.ts" "$PI_DIR/extensions/opencode-bridge.ts"
  install_link "$REPO_DIR/opencode/plugin/pi-live-bridge.js" "$OC_DIR/plugins/pi-live-bridge.js"

  # Generator: copy (not symlink) — it is a standalone tool run from ~/.config/agents;
  # a copy keeps it runnable even if the repo is moved, and diffing against the repo
  # copy is how upgrades are detected. Symlinking would also work; copy chosen for portability.
  mkdir -p "$AGENTS_DIR"
  if cmp -s "$REPO_DIR/tools/generate-opencode-config.py" "$AGENTS_DIR/generate-opencode-config.py" 2>/dev/null; then
    echo "OK: generator already up to date"
  else
    [ -f "$AGENTS_DIR/generate-opencode-config.py" ] && cp -p "$AGENTS_DIR/generate-opencode-config.py" "$AGENTS_DIR/generate-opencode-config.py.bak.$(date +%Y%m%d)"
    cp -p "$REPO_DIR/tools/generate-opencode-config.py" "$AGENTS_DIR/generate-opencode-config.py"
    echo "Installed generator to $AGENTS_DIR/generate-opencode-config.py"
  fi

  # Migrate a legacy registry only when the new path is absent; move (not copy),
  # leaving a .bak copy of the legacy file for safety.
  if [ ! -f "$REGISTRY_FILE" ] && [ -f "$LEGACY_REGISTRY" ]; then
    mkdir -p "$REGISTRY_DIR"
    cp -p "$LEGACY_REGISTRY" "$LEGACY_REGISTRY.bak.$(date +%Y%m%d)"
    mv "$LEGACY_REGISTRY" "$REGISTRY_FILE"
    chmod 0600 "$REGISTRY_FILE"
    echo "Migrated legacy registry $LEGACY_REGISTRY -> $REGISTRY_FILE (backup kept at $LEGACY_REGISTRY.bak.$(date +%Y%m%d))"
  fi
  if [ ! -f "$REGISTRY_FILE" ]; then
    mkdir -p "$REGISTRY_DIR"
    printf '%s\n' '{"providers": {}}' > "$REGISTRY_FILE"
    chmod 0600 "$REGISTRY_FILE"
    echo "Created empty registry: $REGISTRY_FILE (add your own providers, then regenerate opencode.jsonc)"
  else
    echo "OK: registry already exists, left untouched"
  fi

  python3 "$REPO_DIR/tools/manage-catalogs.py" --takeover || warn "catalog takeover failed; run it manually: python3 $REPO_DIR/tools/manage-catalogs.py --takeover"

  echo
  echo "Install complete. Manual steps (NOT done automatically):"
  echo "  1. In Pi: run /reload"
  echo "  2. Restart the OpenCode service"
  echo "Then verify with: $REPO_DIR/install.sh --check"
}

# --- upstream updates -------------------------------------------------------
# Exit codes for --check-updates: 0 = up to date / no remote / unavailable,
# 1 = a newer version is available upstream.
do_check_updates() {
  if ! git -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "No git repository at $REPO_DIR; cannot check for updates."; return 0
  fi
  if ! git -C "$REPO_DIR" remote get-url origin >/dev/null 2>&1; then
    echo "No git remote configured (origin) for $REPO_DIR; cannot check for updates. Add one with: git -C $REPO_DIR remote add origin <url>"
    return 0
  fi
  # Real fetch (updates remote-tracking refs only; worktree/index untouched).
  # --dry-run would not update origin/main, so it cannot detect new versions.
  if command -v timeout >/dev/null 2>&1; then
    timeout 15 git -C "$REPO_DIR" fetch --quiet origin main >/dev/null 2>&1 || { echo "WARNING: could not reach origin (fetch timed out or failed); update check unavailable."; return 0; }
  else
    git -C "$REPO_DIR" fetch --quiet origin main >/dev/null 2>&1 || { echo "WARNING: could not reach origin; update check unavailable."; return 0; }
  fi
  local local_v remote_v
  local_v="$(tr -d '[:space:]' < "$REPO_DIR/VERSION" 2>/dev/null || echo unknown)"
  remote_v="$(git -C "$REPO_DIR" show origin/main:VERSION 2>/dev/null | tr -d '[:space:]' || true)"
  [ -n "$remote_v" ] || { echo "WARNING: origin/main:VERSION not found; update check unavailable."; return 0; }
  if python3 -c "import sys; p=lambda v: tuple(int(x) for x in v.strip().lstrip('v').split('.')[:3]); sys.exit(0 if p('$remote_v')>p('$local_v') else 1)"; then
    echo "Newer version $remote_v available (local $local_v). Update with: cd $REPO_DIR && ./install.sh --update"
    return 1
  fi
  echo "Up to date: local $local_v == origin/main $remote_v"
  return 0
}

do_update() {
  git -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || fail "$REPO_DIR is not a git repository; run ./install.sh manually instead"
  git -C "$REPO_DIR" remote get-url origin >/dev/null 2>&1 || fail "No git remote configured (origin); add one, then run ./install.sh --update again"
  [ -z "$(git -C "$REPO_DIR" status --porcelain)" ] || fail "Checkout is dirty ($REPO_DIR); commit or stash changes before --update (never forced)"
  if command -v timeout >/dev/null 2>&1; then timeout 30 git -C "$REPO_DIR" fetch origin main || fail "git fetch failed"; else git -C "$REPO_DIR" fetch origin main || fail "git fetch failed"; fi
  git -C "$REPO_DIR" merge-base --is-ancestor HEAD origin/main || fail "Local HEAD has diverged from origin/main; refusing fast-forward. Reconcile manually."
  git -C "$REPO_DIR" pull --ff-only origin main || fail "git pull --ff-only failed"
  do_install
}

# --- uninstall --------------------------------------------------------------
remove_link_restore_backup() { # $1=repo source $2=destination
  local src="$1" dst="$2" bak
  if [ -L "$dst" ]; then
    if [ "$(readlink "$dst")" = "$src" ]; then
      rm -f "$dst"
      bak="$(ls -1 "$dst".bak.* 2>/dev/null | sort | tail -1 || true)"
      if [ -n "$bak" ]; then mv "$bak" "$dst"; echo "Removed symlink $dst; restored backup $bak -> $dst"; else echo "Removed symlink $dst (no backup to restore)"; fi
    else
      echo "WARNING: $dst is a symlink to $(readlink "$dst"), not the repo; left untouched"
    fi
  elif [ -e "$dst" ]; then
    echo "WARNING: $dst is a regular file, not a symlink installed by install.sh; left untouched"
  else
    echo "OK: $dst already absent"
  fi
}

do_uninstall() {
  local purge=0
  [ "${2:-}" = "--purge" ] && purge=1
  remove_link_restore_backup "$REPO_DIR/pi/extension/opencode-bridge.ts" "$PI_DIR/extensions/opencode-bridge.ts"
  remove_link_restore_backup "$REPO_DIR/opencode/plugin/pi-live-bridge.js" "$OC_DIR/plugins/pi-live-bridge.js"
  if [ -f "$REPO_DIR/tools/unsync-oauth-auth.py" ] && [ -f "$HOME/.pi/opencode-bridge/oauth-sync.json" ]; then
    python3 "$REPO_DIR/tools/unsync-oauth-auth.py" || echo "WARNING: OAuth unsync failed; see tools/unsync-oauth-auth.py"
  else echo "OK: no OAuth sync provenance to reverse"; fi
  if [ -f "$AGENTS_DIR/generate-opencode-config.py" ]; then
    rm -f "$AGENTS_DIR/generate-opencode-config.py"; echo "Removed $AGENTS_DIR/generate-opencode-config.py"
  else echo "OK: generator already absent"; fi
  python3 "$REPO_DIR/tools/manage-catalogs.py" --restore || warn "catalog restore failed; run it manually: python3 $REPO_DIR/tools/manage-catalogs.py --restore"
  echo "Uninstall removes the plugin registry and reinstates your previous Pi/OpenCode catalogs. The repo at $REPO_DIR was not deleted."
  echo
  echo "Uninstall complete. Manual steps (NOT done automatically):"
  echo "  1. In Pi: run /reload (so the extension unloads)"
  echo "  2. Restart the OpenCode service (so the plugin unloads)"
}

case "${1:-}" in
  --check) do_check; exit $? ;;
  --check-updates) do_check_updates; exit $? ;;
  --update) do_update; exit $? ;;
  --uninstall) do_uninstall "$@"; exit $? ;;
  "") do_install; exit $? ;;
  *) echo "Usage: $0 [--check|--check-updates|--update|--uninstall [--purge]]" >&2; exit 2 ;;
esac
