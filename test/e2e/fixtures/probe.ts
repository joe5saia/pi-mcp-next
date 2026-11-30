// Test fixture: an extension beside the MCP extension, as users have them.
// - `/probe-tools <prefix>` shows what `pi.getAllTools()` reports for the tools with that prefix.
// - `PI_MCP_E2E_BLOCK=<tool>` blocks calls of that tool, like a permission extension.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("probe-tools", {
		description: "Show registered tools",
		handler: async (args, ctx) => {
			const tools = pi
				.getAllTools()
				.filter((tool) => tool.name.startsWith(args.trim()))
				.map((tool) => ({ name: tool.name, exposure: tool.exposure, annotations: tool.annotations }));
			ctx.ui.notify(JSON.stringify(tools), "info");
		},
	});
	const blocked = process.env.PI_MCP_E2E_BLOCK;
	const log = process.env.PI_MCP_E2E_BUS_LOG;
	pi.on("tool_call", (event) => {
		if (log) appendFileSync(log, `${JSON.stringify({ topic: "tool_call", data: { toolName: event.toolName, input: event.input } })}\n`);
		if (blocked && event.toolName === blocked) return { block: true, reason: "Blocked by the test permission gate" };
		return undefined;
	});
}
