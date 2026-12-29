# pi-opencode-session-sync

Publish live Pi sessions as native OpenCode sessions and forward prompts from OpenCode back into the live Pi terminal. Pi and OpenCode share one model registry, so a `(provider, modelId)` means the same thing on both sides.

## Installation

```bash
git clone git+https://github.com/rayhagimoto/pi-opencode-session-sync.git
cd pi-opencode-session-sync
./install.sh
```

Then, manually: run `/reload` in Pi and restart the OpenCode service.

`./install.sh --update` updates from git; `./install.sh --uninstall` removes the symlinks (add `--purge` to also delete your registry).

Package installs (`pi install npm:pi-opencode-session-sync`, `opencode plugin add pi-opencode-session-sync`) are planned once the package is published.

## Features

- Pi sessions appear as native OpenCode sessions with full history
- Phone prompts run in the live Pi terminal
- Terminal turns sync settled-only
- Model selection works both ways via a shared registry
- Unknown models are added to the registry dynamically
- Auto-publish on session start

## How it works

One registry file, `$XDG_DATA_HOME/pi-opencode-session-sync/models.json` (default `~/.local/share/pi-opencode-session-sync/models.json`), is the source of truth for providers and models. The Pi extension generates `~/.pi/agent/models.json` from it and serves a loopback server; the OpenCode plugin forwards `{provider, modelId}` requests to that server, and Pi resolves the model via `modelRegistry` and switches with `pi.setModel`. Terminal turns sync at `agent_settled`. A generator (`tools/generate-opencode-config.py`) rewrites only the `providers` block of `~/.config/opencode/opencode.jsonc` (target dir discovered via `opencode debug paths`, falling back to `$OPENCODE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`; Pi's dir via `PI_CODING_AGENT_DIR` else `~/.pi/agent`) from the same registry.
