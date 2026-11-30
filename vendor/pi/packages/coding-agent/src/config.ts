// pi-mcp-next shim (not an upstream file): the vendored MCP extension imports this module of the coding
// agent by path. The published package provides it to extensions.
export { CONFIG_DIR_NAME, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";

/** Upstream reads the name from package.json's `piConfig`; rebranded builds are not supported here. */
export const APP_NAME: string = "pi";
