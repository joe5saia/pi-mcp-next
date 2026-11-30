// pi-mcp-next shim (not an upstream file): the vendored MCP extension imports this module of the coding
// agent by path.
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	ToolAnnotations,
	ToolDefinition,
	ToolExposure,
	ToolNamespace,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";

/** Not exported by the published package. */
export type ToolRenderContext<TState = unknown> = Omit<
	Parameters<NonNullable<ToolDefinition["renderCall"]>>[2],
	"state"
> & { state: TState };
