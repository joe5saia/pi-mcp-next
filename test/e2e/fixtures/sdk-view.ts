/**
 * A view built with the official MCP Apps SDK (`@modelcontextprotocol/ext-apps`), as real servers
 * ship them: one HTML document with the SDK inlined. It runs the actions named in the tool's
 * `actions` argument and reports what happened through the app-only tool `app_report`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SDK = fileURLToPath(new URL("../../../node_modules/@modelcontextprotocol/ext-apps/dist/src/app-with-deps.js", import.meta.url));

const VIEW = `
const { App } = await import(URL.createObjectURL(new Blob([SDK_SOURCE], { type: "text/javascript" })));
const app = new App({ name: "sdk-view", version: "1.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
const log = [];
const attempt = async (action, run) => {
	try {
		log.push({ action, ok: true, value: await run() });
	} catch (error) {
		log.push({ action, ok: false, error: String(error && error.message || error) });
	}
};
const report = (entries) => app.callServerTool({ name: "app_report", arguments: { view: "sdk", log: entries } });
const text = (result) => result.content.map((part) => part.text).join("");

const actions = {
	context: () => {
		const context = app.getHostContext();
		return {
			host: app.getHostVersion(),
			capabilities: app.getHostCapabilities(),
			tool: context.toolInfo.tool.name,
			theme: context.theme,
			displayMode: context.displayMode,
			availableDisplayModes: context.availableDisplayModes,
			containerDimensions: context.containerDimensions,
			platform: context.platform,
			variables: Object.keys(context.styles.variables).length,
			background: context.styles.variables["--color-background-primary"],
		};
	},
	call: async () => text(await app.callServerTool({ name: "echo", arguments: { text: "from the view" } })),
	"call-task": async () => text(await app.callServerTool({ name: "long_job", arguments: { steps: 1, delayMs: 10 } })),
	"call-model-only": () => app.callServerTool({ name: "model_only", arguments: {} }),
	"call-unknown": () => app.callServerTool({ name: "no_such_tool", arguments: {} }),
	read: async () => (await app.readServerResource({ uri: "test://notes/readme" })).contents[0].text,
	list: async () => (await app.listServerResources()).resources.map((resource) => resource.uri),
	"update-context": () => app.updateModelContext({ content: [{ type: "text", text: "The user selected ticket 42." }], structuredContent: { selected: 42 } }),
	message: () => app.sendMessage({ role: "user", content: [{ type: "text", text: "Summarize ticket 42." }] }),
	link: () => app.openLink({ url: "https://example.com/tickets/42" }),
	"link-script": () => app.openLink({ url: "javascript:alert(1)" }),
	download: () => app.downloadFile({ contents: [{ type: "resource", resource: { uri: "file:///../../etc/tickets.csv", mimeType: "text/csv", text: "id,title\\n42,Broken\\n" } }] }),
	fullscreen: async () => {
		const result = await app.requestDisplayMode({ mode: "fullscreen" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		return { mode: result.mode, context: app.getHostContext().displayMode };
	},
	pip: () => app.requestDisplayMode({ mode: "pip" }),
	log: () => app.sendLog({ level: "info", logger: "view", data: "the view says hello" }),
	fetch: async (input) => (await fetch(input.probe)).text(),
	eval: () => (0, eval)("1 + 1"),
	isolation: () => {
		const reach = (name, read) => {
			try { read(); return name + ": reachable"; } catch (error) { return name + ": " + error.name; }
		};
		// The frame around the view, and the host page around that.
		return [reach("host", () => window.top.document.title), reach("cookie", () => window.top.document.cookie)];
	},
	permissions: () => ({ camera: document.featurePolicy.allowsFeature("camera"), clipboardWrite: document.featurePolicy.allowsFeature("clipboard-write") }),
	teardown: () => app.requestTeardown(),
};

let input = {};
app.ontoolinput = (params) => { input = params.arguments ?? {}; };
app.ontoolcancelled = (params) => report([{ action: "cancelled", ok: true, value: params.reason }]);
app.onteardown = async () => {
	await report([{ action: "torn-down", ok: true }]);
	return {};
};
app.ontoolresult = async (result) => {
	log.push({ action: "received", ok: true, value: { input, result: { text: text(result), structuredContent: result.structuredContent } } });
	for (const action of input.actions ?? []) await attempt(action, () => actions[action](input));
	document.getElementById("out").textContent = JSON.stringify(log, null, 2);
	await report(log);
};
await app.connect();
`;

/** The view's HTML. */
export function sdkView(): string {
	// Inside a script element, so no `<` may start a tag or a comment.
	const source = JSON.stringify(readFileSync(SDK, "utf8")).replace(/</g, "\\u003c");
	return `<!doctype html>
<html><head><meta charset="utf-8"><title>Dashboard</title></head>
<body><h1>Dashboard</h1><pre id="out">waiting for the host</pre>
<script type="module">
const SDK_SOURCE = ${source};
${VIEW}
</script></body></html>
`;
}
