/** OAuth for remote servers: sign-in with `/mcp login`, stored credentials, refresh, sign-out. */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, cleanup, type Pi, say, startPi, startServer } from "../harness.ts";

afterEach(cleanup);

/** What the browser does once the user approves: follow the authorization redirect to pi's callback. */
async function approveInBrowser(pi: Pi): Promise<URL> {
	const opened = await pi.until(() => pi.openedUrls.at(-1), "pi to open the authorization page");
	const response = await fetch(opened);
	expect(response.status).toBe(200);
	expect(await response.text()).toContain("Signed in to the MCP server");
	return new URL(opened);
}

async function signIn(pi: Pi, server = "issues"): Promise<URL> {
	const login = pi.command(`/mcp login ${server}`, 30_000);
	const url = await approveInBrowser(pi);
	await login;
	return url;
}

describe("OAuth", () => {
	it("reports that the server needs sign-in, and declares no tools until then", async () => {
		const server = await startServer({ auth: "oauth" });
		const pi = await startPi({ servers: { issues: { url: server.url, exposure: "direct" } } });
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.message).toContain("issues: needs sign-in");
		expect(await pi.status()).toBe("issues: needs sign-in, run /mcp login issues (direct)");
		pi.model.script(say("hi"));
		await pi.prompt("hello");
		expect(pi.model.declaredTools.filter((name) => name.startsWith("mcp__"))).toEqual([]);
		// Connections never open a browser on their own.
		expect(pi.openedUrls).toEqual([]);
	});

	it("signs in with PKCE through the loopback callback and connects", async () => {
		const server = await startServer({ auth: "oauth" });
		// The user leaves the "paste the redirect URL" prompt alone; the browser reaches the callback.
		const pi = await startPi({ servers: { issues: { url: server.url, exposure: "direct" } }, onDialog: () => undefined });
		await pi.untilNotified("MCP servers need attention");
		const url = await signIn(pi);

		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback/);
		expect(url.searchParams.get("resource")).toBe(server.url);
		expect(server.oauth.registrations).toEqual([expect.objectContaining({ client_name: "pi", application_type: "native" })]);
		expect(pi.notifications.at(-1)?.message).toMatch(/^Signed in to MCP server "issues" \(\d+ tools\)\.$/);
		expect(pi.notifications.some((notification) => notification.message.includes(url.href))).toBe(true);
		expect(pi.dialogs.at(-1)?.method).toBe("input");

		pi.model.script(call("mcp__issues__whoami"), say("ok"));
		await pi.prompt("who");
		expect(pi.model.toolResults).toEqual(["token access-1"]);
	});

	it("accepts a pasted redirect URL when the browser cannot reach this machine", async () => {
		const server = await startServer({ auth: "oauth" });
		const pi = await startPi({
			servers: { issues: { url: server.url, exposure: "direct" } },
			// Over SSH: the user copies the URL the remote browser was redirected to.
			onDialog: async () => {
				const opened = await pi.until(() => pi.openedUrls.at(-1), "the authorization URL");
				const response = await fetch(opened, { redirect: "manual" });
				return response.headers.get("location") ?? "cancel";
			},
		});
		await pi.untilNotified("MCP servers need attention");
		await pi.command("/mcp login issues", 30_000);
		expect(pi.notifications.at(-1)?.message).toContain('Signed in to MCP server "issues"');
	});

	it("reports a cancelled sign-in", async () => {
		const server = await startServer({ auth: "oauth" });
		const pi = await startPi({ servers: { issues: { url: server.url } }, onDialog: () => "cancel" });
		await pi.untilNotified("MCP servers need attention");
		const shown = await pi.command("/mcp login issues", 30_000);
		expect(shown.at(-1)).toEqual({ message: "Sign-in cancelled.", level: "info" });
		expect(await pi.status()).toContain("issues: needs sign-in");
	});

	it("keeps credentials in a private mcp-auth.json and reuses them in the next session", async () => {
		const server = await startServer({ auth: "oauth" });
		const first = await startPi({ servers: { issues: { url: server.url, exposure: "direct" } }, onDialog: () => undefined });
		await first.untilNotified("MCP servers need attention");
		await signIn(first);
		const path = join(first.agentDir, "mcp-auth.json");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		const stored = JSON.parse(first.readAgentFile("mcp-auth.json"));
		expect(Object.keys(stored)).toEqual([`mcp__issues|${server.url}`]);
		expect(Object.values<any>(stored)[0].tokens.access_token).toBe("access-1");
		await first.stop();

		const second = await startPi({ reuse: first });
		expect(await second.untilConnected("issues")).toContain("connected");
		expect(second.openedUrls).toHaveLength(1);
		expect(server.oauth.registrations).toHaveLength(1);
		await second.stop();
	});

	it("refreshes an expired access token without asking the user", async () => {
		const server = await startServer({ auth: "oauth" });
		const pi = await startPi({ servers: { issues: { url: server.url, exposure: "direct" } }, onDialog: () => undefined });
		await pi.untilNotified("MCP servers need attention");
		await signIn(pi);
		server.expireAccessTokens();
		pi.model.script(call("mcp__issues__whoami"), say("ok"));
		await pi.prompt("who");
		expect(pi.model.toolResults).toEqual(["token access-2"]);
		expect(server.oauth.log.filter((entry) => entry.startsWith("token"))).toEqual(["token code", "token refresh"]);
		expect(pi.openedUrls).toHaveLength(1);
	});

	it("asks for sign-in again when the refresh token is no longer good", async () => {
		const server = await startServer({ auth: "oauth" });
		const pi = await startPi({ servers: { issues: { url: server.url, exposure: "direct" } }, onDialog: () => undefined });
		await pi.untilNotified("MCP servers need attention");
		await signIn(pi);
		server.expireAccessTokens();
		server.oauth.refresh.clear();
		pi.model.script(call("mcp__issues__whoami"), say("ok"));
		await pi.prompt("who");
		expect(pi.toolCalls[0]).toMatchObject({ isError: true, text: 'MCP server "issues" requires sign-in. Run /mcp to sign in.' });
		expect(await pi.status()).toContain("issues: needs sign-in");
	});

	it("signs out: deletes the stored credentials and disconnects", async () => {
		const server = await startServer({ auth: "oauth" });
		const pi = await startPi({ servers: { issues: { url: server.url, exposure: "direct" } }, onDialog: () => undefined });
		await pi.untilNotified("MCP servers need attention");
		await signIn(pi);
		expect((await pi.command("/mcp logout issues")).at(-1)?.message).toBe('Signed out of MCP server "issues".');
		expect(JSON.parse(pi.readAgentFile("mcp-auth.json"))).toEqual({});
		expect(await pi.status()).toContain("issues: needs sign-in");
		expect((await pi.command("/mcp logout issues")).at(-1)?.message).toBe('No stored credentials for MCP server "issues".');
	});

	it("uses a configured client instead of registering one", async () => {
		const server = await startServer({ auth: "oauth" });
		const pi = await startPi({
			servers: { issues: { url: server.url, oauth: { clientId: "preregistered", scope: "issues:read" } } },
			onDialog: () => undefined,
		});
		await pi.untilNotified("MCP servers need attention");
		const url = await signIn(pi);
		expect(url.searchParams.get("client_id")).toBe("preregistered");
		expect(url.searchParams.get("scope")).toBe("issues:read");
		expect(server.oauth.registrations).toEqual([]);
	});

	it("does not use OAuth for servers with an Authorization header", async () => {
		const server = await startServer({ auth: "bearer:right" });
		const pi = await startPi({ servers: { issues: { url: server.url, headers: { Authorization: "Bearer wrong" } } } });
		const report = await pi.untilNotified("MCP servers need attention");
		expect(report.message).toContain("issues: failed");
		expect((await pi.command("/mcp login issues")).at(-1)?.message).toBe(
			"No enabled MCP server uses OAuth. Only HTTP servers without an Authorization header do.",
		);
		expect(existsSync(join(pi.agentDir, "mcp-auth.json"))).toBe(false);
	});
});
