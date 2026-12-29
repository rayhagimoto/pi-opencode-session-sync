#!/usr/bin/env bash
# Smoke tests: syntax, JSON validity, generator idempotency in a temp HOME.
# Never touches the live ~/.config/opencode/opencode.jsonc.
set -uo pipefail
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_ORIG="$HOME"
fail=0
pass() { echo "PASS: $*"; }
bad() { echo "FAIL: $*"; fail=1; }

node --check "$REPO_DIR/opencode/plugin/pi-session-sync.js" && pass "node --check plugin" || bad "node --check plugin"
bash -n "$REPO_DIR/install.sh" && pass "bash -n install.sh" || bad "bash -n install.sh"
bash -n "$REPO_DIR/tests/smoke.sh" && pass "bash -n tests/smoke.sh" || bad "bash -n tests/smoke.sh"
python3 -m json.tool "$REPO_DIR/compat.json" >/dev/null && pass "compat.json parses" || bad "compat.json"
[ "$(cat "$REPO_DIR/VERSION" | tr -d '[:space:]')" = "$(python3 -c "import json;print(json.load(open('$REPO_DIR/compat.json'))['version'])")" ] && pass "VERSION == compat.json version" || bad "VERSION/compat mismatch"
python3 -m py_compile "$REPO_DIR/tools/generate-opencode-config.py" && pass "py_compile generator" || bad "py_compile generator"
python3 - "$REPO_DIR" <<'PY' && pass "package.json entries exist" || bad "package.json entries"
import json, sys, pathlib
d = json.load(open(sys.argv[1] + "/package.json"))
assert d["pi"]["extensions"][0].lstrip("./") and pathlib.Path(sys.argv[1], d["pi"]["extensions"][0]).exists()
assert pathlib.Path(sys.argv[1], d["main"]).exists()
assert d["version"] == pathlib.Path(sys.argv[1], "VERSION").read_text().strip()
PY

# Generator idempotency with OPENCODE_CONFIG_DIR override (custom dir, not the default).
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
export XDG_DATA_HOME="$TMP/.local/share"
CUSTOM_OC_DIR="$TMP/custom-opencode-config"
mkdir -p "$TMP/.local/share/pi-opencode-session-sync" "$CUSTOM_OC_DIR" "$TMP/.config/opencode"
cat > "$TMP/.local/share/pi-opencode-session-sync/models.json" <<'JSON'
{"providers": {"example": {"name": "Example", "baseUrl": "http://127.0.0.1:1/v1", "api": "openai-completions", "apiKey": "example", "models": [{"id": "default", "name": "Example Default", "input": ["text"], "contextWindow": 1000, "maxTokens": 100}]}}}
JSON
# Seed a minimal pre-existing opencode.jsonc with a non-provider key to preserve.
printf '{\n  "model": "example/default",\n  "providers": {}\n}\n' > "$CUSTOM_OC_DIR/opencode.jsonc"
# Sentinel in the default location: must remain untouched when the override is set.
printf 'default-sentinel\n' > "$TMP/.config/opencode/opencode.jsonc"
HOME="$TMP" XDG_DATA_HOME="$TMP/.local/share" OPENCODE_CONFIG_DIR="$CUSTOM_OC_DIR" python3 "$REPO_DIR/tools/generate-opencode-config.py" && pass "generator run 1 (OPENCODE_CONFIG_DIR override)" || bad "generator run 1"
cp "$CUSTOM_OC_DIR/opencode.jsonc" "$TMP/first.jsonc"
HOME="$TMP" XDG_DATA_HOME="$TMP/.local/share" OPENCODE_CONFIG_DIR="$CUSTOM_OC_DIR" python3 "$REPO_DIR/tools/generate-opencode-config.py" && pass "generator run 2" || bad "generator run 2"
cmp -s "$TMP/first.jsonc" "$CUSTOM_OC_DIR/opencode.jsonc" && pass "generator idempotent (run2 == run1)" || bad "generator not idempotent"
grep -q '"example"' "$CUSTOM_OC_DIR/opencode.jsonc" && pass "generated providers include example (override dir)" || bad "example missing in override output"
grep -q '"model": "example/default"' "$CUSTOM_OC_DIR/opencode.jsonc" && pass "non-provider keys preserved" || bad "non-provider keys lost"
[ "$(cat "$TMP/.config/opencode/opencode.jsonc")" = "default-sentinel" ] && pass "override did not write to default dir" || bad "override wrote to default dir"
# XDG_CONFIG_HOME fallback (no OPENCODE_CONFIG_DIR): $XDG_CONFIG_HOME/opencode/opencode.jsonc
HOME="$TMP" XDG_DATA_HOME="$TMP/.local/share" XDG_CONFIG_HOME="$TMP/xdg-config" env -u OPENCODE_CONFIG_DIR python3 "$REPO_DIR/tools/generate-opencode-config.py" && pass "generator XDG_CONFIG_HOME fallback" || bad "generator XDG_CONFIG_HOME fallback"
grep -q '"example"' "$TMP/xdg-config/opencode/opencode.jsonc" 2>/dev/null && pass "XDG_CONFIG_HOME output honored" || bad "XDG_CONFIG_HOME output not honored"

# --- scratch-HOME install / uninstall round-trip (never touches real HOME) ---
SCRATCH="$(mktemp -d)"; trap 'rm -rf "$TMP" "$SCRATCH"' EXIT
export HOME="$SCRATCH" XDG_DATA_HOME="$SCRATCH/.local/share" PI_CODING_AGENT_DIR="$SCRATCH/.pi/agent" OPENCODE_CONFIG_DIR="$SCRATCH/.config/opencode"
mkdir -p "$PI_CODING_AGENT_DIR/extensions" "$OPENCODE_CONFIG_DIR/plugins"
printf 'user-original-pi-extension\n' > "$PI_CODING_AGENT_DIR/extensions/opencode-session-sync.ts"
"$REPO_DIR/install.sh" >/dev/null 2>&1 && pass "scratch install" || bad "scratch install"
[ -L "$PI_CODING_AGENT_DIR/extensions/opencode-session-sync.ts" ] && [ -L "$OPENCODE_CONFIG_DIR/plugins/pi-session-sync.js" ] && pass "scratch symlinks created" || bad "scratch symlinks missing"
[ -f "$SCRATCH/.local/share/pi-opencode-session-sync/models.json" ] && pass "scratch registry created" || bad "scratch registry missing"
[ ! -e "$SCRATCH/.config/agents/shared-models.json" ] && pass "fresh install did not create legacy registry" || bad "legacy registry wrongly created"
python3 -c "import json; assert json.load(open('$SCRATCH/.local/share/pi-opencode-session-sync/models.json')) == {'providers': {}}" && pass "fresh-install registry is valid empty registry" || bad "fresh-install registry not empty/valid"
"$REPO_DIR/install.sh" --check >/dev/null 2>&1 && pass "scratch --check passes" || bad "scratch --check failed"
"$REPO_DIR/install.sh" --uninstall >/dev/null 2>&1 && pass "scratch --uninstall" || bad "scratch --uninstall"
grep -q 'user-original-pi-extension' "$PI_CODING_AGENT_DIR/extensions/opencode-session-sync.ts" 2>/dev/null && pass "uninstall restored .bak backup" || bad "backup not restored"
[ ! -L "$OPENCODE_CONFIG_DIR/plugins/pi-session-sync.js" ] && [ ! -e "$OPENCODE_CONFIG_DIR/plugins/pi-session-sync.js" ] && pass "uninstall removed plugin symlink" || bad "plugin symlink remains"
[ ! -f "$SCRATCH/.config/agents/generate-opencode-config.py" ] && pass "uninstall removed generator copy" || bad "generator remains"
[ ! -e "$SCRATCH/.local/share/pi-opencode-session-sync" ] && pass "uninstall removed plugin registry" || bad "registry wrongly kept"
[ ! -e "$SCRATCH/.local/share/pi-opencode-session-sync/state/catalog-backup" ] && pass "uninstall removed catalog snapshots" || bad "catalog snapshots kept"
"$REPO_DIR/install.sh" --uninstall >/dev/null 2>&1 && pass "--uninstall idempotent (second run OK)" || bad "--uninstall not idempotent"
"$REPO_DIR/install.sh" --check-updates >/dev/null 2>&1 && pass "--check-updates runs (no-remote tolerated)" || bad "--check-updates failed"
# --- fake opencode shim: config dir discovered from `debug paths`, not defaults ---
SHIM_DIR="$(mktemp -d)"; SHIM_OC="$TMP/shim-opencode-config"; mkdir -p "$SHIM_OC"
cat > "$SHIM_DIR/opencode" <<EOF
#!/usr/bin/env bash
if [ "\$1" = "debug" ] && [ "\$2" = "paths" ]; then
  printf 'home       $HOME\ndata       $SHIM_OC/../data\nconfig     $SHIM_OC\nstate      $SHIM_OC/../state\n'
elif [ "\$1" = "--version" ]; then echo "2.7.0";
fi
exit 0
EOF
chmod +x "$SHIM_DIR/opencode"
# (b) generator with shim on PATH writes into shim's config dir (no OPENCODE_CONFIG_DIR)
env -u OPENCODE_CONFIG_DIR PATH="$SHIM_DIR:$PATH" HOME="$TMP" XDG_DATA_HOME="$TMP/.local/share" python3 "$REPO_DIR/tools/generate-opencode-config.py" && pass "generator uses shim debug-paths dir" || bad "generator shim test"
grep -q '"example"' "$SHIM_OC/opencode.jsonc" 2>/dev/null && pass "generator wrote opencode.jsonc to shim dir" || bad "generator did not write to shim dir"
# (a)+(PI tilde) install.sh with shim: plugin under shim dir, extension under $HOME/custom-pi
SCRATCH2="$(mktemp -d)"
env -u OPENCODE_CONFIG_DIR PATH="$SHIM_DIR:$PATH" HOME="$SCRATCH2" XDG_DATA_HOME="$SCRATCH2/.local/share" PI_CODING_AGENT_DIR='~/custom-pi' "$REPO_DIR/install.sh" >/dev/null 2>&1 && pass "shim install" || bad "shim install"
[ -L "$SHIM_OC/plugins/pi-session-sync.js" ] && pass "install placed plugin under shim config dir" || bad "install did not use shim config dir"
[ -L "$SCRATCH2/custom-pi/extensions/opencode-session-sync.ts" ] && pass "PI_CODING_AGENT_DIR tilde expanded" || bad "PI_CODING_AGENT_DIR tilde not expanded"
# (c) shim absent (PATH without opencode) + OPENCODE_CONFIG_DIR set: env fallback still works
rm -rf "$SHIM_DIR"
env PATH="/usr/bin:/bin" HOME="$TMP" XDG_DATA_HOME="$TMP/.local/share" OPENCODE_CONFIG_DIR="$CUSTOM_OC_DIR" python3 "$REPO_DIR/tools/generate-opencode-config.py" && pass "generator env fallback without opencode on PATH" || bad "generator env fallback without opencode"
grep -q '"example"' "$CUSTOM_OC_DIR/opencode.jsonc" && pass "env fallback wrote to OPENCODE_CONFIG_DIR" || bad "env fallback output missing"
rm -rf "$SCRATCH2"
export HOME="$HOME_ORIG"; unset PI_CODING_AGENT_DIR OPENCODE_CONFIG_DIR XDG_DATA_HOME

[ "$fail" -eq 0 ] && echo "SMOKE: PASS" || { echo "SMOKE: FAIL"; exit 1; }
