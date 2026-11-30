// Test fixture: an extension that records what pi-mcp-next publishes on pi's event bus, as another
// extension would receive it.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const log = process.env.PI_MCP_E2E_BUS_LOG;
	if (!log) return;
	for (const topic of ["event", "gap", "warning", "notification", "app", "app-log"]) {
		pi.events.on(`mcp-next:${topic}`, (data) => appendFileSync(log, `${JSON.stringify({ topic, data })}\n`));
	}
}
