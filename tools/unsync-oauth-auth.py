#!/usr/bin/env python3
"""Reverse the session-sync OAuth import on uninstall.

Reads the provenance record written by the extension
($XDG_DATA_HOME/pi-opencode-session-sync/state/oauth-sync.json, or
$PI_OPENCODE_HOME/state/...) and logs out, via `opencode auth logout`,
only the credential ids session-sync imported. Credentials the user added
themselves (browser login, etc.) are never touched. Always exits 0.
"""
import json
import os
import subprocess
from pathlib import Path


def plugin_home() -> Path:
    """All plugin-owned files live under $XDG_DATA_HOME/pi-opencode-session-sync
    (fallback ~/.local/share/...), overridable with $PI_OPENCODE_HOME."""
    if os.environ.get("PI_OPENCODE_HOME"):
        return Path(os.environ["PI_OPENCODE_HOME"]).expanduser()
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "pi-opencode-session-sync"


def main():
    record_path = plugin_home() / "state" / "oauth-sync.json"
    try:
        record = json.loads(record_path.read_text())
    except (OSError, ValueError):
        record = {}
    if not isinstance(record, dict):
        record = {}
    for provider, info in record.items():
        if not isinstance(info, dict):
            continue
        integration = "openai" if provider == "openai-codex" else provider
        for credential_id in info.get("createdIds") or []:
            try:
                subprocess.run(["opencode", "auth", "logout", integration, credential_id],
                               capture_output=True, timeout=15, check=False)
                print(f"Logged out session-sync-imported credential {credential_id} ({integration})")
            except (OSError, subprocess.SubprocessError):
                pass
    try:
        record_path.unlink()
    except OSError:
        pass


if __name__ == "__main__":
    main()
