# AGENTS.md

Instructions for agents working in this repository. Keep this file current: when a change alters anything described here (tasks, layout, workflows, how the tests work, what the layer adds), update this file in the same change.

## What this is

`pi-mcp-next` is an extension for [pi](https://github.com/earendil-works/pi), the coding agent. It replaces pi's built-in MCP support with two things:

1. **The baseline:** the published `@earendil-works/pi-mcp` package plus the parts requiring private hooks: the built-in session extension and its `McpClient` implementation, vendored from the matching release into `vendor/pi/`. The commit is recorded in `vendor/pi/UPSTREAM.json`.
2. **The layer:** features added on top in `src/` (see [What the layer adds](#what-the-layer-adds)).

The extension registers the `/mcp` command, which makes pi leave its built-in MCP extension out. `README.md` is the user-facing documentation.

## Setup

Needs Node 22.19 or later, [Task](https://taskfile.dev), and for syncing a checkout of `earendil-works/pi` (default `~/Projects/pi`).

```sh
task install
```

## How it is installed

Users install from GitHub: `pi install git:github.com/joe5saia/pi-mcp-next`. pi clones `master` into `~/.pi/agent/git/github.com/joe5saia/pi-mcp-next` and runs a production `npm install` there, so:

- A change reaches an installed pi only after it is pushed and `pi update git:github.com/joe5saia/pi-mcp-next` is run, followed by `/reload` in open sessions.
- Everything the extension needs at runtime must be committed (`vendor/pi`, `src`) or listed in `dependencies`. `devDependencies` are not installed there.
- Do not edit the clone under `~/.pi/agent/git/`; work in a checkout.

Never load the installed package and a checkout together: both register `/mcp` and both connect every server. To try uncommitted work in a real pi, either:

- Run once without the installed packages: `pi -ne -e builtin:codemode -e builtin:tool-search -e ./extension.ts`. `-ne` also drops every other installed extension, such as model providers, so pass `--provider` and `--model` for one that is built in.
- Swap the installed package: `pi remove git:github.com/joe5saia/pi-mcp-next`, then `pi install "$PWD"`. Restore the GitHub install when done.

## Tasks

All workflows are tasks in `Taskfile.yml`. `package.json` has no scripts. `task` lists them. Arguments after `--` go to the underlying command.

| Task | What it does |
|---|---|
| `task install` | `npm ci` |
| `task check` | Verify `vendor/pi` against `UPSTREAM.json`, then type-check with `tsc` |
| `task test` | `test:upstream`, then `test:e2e` |
| `task test:upstream` | Upstream's own tests, unchanged, against the vendored code |
| `task test:e2e` | The end-to-end suite against this extension |
| `task test:e2e:builtin` | The end-to-end suite against the built-in MCP support of the pinned pi release |
| `task test:conformance` | The official MCP client conformance suite (downloads it with `npx`; needs network) |
| `task ci` | `check`, `test`, and `test:e2e:builtin`. **Run this before finishing any change** |
| `task sync` | Vendor pi again and apply `patches/` |
| `task patch` | Rewrite the patch from edits made to `vendor/pi`, then apply it again on the same baseline commit |
| `task test-server` | Start the local MCP test server for manual testing |

Run one test file or filter: `task test:e2e -- test/e2e/next/events.test.ts` or `task test:e2e -- -t "resumes from its checkpoint"`.

## Layout

```text
extension.ts            entry point pi loads (package.json "pi.extensions"); honors --no-mcp
src/                    the layer on top of the baseline
  index.ts              wires the layer into upstream's extension: commands, catalog tool, watches
  events.ts             MCP Events: discovery, poll loop, push stream, retries, cursor
  tasks.ts              MCP Tasks: polls tasks to their result, tasks/update, tasks/cancel, the task file
  apps/host.ts          MCP Apps host: one view per tool call, the view's JSON-RPC, consent
  apps/server.ts        loopback web server of the views: host page and sandbox, on two origins
  apps/meta.ts          `_meta.ui` of tools and resources, and the view's content security policy
  apps/styles.ts        the standardized style variables given to views
  apps/assets/          browser files (plain JS and CSS, served as they are; no build step)
  checkpoint.ts         per-subscription cursor files
  elicitation.ts        answers elicitation requests with pi's dialogs
  skills.ts             read-only Skills over MCP
  schema.ts             JSON Schema checks with pi's TypeBox
vendor/pi/              files of the pi repository at one commit, plus shims
patches/                pi-mcp-next.patch: the only changes made to vendored files
scripts/sync-upstream.mjs   vendoring, verification, patch generation
test/server/            local MCP test server (no dependencies)
test/e2e/               end-to-end tests and their harness
examples/mcp.json       example server configuration
```

## Rules for vendor/pi

`vendor/pi/` has three kinds of files. `UPSTREAM.json` says which is which.

- **Upstream files** (`files`): byte-for-byte copies. Do not edit them. `task check` fails when one differs.
- **Patched files** (`patched`): upstream files changed by `patches/pi-mcp-next.patch`. Currently `packages/mcp/src/client.ts` and, under `packages/coding-agent/src/extensions/mcp/`, `index.ts`, `runtime.ts` and `oauth.ts`.
- **Shims** (`shims`): files written here, not upstream's. Each starts with a `pi-mcp-next shim` comment. The MCP shims use the published MCP package; the coding-agent shims stand in for modules that the vendored extension imports by relative path, and forward to the published `@earendil-works/pi-coding-agent` package, which pi provides to extensions at runtime. Edit these directly.

Prefer changing `src/` over changing vendored code. The patch exists only to add extension points (hooks) and must not change upstream behavior: upstream's tests have to pass with it applied.

### Change vendored code

1. Edit the file under `vendor/pi/`.
2. Run `task patch`. It rewrites `patches/pi-mcp-next.patch` as the whole difference from upstream and applies it to a fresh copy.
3. Run `task ci`.

Mark additions in vendored files with a `pi-mcp-next` comment so they are recognizable.

### Update the baseline to a newer pi

```sh
task sync -- --fetch          # fetch origin and vendor the release matching the pi-mcp dependency
task ci
```

- `task sync -- --repo <checkout> --ref <ref>` picks another checkout or commit.
- Pin the published `@earendil-works/pi-mcp` and the coding-agent test dependency to the same release before syncing.
- If the patch no longer applies, the sync stops. Vendor without it (move the patch aside, sync), redo the hooks by hand in the vendored files, then `task patch`.
- If upstream starts importing a coding-agent module that is not vendored, add it to `SOURCES` in `scripts/sync-upstream.mjs` when it is self-contained, or write a shim when the published package exports what is needed.
- If a new upstream test needs a module the published package does not export, shim it from `node_modules/@earendil-works/pi-coding-agent/dist/` as the existing test-only shims do.
- `devDependencies` pins `@earendil-works/pi-coding-agent`. It supplies the `pi` the end-to-end tests run and the types. Raise it when a new pi is released, then run `task ci`.

## How extensions load, and what that constrains

- pi loads `extension.ts` with jiti and runs TypeScript directly. There is no build step.
- pi provides `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui` and `typebox` to extensions. They belong in `peerDependencies`, never in `dependencies`.
- Only the root entry of `@earendil-works/pi-coding-agent` is importable at runtime. Deep imports into its `dist/` work in tests only, because the installed pi may be a compiled binary.
- `@earendil-works/pi-mcp` is not provided by pi. Use its published exports for transports, OAuth, configuration and result helpers. `vendor/pi/packages/mcp/src/index.ts` re-exports these with the patched client and its request options. Keep error class identities shared with the published transports.
- Runtime code may use only what the above provides plus `dependencies`. Keep it dependency-light.

## What the layer adds

Upstream's extension provides configuration (`mcp.json`), connections over stdio and Streamable HTTP, OAuth, tool registration and exposure, the resource tools, the `/mcp` manager, and MCP `2026-07-28`. The layer in `src/` adds:

- **MCP Events** (`io.modelcontextprotocol/events`, SEP-3415, beta). Commands `/mcp events`, `/mcp watch`, `/mcp watches`, `/mcp stop`, `/mcp inbox`. Poll delivery when offered, otherwise push (`events/stream`). Webhook delivery is not implemented. Cursors and recent event IDs are checkpointed in `<agent dir>/mcp-next-cursors/`, without payloads or arguments. Events only work on `2026-07-28` connections to servers that advertise the extension.
- **Elicitation**, form and URL, answered through pi's dialogs on both protocol eras. Declared only when the session has a UI.
- **Resource watches**: `/mcp resource <server> <uri>`.
- **The `mcp_next_catalog` tool**: `discover`, prompts, completions, `events/list`, `events/inbox`, and read-only Skills over MCP (`skills/list`, `skills/get`, `skills/preview`, `resources/directory/read`).
- **MCP Tasks** (`io.modelcontextprotocol/tasks`, spec `2026-07-28`). A `tools/call` that returns `resultType: "task"` is completed inside the client: `tasks/get` polling (plus pushed `notifications/tasks`), `tasks/update` for input requests, `tasks/cancel` on abort. Callers of `callTool()` see only the final result. Commands `/mcp tasks`, `/mcp task`, `/mcp task-cancel`; catalog method `tasks/get`. Task IDs and statuses are kept in `<agent dir>/mcp-next-tasks.json`. Only on `2026-07-28` connections.
- **MCP Apps** (`io.modelcontextprotocol/ui`, spec `2026-01-26`). A tool with `_meta.ui.resourceUri` gets a view: its `ui://` HTML shown in the user's browser inside a sandbox proxy frame, talking JSON-RPC to `src/apps/host.ts` through a loopback web server. Commands `/mcp apps`, `/mcp app`, `/mcp app-close`. `PI_MCP_APPS` is `auto` (default), `manual` or `off`; without a UI it is `off` and the extension is not declared. Tools without `model` in `visibility` are forced to `hidden` exposure.
- **Event bus topics** on `pi.events` for other extensions: `mcp-next:event`, `mcp-next:gap`, `mcp-next:warning`, `mcp-next:notification`, `mcp-next:app` (a view was loaded, with its CSP), `mcp-next:app-log`.
- **`mcp-next.json`**: servers from the earlier version's config file are still read, with `direct` exposure.

The layer reaches upstream through the hooks the patch adds (`McpExtensionHooks` in the vendored `index.ts`, `McpClientHooks` in `runtime.ts`): client capabilities, per-client setup, a wrapper around tool calls (`callTool`, which Apps uses; `callToolDirectly` bypasses it), `/mcp` subcommands, status lines, a per-tool exposure override (`toolExposure`), a flag that codemode may write its prompt section after this extension (`codemodeMayRunAfter`), and access to the server list. In `McpClient`, the patch lets `request()` take HTTP headers and report the request id (Events), adds `setExtensionResultResolver()` (Tasks completes `resultType: "task"` with it), and makes `answerInputRequests()` public.

Invariants to keep:

- Event payloads, skill content and server strings are untrusted data. An event never starts a model turn or calls a tool.
- No `events/*` or `skills/*` request goes to a server that has not advertised the extension.
- The model cannot set `_meta` through `mcp_next_catalog`.
- Elicitation is answered only by an explicit user action, and URLs are shown, never opened.
- A view is hostile content of its server. It never shares an origin with the host page, loads nothing its resource did not declare (`viewCsp` in `apps/meta.ts`), and gets no camera, microphone or geolocation.
- What a view sends out of the sandbox (chat message, link, file) needs the user's confirmation each time. Its model-context updates reach the model only with the user's next prompt, labelled as untrusted.
- A view calls only tools of its own server whose `visibility` includes `app`, and such calls get no view of their own.
- The view web server listens on `127.0.0.1` only and checks the view's token, `Host` and `Origin` on every request.
- Tasks are cancelled with `tasks/cancel`, never `notifications/cancelled`, and each input request of a task is answered once.

## Tests

Three vitest projects, configured in `vitest.config.ts`:

- **`upstream-mcp`** and **`upstream-coding-agent`**: upstream's client, HTTP header and coding-agent MCP tests from `vendor/pi`, unchanged. Tests for transport and OAuth internals now supplied by npm stay upstream. They prove the vendored code and the patch behave as upstream does. Do not edit them; they are replaced on every sync.
- **`e2e`**: this repository's tests in `test/e2e/`.

### How the end-to-end tests work

Each test starts three real things in a temporary directory and mocks nothing inside pi:

- **pi** as a child process in RPC mode (`pi --mode rpc`), with its own agent directory, `HOME` and environment.
- **A scripted model**: a local OpenAI-compatible HTTP endpoint. The test queues what the model answers (`say(...)`, `call(tool, args)`, `script(code)` for codemode) and reads what pi sent it (declared tools, system prompt, tool results).
- **The MCP test server** from `test/server/mcp-server.mjs`, over HTTP in the test process or over stdio as a child of pi. It speaks the handshake revisions (`legacy`), `2026-07-28` (`stateless`), or both (`dual`), and offers tools, resources, prompts, OAuth, Events, Skills, Tasks (the `long_job` tool) and, after `enableApps()`, Apps. Tests drive it (`emitEvent`, `addTool`, `dropSessions`, `failNext`, `expireTask`, ...) and inspect `server.requests`.

`test/e2e/harness.ts` holds all of this: `startPi`, `startServer`, `stdioServer`, `cleanup`, and the `Pi` class (`prompt`, `command`, `status`, `untilConnected`, `untilNotified`, `notifications`, `dialogs`, `toolCalls`, `busEvents`). Dialogs are answered by the test's `onDialog`. Fixture extensions in `test/e2e/fixtures/` stand in for other extensions a user has.

The suite has two halves:

- **`test/e2e/baseline/`** describes pi's existing MCP behavior. It must pass against this extension (`task test:e2e`) **and** against pi's own built-in support (`task test:e2e:builtin`). That is what makes it a regression suite: a baseline test that only passes against this extension describes the wrong thing. Both targets run the stateless suite.
- **`test/e2e/next/`** covers what the layer adds, and is skipped for the built-in target.

The MCP Apps tests (`next/apps.test.ts`) load views in a real headless Chromium with `openInBrowser(url)`: `chromium` on the `PATH` or `PI_MCP_E2E_BROWSER`. Without a browser, the tests that need one are skipped, so check the skip count. The harness replaces `xdg-open` with a recorder (`pi.openedUrls`) and sets `PI_MCP_APPS=manual`, so a view opens only when a test runs `/mcp app`. Views come from `test/e2e/fixtures/sdk-view.ts` (built on the official `@modelcontextprotocol/ext-apps` SDK, a dev dependency, to prove interoperability) and `BARE_VIEW` in the test server (no SDK). Both report what they saw through the app-only tool `app_report`, read from `server.appReports`.

Environment variables: `PI_MCP_E2E_TARGET=builtin` selects the built-in; `PI_MCP_E2E_PI=/path/to/pi` runs another pi, such as an installed binary; `PI_MCP_EVENTS_MIN_POLL_MS` lowers the poll floor (the harness sets 20).

### Writing tests

- Write end-to-end tests, not unit tests: assert on what the model is sent, what the user is shown, and what the MCP server received.
- Behavior pi already has goes in `baseline/`; behavior the layer adds goes in `next/`.
- Call `afterEach(cleanup)`. Wait with `pi.until...` or `eventually(...)`, not fixed sleeps, except to show that something did not happen.
- Tool calls of one model response run concurrently; `pi.toolCalls` is ordered by call start.
- When the test server needs a new capability, add it to `mcp-server.mjs` and its types to `mcp-server.d.mts`.
- Tests must not need network access, credentials, or files outside their temporary directory.

## Before finishing a change

1. `task ci` passes.
2. `README.md` matches the behavior, and this file matches the workflows.
3. Vendored files were changed only through `task patch`.
