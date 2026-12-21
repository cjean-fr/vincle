import { raw, renderToString, type JSX } from "@vincle/core";

import type { Adapter } from "./adapters/index.js";
import type { ShellContext } from "./adapters/shared.js";
import type { FlowEvent, FlowOptions, RenderMode, StreamingAdapter } from "./types.js";

import { abortable } from "./abortable.js";
import { assertAdapter, assertFlowOptions } from "./config.js";
import { renderFlow, withFlow } from "./context.js";
import { createStream } from "./create-stream.js";
import { ERR_FLOW_NO_ADAPTER, ERR_FLOW_NO_STREAMING, vincleError } from "./errors.js";
import { flushFragments } from "./flushFragments.js";

/**
 * Split a trailing `</body></html>`: with whitespace anywhere between and
 * after: off the end of the shell.
 *
 * String scanning, not a regex: an end-anchored `/((?:<\/body>)?\s*<\/html>\s*)$/`
 * is quadratic on a shell that does not close with `</html>`, because every start
 * position lets `\s*` run to the end before failing (100 kB of contiguous
 * whitespace: 5,3 s, and doubling the run quadruples it). `renderShell` runs on
 * every render, so a long whitespace run in user content is enough to reach it.
 * `trimEnd()` removes exactly what `\s` matches (WhiteSpace ∪ LineTerminator per
 * spec), so the bytes are unchanged. `redos-audit.test.ts` scans this file, so a
 * regex reintroduced here fails until it is declared and shown to be safe.
 */
function splitClosingTags(shell: string): { body: string; closingTag: string } {
  const withoutTrailing = shell.trimEnd();
  if (!withoutTrailing.endsWith("</html>")) return { body: shell, closingTag: "" };

  const beforeHtml = withoutTrailing.slice(0, -"</html>".length).trimEnd();
  const cut = beforeHtml.endsWith("</body>")
    ? beforeHtml.length - "</body>".length
    : beforeHtml.length;

  return { body: shell.slice(0, cut), closingTag: shell.slice(cut) };
}

/**
 * Turn the event sequence into wire bytes: the shell run, then each event
 * separated from the next. This is the primitive's job, not an adapter's,
 * every streaming adapter serializes events the same way, and only the
 * fragment framing (`Patch`) differs between them.
 *
 * The shell arrives as a run of chunks, not one event. They are consecutive
 * slices of the same document, so nothing may be inserted between them: the
 * separator is written once, when the first non-shell event proves the run is
 * over.
 */
export function encodeWith(
  adapter: Pick<Adapter, "Patch">,
  emit: (html: string) => Promise<void>,
): { write: (ev: FlowEvent) => Promise<void>; flush: () => Promise<void> } {
  let inShell = false;
  // The boundaries this response has already patched. The first patch of one is
  // where the placeholder's fallback is still in place, and the adapter is the
  // one that knows what clearing it takes (a swap style, a stream action, a
  // range): the wire is also where "first" is knowable, the client applying
  // patches in the order they were written.
  const patched = new Set<string>();

  return {
    async write(ev) {
      if (ev.type === "shell") {
        inShell = true;
        await emit(ev.html);
        return;
      }
      // Ride the separator on the next write rather than enqueuing it alone, so
      // a single-chunk shell produces exactly the writes it always did.
      let prefix = "";
      if (inShell) {
        inShell = false;
        prefix = "\n";
      }
      if (ev.type === "fragment") {
        const first = !patched.has(ev.id);
        patched.add(ev.id);
        const wire = await renderToString(
          adapter.Patch({
            id: ev.id,
            children: raw(ev.html),
            merge: ev.merge,
            first,
          }),
        );
        await emit(prefix + wire + "\n");
      } else {
        await emit(prefix + ev.html + "\n");
      }
    },
    async flush() {
      // Shell-only stream (no fragments, no closing tag): the separator still owes.
      if (inShell) await emit("\n");
    },
  };
}

/**
 * Frame one chunk of HTML as a Server-Sent Event. Each line of the chunk is a
 * `data:` line (the client joins them back with `\n`), and a blank line ends
 * the event.
 */
function sseEvent(html: string): string {
  return (
    html
      .replaceAll("\r\n", "\n")
      .replaceAll("\r", "\n")
      .split("\n")
      .map((line) => `data: ${line}\n`)
      .join("") + "\n"
  );
}

/**
 * Render the page shell: run the node factory, strip closing `</body></html>`
 * tags, then apply `adapter.transformShell` if present.
 *
 * `renderFlow` resolves the shell's asset marks before `transformShell` and
 * before fragments can compete for asset names.
 *
 * @returns The transformed shell body (minus closing tags) and the raw closing
 *   tag, so callers can emit them as separate `shell` / `close` events.
 */
export async function renderShell(
  node: () => JSX.Element,
  adapter: {
    transformShell?: (html: string, ctx: ShellContext) => string;
  },
  ctx: ShellContext,
): Promise<{ shellBody: string; closingTag: string }> {
  const shell = await renderFlow(node());
  const { body, closingTag } = splitClosingTags(shell);
  const shellBody = adapter.transformShell ? adapter.transformShell(body, ctx) : body;
  return { shellBody, closingTag };
}

/**
 * Run the full streaming sequence: emit shell → drain fragments → emit close.
 * Skips shell/close when `opts.mode === "fragment"`; `"partial"` emits the shell with
 * no document-level additions and skips close.
 */
export async function runSequence(
  emit: (ev: FlowEvent) => Promise<void>,
  signal: AbortSignal,
  node: () => JSX.Element,
  adapter: Adapter,
  opts: FlowOptions & { mode?: RenderMode },
): Promise<void> {
  await withFlow(
    async (ctx) => {
      const { fragments } = ctx;
      try {
        if (signal.aborted) return;

        // Fragment mode still renders the shell: that render is what registers
        // the fragments we are about to drain, but none of it reaches the wire.
        let shell: Awaited<ReturnType<typeof renderShell>>;
        try {
          shell = await abortable(
            renderShell(node, adapter, {
              fragments: ctx.fragments,
              partial: opts.mode === "partial",
            }),
            signal,
          );
        } catch (error) {
          if (signal.aborted) return;
          throw error;
        }
        const { shellBody, closingTag } = shell;
        if (opts.mode !== "fragment" && shellBody !== "") {
          await emit({ type: "shell", html: shellBody });
        }

        // Fragments resolve their own asset marks against the same `ctx.assets`
        // as the shell. The shell's assets have already been resolved.
        await flushFragments({ fragments }, emit, { ...opts, signal });
        if (opts.mode !== "fragment" && opts.mode !== "partial" && closingTag) {
          await emit({ type: "close", html: closingTag });
        }
      } finally {
        fragments.clear();
      }
    },
    {
      adapter,
      mode: "streaming",
      ...(opts.idPrefix === undefined ? {} : { idPrefix: opts.idPrefix }),
    },
  );
}

/**
 * Validate the streaming entry's inputs before a single byte is rendered:
 * the adapter must be complete, the options must be well-formed. Both public
 * streaming entry points call this, so a misconfiguration fails at setup.
 */
function assertStreamInput(source: string, adapter: Adapter, opts: FlowOptions | undefined): void {
  assertFlowOptions(opts, source);
  if (adapter === undefined) {
    throw vincleError(
      `[vincle/flow] ${source}(): no adapter: streaming needs one to write placeholders and patches. ` +
        "Pass it as the second argument: renderToStream(() => <Page />, NativeAdapter).",
      ERR_FLOW_NO_ADAPTER,
    );
  }
  assertAdapter(adapter, source);
}

/** The same checks for an entry point that writes the wire: the adapter must also stream. */
export function assertWireInput(
  source: string,
  adapter: Adapter,
  opts: FlowOptions | undefined,
): void {
  assertStreamInput(source, adapter, opts);
  if (adapter.capabilities.streaming !== true) {
    throw vincleError(
      `[vincle/flow] ${source}(): this adapter does not stream: capabilities.streaming is false, ` +
        "so it can only produce static output. Use renderToStatic() with this adapter, or pass a " +
        "streaming adapter (TurboAdapter, NativeAdapter, HtmxAdapter, WebPlatformAdapter).",
      ERR_FLOW_NO_STREAMING,
    );
  }
}

/**
 * Return a `ReadableStream<FlowEvent>` with proper backpressure and cancellation.
 */
export function renderToFlowEvents(
  node: () => JSX.Element,
  adapter: StreamingAdapter,
  opts: FlowOptions & { mode?: RenderMode } = {},
): ReadableStream<FlowEvent> {
  assertStreamInput("renderToFlowEvents", adapter, opts);
  return createStream((emit, signal) => runSequence(emit, signal, node, adapter, opts), {
    signal: opts.signal,
  });
}

/**
 * Render to a `ReadableStream<string>` of adapter-encoded HTML: the shell
 * followed by each fragment as wire-format markup.
 *
 * The wire is the primitive's own serialization (`encodeWith`); an adapter
 * only has to declare it can stream (`capabilities.streaming: true`). The
 * runtime check keeps a plain-JS caller from running a static adapter (e.g.
 * ESI) through the streaming path.
 */
export function renderToStream(
  node: () => JSX.Element,
  adapter: StreamingAdapter,
  opts?: FlowOptions & { mode?: RenderMode },
): ReadableStream<string> {
  return renderEncodedStream<string>(node, adapter, opts, false, (emit) => emit);
}

/**
 * Render to a `ReadableStream<string>` of Server-Sent Events: one event for
 * the shell, then one per fragment patch, in the adapter's wire format.
 *
 * This is the transport for clients that apply a response only when it is
 * complete but can consume an event stream, such as htmx with its `sse`
 * extension: each event is swapped as it arrives, so a patch finds the
 * placeholder the shell event put in the page. The document-closing tags are
 * left out, since an event is a piece of a page, never a whole one.
 */
export function renderToEventStream(
  node: () => JSX.Element,
  adapter: StreamingAdapter,
  opts?: FlowOptions & { mode?: RenderMode },
): ReadableStream<string> {
  return renderEncodedStream<string>(node, adapter, opts, true, (emit) => emit);
}

export function renderToByteStream(
  node: () => JSX.Element,
  adapter: StreamingAdapter,
  opts: FlowOptions & { mode?: RenderMode },
  sse: boolean,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  // HTML has one shell write, then newline-delimited writes. SSE writes end
  // in a blank line. A surrogate pair cannot cross either framing boundary.
  return renderEncodedStream<Uint8Array<ArrayBuffer>>(
    node,
    adapter,
    opts,
    sse,
    (emit) => (html) => emit(encoder.encode(html)),
  );
}

function renderEncodedStream<T>(
  node: () => JSX.Element,
  adapter: StreamingAdapter,
  opts: (FlowOptions & { mode?: RenderMode }) | undefined,
  sse: boolean,
  sink: (emit: (value: T) => Promise<void>) => (html: string) => Promise<void>,
): ReadableStream<T> {
  const source = sse ? "renderToEventStream" : "renderToStream";
  assertWireInput(source, adapter, opts);
  return createStream<T>(
    async (emit, signal) => {
      const write = sink(emit);
      const encoder = encodeWith(
        adapter,
        sse
          ? (html) => {
              // The HTML wire pads with newlines; an SSE event needs none.
              const chunk = html.trim();
              return chunk === "" ? Promise.resolve() : write(sseEvent(chunk));
            }
          : write,
      );
      await runSequence(
        sse ? (ev) => (ev.type === "close" ? Promise.resolve() : encoder.write(ev)) : encoder.write,
        signal,
        node,
        adapter,
        opts ?? {},
      );
      await encoder.flush();
    },
    { signal: opts?.signal },
  );
}
