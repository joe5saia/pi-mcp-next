// pi-mcp-next shim (not an upstream file): the vendored MCP extension imports this module of the coding
// agent by path.
import type { Theme } from "@earendil-works/pi-coding-agent";

export { getSelectListTheme, initTheme, Theme } from "@earendil-works/pi-coding-agent";

// The published package does not export the `theme` proxy. As upstream, read the instance pi keeps on
// globalThis so every module instance sees the same theme.
const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");

export const theme: Theme = new Proxy({} as Theme, {
	get(_target, prop) {
		const current = (globalThis as Record<symbol, Theme | undefined>)[THEME_KEY];
		if (!current) throw new Error("Theme not initialized. Call initTheme() first.");
		return (current as unknown as Record<string | symbol, unknown>)[prop];
	},
});
