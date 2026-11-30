# vendor/pi

Files of the [pi repository](https://github.com/earendil-works/pi) at the commit in `UPSTREAM.json`,
under their paths in that repository, with `patches/*.patch` applied. MIT licensed (`LICENSE`).

Do not edit them by hand without recording it: `npm run check` compares every file with
`UPSTREAM.json`. To change vendored code, edit it, then run
`node scripts/sync-upstream.mjs --make-patch pi-mcp-next` and `npm run sync`.

Files listed under `shims` in `UPSTREAM.json` are not upstream's. They stand in for modules of the
coding agent that the vendored extension imports by path, and forward to the published
`@earendil-works/pi-coding-agent` package that pi provides to extensions.
