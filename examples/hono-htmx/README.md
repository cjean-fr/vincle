# Vincle + Hono + htmx

**Deno's JSX precompile, on Node, served by Hono, interactivity by htmx — zero framework JS on the client.**

A searchable contact directory. Every page and every htmx fragment is a
Vincle JSX component rendered to final HTML on the server; the only script
the browser loads is htmx itself. View source and check.

```sh
npm install
npm start     # precompiles, then serves http://localhost:4323
```

Requires Node.js 22.12 or later (Hono v5 is ESM-only).

## What to look at

- **The render time, measured.** The footer and each search fragment print
  how long that render actually took on your machine, and every response
  carries a `Server-Timing` header. No promised numbers — the counter is
  the claim.
- **Precompiled JSX.** `npm start` first runs `build.mjs`, which rewrites
  the JSX in `server.tsx` into template literals with
  [`@vincle/precompile`](https://vincle.cjean.fr/integration/precompile) —
  the transform Deno ships, carried to Node/Bun/Vite. Precompile pays per
  repeated render, which is what a server does; a page generated once
  gains little. Open `dist/server.js` after starting: that is what runs.
- **Async components.** `ContactList` awaits its data directly. Swap the
  in-memory array for a database query or a `fetch` and nothing else
  changes — no Suspense boundary, no client runtime.
- **Structural escaping.** Search for `<img src=x onerror=alert(1)>`: the
  query is interpolated as text and comes back escaped, in the fragment
  and in the empty-result message. Static attributes are sanitized at
  build time by the precompile step.
- **Same component, page and fragment.** The first load and every htmx
  swap render the same `ContactList`; there is no second template to keep
  in sync.

## Caveats, stated plainly

- React is not supported: it does not export the precompile helpers, and
  Vincle does not try to be React. This is server-rendered HTML, not a
  client app — if you need hydration, use something else.
- Deno parity is scoped to behavioral fixtures, not a promise of
  bug-for-bug identity with Deno's transform.
- The contacts are a local array so the example runs anywhere; the async
  boundary is real, the data source is yours to plug in.

## Development

```sh
npm run dev   # tsx, runtime JSX, no build step
npm run check # tsc --noEmit
```

`dev.js` is the entry point for playgrounds that run a file instead of
`npm run dev`. htmx is served from the `htmx.org` npm package under a
versioned URL with an immutable cache header, not from a CDN.

## In a browser playground

- StackBlitz: opens, installs and starts `npm run dev` on its own.
- runbun.dev: choose "Install dependencies" in the menu next to Run, then
  press Run (`dev.js` starts the same server).

Playgrounds run the dev path (runtime JSX); the precompiled path is
`npm start` locally.
