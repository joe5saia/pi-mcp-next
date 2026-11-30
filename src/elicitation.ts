/**
 * Elicitation: a server asks the user for input, as a request (`elicitation/create`) on earlier
 * revisions and as an input request of a result on 2026-07-28. Every answer is an explicit user
 * action; nothing is answered from the environment, files, the model, or schema defaults.
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isRecord, schemaProblem } from "./schema.ts";

export type ElicitationResult = { action: "accept"; content?: Record<string, unknown> } | { action: "decline" | "cancel" };

/** Printable text of bounded length: servers choose these strings. */
export function printable(value: unknown, max = 4000): string {
	return String(value)
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
		.slice(0, max);
}

type Dialogs = Pick<ExtensionUIContext, "confirm" | "input" | "select">;

async function askField(
	ui: Dialogs,
	server: string,
	name: string,
	schema: Record<string, unknown>,
	required: boolean,
	signal: AbortSignal,
): Promise<{ value?: unknown } | undefined> {
	const label = printable(schema.title ?? name, 200);
	const description = typeof schema.description === "string" ? `\n${printable(schema.description, 1000)}` : "";
	const title = `${server} asks for ${label}${required ? "" : " (optional)"}${description}`;
	const choices = Array.isArray(schema.enum)
		? schema.enum.filter((item) => typeof item === "string")
		: Array.isArray(schema.oneOf)
			? schema.oneOf.flatMap((item) => (isRecord(item) && typeof item.const === "string" ? [item.const] : []))
			: undefined;
	if (choices?.length) {
		const skip = "(skip)";
		const choice = await ui.select(title, required ? choices : [...choices, skip], { signal });
		if (choice === undefined) return undefined;
		return choice === skip ? {} : { value: choice };
	}
	if (schema.type === "boolean") {
		const choice = await ui.select(title, required ? ["yes", "no"] : ["yes", "no", "(skip)"], { signal });
		if (choice === undefined) return undefined;
		return choice === "(skip)" ? {} : { value: choice === "yes" };
	}
	const text = await ui.input(title, undefined, { signal });
	if (text === undefined) return undefined;
	if (text === "" && !required) return {};
	if (schema.type === "number" || schema.type === "integer") {
		const number = Number(text);
		return { value: text.trim() !== "" && Number.isFinite(number) ? number : text };
	}
	return { value: text };
}

/** Answers `elicitation/create` for `server` with pi's dialogs. */
export function createElicitationHandler(server: string, ui: Dialogs) {
	return async (params: unknown, context: { signal: AbortSignal }): Promise<ElicitationResult> => {
		if (!isRecord(params)) return { action: "decline" };
		const { signal } = context;
		const message = printable(params.message ?? "");
		if (params.mode === "url") {
			const url = typeof params.url === "string" && URL.canParse(params.url) ? new URL(params.url) : undefined;
			// Only a page the user can check: no other schemes, no credentials in the URL.
			if (!url || url.protocol !== "https:" || url.username || url.password) return { action: "decline" };
			const done = await ui.confirm(
				`MCP server ${server} asks you to visit a page`,
				`${message}\n\n${printable(url.href)}\n\nOpen it yourself if you trust the destination, and confirm once you are done there.`,
				{ signal },
			);
			return { action: done ? "accept" : "decline" };
		}
		const schema = params.requestedSchema;
		if (!isRecord(schema) || !isRecord(schema.properties)) return { action: "decline" };
		const share = await ui.confirm(
			`MCP server ${server} asks for input`,
			`${message}\n\nDo not enter passwords, tokens, or other secrets.`,
			{ signal },
		);
		if (!share) return { action: "decline" };
		const required = new Set(Array.isArray(schema.required) ? schema.required : []);
		const content: Record<string, unknown> = {};
		for (const [name, property] of Object.entries(schema.properties)) {
			const answer = await askField(ui, server, name, isRecord(property) ? property : {}, required.has(name), signal);
			if (!answer) return { action: "cancel" };
			if ("value" in answer) content[name] = answer.value;
		}
		const problem = schemaProblem(schema, content);
		if (problem) throw new Error(`The answer does not match what ${server} asked for: ${problem}`);
		return { action: "accept", content };
	};
}
