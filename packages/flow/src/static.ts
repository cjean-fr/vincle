import { Scope, raw, renderToString, type JSX } from "@vincle/core";

import type { Adapter } from "./adapters/index.js";
import type { FlowOptions } from "./types.js";

import { assertAdapter, assertFlowOptions, PREFIX, describeValue } from "./config.js";
import {
  withFlow,
  initFlowAssets,
  renderFlow,
  suppressFlowAssets,
  type FlowContext,
} from "./context.js";
import { ERR_FLOW_CONFIG, ERR_FLOW_NO_ADAPTER, vincleError } from "./errors.js";
import { flushFragments } from "./flushFragments.js";

const DEFAULT_GENERATE_PATH = (id: string) => `/fragments/${id}.html`;

/**
 * Static generation context for pure-static pages: no adapter, no fragment
 * emission. When `renderToStatic` is called without options, the handler
 * receives this type and cannot call `emitFragments`.
 */
export interface PureStaticContext {
  /** Render a page node, applying adapter.transformShell if present. */
  renderPage(node: () => JSX.Element): Promise<string>;
}

/**
 * Static generation context extended with fragment emission. When
 * `renderToStatic` is called with `{ adapter }`, the handler receives
 * this type and can call `emitFragments` after rendering all pages.
 */
export interface StaticContext extends PureStaticContext {
  /**
   * Materialize every pending fragment as a standalone file. Each is
   * wrapped with `adapter.Frame` and rendered, so `html` is ready to write as
   * is; `url` is the path from `generatePath(id)`.
   */
  emitFragments(cb: (id: string, url: string, html: string) => void | Promise<void>): Promise<void>;
}

export interface StaticOptions extends FlowOptions {
  /** Wire-format adapter for fragment framing. Required when using emitFragments. */
  adapter: Adapter;
  /** Fragment URL convention. Default: (id) => `/fragments/${id}.html`. */
  generatePath?: (id: string) => string;
}

/**
 * The handler-facing context. `emitFragments` is always built; the overloads
 * are what withhold it from a caller that passed no adapter, and the runtime
 * check inside it is for the plain-JS caller the overloads do not reach.
 */
function createStaticContext(
  ctx: FlowContext,
  adapter: Adapter | undefined,
  generatePath: (id: string) => string,
  options?: FlowOptions,
): StaticContext {
  return {
    renderPage: (node) =>
      Scope.with(async () => {
        // A page boundary is an asset boundary: a fresh state before the
        // render, so `<Style>` emits once per page rather than once per site.
        initFlowAssets();
        const html = await renderFlow(node());
        return adapter?.transformShell ? adapter.transformShell(html, ctx) : html;
      }, Scope.snapshot()),

    emitFragments: async (cb) => {
      if (!adapter) {
        throw vincleError(
          `${PREFIX} emitFragments(): emitFragments requires an adapter: fragments cannot ` +
            "be framed into standalone files without one. Pass { adapter: ... } to renderToStatic. " +
            "Example: renderToStatic(handler, { adapter: NativeAdapter })",
          ERR_FLOW_NO_ADAPTER,
        );
      }
      // Standalone fragment files carry no assets: the shell including them
      // already has them, so this scope suppresses emission, and `<Style>`
      // returns null rather than a tag a later pass would have to remove.
      await Scope.with(async () => {
        suppressFlowAssets();
        await flushFragments(
          ctx,
          async (ev) => {
            if (ev.type === "fragment") {
              const framed = await renderToString(
                adapter.Frame({ id: ev.id, children: raw(ev.html) }),
              );
              await cb(ev.id, generatePath(ev.id), framed);
            }
          },
          options,
        );
      }, Scope.snapshot());
      // Emitted fragments leave the store. `flushFragments` tracks what it has
      // processed only within one call, so without this the natural
      // site-generator loop: `renderPage(p); emitFragments(write)` per page,
      // re-emits every earlier fragment on every page: quadratic writes, and
      // each lazy factory replayed, so a `(signal) => fetch(...)` is refetched
      // once per remaining page. A fragment is written to a file here; there is
      // nothing left to drain.
      ctx.fragments.clear();
    },
  };
}

/**
 * Static generation for pure-static sites (no lazy `<Defer>` content).
 * Call without options: the handler receives a `PureStaticContext`
 * without `emitFragments`.
 */
export async function renderToStatic<T>(handler: (ctx: PureStaticContext) => T): Promise<T>;

/**
 * Static generation with deferred fragments.
 * Pass `{ adapter }`: the handler receives a `StaticContext` with
 * `emitFragments` to materialize fragment files.
 */
export async function renderToStatic<T>(
  handler: (ctx: StaticContext) => T,
  options: StaticOptions,
): Promise<T>;

export async function renderToStatic<T>(
  handler: (ctx: StaticContext) => T,
  options?: StaticOptions,
): Promise<T> {
  const adapter = options?.adapter;
  const generatePath = options?.generatePath ?? DEFAULT_GENERATE_PATH;

  // Fail fast on the options, before a single page renders.
  assertAdapter(adapter, "renderToStatic");
  assertFlowOptions(options, "renderToStatic");
  if (options?.generatePath !== undefined && typeof options.generatePath !== "function") {
    throw vincleError(
      `${PREFIX} renderToStatic: generatePath must be a function (id) => string, ` +
        `got ${describeValue(options.generatePath)}. Example: (id) => \`/fragments/\${id}.html\`.`,
      ERR_FLOW_CONFIG,
    );
  }

  return withFlow((ctx) => handler(createStaticContext(ctx, adapter, generatePath, options)), {
    adapter,
    mode: "static",
    generatePath,
    ...(options?.idPrefix === undefined ? {} : { idPrefix: options.idPrefix }),
  });
}
