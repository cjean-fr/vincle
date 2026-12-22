# create-vincle

## 0.10.3 — 2026-12-22

- Generate Bun and Node projects with `@vincle/core` `^0.11.1`, and pin Deno projects to `npm:@vincle/core@0.11.1`.

## 0.10.2 — 2026-12-08

### Changed

- Generate projects using `@vincle/core` `^0.11.0` instead of `^0.9.1`.

### Fixed

- Type-check every file of the generated project, not only `server.tsx`: the Bun and Node `tsconfig.json` no longer restrict `include`, and the Deno `check` task runs `deno check` on the whole project.
- Print the package version with `--version`: it printed 0.9.0 while the package is 0.10.0. A test now compares it with `package.json`.
- Generated dev servers listen on localhost only, not on all network interfaces (the default of `Bun.serve`, `Deno.serve` and Node's `listen`).

## 0.10.0 — 2026-10-11

### Added

- Support partial search responses in the Bun, Node.js and Deno templates through `X-Vincle-Fragment: results`. HTML responses include `Vary: X-Vincle-Fragment` so caches distinguish full pages from partial results.
- Limit search queries to 100 characters in the form and return HTTP 400 for longer queries on the server.
- Wrap search results in a named `#results` region with `aria-live="polite"` for browser updates.
- Add `create-vincle` to the manual publication workflow and document first-publication usage and partial requests.

### Changed

- Use native `bun check` in generated Bun projects. Node.js projects retain `tsc`; Deno projects retain `deno check`. Bun projects require Bun 1.4.3 or later.

- Generate projects using `@vincle/core` version `^0.9.1` instead of `^0.9.0`.

### Fixed

- Point the starter's Flow guide link to the streaming documentation.
