/**
 * MCP Tasks (`io.modelcontextprotocol/tasks`) on pi's MCP client: a server may answer `tools/call`
 * with a task handle (`resultType: "task"`) instead of a result. The tool call then waits for the
 * task: it polls `tasks/get`, answers the task's input requests with `tasks/update`, and cancels it
 * with `tasks/cancel` when the call is aborted. Callers of `callTool()` see only the final result.
 *
 * Task IDs are remembered in the agent directory, so a task that outlives its tool call (pi exited,
 * the call was aborted) can still be looked up.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type McpClient,
	McpAbortError,
	McpError,
	type McpRequestOptions,
	type SubscriptionFilter,
} from "../vendor/pi/packages/mcp/src/index.ts";
import { encodeHeaderValue } from "../vendor/pi/packages/mcp/src/protocol/http-headers.ts";
import { isRecord } from "./schema.ts";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const STATUSES = ["working", "input_required", "completed", "cancelled", "failed"] as const;
export type TaskStatus = (typeof STATUSES)[number];
const TERMINAL: readonly TaskStatus[] = ["completed", "cancelled", "failed"];
/** Poll interval when the server suggests none. */
const DEFAULT_POLL_MS = 1_000;
/** Polls that may fail in a row (network, overloaded server) before the call gives up on the task. */
const MAX_POLL_FAILURES = 5;
/** Tasks remembered. */
const MAX_RECORDS = 100;
const MAX_TIMER_MS = 2_147_483_647;

/** A task as the server reports it (wire input, checked). */
export interface Task {
	taskId: string;
	status: TaskStatus;
	statusMessage?: string;
	createdAt?: string;
	lastUpdatedAt?: string;
	ttlMs?: number | null;
	pollIntervalMs?: number;
	inputRequests?: Record<string, { method: string; params?: Record<string, unknown> }>;
	result?: Record<string, unknown>;
	error?: Record<string, unknown>;
}

/** What is remembered about a task: enough to find it again, never its result. */
export interface TaskRecord {
	server: string;
	taskId: string;
	tool?: string;
	status: TaskStatus;
	statusMessage?: string;
	createdAt?: string;
	lastUpdatedAt?: string;
}

export function readTask(value: unknown): Task {
	if (!isRecord(value) || typeof value.taskId !== "string" || !value.taskId) throw new Error("Invalid MCP task: no taskId");
	if (!STATUSES.includes(value.status as TaskStatus)) throw new Error(`Invalid MCP task status: ${String(value.status)}`);
	const task: Task = { taskId: value.taskId, status: value.status as TaskStatus };
	if (typeof value.statusMessage === "string") task.statusMessage = value.statusMessage;
	if (typeof value.createdAt === "string") task.createdAt = value.createdAt;
	if (typeof value.lastUpdatedAt === "string") task.lastUpdatedAt = value.lastUpdatedAt;
	if (typeof value.ttlMs === "number" || value.ttlMs === null) task.ttlMs = value.ttlMs;
	if (typeof value.pollIntervalMs === "number" && value.pollIntervalMs >= 0) task.pollIntervalMs = value.pollIntervalMs;
	if (isRecord(value.inputRequests)) {
		task.inputRequests = {};
		for (const [key, request] of Object.entries(value.inputRequests)) {
			if (!isRecord(request) || typeof request.method !== "string") throw new Error("Invalid input request in MCP task");
			task.inputRequests[key] = {
				method: request.method,
				...(isRecord(request.params) ? { params: request.params } : {}),
			};
		}
	}
	if (isRecord(value.result)) task.result = value.result;
	if (isRecord(value.error)) task.error = value.error;
	return task;
}

/** Whether tasks requests may be sent to the server `client` is connected to. */
export function supportsTasks(client: McpClient): boolean {
	return isRecord(client.serverCapabilities?.extensions?.[TASKS_EXTENSION]);
}

/** `Mcp-Name` carries the task ID, so intermediaries route to the instance that holds the task. */
const taskHeaders = (taskId: string) => ({ "Mcp-Name": encodeHeaderValue(taskId) });

export async function getTask(client: McpClient, taskId: string, options: McpRequestOptions = {}): Promise<Task> {
	return readTask(await client.request("tasks/get", { taskId }, { ...options, headers: taskHeaders(taskId) }));
}

export async function cancelTask(client: McpClient, taskId: string, options: McpRequestOptions = {}): Promise<void> {
	await client.request("tasks/cancel", { taskId }, { ...options, headers: taskHeaders(taskId) });
}

/** The tasks pi knows of, kept in a private file that every pi process of the agent directory shares. */
export class TaskTracker {
	private records = new Map<string, TaskRecord>();
	private file: string | undefined;

	/** Load the tasks in `file`, or keep them in memory only when it is undefined. */
	open(file: string | undefined): void {
		this.file = file;
		this.records = this.stored();
	}

	private stored(): Map<string, TaskRecord> {
		const records = new Map<string, TaskRecord>();
		if (!this.file) return records;
		try {
			const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
			for (const item of Array.isArray(parsed) ? parsed : []) {
				if (
					isRecord(item) &&
					typeof item.server === "string" &&
					typeof item.taskId === "string" &&
					STATUSES.includes(item.status as TaskStatus)
				) {
					records.set(`${item.server}\0${item.taskId}`, item as unknown as TaskRecord);
				}
			}
		} catch {
			// No tasks yet, or a damaged file: start empty.
		}
		return records;
	}

	list(server?: string): TaskRecord[] {
		return [...this.records.values()].filter((record) => server === undefined || record.server === server);
	}

	/** Tasks that had not finished when they were last seen. */
	unfinished(): TaskRecord[] {
		return this.list().filter((record) => !TERMINAL.includes(record.status));
	}

	update(server: string, task: Task, tool?: string): void {
		const key = `${server}\0${task.taskId}`;
		const previous = this.records.get(key);
		// Re-inserted, so the most recently updated tasks are the ones kept.
		this.records.delete(key);
		this.records.set(key, {
			server,
			taskId: task.taskId,
			...(tool ?? previous?.tool ? { tool: tool ?? previous?.tool } : {}),
			status: task.status,
			...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
			...(task.createdAt ?? previous?.createdAt ? { createdAt: task.createdAt ?? previous?.createdAt } : {}),
			...(task.lastUpdatedAt ? { lastUpdatedAt: task.lastUpdatedAt } : {}),
		});
		this.save(key);
	}

	/** Write the record of `key` into the file, keeping what other pi processes wrote there. */
	private save(key: string): void {
		const record = this.records.get(key);
		if (record) {
			const merged = this.stored();
			merged.delete(key);
			merged.set(key, record);
			this.records = merged;
		}
		while (this.records.size > MAX_RECORDS) this.records.delete(this.records.keys().next().value as string);
		if (!this.file) return;
		try {
			mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
			const temporary = `${this.file}.${process.pid}.tmp`;
			writeFileSync(temporary, JSON.stringify([...this.records.values()]), { mode: 0o600 });
			renameSync(temporary, this.file);
		} catch {
			// The tasks still run; they are only not remembered across a restart.
		}
	}
}

export interface TaskResolverOptions {
	server: string;
	tracker: TaskTracker;
	/** Floor of the poll interval, whatever the server suggests. */
	minPollMs: number;
}

/**
 * Make `client` complete tool calls that the server turned into tasks. Call it once per client,
 * before it connects.
 */
export function installTaskResolver(client: McpClient, options: TaskResolverOptions): void {
	const { server, tracker } = options;
	client.setExtensionResultResolver("task", async (created, context) => {
		// The extension defines task results for tool calls only.
		if (context.method !== "tools/call") throw new Error(`MCP ${context.method} returned a task, which it may not`);
		const { signal } = context;
		const toolName = typeof context.params?.name === "string" ? context.params.name : undefined;
		let task = readTask(created);
		tracker.update(server, task, toolName);

		// Servers may push the task's state; polling goes on regardless, so a server that does not is fine.
		let wake = () => {};
		let pushed: Task | undefined;
		const stopListening = client.onNotification("notifications/tasks", (params) => {
			if (!isRecord(params) || params.taskId !== task.taskId) return;
			try {
				pushed = readTask(params);
				wake();
			} catch {
				// A malformed push is ignored; the next poll tells.
			}
		});
		const subscription = new AbortController();
		void client
			.listen({ taskIds: [task.taskId] } as SubscriptionFilter, { signal: subscription.signal })
			.then((listening) => listening.closed)
			.catch(() => undefined);

		const answered = new Set<string>();
		let reported = "";
		let polls = 0;
		const report = () => {
			const text = task.statusMessage ?? (task.status === "input_required" ? "Waiting for input" : `Task ${task.status}`);
			if (text === reported) return;
			reported = text;
			context.options.onProgress?.({ progressToken: task.taskId, progress: polls, message: text });
		};

		try {
			let failures = 0;
			for (;;) {
				tracker.update(server, task);
				if (task.status === "completed") {
					if (!task.result) throw new Error("MCP task completed without a result");
					return task.result;
				}
				if (task.status === "failed") {
					const error = task.error ?? {};
					throw new McpError(
						typeof error.code === "number" ? error.code : -32603,
						typeof error.message === "string" ? error.message : (task.statusMessage ?? "MCP task failed"),
						error.data,
					);
				}
				if (task.status === "cancelled") {
					throw new Error(`The server cancelled the task${task.statusMessage ? `: ${task.statusMessage}` : ""}`);
				}
				report();
				if (task.status === "input_required" && task.inputRequests) {
					// Each request is answered once, however often the server repeats it while it catches up.
					const outstanding = Object.entries(task.inputRequests).filter(([key]) => !answered.has(key));
					if (outstanding.length > 0) {
						const inputResponses = await client.answerInputRequests(Object.fromEntries(outstanding), signal);
						for (const [key] of outstanding) answered.add(key);
						await client.request(
							"tasks/update",
							{ taskId: task.taskId, inputResponses },
							{ signal, headers: taskHeaders(task.taskId) },
						);
					}
				}
				if (!pushed) {
					const wait = Math.max(options.minPollMs, task.pollIntervalMs ?? DEFAULT_POLL_MS);
					const waiting = new AbortController();
					wake = () => waiting.abort();
					await sleep(Math.min(wait, MAX_TIMER_MS), undefined, {
						signal: AbortSignal.any([signal, waiting.signal]),
					}).catch(() => undefined);
				}
				if (signal.aborted) throw new McpAbortError();
				if (pushed) {
					task = pushed;
					pushed = undefined;
					continue;
				}
				polls++;
				try {
					task = await getTask(client, task.taskId, { signal });
					failures = 0;
				} catch (error) {
					if (signal.aborted) throw new McpAbortError();
					// The server answered: the task is gone or the request is refused. Asking again does not help.
					if (error instanceof McpError || ++failures >= MAX_POLL_FAILURES) throw error;
				}
			}
		} catch (error) {
			if (signal.aborted && !TERMINAL.includes(task.status)) {
				// Cancellation is a request of its own; `notifications/cancelled` does not cancel tasks.
				await cancelTask(client, task.taskId, { timeoutMs: 5_000 }).then(
					() => tracker.update(server, { ...task, status: "cancelled", statusMessage: "Cancelled by pi" }),
					() => undefined,
				);
			}
			throw error;
		} finally {
			stopListening();
			subscription.abort();
		}
	});
}
