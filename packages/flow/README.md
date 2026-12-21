# @vincle/flow

> **Experimental.** Flow explores deferred fragments and streaming on top of
> `@vincle/core`. Its API and wire format track the
> [declarative partial updates](https://github.com/WICG/declarative-partial-updates)
> specification and will change with it, with breaking changes between
> releases.
>
> The wire format has a native path and a polyfilled one: `NativeAdapter`
> covers both, `WebPlatformAdapter` requires the native one. Which engines
> implement it today: [caniuse](https://caniuse.com/wf-template-for).

Deferred fragments and streaming for `@vincle/core`. Send the page shell first,
then patch in content as it becomes ready. Also supports static generation
with separate fragment files.

## Install

```sh
bun add @vincle/core @vincle/flow
pnpm add @vincle/core @vincle/flow
npm install @vincle/core @vincle/flow
```

Configure JSX with `jsx: "react-jsx"` and `jsxImportSource: "@vincle/core"`.

## Usage

```tsx
import { Suspense, renderToStream } from "@vincle/flow";
import { NativeAdapter } from "@vincle/flow/adapters";

async function Content() {
  return <p>Deferred content</p>;
}

const stream = renderToStream(
  () => (
    <html>
      <body>
        <h1>Ready immediately</h1>
        <Suspense fallback={<p>Loading…</p>}>
          <Content />
        </Suspense>
      </body>
    </html>
  ),
  NativeAdapter,
);

const response = new Response(stream.pipeThrough(new TextEncoderStream()), {
  headers: { "content-type": "text/html; charset=utf-8" },
});
```

`Suspense` is the entry syntax: `fallback` in the shell, async children patched
in when ready, and an optional `catch` element or function for their errors.
Without `catch`, a child error rejects the stream. A kitajs `rid` prop is
accepted for source compatibility and ignored: Flow isolates each render by
context, so no request id has to be threaded through the tree; the
`@vincle/no-suspense-rid` lint rule flags it as removable. Interpolated
strings are escaped by default, in the shell and in streamed fragments alike.

`Defer` is the full form behind it, with named targets, merge positions,
timeouts and streaming children. `Slot` declares a named insertion point. Use
`serve` from `@vincle/flow/http` for HTTP responses, or `renderToStatic` for
static generation. `prerender` renders the shell once and reuses it for every
request.

Adapters are exported from `@vincle/flow/adapters`: Native (automatic polyfill),
Turbo, HTMX, WebPlatform (requires browser support) and ESI (static only).

[Streaming](https://vincle.cjean.fr/integration/flow/streaming) ·
[Static generation](https://vincle.cjean.fr/integration/flow/static) ·
[Adapters](https://vincle.cjean.fr/integration/flow/adapters) ·
[API](https://vincle.cjean.fr/api/flow/rendertostream)

MIT © Christophe Jean

### Concurrency and diagnostics

Streaming options and `renderToStatic` options accept `maxConcurrency` and
`onObserve`:

```ts
const options = {
  maxConcurrency: 8,
  defaultTimeout: 5000,
  onObserve(event) {
    console.log(event.id, event.phase, event.durationMs);
  },
};
```

The limit counts active fragments, including live streams, until their output
has been emitted. It defaults to unlimited concurrency. Use lazy factories to
limit data fetching: a promise created before rendering has already started.
Long-lived streams occupy a slot; set a timeout or reserve sufficient slots
for the other fragments. Nested fragments retain generation ordering.

Observations have phases `start`, `complete`, `error`, `timeout`, or `cancel`,
a fragment ID, elapsed milliseconds, and an optional error. A recovered error
remains an error observation. Observer exceptions are ignored. `onError` still
controls fallback rendering; diagnostics do not replace it.
