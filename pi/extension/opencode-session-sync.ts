import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);
// All plugin-owned files live under one home: $XDG_DATA_HOME/pi-opencode-session-sync
// (fallback ~/.local/share/...), overridable with $PI_OPENCODE_HOME. Host files
// (Pi models.json/auth.json, opencode.jsonc) are edited in place.
const pluginHome = process.env.PI_OPENCODE_HOME
	? process.env.PI_OPENCODE_HOME.replace(/^~\//, homedir() + "/")
	: join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "pi-opencode-session-sync");
const stateDir = join(pluginHome, "state");
const claimType = "opencode-bridge:received-v1";
const originType = "opencode-bridge:phone-v2";
const mapType = "opencode-bridge:sync-v2";
const seedKey = "pi.live-bridge.seed";
const maxRequest = 64 * 1024;
const registryFile = join(pluginHome, "models.json");
type NativeModel = { providerID: string; id: string };
type PiModelKey = { provider: string; id: string };
type Json = Record<string, unknown>;
type Registry = Json & { providers: Record<string, Json> };
type ProviderConfig = Parameters<ExtensionContext["modelRegistry"]["registerProvider"]>[1];
const providerFields = ["baseUrl", "api", "apiKey", "authHeader", "compat", "name", "headers", "models", "modelOverrides"];

function object(value: unknown): value is Json {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

let legacyMigrated = false;
async function migrateLegacyHome(): Promise<void> {
	if (legacyMigrated) return; legacyMigrated = true;
	const move = async (from: string, to: string) => {
		try { if ((await stat(to)).isFile()) return; } catch { /* absent: migrate */ }
		try { await mkdir(join(to, ".."), { recursive: true, mode: 0o700 }); await copyFile(from, to); await unlink(from); }
		catch { /* old location gone / unreadable: start fresh */ }
	};
	const legacyState = join(homedir(), ".pi", "opencode-bridge");
	if (legacyState !== stateDir) {
		await move(join(legacyState, "oauth-sync.json"), join(stateDir, "oauth-sync.json"));
		for (const name of ["pi-models.json", "opencode.jsonc"]) {
			try { await mkdir(join(catalogBackupDir, ".."), { recursive: true, mode: 0o700 }); await copyFile(join(legacyState, "catalog-backup", name), join(catalogBackupDir, name)); await unlink(join(legacyState, "catalog-backup", name)); } catch { /* none */ }
		}
	}
}

async function readRegistry(path: string): Promise<Registry> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		if (!object(value) || !object(value.providers) || !Object.values(value.providers).every(object)) throw new Error("Invalid registry");
		return value as Registry;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { providers: {} };
		throw new Error("Could not read the model registry. Check its JSON and permissions.");
	}
}

async function atomicJson(path: string, document: Json): Promise<void> {
	const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
	try {
		await writeFile(tmp, JSON.stringify(document, null, 2) + "\n", { mode: 0o600, flag: "wx" });
		await rename(tmp, path);
	} finally { await unlink(tmp).catch(() => {}); }
}

async function withRegistry<T>(action: (registry: Registry) => Promise<T>): Promise<T> {
	await mkdir(join(registryFile, ".."), { recursive: true, mode: 0o700 });
	const lockPath = `${registryFile}.lock`;
	for (let attempt = 0; ; attempt++) {
		try {
			const lock = await open(lockPath, "wx", 0o600);
			try { return await action(await readRegistry(registryFile)); }
			finally { await lock.close(); await unlink(lockPath); }
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 20) throw error;
			await delay(75);
		}
	}
}

function piProvider(entry: Json): Json {
	const result = Object.fromEntries(providerFields.filter((key) => Object.hasOwn(entry, key)).map((key) => [key, entry[key]]));
	if (object(result.apiKey) && typeof result.apiKey.env === "string" && /^[A-Za-z_]\w*$/.test(result.apiKey.env)) result.apiKey = `$${result.apiKey.env}`;
	if (Array.isArray(result.models)) result.models = result.models.map((value) => {
		if (!object(value)) return value;
		const { piExtra, wireId, body, variants, ...fields } = value;
		return { ...(object(piExtra) ? piExtra : {}), ...fields };
	});
	return result;
}

function registered(registry: Registry, model: PiModelKey): boolean {
	const models = Object.hasOwn(registry.providers, model.provider) && registry.providers[model.provider].models;
	return Array.isArray(models) && models.some((item) => object(item) && item.id === model.id);
}

// Pi's built-in Codex provider is OpenCode's "openai" integration.
function nativeModel(model: PiModelKey): NativeModel {
	return { providerID: model.provider === "openai-codex" ? "openai" : model.provider, id: model.id };
}

const catalogBackupDir = join(stateDir, "catalog-backup");

// Takeover: on first use, preserve Pi's previous models.json verbatim, then
// switch Pi to the plugin registry only (previous providers stay backed up,
// unused). tools/manage-catalogs.py --restore puts the original back.
async function backupPiCatalog(path: string): Promise<void> {
	const backup = join(catalogBackupDir, "pi-models.json");
	try {
		await mkdir(catalogBackupDir, { recursive: true, mode: 0o700 });
		await link(path, backup); // wx: only the first takeover snapshots
	} catch { /* already snapshotted, or no previous catalog */ }
}

async function writePiModels(registry: Registry): Promise<void> {
	if (!Object.keys(registry.providers).length) return;
	const path = join(getAgentDir(), "models.json");
	await backupPiCatalog(path);
	const existing = await readRegistry(path);
	const overrides = Object.fromEntries(Object.entries(registry.providers).filter(([, entry]) => entry.opencodeOnly !== true).map(([name, entry]) => [name, piProvider(entry)]));
	const next = { ...existing, providers: overrides }; // registry only; previous providers are in the backup
	if (JSON.stringify(next) !== JSON.stringify(existing)) await atomicJson(path, next);
}

async function loadSharedModels(ctx: ExtensionContext): Promise<Registry> {
	await migrateLegacyHome();
	const registry = await withRegistry(async (registry) => { await writePiModels(registry); return registry; });
	await ctx.modelRegistry.refresh();
	return registry;
}

function newProvider(definition: Json): Json | undefined {
	if (typeof definition.baseUrl !== "string" || typeof definition.api !== "string" || typeof definition.apiKey !== "string" || !definition.apiKey || /[$!]/.test(definition.apiKey)) return;
	if (!['openai-completions', 'openai-responses', 'anthropic-messages'].includes(definition.api)) return;
	const url = new URL(definition.baseUrl);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
	return { baseUrl: definition.baseUrl, api: definition.api, apiKey: definition.apiKey,
		...(typeof definition.authHeader === "boolean" ? { authHeader: definition.authHeader } : {}),
		...(object(definition.compat) ? { compat: definition.compat } : {}) }; 
}

async function findPhoneModel(ctx: ExtensionContext, key: PiModelKey, definition?: Json) {
	const found = ctx.modelRegistry.find(key.provider, key.id);
	if (found) return found;
	if (!definition) return;
	await withRegistry(async (registry) => {
		if (registered(registry, key)) { await writePiModels(registry); return; }
		const local = await readRegistry(join(getAgentDir(), "models.json"));
		const existing = Object.hasOwn(registry.providers, key.provider) ? registry.providers[key.provider]
			: Object.hasOwn(local.providers, key.provider) ? local.providers[key.provider] : undefined;
		const source = existing ?? newProvider(definition);
		if (!source) throw new Error("Missing provider definition");
		const supplied = Array.isArray(definition.models) ? definition.models.find((m) => object(m) && m.id === key.id) : undefined;
		const detail = object(definition.model) ? definition.model : object(supplied) ? supplied : definition;
		const { contextWindow, maxTokens } = detail;
		if (typeof contextWindow !== "number" || typeof maxTokens !== "number" || !Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > contextWindow) throw new Error("Invalid model limits");
		const model = { id: key.id, name: typeof detail.name === "string" && detail.name ? detail.name : key.id,
			...(typeof detail.wireId === "string" ? { wireId: detail.wireId } : {}),
			contextWindow, maxTokens, reasoning: detail.reasoning === true,
			input: Array.isArray(detail.input) && detail.input.includes("image") ? ["text", "image"] : ["text"],
			cost: object(detail.cost) ? detail.cost : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			...(object(detail.compat) ? { compat: detail.compat } : {}),
			...(object(detail.thinkingLevelMap) ? { thinkingLevelMap: detail.thinkingLevelMap } : {}),
			...(object(detail.samplingParams) ? { samplingParams: detail.samplingParams } : {}) };
		const models = [...(Array.isArray(source.models) ? source.models : []), model];
		const next = { ...registry, providers: { ...registry.providers, [key.provider]: { ...source, models } } };
		const prior = ctx.modelRegistry.getRegisteredProviderConfig(key.provider);
		const { compat, modelOverrides, ...config } = piProvider(next.providers[key.provider]);
		try {
			ctx.modelRegistry.registerProvider(key.provider, config as ProviderConfig);
			await atomicJson(registryFile, next);
			await writePiModels(next);
		} finally {
			// Keep the durable models.json layer authoritative after validating registration.
			if (prior) ctx.modelRegistry.registerProvider(key.provider, prior);
			else ctx.modelRegistry.unregisterProvider(key.provider);
		}
	});
	await ctx.modelRegistry.refresh();
	return ctx.modelRegistry.find(key.provider, key.id);
}

class AlreadyPublished extends Error {}

type Answer = { text: string; error?: true };
type Turn = {
	id: string;
	prompt: string;
	started: boolean;
	model: string;
	modelNotice?: string;
	response: ServerResponse;
	ping: ReturnType<typeof setInterval>;
	admission: ReturnType<typeof setTimeout>;
};
type Publication = {
	id: string;
	file: string;
	server: Server;
	token: string;
	context: ExtensionContext;
	claimed: Set<string>;
	completed: Map<string, Answer>;
	controller: AbortController;
	selecting?: boolean;
	modelUpdate?: Promise<void>;
	mapping: Map<string, string>;
	writer?: { id: string; prompt: string; answer: string };
	sync?: Promise<void>;
	pending?: SyncTurn[];
	turn?: Turn;
};

function fail(res: ServerResponse, status: number, message: string): void {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify({ error: { message } }));
}

function stream(res: ServerResponse): void {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
	res.flushHeaders();
}

function sendAnswer(res: ServerResponse, id: string, answer: Answer, modelId: string): void {
	if (res.destroyed || res.writableEnded) return;
	if (answer.error) {
		res.end(`data: ${JSON.stringify({ error: { message: answer.text, type: "pi_session_sync_error" } })}\n\ndata: [DONE]\n\n`);
		return;
	}
	const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
		id: `pi-${id}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: modelId,
		choices: [{ index: 0, delta, finish_reason }],
	})}\n\n`;
	res.end(chunk({ role: "assistant", content: answer.text }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
}

function finish(publication: Publication, turn: Turn, answer: Answer): void {
	if (publication.turn !== turn) return;
	publication.turn = undefined;
	clearInterval(turn.ping);
	clearTimeout(turn.admission);
	publication.completed.set(turn.id, answer);
	if (publication.completed.size > 16) {
		const oldest = publication.completed.keys().next().value;
		if (oldest) publication.completed.delete(oldest);
	}
	sendAnswer(turn.response, turn.id, answer, turn.model);
}

function authenticated(req: IncomingMessage, token: string): boolean {
	const prefix = "Bearer ";
	const authorization = req.headers.authorization;
	if (!authorization?.startsWith(prefix)) return false;
	const supplied = Buffer.from(authorization.slice(prefix.length), "utf8");
	const expected = Buffer.from(token, "utf8");
	return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readPrompt(req: IncomingMessage): Promise<{ id: string; text: string; writer: boolean; model?: PiModelKey; definition?: Json }> {
	let size = 0;
	const buffers: Buffer[] = [];
	for await (const chunk of req) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.length;
		if (size > maxRequest) throw new Error("Prompt exceeds the session-sync limit");
		buffers.push(bytes);
	}
	const value = JSON.parse(Buffer.concat(buffers).toString("utf8"));
	if (typeof value?.id !== "string" || !/^msg_[A-Za-z0-9_-]{1,150}$/.test(value.id) || typeof value.text !== "string" || !value.text.trim()) {
		throw new Error("Invalid prompt");
	}
	const model = typeof value.provider === "string" && /^[\w.-]{1,150}$/.test(value.provider) && !["__proto__", "constructor", "prototype"].includes(value.provider)
		&& typeof value.modelId === "string" && value.modelId.trim() && value.modelId.length <= 1024 && !/[\x00-\x1f]/.test(value.modelId)
		? { provider: value.provider, id: value.modelId } : undefined;
	const definition = value.providerDef ?? value.providerConfig;
	return { id: value.id, text: value.text, writer: value.writer === true, model, definition: object(definition) ? definition : undefined };
}

type Route = { version: number; id: string; port: number; token: string; pid: number; phase: "seeding" | "live" };

async function claimFile(file: string, route: Route): Promise<void> {
	await mkdir(stateDir, { recursive: true, mode: 0o700 });
	const state = await lstat(stateDir);
	if (!state.isDirectory() || state.uid !== process.getuid?.() || state.mode & 0o077) throw new Error("Session-sync route directory is not private");
	const temporary = `${file}.${route.token.slice(0, 16)}.tmp`;
	await writeFile(temporary, JSON.stringify(route), { mode: 0o600, flag: "wx" });
	try {
		try {
			await link(temporary, file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const prior = JSON.parse(await readFile(file, "utf8"));
			if (!Number.isInteger(prior?.pid) || prior.pid < 1) throw new Error("Invalid existing session-sync route");
			try {
				process.kill(prior.pid, 0);
				throw new AlreadyPublished();
			} catch (check) {
				if ((check as NodeJS.ErrnoException).code !== "ESRCH") throw check;
			}
			// A dead publisher cannot serve this route. Only replace the same file we inspected.
			if ((await readFile(file, "utf8")) !== JSON.stringify(prior)) throw new Error("The session-sync route changed; retry publishing");
			await unlink(file);
			await link(temporary, file);
		}
	} finally {
		await unlink(temporary).catch(() => {});
	}
}

async function close(publication: Publication): Promise<void> {
	publication.controller.abort();
	if (publication.turn) finish(publication, publication.turn, { text: "Pi stopped sharing this session.", error: true });
	publication.server.close();
	try {
		const route = JSON.parse(await readFile(publication.file, "utf8"));
		if (route.token === publication.token) await unlink(publication.file);
	} catch { /* Missing routes are already closed. */ }
	await publication.sync;
}

const zeros = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const permissions = [{ action: "*", resource: "*", effect: "deny" }];
type NativeMessage = { id: string; type: string; text?: string; content?: { type: string; text?: string }[]; time: { created: number; completed?: number } };
type NativeInfo = {
	id: string; projectID: string; title: string; parentID?: string; location: { directory: string };
	time: { created: number; updated: number; busy?: number; idle?: number }; model?: NativeModel;
	metadata?: Record<string, unknown>; [key: string]: unknown;
};
type Snapshot = { info: NativeInfo; messages: NativeMessage[] };
type PiText = { entry: string; role: "user" | "assistant"; text: string; timestamp: number };
type SyncTurn = { user: PiText; reply?: PiText; phone?: string };

function commandArgs(): string[] {
	const server = process.env.PI_OPENCODE_SERVER;
	if (!server) return [];
	const url = new URL(server);
	if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
		throw new Error("PI_OPENCODE_SERVER must be a loopback HTTP URL");
	}
	return ["--server", url.origin];
}

async function api<T>(ctx: ExtensionContext, signal: AbortSignal, method: string, path: string, body?: unknown, allowMissing = false): Promise<T | undefined> {
	const args = ["api", ...commandArgs(), method, path];
	if (body !== undefined) args.push("--data", JSON.stringify(body));
	try {
		const { stdout } = await run("opencode", args, { cwd: ctx.cwd, signal, timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
		if (!stdout.trim()) return undefined;
		const parsed = JSON.parse(stdout);
		return (parsed.data ?? parsed) as T;
	} catch (error) {
		const cli = error as { stderr?: string; stdout?: string };
		if (allowMissing && /^HTTP 404\b/m.test(cli.stderr ?? "")) {
			try {
				if (JSON.parse(cli.stdout ?? "")._tag === "SessionNotFoundError") return undefined;
			} catch { /* A generic 404 isn't proof that the session is missing. */ }
		}
		throw new Error("OpenCode did not accept the sync request. Check that its service and Pi session-sync plugin are available.");
	}
}

function exportSession(pub: Publication, signal = pub.controller.signal): Promise<Snapshot | undefined> {
	return api<Snapshot>(pub.context, signal, "GET", `/api/experimental/session/${pub.id}/export`, undefined, true);
}

async function checkPlugin(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	const query = new URLSearchParams({ "location[directory]": ctx.cwd });
	const plugins = await api<{ id: string; state?: { status?: string } }[]>(ctx, signal, "GET", `/api/plugin?${query}`);
	if (!plugins?.some((plugin) => (plugin.id === "pi-opencode-session-sync" || plugin.id === "pi.session-sync" || plugin.id === "pi.live-bridge") && plugin.state?.status === "active")) {
		throw new Error("The OpenCode session routing plugin is not active.");
	}
}

// OpenCode 2.7 stores credentials in its SQLite DB, not auth.json (the legacy
// file is only imported during the one-time DB migration). So sync Pi's Codex
// OAuth login by importing it as an OpenCode credential via `opencode auth
// import` - the supported path. Only a strictly newer Pi expiry replaces an
// existing OpenCode credential; equal/newer on the OpenCode side is de-duped.
// Provenance (state/oauth-sync.json) records every imported credential id so
// uninstall can log out only what session-sync created.
const oauthRecordFile = join(stateDir, "oauth-sync.json");

async function syncOAuthAuth(): Promise<void> {
	try {
		const piAuth = JSON.parse(await readFile(join(getAgentDir(), "auth.json"), "utf8")) as Json;
		const entry = piAuth["openai-codex"];
		if (!object(entry) || entry.type !== "oauth" || typeof entry.access !== "string" || !entry.access
			|| typeof entry.refresh !== "string" || !entry.refresh || typeof entry.expires !== "number") return;
		try {
			const { stdout } = await run("opencode", ["auth", "export", "openai"], { timeout: 10_000, maxBuffer: 128_000 });
			const existing = JSON.parse(stdout) as unknown[];
			if (Array.isArray(existing) && existing.some((e) => object(e) && object(e.value) && typeof e.value.expires === "number" && e.value.expires >= entry.expires)) return;
		} catch { /* no exportable credential yet: import below */ }
		const id = `cred_pi_sync_openai_${entry.expires}`;
		const payload = [{ id, integrationID: "openai", label: "pi-sync", active: true,
			value: { type: "oauth", methodID: "chatgpt-token-sharing", refresh: entry.refresh, access: entry.access, expires: entry.expires,
				...(typeof entry.accountId === "string" ? { metadata: { accountId: entry.accountId } } : {}) } }];
		const dir = await mkdtemp(join(tmpdir(), "pi-opencode-auth-"));
		try {
			const file = join(dir, "credentials.json");
			await writeFile(file, JSON.stringify(payload), { mode: 0o600 });
			await run("opencode", ["auth", "import", file], { timeout: 15_000, maxBuffer: 16_000 });
		} finally { await rm(dir, { recursive: true, force: true }); }
		let record: Json = {};
		try { const parsed = JSON.parse(await readFile(oauthRecordFile, "utf8")); if (object(parsed)) record = parsed; } catch { /* first import */ }
		const prior = object(record["openai-codex"]) ? record["openai-codex"] as Json : {};
		const ids = Array.isArray(prior.createdIds) ? [...prior.createdIds as string[]] : [];
		if (!ids.includes(id)) ids.push(id);
		record["openai-codex"] = { createdIds: ids, expires: entry.expires };
		await mkdir(stateDir, { recursive: true, mode: 0o700 });
		await atomicJson(oauthRecordFile, record);
	} catch { /* publish continues; the model gate reports if OpenCode still lacks it */ }
}

async function checkModel(ctx: ExtensionContext, model: NativeModel, signal: AbortSignal): Promise<void> {
	const query = new URLSearchParams({ "location[directory]": ctx.cwd });
	for (let i = 0; i < 6; i++) {
		if (i) await delay(350, undefined, { signal });
		const list = await api<NativeModel[]>(ctx, signal, "GET", `/api/model?${query}`);
		if (list?.some((item) => item.providerID === model.providerID && item.id === model.id)) return;
	}
	throw new Error("OpenCode does not list the shared model yet. Check its shared-model generator.");
}

async function importSession(ctx: ExtensionContext, snapshot: Snapshot, signal?: AbortSignal): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "pi-opencode-import-"));
	try {
		const file = join(directory, "session.json");
		await writeFile(file, JSON.stringify(snapshot), { mode: 0o600 });
		try {
			await run("opencode", ["session", "import", ...commandArgs(), "--directory", ctx.cwd, file], { cwd: ctx.cwd, signal, timeout: 20_000, maxBuffer: 128_000 });
		} catch { throw new Error("OpenCode could not import the Pi transcript."); }
	} finally { await rm(directory, { recursive: true, force: true }); }
}

function textPhase(block: { textSignature?: string }): string | undefined {
	if (!block.textSignature?.startsWith("{")) return;
	try {
		const signature = JSON.parse(block.textSignature);
		if (signature.v === 1 && typeof signature.id === "string") return signature.phase;
	} catch { /* Unphased or legacy text signatures. */ }
}

function piText(entry: SessionEntry, finalOnly = false): PiText | undefined {
	if (entry.type !== "message") return;
	const message = entry.message;
	if (message.role !== "user" && message.role !== "assistant") return;
	if (finalOnly && message.role === "assistant" && (
		(message.stopReason !== "stop" && message.stopReason !== "length") || message.content.some((part) => part.type === "toolCall")
	)) return;
	let text: string;
	if (typeof message.content === "string") text = message.content;
	else {
		const parts = message.content.filter((part) => part.type === "text");
		const final = finalOnly && message.role === "assistant" ? parts.filter((part) => textPhase(part) === "final_answer") : [];
		text = (final.length ? final : finalOnly && message.role === "assistant" ? parts.filter((part) => textPhase(part) !== "commentary") : parts)
			.map((part) => part.text).join("\n");
	}
	if (!text.trim()) return;
	const timestamp = Number.isFinite(message.timestamp) ? message.timestamp : Date.parse(entry.timestamp);
	if (!Number.isFinite(timestamp)) return;
	return { entry: entry.id, role: message.role, text, timestamp };
}

function nativeId(session: string, entry: string): string {
	return `msg_pi_${createHash("sha256").update(`${session}:${entry}`).digest("hex").slice(0, 32)}`;
}

function nativeText(message: NativeMessage): string {
	return message.type === "user" ? message.text ?? "" : message.content?.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n") ?? "";
}

function convert(session: string, message: PiText, model: NativeModel): NativeMessage {
	const common = { id: nativeId(session, message.entry), type: message.role, metadata: { "pi.sync.entry": message.entry } };
	const created = message.timestamp;
	if (message.role === "user") return { ...common, text: message.text, time: { created } };
	const result = { ...common, agent: "build", model, content: [{ type: "text", text: message.text }], finish: "stop",
		time: { created, firstToken: created, streamed: created, completed: created }, tokens: zeros, cost: 0 };
	return result;
}

function validateNative(pub: Publication, info: NativeInfo): void {
	// OpenCode may replace the selected model when the session-sync catalogue is offline.
	if (info.id !== pub.id || (info.metadata?.["pi-opencode-session-sync"] !== 1 && info.metadata?.["pi.session-sync"] !== 1 && info.metadata?.["pi.live-bridge"] !== 1)) {
		throw new Error("The native session is not owned by Pi session-sync. It was not changed.");
	}
}

async function seed(pub: Publication, model: NativeModel | undefined, signal: AbortSignal): Promise<Snapshot> {
	const { context: ctx, id } = pub;
	const snapshot = await exportSession(pub, signal);
	if (snapshot) {
		validateNative(pub, snapshot.info);
		if (snapshot.info.metadata?.[seedKey] === 2) return snapshot;
	}
	if (!model) throw new Error(`Pi model ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(none selected)"} is marked piOnly in the shared registry, so OpenCode cannot route it. Select another model with /model and send another message.`);
	const branch = ctx.sessionManager.getBranch();
	const groups = turnGroups(pub, branch);
	if (!ctx.isIdle()) groups.pop();
	const history = groups.flatMap(({ user, reply }) => reply ? [user, reply] : [user]);
	const backupFile = join(stateDir, `${id}.before-sync.json`);
	let backup = snapshot;
	if (!backup) {
		try { backup = JSON.parse(await readFile(backupFile, "utf8")) as Snapshot; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	if (backup) {
		validateNative(pub, backup.info);
		// Recognize legacy drafts for the backup safety check, but never import them.
		const original = branch.flatMap((entry) => { const text = piText(entry); return text ? [text] : []; });
		let cursor = 0;
		for (const message of backup.messages) {
			if (message.type !== "user" && message.type !== "assistant") continue;
			const text = nativeText(message).trim();
			if (!text) continue;
			const match = original.findIndex((entry, i) => i >= cursor && entry.role === message.type && entry.text.trim() === text);
			if (match < 0) throw new Error("OpenCode has text not found in the Pi transcript. The native session was not replaced.");
			cursor = match + 1;
		}
	}
	const created = history[0]?.timestamp ?? Date.parse(ctx.sessionManager.getHeader()?.timestamp ?? "");
	const time = Number.isFinite(created) ? created : Date.now();
	const info: NativeInfo = {
		...backup?.info, id, projectID: backup?.info.projectID ?? "pi", title: backup?.info.title ?? `[Pi] ${ctx.sessionManager.getSessionName() || basename(ctx.cwd) || "Session"}`,
		location: { directory: ctx.cwd }, model, metadata: { ...backup?.info.metadata, "pi-opencode-session-sync": 1, "pi.session-sync": 1, "pi.live-bridge": 1, [seedKey]: 2 },
		time: { created: time, updated: history.at(-1)?.timestamp ?? time }, permissions, cost: 0, tokens: zeros,
	};
	if (snapshot) {
		const children = await api<NativeInfo[]>(ctx, signal, "GET", `/api/session?parentID=${id}&limit=1`);
		if (!children || children.length || snapshot.info.parentID || (snapshot.info.time.busy ?? 0) > (snapshot.info.time.idle ?? 0)) {
			throw new Error("The existing OpenCode session is active or has child sessions. It was not replaced.");
		}
		try { await writeFile(backupFile, JSON.stringify(snapshot), { mode: 0o600, flag: "wx" }); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const prior = JSON.parse(await readFile(backupFile, "utf8")) as Snapshot;
			if (JSON.stringify(prior.messages) !== JSON.stringify(snapshot.messages)) {
				const current = `${backupFile}.${randomBytes(8).toString("hex")}`;
				try {
					await writeFile(current, JSON.stringify(snapshot), { mode: 0o600, flag: "wx" });
					await rename(current, backupFile);
				} finally { await unlink(current).catch(() => {}); }
			}
		}
	}
	try {
		if (snapshot) await api(ctx, signal, "DELETE", `/api/session/${id}`);
		// Once deletion is requested, finish the import or restore the backup even if Pi reloads.
		await importSession(ctx, { info, messages: history.map((message) => convert(id, message, model)) }, snapshot ? undefined : signal);
	} catch (error) {
		if (backup) {
			try {
				const present = await exportSession(pub, new AbortController().signal);
				if (!present) await importSession(ctx, backup);
			} catch { throw new Error(`OpenCode migration failed; the original transcript backup is at ${backupFile}.`); }
		}
		throw error;
	}
	const imported = await exportSession(pub, signal);
	if (!imported || imported.info.metadata?.[seedKey] !== 2) throw new Error("The imported OpenCode transcript could not be verified.");
	return imported;
}

function phoneDigest(text: string): string {
	return createHash("sha256").update(text.trim()).digest("hex");
}

function turnGroups(pub: Publication, branch = pub.context.sessionManager.getBranch()): SyncTurn[] {
	const groups: SyncTurn[] = [];
	let group: SyncTurn | undefined;
	let origin: { id: string; digest: string } | undefined;
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === originType && entry.data && typeof entry.data === "object") {
			const data = entry.data as { session?: unknown; message?: unknown; digest?: unknown };
			if (data.session === pub.id && typeof data.message === "string" && typeof data.digest === "string") origin = { id: data.message, digest: data.digest };
			continue;
		}
		if (entry.type !== "message") continue;
		if (entry.message.role === "user") {
			const text = piText(entry);
			group = text ? { user: text, phone: origin?.digest === phoneDigest(text.text) ? origin.id : undefined } : undefined;
			origin = undefined;
			if (group) groups.push(group);
		} else if (group && entry.message.role === "assistant") {
			// Only the last assistant entry can be final. A later tool call or
			// failed attempt supersedes any earlier draft in this user turn.
			group.reply = piText(entry, true);
		}
	}
	return groups;
}

function followingReply(messages: NativeMessage[], user: string, text: string): NativeMessage | undefined {
	let seen = false;
	for (const message of messages) {
		if (message.type === "user") {
			if (seen) return;
			seen = message.id === user;
		} else if (seen && message.type === "assistant" && message.time.completed !== undefined && nativeText(message).trim() === text.trim()) {
			return message;
		}
	}
}

export default function (pi: ExtensionAPI): void {
	let live: Publication | undefined;
	let updateChecked = false;

	// Best-effort upstream check on session_start only: resolve this file's
	// realpath through the install.sh symlink to find the repo, compare the
	// local VERSION against origin/main:VERSION, notify once per session if
	// newer. Never blocks startup, never pulls, never throws.
	async function checkForUpdate(ctx: ExtensionContext): Promise<void> {
		if (updateChecked) return;
		updateChecked = true;
		try {
			const self = realpath(fileURLToPath(import.meta.url)).catch(() => undefined);
			const resolved = await self;
			if (!resolved || !resolved.includes(`${join("pi", "extension")}/`)) return;
			const repo = join(resolved, "..", ".."); // package root in both git and npm layouts
			const git = (args: string[]) => run("git", ["-C", repo, ...args], { timeout: 8000 }).then((r) => r.stdout.trim());
			const inGit = await git(["rev-parse", "--is-inside-work-tree"]).then((r) => r === "true").catch(() => false);
			if (!inGit) {
				// Package install (e.g. ~/.pi/agent/npm/node_modules/...): no git
				// checkout to compare. Package managers handle freshness, so just
				// point at their update commands.
				ctx.ui.notify("pi-opencode-session-sync is installed as a package. Update with: pi update --extensions  and  opencode plugin update", "info");
				return;
			}
			await git(["fetch", "--quiet", "origin", "main"]); // ref-only fetch; --dry-run would not update origin/main
			const [local, remote] = await Promise.all([git(["show", "HEAD:VERSION"]), git(["show", "origin/main:VERSION"])]);
			const parse = (v: string) => v.split(".").slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
			const [a, b] = [parse(local), parse(remote)];
			if (b.some((n, i) => n > a[i] && b.slice(0, i).every((m, j) => m === a[j]))) {
				ctx.ui.notify(`pi-opencode-session-sync ${remote} available (local ${local}). Update with: cd ${repo} && ./install.sh --update`, "info");
			}
		} catch { /* no repo / no remote / offline / not a symlink: skip silently */ }
	}
	let publishing: { controller: AbortController; done: Promise<void> } | undefined;

	function record(pub: Publication, pairs: Array<[string, string]>): void {
		const changed = pairs.filter(([entry, native]) => pub.mapping.get(entry) !== native);
		if (!changed.length || pub.controller.signal.aborted) return;
		pi.appendEntry(mapType, { session: pub.id, pairs: changed });
		for (const [entry, native] of changed) pub.mapping.set(entry, native);
	}

	function recordSeed(pub: Publication, snapshot: Snapshot): void {
		const ids = new Set(snapshot.messages.map((message) => message.id));
		const pairs: Array<[string, string]> = [];
		for (const entry of pub.context.sessionManager.getBranch()) {
			if (!piText(entry)) continue;
			const id = nativeId(pub.id, entry.id);
			if (ids.has(id)) pairs.push([entry.id, id]);
		}
		record(pub, pairs);
	}

	async function synchronize(pub: Publication, settled: SyncTurn[]): Promise<void> {
		const groups = settled.filter(({ user, reply, phone }) => (reply || phone) && (!pub.mapping.has(user.entry) || (reply && !pub.mapping.has(reply.entry))));
		if (!groups.length) return;
		const signal = pub.controller.signal;
		let snapshot = await exportSession(pub);
		if (!snapshot) throw new Error("The native OpenCode session is missing. Republish to restore it.");
		validateNative(pub, snapshot.info);
		recordSeed(pub, snapshot);
		let checkedWriter = false;
		for (const { user, reply, phone } of groups) {
			signal.throwIfAborted();
			if (pub.mapping.has(user.entry) && (!reply || pub.mapping.has(reply.entry))) continue;
			const userId = phone ?? nativeId(pub.id, user.entry);
			if (phone) {
				const nativeUser = snapshot.messages.find((message) => message.id === userId && message.type === "user");
				const nativeReply = reply && followingReply(snapshot.messages, userId, reply.text);
				if (nativeUser) record(pub, [[user.entry, userId]]);
				if (reply && nativeReply) record(pub, [[reply.entry, nativeReply.id]]);
				continue; // Phone-originated messages are already written by OpenCode.
			}
			if (!reply) continue;
			const prior = snapshot.messages.some((message) => message.id === userId);
			if (!prior) {
				// A real provider must never receive mirror prompts as live inference.
				if (!checkedWriter) {
					const model = snapshot.info.model;
					if (!model) throw new Error("OpenCode has no model selected. Terminal sync is paused.");
					await checkModel(pub.context, model, signal);
					await checkPlugin(pub.context, signal);
					checkedWriter = true;
				}
				pub.writer = { id: userId, prompt: user.text, answer: reply.text };
				try {
					await api(pub.context, signal, "POST", `/api/session/${pub.id}/prompt`, {
						id: userId, text: user.text, delivery: "queue", metadata: { "pi.sync.writer": true, "pi.sync.timestamp": user.timestamp },
					});
					await api(pub.context, signal, "POST", `/api/experimental/session/${pub.id}/wait`);
					const refreshed = await exportSession(pub);
					if (!refreshed) throw new Error("The native OpenCode session disappeared during sync.");
					snapshot = refreshed;
				} finally { pub.writer = undefined; }
			}
			const nativeUser = snapshot.messages.find((message) => message.id === userId && message.type === "user");
			const nativeReply = followingReply(snapshot.messages, userId, reply.text);
			if (!nativeUser || !nativeReply) throw new Error("An OpenCode mirror turn did not settle; its existing prompt will not be sent twice.");
			record(pub, [[user.entry, userId], [reply.entry, nativeReply.id]]);
		}
	}

	function scheduleSync(pub: Publication, settled?: SyncTurn[]): void {
		if (pub.controller.signal.aborted || (!settled && !pub.context.isIdle())) return;
		// Capture now. A queued async writer must never rescan a later in-flight run.
		pub.pending = settled ?? turnGroups(pub);
		if (pub.sync) return;
		pub.sync = (async () => {
			while (pub.pending && !pub.controller.signal.aborted) {
				const snapshot = pub.pending;
				pub.pending = undefined;
				try { await synchronize(pub, snapshot); }
				catch (error) {
					if (!pub.controller.signal.aborted) pub.context.ui.notify(error instanceof Error ? error.message : "OpenCode sync failed.", "warning");
					break;
				}
			}
		})().finally(() => { pub.sync = undefined; });
	}

	function mirrorModel(pub: Publication, selected: PiModelKey): void {
		const signal = pub.controller.signal;
		pub.modelUpdate = (pub.modelUpdate ?? Promise.resolve()).then(async () => {
			const registry = await readRegistry(registryFile);
			if (registered(registry, selected) && registry.providers[selected.provider].piOnly === true) return;
			const model = nativeModel(selected);
			await checkModel(pub.context, model, signal);
			await api(pub.context, signal, "POST", `/api/session/${pub.id}/model`, { model });
		}).catch(() => {
			if (!signal.aborted) pub.context.ui.notify("Could not update the OpenCode model picker.", "warning");
		});
	}

	async function handle(publication: Publication, req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (!authenticated(req, publication.token)) {
			fail(res, 404, "Not found");
			return;
		}
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			fail(res, 404, "Not found");
			return;
		}
		let input: Awaited<ReturnType<typeof readPrompt>>;
		try {
			input = await readPrompt(req);
		} catch {
			if (!res.destroyed) fail(res, 400, "Invalid or oversized Pi prompt");
			return;
		}
		if (live !== publication) return fail(res, 503, "Pi session is offline");
		if (input.writer) {
			const writer = publication.writer;
			if (!writer || writer.id !== input.id || writer.prompt !== input.text) return fail(res, 409, "No matching Pi mirror turn");
			stream(res);
			sendAnswer(res, input.id, { text: writer.answer }, input.model?.id ?? publication.context.model?.id ?? "");
			return;
		}
		const cached = publication.completed.get(input.id);
		if (cached) {
			stream(res);
			sendAnswer(res, input.id, cached, input.model?.id ?? publication.context.model?.id ?? "");
			return;
		}
		if (publication.turn || publication.selecting || !publication.context.isIdle() || publication.context.hasPendingMessages()) return fail(res, 409, "Pi is busy. Wait for the current turn to finish and try again.");
		if (publication.claimed.has(input.id)) return fail(res, 409, "This prompt was already delivered to Pi. Check its transcript before resending.");

		const ctx = publication.context;
		let modelNotice: string | undefined;
		if (input.model && (ctx.model?.provider !== input.model.provider || ctx.model.id !== input.model.id)) {
			publication.selecting = true;
			let switched = false;
			try {
				const selected = await findPhoneModel(ctx, input.model, input.definition);
				switched = !!selected && await pi.setModel(selected);
			} catch { /* Keep the current model and still handle the prompt. */ }
			finally { publication.selecting = false; }
			if (live !== publication) return fail(res, 503, "Pi session is offline");
			if (!switched) {
				modelNotice = `⚠️ ${input.model.provider}/${input.model.id} is unavailable in Pi — answering with ${ctx.model?.provider}/${ctx.model?.id} instead.`;
				ctx.ui.notify("The OpenCode model is unavailable in this Pi session; keeping the current model.", "warning");
			}
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return fail(res, 409, "Pi is busy. Try again when the current turn finishes.");
		}

		pi.appendEntry(claimType, { session: publication.id, message: input.id });
		publication.claimed.add(input.id);
		stream(res);
		const turn: Turn = {
			id: input.id, prompt: input.text.trim(), started: false, model: ctx.model?.id ?? "", modelNotice, response: res,
			ping: setInterval(() => { if (!res.destroyed) res.write(": waiting for Pi\n\n"); }, 10_000),
			admission: setTimeout(() => {
				if (!turn.started) finish(publication, turn, { text: "Pi did not start this prompt. Check the Pi terminal before resending.", error: true });
			}, 30_000),
		};
		publication.turn = turn;
		try {
			pi.sendUserMessage(input.text, { expandPromptTemplates: false });
		} catch {
			finish(publication, turn, { text: "Pi did not accept this prompt.", error: true });
		}
	}

	pi.on("model_select", ({ model }) => {
		// On a phone-originated selection OpenCode already has the requested model.
		if (live && !live.selecting) mirrorModel(live, model);
	});
	pi.on("before_agent_start", (event) => {
		const publication = live;
		const turn = publication?.turn;
		if (publication && turn && !turn.started && event.messageType === "user" && event.prompt.trim() === turn.prompt) {
			pi.appendEntry(originType, { session: publication.id, message: turn.id, digest: phoneDigest(event.prompt) });
			turn.started = true;
			clearTimeout(turn.admission);
		}
	});
	let lastAutoPublishAttempt = 0;
	pi.on("agent_settled", ({ aborted }, ctx) => {
		const publication = live;
		const turn = publication?.turn;
		// A fresh session has no file at session_start, so publish returned silently.
		// Retry once the first turn has settled: the session file is saved by then,
		// and startPublication seeds the full history (including that first turn).
		if (!publication && !publishing && Date.now() - lastAutoPublishAttempt > 30_000) {
			lastAutoPublishAttempt = Date.now();
			void publish(ctx);
			return;
		}
		if (!publication) return;
		const settled = turnGroups(publication);
		const last = settled.at(-1);
		if (aborted && last) last.reply = undefined;
		if (turn?.started) {
			const reply = settled.findLast((group) => group.phone === turn.id)?.reply;
			finish(publication, turn, aborted || !reply
				? { text: aborted ? "Pi interrupted this turn." : "Pi did not return a text reply. Check the Pi terminal.", error: true }
				: { text: turn.modelNotice ? `${turn.modelNotice}\n\n${reply.text}` : reply.text });
			// The native model runner writes its assistant response after the loopback reply.
			if (!aborted) void delay(350, undefined, { signal: publication.controller.signal }).then(() => scheduleSync(publication)).catch(() => {});
		}
		scheduleSync(publication, settled);
	});

	async function startPublication(ctx: ExtensionContext, sessionFile: string | undefined, manual: boolean, signal: AbortSignal): Promise<void> {
		let publication: Publication | undefined;
		try {
			const registry = await loadSharedModels(ctx);
			if (!sessionFile) {
				if (manual && !signal.aborted) ctx.ui.notify("Open a saved interactive Pi session before publishing.", "warning");
				return;
			}
			// Pi reserves a path even before a new session has written any messages.
			const saved = await stat(sessionFile).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return undefined;
			});
			if (!saved?.isFile()) {
				if (manual && !signal.aborted) ctx.ui.notify("Send a message to save this Pi session before publishing.", "warning");
				return;
			}
			signal.throwIfAborted();
			const id = `ses_pi_${createHash("sha256").update(ctx.sessionManager.getSessionId()).digest("hex").slice(0, 32)}`;
			const token = randomBytes(32).toString("hex");
			const file = join(stateDir, `${id}.json`);
			const claimed = new Set<string>();
			const mapping = new Map<string, string>();
			for (const entry of ctx.sessionManager.getEntries()) {
				if (entry.type !== "custom" || typeof entry.data !== "object" || !entry.data || !("session" in entry.data) || entry.data.session !== id) continue;
				if (entry.customType === claimType && "message" in entry.data && typeof entry.data.message === "string") claimed.add(entry.data.message);
				if (entry.customType === mapType && "pairs" in entry.data && Array.isArray(entry.data.pairs)) {
					for (const pair of entry.data.pairs) if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") mapping.set(pair[0], pair[1]);
				}
			}
			const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
				if (!publication) return fail(res, 503, "Pi session is offline");
				void handle(publication, req, res).catch(() => {
					if (!res.headersSent && !res.destroyed) fail(res, 500, "Pi could not accept the session-sync request");
					else if (!res.writableEnded) res.destroy();
				});
			});
			publication = { id, file, server, token, context: ctx, claimed, completed: new Map(), controller: new AbortController(), mapping };
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
			});
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Pi could not open a loopback listener");
			signal.throwIfAborted();
			const route: Route = { version: 1, id, port: address.port, token, pid: process.pid, phase: "seeding" };
			await claimFile(file, route);
			await checkPlugin(ctx, signal);
			// Any Pi model OpenCode lists is publishable (shared-registry models and
			// OpenCode-authenticated built-ins like openai-codex). Only piOnly
			// registry models are excluded: OpenCode cannot route them by design.
			const piOnly = ctx.model && registered(registry, ctx.model) && registry.providers[ctx.model.provider].piOnly === true;
			const model = ctx.model && !piOnly ? nativeModel(ctx.model) : undefined;
			if (model) {
				await syncOAuthAuth(); // import Pi's Codex login into OpenCode if newer
				try { await checkModel(ctx, model, signal); }
				catch {
					throw new Error(`OpenCode does not list ${model.providerID}/${model.id} yet. Log in to Codex in Pi (\`/login\`) and send another message - session-sync imports it into OpenCode.`);
				}
			}
			const snapshot = await seed(publication, model, signal);
			if (model && (snapshot.info.model?.providerID !== model.providerID || snapshot.info.model.id !== model.id)) {
				await api(ctx, signal, "POST", `/api/session/${id}/model`, { model });
			}
			signal.throwIfAborted();
			recordSeed(publication, snapshot);
			const next = `${file}.${token.slice(0, 16)}.live`;
			try {
				await writeFile(next, JSON.stringify({ ...route, phase: "live" }), { mode: 0o600, flag: "wx" });
				await rename(next, file);
			} finally { await unlink(next).catch(() => {}); }
			signal.throwIfAborted();
			live = publication;
			if (ctx.model && (ctx.model.provider !== model?.providerID || ctx.model.id !== model.id)) mirrorModel(publication, ctx.model);
			if (ctx.isIdle()) scheduleSync(publication);
			ctx.ui.notify(`Published to OpenCode as [Pi] ${ctx.sessionManager.getSessionName() || basename(ctx.cwd)}.`, "success");
		} catch (error) {
			if (publication) await close(publication);
			if (!signal.aborted && !(error instanceof AlreadyPublished)) {
				ctx.ui.notify(error instanceof Error ? error.message : "Could not publish Pi session.", "error");
			}
		}
	}

	async function publish(ctx: ExtensionContext, manual = false): Promise<void> {
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (ctx.mode !== "tui") {
			if (manual) ctx.ui.notify("Open a saved interactive Pi session before publishing.", "warning");
			return;
		}
		if (live) { if (manual) scheduleSync(live); return; }
		if (publishing) return;
		const controller = new AbortController();
		const done = startPublication(ctx, sessionFile, manual, controller.signal);
		publishing = { controller, done };
		try {
			await done;
		} finally {
			publishing = undefined;
		}
	}

	async function unpublish(): Promise<void> {
		const attempt = publishing;
		attempt?.controller.abort();
		const publication = live;
		live = undefined;
		if (publication) await close(publication);
		await attempt?.done;
	}
	pi.on("session_start", (_event, ctx) => { void publish(ctx); void checkForUpdate(ctx); });
	pi.on("session_shutdown", unpublish);
	pi.registerCommand("opencode-unpublish", {
		description: "Stop sharing this Pi session without deleting its OpenCode transcript",
		handler: async (_args, ctx) => {
			await unpublish();
			ctx.ui.notify("Pi session offline in OpenCode.", "info");
		},
	});
	pi.registerCommand("opencode-publish", {
		description: "Make this saved Pi session available on the paired OpenCode service",
		handler: (_args, ctx) => publish(ctx, true),
	});
}
