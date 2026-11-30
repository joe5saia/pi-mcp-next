/** Connections over a session: startup, failures, reconnects, changing tool lists, shutdown. */
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
	call,
	cleanup,
	eventually,
	isProcessAlive,
	REGISTER_SERVER_PATH,
	say,
	script,
	startPi,
	startServer,
	stdioServer,
	TEST_SERVER_MAIN,
} from "../harness.ts";

afterEach(cleanup);

const mcpTools = (names: string[]) => names.filter((name) => name.startsWith("mcp__"));

describe("startup", () => {
	it("does not hold up the first prompt for servers whose tools are not declared", async () => {
		const server = await startServer();
		// Never answers `initialize`.
		server.dispatch = () => new Promise(() => {});
		const pi = await startPi({ servers: { stuck: { url: server.url } } });
		pi.model.script(say("hi"));
		const started = Date.now();
		await pi.prompt("hello");
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(pi.model.declaredTools).toContain("codemode");
		expect(server.received("initialize")).toHaveLength(1);
		// pi does not wait for the stuck connection to exit either.
		expect(await pi.stop()).toBe(0);
	});

	it("waits a bounded time for servers with declared tools, then says they are still connecting", async () => {
		const server = await startServer();
		const dispatch = server.dispatch.bind(server);
		server.dispatch = async (method: string, ...rest: unknown[]) => {
			if (method === "initialize") await new Promise((resolve) => setTimeout(resolve, 600));
			return dispatch(method, ...rest);
		};
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		// Well within the 10 seconds pi waits, so the tools are in the first request.
		expect(pi.model.requests).toHaveLength(1);
		expect(pi.model.declaredTools).toContain("mcp__docs__echo");
	});

	it("waits for a script's servers when the script names them", async () => {
		const server = await startServer();
		const dispatch = server.dispatch.bind(server);
		server.dispatch = async (method: string, ...rest: unknown[]) => {
			if (method === "initialize") await new Promise((resolve) => setTimeout(resolve, 400));
			return dispatch(method, ...rest);
		};
		const pi = await startPi({ servers: { docs: { url: server.url } } });
		pi.model.script(script(`return (await tools.mcp__docs__echo({ text: "late" })).content[0].text;`), say("ok"));
		await pi.prompt("call it right away");
		expect(pi.model.scriptOutput).toBe("echo: late");
	});

	it("reports a server that cannot start, with the end of its stderr", async () => {
		const pi = await startPi({
			servers: {
				broken: { command: process.execPath, args: [TEST_SERVER_MAIN, "--stdio", "--stderr-banner", "license expired", "--fail"] },
				missing: { command: "/nonexistent/mcp-server" },
			},
		});
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.message).toContain("broken: failed");
		expect(report.message).toContain("missing: failed");
		const status = await pi.status();
		expect(status).toContain("broken: failed (codemode)");
		expect(status).toContain("license expired");
	});

	it("reports an unreachable HTTP server after retrying", async () => {
		const server = await startServer();
		const url = server.url;
		await server.close();
		const pi = await startPi({ servers: { gone: { url } } });
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.message).toContain("gone: failed");
	});

	it("retries an overloaded HTTP server while connecting", async () => {
		const server = await startServer();
		server.failNext = 2;
		const pi = await startPi({ servers: { docs: { url: server.url } } });
		expect(await pi.untilConnected("docs")).toContain("connected");
		expect(pi.notifications.filter((notification) => notification.message.includes("need attention"))).toEqual([]);
	});

	it("connects to a server without tools", async () => {
		const server = await startServer({ disable: ["tools"] });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		expect(await pi.untilConnected("docs")).toBe("docs: connected, 0 tools (direct)");
		expect(server.received("tools/list")).toEqual([]);
	});
});

describe("a changing tool list", () => {
	it("adds new tools and makes withdrawn ones unreachable", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(say("one"));
		await pi.prompt("first");
		expect(pi.model.declaredTools).not.toContain("mcp__docs__deploy");

		server.addTool({ name: "deploy", description: "Deploy the site." });
		await untilToolCount(pi, server.tools.length);
		pi.model.script(call("mcp__docs__deploy"), say("two"));
		await pi.prompt("second");
		expect(pi.model.toolResults.at(-1)).toBe("deploy ran");

		server.removeTool("deploy");
		await untilToolCount(pi, server.tools.length);
		pi.model.script(say("three"));
		await pi.prompt("third");
		expect(pi.model.declaredTools).not.toContain("mcp__docs__deploy");
		expect(pi.model.declaredTools).toContain("mcp__docs__echo");
	});
});

describe("a dropped connection", () => {
	it("shows a stdio server that exited as disconnected, and starts it again on the next call", async () => {
		const pi = await startPi({ servers: { local: stdioServer([], { exposure: "direct" }) } });
		pi.model.script(call("mcp__local__crash"), say("it crashed"));
		await pi.prompt("crash");
		expect(pi.toolCalls[0]?.isError).toBe(true);
		const status = await pi.status();
		expect(status).toContain("local: disconnected, reconnects on next call (direct)");
		expect(status).toContain("test-server: crashing on request");

		pi.model.script(call("mcp__local__echo", { text: "back" }), say("ok"));
		await pi.prompt("again");
		expect(pi.model.toolResults.at(-1)).toBe("echo: back");
		expect(await pi.status()).toContain("local: connected");
	});

	it("starts a new HTTP session when the server forgot the old one, without failing the call", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		await pi.untilConnected("docs");
		server.dropSessions();
		pi.model.script(call("mcp__docs__echo", { text: "after restart" }), say("ok"));
		await pi.prompt("call");
		expect(pi.toolCalls[0]).toMatchObject({ isError: false, text: "echo: after restart" });
		expect(server.received("initialize")).toHaveLength(2);
		// The server did not know the session, so it never ran the first attempt.
		expect(server.received("tools/call")).toHaveLength(1);
	});
});

describe("/mcp reconnect", () => {
	it("connects again and reports the state", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url } } });
		await pi.untilConnected("docs");
		const shown = await pi.command("/mcp reconnect docs");
		expect(shown.at(-1)?.message).toMatch(/^Reconnected to MCP server "docs" \(connected · \d+ tools · resources\)\.$/);
		expect(server.received("initialize")).toHaveLength(2);
		// The old session was closed.
		expect(server.received("DELETE")).toHaveLength(1);
	});

	it("picks the only server when none is named, and rejects unknown names", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url } } });
		await pi.untilConnected("docs");
		expect((await pi.command("/mcp reconnect")).at(-1)?.message).toContain('Reconnected to MCP server "docs"');
		expect((await pi.command("/mcp reconnect nope")).at(-1)).toEqual({ message: 'No MCP server named "nope".', level: "error" });
	});

	it("recovers a server that failed at startup once it works", async () => {
		const server = await startServer();
		const url = server.url;
		await server.close();
		const pi = await startPi({ servers: { docs: { url } } });
		await pi.untilNotified("MCP servers need attention");
		await server.listen(Number(new URL(url).port));
		expect((await pi.command("/mcp reconnect docs")).at(-1)?.message).toContain("Reconnected");
	});
});

describe("/mcp", () => {
	it("prints the usage for an unknown subcommand", async () => {
		const pi = await startPi();
		const [shown] = await pi.command("/mcp frobnicate");
		expect(shown?.level).toBe("warning");
		expect(shown?.message).toMatch(/^Usage: \/mcp, \/mcp login \[server\], \/mcp logout \[server\], \/mcp reconnect \[server\]/);
	});
});

describe("servers registered by extensions", () => {
	it("connect like configured servers, and disconnect when unregistered", async () => {
		const server = await startServer();
		const pi = await startPi({
			extensions: [REGISTER_SERVER_PATH],
			env: { PI_MCP_E2E_REGISTER: JSON.stringify({ name: "plugin", config: { url: server.url, exposure: "direct" } }) },
		});
		expect(await pi.untilConnected("plugin")).toContain("(direct)");
		pi.model.script(call("mcp__plugin__echo", { text: "from an extension" }), say("ok"));
		await pi.prompt("call");
		expect(pi.model.toolResults).toEqual(["echo: from an extension"]);

		await pi.command("/unregister-server");
		await eventually(() => server.received("DELETE").length === 1, "the session to be closed");
		expect(await pi.status()).not.toContain("plugin:");
		pi.model.script(say("gone"));
		await pi.prompt("again");
		expect(mcpTools(pi.model.declaredTools)).toEqual([]);

		await pi.command("/register-server");
		expect(await pi.untilConnected("plugin")).toContain("connected");
	});

	it("are overridden by a server of the same name in mcp.json", async () => {
		const configured = await startServer({ name: "configured" });
		const registered = await startServer({ name: "registered" });
		const pi = await startPi({
			servers: { plugin: { url: configured.url } },
			extensions: [REGISTER_SERVER_PATH],
			env: { PI_MCP_E2E_REGISTER: JSON.stringify({ name: "plugin", config: { url: registered.url } }) },
		});
		await pi.untilConnected("plugin");
		expect(await pi.status()).toMatch(/overridden: "plugin" registered by .* is overridden by "plugin" in .*mcp\.json/);
		expect(registered.requests).toEqual([]);
	});
});

describe("shutdown", () => {
	it("stops stdio servers and closes HTTP sessions when pi exits", async () => {
		const http = await startServer();
		const pi = await startPi({ servers: { local: stdioServer([], { exposure: "direct" }), remote: { url: http.url } } });
		await pi.untilConnected("remote");
		await pi.untilConnected("local");
		const children = childPids(pi.pid as number);
		expect(children.length).toBeGreaterThan(0);
		expect(await pi.stop()).toBe(0);
		await eventually(() => children.every((pid) => !isProcessAlive(pid)), "the stdio server to exit");
		expect(http.received("DELETE")).toHaveLength(1);
	});
});

/** Wait until `/mcp` shows that pi listed the server's tools again. */
async function untilToolCount(pi: Awaited<ReturnType<typeof startPi>>, count: number): Promise<void> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const status = await pi.status();
		if (status.includes(`connected, ${count} tools`)) return;
		if (Date.now() > deadline) throw new Error(`pi did not list ${count} tools:\n${status}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/** Direct children of a process. */
function childPids(pid: number): number[] {
	try {
		return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
			.split("\n")
			.filter(Boolean)
			.map(Number);
	} catch {
		return [];
	}
}
