/** Calling MCP tools: naming, schemas, results as the model and scripts see them, errors, hooks. */
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { call, cleanup, PROBE_PATH, say, script, startPi, startServer } from "../harness.ts";

afterEach(cleanup);

async function direct(options: Parameters<typeof startPi>[0] = {}) {
	const server = await startServer();
	const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } }, ...options });
	return { server, pi };
}

describe("direct tools", () => {
	it("declares every tool as mcp__<server>__<tool> with the server's schema and description", async () => {
		const { server, pi } = await direct();
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		const names = server.tools.map((tool) => `mcp__docs__${tool.name}`);
		expect(pi.model.declaredTools).toEqual(expect.arrayContaining(names));
		const add = pi.model.declaredTool("mcp__docs__add");
		expect(add?.description).toBe("Add two numbers.");
		expect(add?.parameters).toMatchObject({
			type: "object",
			properties: { a: { type: "number" }, b: { type: "number" } },
			required: ["a", "b"],
		});
		// The first prompt waited for the server: nothing had to be declared later.
		expect(pi.model.requests).toHaveLength(1);
	});

	it("passes arguments to the server and its text back to the model", async () => {
		const { server, pi } = await direct();
		pi.model.script(call("mcp__docs__add", { a: 2, b: 40 }), say("42"));
		await pi.prompt("add");
		expect(server.received("tools/call")[0]?.params).toMatchObject({ name: "add", arguments: { a: 2, b: 40 } });
		expect(pi.model.toolResults).toEqual(["sum is 42"]);
		expect(pi.toolCalls[0]).toMatchObject({ toolName: "mcp__docs__add", isError: false });
	});

	it("reports a result with isError as a failed call, with the server's text", async () => {
		const { pi } = await direct();
		pi.model.script(call("mcp__docs__fail"), say("sorry"));
		await pi.prompt("try");
		expect(pi.toolCalls[0]).toMatchObject({ toolName: "mcp__docs__fail", isError: true, text: "it broke" });
		expect(pi.model.toolResults).toEqual(["it broke"]);
	});

	it("reports a JSON-RPC error as a failed call", async () => {
		const { server, pi } = await direct();
		server.tools.find((tool) => tool.name === "echo")!.run = () => {
			throw new Error("database is down");
		};
		pi.model.script(call("mcp__docs__echo", { text: "x" }), say("sorry"));
		await pi.prompt("try");
		expect(pi.toolCalls[0]?.isError).toBe(true);
		expect(pi.toolCalls[0]?.text).toContain("database is down");
	});

	it("rejects arguments that do not match the schema without calling the server", async () => {
		const { server, pi } = await direct();
		pi.model.script(call("mcp__docs__add", { a: "two" }), say("oops"));
		await pi.prompt("add");
		expect(pi.toolCalls[0]?.isError).toBe(true);
		expect(server.received("tools/call")).toEqual([]);
	});

	it("gives the model images as images", async () => {
		const { pi } = await direct();
		pi.model.script(call("mcp__docs__image"), say("a pixel"));
		await pi.prompt("show");
		expect(pi.toolCalls[0]?.result.content).toEqual([expect.objectContaining({ type: "image", mimeType: "image/png" })]);
	});

	it("cuts the middle out of long text and saves the whole text to a file", async () => {
		const { pi } = await direct();
		pi.model.script(call("mcp__docs__big"), say("long"));
		await pi.prompt("big");
		const [result] = pi.model.toolResults;
		expect(result).toMatch(/^Warning: truncated output \(original token count: 15003\)\nTotal output lines: 1\n\nSTART x+…\d+ chars truncated…x+ END\n\n\[Full output: /);
		expect(Buffer.byteLength(result ?? "")).toBeLessThan(25_000);
		const path = pi.toolCalls[0]?.result.details.fullOutputPath as string;
		expect(result).toContain(path);
		expect(readFileSync(path, "utf8")).toBe(`START ${"x".repeat(60_000)} END`);
	});

	it("names read_mcp_resource for resource links", async () => {
		const { pi } = await direct();
		pi.model.script(call("mcp__docs__link"), say("ok"));
		await pi.prompt("link");
		expect(pi.model.toolResults[0]).toContain("test://notes/readme");
		expect(pi.model.toolResults[0]).toContain("read_mcp_resource");
		expect(pi.model.toolResults[0]).toContain("docs");
	});

	it("shows progress while a call runs", async () => {
		const { pi } = await direct();
		pi.model.script(call("mcp__docs__slow", { steps: 3, delayMs: 5 }), say("ok"));
		await pi.prompt("wait");
		expect(pi.toolUpdates).toEqual(["step 1 of 3", "step 2 of 3", "step 3 of 3"]);
		expect(pi.model.toolResults).toEqual(["done after 3 steps"]);
	});

	it("cancels the request on the server when the user aborts", async () => {
		const { server, pi } = await direct();
		pi.model.script(call("mcp__docs__slow", { steps: 1, delayMs: 30_000 }), say("unreachable"));
		await pi.send({ type: "prompt", message: "wait" });
		await pi.until(() => server.received("tools/call").length === 1, "the call to reach the server");
		await pi.send({ type: "abort" });
		await pi.until(() => pi.events.some((event) => event.type === "agent_settled"), "the run to settle");
		await pi.until(() => server.received("notifications/cancelled").length === 1, "the cancellation to reach the server");
		expect(server.received("notifications/cancelled")[0]?.params.requestId).toBe(server.received("tools/call")[0]?.id);
	});

	it("answers the server's roots/list with the session directory", async () => {
		const { pi } = await direct();
		pi.model.script(call("mcp__docs__roots"), say("ok"));
		await pi.prompt("roots");
		const roots = JSON.parse(pi.model.toolResults[0] ?? "null");
		expect(roots).toEqual([{ uri: expect.stringMatching(/^file:\/\/.*\/project$/), name: "project" }]);
	});

	it("gives tools with colliding sanitized names a hash suffix each", async () => {
		const { server, pi } = await direct();
		server.tools = [
			{ name: "get.item", inputSchema: { type: "object" }, run: () => ({ content: [{ type: "text", text: "dot" }] }) },
			{ name: "get-item", inputSchema: { type: "object" }, run: () => ({ content: [{ type: "text", text: "dash" }] }) },
		];
		await pi.command("/mcp reconnect docs");
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		const names = pi.model.declaredTools.filter((name) => name.startsWith("mcp__docs__"));
		expect(names).toHaveLength(2);
		for (const name of names) expect(name).toMatch(/^mcp__docs__get_item_[0-9a-f]+$/);
		expect(new Set(names).size).toBe(2);
	});

	it("writes server log messages to mcp.log", async () => {
		const { pi } = await direct();
		pi.model.script(call("mcp__docs__log", { message: "disk almost full" }), say("ok"));
		await pi.prompt("log");
		await pi.until(() => existsSync(`${pi.agentDir}/mcp.log`), "mcp.log to be written");
		expect(pi.readAgentFile("mcp.log")).toMatch(/^\S+ \[docs\] warning test: disk almost full\n$/);
	});
});

describe("the tool pipeline", () => {
	it("runs other extensions' tool_call hooks for MCP tools, which can block them", async () => {
		const { server, pi } = await direct({ extensions: [PROBE_PATH], env: { PI_MCP_E2E_BLOCK: "mcp__docs__fail" } });
		pi.model.script(
			{ call: [{ name: "mcp__docs__fail", arguments: {} }, { name: "mcp__docs__echo", arguments: { text: "allowed" } }] },
			say("ok"),
		);
		await pi.prompt("go");
		expect(pi.toolCalls[0]).toMatchObject({ toolName: "mcp__docs__fail", isError: true });
		expect(pi.toolCalls[0]?.text).toContain("Blocked by the test permission gate");
		expect(pi.model.toolResults[1]).toBe("echo: allowed");
		expect(server.received("tools/call").map((request) => request.params.name)).toEqual(["echo"]);
		expect(pi.busEvents.filter((event) => event.topic === "tool_call").map((event) => event.data.toolName)).toEqual([
			"mcp__docs__fail",
			"mcp__docs__echo",
		]);
	});

	it("reports the server's annotations to other extensions", async () => {
		const { pi } = await direct({ extensions: [PROBE_PATH] });
		await pi.untilConnected("docs");
		const [shown] = await pi.command("/probe-tools mcp__docs__");
		const tools = JSON.parse(shown?.message ?? "[]") as { name: string; annotations?: unknown; exposure: string }[];
		expect(tools.find((tool) => tool.name === "mcp__docs__add")).toMatchObject({
			exposure: "direct",
			annotations: { readOnlyHint: true },
		});
		expect(tools.find((tool) => tool.name === "mcp__docs__fail")?.annotations).toEqual({ destructiveHint: true });
		expect(tools.find((tool) => tool.name === "mcp__docs__echo")?.annotations).toBeUndefined();
	});
});

describe("codemode scripts", () => {
	it("call MCP tools and get the whole result, never truncated", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url } } });
		pi.model.script(
			script(`
				const sum = await tools.mcp__docs__add({ a: 1, b: 2 });
				const big = await tools.mcp__docs__big({});
				const failed = await tools.mcp__docs__fail({});
				return { sum: sum.structuredContent, text: sum.content[0].text, bigLength: big.content[0].text.length, failed: failed.isError, why: failed.content[0].text };
			`),
			say("done"),
		);
		await pi.prompt("compute");
		expect(pi.model.scriptOutput).toEqual({
			sum: { sum: 3 },
			text: "sum is 3",
			bigLength: 60_010,
			failed: true,
			why: "it broke",
		});
	});

	it("find tools with searchTools() and server instructions with describeNamespace()", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, description: "Product documentation" } } });
		pi.model.script(
			script(`
				const found = await searchTools("add two numbers", { limit: 3 });
				const namespace = await describeNamespace("docs");
				return { found: found.map((tool) => tool.name), description: namespace.description, instructions: namespace.instructions, hasEcho: namespace.tools.includes("mcp__docs__echo") };
			`),
			say("done"),
		);
		await pi.prompt("look");
		const result = pi.model.scriptOutput;
		expect(result.found).toContain("mcp__docs__add");
		expect(result).toMatchObject({
			description: "Product documentation",
			instructions: "Test server for MCP clients.\nIts tools have no side effects.",
			hasEcho: true,
		});
	});
});
