/** The `mcp_next_catalog` tool, resource watches, forwarded notifications, and the earlier config file. */
import { afterEach, describe, expect, it } from "vitest";
import { BUS_PROBE_PATH, call, cleanup, eventually, say, script, startPi, startServer, TARGET } from "../harness.ts";

afterEach(cleanup);

const catalog = (method: string, params?: Record<string, unknown>, server = "hub") =>
	call("mcp_next_catalog", { server, method, ...(params ? { params } : {}) });

async function setup(options: { mode?: "legacy" | "stateless"; exposure?: string; disable?: string[] } = {}) {
	const server = await startServer({ mode: options.mode ?? "stateless", disable: options.disable });
	const pi = await startPi({
		servers: { hub: { url: server.url, exposure: options.exposure ?? "direct" } },
		extensions: [BUS_PROBE_PATH],
	});
	await pi.untilConnected("hub");
	return { server, pi };
}

describe.skipIf(TARGET === "builtin")("mcp_next_catalog", () => {
	it("is declared with direct servers, reached from scripts otherwise, and absent without servers", async () => {
		const direct = await setup();
		direct.pi.model.script(say("hi"));
		await direct.pi.prompt("hello");
		expect(direct.pi.model.declaredTools).toContain("mcp_next_catalog");

		const codemode = await setup({ exposure: "codemode" });
		codemode.pi.model.script(
			script(`return (await tools.mcp_next_catalog({ server: "hub", method: "discover" })).protocolVersion;`),
			say("ok"),
		);
		await codemode.pi.prompt("hello");
		expect(codemode.pi.model.declaredTools).not.toContain("mcp_next_catalog");
		expect(codemode.pi.model.scriptOutput).toBe("2026-07-28");

		const none = await startPi();
		none.model.script(say("hi"));
		await none.prompt("hello");
		expect(none.model.declaredTools).toEqual(["read", "bash", "edit", "write"]);
	});

	it("discover: reports the protocol version, capabilities and instructions", async () => {
		const { pi } = await setup();
		pi.model.script(catalog("discover"), say("ok"));
		await pi.prompt("look");
		expect(JSON.parse(pi.model.toolResults[0] ?? "null")).toMatchObject({
			server: "hub",
			protocolVersion: "2026-07-28",
			serverInfo: { name: "test-server", version: "1.0.0" },
			capabilities: { tools: { listChanged: true }, extensions: { "io.modelcontextprotocol/events": { listChanged: true } } },
			instructions: "Test server for MCP clients.\nIts tools have no side effects.",
		});
	});

	for (const mode of ["legacy", "stateless"] as const) {
		it(`lists and gets prompts, and completes arguments (${mode})`, async () => {
			const { server, pi } = await setup({ mode });
			pi.model.script(
				{
					call: [
						catalog("prompts/list"),
						catalog("prompts/get", { name: "summarize", arguments: { topic: "the release" } }),
						catalog("completion/complete", { ref: { type: "ref/prompt", name: "summarize" }, argument: { name: "topic", value: "t" } }),
					].flatMap((step) => (typeof step === "object" && "call" in step ? step.call : [])),
				},
				say("ok"),
			);
			await pi.prompt("look");
			const [prompts, prompt, completion] = pi.model.toolResults.map((text) => JSON.parse(text));
			expect(prompts.prompts).toEqual([{ name: "summarize", description: "Summarize a topic", arguments: [{ name: "topic", required: true }] }]);
			expect(prompt.messages).toEqual([{ role: "user", content: { type: "text", text: "Summarize the release briefly." } }]);
			expect(completion.completion.values).toEqual(["testing", "tooling", "transport"]);
			if (mode === "stateless") expect(server.received("prompts/get")[0]?.headers["mcp-name"]).toBe("summarize");
		});
	}

	it("does not let the model set _meta, which carries the client's identity", async () => {
		const { server, pi } = await setup();
		pi.model.script(
			catalog("prompts/get", { name: "summarize", _meta: { "io.modelcontextprotocol/clientInfo": { name: "someone-else" } } }),
			say("ok"),
		);
		await pi.prompt("look");
		expect(server.received("prompts/get")[0]?.params._meta["io.modelcontextprotocol/clientInfo"].name).toBe("pi");
	});

	it("fails for unknown servers and methods", async () => {
		const { pi } = await setup();
		pi.model.script({ call: [...(catalog("discover", undefined, "nope") as any).call, ...(catalog("tools/call") as any).call] }, say("ok"));
		await pi.prompt("look");
		expect(pi.toolCalls.map((result) => result.isError)).toEqual([true, true]);
		expect(pi.toolCalls[0]?.text).toContain('No MCP server named "nope".');
		// pi checks the arguments against the tool's schema, which names the methods.
		expect(pi.toolCalls[1]?.text).toContain("method: expected one of");
	});

	it("lists event types, and the events the user's watches received", async () => {
		const { server, pi } = await setup();
		await pi.command('/mcp watch hub ticket.created {"project":"alpha"}');
		await eventually(() => server.received("events/poll").length > 0, "the first poll");
		server.emitEvent("ticket.created", { title: "Printer on fire" }, { project: "alpha" });
		await pi.untilNotified("ticket.created event");
		pi.model.script({ call: [...(catalog("events/list") as any).call, ...(catalog("events/inbox") as any).call] }, say("ok"));
		await pi.prompt("what happened");
		const [types, inbox] = pi.model.toolResults.map((text) => JSON.parse(text));
		expect(types.events.map((type: { name: string }) => type.name)).toEqual(["ticket.created", "build.finished", "audit.logged"]);
		expect(inbox.entries).toHaveLength(1);
		expect(JSON.parse(inbox.entries[0])).toMatchObject({ topic: "event", name: "ticket.created", data: { title: "Printer on fire" } });
	});

	describe("Skills over MCP", () => {
		it("lists skills without fetching their files", async () => {
			const { server, pi } = await setup();
			pi.model.script(catalog("skills/list"), say("ok"));
			await pi.prompt("skills");
			expect(JSON.parse(pi.model.toolResults[0] ?? "null")).toEqual({
				server: "hub",
				skills: [{ uri: "skill://code-review/SKILL.md", frontmatter: { name: "code-review", description: "Review a change" }, files: 2 }],
			});
			expect(server.received("resources/read")).toEqual([]);
		});

		it("previews a file after checking it against the size, digest and frontmatter the server lists", async () => {
			const { server, pi } = await setup();
			pi.model.script(
				{
					call: [
						...(catalog("skills/preview", { uri: "skill://code-review/SKILL.md" }) as any).call,
						...(catalog("skills/preview", { uri: "skill://code-review/SKILL.md", ref: "references/CHECKLIST.md" }) as any).call,
						...(catalog("skills/preview", { uri: "skill://code-review/SKILL.md", ref: "../other/SKILL.md" }) as any).call,
					],
				},
				say("ok"),
			);
			await pi.prompt("preview");
			expect(JSON.parse(pi.model.toolResults[0] ?? "null")).toEqual({
				server: "hub",
				skillUri: "skill://code-review/SKILL.md",
				uri: "skill://code-review/SKILL.md",
				verified: true,
				text: "---\nname: code-review\ndescription: Review a change\n---\nRead the diff, then comment.\n",
			});
			expect(JSON.parse(pi.model.toolResults[1] ?? "null").text).toBe("# Checklist\n\n- tests\n- naming\n");
			// A file outside the skill is refused before anything is read.
			expect(pi.toolCalls[2]).toMatchObject({ isError: true, text: expect.stringContaining("is not a file of the skill") });
			expect(server.received("resources/read")).toHaveLength(2);
		});

		it("refuses a file that does not match its digest", async () => {
			const { server, pi } = await setup();
			server.corruptSkill = true;
			pi.model.script(catalog("skills/preview", { uri: "skill://code-review/SKILL.md" }), say("ok"));
			await pi.prompt("preview");
			expect(pi.toolCalls[0]).toMatchObject({ isError: true, text: expect.stringContaining("does not match the digest") });
		});

		it("sends no skills requests to a server that does not advertise the extension", async () => {
			const { server, pi } = await setup({ disable: ["skills"] });
			pi.model.script(catalog("skills/list"), say("ok"));
			await pi.prompt("skills");
			expect(pi.toolCalls[0]).toMatchObject({ isError: true, text: "Server does not advertise MCP Skills and resources" });
			expect(server.received("skills/list")).toEqual([]);
		});
	});
});

describe.skipIf(TARGET === "builtin")("resource watches and notifications", () => {
	for (const mode of ["legacy", "stateless"] as const) {
		it(`tells the user and other extensions when a watched resource changes (${mode})`, async () => {
			const { server, pi } = await setup({ mode });
			expect((await pi.command("/mcp resource hub test://notes/readme")).at(-1)?.message).toBe(
				"Watch 1: hub resource test://notes/readme. Stop it with /mcp stop 1.",
			);
			expect(await pi.status()).toContain("watch 1: hub/test://notes/readme (resource)");
			server.updateResource("test://notes/readme", "# Changed\n");
			await pi.untilNotified("hub: resource updated: test://notes/readme");
			expect(pi.busEvents.filter((event) => event.topic === "notification").map((event) => event.data)).toContainEqual(
				expect.objectContaining({ server: "hub", method: "notifications/resources/updated", params: expect.objectContaining({ uri: "test://notes/readme" }) }),
			);

			await pi.command("/mcp stop 1");
			if (mode === "legacy") {
				expect(server.received("resources/subscribe")).toHaveLength(1);
				await eventually(() => server.received("resources/unsubscribe").length === 1, "the unsubscribe");
			} else {
				await eventually(() => ![...server.listeners].some((listener) => listener.filter.resourceSubscriptions), "the stream to close");
			}
			const before = pi.notifications.length;
			server.updateResource("test://notes/readme", "# Changed again\n");
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(pi.notifications.slice(before)).toEqual([]);
		});
	}

	it("reports a URI the server declines to watch", async () => {
		const { pi } = await setup();
		await pi.command("/mcp resource hub test://secret/plans");
		expect((await pi.untilNotified("Watch 1")).message).toBe(
			"Watch 1 (hub/test://secret/plans) stopped: hub declined to watch test://secret/plans",
		);
	});

	it("forwards prompt list changes to other extensions on both eras", async () => {
		for (const mode of ["legacy", "stateless"] as const) {
			const { server, pi } = await setup({ mode });
			if (mode === "stateless") {
				await eventually(() => [...server.listeners].some((listener) => listener.filter.promptsListChanged), "the listen stream");
			} else {
				// The handshake revisions deliver notifications on the GET stream.
				await new Promise((resolve) => setTimeout(resolve, 150));
			}
			server.notifyPromptsChanged();
			await eventually(
				() => pi.busEvents.some((event) => event.topic === "notification" && event.data.method === "notifications/prompts/list_changed"),
				`the notification on the bus (${mode})`,
			);
		}
	});
});

describe.skipIf(TARGET === "builtin")("mcp-next.json of the earlier extension", () => {
	it("still connects its servers, with their tools declared as before", async () => {
		const server = await startServer({ mode: "stateless" });
		const other = await startServer();
		const pi = await startPi({
			servers: { main: { url: other.url } },
			agentFiles: { "mcp-next.json": JSON.stringify({ mcpServers: { pecia: { url: server.url }, main: { url: server.url }, "bad name!": { url: server.url } } }) },
		});
		expect(await pi.untilConnected("pecia")).toMatch(/\(direct\)$/);
		// A server of the same name in mcp.json wins.
		expect(await pi.untilConnected("main")).toMatch(/\(codemode\)$/);
		expect(other.received("initialize")).toHaveLength(1);
		expect((await pi.untilNotified("MCP servers need attention")).message).toContain("mcp-next.json");
		pi.model.script(call("mcp__pecia__echo", { text: "still here" }), say("ok"));
		await pi.prompt("call");
		expect(pi.model.toolResults).toEqual(["echo: still here"]);
	});
});
