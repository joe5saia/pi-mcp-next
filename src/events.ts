/**
 * MCP Events (`io.modelcontextprotocol/events`, SEP-3415, beta) on pi's MCP client: discovery of event
 * types and the poll and push delivery loops. Webhook delivery needs a public callback endpoint, which
 * a terminal agent does not have.
 *
 * The loops own no UI. They report to an {@link EventSink} and keep their position in an
 * {@link EventCursor}; the caller decides what an event means. Payloads are untrusted data.
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
	type McpClient,
	McpError,
	McpHttpError,
	McpTimeoutError,
	STATELESS_PROTOCOL_VERSION,
} from "../vendor/pi/packages/mcp/src/index.ts";
// Not part of pi-mcp's public API: the header rules the client applies to tools apply to event types too.
import {
	encodeHeaderValue,
	type ToolHeaderBinding,
	toolHeaderBindings,
	toolParamHeaders,
} from "../vendor/pi/packages/mcp/src/protocol/http-headers.ts";
import type { CheckpointState } from "./checkpoint.ts";
import { isRecord, schemaProblem } from "./schema.ts";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
const HEADER_MISMATCH = -32020;
/** `InvalidParams`, `NotFound`, `Forbidden`, `Unsupported`: asking again gives the same answer. */
const TERMINAL_CODES = new Set([-32602, -32601, -32023, -32024, -32026]);
const MAX_LIST_PAGES = 64;
const POLL_BATCH = 50;
/** Events remembered per subscription to drop duplicates a cursor replays. */
const SEEN_EVENT_IDS = 256;
/** How long a new push stream may take to send `notifications/events/active`. */
const ACTIVE_TIMEOUT_MS = 15_000;
const MAX_TIMER_MS = 2_147_483_647;
/** Pause between pages while draining a backlog, so a server that never advances cannot spin the loop. */
const DRAIN_PAUSE_MS = 50;

export type DeliveryMode = "poll" | "push" | "webhook";
const DELIVERY_MODES: readonly string[] = ["poll", "push", "webhook"];

export interface EventType {
	name: string;
	description?: string;
	inputSchema: Record<string, unknown>;
	payloadSchema: Record<string, unknown>;
	delivery: DeliveryMode[];
}

export interface EventOccurrence {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
}

export interface EventSink {
	event(occurrence: EventOccurrence): void;
	/** The server could not serve from the stored position: events may have been skipped. */
	gap(): void;
	/** Something recoverable happened; the watch goes on. */
	warning(message: string): void;
}

/** The subscription ended for good: the server refused or terminated it. Retrying does not help. */
export class WatchEndedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WatchEndedError";
	}
}

/** Whether Events requests may be sent to the server `client` is connected to. */
export function supportsEvents(client: McpClient): boolean {
	return (
		client.protocolVersion === STATELESS_PROTOCOL_VERSION &&
		isRecord(client.serverCapabilities?.extensions?.[EVENTS_EXTENSION])
	);
}

function requireEvents(client: McpClient): void {
	if (supportsEvents(client)) return;
	throw new WatchEndedError(
		client.protocolVersion === STATELESS_PROTOCOL_VERSION
			? "Server does not advertise MCP Events"
			: `MCP Events needs protocol ${STATELESS_PROTOCOL_VERSION}; this connection speaks ${client.protocolVersion ?? "an earlier revision"}. If the server speaks both, set "protocol": "${STATELESS_PROTOCOL_VERSION}" for it in mcp.json.`,
	);
}

function readEventType(value: unknown): EventType | string {
	if (!isRecord(value) || typeof value.name !== "string" || !value.name) return "an event type without a name";
	const { name, description, inputSchema, payloadSchema, delivery } = value;
	if (!isRecord(inputSchema) || !isRecord(payloadSchema)) return `${name}: missing inputSchema or payloadSchema`;
	if (!Array.isArray(delivery)) return `${name}: missing delivery modes`;
	if (toolHeaderBindings(inputSchema).kind === "invalid") return `${name}: invalid x-mcp-header annotation`;
	return {
		name,
		...(typeof description === "string" ? { description } : {}),
		inputSchema,
		payloadSchema,
		// Modes a later revision adds are not ones this client can use.
		delivery: delivery.filter((mode): mode is DeliveryMode => DELIVERY_MODES.includes(mode)),
	};
}

/** Every event type the server offers. Malformed descriptors are left out and reported to `onSkipped`. */
export async function listEventTypes(
	client: McpClient,
	options: { signal?: AbortSignal; onSkipped?: (reason: string) => void } = {},
): Promise<EventType[]> {
	requireEvents(client);
	const types: EventType[] = [];
	const cursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; page < MAX_LIST_PAGES; page++) {
		const result = await client.request<unknown>("events/list", cursor === undefined ? undefined : { cursor }, {
			...(options.signal ? { signal: options.signal } : {}),
		});
		if (!isRecord(result) || !Array.isArray(result.events)) throw new Error("Invalid MCP events/list result");
		for (const item of result.events) {
			const type = readEventType(item);
			if (typeof type === "string") options.onSkipped?.(type);
			else types.push(type);
		}
		const next = result.nextCursor;
		if (typeof next !== "string" || !next) return types;
		if (cursors.has(next)) throw new Error(`MCP events/list returned duplicate cursor: ${next}`);
		cursors.add(next);
		cursor = next;
	}
	throw new Error(`MCP events/list exceeded ${MAX_LIST_PAGES} pages`);
}

/** The mode a watch uses: poll when offered (no long-lived request), otherwise push. */
export function watchMode(type: EventType): "poll" | "push" {
	if (type.delivery.includes("poll")) return "poll";
	if (type.delivery.includes("push")) return "push";
	throw new Error(
		`Cannot watch ${type.name}: this client delivers by poll or push; the server offers ${type.delivery.join(", ") || "neither"}`,
	);
}

/** `Mcp-Name` and the `Mcp-Param-*` headers of a subscription request (Streamable HTTP only). */
function subscriptionHeaders(type: EventType, args: Record<string, unknown>): Record<string, string> {
	const bindings = toolHeaderBindings(type.inputSchema);
	const params: readonly ToolHeaderBinding[] = bindings.kind === "valid" ? bindings.bindings : [];
	return { ...toolParamHeaders(params, args), "Mcp-Name": encodeHeaderValue(type.name) };
}

/** Why `args` are not valid subscription arguments of `type`, or undefined. */
export function argumentsProblem(type: EventType, args: unknown): string | undefined {
	if (!isRecord(args)) return "expected a JSON object";
	return schemaProblem(type.inputSchema, args);
}

/** Position of one subscription: the server's cursor and the recently delivered event IDs. */
export class EventCursor {
	private readonly state: CheckpointState;
	private readonly seen: Set<string>;
	private readonly persist: (state: CheckpointState) => void;

	constructor(state: CheckpointState, persist: (state: CheckpointState) => void) {
		this.state = state;
		this.persist = persist;
		this.seen = new Set(Array.isArray(state.ids) ? state.ids.filter((id) => typeof id === "string") : []);
	}

	/** The cursor to resume from; `null` starts from now. */
	get value(): string | null {
		return typeof this.state.cursor === "string" ? this.state.cursor : null;
	}

	/** Deliver one occurrence to `sink` unless it is malformed or was delivered before. */
	deliver(raw: unknown, type: EventType, sink: EventSink): void {
		if (
			!isRecord(raw) ||
			typeof raw.eventId !== "string" ||
			typeof raw.timestamp !== "string" ||
			raw.name !== type.name ||
			!isRecord(raw.data)
		) {
			sink.warning(`Ignored a malformed ${type.name} event`);
			return;
		}
		const problem = schemaProblem(type.payloadSchema, raw.data);
		if (problem) {
			sink.warning(`Ignored ${type.name} event ${raw.eventId}: payload ${problem}`);
			return;
		}
		if (this.seen.has(raw.eventId)) return;
		sink.event({ eventId: raw.eventId, name: raw.name, timestamp: raw.timestamp, data: raw.data });
		this.seen.add(raw.eventId);
		if (this.seen.size > SEEN_EVENT_IDS) this.seen.delete(this.seen.values().next().value as string);
	}

	/** Move to `cursor`, as the server reported it after what was delivered. An absent cursor is `null`. */
	advance(cursor: unknown, truncated: unknown, sink: EventSink): void {
		if (cursor !== undefined && cursor !== null && typeof cursor !== "string") {
			throw new Error("Invalid MCP Events cursor");
		}
		if (truncated === true) sink.gap();
		const next = cursor ?? null;
		const ids = [...this.seen];
		const changed = next !== (this.state.cursor ?? null) || ids.at(-1) !== this.state.ids?.at(-1);
		this.state.cursor = next;
		this.state.ids = ids;
		// Only after delivery, so a crash replays instead of losing events.
		if (changed) this.persist({ cursor: next, ids });
	}
}

export interface WatchOptions {
	/** The server's current connection; a watch outlives reconnects. */
	getClient: () => Promise<McpClient>;
	type: EventType;
	args: Record<string, unknown>;
	cursor: EventCursor;
	sink: EventSink;
	/** Ends the watch. */
	signal: AbortSignal;
	/** Floor of the poll interval, whatever the server recommends. */
	minPollMs: number;
	/** Pauses before attempts that follow a failure. After the last one, the watch fails. */
	retryDelaysMs: readonly number[];
}

function isTerminal(error: unknown): boolean {
	if (error instanceof WatchEndedError) return true;
	if (error instanceof McpError) return TERMINAL_CODES.has(error.code);
	// Not an answer about the subscription, but nothing a retry on its own fixes either.
	return error instanceof McpHttpError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

function describe(error: unknown): string {
	if (error instanceof McpError) return `${error.message} (${error.code})`;
	return error instanceof Error ? error.message : String(error);
}

/**
 * Run a subscription until `signal` aborts (resolves) or it cannot go on (rejects). Failed attempts
 * are repeated from the stored cursor after the retry delays; an attempt that made progress starts
 * the delays over.
 */
export async function runWatch(mode: "poll" | "push", options: WatchOptions): Promise<void> {
	const { signal, sink, retryDelaysMs } = options;
	const lastDelay = retryDelaysMs.at(-1) ?? 0;
	let type = options.type;
	let failures = 0;
	let refreshed = false;
	while (!signal.aborted) {
		const startedAt = Date.now();
		let progressed = false;
		try {
			const client = await options.getClient();
			requireEvents(client);
			const attempt = { ...options, type, onProgress: () => (progressed = true) };
			if (mode === "poll") await pollOnce(client, attempt);
			else await streamOnce(client, attempt);
			if (mode === "poll") {
				failures = 0;
				refreshed = false;
				continue;
			}
			throw new Error("Event stream ended");
		} catch (error) {
			if (signal.aborted) return;
			if (error instanceof McpError && error.code === HEADER_MISMATCH && !refreshed) {
				// The headers follow the event type's schema, which changed: read it again, once.
				refreshed = true;
				const client = await options.getClient();
				const current = (await listEventTypes(client, { signal })).find((item) => item.name === type.name);
				if (!current) throw new WatchEndedError(`The server no longer offers ${type.name}`);
				type = current;
				continue;
			}
			if (isTerminal(error)) throw error instanceof WatchEndedError ? error : new WatchEndedError(describe(error));
			failures = progressed || Date.now() - startedAt > lastDelay ? 1 : failures + 1;
			const delay = retryDelaysMs[failures - 1];
			if (delay === undefined) throw error;
			sink.warning(`${describe(error)}; trying again in ${Math.round(delay / 100) / 10}s`);
			// Jitter, so the clients of a restarted server do not all come back at the same moment.
			await sleep(delay * (1 + Math.random() / 4), undefined, { signal }).catch(() => undefined);
		}
	}
}

type Attempt = WatchOptions & { onProgress: () => void };

/** One `events/poll` and the wait before the next. */
async function pollOnce(client: McpClient, attempt: Attempt): Promise<void> {
	const { type, args, cursor, sink, signal } = attempt;
	const before = cursor.value;
	const page = await client.request<unknown>(
		"events/poll",
		{ name: type.name, arguments: args, cursor: before, maxEvents: POLL_BATCH },
		{ signal, headers: subscriptionHeaders(type, args) },
	);
	if (signal.aborted) return;
	if (!isRecord(page) || !Array.isArray(page.events)) throw new Error("Invalid MCP events/poll result");
	for (const occurrence of page.events) cursor.deliver(occurrence, type, sink);
	cursor.advance(page.cursor, page.truncated, sink);
	attempt.onProgress();
	const recommended = typeof page.nextPollMs === "number" && page.nextPollMs >= 0 ? page.nextPollMs : 0;
	// A backlog is drained at once, unless the server claims more without moving the cursor.
	const wait =
		page.hasMore === true && cursor.value !== before ? DRAIN_PAUSE_MS : Math.max(attempt.minPollMs, recommended);
	await sleep(Math.min(wait, MAX_TIMER_MS), undefined, { signal }).catch(() => undefined);
}

/**
 * One `events/stream` request, until it ends. Its notifications arrive on the client's connection,
 * tagged with the request's id. Resolves when the server closed the stream, rejects when the stream
 * failed or was terminated.
 */
async function streamOnce(client: McpClient, attempt: Attempt): Promise<void> {
	const { type, args, cursor, sink } = attempt;
	const stream = new AbortController();
	const signal = AbortSignal.any([attempt.signal, stream.signal]);
	let requestId: string | undefined;
	let active = false;
	let failure: unknown;
	let timer: NodeJS.Timeout | undefined;
	const fail = (error: unknown) => {
		failure ??= error;
		stream.abort();
	};
	const arm = (ms: number) => {
		clearTimeout(timer);
		timer = setTimeout(() => fail(new Error("Event stream went silent")), Math.min(ms, MAX_TIMER_MS));
	};
	let heartbeatMs = ACTIVE_TIMEOUT_MS / 3;
	const on = (method: string, handle: (params: Record<string, unknown>) => void) =>
		client.onNotification(`notifications/events/${method}`, (params) => {
			if (!isRecord(params) || !isRecord(params._meta)) return;
			// Other watches share the connection; each stream sees only its own messages.
			if (requestId === undefined || String(params._meta[SUBSCRIPTION_ID]) !== requestId) return;
			try {
				if (!active && method !== "active") throw new Error("Event stream sent messages before it was confirmed");
				handle(params);
				arm(3 * heartbeatMs);
			} catch (error) {
				fail(error);
			}
		});
	const unsubscribe = [
		on("active", (params) => {
			if (typeof params.heartbeatMs !== "number" || !(params.heartbeatMs > 0)) {
				throw new Error("Event stream did not grant a heartbeat interval");
			}
			heartbeatMs = params.heartbeatMs;
			active = true;
			cursor.advance(params.cursor, params.truncated, sink);
			attempt.onProgress();
		}),
		on("event", (params) => {
			cursor.deliver(params, type, sink);
			cursor.advance(params.cursor, false, sink);
		}),
		on("heartbeat", (params) => cursor.advance(params.cursor, false, sink)),
		on("error", (params) => {
			const error = isRecord(params.error) ? params.error : {};
			sink.warning(`${type.name}: ${typeof error.message === "string" ? error.message : "upstream error"}`);
		}),
		on("terminated", (params) => {
			const error = isRecord(params.error) ? params.error : {};
			const reason = isRecord(error.data) && typeof error.data.reason === "string" ? `: ${error.data.reason}` : "";
			throw new WatchEndedError(
				`The server ended the subscription (${typeof error.message === "string" ? error.message : "no reason given"}${reason})`,
			);
		}),
	];
	arm(ACTIVE_TIMEOUT_MS);
	try {
		await client.request(
			"events/stream",
			{ name: type.name, arguments: args, cursor: cursor.value },
			{
				signal,
				// The heartbeat is the liveness signal, not the request timeout.
				timeoutMs: Number.POSITIVE_INFINITY,
				headers: subscriptionHeaders(type, args),
				onRequestId: (id) => {
					requestId = String(id);
				},
			},
		);
	} catch (error) {
		throw failure ?? (error instanceof McpTimeoutError ? new Error("Event stream timed out") : error);
	} finally {
		clearTimeout(timer);
		for (const dispose of unsubscribe) dispose();
	}
	if (failure) throw failure;
}
