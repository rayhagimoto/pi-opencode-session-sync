#!/usr/bin/env python3
"""Take over / restore the host model catalogs for the shared registry.

--takeover  Snapshot Pi's models.json and OpenCode's opencode.jsonc verbatim
            (first time only; existing snapshots are never overwritten),
            then regenerate opencode.jsonc from the plugin registry. Pi's
            catalog is switched by the extension itself on first publish;
            run this to switch OpenCode. Previous catalogs are preserved,
            just not used.
--restore   Restore both snapshots byte-for-byte, then remove the plugin
            registry ($XDG_DATA_HOME/pi-opencode-session-sync) and the
            snapshot directory. Pre-existing catalogs with no snapshot
            (e.g. Pi never published) are left untouched. Idempotent.
"""
import json
import os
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

BACKUP_DIR = plugin_home() / "state" / "catalog-backup"
REGISTRY_DIR = plugin_home()


def pi_models() -> Path:
    return Path(os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi" / "agent").expanduser() / "models.json"


def oc_config_dir() -> Path:
    if shutil.which("opencode"):
        try:
            out = subprocess.run(["opencode", "debug", "paths"], capture_output=True, text=True, timeout=10, check=True).stdout
            for line in out.splitlines():
                parts = line.split()
                if len(parts) >= 2 and parts[0] == "config":
                    return Path(parts[1])
        except Exception:
            pass
    if os.environ.get("OPENCODE_CONFIG_DIR"):
        return Path(os.environ["OPENCODE_CONFIG_DIR"])
    if os.environ.get("XDG_CONFIG_HOME"):
        return Path(os.environ["XDG_CONFIG_HOME"]) / "opencode"
    return Path.home() / ".config" / "opencode"


def snapshot(src: Path, name: str) -> None:
    dst = BACKUP_DIR / name
    if dst.exists() or not src.exists():
        print(f"OK: {src} {'already snapshotted' if dst.exists() else 'absent, nothing to preserve'}")
        return
    BACKUP_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    shutil.copyfile(src, dst)
    os.chmod(dst, 0o600)
    print(f"Preserved {src} -> {dst}")


def restore(name: str, dest: Path) -> None:
    src = BACKUP_DIR / name
    if not src.exists():
        print(f"OK: no snapshot for {dest}; left untouched")
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dest)
    os.chmod(dest, 0o600)
    print(f"Restored {dest} from {src}")


def main() -> int:
    if sys.argv[1:] == ["--takeover"]:
        snapshot(pi_models(), "pi-models.json")
        snapshot(oc_config_dir() / "opencode.jsonc", "opencode.jsonc")
        gen = Path(__file__).with_name("generate-opencode-config.py")
        if gen.exists() and REGISTRY_DIR.joinpath("models.json").exists():
            subprocess.run([sys.executable, str(gen)], check=False)
            print("Regenerated opencode.jsonc from the plugin registry")
        else:
            print("No registry or generator found; OpenCode catalog unchanged")
        return 0
    if sys.argv[1:] == ["--restore"]:
        restore("pi-models.json", pi_models())
        restore("opencode.jsonc", oc_config_dir() / "opencode.jsonc")
        shutil.rmtree(REGISTRY_DIR, ignore_errors=True)
        shutil.rmtree(BACKUP_DIR, ignore_errors=True)
        print(f"Removed plugin registry {REGISTRY_DIR}")
        return 0
    print(f"Usage: {sys.argv[0]} [--takeover|--restore]", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
