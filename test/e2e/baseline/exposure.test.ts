/** How tools reach the model: `exposure`, `toolExposure`, the `mcp_servers` section, `--tools`. */
import { afterEach, describe, expect, it } from "vitest";
import { call, cleanup, PROBE_PATH, say, script, startPi, startServer } from "../harness.ts";

afterEach(cleanup);

const mcpTools = (names: string[]) => names.filter((name) => name.startsWith("mcp__"));

describe("exposure", () => {
	it("codemode (the default): tools are not declared; the codemode tool and the server listing are", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, description: "Product documentation\nsecond line" } } });
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(mcpTools(pi.model.declaredTools)).toEqual([]);
		expect(pi.model.declaredTools).toContain("codemode");
		expect(pi.model.declaredTools).not.toContain("tool_search");
		// The codemode description does not list MCP tools, so it does not change as servers connect.
		expect(pi.model.declaredTool("codemode")?.description).not.toContain("mcp__docs");
		expect(pi.model.transcript).toContain(
			"MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts.\n- mcp__docs (codemode): Product documentation",
		);
		expect(pi.model.transcript).not.toContain("second line");
	});

	it("lists a connected codemode server once, in the codemode section, with the first line of its instructions", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url } } });
		await pi.untilConnected("docs");
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(pi.model.transcript).toContain("- mcp__docs: Test server for MCP clients.");
		expect(pi.model.transcript).not.toContain("- mcp__docs (codemode)");
		expect(pi.model.transcript).not.toContain("Its tools have no side effects.");
	});

	it("does not activate codemode when autoEnableCodemode is false, and says the tools are unreachable", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url } }, mcpConfig: { autoEnableCodemode: false } });
		const warning = await pi.untilNotified("MCP tools are only reachable");
		expect(warning.message).toContain("(autoEnableCodemode is false)");
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(pi.model.declaredTools).not.toContain("codemode");
	});

	it("deferred: tool_search loads tools, which the model then calls directly", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "deferred" } } });
		pi.model.script(
			call("tool_search", { query: "add two numbers" }),
			(request) => {
				const declared = (request.tools as { function: { name: string } }[]).map((tool) => tool.function.name);
				return declared.includes("mcp__docs__add") ? call("mcp__docs__add", { a: 20, b: 22 }) : say("add was not loaded");
			},
			say("42"),
		);
		await pi.prompt("add");
		expect(pi.model.requests[0]?.tools.map((tool: any) => tool.function.name)).toContain("tool_search");
		expect(mcpTools(pi.model.requests[0]?.tools.map((tool: any) => tool.function.name))).toEqual([]);
		expect(pi.model.toolResults.at(-1)).toBe("sum is 42");
		expect(pi.model.transcript).toContain("Load the tools of `tool_search` servers with `tool_search`.\n- mcp__docs (tool_search)");
		expect(pi.model.declaredTools).not.toContain("codemode");
	});

	it("direct: tools are declared, and the server is not listed in the system prompt", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(mcpTools(pi.model.declaredTools)).toHaveLength(server.tools.length);
		expect(pi.model.transcript).not.toContain("MCP servers whose tools are not declared");
		expect(pi.model.declaredTools).not.toContain("codemode");
	});

	it("hidden: tools are registered but neither declared nor callable from scripts", async () => {
		const server = await startServer();
		const other = await startServer();
		const pi = await startPi({
			servers: { secret: { url: server.url, exposure: "hidden" }, open: { url: other.url } },
			extensions: [PROBE_PATH],
		});
		await pi.untilConnected("secret");
		pi.model.script(
			script(`
				const names = ALL_TOOLS.map((tool) => tool.name);
				let error;
				try { await tools.mcp__secret__echo({ text: "x" }); } catch (e) { error = String(e.message ?? e); }
				return { secret: names.filter((name) => name.startsWith("mcp__secret")).length, open: names.includes("mcp__open__echo"), error };
			`),
			say("done"),
		);
		await pi.prompt("try");
		expect(pi.model.scriptOutput).toMatchObject({ secret: 0, open: true });
		expect(pi.model.scriptOutput.error).toBeTruthy();
		expect(server.received("tools/call")).toEqual([]);
		// The server listing names only the server whose tools can be reached.
		expect(pi.model.transcript).toContain("- mcp__open: ");
		expect(pi.model.transcript).not.toContain("- mcp__secret");
		const [shown] = await pi.command("/probe-tools mcp__secret__echo");
		expect(JSON.parse(shown?.message ?? "[]")).toEqual([{ name: "mcp__secret__echo", exposure: "hidden" }]);
	});

	it("accepts codemode-deferred as another name for codemode", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "codemode-deferred" } } });
		expect(await pi.untilConnected("docs")).toMatch(/\(codemode\)$/);
	});

	it("rejects an unknown exposure", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "everywhere" } } });
		expect((await pi.untilNotified("MCP servers need attention")).message).toContain("exposure");
	});
});

describe("toolExposure", () => {
	it("overrides the server's exposure per tool: exact names win, then the first pattern", async () => {
		const server = await startServer();
		const pi = await startPi({
			servers: {
				docs: {
					url: server.url,
					exposure: "hidden",
					toolExposure: { echo: "direct", "ad*": "direct", "*": "hidden", add: "codemode", fail: "deferred" },
				},
			},
			extensions: [PROBE_PATH],
		});
		pi.model.script(
			script(`const result = await tools.mcp__docs__add({ a: 1, b: 1 }); return result.structuredContent;`),
			say("done"),
		);
		await pi.prompt("go");
		// `echo` is declared; `add` is reached from the script although `ad*` says direct.
		expect(mcpTools(pi.model.declaredTools)).toEqual(["mcp__docs__echo"]);
		expect(pi.model.scriptOutput).toEqual({ sum: 2 });
		const [shown] = await pi.command("/probe-tools mcp__docs__");
		const exposures = Object.fromEntries(
			(JSON.parse(shown?.message ?? "[]") as { name: string; exposure: string }[]).map((tool) => [tool.name, tool.exposure]),
		);
		expect(exposures).toMatchObject({
			mcp__docs__echo: "direct",
			mcp__docs__add: "deferred",
			mcp__docs__fail: "deferred",
			mcp__docs__whoami: "hidden",
		});
	});

	it("waits for a server with one direct tool before the first prompt", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, toolExposure: { echo: "direct" } } } });
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(mcpTools(pi.model.requests[0]?.tools.map((tool: any) => tool.function.name))).toEqual(["mcp__docs__echo"]);
	});
});

describe("--tools and --exclude-tools", () => {
	it("an allowlist without MCP entries keeps MCP tools for scripts, but does not declare them", async () => {
		const server = await startServer();
		const pi = await startPi({
			servers: { docs: { url: server.url }, loud: { url: server.url, exposure: "direct" } },
			args: ["--tools", "read,codemode"],
		});
		pi.model.script(
			script(`
				const kept = (await tools.mcp__docs__echo({ text: "kept" })).content[0].text;
				return { kept, direct: ALL_TOOLS.some((tool) => tool.name === "mcp__loud__echo") };
			`),
			say("ok"),
		);
		await pi.prompt("hello");
		expect(pi.model.declaredTools).toEqual(["read", "codemode"]);
		// Direct tools are callable only while declared, so the allowlist removes them altogether.
		expect(pi.model.scriptOutput).toEqual({ kept: "echo: kept", direct: false });
	});

	it("keeps only the MCP tools an entry names", async () => {
		const server = await startServer();
		const pi = await startPi({
			servers: { docs: { url: server.url, exposure: "direct" } },
			args: ["--tools", "read,mcp__docs__e*"],
		});
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(mcpTools(pi.model.declaredTools).sort()).toEqual(["mcp__docs__echo", "mcp__docs__env"]);
	});

	it("removes the MCP tools --exclude-tools names", async () => {
		const server = await startServer();
		const pi = await startPi({
			servers: { docs: { url: server.url, exposure: "direct" } },
			args: ["--exclude-tools", "mcp__docs__f*,mcp__docs__crash"],
		});
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		const declared = mcpTools(pi.model.declaredTools);
		expect(declared).not.toContain("mcp__docs__fail");
		expect(declared).not.toContain("mcp__docs__crash");
		expect(declared).toContain("mcp__docs__echo");
	});
});
