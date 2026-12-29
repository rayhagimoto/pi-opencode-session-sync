# Registry: `$XDG_DATA_HOME/pi-opencode-session-sync/models.json` (default `~/.local/share/pi-opencode-session-sync/models.json`)

Single source of truth for model configuration. Pure JSON (no JSONC comments —
the generators parse it with `json`). Providers are keyed by id.

## Provider fields

| Field | Meaning |
|---|---|
| `name` | Display name. |
| `baseUrl` | OpenAI-compatible base URL, e.g. `http://127.0.0.1:PORT/v1`. |
| `api` | API kind, default `openai-completions`. |
| `apiKey` | Plain value, or `{env:VAR}` reference passed through as-is. |
| `authHeader` | Whether to send the key as an Authorization header. |
| `compat` | Provider-level compatibility flags, e.g. `supportsStore`, `supportsDeveloperRole`, `supportsReasoningEffort`. |
| `aliases` | Dropped duplicate provider ids (informational). |
| `piOnly` | `true` → exists only in Pi; the OpenCode generator skips it. |
| `opencodeOnly` | `true` → exists only in OpenCode (often paired with a non-default `target`). |
| `target` | Default `opencode.jsonc`. Other values (e.g. `opencode.json` for a legacy provider/options schema) are skipped by the `opencode.jsonc` generator. |
| `models` | Array of model entries (below). |

## Model fields

| Field | Meaning |
|---|---|
| `id` | Friendly id — the identity used as `(provider, id)` everywhere. |
| `wireId` | Upstream model id when it differs from `id`. The OpenCode generator emits it as `modelID`; the plugin matches models by `id` **or** `wireId`. Omit when identical to `id`. |
| `name` | Display name. |
| `input` | e.g. `["text"]` or `["text", "image"]`. |
| `reasoning` | Whether the model supports reasoning variants. |
| `contextWindow` / `maxTokens` | Limits; the OpenCode generator emits them as `limit.context` / `limit.output`. |
| `body` | Static extra request body merged into requests. |
| `variants` | `[{id, body}]` — e.g. `reasoning_effort` levels or `vllm_xargs` loop counts. |
| `piExtra` | Pi-only fields preserved verbatim by the Pi extension: `samplingParams`, `samplingParamsByThinkingLevel`, `thinkingLevelMap`, `cost`, etc. Ignored by the OpenCode generator. |

## Scope rules

- Built-ins of either harness (e.g. `opencode/*` models, Pi OAuth providers
  such as `openai-codex`) deliberately do **not** belong in this registry.
- Do not put secrets in the registry beyond what the harnesses already read
  from it; prefer `{env:VAR}` for real keys.

## Regeneration

```bash
python3 ~/.config/agents/generate-opencode-config.py  # reads $XDG_DATA_HOME/pi-opencode-session-sync/models.json (default ~/.local/share/...)
```

Rewrites only the top-level `providers` key of `opencode.jsonc`; all other
keys keep their values and relative order. Idempotent — re-running on its own
output is a no-op. Pi reads the registry directly (and generates
`~/.pi/agent/models.json`) — no separate Pi generator step is needed.
