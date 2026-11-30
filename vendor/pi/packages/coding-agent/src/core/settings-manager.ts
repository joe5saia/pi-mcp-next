// pi-mcp-next shim (not an upstream file): the vendored MCP extension imports this module of the coding
// agent by path. Only upstream's tests load it.
export { SettingsManager } from "@earendil-works/pi-coding-agent";
export type { Settings } from "../../../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js";
