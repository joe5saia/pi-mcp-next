// pi-mcp-next shim (not an upstream file): the vendored MCP extension imports this module of the coding
// agent by path. The extension uses only the type; upstream's tests construct one, from the
// installed package's files.
export { KeybindingsManager } from "../../../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
