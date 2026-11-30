/** MCP Tasks (`io.modelcontextprotocol/tasks`): tool calls a server runs as a task, polled to their result. */
import { afterEach, describe, expect, it } from "vitest";
import { call, cleanup, type Dialog, type DialogAnswer, eventually, say, script, startPi, startServer, TARGET } from "../harness.ts";

afterEach(cleanup);

const TASKS = "io.modelcontextprotocol/tasks";
const META = "io.modelcontextprotocol/";

async function setup(
	options: { mode?: "stateless" | "legacy"; disable?: string[]; onDialog?: (dialog: Dialog) => DialogAnswer; exposure?: string } = {},
) {
	const server = await startServer({ mode: options.mode ?? "stateless", disable: options.disable });
	const pi = await startPi({
		servers: { hub: { url: server.url, exposure: options.exposure ?? "direct" } },
		...(options.onDialog ? { onDialog: options.onDialog } : {}),
	});
	await pi.untilConnected("hub");
	return { server, pi };
}

describe.skipIf(TARGET === "builtin")("MCP Tasks", () => {
	it("declares the extension with every request", async () => {
		const { server } = await setup();
		for (const request of server.requests.filter((item) => item.era === "stateless")) {
			expect(request.params._meta[`${META}clientCapabilities`].extensions, request.method).toMatchObject({ [TASKS]: {} });
		}
	});

	it("polls a task to its result, which the model gets as the tool's result", async () => {
		const { server, pi } = await setup();
		pi.model.script(call("mcp__hub__long_job", { steps: 3, delayMs: 30 }), say("ok"));
		await pi.prompt("run the job");
		expect(pi.model.toolResults).toEqual(["job finished after 3 steps"]);
		// One call created the task; it was not sent again.
		expect(server.received("tools/call")).toHaveLength(1);
		const polls = server.received("tasks/get");
		expect(polls.length).toBeGreaterThan(0);
		const [taskId] = [...server.tasks.keys()];
		for (const poll of polls) {
			expect(poll.params.taskId).toBe(taskId);
			// The task ID is mirrored into `Mcp-Name`, for routing to the instance that holds the task.
			expect(poll.headers["mcp-name"]).toBe(taskId);
			expect(poll.headers["mcp-method"]).toBe("tasks/get");
		}
		// The server's status messages are shown while the call runs.
		expect(pi.toolUpdates.some((update) => /step \d of 3/.test(update))).toBe(true);
	});

	it("gets the result from codemode scripts too", async () => {
		const { pi } = await setup({ exposure: "codemode" });
		pi.model.script(script("return await tools.mcp__hub__long_job({ steps: 1, delayMs: 10 });"), say("ok"));
		await pi.prompt("run the job");
		expect(JSON.stringify(pi.model.scriptOutput)).toContain("job finished after 1 steps");
	});

	it("waits no shorter than the server's poll interval", async () => {
		const { server, pi } = await setup();
		server.taskPollMs = 150;
		pi.model.script(call("mcp__hub__long_job", { steps: 1, delayMs: 400 }), say("ok"));
		await pi.prompt("run the job");
		expect(pi.model.toolResults).toEqual(["job finished after 1 steps"]);
		// 400 ms of work at one poll per 150 ms.
		expect(server.received("tasks/get").length).toBeLessThanOrEqual(4);
	});

	it("takes pushed task states when the server sends them", async () => {
		const { server, pi } = await setup();
		server.pushTasks = true;
		server.taskPollMs = 10_000;
		pi.model.script(call("mcp__hub__long_job", { steps: 2, delayMs: 30 }), say("ok"));
		await pi.prompt("run the job");
		// Well before the first poll was due.
		expect(pi.model.toolResults).toEqual(["job finished after 2 steps"]);
		expect(server.received("tasks/get")).toHaveLength(0);
		const listen = server.received("subscriptions/listen").find((request) => request.params.notifications.taskIds);
		expect(listen?.params.notifications.taskIds).toEqual([...server.tasks.keys()]);
	});

	it("reports a tool error of a completed task as a tool error", async () => {
		const { pi } = await setup();
		pi.model.script(call("mcp__hub__long_job", { outcome: "error" }), say("ok"));
		await pi.prompt("run the job");
		expect(pi.model.toolResults).toEqual(["the job reported a problem"]);
		expect(pi.events.findLast((event) => event.type === "tool_execution_end")?.isError).toBe(true);
	});

	it("reports the error of a failed task", async () => {
		const { pi } = await setup();
		pi.model.script(call("mcp__hub__long_job", { outcome: "fail" }), say("ok"));
		await pi.prompt("run the job");
		expect(pi.model.toolResults.at(-1)).toContain("The job crashed");
		expect(pi.events.findLast((event) => event.type === "tool_execution_end")?.isError).toBe(true);
	});

	it("answers the input requests of a task with tasks/update, once", async () => {
		const { server, pi } = await setup({ onDialog: (dialog) => (dialog.method === "confirm" ? true : "yes") });
		pi.model.script(call("mcp__hub__long_job", { outcome: "input" }), say("ok"));
		await pi.prompt("run the job");
		expect(pi.model.toolResults).toEqual(['job finished: accept {"approve":true}']);
		expect(pi.dialogs[0]).toMatchObject({ method: "confirm", message: expect.stringContaining("Finish the job?") });
		const updates = server.received("tasks/update");
		expect(updates).toHaveLength(1);
		const [taskId] = [...server.tasks.keys()];
		expect(updates[0]?.params).toMatchObject({
			taskId,
			inputResponses: { approval: { action: "accept", content: { approve: true } } },
		});
		expect(updates[0]?.headers["mcp-name"]).toBe(taskId);
	});

	it("cancels the task with tasks/cancel when the tool call is aborted", async () => {
		const { server, pi } = await setup();
		pi.model.script(call("mcp__hub__long_job", { outcome: "never" }), say("stopped"));
		await pi.send({ type: "prompt", message: "run the job" });
		await eventually(() => server.received("tasks/get").length > 0, "pi to poll the task");
		await pi.send({ type: "abort" });
		const [cancel] = await eventually(() => {
			const received = server.received("tasks/cancel");
			return received.length > 0 && received;
		}, "pi to cancel the task");
		const [taskId] = [...server.tasks.keys()];
		expect(cancel?.params.taskId).toBe(taskId);
		expect(server.tasks.get(taskId as string)?.task.status).toBe("cancelled");
		// Tasks are not cancelled the way requests are.
		expect(server.received("notifications/cancelled")).toHaveLength(0);
	});

	it("fails the tool call when the server no longer knows the task", async () => {
		const { server, pi } = await setup();
		pi.model.script(call("mcp__hub__long_job", { outcome: "never" }), say("ok"));
		await pi.send({ type: "prompt", message: "run the job" });
		await eventually(() => server.received("tasks/get").length > 0, "pi to poll the task");
		const [taskId] = [...server.tasks.keys()];
		server.expireTask(taskId as string);
		await pi.until(() => pi.events.some((event) => event.type === "agent_settled"), "the run to settle");
		expect(pi.model.toolResults.at(-1)).toContain("Unknown task");
	});

	it("remembers tasks, and looks them up and cancels them on request", async () => {
		const { server, pi } = await setup();
		pi.model.script(call("mcp__hub__long_job", { steps: 1 }), say("ok"));
		await pi.prompt("run the job");
		const [taskId] = [...server.tasks.keys()];
		const [listed] = await pi.command("/mcp tasks");
		expect(listed?.message).toBe(`hub ${taskId}: completed (long_job) step 1 of 1`);

		const [shown] = await pi.command(`/mcp task hub ${taskId}`);
		expect(shown?.message).toContain('"status":"completed"');
		expect(shown?.message).toContain("job finished after 1 steps");

		// A later session of the same agent directory still knows the task.
		await pi.stop();
		const second = await startPi({ reuse: pi });
		await second.untilConnected("hub");
		expect((await second.command("/mcp tasks"))[0]?.message).toContain(`hub ${taskId}: completed`);
		second.model.script(call("mcp_next_catalog", { server: "hub", method: "tasks/get", params: { taskId } }), say("ok"));
		await second.prompt("what became of the job?");
		expect(second.model.toolResults.at(-1)).toContain("job finished after 1 steps");

		const [refused] = await second.command("/mcp task hub nope");
		expect(refused).toMatchObject({ level: "error", message: expect.stringContaining("Unknown task") });
		const [cancelled] = await second.command(`/mcp task-cancel hub ${taskId}`);
		expect(cancelled?.message).toBe(`Asked hub to cancel task ${taskId}.`);
		expect(server.received("tasks/cancel").at(-1)?.params.taskId).toBe(taskId);
	});

	it("gets a plain result from servers that do not offer tasks", async () => {
		for (const options of [{ mode: "legacy" as const }, { disable: ["tasks"] }]) {
			const { server, pi } = await setup(options);
			pi.model.script(call("mcp__hub__long_job", { steps: 1 }), say("ok"));
			await pi.prompt("run the job");
			expect(pi.model.toolResults).toEqual(["job finished after 1 steps"]);
			expect(server.received("tasks/get")).toHaveLength(0);
			await cleanup();
		}
	});
});
