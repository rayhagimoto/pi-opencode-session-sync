# pi-opencode-session-sync

Publish live Pi sessions as native OpenCode sessions and forward prompts from OpenCode back into the live Pi terminal. Pi and OpenCode share one model registry, so a `(provider, modelId)` means the same thing on both sides.

## Installation

```bash
git clone git+https://github.com/rayhagimoto/pi-opencode-session-sync.git
cd pi-opencode-session-sync
./install.sh
```

Then, manually: run `/reload` in Pi and restart the OpenCode service.

`./install.sh --update` updates from git; `./install.sh --uninstall` removes the symlinks, restores your previous catalogs, and removes the plugin home.

The same package installs via `pi install npm:pi-opencode-session-sync@alpha` and `opencode plugin add pi-opencode-session-sync@alpha` (update with `pi update --extensions` and `opencode plugin update`).

## Features

- Pi sessions appear as native OpenCode sessions with full history
- Phone prompts run in the live Pi terminal
- Terminal turns sync settled-only
- Model selection works both ways via a shared registry
- Unknown models are added to the registry dynamically
- Auto-publish on session start

## How it works

All plugin-owned files live under one home: `$XDG_DATA_HOME/pi-opencode-session-sync` (default `~/.local/share/pi-opencode-session-sync`), overridable with `$PI_OPENCODE_HOME`:

```
$XDG_DATA_HOME/pi-opencode-session-sync/
├── models.json        the shared registry: the source of truth for providers and models
└── state/
    ├── <session>.json         live loopback route files (ephemeral)
    ├── oauth-sync.json        provenance for the OAuth sync below
    └── catalog-backup/        your previous Pi models.json and opencode.jsonc, preserved verbatim
```

The registry's `models.json` drives both harnesses. On first publish, the Pi extension preserves Pi's previous `~/.pi/agent/models.json` in `state/catalog-backup/`, then switches Pi to a registry-only catalog; `tools/generate-opencode-config.py` does the same for OpenCode, rewriting only the `providers` block of `opencode.jsonc` (target dir discovered via `opencode debug paths`, falling back to `$OPENCODE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`; Pi's dir via `PI_CODING_AGENT_DIR` else `~/.pi/agent`). Your old catalogs stay backed up, just unused. Uninstalling (`./install.sh --uninstall`, or `tools/manage-catalogs.py --restore`) restores both originals byte-for-byte and removes the plugin home.

The Pi extension serves a loopback server; the OpenCode plugin forwards `{provider, modelId}` requests to it, and Pi resolves the model via `modelRegistry` and switches with `pi.setModel`. Terminal turns sync at `agent_settled`. Codex OAuth logins sync into OpenCode too: the extension imports Pi's Codex login into OpenCode's credential store (`opencode auth import`) when Pi's expiry is newer, and `state/oauth-sync.json` records the imported credential IDs so uninstall removes only those.
