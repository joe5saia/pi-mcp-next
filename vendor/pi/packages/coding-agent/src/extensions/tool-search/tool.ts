// pi-mcp-next shim (not an upstream file): the vendored MCP extension imports this module of the coding
// agent by path. The values are upstream's, copied at the vendored commit.
export const TOOL_SEARCH_TOOL_NAME = "tool_search";

/** Only upstream's tests read it. */
export const TOOL_SEARCH_DESCRIPTION = `# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.\n\nSome of the tools, such as tools of MCP servers, may not have been provided to you upfront, and you should use this tool (\`${TOOL_SEARCH_TOOL_NAME}\`) to search for the required tools. For MCP tool discovery, always use \`${TOOL_SEARCH_TOOL_NAME}\`.`;
