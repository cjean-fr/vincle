# @vincle/flow

## 0.14.0 — 2026-12-22

### Added

- Add `<Suspense>` as the kitajs-shaped entry syntax over `<Defer>`: required
  `fallback`, async children, optional `catch` element or function, and an
  optional `rid` accepted for source compatibility and ignored because Flow
  isolates renders by context. Without `catch`, a child error rejects the
  stream. `<Defer>` remains the full form with targets, merges, timeouts and
  streaming children.
- Add `prerender`: render a page's shell once, then send it with every response, which only renders the content of its `<Defer>`. Each response sets the values of its request in its own `Scope`. The bytes are those of a whole render; on a 37 kB page, the server spends about 28 µs per response instead of 170 on Node, and 20 instead of 157 on Bun, both precompiled.

### Changed

- `serve()` encodes HTML and SSE directly into the response body without an intermediate transform stream. Wire bytes and the string and event APIs are unchanged.
- `NativeAdapter` no longer scans a shell that holds no `<template>`. On a 36 kB page, streaming takes about 30 % less time, and about half the time when the page is precompiled. Output is unchanged.

### Fixed

- `serve()` sends every `Set-Cookie` header, the caller's and the negotiator's. It kept only the last one.
- `renderToFlowEvents()` rejects an adapter that does not stream, such as `EsiAdapter`, with `ERR_VINCLE_FLOW_NO_STREAMING`, like the other streaming entry points.
- `renderToStatic()` applies `idPrefix` to the ids it generates.
- `NativeAdapter` finds the `<template>` of a page that holds an `İ`, a lone `<` in its text or an empty `<!-->` comment before it. The page went out without the polyfill, or with a template it could not read, and the content never loaded in a browser without native support.
- Export `AssetState`, `FragmentEntry` and `FragmentStore` from `@vincle/flow/context` so libraries can emit declarations for inferred wrappers around `FlowContext` without explicit annotations.
- Release all of a failed fragment's asset reservations so another fragment can emit its `<Style>` or `<Script>`, including when the other fragment was already waiting for the same name.

## 0.13.1 — 2026-12-08

### Changed

- Accept any `@vincle/core` from `0.10.0` up to, but not including, `1.0.0` as a peer. A caret range on a `0.x` package stops at the next minor, so each Core minor needed a new release of this package.

### Fixed

- Name the flow renderers when `<Defer>`, `<Slot>`, `<Style>` or `<Script>` render outside one (for example through `renderToString()` from `@vincle/core`), with the new code `ERR_VINCLE_FLOW_NO_RENDER`: the error pointed to `Scope.with()`, which does not set flow up.
- Reject a missing adapter in `renderToStream()` and `renderToFlowEvents()` before rendering, with `ERR_VINCLE_FLOW_NO_ADAPTER`, instead of a `TypeError` on `capabilities`.

## 0.13.0 — 2026-11-28

### Added

- Add `negotiateFetch` to `@vincle/flow/http`: a request that asks for `text/event-stream` in `Accept` gets a partial render framed as events, any other request gets the page (`Vary: Accept`).
- Add `streamInto(target, response, position?)` in the new `@vincle/flow/client` entry: the browser side of a response that a page fetches and inserts into itself. It reads a `mode: "partial"`, `transport: "sse"` response as it arrives, inserts the content next to `target` and hands each patch to the `NativeAdapter` runtime. It rejects a response that is not an event stream, so a caller can fall back to the link. `serve` takes `transport` as an option, not only from a negotiation.
- Add `mode: "partial"` to `serve`, `renderToStream`, `renderToEventStream` and `renderToFlowEvents`: the content with its placeholders and then the patches, for a response that a page fetches and inserts into itself. Unlike `"full"` it adds nothing at document level (the `NativeAdapter` polyfill is not injected, `ShellContext.partial` tells a custom `transformShell`) and drops the closing document tags.
- Add the `idPrefix` option to `FlowOptions` (so to `renderToStream`, `renderToEventStream` and `serve`): the prefix of the generated fragment ids, so a response that patches a page already holding ids from its own render, such as a fragment fetched by htmx, cannot collide with them.
- Add `renderToEventStream` and the `transport: "sse"` negotiation: the page is sent as `text/event-stream`, one event for the shell and one per patch. `negotiateHtmx` selects it for an htmx request that accepts `text/event-stream`, which is what htmx's `sse` extension sends, so `HtmxAdapter` patches now reach the page as they resolve. Without the extension htmx applies the response only when complete, and the patches find no placeholder to replace.

### Fixed

- Start a `<Defer>` that a running stream registers at once. The drain waited for every live stream to finish before it looked for fragments registered meanwhile, so a `<Defer>` nested in the content of a stream stayed on its fallback for as long as any other stream was still open.

### Changed

- Encode streaming events directly into the output stream, preserving framing, cancellation and backpressure without an intermediate transform stream.

## 0.12.0 — 2026-11-01

### Fixed

- Keep `<Style>` / `<Script>` deduplication on document order under concurrent siblings: the first occurrence of a `name` _in the document_ emits, even when a later occurrence finishes rendering first. Claims now register a mark and the winner is decided after the render, so only the winning occurrence's content factory is evaluated, with the Provider and `Scope` context of its own position.

### Added

- Add the `update` merge type: it replaces the target's content and keeps the element itself. Turbo maps it to its `update` stream action, HTMX to the `innerHTML` swap, and the Native polyfill replaces the target's children with `replaceChildren` (falling back to the placeholder's range when the target has no element). `NativeAdapter` now declares it, so `merge="update"` is accepted there too.
- Pass each `Patch` a `first` boolean, `true` on the boundary's first patch of the response, while the placeholder's `fallback` is still in place. An adapter whose boundary is an element replaces the placeholder's content on that patch instead of inserting next to it, so the fallback does not stay next to the streamed content; the built-in HTMX and Turbo adapters do so, and the Native polyfill empties the placeholder's range before inserting.

### Changed

- Say in the fragment error log, when no `onError` handler is set, that the placeholder keeps its fallback.
- Require `@vincle/core` `^0.10.0` as a peer, the version whose concurrent sibling rendering the deduplication order builds on.

## 0.11.0 — 2026-10-11

### Added

- Add optional `maxConcurrency` to streaming and static rendering options to limit active deferred fragments, including live streams. Concurrency remains unlimited by default; lazy factories start only when a slot is available, and queued factories do not start after request cancellation.
- Add `onObserve` and the exported `FlowObservation` type for fragment lifecycle diagnostics: start, completion, error, timeout and cancellation, with the fragment ID, elapsed milliseconds and optional error. Observer exceptions do not affect rendering, and `onError` continues to control fallback rendering.

### Changed

- Allow `renderToStatic` to accept the shared Flow options, including cancellation, default timeouts, error fallbacks, concurrency limits and diagnostics, and forward them to fragment emission.

## 0.10.1 — 2026-10-08

### Fixed

- Stop waiting for a pending shell render when the request is cancelled, allowing the stream to close and fragment storage to be cleared.
- Give error fallbacks a fresh render deadline using the fragment timeout or default timeout, and interrupt them on request cancellation. Preserve the original content error if fallback rendering fails or times out, without invoking the error handler again.

## 0.10.0 — 2026-10-05

### Breaking changes

- Remove `<Include>` and its error codes. Static `<Defer>` already emits a placeholder using `generatePath(id)`. Use `<Slot>` with `<Defer>` for named insertion points; arbitrary external includes must be handled by the application.

### Changed

- Own experimental Fragment Include template attributes and Turbo element types through module augmentation of Core's neutral interfaces. Make these augmentations reachable from published declarations and every public JSX entry point.
- Drain deferred fragments through a store cursor instead of maintaining a separate processed set.
- Refresh the README with concise usage and Bun, pnpm, and npm installation commands.

### Fixed

- Combine the HTTP request's abort signal with the caller's signal in `serve()`, cancelling rendering when the client disconnects.
- Stop waiting for user work that ignores cancellation; call `return()` on unfinished iterators without blocking cancellation.
- Continue discovering nested `<Defer>` nodes inside retained fallbacks.
- Match a placeholder's closing `<?end>` among its siblings, preserving surrounding content and nested marker ranges.
- Keep unmatched patch templates in the DOM until they can be applied.
- Protect polyfill-owned patch templates from partially implemented browser-native patching and detect active fragment includes without treating comments, raw text, or inert templates as active content.

Changes since the npm release 0.9.0 (commit `02b6840`).
