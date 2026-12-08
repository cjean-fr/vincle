# Vincle + Hono + htmx

A minimal contact search where [`@vincle/core`](https://vincle.cjean.fr) renders the JSX inside a [Hono](https://hono.dev) v5 app, and [htmx](https://htmx.org) swaps the result list without a page reload. No client framework, no hydration.

```sh
npm install
npm run dev   # http://localhost:4323
```

- `server.tsx` holds the whole demo: one page, one fragment route (`/search`), one Node server. Requires Node.js 22.12 or later (Hono v5 is ESM-only).
- The same Vincle component renders the first page and the htmx fragments. The search query is interpolated as text, so markup like `<img src=x onerror=alert(1)>` comes back escaped.
- `htmx.min.js` is served from the `htmx.org` package, not a CDN.
- `dev.js` is the entry point for playgrounds that run a file instead of `npm run dev`.

## In a browser playground

- StackBlitz: opens, installs and starts `npm run dev` on its own.
- runbun.dev: choose "Install dependencies" in the menu next to Run, then press Run (`dev.js` starts the same server).
