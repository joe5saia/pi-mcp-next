/**
 * What MCP Apps (`io.modelcontextprotocol/ui`, spec 2026-01-26) puts in `_meta`: the view a tool is
 * rendered with, who may call a tool, and what a view's document may load. All of it is wire input.
 */
import { isRecord } from "../schema.ts";

export const APPS_EXTENSION = "io.modelcontextprotocol/ui";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
export const APPS_PROTOCOL_VERSION = "2026-01-26";

interface ToolLike {
	_meta?: Record<string, unknown>;
}

/** The `ui://` resource a tool's calls are rendered with, if it has one. */
export function toolViewUri(tool: ToolLike): string | undefined {
	const ui = tool._meta?.ui;
	// `ui/resourceUri` is the deprecated spelling, still sent by older servers.
	const uri = (isRecord(ui) ? ui.resourceUri : undefined) ?? tool._meta?.["ui/resourceUri"];
	return typeof uri === "string" && uri.startsWith("ui://") ? uri : undefined;
}

/** Who may call a tool. Without `visibility`, both the model and the server's views. */
export function toolVisibility(tool: ToolLike): { model: boolean; app: boolean } {
	const ui = tool._meta?.ui;
	const visibility = isRecord(ui) ? ui.visibility : undefined;
	if (!Array.isArray(visibility)) return { model: true, app: true };
	return { model: visibility.includes("model"), app: visibility.includes("app") };
}

export interface ViewCsp {
	connectDomains: string[];
	resourceDomains: string[];
	frameDomains: string[];
	baseUriDomains: string[];
}

export type ViewPermission = "camera" | "microphone" | "geolocation" | "clipboardWrite";
const PERMISSIONS: Record<ViewPermission, string> = {
	camera: "camera",
	microphone: "microphone",
	geolocation: "geolocation",
	clipboardWrite: "clipboard-write",
};

export interface ViewMeta {
	csp: ViewCsp;
	permissions: ViewPermission[];
	prefersBorder: boolean | undefined;
}

/**
 * Origins a server may name in a policy: a scheme and a host, with an optional `*.` and port. Anything
 * else (keywords such as 'unsafe-eval', several sources in one entry, `*`) is dropped.
 */
const CSP_SOURCE = /^(https?|wss?):\/\/(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:(\d{1,5}|\*))?$/i;

function sources(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string" && CSP_SOURCE.test(item)).slice(0, 50)
		: [];
}

/** `_meta.ui` of the contents of a `ui://` resource. */
export function readViewMeta(meta: unknown): ViewMeta {
	const ui = isRecord(meta) && isRecord(meta.ui) ? meta.ui : {};
	const csp = isRecord(ui.csp) ? ui.csp : {};
	const asked = isRecord(ui.permissions) ? ui.permissions : {};
	return {
		csp: {
			connectDomains: sources(csp.connectDomains),
			resourceDomains: sources(csp.resourceDomains),
			frameDomains: sources(csp.frameDomains),
			baseUriDomains: sources(csp.baseUriDomains),
		},
		permissions: (Object.keys(PERMISSIONS) as ViewPermission[]).filter((name) => isRecord(asked[name])),
		prefersBorder: typeof ui.prefersBorder === "boolean" ? ui.prefersBorder : undefined,
	};
}

/**
 * The content security policy of a view's document: nothing is loaded from or sent to an origin the
 * resource did not declare. Inline scripts and styles are allowed, since a view is one HTML document.
 */
export function viewCsp(csp: ViewCsp, frameAncestor: string): string {
	const resources = csp.resourceDomains.join(" ");
	const list = (...parts: string[]) => parts.filter(Boolean).join(" ");
	return [
		"default-src 'none'",
		list("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:", resources),
		list("style-src 'self' 'unsafe-inline'", resources),
		list("img-src 'self' data: blob:", resources),
		list("font-src 'self' data:", resources),
		list("media-src 'self' data: blob:", resources),
		list("connect-src", csp.connectDomains.join(" ") || "'none'"),
		list("worker-src 'self' blob:", resources),
		list("frame-src", csp.frameDomains.join(" ") || "'none'"),
		"object-src 'none'",
		list("base-uri", csp.baseUriDomains.join(" ") || "'self'"),
		"form-action 'none'",
		`frame-ancestors ${frameAncestor}`,
	].join("; ");
}

/** The `allow` attribute that grants a frame the permissions. */
export function allowAttribute(permissions: readonly ViewPermission[]): string {
	return permissions.map((name) => PERMISSIONS[name]).join("; ");
}

export const permissionsObject = (permissions: readonly ViewPermission[]): Record<string, object> =>
	Object.fromEntries(permissions.map((name) => [name, {}]));
