/** Elicitation: servers ask the user for input, through pi's dialogs, on both protocol eras. */
import { afterEach, describe, expect, it } from "vitest";
import { call, cleanup, type Dialog, type DialogAnswer, say, startPi, startServer, TARGET } from "../harness.ts";

afterEach(cleanup);

const META = "io.modelcontextprotocol/";

async function setup(mode: "legacy" | "stateless", onDialog: (dialog: Dialog) => DialogAnswer) {
	const server = await startServer({ mode });
	const pi = await startPi({ servers: { hub: { url: server.url, exposure: "direct" } }, onDialog });
	return { server, pi };
}

/** A user who shares the form and fills it in. */
const fillIn = (dialog: Dialog): DialogAnswer => {
	if (dialog.method === "confirm") return true;
	if (dialog.title.includes("Approve")) return "yes";
	if (dialog.title.includes("Priority")) return "high";
	if (dialog.title.includes("Note")) return "";
	return "cancel";
};

describe.skipIf(TARGET === "builtin")("elicitation", () => {
	for (const mode of ["legacy", "stateless"] as const) {
		describe(`on a ${mode} connection`, () => {
			it("declares form and URL elicitation", async () => {
				const { server, pi } = await setup(mode, fillIn);
				await pi.untilConnected("hub");
				const capabilities =
					mode === "legacy"
						? server.received("initialize")[0]?.params.capabilities
						: server.received("tools/list")[0]?.params._meta[`${META}clientCapabilities`];
				expect(capabilities.elicitation).toEqual({ form: {}, url: {} });
			});

			it("asks the user field by field and returns what they entered", async () => {
				const { server, pi } = await setup(mode, fillIn);
				pi.model.script(call("mcp__hub__confirm", { question: "Deploy to production?" }), say("ok"));
				await pi.prompt("deploy");
				// The optional note was left empty, so it is not sent.
				expect(pi.model.toolResults).toEqual(['accept: {"approve":true,"priority":"high"}']);
				expect(pi.dialogs.map((dialog) => dialog.method)).toEqual(["confirm", "select", "select", "input"]);
				expect(pi.dialogs[0]).toMatchObject({
					title: "MCP server hub asks for input",
					message: expect.stringContaining("Deploy to production?"),
				});
				expect(pi.dialogs[0]?.message).toContain("Do not enter passwords");
				expect(pi.dialogs[2]).toMatchObject({ title: expect.stringContaining("hub asks for Priority"), options: ["low", "high"] });
				expect(pi.dialogs[3]?.title).toContain("(optional)");
				if (mode === "stateless") {
					// The answer goes with a second request that echoes the server's state.
					const calls = server.received("tools/call");
					expect(calls).toHaveLength(2);
					expect(calls[1]?.params).toMatchObject({
						requestState: "state:approval",
						inputResponses: { approval: { action: "accept", content: { approve: true, priority: "high" } } },
					});
				}
			});

			it("declines when the user does not want to share", async () => {
				const { pi } = await setup(mode, (dialog) => (dialog.method === "confirm" ? false : "cancel"));
				pi.model.script(call("mcp__hub__confirm"), say("ok"));
				await pi.prompt("deploy");
				expect(pi.model.toolResults).toEqual(["decline: null"]);
				expect(pi.dialogs).toHaveLength(1);
			});

			it("cancels when the user leaves a field", async () => {
				const { pi } = await setup(mode, (dialog) => (dialog.method === "confirm" ? true : "cancel"));
				pi.model.script(call("mcp__hub__confirm"), say("ok"));
				await pi.prompt("deploy");
				expect(pi.model.toolResults).toEqual(["cancel: null"]);
			});

			it("shows a URL for the user to open, and never opens it", async () => {
				const { pi } = await setup(mode, () => true);
				pi.model.script(call("mcp__hub__open_page", { url: "https://example.com/setup?step=1" }), say("ok"));
				await pi.prompt("set up");
				expect(pi.model.toolResults).toEqual(["page: accept"]);
				expect(pi.dialogs).toEqual([
					expect.objectContaining({
						method: "confirm",
						title: "MCP server hub asks you to visit a page",
						message: expect.stringContaining("https://example.com/setup?step=1"),
					}),
				]);
				expect(pi.openedUrls).toEqual([]);
			});

			it("declines URLs that are not plain https without asking", async () => {
				const { pi } = await setup(mode, () => true);
				pi.model.script(
					{
						call: ["javascript:alert(1)", "file:///etc/passwd", "http://example.com/", "https://user:pw@example.com/"].map((url) => ({
							name: "mcp__hub__open_page",
							arguments: { url },
						})),
					},
					say("ok"),
				);
				await pi.prompt("set up");
				expect(pi.model.toolResults).toEqual(Array(4).fill("page: decline"));
				expect(pi.dialogs).toEqual([]);
			});
		});
	}

	it("does not declare elicitation without a user to ask", async () => {
		const server = await startServer({ mode: "stateless" });
		const pi = await startPi({ servers: { hub: { url: server.url, exposure: "direct" } } });
		await pi.untilConnected("hub");
		const before = server.requests.length;
		pi.model.script(call("mcp__hub__confirm"), say("could not ask"));
		// Print mode: one prompt, no dialogs.
		const printed = await pi.runPrint("deploy");
		expect(printed.stdout.trim()).toBe("could not ask");
		const capabilities = server.requests.slice(before).find((request) => request.method === "tools/list")?.params._meta[
			`${META}clientCapabilities`
		];
		// Nor MCP Apps: a view needs a user to look at it.
		expect(capabilities.extensions).toEqual({
			"io.modelcontextprotocol/events": {},
			"io.modelcontextprotocol/tasks": {},
		});
		expect(capabilities.elicitation).toBeUndefined();
		// The server says what is missing instead of waiting for an answer nobody gives.
		expect(pi.model.toolResults.at(-1)).toContain("Missing required client capability: elicitation");
	});
});
