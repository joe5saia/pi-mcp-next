// pi-mcp-next shim: use the published MCP package.
import type { JsonRpcErrorObject } from "@earendil-works/pi-mcp";
import { isObject } from "../protocol/jsonrpc.ts";
export { McpHttpError } from "@earendil-works/pi-mcp";

// Private helper for protocol negotiation after HTTP 400 (no response id required).
export function jsonRpcErrorIn(body: string): JsonRpcErrorObject | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return undefined;
	}
	if (!isObject(parsed) || parsed.jsonrpc !== "2.0" || !isObject(parsed.error)) return undefined;
	const { code, message, data } = parsed.error;
	if (typeof code !== "number" || typeof message !== "string") return undefined;
	return { code, message, ...(data === undefined ? {} : { data }) };
}
