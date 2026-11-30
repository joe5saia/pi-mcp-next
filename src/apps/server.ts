/**
 * The local web server MCP App views are shown from. Two listeners on the loopback interface, so the
 * host page and the sandbox frame have different origins, as MCP Apps requires:
 *
 * - host: the page the user's browser opens, which carries messages between the view and pi
 * - sandbox: the document the view's HTML is written into, served with the view's content security policy
 *
 * Every view has a random token. Requests without it, with a foreign `Host` (DNS rebinding) or from a
 * foreign `Origin` are refused.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { allowAttribute, type ViewCsp, type ViewPermission, viewCsp } from "./meta.ts";

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const asset = (name: string) => readFileSync(fileURLToPath(new URL(`./assets/${name}`, import.meta.url)), "utf8");

/** What the page of a view reports about the browser it runs in. */
export type PageMessage = { kind: "hello" | "context"; context: Record<string, unknown> } | { kind: "rpc"; message: unknown };
export type HostMessage =
	| { kind: "rpc"; message: unknown }
	| { kind: "resize"; height?: number }
	| { kind: "mode"; mode: string }
	| { kind: "closed"; reason: string };

/** A view as the web server sees it. */
export interface ServedView {
	title: string;
	subtitle: string;
	csp: ViewCsp;
	permissions: readonly ViewPermission[];
	border: boolean;
	/** A browser opened the page; an earlier one, if any, is gone. */
	connected(send: (message: HostMessage) => void): void;
	receive(message: PageMessage): void;
	disconnected(): void;
}

interface Registration {
	view: ServedView;
	token: string;
	stream: ServerResponse | undefined;
}

const escapeHtml = (value: string) =>
	value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function sameToken(given: unknown, expected: string): boolean {
	if (typeof given !== "string") return false;
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

export class AppServer {
	private host: Server | undefined;
	private sandbox: Server | undefined;
	private hostOrigin = "";
	private sandboxOrigin = "";
	private views = new Map<string, Registration>();
	private starting: Promise<void> | undefined;

	private start(): Promise<void> {
		this.starting ??= (async () => {
			const listen = async (handler: (request: IncomingMessage, response: ServerResponse) => void) => {
				const server = createServer((request, response) => {
					try {
						handler(request, response);
					} catch {
						if (!response.headersSent) response.writeHead(500);
						response.end();
					}
				});
				await new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(0, "127.0.0.1", resolve);
				});
				// pi does not wait for open views to exit.
				server.unref();
				return server;
			};
			this.host = await listen((request, response) => this.handleHost(request, response));
			this.sandbox = await listen((request, response) => this.handleSandbox(request, response));
			this.hostOrigin = `http://127.0.0.1:${(this.host.address() as AddressInfo).port}`;
			this.sandboxOrigin = `http://127.0.0.1:${(this.sandbox.address() as AddressInfo).port}`;
		})();
		return this.starting;
	}

	/** Serve a view. Resolves to its ID and the URL to open in a browser. */
	async register(view: ServedView): Promise<{ id: string; url: string }> {
		await this.start();
		const id = randomBytes(9).toString("base64url");
		const token = randomBytes(24).toString("base64url");
		this.views.set(id, { view, token, stream: undefined });
		return { id, url: `${this.hostOrigin}/v/${id}?token=${token}` };
	}

	/** Stop serving a view, telling its page why. */
	unregister(id: string, reason: string): void {
		const registration = this.views.get(id);
		if (!registration) return;
		this.views.delete(id);
		const { stream } = registration;
		registration.stream = undefined;
		if (stream) {
			stream.write(`data: ${JSON.stringify({ kind: "closed", reason } satisfies HostMessage)}\n\n`);
			stream.end();
		}
	}

	async close(): Promise<void> {
		for (const id of [...this.views.keys()]) this.unregister(id, "pi ended the session");
		const servers = [this.host, this.sandbox];
		this.host = this.sandbox = this.starting = undefined;
		for (const server of servers) {
			server?.closeAllConnections();
			await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
		}
	}

	/** The registration a request is for, or undefined after answering why not. */
	private authorize(
		request: IncomingMessage,
		response: ServerResponse,
		origin: string,
		id: string | undefined,
		token: unknown,
	): Registration | undefined {
		const refuse = (status: number) => void response.writeHead(status, { "content-type": "text/plain" }).end();
		if (request.headers.host !== new URL(origin).host) return refuse(403);
		const registration = id === undefined ? undefined : this.views.get(id);
		if (!registration || !sameToken(token, registration.token)) return refuse(404);
		return registration;
	}

	private handleHost(request: IncomingMessage, response: ServerResponse): void {
		const url = new URL(request.url ?? "/", this.hostOrigin);
		const common = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };
		if (request.method === "GET" && (url.pathname === "/host.js" || url.pathname === "/host.css")) {
			if (request.headers.host !== new URL(this.hostOrigin).host) return void response.writeHead(403).end();
			const type = url.pathname.endsWith(".js") ? "text/javascript" : "text/css";
			return void response.writeHead(200, { ...common, "content-type": `${type}; charset=utf-8` }).end(asset(url.pathname.slice(1)));
		}
		const [, scope, id, action] = url.pathname.split("/");
		if (scope !== "v") return void response.writeHead(404).end();
		const token = action === "message" ? request.headers["x-pi-mcp-token"] : url.searchParams.get("token");
		const registration = this.authorize(request, response, this.hostOrigin, id, token);
		if (!registration) return;
		const { view } = registration;

		if (request.method === "GET" && action === undefined) {
			const sandboxUrl = `${this.sandboxOrigin}/s/${id}?token=${registration.token}`;
			const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(view.title)}</title>
<link rel="stylesheet" href="/host.css">
</head>
<body data-sandbox="${escapeHtml(sandboxUrl)}" data-sandbox-origin="${escapeHtml(this.sandboxOrigin)}" data-title="${escapeHtml(view.title)}" data-border="${view.border}" data-allow="${escapeHtml(allowAttribute(view.permissions))}">
<header><strong>${escapeHtml(view.title)}</strong><span>${escapeHtml(view.subtitle)}</span><span id="status">Connecting to pi</span></header>
<main></main>
<script src="/host.js"></script>
</body>
</html>
`;
			response
				.writeHead(200, {
					...common,
					"content-type": "text/html; charset=utf-8",
					// The page itself loads nothing but its own script and style, and frames only the sandbox.
					"content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src ${this.sandboxOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
				})
				.end(html);
			return;
		}

		if (request.method === "GET" && action === "events") {
			registration.stream?.end();
			response.writeHead(200, { ...common, "content-type": "text/event-stream" });
			response.write(": connected\n\n");
			registration.stream = response;
			const keepAlive = setInterval(() => response.write(": keep-alive\n\n"), 20_000);
			keepAlive.unref();
			response.on("close", () => {
				clearInterval(keepAlive);
				if (registration.stream !== response) return;
				registration.stream = undefined;
				view.disconnected();
			});
			view.connected((message) => {
				if (registration.stream === response) response.write(`data: ${JSON.stringify(message)}\n\n`);
			});
			return;
		}

		if (request.method === "POST" && action === "message") {
			// Only the host page posts here; the sandbox and the view are on another origin.
			if (request.headers.origin !== this.hostOrigin) return void response.writeHead(403).end();
			const chunks: Buffer[] = [];
			let size = 0;
			request.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_MESSAGE_BYTES) {
					response.writeHead(413).end();
					request.destroy();
					return;
				}
				chunks.push(chunk);
			});
			request.on("end", () => {
				if (response.writableEnded) return;
				let message: unknown;
				try {
					message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				} catch {
					return void response.writeHead(400).end();
				}
				response.writeHead(204, common).end();
				// The page that holds the stream is the one that speaks for the view.
				if (registration.stream && typeof message === "object" && message !== null) view.receive(message as PageMessage);
			});
			return;
		}
		response.writeHead(404).end();
	}

	private handleSandbox(request: IncomingMessage, response: ServerResponse): void {
		const url = new URL(request.url ?? "/", this.sandboxOrigin);
		const common = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };
		if (request.method !== "GET") return void response.writeHead(405).end();
		if (url.pathname === "/sandbox.js") {
			if (request.headers.host !== new URL(this.sandboxOrigin).host) return void response.writeHead(403).end();
			response
				.writeHead(200, { ...common, "content-type": "text/javascript; charset=utf-8" })
				.end(asset("sandbox.js").replace("__HOST_ORIGIN__", this.hostOrigin));
			return;
		}
		const [, scope, id, extra] = url.pathname.split("/");
		if (scope !== "s" || extra !== undefined) return void response.writeHead(404).end();
		const registration = this.authorize(request, response, this.sandboxOrigin, id, url.searchParams.get("token"));
		if (!registration) return;
		response
			.writeHead(200, {
				...common,
				"content-type": "text/html; charset=utf-8",
				// The view's frame is a document without a URL of its own, so this policy is the view's too.
				"content-security-policy": viewCsp(registration.view.csp, this.hostOrigin),
			})
			.end(
				'<!doctype html>\n<html><head><meta charset="utf-8"><title>MCP App sandbox</title>' +
					"<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}</style></head>" +
					'<body><script src="/sandbox.js"></script></body></html>\n',
			);
	}
}
