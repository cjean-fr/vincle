import { Scope, type Awaitable, type JSX } from "@vincle/core";
import { isAsyncIterable } from "@vincle/core/html";

import type { DeferContent, FlowOptions, StreamingAdapter } from "./types.js";

import { abortable } from "./abortable.js";
import { assertFlowOptions, PREFIX } from "./config.js";
import { captureShell, Flow, withFlow } from "./context.js";
import { createStream } from "./create-stream.js";
import { ERR_FLOW_SHARED_CONTENT, vincleError } from "./errors.js";
import { flushFragments } from "./flushFragments.js";
import { assertWireInput, encodeWith, renderShell } from "./render.js";

/** Generated ids belong to the shell, so a response cannot change their prefix. */
export type ResponseOptions = Omit<FlowOptions, "idPrefix">;

export interface Prerendered {
  /**
   * The bytes of one response: the shell, then the page's `<Defer>` content
   * rendered for this request. `setup` runs in a `Scope` of its own, which
   * starts with the values the shell set: put there what the content reads.
   */
  respond(
    setup: () => Awaitable<void>,
    opts?: ResponseOptions,
  ): ReadableStream<Uint8Array<ArrayBuffer>>;
}

/**
 * Render a page's shell once and send it with every response, which then only
 * renders the content of its `<Defer>`. The shell is common to all requests:
 * what depends on one belongs in a `<Defer>`.
 *
 * @example
 * ```tsx
 * const page = await prerender(() => <Page />, NativeAdapter);
 *
 * const handle = (req: Request) =>
 *   new Response(page.respond(() => Scope.set(User, userOf(req)), { signal: req.signal }), {
 *     headers: { "content-type": "text/html; charset=utf-8" },
 *   });
 * ```
 */
export async function prerender(
  node: () => JSX.Element,
  adapter: StreamingAdapter,
): Promise<Prerendered> {
  assertWireInput("prerender", adapter, undefined);
  const config = { adapter, mode: "streaming" } as const;
  const text = new TextEncoder();

  const { shell, head, closingTag } = await withFlow(async ({ fragments }) => {
    const rendered = await renderShell(node, adapter, { fragments, partial: false });
    return {
      shell: captureShell(),
      head: text.encode(rendered.shellBody + "\n"),
      closingTag: rendered.closingTag,
    };
  }, config);
  for (const [id, { content }] of shell.fragments) assertRepeatable(id, content);

  const respond = async (
    emit: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
    signal: AbortSignal,
    setup: () => Awaitable<void>,
    opts: ResponseOptions,
  ) => {
    // A copy: whoever receives a chunk may write to it or transfer it.
    await emit(head.slice());
    try {
      await abortable(Promise.resolve(setup()), signal);
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    const wire = encodeWith(adapter, (html) => emit(text.encode(html)));
    await flushFragments(Scope.get(Flow), wire.write, { ...opts, signal });
    if (closingTag) await wire.write({ type: "close", html: closingTag });
  };

  return {
    respond(setup, opts = {}) {
      assertFlowOptions(opts, "respond");
      return createStream<Uint8Array<ArrayBuffer>>(
        async (emit, signal) =>
          await withFlow(() => respond(emit, signal, setup, opts), config, shell),
        { signal: opts.signal },
      );
    },
  };
}

/** Refuse content that runs once: every response after the first would repeat it or find it empty. */
function assertRepeatable(id: string, content: DeferContent): void {
  if (![content].flat(Infinity).some(isRunning)) return;
  throw vincleError(
    `${PREFIX} prerender: <Defer target="${id}"> holds a promise or an iterator that is already ` +
      "running, and every response would share it. Pass a function, which runs for each " +
      `response: <Defer target="${id}">{() => load()}</Defer>.`,
    ERR_FLOW_SHARED_CONTENT,
  );
}

// `instanceof`, as in core: a precompiled template has a `then` too, and renders anew each time.
const isRunning = (value: unknown): boolean =>
  value instanceof Promise ||
  isAsyncIterable(value) ||
  typeof (value as { next?: unknown } | null)?.next === "function";
