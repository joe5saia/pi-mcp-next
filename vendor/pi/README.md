# vendor/pi

Files of the [pi repository](https://github.com/earendil-works/pi) at the commit in `UPSTREAM.json`,
under their paths in that repository, with `patches/*.patch` applied. MIT licensed (`LICENSE`).

Do not edit them by hand without recording it: `task check` compares every file with
`UPSTREAM.json`. To change vendored code, edit it, then run `task patch`.

Files listed under `shims` in `UPSTREAM.json` are not upstream's. The shims under `packages/mcp` bind the patched client to the published MCP package, including its error constructors. The others stand in for modules of the
coding agent that the vendored extension imports by path, and forward to the published
`@earendil-works/pi-coding-agent` package that pi provides to extensions.
