import { open, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Plugin } from "@opencode/plugin";

// Plugin-owned files live under $XDG_DATA_HOME/pi-opencode-session-sync
// (fallback ~/.local/share/...), overridable with $PI_OPENCODE_HOME.
const pluginHome = process.env.PI_OPENCODE_HOME
	? process.env.PI_OPENCODE_HOME.replace(/^~\//, homedir() + "/")
	: join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "pi-opencode-session-sync");
const directory = join(pluginHome, "state");
const registryPath = join(pluginHome, "models.json");
const isPiSession = (id) => typeof id === "string" && id.startsWith("ses_pi_");

async function route(id) {
	if (!/^ses[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error("Invalid OpenCode session");
	try {
		const file = await open(join(directory, `${id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 2048) throw new Error("Invalid private route file");
			const value = JSON.parse(await file.readFile("utf8"));
			if (value.version !== 1 || value.id !== id || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535 || !/^[a-f0-9]{64}$/.test(value.token)) {
				throw new Error("Invalid route");
			}
			return value;
		} finally {
			await file.close();
		}
	} catch {
		throw new Error("This Pi session is offline. Open it in Pi and run /opencode-publish.");
	}
}

// The @opencode-ai/plugin request-hook context exposes event.model
// {providerID, id} only -- no provider definition (baseUrl/api/apiKey/limits).
// So the definition Pi needs when the model is unknown to it is resolved
// here from the shared registry ($XDG_DATA_HOME/pi-opencode-session-sync/models.json, or $PI_OPENCODE_HOME/models.json), which
// is the config source of truth. If the registry is unreadable or lacks the
// provider, providerDef is omitted and only provider+modelId are forwarded.
let registryCache;
let zenCache; // { at, models } -- OpenCode Zen built-ins (provider "opencode")
async function providerDef(providerID, modelID) {
	// OpenCode's "openai" integration is Pi's "openai-codex" provider.
	const piProviderID = providerID === "openai" ? "openai-codex" : providerID;
	try {
		if (!registryCache) registryCache = JSON.parse(await readFile(registryPath, "utf8"));
		const provider = registryCache?.providers?.[piProviderID];
		if (provider) {
			const model = provider.models?.find((m) => m.id === modelID || m.wireId === modelID);
			if (!model) return undefined;
			return {
				provider: piProviderID, modelID, wireId: model.wireId ?? model.id,
				baseUrl: provider.baseUrl, api: provider.api ?? "openai-completions",
				apiKey: provider.apiKey, authHeader: provider.authHeader ?? false,
				compat: provider.compat, contextWindow: model.contextWindow,
				maxTokens: model.maxTokens, input: model.input,
			};
		}
	} catch { /* fall through to Zen built-ins */ }
	// OpenCode's built-in "opencode" provider is Zen (https://opencode.ai/zen/v1).
	// Free Zen models need no key, so Pi can use them directly once it has the
	// endpoint and limits -- synthesize the definition from Zen's model list.
	if (providerID === "opencode") {
		try {
			if (!zenCache || Date.now() - zenCache.at > 5 * 60_000) {
				const res = await fetch("https://opencode.ai/zen/v1/models", { signal: AbortSignal.timeout(10_000) });
				if (!res.ok) return undefined;
				zenCache = { at: Date.now(), models: (await res.json()).data ?? [] };
			}
			const m = zenCache.models.find((x) => x.id === modelID);
			if (!m || typeof m.limit?.context !== "number" || typeof m.limit?.output !== "number") return undefined;
			return {
				provider: piProviderID, modelID, wireId: modelID,
				baseUrl: "https://opencode.ai/zen/v1", api: "openai-completions",
				apiKey: "opencode-zen", authHeader: false,
				name: m.name ?? modelID, contextWindow: m.limit.context,
				maxTokens: m.limit.output,
				input: m.modalities?.input?.includes("image") ? ["text", "image"] : ["text"],
				reasoning: m.capabilities?.reasoning?.supported === true,
			};
		} catch { return undefined; }
	}
	return undefined;
}

export default Plugin.define({
	id: "pi-opencode-session-sync",
	async setup(ctx) {
		const pending = new Map();
		await ctx.session.hook("prompt", async (event) => {
			if (!isPiSession(event.sessionID)) return;
			const target = await route(event.sessionID);
			if (target.phase === "seeding") throw new Error("Pi history is syncing. Wait a moment and send again.");
			const { text, files, agents, skills } = event.prompt;
			event.metadata = { ...event.metadata, "pi-opencode-session-sync": {
				id: event.messageID, text, hasAttachments: !!(files?.length || agents?.length || skills?.length),
				writer: event.messageID.startsWith("msg_pi_") && event.metadata?.["pi.sync.writer"] === true,
			} };
			event.delivery = "queue";
		});
		await ctx.session.hook("context", (event) => {
			if (!isPiSession(event.sessionID)) return;
			for (const tool of Object.keys(event.tools)) delete event.tools[tool];
			const message = event.messages.findLast((entry) => entry.role === "user");
			pending.delete(event.sessionID);
			const input = message?.metadata?.["pi-opencode-session-sync"] ?? message?.metadata?.["pi.session-sync"] ?? message?.metadata?.["pi.live-bridge"];
			if (input) pending.set(event.sessionID, input);
		});
		await ctx.session.hook("title", (event) => {
			if (!isPiSession(event.sessionID)) return;
			event.result = "Pi session";
		});
		await ctx.session.hook("compaction", (event) => {
			if (!isPiSession(event.sessionID)) return;
			event.result = { summary: "Conversation context is maintained by the live Pi session." };
		});
		await ctx.session.hook("retry", (event) => {
			if (!isPiSession(event.sessionID)) return;
			event.decision = { retry: false };
		});
		await ctx.session.hook("http.request", async (event) => {
			// Pi sessions now run on a real provider from the plugin registry, so
			// no dummy baseURL/pi-session-sync provider is registered. Routing is
			// keyed solely on the ses_pi_* session id: only those requests are
			// rewritten to the loopback Pi server; all others pass through.
			if (!isPiSession(event.sessionID)) return;
			if (event.kind !== "primary") throw new Error("This Pi session-sync only handles chat turns.");
			const target = await route(event.sessionID);
			const message = pending.get(event.sessionID);
			pending.delete(event.sessionID);
			if (!message || !/^msg_[A-Za-z0-9_-]{1,150}$/.test(message.id) || typeof message.text !== "string" || !message.text.trim()) throw new Error("No text prompt to send to Pi.");
			if (message.hasAttachments) throw new Error("Pi session-sync currently accepts plain text only.");
			const body = {
				id: message.id, text: message.text, writer: message.writer === true,
				provider: event.model.providerID === "openai" ? "openai-codex" : event.model.providerID, modelId: event.model.id,
			};
			const def = await providerDef(event.model.providerID, event.model.id);
			if (def) body.providerDef = def;
			event.request = new Request(`http://127.0.0.1:${target.port}/v1/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${target.token}`, "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: event.request.signal,
				redirect: "error",
			});
		});
		return () => {};
	},
});
