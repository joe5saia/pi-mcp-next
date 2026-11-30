/**
 * End-to-end harness: a real `pi` process in RPC mode, a scripted model behind an OpenAI-compatible
 * endpoint, and the local MCP test server. Nothing is mocked inside pi: tests see what the model is
 * sent (declared tools, tool results), what the user is shown (notifications, dialogs), and what the
 * MCP server received.
 *
 * `PI_MCP_E2E_TARGET=builtin` runs pi's own built-in MCP support instead of this extension, to check
 * that a test describes pi's behavior and not only ours. `PI_MCP_E2E_PI` names the `pi` to run
 * (default: the pinned package in node_modules).
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpTestServer } from "../server/mcp-server.mjs";

export { McpTestServer };

const root = fileURLToPath(new URL("../..", import.meta.url));
export const EXTENSION_PATH = join(root, "extension.ts");
export const TEST_SERVER_MAIN = join(root, "test/server/main.mjs");
export const BUS_PROBE_PATH = join(root, "test/e2e/fixtures/bus-probe.ts");
export const PROBE_PATH = join(root, "test/e2e/fixtures/probe.ts");
export const REGISTER_SERVER_PATH = join(root, "test/e2e/fixtures/register-server.ts");
/** `extension`: this package. `builtin`: the MCP support of the `pi` under test. */
export const TARGET: "extension" | "builtin" = process.env.PI_MCP_E2E_TARGET === "builtin" ? "builtin" : "extension";
/**
 * Whether the MCP support under test speaks MCP 2026-07-28. This extension does; of pi's built-in
 * support, releases after 1.7.0 do (set `PI_MCP_E2E_STATELESS=1` when testing one).
 */
export const SPEAKS_STATELESS = TARGET === "extension" || process.env.PI_MCP_E2E_STATELESS === "1";
const PI_COMMAND = process.env.PI_MCP_E2E_PI
	? process.env.PI_MCP_E2E_PI.split(" ")
	: [process.execPath, join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js")];
const DEFAULT_TIMEOUT_MS = 15_000;

type Json = Record<string, any>;

// --- the scripted model -------------------------------------------------------------------------

export type ModelStep =
	| { say: string }
	| { call: { name: string; arguments: Json }[] }
	| ((request: Json) => ModelStep);

/** The model calls one tool. */
export const call = (name: string, args: Json = {}): ModelStep => ({ call: [{ name, arguments: args }] });
/** The model calls `codemode` with a script. */
export const script = (code: string): ModelStep => call("codemode", { code });
export const say = (text: string): ModelStep => ({ say: text });

export class ScriptedModel {
	/** Bodies of the chat completion requests pi sent, oldest first. */
	readonly requests: Json[] = [];
	private steps: ModelStep[] = [];
	private server: Server | undefined;
	private nextCallId = 1;
	baseUrl = "";

	async start(): Promise<void> {
		this.server = createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
			this.requests.push(body);
			let step = this.steps.shift() ?? { say: "(the test scripted no further model output)" };
			while (typeof step === "function") step = step(body);
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: Json, finish: string | null) =>
				response.write(
					`data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
				);
			if ("say" in step) {
				chunk({ role: "assistant", content: step.say }, null);
				chunk({}, "stop");
			} else {
				chunk(
					{
						role: "assistant",
						tool_calls: step.call.map((toolCall, index) => ({
							index,
							id: `call_${this.nextCallId++}`,
							type: "function",
							function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
						})),
					},
					null,
				);
				chunk({}, "tool_calls");
			}
			response.end("data: [DONE]\n\n");
		});
		await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
		this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
	}

	/** What the model answers to the next requests, in order. */
	script(...steps: ModelStep[]): void {
		this.steps.push(...steps);
	}

	get lastRequest(): Json {
		const request = this.requests.at(-1);
		if (!request) throw new Error("The model received no request");
		return request;
	}

	/** Names of the tools declared to the model in its last request. */
	get declaredTools(): string[] {
		return ((this.lastRequest.tools ?? []) as Json[]).map((tool) => tool.function.name);
	}

	declaredTool(name: string): Json | undefined {
		return ((this.lastRequest.tools ?? []) as Json[]).find((tool) => tool.function.name === name)?.function;
	}

	/** The system prompt of the last request. */
	get systemPrompt(): string {
		return this.messageText((this.lastRequest.messages as Json[]).filter((message) => message.role === "system"));
	}

	/** Text of every message the model was sent in its last request, including later system sections. */
	get transcript(): string {
		return this.messageText(this.lastRequest.messages as Json[]);
	}

	/** Tool results the model was sent in its last request, as text, oldest first. */
	get toolResults(): string[] {
		return (this.lastRequest.messages as Json[])
			.filter((message) => message.role === "tool")
			.map((message) => this.messageText([message]));
	}

	/** What the last codemode script returned, parsed from the tool result the model was sent. */
	get scriptOutput(): any {
		const result = this.toolResults.findLast((text) => text.startsWith("Script "));
		if (!result) throw new Error(`The model was sent no codemode result. Tool results: ${JSON.stringify(this.toolResults)}`);
		const marker = "Output:\n\n";
		const at = result.indexOf(marker);
		if (at === -1) throw new Error(`The script did not complete:\n${result}`);
		if (!result.startsWith("Script completed")) throw new Error(`The script did not complete:\n${result}`);
		const output = result.slice(at + marker.length);
		try {
			return JSON.parse(output);
		} catch {
			return output;
		}
	}

	private messageText(messages: Json[]): string {
		return messages
			.map((message) =>
				typeof message.content === "string"
					? message.content
					: ((message.content ?? []) as Json[]).map((part) => part.text ?? `[${part.type}]`).join("\n"),
			)
			.join("\n");
	}

	async close(): Promise<void> {
		this.server?.closeAllConnections();
		await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
	}
}

// --- pi -----------------------------------------------------------------------------------------

export interface Notification {
	message: string;
	level: "info" | "warning" | "error";
}

/** A dialog pi shows the user: `select`, `confirm`, or `input`. */
export interface Dialog {
	method: "select" | "confirm" | "input" | "editor";
	title: string;
	message?: string;
	options?: string[];
}

/** The user's answer: a value, a confirmation, `undefined` to leave the dialog open, or `"cancel"`. */
export type DialogAnswer = string | boolean | "cancel" | undefined;

export interface PiOptions {
	/** `mcpServers` of the global `mcp.json`. */
	servers?: Json;
	/** Other top-level fields of the global `mcp.json`. */
	mcpConfig?: Json;
	/** `mcpServers` of the project's `.pi/mcp.json`; the project is trusted for the run. */
	projectServers?: Json;
	/** Files of the agent directory besides `mcp.json` and `models.json`, by name. */
	agentFiles?: Record<string, string>;
	/** Further extensions to load. */
	extensions?: string[];
	args?: string[];
	env?: Record<string, string>;
	/** Reuse the directories of an earlier session, to test what persists. */
	reuse?: Pi;
	/** Answers dialogs. Default: every dialog is cancelled. */
	onDialog?: (dialog: Dialog) => DialogAnswer | Promise<DialogAnswer>;
}

export class Pi {
	readonly model: ScriptedModel;
	readonly dir: string;
	readonly agentDir: string;
	readonly cwd: string;
	/** Every notification shown to the user, oldest first. */
	readonly notifications: Notification[] = [];
	/** Every dialog shown to the user. */
	readonly dialogs: Dialog[] = [];
	/** Session events (`tool_execution_end`, `message_end`, ...), oldest first. */
	readonly events: Json[] = [];
	stderr = "";
	onDialog: NonNullable<PiOptions["onDialog"]>;
	private child: ChildProcessWithoutNullStreams | undefined;
	private readonly pending = new Map<string, (response: Json) => void>();
	private waiters = new Set<() => void>();
	private nextId = 1;
	private buffer = "";
	private exited: Promise<number | null> | undefined;
	private readonly ownsDirs: boolean;

	private constructor(model: ScriptedModel, options: PiOptions) {
		this.model = model;
		this.ownsDirs = !options.reuse;
		this.dir = options.reuse?.dir ?? mkdtempSync(join(tmpdir(), "pi-mcp-e2e-"));
		this.agentDir = join(this.dir, "agent");
		this.cwd = join(this.dir, "project");
		this.onDialog = options.onDialog ?? (() => "cancel");
	}

	static async start(options: PiOptions = {}): Promise<Pi> {
		const model = options.reuse?.model ?? new ScriptedModel();
		if (!options.reuse) await model.start();
		const pi = new Pi(model, options);
		pi.writeConfig(options);
		await pi.spawn(options);
		return pi;
	}

	private writeConfig(options: PiOptions): void {
		mkdirSync(this.agentDir, { recursive: true });
		mkdirSync(join(this.cwd, ".pi"), { recursive: true });
		mkdirSync(join(this.dir, "bin"), { recursive: true });
		writeFileSync(
			join(this.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					scripted: { baseUrl: this.model.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: "scripted" }] },
				},
			}),
		);
		if (options.servers || options.mcpConfig) {
			writeFileSync(join(this.agentDir, "mcp.json"), JSON.stringify({ ...options.mcpConfig, mcpServers: options.servers ?? {} }, null, 2));
		}
		if (options.projectServers) {
			writeFileSync(join(this.cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: options.projectServers }, null, 2));
		}
		// As the README recommends: without it pi warns at every start that `/mcp` replaced its built-in.
		if (TARGET === "extension") writeFileSync(join(this.agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
		for (const [name, content] of Object.entries(options.agentFiles ?? {})) writeFileSync(join(this.agentDir, name), content);
		// Sign-in opens the browser with the platform launcher. This one only records the URL.
		for (const launcher of ["xdg-open", "open"]) {
			const path = join(this.dir, "bin", launcher);
			writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(join(this.dir, "opened-urls"))}\n`);
			chmodSync(path, 0o755);
		}
	}

	/** Arguments and environment of a `pi` process in this session's directories. */
	private invocation(mode: string[], options: PiOptions): { command: string; args: string[]; env: Record<string, string> } {
		const [command, ...prefix] = PI_COMMAND;
		const args = [
			...prefix,
			...mode,
			"--agent-dir",
			this.agentDir,
			"--no-session",
			"--provider",
			"scripted",
			"--model",
			"scripted",
			...(TARGET === "extension" ? ["-e", EXTENSION_PATH] : []),
			...(options.extensions ?? []).flatMap((path) => ["-e", path]),
			...(options.projectServers ? ["--approve"] : []),
			...(options.args ?? []),
		];
		// Only what pi needs: no provider keys or agent settings of the developer's shell.
		const env: Record<string, string> = {
			PATH: `${join(this.dir, "bin")}:${process.env.PATH ?? ""}`,
			HOME: join(this.dir, "home"),
			TMPDIR: process.env.TMPDIR ?? tmpdir(),
			PI_OFFLINE: "1",
			PI_MCP_EVENTS_MIN_POLL_MS: "20",
			// Views are opened by tests that want one, with a headless browser.
			PI_MCP_APPS: "manual",
			PI_MCP_APPS_DOWNLOAD_DIR: join(this.dir, "downloads"),
			PI_MCP_E2E_BUS_LOG: join(this.dir, "bus.jsonl"),
			...options.env,
		};
		mkdirSync(env.HOME as string, { recursive: true });
		return { command: command as string, args, env };
	}

	/**
	 * Run one prompt in print mode (`pi --print`), where there is no user to ask, in this session's
	 * directories. Resolves to what pi printed.
	 */
	runPrint(prompt: string, options: PiOptions = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
		const { command, args, env } = this.invocation(["--print"], options);
		return new Promise((resolve, reject) => {
			const child = spawn(command, [...args, prompt], { cwd: this.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (data: Buffer) => {
				stdout += data.toString();
			});
			child.stderr.on("data", (data: Buffer) => {
				stderr += data.toString();
			});
			const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
			child.on("error", reject);
			child.on("close", (code) => {
				clearTimeout(timer);
				resolve({ code, stdout, stderr });
			});
		});
	}

	private async spawn(options: PiOptions): Promise<void> {
		const { command, args, env } = this.invocation(["--mode", "rpc"], options);
		const child = spawn(command, args, { cwd: this.cwd, env });
		this.child = child;
		this.exited = new Promise((resolve) => child.on("close", (code) => resolve(code)));
		child.stderr.on("data", (data: Buffer) => {
			this.stderr += data.toString();
		});
		child.stdout.on("data", (data: Buffer) => {
			this.buffer += data.toString("utf8");
			// Records end with LF only; U+2028 and U+2029 are valid inside JSON strings.
			for (let end = this.buffer.indexOf("\n"); end !== -1; end = this.buffer.indexOf("\n")) {
				const line = this.buffer.slice(0, end).replace(/\r$/, "");
				this.buffer = this.buffer.slice(end + 1);
				if (line) this.handleRecord(JSON.parse(line) as Json);
			}
		});
		// The first response shows that pi loaded its extensions and started the session.
		await this.send({ type: "get_state" });
	}

	private handleRecord(record: Json): void {
		if (record.type === "response") {
			this.pending.get(record.id)?.(record);
			this.pending.delete(record.id);
		} else if (record.type === "extension_ui_request") {
			if (record.method === "notify") {
				this.notifications.push({ message: record.message, level: record.notifyType ?? "info" });
			} else if (["select", "confirm", "input", "editor"].includes(record.method)) {
				const dialog: Dialog = { method: record.method, title: record.title, message: record.message, options: record.options };
				this.dialogs.push(dialog);
				void Promise.resolve(this.onDialog(dialog)).then((answer) => {
					if (answer === undefined) return;
					const reply =
						answer === "cancel"
							? { cancelled: true }
							: typeof answer === "boolean"
								? { confirmed: answer }
								: { value: answer };
					this.write({ type: "extension_ui_response", id: record.id, ...reply });
				});
			}
		} else {
			this.events.push(record);
		}
		for (const wake of [...this.waiters]) wake();
	}

	private write(record: Json): void {
		this.child?.stdin.write(`${JSON.stringify(record)}\n`);
	}

	/** Send an RPC command and wait for its response. */
	send(command: Json, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Json> {
		const id = `e2e-${this.nextId++}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`pi did not answer ${command.type} within ${timeoutMs}ms\n${this.describe()}`));
			}, timeoutMs);
			void this.exited?.then((code) => {
				if (!this.pending.has(id)) return;
				clearTimeout(timer);
				reject(new Error(`pi exited with ${code} before answering ${command.type}\n${this.describe()}`));
			});
			this.pending.set(id, (response) => {
				clearTimeout(timer);
				if (response.success) resolve(response);
				else reject(new Error(`pi rejected ${command.type}: ${response.error}`));
			});
			this.write({ id, ...command });
		});
	}

	/** Submit a prompt and wait until pi will not continue on its own. */
	async prompt(message: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<void> {
		const settled = this.events.filter((event) => event.type === "agent_settled").length;
		const response = await this.send({ type: "prompt", message }, timeoutMs);
		if (response.data?.disposition !== "started") return;
		await this.until(
			() => this.events.filter((event) => event.type === "agent_settled").length > settled,
			`the run of "${message}" to settle`,
			timeoutMs,
		);
	}

	/** Run a slash command and return the notifications it showed. */
	async command(text: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Notification[]> {
		const before = this.notifications.length;
		await this.send({ type: "prompt", message: text }, timeoutMs);
		return this.notifications.slice(before);
	}

	/** `/mcp` in a mode without the TUI prints the status of every server. */
	async status(): Promise<string> {
		return (await this.command("/mcp")).map((notification) => notification.message).join("\n");
	}

	/** Wait until `condition` holds, checking whenever pi reports something. */
	async until<T>(condition: () => T | undefined | false, what: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = condition();
			if (value !== undefined && value !== false) return value;
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}\n${this.describe()}`);
			await new Promise<void>((resolve) => {
				const wake = () => {
					clearTimeout(timer);
					this.waiters.delete(wake);
					resolve();
				};
				// Conditions may also depend on the MCP server or files, which do not wake waiters.
				const timer = setTimeout(wake, Math.min(remaining, 25));
				this.waiters.add(wake);
			});
		}
	}

	/** Wait for a notification whose text contains `text` (or matches it). */
	untilNotified(text: string | RegExp, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Notification> {
		const matches = (message: string) => (typeof text === "string" ? message.includes(text) : text.test(message));
		return this.until(
			() => this.notifications.find((notification) => matches(notification.message)),
			`a notification matching ${String(text)}`,
			timeoutMs,
		);
	}

	/** Wait until the server shows as connected in `/mcp`. */
	async untilConnected(server: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const status = await this.status();
			const line = status.split("\n").find((candidate) => candidate.startsWith(`${server}: `));
			if (line?.startsWith(`${server}: connected`)) return line;
			if (Date.now() > deadline) throw new Error(`${server} did not connect within ${timeoutMs}ms. /mcp shows:\n${status}`);
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	}

	/** Results of finished tool calls, in the order the calls started: `{ toolName, isError, text, result }`. */
	get toolCalls(): { toolName: string; isError: boolean; text: string; result: Json }[] {
		// Calls of one model response run side by side and finish in any order.
		const started = this.events.filter((event) => event.type === "tool_execution_start").map((event) => event.toolCallId);
		return this.events
			.filter((event) => event.type === "tool_execution_end")
			.sort((a, b) => started.indexOf(a.toolCallId) - started.indexOf(b.toolCallId))
			.map((event) => ({
				toolName: event.toolName,
				isError: event.isError === true,
				text: ((event.result?.content ?? []) as Json[]).map((part) => part.text ?? `[${part.type}]`).join("\n"),
				result: event.result,
			}));
	}

	/** Progress updates of running tool calls, as text. */
	get toolUpdates(): string[] {
		return this.events
			.filter((event) => event.type === "tool_execution_update")
			.map((event) => ((event.partialResult?.content ?? []) as Json[]).map((part) => part.text ?? "").join("\n"));
	}

	/** URLs pi asked the platform to open in a browser. */
	get openedUrls(): string[] {
		const path = join(this.dir, "opened-urls");
		return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
	}

	/** What extensions received on pi's event bus, recorded by the bus probe extension. */
	get busEvents(): { topic: string; data: Json }[] {
		const path = join(this.dir, "bus.jsonl");
		if (!existsSync(path)) return [];
		return readFileSync(path, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { topic: string; data: Json });
	}

	readAgentFile(name: string): string {
		return readFileSync(join(this.agentDir, name), "utf8");
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	private describe(): string {
		const notifications = this.notifications.map((notification) => `  [${notification.level}] ${notification.message}`).join("\n");
		return `notifications:\n${notifications || "  (none)"}\nstderr:\n${this.stderr.trim() || "  (empty)"}`;
	}

	/** End the session as a client does: close stdin and wait for pi to exit. */
	async stop(): Promise<number | null> {
		const child = this.child;
		if (!child || !this.exited) return null;
		this.child = undefined;
		child.stdin.end();
		const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
		const code = await this.exited;
		clearTimeout(timer);
		return code;
	}

	/** Stop pi and remove its directories. */
	async close(): Promise<void> {
		await this.stop();
		if (!this.ownsDirs) return;
		await this.model.close();
		rmSync(this.dir, { recursive: true, force: true });
	}
}

// --- per-test bookkeeping -----------------------------------------------------------------------

const cleanups: (() => Promise<unknown>)[] = [];

/** A Chromium to show MCP App views with: `PI_MCP_E2E_BROWSER`, or one on the PATH. */
export const BROWSER: string | undefined =
	process.env.PI_MCP_E2E_BROWSER ??
	["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]
		.flatMap((name) => (process.env.PATH ?? "").split(":").map((directory) => join(directory, name)))
		.find((path) => existsSync(path));

/** Open a page as the user's browser would, headless; closed by {@link cleanup}. */
export function openInBrowser(url: string): void {
	if (!BROWSER) throw new Error("No Chromium found. Set PI_MCP_E2E_BROWSER.");
	const profile = mkdtempSync(join(tmpdir(), "pi-mcp-e2e-browser-"));
	const child = spawn(
		BROWSER,
		["--headless=new", "--no-first-run", "--disable-gpu", "--disable-extensions", `--user-data-dir=${profile}`, url],
		{ stdio: "ignore" },
	);
	cleanups.push(async () => {
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		if (child.exitCode === null && child.signalCode === null) await exited;
		rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
}

/** Start the MCP test server over HTTP; closed by {@link cleanup}. */
export async function startServer(options: ConstructorParameters<typeof McpTestServer>[0] = {}): Promise<McpTestServer & { url: string }> {
	const server = new McpTestServer(options);
	await server.listen();
	cleanups.push(() => server.close());
	return server as McpTestServer & { url: string };
}

/** Start pi; stopped by {@link cleanup}. */
export async function startPi(options: PiOptions = {}): Promise<Pi> {
	const pi = await Pi.start(options);
	cleanups.push(() => pi.close());
	return pi;
}

/** `mcp.json` entry that runs the test server over stdio. */
export function stdioServer(args: string[] = [], extra: Json = {}): Json {
	return { command: process.execPath, args: [TEST_SERVER_MAIN, "--stdio", ...args], ...extra };
}

/** Call from `afterEach`. */
export async function cleanup(): Promise<void> {
	// pi first, so servers see their clients disconnect.
	for (const close of cleanups.splice(0).reverse()) await close().catch(() => undefined);
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Wait for something outside pi, such as the MCP server receiving a request. */
export async function eventually<T>(read: () => T | undefined | false, what: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
