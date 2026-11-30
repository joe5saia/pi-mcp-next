#!/usr/bin/env node
// Vendors pi's MCP client (`packages/mcp`) and its built-in MCP extension
// (`packages/coding-agent/src/extensions/mcp`) from the official pi repository at one commit.
//
//   node scripts/sync-upstream.mjs [--repo ~/Projects/pi] [--ref origin/main] [--fetch]
//   node scripts/sync-upstream.mjs --same-commit        # apply patches/ again without moving the baseline
//   node scripts/sync-upstream.mjs --check              # verify vendor/pi against UPSTREAM.json
//   node scripts/sync-upstream.mjs --make-patch hooks   # after editing vendored files: rewrite patches/hooks.patch
//
// Files are copied byte for byte into vendor/pi/<path in the pi repo>, then patches/*.patch are
// applied. Hand-written shims in the same tree (listed in vendor/pi/SHIMS.md) are left alone.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const vendor = join(root, "vendor/pi");
const manifestPath = join(vendor, "UPSTREAM.json");
const { values: args } = parseArgs({
	options: {
		repo: { type: "string", default: join(homedir(), "Projects/pi") },
		ref: { type: "string", default: "origin/main" },
		fetch: { type: "boolean", default: false },
		check: { type: "boolean", default: false },
		"make-patch": { type: "string" },
		// Vendor the commit UPSTREAM.json already names, whatever `--ref` points at now.
		"same-commit": { type: "boolean", default: false },
	},
});

/** Directories and files taken from the pi repository. Directories are taken whole. */
const SOURCES = [
	"LICENSE",
	// The standalone MCP client, with its own test suite.
	"packages/mcp/package.json",
	"packages/mcp/README.md",
	"packages/mcp/CHANGELOG.md",
	"packages/mcp/THIRD_PARTY_NOTICES",
	"packages/mcp/src",
	"packages/mcp/test",
	// The built-in MCP extension. `cli.ts` (the `pi mcp ...` shell commands) is only loaded by upstream tests.
	...["cli.lazy", "cli", "config", "index", "log", "oauth", "resources", "runtime.lazy", "runtime", "tools", "ui"].map(
		(name) => `packages/coding-agent/src/extensions/mcp/${name}.ts`,
	),
	// Modules of the coding agent the extension imports that the published package does not export.
	"packages/coding-agent/src/core/mcp-servers.ts",
	"packages/coding-agent/src/core/auth-storage.ts",
	"packages/coding-agent/src/core/resolve-config-value.ts",
	"packages/coding-agent/src/core/tools/truncate.ts",
	"packages/coding-agent/src/core/tools/render-utils.ts",
	"packages/coding-agent/src/utils/abort.ts",
	"packages/coding-agent/src/utils/ansi.ts",
	"packages/coding-agent/src/utils/child-process.ts",
	"packages/coding-agent/src/utils/open-browser.ts",
	"packages/coding-agent/src/utils/output-files.ts",
	"packages/coding-agent/src/utils/paths.ts",
	"packages/coding-agent/src/utils/terminal-question.ts",
	"packages/coding-agent/src/utils/text.ts",
	"packages/coding-agent/src/modes/interactive/components/auth-url.ts",
	"packages/coding-agent/src/modes/interactive/components/visual-truncate.ts",
	"packages/ai/src/utils/oauth-page.ts",
	// The coding agent's MCP tests and what they need.
	"packages/coding-agent/test/mcp-command.test.ts",
	"packages/coding-agent/test/mcp-conformance",
	"packages/coding-agent/test/mcp-extension.test.ts",
	"packages/coding-agent/test/mcp-oauth-store.test.ts",
	"packages/coding-agent/test/mcp-oauth-refresh.test.ts",
	"packages/coding-agent/test/mcp-manager-view.test.ts",
	"packages/coding-agent/test/model-runtime-test-utils.ts",
	"packages/coding-agent/test/utilities.ts",
	"packages/coding-agent/test/suite/harness.ts",
	"packages/coding-agent/test/suite/mcp-oauth-server.ts",
	"packages/coding-agent/test/suite/agent-session-mcp.test.ts",
	"packages/coding-agent/test/suite/agent-session-mcp-oauth.test.ts",
	"packages/coding-agent/test/suite/regressions/10285-mcp-tool-renderers.test.ts",
];

const git = (cwd, ...argv) => execFileSync("git", ["-C", cwd, ...argv], { maxBuffer: 256 * 1024 * 1024 });
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const patches = () =>
	existsSync(join(root, "patches"))
		? readdirSync(join(root, "patches"))
				.filter((name) => name.endsWith(".patch"))
				.sort()
		: [];

function walk(dir) {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
	);
}

if (args.check) {
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const patched = new Set(Object.keys(manifest.patched));
	const problems = [];
	for (const [path, hash] of Object.entries(manifest.files)) {
		const file = join(vendor, path);
		if (!existsSync(file)) problems.push(`missing: ${path}`);
		else if (sha256(readFileSync(file)) !== (patched.has(path) ? manifest.patched[path] : hash))
			problems.push(`modified: ${path}`);
	}
	if (problems.length) {
		console.error(problems.join("\n"));
		console.error("\nvendor/pi differs from UPSTREAM.json. Change patches/ and run the sync, not the vendored files.");
		process.exit(1);
	}
	console.log(`vendor/pi matches ${manifest.commit.slice(0, 12)} (${Object.keys(manifest.files).length} files, ${patched.size} patched)`);
	process.exit(0);
}

if (args["make-patch"]) {
	// Write the difference between vendor/pi and upstream at the vendored commit as one patch.
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const tmp = mkdtempSync(join(tmpdir(), "pi-mcp-upstream-"));
	let patch = "";
	for (const path of Object.keys(manifest.files)) {
		const upstream = git(args.repo, "show", `${manifest.commit}:${path}`);
		if (sha256(upstream) === sha256(readFileSync(join(vendor, path)))) continue;
		writeFileSync(join(tmp, "upstream"), upstream);
		const diff = spawnSync("diff", ["-u", "--label", `a/${path}`, "--label", `b/${path}`, join(tmp, "upstream"), join(vendor, path)]);
		patch += diff.stdout.toString();
	}
	rmSync(tmp, { recursive: true });
	const name = args["make-patch"].endsWith(".patch") ? args["make-patch"] : `${args["make-patch"]}.patch`;
	const others = patches().filter((other) => other !== name);
	if (others.length) throw new Error(`--make-patch writes the whole difference; remove ${others.join(", ")} first`);
	mkdirSync(join(root, "patches"), { recursive: true });
	writeFileSync(join(root, "patches", name), patch);
	console.log(`patches/${name}: ${patch.split("\n").filter((line) => line.startsWith("--- a/")).length} files`);
	process.exit(0);
}

if (args.fetch) git(args.repo, "fetch", "--quiet", "origin");
const pinned = args["same-commit"] ? JSON.parse(readFileSync(manifestPath, "utf8")) : undefined;
const ref = pinned ? pinned.ref : args.ref;
const commit = git(args.repo, "rev-parse", `${pinned ? pinned.commit : args.ref}^{commit}`).toString().trim();
const committed = git(args.repo, "show", "-s", "--format=%cI", commit).toString().trim();
const remote = git(args.repo, "remote", "get-url", "origin").toString().trim();
if (!/earendil-works\/pi(\.git)?$/.test(remote)) throw new Error(`${args.repo} is not a checkout of earendil-works/pi (${remote})`);

const paths = git(args.repo, "ls-tree", "-r", "--name-only", commit, "--", ...SOURCES)
	.toString()
	.split("\n")
	.filter(Boolean);
const missing = SOURCES.filter((source) => !paths.some((path) => path === source || path.startsWith(`${source}/`)));
if (missing.length) throw new Error(`Not in pi at ${commit}: ${missing.join(", ")}`);

// Remove what the previous sync wrote, so files deleted upstream go away. Shims stay.
if (existsSync(manifestPath)) {
	for (const path of Object.keys(JSON.parse(readFileSync(manifestPath, "utf8")).files)) rmSync(join(vendor, path), { force: true });
}
const files = {};
for (const path of paths) {
	const data = git(args.repo, "show", `${commit}:${path}`);
	mkdirSync(dirname(join(vendor, path)), { recursive: true });
	writeFileSync(join(vendor, path), data);
	files[path] = sha256(data);
}
for (const name of patches()) {
	execFileSync("git", ["apply", "--directory=vendor/pi", "--whitespace=nowarn", join("patches", name)], { cwd: root, stdio: "inherit" });
}
const patched = {};
for (const [path, hash] of Object.entries(files)) {
	const now = sha256(readFileSync(join(vendor, path)));
	if (now !== hash) patched[path] = now;
}
const stray = walk(join(vendor, "packages"))
	.map((file) => relative(vendor, file))
	.filter((path) => !(path in files));
writeFileSync(
	manifestPath,
	`${JSON.stringify({ repository: "https://github.com/earendil-works/pi", ref, commit, committed, patches: patches(), shims: stray.sort(), patched, files }, null, "\t")}\n`,
);
// The package extensions and tests import as `@earendil-works/pi-mcp` names the commit it is.
const shimPath = join(root, "packages/pi-mcp/package.json");
const shim = JSON.parse(readFileSync(shimPath, "utf8"));
shim.version = `${JSON.parse(readFileSync(join(vendor, "packages/mcp/package.json"), "utf8")).version}-main.${commit.slice(0, 9)}`;
writeFileSync(shimPath, `${JSON.stringify(shim, null, "\t")}\n`);
console.log(`Vendored ${paths.length} files from pi ${commit.slice(0, 12)} (${committed}); ${Object.keys(patched).length} patched, ${stray.length} shims kept.`);
