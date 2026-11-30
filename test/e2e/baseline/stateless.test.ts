/**
 * MCP 2026-07-28, the stateless revision: no handshake, `server/discover`, request metadata, `Mcp-*`
 * headers, input requests in results, and list changes on a `subscriptions/listen` stream.
 *
 * pi's main branch speaks it; the 1.7.0 release does not, so against that built-in these are skipped.
 */
import { afterEach, describe, expect, it } from "vitest";
import { call, cleanup, eventually, SPEAKS_STATELESS, say, startPi, startServer, stdioServer } from "../harness.ts";

afterEach(cleanup);

const META = "io.modelcontextprotocol/";

describe.skipIf(!SPEAKS_STATELESS)("MCP 2026-07-28", () => {
	it("falls back from a rejected initialize to server/discover over HTTP", async () => {
		const server = await startServer({ mode: "stateless" });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		await pi.untilConnected("docs");
		expect(server.requests.slice(0, 3).map((request) => request.method)).toEqual(["initialize", "server/discover", "tools/list"]);
		// No handshake and no session.
		expect(server.received("notifications/initialized")).toEqual([]);
		expect(server.sessions.size).toBe(0);
	});

	it("sends the protocol version, client info and capabilities with every request", async () => {
		const server = await startServer({ mode: "stateless" });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(call("mcp__docs__echo", { text: "hi" }), say("ok"));
		await pi.prompt("call");
		expect(pi.model.toolResults).toEqual(["echo: hi"]);
		for (const method of ["server/discover", "tools/list", "tools/call"]) {
			const [request] = server.received(method);
			expect(request?.params._meta, method).toMatchObject({
				[`${META}protocolVersion`]: "2026-07-28",
				[`${META}clientInfo`]: { name: "pi" },
				[`${META}clientCapabilities`]: { roots: {} },
			});
			expect(request?.headers["mcp-protocol-version"], method).toBe("2026-07-28");
			expect(request?.headers["mcp-method"], method).toBe(method);
			expect(request?.headers["mcp-session-id"], method).toBeUndefined();
		}
		expect(server.received("tools/call")[0]?.headers["mcp-name"]).toBe("echo");
	});

	it("stays on the handshake with servers that speak both revisions", async () => {
		const server = await startServer({ mode: "dual" });
		const pi = await startPi({ servers: { docs: { url: server.url } } });
		await pi.untilConnected("docs");
		expect(server.received("server/discover")).toEqual([]);
		expect(server.received("notifications/initialized")).toHaveLength(1);
	});

	it('speaks only the stateless revision with "protocol": "2026-07-28"', async () => {
		const server = await startServer({ mode: "dual" });
		const pi = await startPi({ servers: { docs: { url: server.url, protocol: "2026-07-28" } } });
		await pi.untilConnected("docs");
		expect(server.received("initialize")).toEqual([]);
		expect(server.requests[0]?.method).toBe("server/discover");
	});

	it("rejects an unknown protocol setting", async () => {
		const server = await startServer();
		const pi = await startPi({ servers: { docs: { url: server.url, protocol: "2027-01-01" } } });
		expect((await pi.untilNotified("MCP servers need attention")).message).toContain("protocol");
	});

	it("starts a stdio server again when it exits after rejecting initialize", async () => {
		const pi = await startPi({
			servers: { local: stdioServer(["--mode", "stateless", "--exit-on-initialize"], { exposure: "direct" }) },
		});
		await pi.untilConnected("local");
		pi.model.script(call("mcp__local__echo", { text: "second process" }), say("ok"));
		await pi.prompt("call");
		expect(pi.model.toolResults).toEqual(["echo: second process"]);
	});

	it("speaks the stateless revision over stdio on the same process when the server allows it", async () => {
		const pi = await startPi({ servers: { local: stdioServer(["--mode", "stateless"], { exposure: "direct" }) } });
		await pi.untilConnected("local");
		pi.model.script(call("mcp__local__add", { a: 1, b: 2 }), say("ok"));
		await pi.prompt("call");
		expect(pi.model.toolResults).toEqual(["sum is 3"]);
	});

	it("mirrors x-mcp-header arguments into Mcp-Param headers", async () => {
		const server = await startServer({ mode: "stateless" });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(
			{
				call: [
					{ name: "mcp__docs__region_report", arguments: { region: "us-west1" } },
					// Not plain ASCII: carried in the Base64 form.
					{ name: "mcp__docs__region_report", arguments: { region: "zürich" } },
				],
			},
			say("ok"),
		);
		await pi.prompt("report");
		expect(pi.model.toolResults).toEqual([
			"region us-west1 via header us-west1",
			`region zürich via header =?base64?${Buffer.from("zürich").toString("base64")}?=`,
		]);
	});

	it("leaves out tools whose header annotations are invalid", async () => {
		const server = await startServer({ mode: "stateless" });
		server.tools.push({
			name: "bad_header",
			description: "Annotated wrongly.",
			inputSchema: { type: "object", properties: { filter: { type: "object", "x-mcp-header": "Filter" } } },
			run: () => ({ content: [] }),
		});
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(pi.model.declaredTools).toContain("mcp__docs__echo");
		expect(pi.model.declaredTools).not.toContain("mcp__docs__bad_header");
	});

	it("answers a result that asks for the workspace roots, and sends the request again", async () => {
		const server = await startServer({ mode: "stateless" });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(call("mcp__docs__roots"), say("ok"));
		await pi.prompt("roots");
		expect(JSON.parse(pi.model.toolResults[0] ?? "null")).toEqual([
			{ uri: expect.stringMatching(/^file:\/\/.*\/project$/), name: "project" },
		]);
		const calls = server.received("tools/call");
		expect(calls).toHaveLength(2);
		expect(calls[0]?.id).not.toBe(calls[1]?.id);
		expect(calls[1]?.params).toMatchObject({ requestState: "state:roots", inputResponses: { roots: { roots: expect.any(Array) } } });
	});

	it("follows tool list changes on a subscriptions/listen stream", async () => {
		const server = await startServer({ mode: "stateless" });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		await pi.untilConnected("docs");
		await eventually(() => [...server.listeners].some((listener) => listener.filter.toolsListChanged), "the listen stream");
		server.addTool({ name: "deploy", description: "Deploy the site." });
		await eventually(() => server.received("tools/list").length >= 2, "the tools to be listed again");
		const deadline = Date.now() + 5_000;
		while (!(await pi.status()).includes(`connected, ${server.tools.length} tools`) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		pi.model.script(call("mcp__docs__deploy"), say("ok"));
		await pi.prompt("deploy");
		expect(pi.model.toolResults).toEqual(["deploy ran"]);
	});

	it("asks for log messages with every request, and writes them to mcp.log", async () => {
		const server = await startServer({ mode: "stateless" });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(call("mcp__docs__log", { message: "from a stateless server" }), say("ok"));
		await pi.prompt("log");
		expect(server.received("tools/call")[0]?.params._meta[`${META}logLevel`]).toBe("info");
		await eventually(() => {
			try {
				return pi.readAgentFile("mcp.log").includes("from a stateless server");
			} catch {
				return false;
			}
		}, "mcp.log to be written");
	});

	it("reads resources and cancels calls by closing their request", async () => {
		const server = await startServer({ mode: "stateless" });
		const pi = await startPi({ servers: { docs: { url: server.url, exposure: "direct" } } });
		pi.model.script(call("read_mcp_resource", { server: "docs", uri: "test://notes/readme" }), say("ok"));
		await pi.prompt("read");
		expect(pi.model.toolResults).toEqual(["# Readme\n\nHello from the test server.\n"]);
		expect(server.received("resources/read")[0]?.headers["mcp-name"]).toBe("test://notes/readme");

		pi.model.script(call("mcp__docs__slow", { steps: 1, delayMs: 30_000 }), say("unreachable"));
		await pi.send({ type: "prompt", message: "wait" });
		// The tool list subscription is a request in flight too; this is about the call.
		const slow = await eventually(
			() => server.received("tools/call").find((request) => request.params.name === "slow"),
			"the call to reach the server",
		);
		expect(server.inFlight.has(`http:${slow.id}`)).toBe(true);
		await pi.send({ type: "abort" });
		// Over HTTP there is no cancellation message: the request's connection closes.
		await eventually(() => !server.inFlight.has(`http:${slow.id}`), "the server to see the request close");
		expect(server.received("notifications/cancelled")).toEqual([]);
	});
});
