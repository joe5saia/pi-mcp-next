// Entry point pi loads (see `pi.extensions` in package.json). Registering `/mcp` replaces pi's
// built-in MCP extension for sessions with the one in vendor/pi and the layer in src/.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import mcpNext from "./src/index.ts";

export default function (pi: ExtensionAPI): void | Promise<void> {
	// `--no-mcp` turns off pi's built-in MCP support; it means the same with this replacement.
	if (process.argv.includes("--no-mcp")) return;
	return mcpNext(pi);
}
