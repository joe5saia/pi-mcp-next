/** The resource tools: `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`. */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { call, cleanup, say, script, startPi, startServer } from "../harness.ts";

afterEach(cleanup);

const RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

describe("resource tools", () => {
	it("are declared when a direct server offers resources", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(pi.model.declaredTools).toEqual(expect.arrayContaining(RESOURCE_TOOLS));
		expect(await pi.untilConnected("docs")).toMatch(/^docs: connected, \d+ tools \(direct\)$/);
	});

	it("are absent when no server offers resources", async () => {
		const server = await startServer({ disable: ["resources"] });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		for (const name of RESOURCE_TOOLS) expect(pi.model.declaredTools).not.toContain(name);
	});

	it("are reached from scripts for codemode servers, not declared", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url } } });
		// A script waits only for the servers it names (`mcp__docs`); this one names none.
		await pi.untilConnected("docs");
		pi.model.script(
			script(`const read = await tools.read_mcp_resource({ server: "docs", uri: "test://notes/readme" }); return read;`),
			say("done"),
		);
		await pi.prompt("read");
		for (const name of RESOURCE_TOOLS) expect(pi.model.declaredTools).not.toContain(name);
		expect(pi.model.scriptOutput).toEqual({
			server: "docs",
			uri: "test://notes/readme",
			contents: [{ uri: "test://notes/readme", mimeType: "text/markdown", text: "# Readme\n\nHello from the test server.\n" }],
		});
	});

	it("list the resources of every server, without MCP App user interfaces", async () => {
		const first = await startServer();
		const second = await startServer({ disable: ["resources"] });
		const pi = await startPi({
			servers: { docs: { url: first.url, exposure: "direct" }, plain: { url: second.url, exposure: "direct" } },
		});
		pi.model.script(call("list_mcp_resources"), say("ok"));
		await pi.prompt("list");
		expect(JSON.parse(pi.model.toolResults[0] ?? "null")).toEqual({
			resources: [
				{ server: "docs", uri: "test://notes/readme", name: "readme", mimeType: "text/markdown" },
				{ server: "docs", uri: "test://data/blob.bin", name: "blob", mimeType: "application/octet-stream" },
			],
		});
	});

	it("list resource templates", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(call("list_mcp_resource_templates", { server: "docs" }), say("ok"));
		await pi.prompt("list");
		expect(JSON.parse(pi.model.toolResults[0] ?? "null")).toEqual({
			server: "docs",
			resourceTemplates: [{ server: "docs", uriTemplate: "test://notes/{name}", name: "note", mimeType: "text/markdown" }],
		});
	});

	it("give the model text resources as text", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(call("read_mcp_resource", { server: "docs", uri: "test://notes/readme" }), say("ok"));
		await pi.prompt("read");
		expect(pi.model.toolResults).toEqual(["# Readme\n\nHello from the test server.\n"]);
		expect(server.received("resources/read")[0]?.params.uri).toBe("test://notes/readme");
	});

	it("save binary resources to a file and give the model its path", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(call("read_mcp_resource", { server: "docs", uri: "test://data/blob.bin" }), say("ok"));
		await pi.prompt("read");
		const path = /(\/\S+pi-mcp-[0-9a-f]+\S*)/.exec(pi.model.toolResults[0] ?? "")?.[1]?.replace(/[\])."']+$/, "");
		expect(path, pi.model.toolResults[0]).toBeTruthy();
		expect([...readFileSync(path as string)]).toEqual([0, 1, 2, 3, 250]);
	});

	it("fail for an unknown server or resource", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(
			{
				call: [
					{ name: "read_mcp_resource", arguments: { server: "nope", uri: "test://notes/readme" } },
					{ name: "read_mcp_resource", arguments: { server: "docs", uri: "test://missing" } },
				],
			},
			say("ok"),
		);
		await pi.prompt("read");
		expect(pi.toolCalls.map((result) => result.isError)).toEqual([true, true]);
		expect(pi.toolCalls[1]?.text).toContain("Resource not found: test://missing");
	});

	it("retry a read once after a transient HTTP error", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		await pi.untilConnected("docs");
		server.failNext = 1;
		pi.model.script(call("read_mcp_resource", { server: "docs", uri: "test://notes/readme" }), say("ok"));
		await pi.prompt("read");
		expect(pi.toolCalls[0]?.isError).toBe(false);
	});

	it("do not retry tool calls, which the server may already have run", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		await pi.untilConnected("docs");
		server.failNext = 1;
		pi.model.script(call("mcp__docs__echo", { text: "once" }), say("ok"));
		await pi.prompt("call");
		expect(pi.toolCalls[0]?.isError).toBe(true);
		expect(server.received("tools/call")).toEqual([]);
	});
});
