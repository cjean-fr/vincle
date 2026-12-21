import { buildAttrs } from "./attrs.js";
import {
  escapeContent,
  escapeRawTagContent,
  isAsyncIterable,
  isIterable,
  isRawtextTag,
  joinRawTagContent,
  renderLeaf,
  valueToText,
} from "./escape.js";
import { serializeChildless, serializeElement } from "./serialize.js";
import { childNamespace, NS_HTML, type Namespace } from "./tag.js";
import {
  isRawString,
  isTemplateNode,
  isVNode,
  providerMarker,
  RawString,
  TemplateNode,
  VNode,
  type ProvideFn,
} from "./types.js";

/**
 * Render a JSX tree to an HTML string. Text is escaped; only `raw()` is not.
 *
 * Components may be async. Sibling subtrees start in document order and run
 * concurrently once one of them suspends, at most 1024 at a time; the output
 * is joined in document
 * order whatever the completion order. A failure arrives as a rejection,
 * never as a synchronous throw, and rejects as soon as it happens, without
 * waiting for the siblings still in flight.
 *
 * @example
 * ```tsx
 * import { renderToString, raw } from "@vincle/core";
 *
 * async function Comments({ postId }: { postId: string }) {
 *   const list = await fetchComments(postId);
 *   return <ul>{list.map((c) => <li>{c.body}</li>)}</ul>;
 * }
 *
 * await renderToString(
 *   <article>
 *     <h1>{title}</h1>
 *     {raw(trustedHtml)}
 *     <Comments postId="1" />
 *   </article>,
 * );
 * ```
 */
export function renderToString(node: unknown): Promise<string> {
  try {
    return Promise.resolve(renderNode(node, NS_HTML));
  } catch (error) {
    // A synchronous throw would escape the caller's `.catch()`.
    return Promise.reject(error);
  }
}

/**
 * `ns`: the parsing rules of the element this node sits in. Only a `<script>`
 * or `<style>` asks (HTML reads its text as raw text, foreign content as
 * markup), but the answer comes from an ancestor, so it travels with the walk.
 * Template holes get it through `TemplateNode.render(ns)`.
 *
 * `ns` has no default: a default parameter on this recursive function cost 5% on
 * a tree of components (measured, 5 runs each), so every caller says where it is.
 */
export function renderNode(vnode: unknown, ns: Namespace): string | Promise<string> {
  // Fast path for leaves and `RawString`: saves 3.5 to 7.6% on `text`, `stack`, `realworld`.
  if (typeof vnode !== "object" || vnode === null) return renderLeaf(vnode, undefined);
  if (vnode instanceof RawString) return vnode.value;
  // This copy's own classes first: a brand test on an element, the most common
  // node, would only ever miss.
  if (!(vnode instanceof VNode)) {
    if (vnode instanceof TemplateNode) return vnode.renderText(ns);
    if (isRawString(vnode)) return vnode.value;
    if (vnode instanceof Promise) return vnode.then((v) => renderNode(v, ns));
    if (Array.isArray(vnode)) return renderChildrenAsync(vnode, undefined, ns);
  }
  if (isVNode(vnode)) {
    if (typeof vnode.tag === "function") {
      const comp = vnode.tag;
      const provide = (comp as unknown as { [providerMarker]?: ProvideFn })[providerMarker];
      if (provide) {
        return provide(vnode.attrs["value"], () => renderNode(vnode.children, ns));
      }
      let result: unknown;
      try {
        result = comp(vnode.attrs);
      } catch (error) {
        return Promise.reject(annotate(error, comp));
      }
      // By reference: a wrapper would allocate a closure per component.
      if (result instanceof Promise) {
        return result.then(
          (v) => renderNode(v, ns),
          (error: unknown) => {
            throw annotate(error, comp);
          },
        );
      }
      if (isAsyncIterable(result)) {
        return collectAsyncIterable(result, (chunk) => renderNode(chunk, ns)).catch(
          (error: unknown) => {
            throw annotate(error, comp);
          },
        );
      }
      return renderNode(result, ns);
    }

    // The tag is validated in `jsx()`, the only way an element is built.
    const { tag, attrs, children } = vnode;

    const attrStr = buildAttrs(attrs, tag);
    // The rawtext rule is the HTML parser's. Under `<svg>` and `<math>` the text
    // of a script or style is markup, so it takes the ordinary escape.
    // Only `svg` and `math` leave HTML, in any case: the length and the second
    // letter ('v', 'a') keep every other tag off the call.
    let childNs: Namespace = NS_HTML;
    if (ns !== NS_HTML) childNs = childNamespace(tag, attrs, ns);
    else if (tag.length === 3 || tag.length === 4) {
      const c1 = tag.charCodeAt(1) | 32;
      if (c1 === 118 || c1 === 97) childNs = childNamespace(tag, attrs, ns);
    }
    const childTag = ns === NS_HTML && isRawtextTag(tag) ? tag : undefined;

    // Promised attribute value, e.g. `<a href={resolveUrl()}>`.
    if (typeof attrStr !== "string") {
      return attrStr.then(async (resolved) =>
        children === undefined
          ? serializeChildless(tag, resolved)
          : serializeElement(tag, resolved, await renderChildrenAsync(children, childTag, childNs)),
      );
    }

    if (children !== undefined) {
      const content = renderChildrenAsync(children, childTag, childNs);
      if (content instanceof Promise) {
        return content.then((c) => serializeElement(tag, attrStr, c));
      }
      return serializeElement(tag, attrStr, content);
    }
    return serializeChildless(tag, attrStr);
  }
  if (isTemplateNode(vnode)) {
    const result = vnode.render(ns);
    return result instanceof Promise ? result.then((value) => value.value) : result.value;
  }
  // Arrays and VNodes are never async iterables: only the rest pays for the protocol tests.
  if (isAsyncIterable(vnode)) return collectAsyncIterable(vnode, (chunk) => renderNode(chunk, ns));
  if (isIterable(vnode)) return renderChildrenAsync(Array.from(vnode), undefined, ns);
  return valueToText(vnode);
}

function renderChildrenAsync(
  children: unknown,
  rawtextTag?: string,
  ns: Namespace = NS_HTML,
): string | Promise<string> {
  // A lone child needs the rawtext rule too (`<script>{promise}</script>`).
  if (!Array.isArray(children)) return renderChild(children, rawtextTag, ns);
  if (children.length === 0) return "";

  // Concatenate directly: an intermediate array costs 35% on `realworld`.
  let out = "";
  if (rawtextTag === undefined) {
    for (let i = 0; i < children.length; i++) {
      const part = renderChild(children[i], undefined, ns);
      if (typeof part !== "string")
        return renderChildrenFrom(out, part, children, i + 1, undefined, ns);
      out += part;
    }
    return out;
  }

  for (let i = 0; i < children.length; i++) {
    const part = renderChild(children[i], rawtextTag, ns);
    // First child that suspends: start the rest and join in document order.
    if (typeof part !== "string")
      return renderChildrenFrom(out, part, children, i + 1, rawtextTag, ns);
    out = joinRawTagContent(out, part, rawtextTag);
  }
  return out;
}

/**
 * The most sibling subtrees rendered at once once one of them suspends: the
 * rest start as in-flight siblings settle, so a `.map()` over thousands of
 * async components stays bounded instead of starting every sibling at once.
 */
const MAX_CONCURRENT_SIBLINGS = 1024;

/**
 * Finish a child list whose `from - 1`-th element suspended: start the
 * remaining siblings through the bounded window, then join in document order.
 *
 * **Siblings run concurrently, output stays in document order.** `Scope` is
 * shared per render and not arbitrated: a sibling that sets a value after
 * awaiting races with other siblings. Ordered coordination goes through
 * `<Defer>` / `<Slot>` in `@vincle/flow`.
 */
function renderChildrenFrom(
  prefix: string,
  pending: Promise<string>,
  children: unknown[],
  from: number,
  rawtextTag: string | undefined,
  ns: Namespace,
): Promise<string> {
  return settleCapped(children.length - from + 1, (index) =>
    index === 0 ? pending : renderChild(children[from + index - 1], rawtextTag, ns),
  ).then((values) => {
    let out = prefix;
    for (const value of values) {
      out = rawtextTag === undefined ? out + value : joinRawTagContent(out, value, rawtextTag);
    }
    return out;
  });
}

/**
 * Resolve `count` parts to their values, in list order. `start(index)` renders
 * one part; at most MAX_CONCURRENT_SIBLINGS promises are in flight at
 * once, so the rest start as earlier ones settle (a part that renders
 * synchronously never occupies a slot). The first rejection *in time* rejects
 * the whole: parts still in flight settle quietly (not cancelled, only
 * dropped), and parts not yet started never start. Shared by the tree walk,
 * template holes and array holes.
 *
 * @internal
 */
export function settleCapped(
  count: number,
  start: (index: number) => string | Promise<string>,
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const values = Array.from<string>({ length: count });
    if (count === 0) {
      resolve(values);
      return;
    }
    let remaining = count;
    let inFlight = 0;
    let next = 0;
    let settled = false;
    const pump = (): void => {
      while (!settled && next < count && inFlight < MAX_CONCURRENT_SIBLINGS) {
        const index = next++;
        let part: string | Promise<string>;
        try {
          part = start(index);
        } catch (error) {
          // A synchronous throw becomes a rejection so the window still opens
          // for the siblings already started.
          part = Promise.reject(error);
        }
        if (typeof part === "string") {
          values[index] = part;
          if (--remaining === 0) {
            settled = true;
            resolve(values);
            return;
          }
          continue;
        }
        inFlight++;
        part.then(
          (value) => {
            inFlight--;
            if (settled) return;
            values[index] = value;
            if (--remaining === 0) {
              settled = true;
              resolve(values);
            } else {
              pump();
            }
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            reject(error);
          },
        );
      }
    };
    pump();
  });
}

/**
 * Run steps in document order: each starts after the previous one completes,
 * and a rejection stops the rest. The callback receives the accumulated text
 * and returns its replacement. The engine's own sibling lists use
 * `settleCapped` instead.
 *
 * @internal
 */
export async function sequenceFrom<T>(
  prefix: string,
  items: readonly T[],
  from: number,
  step: (out: string, item: T, index: number) => string | Promise<string>,
): Promise<string> {
  let out = prefix;
  for (let i = from; i < items.length; i++) {
    const next = step(out, items[i]!, i);
    out = typeof next === "string" ? next : await next;
  }
  return out;
}

/**
 * Render one child, carrying the rawtext rule of `<script>` / `<style>`.
 *
 * Wrapped strings (promise, iterable) follow the rule: rawtext never decodes
 * entities, so `<script>{await getCode()}</script>` must not be HTML-escaped.
 * Element `VNode`s stay on `renderNode`; a component's result carries the rule.
 */
function renderChild(
  child: unknown,
  rawtextTag: string | undefined,
  ns: Namespace,
): string | Promise<string> {
  if (typeof child === "string") {
    return rawtextTag === undefined ? escapeContent(child) : escapeRawTagContent(child, rawtextTag);
  }
  if (rawtextTag !== undefined && !isElementNode(child)) {
    return renderRawtextChild(child, rawtextTag);
  }
  return renderNode(child, ns);
}

const isElementNode = (v: unknown): boolean => isVNode(v) && typeof v.tag === "string";

/** `renderNode` with the rawtext rule attached, kept apart so the hot path has no `rawtextTag` parameter. */
export function renderRawtextChild(child: unknown, rawtextTag: string): string | Promise<string> {
  if (child instanceof Promise) return child.then((r) => renderRawtextChild(r, rawtextTag));
  if (isTemplateNode(child)) return renderNode(child, NS_HTML);
  // Components are invoked here so their result keeps the rule.
  if (isVNode(child)) {
    // `renderChild` only guards the direct child: an element arriving through a
    // promise, array or component return must not be called as a component.
    if (typeof child.tag === "string") return renderNode(child, NS_HTML);
    const comp = child.tag as (props: Record<string, unknown>) => unknown;
    const provide = (comp as unknown as { [providerMarker]?: ProvideFn })[providerMarker];
    if (provide) {
      return provide(child.attrs["value"], () => renderRawtextChild(child.children, rawtextTag));
    }
    let result: unknown;
    try {
      result = comp(child.attrs);
    } catch (error) {
      return Promise.reject(annotate(error, comp));
    }
    // Cold path: one `catch` covers both async shapes.
    const rendered = renderRawtextChild(result, rawtextTag);
    if (typeof rendered !== "string") {
      return rendered.catch((error: unknown) => {
        throw annotate(error, comp);
      });
    }
    return rendered;
  }
  if (Array.isArray(child)) return renderChildrenAsync(child, rawtextTag);
  if (isAsyncIterable(child)) {
    return collectAsyncIterable(
      child,
      (chunk) => renderRawtextChild(chunk, rawtextTag),
      rawtextTag,
    );
  }
  if (isIterable(child)) return renderChildrenAsync(Array.from(child), rawtextTag);
  return renderLeaf(child, rawtextTag);
}

/**
 * Drain an async iterable in document order; `map` renders each chunk.
 *
 * @internal
 */
export async function collectAsyncIterable(
  iterable: AsyncIterable<unknown>,
  map: (chunk: unknown) => string | Promise<string>,
  rawtextTag?: string,
): Promise<string> {
  let out = "";
  if (rawtextTag === undefined) {
    for await (const chunk of iterable) {
      const rendered = map(chunk);
      out += rendered instanceof Promise ? await rendered : rendered;
    }
    return out;
  }

  for await (const chunk of iterable) {
    const rendered = map(chunk);
    const part = rendered instanceof Promise ? await rendered : rendered;
    out = joinRawTagContent(out, part, rawtextTag);
  }
  return out;
}

// ── Error annotation ──────────────────────────────────────────────────────
// `[Profile] not found` says where. Innermost component only, `Error`
// instances only, `message` only (`instanceof` and `cause` survive).

const ANNOTATED = new WeakSet<Error>();

type ComponentTag = (props: Record<string, unknown>) => unknown;

/** `displayName` first: a HOC's result is named after the HOC, and minifiers rename the rest. */
function componentName(comp: ComponentTag): string {
  const display = (comp as { displayName?: unknown }).displayName;
  if (typeof display === "string" && display !== "") return display;
  return comp.name || "<anonymous>";
}

/** Prefix an error's message with the name of the component that threw, once. */
function annotate(error: unknown, comp: ComponentTag): unknown {
  return annotateComponentError(error, componentName(comp));
}

/** The same annotation, for a component the precompile transform compiled to a plan. */
export function annotateComponentError(error: unknown, name: string): unknown {
  if (!(error instanceof Error) || ANNOTATED.has(error)) return error;
  ANNOTATED.add(error);
  try {
    error.message = `[${name}] ${error.message}`;
  } catch {
    // Frozen error or getter-only `message`: not worth failing the render.
  }
  return error;
}
