// pi-mcp-next shim: use the published MCP package.
export * from "@earendil-works/pi-mcp";
import type { JsonRpcId } from "@earendil-works/pi-mcp";

// Private predicates used by the vendored client; error constructors must come from
// the public package so instanceof agrees with the transports.
export function normalizeOwnRequestId(id: JsonRpcId): JsonRpcId {
	return typeof id === "string" && /^(0|[1-9]\d*)$/.test(id) ? Number(id) : id;
}
export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function toError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}
export function isJsonRpcId(value: unknown): value is JsonRpcId {
	return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}
