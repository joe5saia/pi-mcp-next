/** JSON Schema checks for data from servers and users, with the TypeBox pi provides to extensions. */
import type { TSchema } from "typebox";
import { Value } from "typebox/value";

/** The first problem of `value` against a JSON Schema, or undefined when it is valid. */
export function schemaProblem(schema: unknown, value: unknown): string | undefined {
	try {
		if (Value.Check(schema as TSchema, value)) return undefined;
		const [first] = Value.Errors(schema as TSchema, value);
		if (!first) return "does not match the schema";
		const where = (first as { instancePath?: string }).instancePath;
		return `${where ? `${where} ` : ""}${first.message}`;
	} catch (error) {
		return `the schema cannot be checked: ${error instanceof Error ? error.message : String(error)}`;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
