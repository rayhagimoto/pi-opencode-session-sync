#!/usr/bin/env python3
"""Reverse the bridge's OAuth sync on uninstall.

Reads ~/.pi/opencode-bridge/oauth-sync.json (provenance written by the
extension) and removes, from each auth.json, only entries the bridge
*created* on that side (the side had no entry when first synced) whose
expiry still equals the expiry the bridge last wrote. Pre-existing logins
and any credential refreshed since are left untouched. Deletes the
provenance record afterwards. Always exits 0.
"""
import json
import os
from pathlib import Path

SIDES = {"pi": lambda: Path(os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi" / "agent").expanduser() / "auth.json",
         "opencode": lambda: Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "opencode" / "auth.json"}


def load(path):
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def atomic_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)



def plugin_home() -> Path:
    """All plugin-owned files live under $XDG_DATA_HOME/pi-opencode-session-sync
    (fallback ~/.local/share/...), overridable with $PI_OPENCODE_HOME."""
    if os.environ.get("PI_OPENCODE_HOME"):
        return Path(os.environ["PI_OPENCODE_HOME"]).expanduser()
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "pi-opencode-session-sync"

def main():
    record_path = plugin_home() / "state" / "oauth-sync.json"
    record = load(record_path)
    for provider, info in record.items():
        if not isinstance(info, dict):
            continue
        for side, created in (info.get("created") or {}).items():
            if not created or side not in SIDES:
                continue
            path = SIDES[side]()
            auth = load(path)
            entry = auth.get(provider)
            if isinstance(entry, dict) and entry.get("expires") == info.get("expires"):
                del auth[provider]
                try:
                    atomic_json(path, auth)
                    print(f"Removed bridge-created {provider} OAuth entry from {path}")
                except OSError:
                    pass
            else:
                print(f"Kept {provider} in {path} (pre-existing or refreshed since sync)")
    try:
        record_path.unlink()
    except OSError:
        pass


if __name__ == "__main__":
    main()
