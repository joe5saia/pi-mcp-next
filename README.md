# pi-mcp-next

A [pi](https://github.com/earendil-works/pi) extension that replaces pi's built-in MCP support with the same code from pi's `main` branch, plus a layer for what that code does not do yet.

- **Baseline:** pi's MCP client (`packages/mcp`) and its built-in MCP extension (`packages/coding-agent/src/extensions/mcp`), vendored unchanged from the commit named in `vendor/pi/UPSTREAM.json`. That includes MCP `2026-07-28` (the stateless revision), which pi 1.7.0 does not have.
- **On top** (`src/`): MCP Events, MCP Tasks, MCP Apps, elicitation, watches of single resources, and the `mcp_next_catalog` tool for prompts, completions, event types, and read-only Skills over MCP.

Everything pi documents for MCP works as documented: `mcp.json`, project overrides, exposure, OAuth, `/mcp`, the resource tools. See pi's `docs/mcp.md`.

## Install

Needs Node 22.19 or later and pi 1.7.0 or later.

```sh
pi install git:github.com/joe5saia/pi-mcp-next
```

pi clones the repository into `~/.pi/agent/git/` and installs its runtime dependencies. `pi update git:github.com/joe5saia/pi-mcp-next` pulls the latest commit; run `/reload` in open sessions afterwards. `pi remove` with the same source uninstalls it.

To run a working copy instead, for development, remove the git package and install the checkout: `task install && pi install "$PWD"`. Install only one of the two, since both register `/mcp`.

The extension registers `/mcp`, so pi leaves its built-in MCP extension out and warns about that at every start. To silence the warning, turn the built-in off in `~/.pi/agent/settings.json`:

```json
{ "extensions": ["-builtin:mcp"] }
```

Remove that line again when you remove this package. `pi --no-mcp` turns this extension off for one run, as it does the built-in.

Shell commands (`pi mcp add`, `pi mcp list`, `pi mcp login`) do not load extensions and keep using the pi release's own client. They read and write the same `mcp.json` and `mcp-auth.json`.

## Changes from pi-mcp-next 0.2

Version 0.2 was a separate client beside pi's. This version is pi's client.

| 0.2 | Now |
|---|---|
| `/mcp-next status`, `login`, `reconnect` | `/mcp`, `/mcp login`, `/mcp reconnect` |
| `/mcp-next events`, `watch`, `resource`, `stop`, `inbox` | `/mcp events`, `/mcp watch`, `/mcp resource`, `/mcp stop`, `/mcp inbox` |
| Tools named `mcp__next_<server>__<tool>` | `mcp__<server>__<tool>` |
| Servers in `mcp-next.json` | Servers in `mcp.json`. `mcp-next.json` is still read; move its entries when convenient |
| Credentials in memory, sign-in at every start | Credentials in `~/.pi/agent/mcp-auth.json`, as pi stores them |
| `mcp_next_catalog` reads resources | pi's `read_mcp_resource` and `list_mcp_resources` do |
| Tries `2026-07-28` first | Sends `initialize` first, as pi does (see below) |

Servers from `mcp-next.json` keep `"exposure": "direct"`, which is how 0.2 declared tools. A server of the same name in `mcp.json` wins.

### Protocol version

pi starts every connection with `initialize` and uses `2026-07-28` only for servers that reject it. A server that speaks both revisions therefore stays on the earlier one, where MCP Events does not exist. Select the stateless revision for such a server:

```json
{ "mcpServers": { "pecia": { "url": "https://pecia.joesaia.trade/mcp", "protocol": "2026-07-28" } } }
```

`/mcp events <server>` says so when this is the reason it cannot list events.

## MCP Events

[MCP Events](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`, SEP-3415) is in beta. The extension declares it to every server and uses it only with servers on `2026-07-28` that advertise it.

```text
/mcp events <server>                      list event types and their arguments
/mcp watch <server> <event> [JSON]        subscribe; arguments are checked against the event's schema
/mcp watches                              list watches (also shown by /mcp outside the TUI)
/mcp stop <watch>                         end a watch
/mcp inbox                                the last events received
```

A watch polls (`events/poll`) when the event type offers it and otherwise holds an `events/stream` request open. Webhook-only event types can be listed but not watched: pi has no public callback endpoint.

- **Resumption.** The server's cursor and the last 256 event IDs are stored in `~/.pi/agent/mcp-next-cursors/`, one private file per session, server, event and arguments. Neither payloads nor arguments are written there. Starting the same watch again in the same session continues from the cursor.
- **Failures.** A watch tries again after 1, 5 and 30 seconds, from its cursor, and stops after that. It stops at once when the server refuses or terminates the subscription. A push stream that sends nothing for three heartbeat intervals is opened again.
- **Gaps.** When the server reports that it could not serve from the stored position (`truncated`), the watch says that events may have been skipped and goes on.
- **Events are untrusted data.** An event shows a notification, enters the inbox, and is published on pi's event bus. It never starts a model turn or calls a tool. The model reads the inbox with `mcp_next_catalog` (`events/inbox`) when asked.

Other extensions listen on `pi.events`:

| Topic | Payload |
|---|---|
| `mcp-next:event` | `{ server, watch, name, eventId, timestamp, data }` |
| `mcp-next:gap` | `{ server, watch, name }` |
| `mcp-next:warning` | `{ server, watch, name, message }` |
| `mcp-next:notification` | `{ server, method, params? }` for resource updates and prompt, resource and event-type list changes |

## MCP Tasks

[Tasks](https://modelcontextprotocol.io/extensions/tasks/overview) (`io.modelcontextprotocol/tasks`) let a server answer a tool call with a task handle and finish the work later. pi declares the extension on every request. When a `tools/call` returns a task, the tool call waits for it, so the model and codemode scripts see only the final result:

- It polls `tasks/get` at the interval the server asks for (never faster than once a second), and takes pushed `notifications/tasks` when the server sends them.
- A task in `input_required` is answered once with `tasks/update`, through the same dialogs as elicitation.
- Aborting the tool call sends `tasks/cancel`.
- A `failed` task, a task the server cancelled, and a task the server no longer knows fail the tool call with the server's message.
- The server's status messages show as the tool's progress.

| Command | Does |
|---|---|
| `/mcp tasks` | Lists the tasks pi knows of, newest last |
| `/mcp task <server> <task>` | Asks the server for the task's state and result |
| `/mcp task-cancel <server> <task>` | Asks the server to cancel it |

Task IDs, tool names and statuses (no arguments or results) are kept in `<agent dir>/mcp-next-tasks.json`, so a task that outlived its tool call can be looked up after a restart. The model can do the same with `mcp_next_catalog` `tasks/get`.

Tasks need a `2026-07-28` connection to a server that advertises the extension. The experimental tasks of the `2025-11-25` revision are not implemented.

## MCP Apps

[Apps](https://modelcontextprotocol.io/extensions/apps/overview) (`io.modelcontextprotocol/ui`, spec `2026-01-26`) let a tool come with an interactive view: an HTML resource (`ui://…`) that renders the tool's result. pi is a terminal program, so views are shown in your browser, served from two loopback ports of the pi process.

When the model calls a tool that has a view, the model gets the tool's result as always, and the view opens in the browser with the tool's arguments and result. The view can:

- call the server's tools and read its resources (only tools whose `visibility` includes `app`; calls go to the view's own server)
- put text into the model's context (`ui/update-model-context`): the latest update of each view goes with your next prompt, once, marked as untrusted data
- ask to send a chat message, open a link, or save a file: **each asks you first**. Links must be `http(s)`. Files go to `~/Downloads` under a sanitized name and never overwrite
- switch between `inline` and `fullscreen`, log (to the `mcp-next:app-log` bus topic), and close itself

Tools with `visibility: ["app"]` are never declared to the model, whatever `exposure` says.

| Command | Does |
|---|---|
| `/mcp apps` | Lists the views of the session |
| `/mcp app [view]` | Opens a view (the newest without a number) in the browser |
| `/mcp app-close <view>` | Closes a view, letting it save its state first |

`PI_MCP_APPS` sets when views open: `auto` (default) as soon as the tool is called, `manual` only on `/mcp app`, `off` for no views (the extension is then not declared, so servers fall back to text). Print and JSON modes behave as `off`. `PI_MCP_APPS_DOWNLOAD_DIR` changes where files are saved.

### Sandbox

A view is content of the MCP server and is treated as hostile:

- It runs in a sandboxed frame inside a proxy frame on its own origin, different from the page that talks to pi. It cannot reach that page.
- Its content security policy allows inline script and style and nothing from the network, except the origins the resource declares in `_meta.ui.csp`. Entries that are not plain origins are dropped. No `eval`.
- Of the permissions a resource can ask for, only `clipboardWrite` is granted. Camera, microphone and geolocation are not.
- The page is served only on `127.0.0.1`, to requests that carry the view's random token and the right `Host` and `Origin`.
- pi reads the view's messages as JSON-RPC and answers only the methods above. Everything else is `Method not found`.

Not implemented: sampling from views, the `pip` display mode, streaming of partial tool arguments, and the tools a view itself offers (draft spec).

## Elicitation

Tools that ask the user for input work in interactive and RPC sessions, on both protocol eras. Form requests ask once whether to share, then field by field; URL requests show the URL and never open it. Only `https` URLs without credentials are shown. Print and JSON modes do not declare elicitation, so servers fail such calls instead of waiting.

## Resource watches

`/mcp resource <server> <uri>` subscribes to one resource (`resources/subscribe`, or a `subscriptions/listen` stream on `2026-07-28`) and notifies when it changes.

## mcp_next_catalog

One tool, declared when a server has `direct` exposure and reachable from codemode scripts otherwise. `method` is one of:

- `discover`: protocol version, server info, capabilities, instructions
- `prompts/list`, `prompts/get`, `completion/complete`
- `events/list`, `events/inbox`
- `tasks/get`: state and result of a task
- `skills/list`, `skills/get`, `skills/preview`, `resources/directory/read` ([Skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview)): read-only. `skills/preview` returns one text file of a skill after checking it against the size and SHA-256 the server lists, and `SKILL.md` against the entry's frontmatter. Nothing is installed or activated.

## Not implemented

Webhook event delivery, sampling, and the legacy HTTP+SSE transport.

## Layout

```text
extension.ts            entry point pi loads
src/                    the layer on top: events, tasks, apps, elicitation, skills, catalog, commands
vendor/pi/              files of the pi repository at one commit, plus shims (see vendor/pi/README.md)
patches/                the changes made to vendored files: hooks the layer uses
packages/pi-mcp/        makes vendor/pi/packages/mcp importable as @earendil-works/pi-mcp
test/server/            a local MCP test server (HTTP and stdio, both protocol eras, OAuth, Events, Skills, Tasks, Apps)
test/e2e/               end-to-end tests
```

The patch adds extension points and changes no behavior: client capabilities, per-client setup and a wrapper around tool calls in `runtime.ts`; `/mcp` subcommands, status lines and a per-tool exposure override in `index.ts`; and request headers, the request id and resolvers for extension result types in `client.ts`. Upstream's own tests pass with it applied.

### Update the baseline

```sh
task sync -- --fetch        # vendor origin/main of ~/Projects/pi and apply patches/
task ci
```

`task sync -- --repo <checkout> --ref <ref>` picks another checkout or commit. When a patch no longer applies, fix the vendored file by hand and run `task patch`.

## Tests

Tasks are defined in `Taskfile.yml` and run with [Task](https://taskfile.dev); `task` lists them. Arguments after `--` go to the underlying command, for example `task test:e2e -- test/e2e/next/events.test.ts`.

```sh
task test                # upstream's suites, then the end-to-end suite
task test:upstream       # pi-mcp's and the coding agent's MCP tests, unchanged, against vendor/pi
task test:e2e            # this extension in a real pi process
task test:e2e:builtin    # the same baseline tests against the built-in MCP support of the pi release
task test:conformance    # the official MCP client conformance suite (downloads it with npx)
task check               # vendor/pi matches UPSTREAM.json; types
task ci                  # check, test, and test:e2e:builtin
```

The end-to-end tests start `pi --mode rpc` with a scripted model behind a local OpenAI-compatible endpoint and the MCP server in `test/server/`. They assert on what the model is sent, what the user is shown, and what the MCP server received. No network, credentials, or files outside a temporary directory.

- `test/e2e/baseline/` describes pi's current MCP behavior. It passes against this extension and, with `task test:e2e:builtin`, against pi's own built-in support, which is what makes it a regression suite. `stateless.test.ts` is skipped against the 1.7.0 built-in, which predates `2026-07-28`.
- `test/e2e/next/` covers what this package adds.

The MCP Apps tests show views in a headless Chromium (`chromium` on the `PATH`, or `PI_MCP_E2E_BROWSER`) and are skipped without one.

`PI_MCP_E2E_PI=/path/to/pi` runs the suite against another pi, such as an installed binary. `task test-server` starts the test server on its own for manual testing.

## License

MIT, see `LICENSE`. The files under `vendor/pi/` are copied from [pi](https://github.com/earendil-works/pi), copyright Earendil Inc., also MIT; their license is `vendor/pi/LICENSE`, and the notices for code pi itself adapted are in `vendor/pi/packages/mcp/THIRD_PARTY_NOTICES/`.
