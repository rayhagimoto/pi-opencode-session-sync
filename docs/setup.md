# Setup

## Prerequisites

- Pi and OpenCode at or above the minimums in `compat.json` (tested versions
  listed there). `install.sh` warns if you are outside the tested range and
  refuses below the minimum.
- `python3`, `node` (for smoke tests).

## Steps

1. Clone and install:
   ```bash
   git clone git+https://github.com/rayhagimoto/pi-opencode-session-sync.git ~/code/pi-opencode-session-sync
   cd ~/code/pi-opencode-session-sync && ./install.sh
   ```
   The installer symlinks:
   - `pi/extension/opencode-session-sync.ts` → `~/.pi/agent/extensions/opencode-session-sync.ts`
   - `opencode/plugin/pi-session-sync.js` → `~/.config/opencode/plugins/pi-session-sync.js`
   - copies `tools/generate-opencode-config.py` → `~/.config/agents/`
   - creates an empty `$XDG_DATA_HOME/pi-opencode-session-sync/models.json`
     (default `~/.local/share/pi-opencode-session-sync/models.json`)
     (`{"providers": {}}`) **only if missing** — an existing registry
     is never overwritten. Backups (`<name>.bak.<YYYYMMDD>`) are made before
     replacing a non-symlink live file.
2. Edit `$XDG_DATA_HOME/pi-opencode-session-sync/models.json` (default `~/.local/share/pi-opencode-session-sync/models.json`) for your providers (see
   `registry.md`).
3. Regenerate OpenCode's provider block:
   ```bash
   python3 ~/.config/agents/generate-opencode-config.py
   ```
   (Pi reads the registry directly and generates `~/.pi/agent/models.json`
   itself on load.)
4. Verify: `./install.sh --check`
5. Manual activation (installer does not do this):
   1. In Pi: `/reload`
   2. Restart the OpenCode service

## Uninstall

```bash
./install.sh --uninstall            # symlinks removed (most recent .bak.<date>
                                    # backup restored per file, if one exists);
                                    # generator copy removed; registry kept
./install.sh --uninstall --purge    # additionally deletes $XDG_DATA_HOME/pi-opencode-session-sync/models.json (default ~/.local/share/...)
```

Idempotent and safe to run twice. Only things `install.sh` installed are
removed (regular files that were never symlinked are left untouched with a
warning); the repo itself is never deleted. The installer does not restart
anything: afterwards run `/reload` in Pi and restart the OpenCode service so
the extension/plugin unload.

## Environment variables

- `PI_CODING_AGENT_DIR` — Pi agent directory (documented by Pi), tilde-expanded,
  else `~/.pi/agent` (mirroring Pi's `getAgentDir()`). The installer only uses
  this to place the symlink; the extension itself uses Pi's `getAgentDir()`.
  A per-invocation `--agent-dir` is not discoverable by the installer.
- `OPENCODE_CONFIG_DIR` — OpenCode config directory (documented by OpenCode),
  used as an env fallback (see below).

## Config directory discovery

Config directories are discovered from the executables themselves, not assumed
defaults: OpenCode via `opencode debug paths` (the `config` line, which itself
respects `OPENCODE_CONFIG_DIR`), falling back to `OPENCODE_CONFIG_DIR`, then
`$XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`; Pi via
`PI_CODING_AGENT_DIR` (tilde-expanded) else `~/.pi/agent` — Pi has no CLI that
prints its agent dir. A per-invocation `--agent-dir` is not discoverable by the
installer.

These were verified against the harnesses' documented names as far as the
live code permits; the live extension/plugin themselves use `homedir()` and
`getAgentDir()` rather than reading these variables, so if a harness moves
its config elsewhere, the symlink destination is what needs re-pointing.
