// pi-mcp-next shim (not an upstream file): the vendored MCP extension imports this module of the coding
// agent by path.
export { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";

/** As upstream: remove characters that crash string-width or cause display issues. */
export function sanitizeBinaryOutput(str: string): string {
	return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}
