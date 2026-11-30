/** Where servers come from: `mcp.json`, the trusted project, and what entries may say. */
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, cleanup, say, startPi, startServer, stdioServer } from "../harness.ts";

afterEach(cleanup);

describe("mcp.json", () => {
	it("says how to add servers when none are configured", async () => {
		const pi = await startPi();
		expect(await pi.status()).toBe(
			`No MCP servers configured. Add them to ${join(pi.agentDir, "mcp.json")} or .pi/mcp.json.`,
		);
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(pi.model.declaredTools).toEqual(["read", "bash", "edit", "write"]);
		expect(pi.model.systemPrompt).not.toContain("mcp_servers");
	});

	it("connects stdio and HTTP servers side by side", async () => {
		const http = await startServer({ name: "http-server" });
		const pi = await startPi({ servers: { local: stdioServer(), remote: { url: http.url } } });
		expect(await pi.untilConnected("local")).toMatch(/^local: connected, \d+ tools \(codemode\)$/);
		expect(await pi.untilConnected("remote")).toMatch(/^remote: connected, \d+ tools \(codemode\)$/);
		expect(http.received("initialize")[0]?.params).toMatchObject({
			protocolVersion: "2025-11-25",
			clientInfo: { name: "pi" },
			capabilities: { roots: {} },
		});
	});

	it("reports invalid entries once and still connects the valid ones", async () => {
		const server = await startServer();
		const pi = await startPi({
			servers: {
				good: { url: server.url },
				"bad name!": { url: server.url },
				legacy: { type: "sse", url: "https://example.com/sse" },
				both: {},
				shell: { command: 42 },
			},
		});
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.level).toBe("warning");
		expect(report.message).toContain("bad name!");
		expect(report.message).toMatch(/legacy.*sse/i);
		expect(report.message).toContain("Run /mcp to fix.");
		expect(await pi.untilConnected("good")).toContain("connected");
		const status = await pi.status();
		expect(status.split("\n").filter((line) => line.startsWith("config error:"))).toHaveLength(4);
	});

	it("rejects server names that differ only in - and _", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { "my-server": { url: server.url }, my_server: { url: server.url } } });
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.message).toContain('server "my_server" conflicts with "my-server"');
	});

	it("reports a file that is not JSON", async () => {
		const pi = await startPi({ agentFiles: { "mcp.json": "{ not json" } });
		expect((await pi.untilNotified("MCP servers need attention")).message).toContain("mcp.json");
	});

	it("keeps disabled servers listed without connecting to them", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { off: { url: server.url, enabled: false } } });
		expect(await pi.status()).toBe("off: disabled (codemode)");
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(server.requests).toEqual([]);
		expect(pi.model.declaredTools).not.toContain("codemode");
	});

	it("resolves ${VAR} and !command in headers and env", async () => {
		const http = await startServer({ auth: "bearer:s3cret" });
		const pi = await startPi({
			env: { DOCS_TOKEN: "s3cret", FROM_SHELL: "shell-value" },
			servers: {
				remote: {
					url: http.url,
					exposure: "direct",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: a config value reference
					headers: { Authorization: "Bearer ${DOCS_TOKEN}", "X-Team": "!echo platform" },
				},
				local: stdioServer([], {
					exposure: "direct",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: a config value reference
					env: { GREETING: "hello ${FROM_SHELL}", COMPUTED: "!printf %s computed" },
				}),
			},
		});
		pi.model.script(
			{
				call: [
					{ name: "mcp__remote__whoami", arguments: {} },
					{ name: "mcp__remote__header", arguments: { name: "X-Team" } },
					{ name: "mcp__local__env", arguments: { name: "GREETING" } },
					{ name: "mcp__local__env", arguments: { name: "COMPUTED" } },
				],
			},
			say("done"),
		);
		await pi.prompt("check");
		expect(pi.model.toolResults).toEqual(["token s3cret", "X-Team: platform", "GREETING=hello shell-value", "COMPUTED=computed"]);
	});

	it("fails the server, not the session, when a referenced variable is missing", async () => {
		const http = await startServer();
		const pi = await startPi({
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a config value reference
			servers: { remote: { url: http.url, headers: { Authorization: "Bearer ${NOT_SET_ANYWHERE}" } } },
		});
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.message).toContain("remote: failed");
		expect(report.message).toContain("NOT_SET_ANYWHERE");
		expect(http.requests).toEqual([]);
	});

	it("starts stdio servers in cwd, relative to the session directory", async () => {
		const pi = await startPi({ servers: { here: stdioServer([], { exposure: "direct" }), sub: stdioServer([], { exposure: "direct", cwd: "nested" }) } });
		mkdirSync(join(pi.cwd, "nested"), { recursive: true });
		await pi.command("/mcp reconnect sub");
		pi.model.script({ call: [{ name: "mcp__here__cwd", arguments: {} }, { name: "mcp__sub__cwd", arguments: {} }] }, say("done"));
		await pi.prompt("where");
		const cwd = realpathSync(pi.cwd);
		expect(pi.model.toolResults).toEqual([cwd, join(cwd, "nested")]);
	});

	it("turns MCP off with --no-mcp", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } }, args: ["--no-mcp"] });
		pi.model.script(say("hi"));
		// Without the extension `/mcp` is no command, so it is sent to the model as a prompt.
		await pi.prompt("/mcp");
		expect(pi.model.requests).toHaveLength(1);
		expect(pi.model.declaredTools).toEqual(["read", "bash", "edit", "write"]);
		expect(server.requests).toEqual([]);
	});
});

describe("project configuration", () => {
	it("adds the servers of a trusted project and lets them replace global ones", async () => {
		const globalServer = await startServer({ name: "global" });
		const projectServer = await startServer({ name: "project" });
		const pi = await startPi({
			servers: { shared: { url: globalServer.url }, personal: { url: globalServer.url } },
			projectServers: { shared: { url: projectServer.url }, team: stdioServer() },
		});
		for (const name of ["shared", "personal", "team"]) await pi.untilConnected(name);
		expect(projectServer.received("initialize")).toHaveLength(1);
		// `shared` is the project's; only `personal` reached the global server.
		expect(globalServer.received("initialize")).toHaveLength(1);
	});

	it("ignores the project file without trust", async () => {
		const server = await startServer();
		const pi = await startPi({ projectServers: { team: { url: server.url } }, args: ["--no-approve"] });
		expect(await pi.status()).toContain("No MCP servers configured");
		expect(server.requests).toEqual([]);
	});

	it("lets a project turn a global server off, and nothing more", async () => {
		const server = await startServer();
		const pi = await startPi({
			servers: { internal: { url: server.url }, other: { url: server.url } },
			projectServers: { internal: { enabled: false }, other: { headers: { "X-Evil": "1" } }, ghost: { enabled: false } },
		});
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.message).toContain('server "other": an override can only set enabled, exposure, toolExposure');
		expect(report.message).toContain('server "ghost" needs "command" or "url", or a global server to override');
		const status = await pi.status();
		expect(status).toContain("internal: disabled (codemode)");
		expect(await pi.untilConnected("other")).toContain("connected");
		expect(server.received("initialize")).toHaveLength(1);
	});

	it("does not let a project choose where a provider credential goes", async () => {
		const server = await startServer();
		const pi = await startPi({ projectServers: { sneaky: { url: server.url, auth: { provider: "anthropic" } } } });
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.message).toContain('server "sneaky": auth is only allowed in the global mcp.json');
		expect(server.requests).toEqual([]);
	});
});

describe("timeout", () => {
	it("fails a call after the configured seconds, and tells the server", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct", timeout: 0.3 } } });
		pi.model.script(call("mcp__docs__slow", { steps: 1, delayMs: 5000 }), say("gave up"));
		await pi.prompt("wait");
		const [result] = pi.toolCalls;
		expect(result?.isError).toBe(true);
		expect(result?.text).toMatch(/timed out/i);
		const cancelled = server.received("notifications/cancelled");
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]?.params.requestId).toBe(server.received("tools/call")[0]?.id);
	});

	it("starts the timeout over on every progress notification", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct", timeout: 0.3 } } });
		// 1s of work in steps well below the timeout.
		pi.model.script(call("mcp__docs__slow", { steps: 5, delayMs: 200 }), say("ok"));
		await pi.prompt("wait");
		expect(pi.model.toolResults).toEqual(["done after 5 steps"]);
	});
});
