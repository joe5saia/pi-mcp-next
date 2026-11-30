// Test fixture: an extension that adds an MCP server with `pi.registerMcpServer()`.
// `PI_MCP_E2E_REGISTER` is `{ "name": ..., "config": ... }`. `/unregister-server` removes it again.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const { name, config } = JSON.parse(process.env.PI_MCP_E2E_REGISTER ?? "{}");
	if (!name) return;
	pi.registerMcpServer(name, config);
	pi.registerCommand("unregister-server", {
		description: "Remove the registered MCP server",
		handler: async () => pi.unregisterMcpServer(name),
	});
	pi.registerCommand("register-server", {
		description: "Add the registered MCP server again",
		handler: async () => pi.registerMcpServer(name, config),
	});
}
