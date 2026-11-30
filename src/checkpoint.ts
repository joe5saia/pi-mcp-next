/** Where a watch got to: one private file per subscription, without payloads or arguments. */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface CheckpointState {
	/** Opaque server cursor; `null` when nothing is stored or the event type has no replay. */
	cursor?: string | null;
	/** Recently delivered event IDs: a cursor can replay the item at its boundary. */
	ids?: string[];
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(record)
				.sort()
				.map((key) => [key, canonical(record[key])]),
		);
	}
	return value;
}

export interface Checkpoint {
	readonly file: string;
	readonly state: CheckpointState;
	save(next: CheckpointState): void;
}

/** The checkpoint of the subscription `key` identifies (session, server, event, arguments). */
export function openCheckpoint(dir: string, key: unknown): Checkpoint {
	const hash = createHash("sha256")
		.update(JSON.stringify(canonical(key)))
		.digest("hex");
	const file = join(dir, `${hash}.json`);
	let state: CheckpointState = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed as CheckpointState;
	} catch (error) {
		// A missing or damaged checkpoint starts from now; anything else is worth reporting.
		if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return {
		file,
		state,
		save(next) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const temporary = `${file}.${randomUUID()}`;
			writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: "wx" });
			renameSync(temporary, file);
		},
	};
}
