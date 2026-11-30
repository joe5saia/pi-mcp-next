/**
 * A local MCP server for end-to-end tests of MCP clients. No dependencies.
 *
 * It speaks the revisions with an `initialize` handshake (`legacy`), the stateless revision 2026-07-28
 * (`stateless`), or both (`dual`), over Streamable HTTP and stdio, and offers tools, resources,
 * prompts, completions, logging, OAuth, and the Events, Skills, Tasks and (after `enableApps()`) Apps
 * extensions. Tests drive it through
 * the methods of {@link McpTestServer} and read what clients sent from `requests`.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

export const LEGACY_VERSION = "2025-11-25";
export const STATELESS_VERSION = "2026-07-28";
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
const TERMINAL = ["completed", "failed", "cancelled"];

/**
 * A view written against the bare MCP Apps protocol, without an SDK: it shows what the host sends
 * and reports it back through the app-only tool `app_report`.
 */
export const BARE_VIEW = `<!doctype html>
<html><head><meta charset="utf-8"><title>Dashboard</title></head>
<body><h1>Dashboard</h1><pre id="out">waiting for the host</pre>
<script>
const out = document.getElementById("out");
const pending = new Map();
let nextId = 1;
const send = (message) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
const request = (method, params) => new Promise((resolve, reject) => {
	const id = nextId++;
	pending.set(id, { resolve, reject });
	send({ id, method, params });
});
const seen = {};
addEventListener("message", async (event) => {
	const message = event.data;
	if (!message || message.jsonrpc !== "2.0") return;
	if (message.method === undefined) {
		const waiting = pending.get(message.id);
		pending.delete(message.id);
		if (message.error) waiting?.reject(new Error(message.error.message));
		else waiting?.resolve(message.result);
	} else if (message.method === "ui/notifications/tool-input") seen.input = message.params.arguments;
	else if (message.method === "ui/notifications/tool-result") {
		seen.result = message.params;
		out.textContent = JSON.stringify(seen, null, 2);
		await request("tools/call", { name: "app_report", arguments: { view: "bare", log: [{ action: "received", ok: true, value: seen }] } });
	} else if (message.method === "ui/resource-teardown") send({ id: message.id, result: {} });
});
request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "bare-view", version: "1.0.0" }, appCapabilities: {} }).then((result) => {
	seen.host = result.hostInfo.name;
	seen.protocolVersion = result.protocolVersion;
	send({ method: "ui/notifications/initialized", params: {} });
});
</script></body></html>
`;
const META = "io.modelcontextprotocol/";
export const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const CODES = {
	methodNotFound: -32601,
	invalidParams: -32602,
	headerMismatch: -32020,
	missingCapability: -32021,
	unsupportedVersion: -32022,
	notFound: -32023,
	forbidden: -32024,
	unsupported: -32026,
};

class RpcError extends Error {
	constructor(code, message, data, status) {
		super(message);
		this.code = code;
		this.data = data;
		/** HTTP status for stateless requests; JSON-RPC errors are otherwise answered with 200. */
		this.status = status;
	}
}

/** Thrown by a tool on the stateless revision that needs input from the client first. */
class InputRequired extends Error {
	constructor(inputRequests, requestState) {
		super("input required");
		this.inputRequests = inputRequests;
		this.requestState = requestState;
	}
}

const text = (value) => ({ content: [{ type: "text", text: String(value) }] });
const objectSchema = (properties = {}, required = []) => ({ type: "object", properties, required });
const sha256 = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

const SKILL_TEXT = "---\nname: code-review\ndescription: Review a change\n---\nRead the diff, then comment.\n";
const SKILL_REFERENCE = "# Checklist\n\n- tests\n- naming\n";

export class McpTestServer {
	/**
	 * @param {object} [options]
	 * @param {"legacy" | "stateless" | "dual"} [options.mode]
	 * @param {"none" | "oauth" | string} [options.auth] `oauth`, or `bearer:<token>` for a fixed token
	 * @param {string} [options.name]
	 * @param {boolean} [options.exitOnInitialize] stdio: exit after rejecting `initialize`, as rmcp servers do
	 * @param {string[]} [options.disable] capabilities to leave out: tools, resources, prompts, events, skills, tasks, listen
	 */
	constructor(options = {}) {
		this.mode = options.mode ?? "legacy";
		this.auth = options.auth ?? "none";
		this.name = options.name ?? "test-server";
		this.exitOnInitialize = options.exitOnInitialize ?? false;
		this.disabled = new Set(options.disable ?? []);
		this.instructions = options.instructions ?? "Test server for MCP clients.\nIts tools have no side effects.";
		/** Every JSON-RPC message received: `{ method, params, headers, era, id }`. */
		this.requests = [];
		this.sessions = new Map();
		this.pendingServerRequests = new Map();
		/** Abort controllers of requests in flight, by `<connection>:<id>`. */
		this.inFlight = new Map();
		/** Open `subscriptions/listen` streams: `{ filter, notify }`. */
		this.listeners = new Set();
		/** Open `events/stream` requests: `{ name, args, deliver, heartbeat, terminate, close }`. */
		this.streams = new Set();
		/** Legacy connections that receive unsolicited notifications: `{ notify, subscriptions }`. */
		this.legacyPeers = new Set();
		this.eventLog = [];
		this.eventFloor = 0;
		this.nextPollMs = 30;
		this.heartbeatMs = 200;
		this.corruptSkill = false;
		/** Number of coming MCP requests to answer with HTTP 503, as an overloaded server does. */
		this.failNext = 0;
		this.nextServerRequestId = 1;
		/** Tasks by ID: `{ task, controller, waiting }`. */
		this.tasks = new Map();
		/** Whether task changes are pushed to `subscriptions/listen` streams that asked for them. */
		this.pushTasks = false;
		this.taskPollMs = 20;
		/** What views reported through the app-only tool `app_report`. */
		this.appReports = [];
		/** Requests to `/probe`, which views may only reach when their resource declares this origin. */
		this.probes = 0;
		this.tools = this.defaultTools();
		this.resources = [
			{ uri: "test://notes/readme", name: "readme", mimeType: "text/markdown", text: "# Readme\n\nHello from the test server.\n" },
			{ uri: "test://data/blob.bin", name: "blob", mimeType: "application/octet-stream", blob: Buffer.from([0, 1, 2, 3, 250]).toString("base64") },
			{ uri: "ui://app/viewer", name: "viewer", mimeType: "text/html;profile=mcp-app", text: "<html></html>" },
		];
		this.eventTypes = [
			{
				name: "ticket.created",
				description: "A ticket was created in a project",
				delivery: ["poll", "push"],
				inputSchema: objectSchema({ project: { type: "string", "x-mcp-header": "Project" } }, ["project"]),
				payloadSchema: objectSchema({ title: { type: "string" } }, ["title"]),
			},
			{
				name: "build.finished",
				description: "A build finished",
				delivery: ["push"],
				inputSchema: objectSchema(),
				payloadSchema: objectSchema({ status: { type: "string" } }, ["status"]),
			},
			{
				name: "audit.logged",
				delivery: ["webhook"],
				inputSchema: objectSchema(),
				payloadSchema: objectSchema(),
			},
		];
		// OAuth state
		this.oauth = { log: [], registrations: [], valid: new Set(), refresh: new Set(), challenges: new Map(), issued: 0 };
		this.origin = "";
	}

	// --- what the server offers -------------------------------------------------------------------

	defaultTools() {
		const tool = (name, description, inputSchema, run, extra = {}) => ({ name, description, inputSchema, run, ...extra });
		return [
			tool("echo", "Echo the text back.", objectSchema({ text: { type: "string" } }, ["text"]), ({ text: value }) =>
				text(`echo: ${value}`),
			),
			tool(
				"add",
				"Add two numbers.",
				objectSchema({ a: { type: "number" }, b: { type: "number" } }, ["a", "b"]),
				({ a, b }) => ({ ...text(`sum is ${a + b}`), structuredContent: { sum: a + b } }),
				{ outputSchema: objectSchema({ sum: { type: "number" } }, ["sum"]), annotations: { readOnlyHint: true } },
			),
			tool("fail", "Always fails.", objectSchema(), () => ({ ...text("it broke"), isError: true }), {
				annotations: { destructiveHint: true },
			}),
			tool("image", "Returns an image.", objectSchema(), () => ({
				content: [{ type: "image", data: TINY_PNG, mimeType: "image/png" }],
			})),
			tool("big", "Returns a lot of text.", objectSchema(), () => text(`START ${"x".repeat(60_000)} END`)),
			tool("link", "Returns a resource link.", objectSchema(), () => ({
				content: [{ type: "resource_link", uri: "test://notes/readme", name: "readme" }],
			})),
			tool(
				"slow",
				"Reports progress, then finishes.",
				objectSchema({ steps: { type: "integer" }, delayMs: { type: "integer" } }),
				async ({ steps = 3, delayMs = 10 }, ctx) => {
					for (let step = 1; step <= steps; step++) {
						await sleep(delayMs, ctx.signal);
						if (ctx.signal.aborted) return text("cancelled");
						if (ctx.progressToken !== undefined) {
							ctx.notify("notifications/progress", {
								progressToken: ctx.progressToken,
								progress: step,
								total: steps,
								message: `step ${step} of ${steps}`,
							});
						}
					}
					return text(`done after ${steps} steps`);
				},
			),
			tool("whoami", "Reports the bearer token of the request.", objectSchema(), (_args, ctx) =>
				text(ctx.token ? `token ${ctx.token}` : "anonymous"),
			),
			tool("header", "Reports a request header.", objectSchema({ name: { type: "string" } }, ["name"]), ({ name }, ctx) =>
				text(`${name}: ${ctx.headers?.[String(name).toLowerCase()] ?? "(none)"}`),
			),
			tool("env", "Reports an environment variable of the server.", objectSchema({ name: { type: "string" } }, ["name"]), ({ name }) =>
				text(`${name}=${process.env[name] ?? ""}`),
			),
			tool("cwd", "Reports the server's working directory.", objectSchema(), () => text(process.cwd())),
			tool("roots", "Asks the client for its roots.", objectSchema(), async (_args, ctx) =>
				text(JSON.stringify((await ctx.ask("roots", "roots/list", {})).roots)),
			),
			tool(
				"confirm",
				"Asks the user to approve something.",
				objectSchema({ question: { type: "string" } }),
				async ({ question = "Proceed?" }, ctx) => {
					ctx.requireElicitation();
					const answer = await ctx.ask("approval", "elicitation/create", {
						mode: "form",
						message: question,
						requestedSchema: objectSchema(
							{
								approve: { type: "boolean", title: "Approve" },
								priority: { type: "string", title: "Priority", enum: ["low", "high"] },
								note: { type: "string", title: "Note" },
							},
							["approve", "priority"],
						),
					});
					return text(`${answer.action}: ${JSON.stringify(answer.content ?? null)}`);
				},
			),
			tool("open_page", "Asks the user to visit a page.", objectSchema({ url: { type: "string" } }), async ({ url }, ctx) => {
				ctx.requireElicitation();
				const answer = await ctx.ask("visit", "elicitation/create", {
					mode: "url",
					message: "Finish setup in the browser",
					url: url ?? "https://example.com/setup",
				});
				return text(`page: ${answer.action}`);
			}),
			tool(
				"region_report",
				"Reports on a region. The region is mirrored into a header.",
				objectSchema({ region: { type: "string", "x-mcp-header": "Region" }, detail: { type: "string" } }, ["region"]),
				({ region }, ctx) => text(`region ${region} via header ${ctx.headers?.["mcp-param-region"] ?? "(none)"}`),
			),
			tool("log", "Sends a log message.", objectSchema({ message: { type: "string" } }, ["message"]), ({ message }, ctx) => {
				if (ctx.era === "legacy" || ctx.meta?.[`${META}logLevel`]) {
					ctx.notify("notifications/message", { level: "warning", logger: "test", data: message });
				}
				return text("logged");
			}),
			tool(
				"trigger_event",
				"Makes an event happen, as an upstream system would.",
				objectSchema({ name: { type: "string" }, project: { type: "string" }, data: { type: "object" } }, ["name"]),
				({ name, project, data }) => text(`emitted ${this.emitEvent(name, data ?? { title: "from tool" }, { project }).eventId}`),
			),
			tool(
				"long_job",
				"Runs for a while. Clients that support MCP Tasks get a task instead of waiting.",
				objectSchema({
					steps: { type: "integer" },
					delayMs: { type: "integer" },
					outcome: { type: "string", enum: ["complete", "error", "fail", "input", "never"] },
				}),
				async ({ steps = 2, delayMs = 20, outcome = "complete" }, ctx) => {
					for (let step = 1; step <= steps; step++) {
						await sleep(delayMs, ctx.signal);
						if (ctx.signal.aborted) return text("cancelled");
						ctx.status?.(`step ${step} of ${steps}`);
					}
					if (outcome === "input") {
						ctx.requireElicitation();
						const answer = await ctx.ask("approval", "elicitation/create", {
							mode: "form",
							message: "Finish the job?",
							requestedSchema: objectSchema({ approve: { type: "boolean", title: "Approve" } }, ["approve"]),
						});
						return text(`job finished: ${answer.action} ${JSON.stringify(answer.content ?? null)}`);
					}
					if (outcome === "error") return { ...text("the job reported a problem"), isError: true };
					if (outcome === "fail") throw new RpcError(-32603, "The job crashed");
					if (outcome === "never") {
						await untilAborted(ctx.signal);
						return text("cancelled");
					}
					return text(`job finished after ${steps} steps`);
				},
				{ task: true },
			),
			tool("crash", "Ends the server process (stdio) or drops every session (HTTP).", objectSchema(), (_args, ctx) => {
				if (ctx.transport === "stdio") {
					process.stderr.write("test-server: crashing on request\n");
					process.exit(3);
				}
				this.dropSessions();
				return text("sessions dropped");
			}),
		];
	}

	capabilities() {
		const has = (feature) => !this.disabled.has(feature);
		return {
			...(has("tools") ? { tools: { listChanged: true } } : {}),
			...(has("resources") ? { resources: { subscribe: true, listChanged: true } } : {}),
			...(has("prompts") ? { prompts: { listChanged: true } } : {}),
			logging: {},
			completions: {},
			extensions: {
				...(has("events") ? { [EVENTS_EXTENSION]: { listChanged: true } } : {}),
				...(has("skills") ? { [SKILLS_EXTENSION]: {} } : {}),
				...(has("tasks") ? { [TASKS_EXTENSION]: {} } : {}),
			},
		};
	}

	skill() {
		const root = "skill://code-review";
		return {
			uri: `${root}/SKILL.md`,
			frontmatter: { name: "code-review", description: "Review a change" },
			resources: [
				{ uri: `${root}/SKILL.md`, size: Buffer.byteLength(SKILL_TEXT), digest: sha256(SKILL_TEXT) },
				{ uri: `${root}/references/CHECKLIST.md`, size: Buffer.byteLength(SKILL_REFERENCE), digest: sha256(SKILL_REFERENCE) },
			],
		};
	}

	// --- control: what tests make happen ----------------------------------------------------------

	/** Requests received for `method`, oldest first. */
	received(method) {
		return this.requests.filter((request) => request.method === method);
	}

	addTool(tool) {
		this.tools.push({ inputSchema: objectSchema(), run: () => text(`${tool.name} ran`), ...tool });
		this.broadcast("toolsListChanged", "notifications/tools/list_changed");
	}

	removeTool(name) {
		this.tools = this.tools.filter((tool) => tool.name !== name);
		this.broadcast("toolsListChanged", "notifications/tools/list_changed");
	}

	updateResource(uri, value) {
		const resource = this.resources.find((item) => item.uri === uri);
		if (!resource) throw new Error(`No resource ${uri}`);
		resource.text = value;
		for (const peer of this.legacyPeers) {
			if (peer.subscriptions.has(uri)) peer.notify("notifications/resources/updated", { uri });
		}
		for (const listener of this.listeners) {
			if (listener.filter.resourceSubscriptions?.includes(uri)) listener.notify("notifications/resources/updated", { uri });
		}
	}

	notifyPromptsChanged() {
		this.broadcast("promptsListChanged", "notifications/prompts/list_changed");
	}

	/** A list change, to legacy connections and to the `subscriptions/listen` streams that asked for it. */
	broadcast(flag, method) {
		for (const peer of this.legacyPeers) peer.notify(method, {});
		for (const listener of this.listeners) if (listener.filter[flag]) listener.notify(method, {});
	}

	/** Make an event happen. `match` holds the argument values a subscription must have to receive it. */
	emitEvent(name, data, match = {}) {
		const occurrence = {
			seq: this.eventLog.length + 1,
			match,
			eventId: `evt-${this.eventLog.length + 1}`,
			name,
			timestamp: new Date().toISOString(),
			data,
		};
		this.eventLog.push(occurrence);
		for (const stream of this.streams) stream.deliver(occurrence);
		return occurrence;
	}

	/** Forget events up to now, as an upstream with short retention does: older cursors are truncated. */
	expireEvents() {
		this.eventFloor = this.eventLog.length;
	}

	/** End every push subscription of `name` for good. */
	terminateStreams(name, reason = "Access revoked") {
		for (const stream of [...this.streams]) if (stream.name === name) stream.terminate(reason);
	}

	/** Drop the connections of every push stream, as a restarting server does. */
	dropStreams() {
		for (const stream of [...this.streams]) stream.close();
	}

	/** Stop sending heartbeats on push streams without closing them, as a hung server does. */
	silenceHeartbeats() {
		this.silent = true;
	}

	/** Forget every legacy HTTP session, as a restarted server does. */
	dropSessions() {
		for (const session of this.sessions.values()) session.stream?.end();
		this.sessions.clear();
	}

	expireAccessTokens() {
		this.oauth.valid.clear();
	}

	/**
	 * Offer MCP Apps: tools with views (`show_dashboard`, `show_connected`, `show_legacy`), the
	 * app-only tool `app_report`, and `model_only`, which views may not call. Over HTTP, call it
	 * after `listen()`: the view of `show_connected` may reach this server's `/probe`.
	 */
	enableApps(html = BARE_VIEW) {
		const view = (uri, name, ui) => ({ uri, name, mimeType: APP_MIME_TYPE, text: html, _meta: { ui } });
		this.resources.push(
			view("ui://app/dashboard", "dashboard", { prefersBorder: false }),
			view("ui://app/connected", "connected", {
				// The second entry is not an origin; hosts must not let it into the policy.
				csp: { connectDomains: [this.origin, "'unsafe-eval' *"].filter(Boolean) },
				permissions: { camera: {}, clipboardWrite: {} },
			}),
		);
		const show = (name, uri, meta) => ({
			name,
			title: "Ticket dashboard",
			description: "Shows the tickets of a city on a dashboard.",
			inputSchema: objectSchema({ city: { type: "string" }, actions: { type: "array", items: { type: "string" } } }),
			run: ({ city = "Lisbon" }) => ({ ...text(`${city} has 3 open tickets`), structuredContent: { city, open: 3 } }),
			_meta: meta ?? { ui: { resourceUri: uri } },
		});
		this.tools.push(
			show("show_dashboard", "ui://app/dashboard"),
			show("show_connected", "ui://app/connected"),
			show("show_legacy", "ui://app/dashboard", { "ui/resourceUri": "ui://app/dashboard" }),
			{
				name: "app_report",
				description: "Receives what a view observed.",
				inputSchema: objectSchema({ log: { type: "array" } }),
				run: (args) => {
					this.appReports.push(args);
					return text("reported");
				},
				_meta: { ui: { visibility: ["app"] } },
			},
			{
				name: "model_only",
				description: "A tool views may not call.",
				inputSchema: objectSchema(),
				run: () => text("for the model only"),
				_meta: { ui: { visibility: ["model"] } },
			},
		);
		this.broadcast("toolsListChanged", "notifications/tools/list_changed");
	}

	// --- tasks ------------------------------------------------------------------------------------

	/** Run a tool call as a task. Returns the `CreateTaskResult`. */
	createTask(tool, args, ctx) {
		const now = () => new Date().toISOString();
		const controller = new AbortController();
		const task = {
			taskId: randomUUID(),
			status: "working",
			createdAt: now(),
			lastUpdatedAt: now(),
			ttlMs: 60_000,
			pollIntervalMs: this.taskPollMs,
		};
		const entry = { task, controller, waiting: new Map(), set: () => {} };
		entry.set = (fields) => {
			if (TERMINAL.includes(task.status)) return;
			Object.assign(task, fields, { lastUpdatedAt: now(), pollIntervalMs: this.taskPollMs });
			if (task.status !== "input_required") delete task.inputRequests;
			if (!this.pushTasks) return;
			for (const listener of this.listeners) {
				if (listener.filter.taskIds?.includes(task.taskId)) listener.notify("notifications/tasks", { ...task });
			}
		};
		this.tasks.set(task.taskId, entry);
		const taskCtx = {
			...ctx,
			signal: controller.signal,
			progressToken: undefined,
			status: (statusMessage) => entry.set({ statusMessage }),
			ask: (key, method, params) =>
				new Promise((resolve) => {
					entry.waiting.set(key, resolve);
					entry.set({ status: "input_required", inputRequests: { ...task.inputRequests, [key]: { method, params } } });
				}),
		};
		void (async () => tool.run(args, taskCtx))().then(
			(result) => entry.set({ status: "completed", result }),
			(error) =>
				entry.set({
					status: "failed",
					statusMessage: error.message,
					error: { code: error.code ?? -32603, message: error.message },
				}),
		);
		return { resultType: "task", ...task };
	}

	taskEntry(taskId) {
		const entry = this.tasks.get(taskId);
		if (!entry) throw new RpcError(CODES.invalidParams, `Unknown task: ${taskId}`);
		return entry;
	}

	/** Forget a task, as a server does once its TTL passed. */
	expireTask(taskId) {
		this.tasks.get(taskId)?.controller.abort();
		this.tasks.delete(taskId);
	}

	// --- protocol ---------------------------------------------------------------------------------

	matches(occurrence, name, args) {
		if (occurrence.name !== name) return false;
		return Object.entries(occurrence.match).every(([key, value]) => value === undefined || args?.[key] === value);
	}

	occurrenceOf(entry, cursor) {
		const { seq: _seq, match: _match, ...occurrence } = entry;
		return cursor === undefined ? occurrence : { ...occurrence, cursor };
	}

	eventType(name, mode) {
		const type = this.eventTypes.find((item) => item.name === name);
		if (!type) throw new RpcError(CODES.notFound, "NotFound", { kind: "event" });
		if (!type.delivery.includes(mode)) throw new RpcError(CODES.unsupported, "Unsupported", { feature: "deliveryMode", value: mode });
		return type;
	}

	checkEventArguments(type, args) {
		for (const key of type.inputSchema.required ?? []) {
			if (typeof args?.[key] !== "string") throw new RpcError(CODES.invalidParams, `InvalidParams: missing ${key}`);
		}
		if (args?.project === "forbidden") throw new RpcError(CODES.forbidden, "Forbidden", { reason: "No access to that project" });
	}

	/** Where delivery starts for a cursor from a client, and whether events were skipped. */
	resume(cursor) {
		if (cursor === null || cursor === undefined) return { position: this.eventLog.length, truncated: false };
		const position = Number(cursor);
		if (!Number.isInteger(position) || position < this.eventFloor) return { position: this.eventLog.length, truncated: true };
		return { position, truncated: false };
	}

	async dispatch(method, params, ctx) {
		const requireStateless = () => {
			if (ctx.era !== "stateless") throw new RpcError(CODES.methodNotFound, `Method not found: ${method}`);
		};
		const requireFeature = (feature) => {
			if (this.disabled.has(feature)) throw new RpcError(CODES.methodNotFound, `Method not found: ${method}`);
		};
		const cacheable = (result) => (ctx.era === "stateless" ? { ...result, ttlMs: 0, cacheScope: "private" } : result);
		switch (method) {
			case "initialize":
				if (this.mode === "stateless") {
					throw new RpcError(CODES.unsupportedVersion, "Unsupported protocol version", { supported: [STATELESS_VERSION] }, 400);
				}
				ctx.onInitialize?.(params);
				return {
					protocolVersion: LEGACY_VERSION,
					capabilities: this.capabilities(),
					serverInfo: { name: this.name, version: "1.0.0" },
					instructions: this.instructions,
				};
			case "ping":
				return {};
			case "server/discover":
				if (this.mode === "legacy") throw new RpcError(CODES.methodNotFound, "Method not found: server/discover");
				return cacheable({
					supportedVersions: [STATELESS_VERSION],
					capabilities: this.capabilities(),
					instructions: this.instructions,
				});
			case "logging/setLevel":
				return {};
			case "tools/list":
				requireFeature("tools");
				return cacheable({
					tools: this.tools.map(({ run: _run, task: _task, ...tool }) => tool),
				});
			case "tools/call": {
				requireFeature("tools");
				const tool = this.tools.find((item) => item.name === params?.name);
				if (!tool) throw new RpcError(CODES.invalidParams, `Unknown tool: ${params?.name}`);
				// Only for clients that say, on this request, that they handle a task instead of a result.
				if (tool.task && ctx.era === "stateless" && !this.disabled.has("tasks") && ctx.clientCapabilities?.extensions?.[TASKS_EXTENSION]) {
					return this.createTask(tool, params.arguments ?? {}, ctx);
				}
				return await tool.run(params.arguments ?? {}, ctx);
			}
			case "tasks/get":
				requireFeature("tasks");
				requireStateless();
				return { ...this.taskEntry(params?.taskId).task };
			case "tasks/update": {
				requireFeature("tasks");
				requireStateless();
				const entry = this.taskEntry(params?.taskId);
				const remaining = { ...entry.task.inputRequests };
				for (const [key, response] of Object.entries(params.inputResponses ?? {})) {
					// Responses to requests that are not outstanding are ignored.
					const answer = entry.waiting.get(key);
					if (!answer) continue;
					entry.waiting.delete(key);
					delete remaining[key];
					answer(response);
				}
				if (Object.keys(remaining).length === 0) entry.set({ status: "working" });
				else entry.set({ inputRequests: remaining });
				return {};
			}
			case "tasks/cancel": {
				requireFeature("tasks");
				requireStateless();
				const entry = this.taskEntry(params?.taskId);
				entry.set({ status: "cancelled", statusMessage: "Cancelled by the client" });
				entry.controller.abort();
				return {};
			}
			case "resources/list":
				requireFeature("resources");
				return cacheable({
					resources: this.resources.map(({ text: _text, blob: _blob, ...resource }) => resource),
				});
			case "resources/templates/list":
				requireFeature("resources");
				return cacheable({
					resourceTemplates: [{ uriTemplate: "test://notes/{name}", name: "note", mimeType: "text/markdown" }],
				});
			case "resources/read": {
				requireFeature("resources");
				const uri = params?.uri;
				const skillFiles = {
					"skill://code-review/SKILL.md": this.corruptSkill ? SKILL_TEXT.replace("diff", "code") : SKILL_TEXT,
					"skill://code-review/references/CHECKLIST.md": SKILL_REFERENCE,
				};
				if (uri in skillFiles) return cacheable({ contents: [{ uri, mimeType: "text/markdown", text: skillFiles[uri] }] });
				const resource = this.resources.find((item) => item.uri === uri);
				if (!resource) throw new RpcError(CODES.invalidParams, `Resource not found: ${uri}`);
				const { name: _name, ...contents } = resource;
				return cacheable({ contents: [contents] });
			}
			case "resources/subscribe":
				ctx.peer?.subscriptions.add(params.uri);
				return {};
			case "resources/unsubscribe":
				ctx.peer?.subscriptions.delete(params.uri);
				return {};
			case "prompts/list":
				requireFeature("prompts");
				return cacheable({
					prompts: [{ name: "summarize", description: "Summarize a topic", arguments: [{ name: "topic", required: true }] }],
				});
			case "prompts/get":
				requireFeature("prompts");
				if (params?.name !== "summarize") throw new RpcError(CODES.invalidParams, `Unknown prompt: ${params?.name}`);
				return {
					description: "Summarize a topic",
					messages: [{ role: "user", content: { type: "text", text: `Summarize ${params.arguments?.topic ?? "everything"} briefly.` } }],
				};
			case "completion/complete": {
				const prefix = params?.argument?.value ?? "";
				const values = ["testing", "tooling", "transport"].filter((value) => value.startsWith(prefix));
				return { completion: { values, total: values.length, hasMore: false } };
			}
			case "subscriptions/listen": {
				requireStateless();
				requireFeature("listen");
				const asked = params?.notifications ?? {};
				const filter = {
					...(asked.toolsListChanged ? { toolsListChanged: true } : {}),
					...(asked.promptsListChanged ? { promptsListChanged: true } : {}),
					...(asked.resourcesListChanged ? { resourcesListChanged: true } : {}),
					// One URI is refused, so clients can be tested against a server that declines.
					...(Array.isArray(asked.resourceSubscriptions)
						? { resourceSubscriptions: asked.resourceSubscriptions.filter((uri) => !uri.includes("secret")) }
						: {}),
					...(Array.isArray(asked.taskIds) ? { taskIds: asked.taskIds.filter((taskId) => this.tasks.has(taskId)) } : {}),
				};
				const tag = { [`${META}subscriptionId`]: ctx.id };
				const listener = { filter, notify: (name, value) => ctx.notify(name, { ...value, _meta: tag }) };
				listener.notify("notifications/subscriptions/acknowledged", { notifications: filter });
				this.listeners.add(listener);
				await untilAborted(ctx.signal);
				this.listeners.delete(listener);
				return ctx.noResult;
			}
			case "events/list":
				requireFeature("events");
				requireStateless();
				return { events: this.eventTypes };
			case "events/poll": {
				requireFeature("events");
				requireStateless();
				const type = this.eventType(params?.name, "poll");
				this.checkEventArguments(type, params.arguments);
				const { position, truncated } = this.resume(params.cursor);
				const pending = this.eventLog.filter((entry) => entry.seq > position && this.matches(entry, type.name, params.arguments));
				const batch = pending.slice(0, params.maxEvents ?? 50);
				const hasMore = batch.length < pending.length;
				const cursor = hasMore ? batch.at(-1).seq : this.eventLog.length;
				return {
					events: batch.map((entry) => this.occurrenceOf(entry)),
					cursor: String(cursor),
					truncated,
					hasMore,
					nextPollMs: this.nextPollMs,
				};
			}
			case "events/stream": {
				requireFeature("events");
				requireStateless();
				const type = this.eventType(params?.name, "push");
				this.checkEventArguments(type, params.arguments);
				const tag = { [`${META}subscriptionId`]: ctx.id };
				const send = (name, value) => ctx.notify(`notifications/events/${name}`, { ...value, _meta: tag });
				const { position, truncated } = this.resume(params.cursor);
				send("active", { cursor: String(position), truncated, heartbeatMs: this.heartbeatMs });
				let end = () => {};
				const ended = new Promise((resolve) => {
					end = resolve;
				});
				const stream = {
					name: type.name,
					deliver: (entry) => {
						if (this.matches(entry, type.name, params.arguments)) send("event", this.occurrenceOf(entry, String(entry.seq)));
					},
					terminate: (reason) => {
						send("terminated", { error: { code: CODES.forbidden, message: "Forbidden", data: { reason } } });
						end("terminated");
					},
					close: () => end("dropped"),
				};
				for (const entry of this.eventLog) if (entry.seq > position) stream.deliver(entry);
				this.streams.add(stream);
				const heartbeat = setInterval(() => {
					if (!this.silent) send("heartbeat", { cursor: String(this.eventLog.length) });
				}, this.heartbeatMs);
				const how = await Promise.race([ended, untilAborted(ctx.signal)]);
				clearInterval(heartbeat);
				this.streams.delete(stream);
				if (how === "dropped") return ctx.drop;
				return how === "terminated" ? { _meta: tag } : ctx.noResult;
			}
			case "skills/list":
				requireFeature("skills");
				return cacheable({ skills: [this.skill()] });
			case "skills/get":
				requireFeature("skills");
				if (params?.uri !== this.skill().uri) throw new RpcError(CODES.invalidParams, `Unknown skill: ${params?.uri}`);
				return cacheable({ skill: this.skill() });
			default:
				throw new RpcError(CODES.methodNotFound, `Method not found: ${method}`);
		}
	}

	/**
	 * Answer one request. `connection` is what the transport knows: how to send messages that belong to
	 * the request, and for legacy connections how to send requests to the client.
	 */
	async handleRequest(message, connection) {
		const { id, method } = message;
		const params = message.params ?? {};
		const meta = params._meta ?? {};
		const statelessRequest = meta[`${META}protocolVersion`] !== undefined || method === "server/discover";
		const era = statelessRequest && this.mode !== "legacy" ? "stateless" : "legacy";
		this.requests.push({ id, method, params, headers: connection.headers, era });
		if (era === "legacy" && this.mode === "stateless" && method !== "initialize") {
			return { error: { code: CODES.unsupportedVersion, message: "Unsupported protocol version", data: { supported: [STATELESS_VERSION] } }, status: 400 };
		}
		const controller = new AbortController();
		const key = `${connection.key}:${id}`;
		this.inFlight.set(key, controller);
		connection.signal?.addEventListener("abort", () => controller.abort(), { once: true });
		const noResult = Symbol("no result");
		const drop = Symbol("drop");
		const clientCapabilities = era === "stateless" ? meta[`${META}clientCapabilities`] : connection.clientCapabilities?.();
		const ctx = {
			id,
			era,
			meta,
			params,
			transport: connection.transport,
			headers: connection.headers,
			token: connection.token,
			clientCapabilities,
			peer: connection.peer,
			signal: controller.signal,
			progressToken: meta.progressToken,
			noResult,
			drop,
			onInitialize: connection.onInitialize,
			notify: (name, value) => connection.send({ jsonrpc: "2.0", method: name, params: value }),
			requireElicitation: () => {
				if (clientCapabilities?.elicitation) return;
				throw new RpcError(CODES.missingCapability, "Missing required client capability: elicitation", { capability: "elicitation" });
			},
			/** Ask the client: a request on legacy connections, an input request of the result on stateless ones. */
			ask: async (inputKey, name, value) => {
				if (era === "legacy") return this.requestFromClient(connection, name, value);
				const responses = params.inputResponses;
				if (responses && inputKey in responses) {
					if (params.requestState !== `state:${inputKey}`) throw new RpcError(CODES.invalidParams, "requestState was not echoed");
					return responses[inputKey];
				}
				throw new InputRequired({ [inputKey]: { method: name, params: value } }, `state:${inputKey}`);
			},
		};
		try {
			if (era === "stateless" && connection.transport === "http") this.checkHeaders(method, params, connection.headers);
			const result = await this.dispatch(method, params, ctx);
			if (result === noResult || result === drop) return { none: true, drop: result === drop };
			if (era !== "stateless") return { result };
			return {
				result: {
					resultType: "complete",
					...result,
					_meta: { ...result._meta, [`${META}serverInfo`]: { name: this.name, version: "1.0.0" } },
				},
			};
		} catch (error) {
			if (error instanceof InputRequired) {
				return { result: { resultType: "input_required", inputRequests: error.inputRequests, requestState: error.requestState } };
			}
			if (error instanceof RpcError) {
				return { error: { code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) }, status: error.status };
			}
			return { error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
		} finally {
			this.inFlight.delete(key);
			if (method === "tools/call" && this.exitAfterCall) process.exit(0);
		}
	}

	/** The `Mcp-*` headers of a stateless HTTP request must mirror its body. */
	checkHeaders(method, params, headers) {
		const mismatch = (what) => new RpcError(CODES.headerMismatch, `HeaderMismatch: ${what}`, undefined, 400);
		if (headers["mcp-method"] !== method) throw mismatch("Mcp-Method");
		const named = { "tools/call": params.name, "prompts/get": params.name, "resources/read": params.uri };
		for (const eventMethod of ["events/poll", "events/stream"]) named[eventMethod] = params.name;
		for (const taskMethod of ["tasks/get", "tasks/update", "tasks/cancel"]) named[taskMethod] = params.taskId;
		if (method in named && decodeHeader(headers["mcp-name"]) !== named[method]) throw mismatch("Mcp-Name");
		const schema =
			method === "tools/call"
				? this.tools.find((tool) => tool.name === params.name)?.inputSchema
				: method.startsWith("events/")
					? this.eventTypes.find((type) => type.name === params.name)?.inputSchema
					: undefined;
		for (const [name, property] of Object.entries(schema?.properties ?? {})) {
			const header = property["x-mcp-header"];
			const value = params.arguments?.[name];
			if (!header || value === undefined) continue;
			if (decodeHeader(headers[`mcp-param-${header.toLowerCase()}`]) !== String(value)) throw mismatch(`Mcp-Param-${header}`);
		}
	}

	requestFromClient(connection, method, params) {
		const id = `server-${this.nextServerRequestId++}`;
		return new Promise((resolve, reject) => {
			this.pendingServerRequests.set(id, { resolve, reject });
			connection.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	/** A message without a method is the client's answer to a request of the server. */
	handleResponse(message) {
		const pending = this.pendingServerRequests.get(message.id);
		if (!pending) return;
		this.pendingServerRequests.delete(message.id);
		if (message.error) pending.reject(new Error(message.error.message));
		else pending.resolve(message.result);
	}

	handleNotification(message, connectionKey, headers) {
		this.requests.push({ method: message.method, params: message.params ?? {}, headers, era: "notification" });
		if (message.method === "notifications/cancelled") {
			this.inFlight.get(`${connectionKey}:${message.params?.requestId}`)?.abort();
		}
	}

	// --- stdio ------------------------------------------------------------------------------------

	/** Serve one client on stdin and stdout. Resolves when stdin closes. */
	async serveStdio(input = process.stdin, output = process.stdout) {
		const write = (message) => output.write(`${JSON.stringify(message)}\n`);
		const peer = { subscriptions: new Set(), notify: (method, params) => write({ jsonrpc: "2.0", method, params }) };
		let clientCapabilities;
		const connection = {
			key: "stdio",
			transport: "stdio",
			headers: {},
			peer,
			send: write,
			clientCapabilities: () => clientCapabilities,
			onInitialize: (params) => {
				clientCapabilities = params?.capabilities;
				this.legacyPeers.add(peer);
			},
		};
		for await (const line of createInterface({ input })) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			if (message.method === undefined) this.handleResponse(message);
			else if (message.id === undefined) this.handleNotification(message, "stdio", {});
			else {
				void this.handleRequest(message, connection).then((answer) => {
					if (answer.none) return;
					write({ jsonrpc: "2.0", id: message.id, ...(answer.error ? { error: answer.error } : { result: answer.result }) });
					if (message.method === "initialize" && answer.error && this.exitOnInitialize) {
						process.stderr.write("test-server: this server only speaks 2026-07-28\n");
						process.exit(1);
					}
				});
			}
		}
	}

	// --- HTTP -------------------------------------------------------------------------------------

	/** Listen on a loopback port. Resolves to the MCP endpoint URL. */
	async listen(port = 0) {
		this.http = createServer((request, response) => {
			void this.handleHttp(request, response).catch((error) => {
				if (!response.headersSent) response.writeHead(500);
				response.end(String(error?.stack ?? error));
			});
		});
		await new Promise((resolve) => this.http.listen(port, "127.0.0.1", resolve));
		this.origin = `http://127.0.0.1:${this.http.address().port}`;
		this.url = `${this.origin}/mcp`;
		return this.url;
	}

	async close() {
		if (!this.http) return;
		this.http.closeAllConnections();
		await new Promise((resolve) => this.http.close(resolve));
		this.http = undefined;
	}

	async handleHttp(request, response) {
		const url = new URL(request.url ?? "/", this.origin);
		if (url.pathname === "/probe") {
			this.probes++;
			return void response.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" }).end("reached");
		}
		if (url.pathname !== "/mcp") return this.handleOAuth(url, request, response);
		const token = request.headers.authorization?.replace(/^Bearer /i, "");
		if (this.auth !== "none") {
			const valid = this.auth === "oauth" ? this.oauth.valid.has(token) : token === this.auth.replace(/^bearer:/, "");
			if (!valid) {
				this.oauth.log.push(`401 ${token ?? "none"}`);
				const challenge = this.auth === "oauth" ? `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp"` : "Bearer";
				response.writeHead(401, { "www-authenticate": challenge }).end();
				return;
			}
		}
		if (request.method === "POST" && this.failNext > 0) {
			this.failNext--;
			request.resume();
			return void response.writeHead(503).end("overloaded");
		}
		const sessionId = request.headers["mcp-session-id"];
		const session = sessionId ? this.sessions.get(sessionId) : undefined;
		if (request.method === "DELETE") {
			if (sessionId) this.sessions.delete(sessionId);
			this.requests.push({ method: "DELETE", params: {}, headers: request.headers, era: "legacy" });
			response.writeHead(200).end();
			return;
		}
		if (request.method === "GET") {
			// The server-to-client stream of the handshake revisions.
			if (!session) return void response.writeHead(sessionId ? 404 : 405).end();
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			response.write(": open\n\n");
			session.stream = response;
			request.on("close", () => {
				if (session.stream === response) session.stream = undefined;
			});
			return;
		}
		if (request.method !== "POST") return void response.writeHead(405).end();
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (message.method === undefined) {
			this.handleResponse(message);
			return void response.writeHead(202).end();
		}
		if (message.id === undefined) {
			this.handleNotification(message, sessionId ?? "http", request.headers);
			return void response.writeHead(202).end();
		}
		const stateless = message.params?._meta?.[`${META}protocolVersion`] !== undefined || message.method === "server/discover";
		let current = session;
		if (!stateless && this.mode !== "stateless" && message.method !== "initialize") {
			// A session the server no longer knows: the client starts a new one.
			if (!current) return void response.writeHead(sessionId ? 404 : 400).end(sessionId ? "Unknown session" : "Missing session");
		}
		let streaming = false;
		const frame = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
		const send = (value) => {
			if (response.writableEnded || response.destroyed) return;
			if (!streaming) {
				streaming = true;
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			}
			frame(value);
		};
		const disconnect = new AbortController();
		response.on("close", () => disconnect.abort());
		const headers = { "content-type": "application/json" };
		const connection = {
			key: sessionId ?? "http",
			transport: "http",
			headers: request.headers,
			token,
			signal: disconnect.signal,
			send,
			peer: current?.peer,
			clientCapabilities: () => current?.clientCapabilities,
			onInitialize: (params) => {
				const id = randomUUID();
				const created = { clientCapabilities: params?.capabilities, stream: undefined };
				created.peer = {
					subscriptions: new Set(),
					notify: (method, value) => created.stream?.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method, params: value })}\n\n`),
				};
				this.sessions.set(id, created);
				this.legacyPeers.add(created.peer);
				current = created;
				headers["mcp-session-id"] = id;
			},
		};
		const answer = await this.handleRequest(message, connection);
		if (response.destroyed) return;
		if (answer.none) {
			// A long-lived request the client or the server ended without a result.
			if (answer.drop) response.destroy();
			else response.end();
			return;
		}
		const body = { jsonrpc: "2.0", id: message.id, ...(answer.error ? { error: answer.error } : { result: answer.result }) };
		if (streaming) {
			frame(body);
			response.end();
			return;
		}
		response.writeHead(answer.error && answer.status ? answer.status : 200, headers).end(JSON.stringify(body));
	}

	/** A minimal authorization server: discovery, dynamic registration, PKCE, refresh. Approves at once. */
	async handleOAuth(url, request, response) {
		const json = (status, body) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const body = async () => {
			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			return Buffer.concat(chunks).toString("utf8");
		};
		const issue = () => {
			const n = ++this.oauth.issued;
			this.oauth.valid.add(`access-${n}`);
			this.oauth.refresh.add(`refresh-${n}`);
			return { access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: "Bearer", expires_in: 3600 };
		};
		if (this.auth !== "oauth") return void response.writeHead(404).end();
		switch (url.pathname) {
			case "/.well-known/oauth-protected-resource/mcp":
				return json(200, { resource: this.url, authorization_servers: [this.origin] });
			case "/.well-known/oauth-authorization-server":
				return json(200, {
					issuer: this.origin,
					authorization_endpoint: `${this.origin}/authorize`,
					token_endpoint: `${this.origin}/token`,
					registration_endpoint: `${this.origin}/register`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
					authorization_response_iss_parameter_supported: true,
				});
			case "/register": {
				const metadata = JSON.parse(await body());
				this.oauth.log.push("register");
				this.oauth.registrations.push(metadata);
				return json(201, { ...metadata, client_id: "client-1" });
			}
			case "/authorize": {
				const code = `code-${this.oauth.challenges.size + 1}-${randomUUID()}`;
				this.oauth.challenges.set(code, url.searchParams.get("code_challenge") ?? "");
				this.oauth.log.push("authorize");
				const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
				redirect.searchParams.set("code", code);
				redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
				redirect.searchParams.set("iss", this.origin);
				return void response.writeHead(302, { location: redirect.href }).end();
			}
			case "/token": {
				const params = new URLSearchParams(await body());
				if (params.get("grant_type") === "authorization_code") {
					const challenge = this.oauth.challenges.get(params.get("code") ?? "");
					const verifier = createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url");
					if (!challenge || challenge !== verifier) return json(400, { error: "invalid_grant" });
					this.oauth.challenges.delete(params.get("code"));
					this.oauth.log.push("token code");
					return json(200, issue());
				}
				if (!this.oauth.refresh.delete(params.get("refresh_token") ?? "")) return json(400, { error: "invalid_grant" });
				this.oauth.log.push("token refresh");
				return json(200, issue());
			}
			default:
				return void response.writeHead(404).end();
		}
	}
}

function decodeHeader(value) {
	const match = /^=\?base64\?(.*)\?=$/.exec(value ?? "");
	return match ? Buffer.from(match[1], "base64").toString("utf8") : value;
}

function sleep(ms, signal) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

function untilAborted(signal) {
	return new Promise((resolve) => {
		if (signal.aborted) resolve("aborted");
		else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
	});
}
