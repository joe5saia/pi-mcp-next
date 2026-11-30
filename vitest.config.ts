import { defineConfig } from "vitest/config";

const reporters = process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"];

// Three suites:
// - upstream-mcp: pi-mcp's own tests, unchanged, against the vendored (patched) client.
// - upstream-coding-agent: the coding agent's MCP tests, unchanged, against the vendored extension.
// - e2e: this repository's tests, which drive a real `pi` process against a local MCP server.
export default defineConfig({
	test: {
		reporters,
		projects: [
			{
				test: {
					name: "upstream-mcp",
					globals: true,
					environment: "node",
					include: ["vendor/pi/packages/mcp/test/**/*.test.ts"],
				},
			},
			{
				test: {
					name: "upstream-coding-agent",
					globals: true,
					environment: "node",
					testTimeout: 30_000,
					env: { PI_OFFLINE: "1" },
					unstubEnvs: true,
					include: ["vendor/pi/packages/coding-agent/test/**/*.test.ts"],
					server: { deps: { external: [/@silvia-odwyer\/photon-node/] } },
				},
			},
			{
				test: {
					name: "e2e",
					environment: "node",
					testTimeout: 60_000,
					hookTimeout: 60_000,
					include: ["test/e2e/**/*.test.ts"],
				},
			},
		],
	},
});
