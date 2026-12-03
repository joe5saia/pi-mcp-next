/**
 * Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640): read-only inspection of the skills a
 * server offers. Nothing is installed, activated, or added to the system prompt, and a skill's
 * `allowed-tools` grant nothing. Previewed content is untrusted data from the server.
 */
import { createHash } from "node:crypto";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { McpClient, McpRequestOptions } from "../vendor/pi/packages/mcp/src/index.ts";
import { isRecord } from "./schema.ts";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const MANIFEST = "/SKILL.md";
const MAX_PAGES = 64;

interface SkillFileEntry {
	uri: string;
	size: number;
	digest: string;
}

interface Skill {
	uri: string;
	frontmatter: Record<string, unknown>;
	resources: SkillFileEntry[] | "dynamic";
}

function settings(client: McpClient): Record<string, unknown> {
	const declared = client.serverCapabilities?.extensions?.[SKILLS_EXTENSION];
	if (!isRecord(declared) || !client.serverCapabilities?.resources) {
		throw new Error("Server does not advertise MCP Skills and resources");
	}
	return declared;
}

function canonical(uri: string): string | undefined {
	return URL.canParse(uri) ? new URL(uri).href : undefined;
}

/** The skill's directory URI, without a trailing slash. */
function rootOf(skillUri: string): string {
	const uri = canonical(skillUri);
	if (!uri?.endsWith(MANIFEST) || uri.slice(0, -MANIFEST.length).endsWith("/")) {
		throw new Error(`${skillUri} is not a SKILL.md URI`);
	}
	return uri.slice(0, -MANIFEST.length);
}

function readSkill(value: unknown): Skill {
	if (!isRecord(value) || typeof value.uri !== "string" || !isRecord(value.frontmatter)) {
		throw new Error("Server returned an invalid skill entry");
	}
	const { uri, frontmatter, resources } = value;
	if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
		throw new Error(`Skill ${uri} has no name or description`);
	}
	rootOf(uri);
	if (resources === "dynamic") return { uri, frontmatter, resources };
	if (!Array.isArray(resources)) throw new Error(`Skill ${uri} lists no files`);
	const files = resources.map((item) => {
		if (!isRecord(item) || typeof item.uri !== "string" || typeof item.size !== "number" || typeof item.digest !== "string") {
			throw new Error(`Skill ${uri} lists an invalid file`);
		}
		return { uri: item.uri, size: item.size, digest: item.digest };
	});
	return { uri, frontmatter, resources: files };
}

function requireUri(params: Record<string, unknown>): string {
	if (typeof params.uri !== "string" || !params.uri) throw new Error("Expected a skill URI in params.uri");
	return params.uri;
}

async function getSkill(client: McpClient, uri: string, options: McpRequestOptions): Promise<Skill> {
	const result = await client.request<unknown>("skills/get", { uri }, options);
	const skill = readSkill(isRecord(result) ? result.skill : undefined);
	// Metadata comes from this connection, never from the caller, and must be about the skill asked for.
	if (canonical(skill.uri) !== canonical(uri)) throw new Error(`skills/get for ${uri} returned ${skill.uri}`);
	return skill;
}

/** Deep equality of JSON values, objects in any key order. */
function sameJson(a: unknown, b: unknown): boolean {
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
	if (isRecord(a) && isRecord(b)) {
		const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
		return [...keys].every((key) => sameJson(a[key], b[key]));
	}
	return a === b;
}

type Operation = (client: McpClient, params: Record<string, unknown>, options: McpRequestOptions) => Promise<Record<string, unknown>>;

export const skillOperations: Record<string, Operation> = {
	/** Metadata only; no file is fetched. With `cursor`, one page. */
	"skills/list": async (client, params, options) => {
		settings(client);
		const skills: unknown[] = [];
		let cursor = typeof params.cursor === "string" ? params.cursor : undefined;
		const onePage = cursor !== undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const result = await client.request<unknown>("skills/list", cursor === undefined ? undefined : { cursor }, options);
			if (!isRecord(result) || !Array.isArray(result.skills)) throw new Error("Invalid MCP skills/list result");
			for (const item of result.skills) {
				try {
					const { uri, frontmatter, resources } = readSkill(item);
					skills.push({ uri, frontmatter, files: resources === "dynamic" ? resources : resources.length });
				} catch {
					// An invalid entry does not hide the valid ones.
				}
			}
			cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
			if (onePage || cursor === undefined) return { skills, ...(cursor === undefined ? {} : { nextCursor: cursor }) };
		}
		throw new Error(`MCP skills/list exceeded ${MAX_PAGES} pages`);
	},
	"skills/get": async (client, params, options) => {
		settings(client);
		return { skill: await getSkill(client, requireUri(params), options) };
	},
	"resources/directory/read": async (client, params, options) => {
		if (settings(client).directoryRead !== true) throw new Error("Server does not advertise directoryRead");
		const result = await client.request<unknown>("resources/directory/read", { uri: requireUri(params) }, options);
		if (!isRecord(result) || !Array.isArray(result.resources)) throw new Error("Invalid MCP resources/directory/read result");
		return { resources: result.resources };
	},
	/**
	 * A helper of this host, not a wire method: one text file of a skill (`ref`, default `SKILL.md`),
	 * checked against the size and SHA-256 the server lists for it, and for `SKILL.md` against the
	 * frontmatter of the entry.
	 */
	"skills/preview": async (client, params, options) => {
		settings(client);
		const skill = await getSkill(client, requireUri(params), options);
		if (skill.resources === "dynamic") throw new Error("Dynamic skills have no verifiable manifest; preview declined");
		if (params.ref !== undefined && typeof params.ref !== "string") throw new Error("Expected a file reference in params.ref");
		const root = rootOf(skill.uri);
		const target = new URL(params.ref ?? "SKILL.md", `${root}/`);
		target.hash = "";
		const listed = skill.resources.find((file) => canonical(file.uri) === target.href);
		if (!listed || !target.href.startsWith(`${root}/`)) throw new Error(`${target.href} is not a file of the skill ${skill.uri}`);
		const { contents } = await client.readResource(listed.uri, options);
		const content = contents.find((item) => canonical(item.uri) === target.href);
		if (!content) throw new Error(`resources/read returned no contents for ${listed.uri}`);
		if (!("text" in content) || typeof content.text !== "string") throw new Error("Only text skill files can be previewed");
		const bytes = Buffer.from(content.text, "utf8");
		if (bytes.byteLength !== listed.size) {
			throw new Error(`${listed.uri} is ${bytes.byteLength} bytes; the skill entry lists ${listed.size} (size mismatch)`);
		}
		const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
		if (digest !== listed.digest) throw new Error(`${listed.uri} does not match the digest the skill entry lists`);
		if (canonical(listed.uri) === canonical(skill.uri)) {
			let frontmatter: unknown;
			try {
				frontmatter = parseFrontmatter(content.text).frontmatter;
			} catch (error) {
				throw new Error(`The frontmatter of ${listed.uri} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (!sameJson(frontmatter, skill.frontmatter)) throw new Error(`The frontmatter of ${listed.uri} differs from the skill entry`);
		}
		return { skillUri: skill.uri, uri: listed.uri, verified: true, text: content.text };
	},
};
