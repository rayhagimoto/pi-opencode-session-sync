#!/usr/bin/env python3
"""Generate opencode.jsonc provider blocks from the plugin registry (<plugin folder>/.pi-opencode-session-sync/models.json, or $PI_OPENCODE_HOME/models.json).

Target config directory: `opencode debug paths` (config line) when the
executable is available, else $OPENCODE_CONFIG_DIR, then
$XDG_CONFIG_HOME/opencode, then ~/.config/opencode.

Only the top-level "providers" key is rewritten. All other top-level keys
("model", "$schema", "mcp", ...) are preserved verbatim (values and relative
order). Providers with piOnly:true or target != "opencode.jsonc" (default)
are skipped (e.g. omlx lives in opencode.json, qwen4-local is Pi-only).
Idempotent: output is deterministic (registry order, indent=2, trailing
newline); re-running on its own output is a no-op.

Schema documented in docs/registry.md.
"""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path


def plugin_home() -> Path:
    """All plugin-owned files live under $XDG_DATA_HOME/pi-opencode-session-sync
    (fallback ~/.local/share/...), overridable with $PI_OPENCODE_HOME."""
    if os.environ.get("PI_OPENCODE_HOME"):
        return Path(os.environ["PI_OPENCODE_HOME"]).expanduser()
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "pi-opencode-session-sync"

REGISTRY = plugin_home() / "models.json"


def _resolve_oc_config_dir() -> Path:
    """Ask `opencode debug paths` first (it respects OPENCODE_CONFIG_DIR);
    on any failure fall back to the env chain: OPENCODE_CONFIG_DIR, then
    $XDG_CONFIG_HOME/opencode, then ~/.config/opencode."""
    if shutil.which("opencode"):
        try:
            out = subprocess.run(
                ["opencode", "debug", "paths"],
                capture_output=True, text=True, timeout=10, check=True,
            ).stdout
            for line in out.splitlines():
                parts = line.split()
                if len(parts) >= 2 and parts[0] == "config":
                    return Path(parts[1])
        except Exception:
            print("WARNING: opencode debug paths lookup failed; falling back to "
                  "OPENCODE_CONFIG_DIR/XDG_CONFIG_HOME defaults", file=sys.stderr)
    if os.environ.get("OPENCODE_CONFIG_DIR"):
        return Path(os.environ["OPENCODE_CONFIG_DIR"])
    if os.environ.get("XDG_CONFIG_HOME"):
        return Path(os.environ["XDG_CONFIG_HOME"]) / "opencode"
    return Path.home() / ".config" / "opencode"


OC_CONFIG_DIR = _resolve_oc_config_dir()
TARGET = OC_CONFIG_DIR / "opencode.jsonc"


def strip_jsonc(text: str) -> str:
    """Remove // and /* */ comments outside strings, and trailing commas."""
    out, i, in_str, esc = [], 0, False, False
    while i < len(text):
        c = text[i]
        if in_str:
            out.append(c)
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
            i += 1
        elif c == '"':
            in_str, out = True, out + [c]
            i += 1
        elif text.startswith("//", i):
            while i < len(text) and text[i] != "\n":
                i += 1
        elif text.startswith("/*", i):
            i += 2
            while i + 1 < len(text) and not text.startswith("*/", i):
                i += 1
            i += 2
        else:
            out.append(c)
            i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def to_opencode_provider(p: dict) -> dict:
    models = {}
    for m in p["models"]:
        entry: dict = {}
        if m.get("wireId"):
            entry["modelID"] = m["wireId"]
        if m.get("name"):
            entry["name"] = m["name"]
        entry["capabilities"] = {
            "tools": True,
            "input": m.get("input", ["text"]),
            "output": ["text"],
        }
        if "contextWindow" in m or "maxTokens" in m:
            entry["limit"] = {"context": m.get("contextWindow"), "output": m.get("maxTokens")}
        if m.get("body"):
            entry["body"] = m["body"]
        if m.get("variants"):
            entry["variants"] = [{"id": v["id"], "body": v["body"]} for v in m["variants"]]
        models[m["id"]] = entry
    settings: dict = {"baseURL": p["baseUrl"]}
    if p.get("apiKey"):
        settings["apiKey"] = p["apiKey"]
    return {
        "name": p.get("name", ""),
        "package": "@opencode/ai/providers/openai-compatible",
        "settings": settings,
        "models": models,
    }


def main() -> int:
    registry = json.loads(REGISTRY.read_text())
    current = json.loads(strip_jsonc(TARGET.read_text())) if TARGET.exists() else {}
    providers = {
        pid: to_opencode_provider(p)
        for pid, p in registry["providers"].items()
        if not p.get("piOnly") and p.get("target", "opencode.jsonc") == "opencode.jsonc"
    }
    # Preserve non-provider keys in original order; insert providers after "model" if present.
    result: dict = {}
    inserted = False
    for key, value in current.items():
        if key == "providers":
            continue
        result[key] = value
        if key == "model":
            result["providers"] = providers
            inserted = True
    if not inserted:
        result["providers"] = providers
    text = json.dumps(result, indent=2, ensure_ascii=False) + "\n"
    if TARGET.read_text() if TARGET.exists() else None != text:
        TARGET.parent.mkdir(parents=True, exist_ok=True)
        TARGET.write_text(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
