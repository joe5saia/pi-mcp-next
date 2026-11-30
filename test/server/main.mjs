#!/usr/bin/env node
// Run the test MCP server on its own.
//
//   node test/server/main.mjs --stdio [--mode legacy|stateless|dual] [--exit-on-initialize]
//   node test/server/main.mjs [--port 8931] [--mode ...] [--auth oauth|bearer:<token>] [--apps] [--push-tasks]
//
// Over HTTP, POST /control {"action": "emitEvent", "args": ["ticket.created", {"title": "x"}, {"project": "a"}]}
// calls a control method of the server (emitEvent, addTool, removeTool, updateResource, expireEvents,
// terminateStreams, dropStreams, dropSessions, expireAccessTokens).
import { parseArgs } from "node:util";
import { McpTestServer } from "./mcp-server.mjs";

const { values } = parseArgs({
	options: {
		stdio: { type: "boolean", default: false },
		port: { type: "string", default: "8931" },
		mode: { type: "string", default: "dual" },
		auth: { type: "string", default: "none" },
		name: { type: "string", default: "test-server" },
		disable: { type: "string", multiple: true, default: [] },
		"exit-on-initialize": { type: "boolean", default: false },
		"stderr-banner": { type: "string" },
		fail: { type: "boolean", default: false },
		apps: { type: "boolean", default: false },
		"push-tasks": { type: "boolean", default: false },
	},
});

if (values["stderr-banner"]) process.stderr.write(`${values["stderr-banner"]}\n`);
if (values.fail) process.exit(2);

const server = new McpTestServer({
	mode: values.mode,
	auth: values.auth,
	name: values.name,
	disable: values.disable,
	exitOnInitialize: values["exit-on-initialize"],
});

const CONTROLS = new Set([
	"emitEvent",
	"addTool",
	"removeTool",
	"updateResource",
	"notifyPromptsChanged",
	"expireEvents",
	"terminateStreams",
	"dropStreams",
	"dropSessions",
	"expireAccessTokens",
	"expireTask",
]);

server.pushTasks = values["push-tasks"];
if (values.stdio) {
	if (values.apps) server.enableApps();
	await server.serveStdio();
} else {
	const handle = server.handleHttp.bind(server);
	server.handleHttp = async (request, response) => {
		if (new URL(request.url ?? "/", "http://localhost").pathname !== "/control") return handle(request, response);
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { action, args = [] } = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		if (!CONTROLS.has(action)) return void response.writeHead(400).end(`Unknown action. Known: ${[...CONTROLS].join(", ")}\n`);
		const result = server[action](...args);
		response.writeHead(200, { "content-type": "application/json" }).end(`${JSON.stringify(result ?? null)}\n`);
	};
	const url = await server.listen(Number(values.port));
	if (values.apps) server.enableApps();
	console.log(`MCP test server (${values.mode}, auth: ${values.auth}) at ${url}`);
	console.log(`Control: curl -X POST ${server.origin}/control -d '{"action":"emitEvent","args":["ticket.created",{"title":"hello"},{"project":"alpha"}]}'`);
}
