// pi-mcp-next shim (not an upstream file): the vendored MCP extension imports this module of the coding
// agent by path. Only upstream's tests load it, from the installed package's files.
export { createExtensionRuntime, loadExtensionFromFactory } from "../../../../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
