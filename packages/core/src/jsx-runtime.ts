import type { Renderable } from "./types.js";

import {
  attrMeta,
  buildAttrs,
  ElementAttr,
  serializePlanAttr,
  serializeTemplateAttr,
  type AttrMeta,
} from "./attrs.js";
import {
  ERR_DANGEROUS_HTML,
  ERR_AMBIGUOUS_HTML_CHILDREN,
  ERR_INVALID_TAG,
  ERR_VOID_CHILDREN,
  vincleTypeError,
} from "./errors.js";
import { escapeContent, escapeRawTagContent, joinRawTagContent, valueToText } from "./escape.js";
import { ownChildren } from "./props.js";
import { annotateComponentError, renderNode, renderRawtextChild, settleCapped } from "./render.js";
import { isVoidElement, voidChildrenMessage } from "./serialize.js";
import { invalidTagMessage, isValidTag, NS_HTML, type Namespace } from "./tag.js";
import { renderElementAttr } from "./template-attrs.js";
import { holeNamespace, mayLeaveHtml } from "./template-namespace.js";
import {
  VNode,
  raw,
  RawString,
  TemplateNode,
  isRawString,
  isTemplateNode,
  isVNode,
} from "./types.js";

// ── One renderer: every element becomes a VNode; the tree walk renders it ──

function jsx(
  tag: string | ((props: any) => any),
  attributes: Record<string, unknown> | null,
): VNode {
  const props = attributes ?? {};

  // The only place a string tag is validated: every exit below inherits a
  // valid name the tree walk can trust.
  if (typeof tag === "string" && !isValidTag(tag)) {
    throw vincleTypeError(invalidTagMessage(tag), ERR_INVALID_TAG);
  }

  // Read first, `hasOwn` only on a hit: an absent prop costs one property miss.
  // The prop bypasses escaping and an `Object.prototype` gadget for it is plain
  // JSON, hence the guard. Only a string tag is the HTML sink: a function tag's
  // prop belongs to the component and is passed through untouched.
  const isStringTag = typeof tag === "string";
  const dsihValue = isStringTag ? props["dangerouslySetInnerHTML"] : undefined;
  // A `null` prop is absent, as in React (`null != innerHTML`).
  const dsih = (
    dsihValue != null && Object.hasOwn(props, "dangerouslySetInnerHTML") ? dsihValue : undefined
  ) as { __html?: unknown } | undefined;

  // `dangerouslySetInnerHTML` is trusted HTML: `raw` keeps it unescaped.
  let children = ownChildren(props);
  if (dsih !== undefined) {
    // React's rule (`pushInnerHTML` in react-dom): two sources of content are
    // refused rather than dropping one. `null` and `undefined` are no content;
    // `false` counts, so `{cond && <b />}` refuses when cond is false.
    if (children != null) {
      throw vincleTypeError(
        `[vincle/core] <${tag}> cannot have both children and dangerouslySetInnerHTML: ` +
          "keep one source of content: the children, or the markup in __html.",
        ERR_AMBIGUOUS_HTML_CHILDREN,
      );
    }
    children = trustedHtml(dsih);
  }

  // A void element takes neither children nor `__html`. Read once, here:
  // this is the read the `VNode` keeps.
  if (isStringTag && isVoidElement(tag) && children !== undefined) {
    throw vincleTypeError(voidChildrenMessage(tag), ERR_VOID_CHILDREN);
  }

  return new VNode(tag, props, children);
}

/** The markup of a `dangerouslySetInnerHTML` value: a string, or nothing. */
function trustedHtml(dsih: { __html?: unknown }): RawString {
  const html = dsih.__html;
  if (typeof html === "string") return raw(html);
  if (html === null || html === undefined) return raw("");
  throw vincleTypeError(
    `[vincle/core] dangerouslySetInnerHTML.__html must be a string (or null/undefined to clear), got ${typeof html}. ` +
      'Pass markup as a string: { __html: "<b>hi</b>" }.',
    ERR_DANGEROUS_HTML,
  );
}

const jsxs = jsx;

/**
 * Classic `createElement(tag, attributes, ...children)`: positional children
 * win over `attributes.children` (an explicit `undefined` overrides). The
 * caller's props are never mutated.
 */
export function createElement(
  tag: string | ((props: any) => any),
  attributes: Record<string, unknown> | null,
  ...children: unknown[]
): VNode {
  if (children.length === 0) return jsx(tag, attributes);
  const props = { ...attributes };
  props["children"] = children.length === 1 ? children[0] : children;
  return jsx(tag, props);
}

function Fragment({ children }: { children?: Renderable }): Renderable {
  return children;
}

// ── Precompile runtime helpers ────────────────────────────────────────────
//
// jsxEscape, jsxAttr, and jsxTemplate support the Deno/Bun-style JSX precompile
// transform (`jsxImportSource: "precompile"`): the transform delegates
// per-value encoding to them.

/**
 * Escape a value for insertion into a JSX template literal.
 *
 * Follows the Deno/Preact precompile contract: a `VNode` passes through, plain
 * values become `RawString`, and values that may read a Provider become
 * `TemplateNode` until the tree walk.
 */
export function jsxEscape(
  v: unknown,
): RawString | VNode | TemplateNode | Promise<RawString | VNode> {
  if (typeof v === "string") return new RawString(escapeContent(v));
  if (isRawString(v)) return v;
  if (isVNode(v)) return v;
  if (Array.isArray(v)) return escapeArray(v);
  if (v !== null && (typeof v === "object" || typeof v === "function")) return jsxEscapeDeferred(v);
  return new RawString(valueToText(v));
}

/**
 * An array's text in one pass, or null at the first value that may run user
 * code (an object, a function, a node, a promise, or a nested array holding
 * one): coercion and component rendering happen under the eventual Provider.
 * What was read before it is pure text, so discarding it on that path changes
 * no evaluation order.
 */
function arrayText(arr: unknown[]): string | null {
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    const text = jsxPlanText(arr[i]);
    if (text === null) return null;
    out += text;
  }
  return out;
}

function escapeArray(
  arr: unknown[],
): RawString | VNode | TemplateNode | Promise<RawString | VNode> {
  const text = arrayText(arr);
  return text === null ? jsxEscapeDeferred(arr) : new RawString(text);
}

/** Escape a compiler hole without starting a component before its Provider. */
export function jsxEscapeDeferred(
  v: unknown,
): RawString | VNode | TemplateNode | Promise<RawString | VNode> {
  // Objects and functions may run user code during coercion: keep that inside
  // the Provider and after earlier component siblings.
  if (v === null || (typeof v !== "object" && typeof v !== "function") || isRawString(v))
    return jsxEscape(v);
  return new TemplateNode((ns = NS_HTML) => {
    const rendered = renderNode(v, ns);
    return rendered instanceof Promise
      ? rendered.then((text) => new RawString(text))
      : new RawString(rendered);
  });
}

/**
 * Which dialect of the precompile contract this runtime speaks.
 *
 * Only `"vincle"` promises that a precompiled page renders the same bytes as
 * the dynamic one, so only then may a transform improve on Deno's output; any
 * other runtime gets it as is. An adapter keeps the dialect by re-exporting
 * everything (`export * from`); a named re-export of the three helpers drops it.
 */
export const precompileDialect = "vincle";

/**
 * Serialize a single attribute to a `name="value"` string fragment: bare, no
 * separating space. Called by the precompile transform for each attribute
 * expression.
 *
 * Bare because the separator lives in the transform's static text, so Deno
 * templates run here. `jsxTemplate` removes the space left by an empty result
 * at assembly time, when it knows it sits inside a start tag.
 *
 * An animation's `attributeName` and the four names it writes through come back
 * as an `ElementAttr`: judging them needs the tag, which only `jsxTemplate` has.
 *
 * The value taxonomy lives in `serializeAttr` (`attrs.ts`), shared with `buildAttrs`.
 */
export function jsxAttr(
  name: string,
  value: unknown,
): RawString | ElementAttr | Promise<RawString | ElementAttr> {
  if (value instanceof Promise) return value.then((v) => jsxAttr(name, v));
  return serializeTemplateAttr(name, value);
}

/**
 * Handle the `jsxTemplate` call from the precompile transform: a tagged
 * template literal that interleaves static template fragments with escaped
 * values and VNodes (components the transform left in place, Deno-style).
 *
 * A VNode hole renders through the tree walk. Holes follow
 * `renderChildrenFrom`: concurrent once one suspends, joined in document order
 * so `appendHole` can trim the accumulated prefix. A single pass avoids three
 * traversals and an array for what is usually a two-hole template.
 */
export function jsxTemplate(
  templates: ArrayLike<string>,
  ...values: unknown[]
): RawString | TemplateNode {
  return renderTemplate(templates, values);
}

/**
 * A fully static element, folded once: the transform emits `jsxStatic` only
 * for a template with no holes, so the whole result is known at compile time.
 *
 * The tagged-template call site hands over the same `templates` array on every
 * evaluation (a spec guarantee), which makes it a cache key: the `RawString`
 * is built on the first render of the site and shared by every later one, per
 * site for the life of the module. This is the static-leaf collapse the
 * dynamic `jsx()` path dropped: owned here by the precompile contract, where
 * the staticness is proven by the compiler rather than re-derived per call.
 *
 * Vincle-only: Deno's contract has no such helper, so compatibility mode never
 * emits it, and a runtime that declares the dialect without exporting it keeps
 * the plain `jsxTemplate` emission (the transform checks at build time).
 */
const staticCache = new WeakMap<object, RawString>();
export function jsxStatic(templates: ArrayLike<string>): RawString {
  const cached = staticCache.get(templates as object);
  if (cached !== undefined) return cached;
  const folded = new RawString(templates[0] ?? "");
  staticCache.set(templates as object, folded);
  return folded;
}

/** The body `jsxTemplate` and `jsxTemplateDeferred` share. */
function renderTemplate(templates: ArrayLike<string>, values: unknown[]): RawString | TemplateNode {
  if (values.length === 1 && isRawString(values[0]) && values[0].value !== "")
    return new RawString((templates[0] ?? "") + values[0].value + (templates[1] ?? ""));
  let out = templates[0] ?? "";
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    // Primitive holes need no iterable or deferred-value classification.
    if (typeof v === "string") {
      const text = escapeContent(v);
      out = text === "" ? appendHole(out, "", templates, i) : out + text;
    } else if (typeof v === "number" || typeof v === "bigint") {
      out += v;
    } else if (isRawString(v)) {
      out = v.value === "" ? appendHole(out, "", templates, i) : out + v.value;
    } else if (v === null || v === undefined || typeof v === "boolean") {
      out = appendHole(out, "", templates, i);
    } else if (isDeferredValue(v)) {
      if (!(v instanceof ElementAttr))
        return new TemplateNode((ns = NS_HTML) =>
          renderTemplateAsync(out, v, values, i + 1, templates, ns),
        );
      const text = renderElementAttr(v, templates, values, i);
      if (typeof text !== "string")
        return new TemplateNode((ns = NS_HTML) => resumeAfter(out, text, values, i, templates, ns));
      out = text === "" ? appendHole(out, "", templates, i) : out + text;
    } else {
      const text = valueToText(v);
      out = text === "" ? appendHole(out, "", templates, i) : out + text;
    }
    out += templates[i + 1] ?? "";
  }
  return new RawString(out);
}

/** Vincle-only precompile helper: preserve component holes until rendering. */
export function jsxTemplateDeferred(
  templates: ArrayLike<string>,
  ...values: unknown[]
): RawString | TemplateNode {
  if (values.length === 1 && Array.isArray(values[0])) {
    const value = values[0];
    const prefix = templates[0] ?? "";
    const suffix = templates[1] ?? "";
    return new TemplateNode((ns = NS_HTML) => {
      const rendered = renderNode(value, holeNamespace(templates, ns, 0));
      const finish = (text: string) =>
        new RawString(appendHole(prefix, text, templates, 0) + suffix);
      return rendered instanceof Promise ? rendered.then(finish) : finish(rendered);
    });
  }
  if (values.length === 1 && isTemplateNode(values[0])) {
    const value = values[0];
    const prefix = templates[0] ?? "";
    const suffix = templates[1] ?? "";
    return new TemplateNode((ns = NS_HTML) => {
      const part = value.render(holeNamespace(templates, ns, 0));
      const finish = (result: RawString) =>
        new RawString(appendHole(prefix, result.value, templates, 0) + suffix);
      return part instanceof Promise ? part.then(finish) : finish(part);
    });
  }
  return renderTemplate(templates, values);
}

// ── Descriptor plans: the Vincle-dialect fast path ──────────────────────────
//
// A plan is one call site's template with its hole kinds known at build time:
// `a` attribute (metadata resolved once, here), `t` text/child expression,
// `h` trusted HTML, `d` deferred child (component call, spread child). The transform emits
// `jsxPlanDef(parts, kinds, attrNames)` once per site and calls the returned
// function per render, so a render no longer re-derives attribute metadata,
// start-tag positions, or deferred-value taxonomy per hole.
//
// The semantics are `jsxTemplateDeferred`'s, specialised: primitive holes
// serialize synchronously; the first hole that may run user code (component,
// array, object, promise) defers the whole plan to a `TemplateNode`, so
// rendering still happens under the eventual Provider; once a hole suspends,
// the remaining holes start concurrently through the bounded window.

export interface PlanDef {
  readonly parts: readonly string[];
  readonly kinds: string;
  readonly attrMetas: readonly (AttrMeta | null)[];
  /** Whether the static parts open foreign content, so a hole may leave HTML. */
  readonly mayLeaveHtml: boolean;
}

export type JsxPlan = (...values: unknown[]) => RawString | TemplateNode | VNode;

/**
 * The descriptor behind a plan, without the calling convention: positional
 * plan functions (`jsxPlanFn` emission) hold one for their deferred path,
 * where the remaining holes still render through `renderPlanFrom`.
 */
export function jsxPlanDescriptor(
  parts: readonly string[],
  kinds: string,
  attrNames: readonly string[] = [],
): PlanDef {
  return makePlanDef(parts, kinds, attrNames);
}

/**
 * A plan as a function of its holes. With `spreadTag`, the plan is that one
 * element without written children, and its only hole is the props object
 * `jsx()` would receive: a spread can carry any attribute, so the runtime
 * builds the whole start tag.
 */
export function jsxPlanDef(
  parts: readonly string[],
  kinds: string,
  attrNames: readonly string[] = [],
  spreadTag: string | null = null,
): JsxPlan {
  const plan = makePlanDef(parts, kinds, attrNames);
  return spreadTag === null
    ? (...values: unknown[]) => renderPlan(plan, values)
    : (props: unknown) => renderSpreadPlan(plan, spreadTag, props as Record<string, unknown>);
}

function makePlanDef(
  parts: readonly string[],
  kinds: string,
  attrNames: readonly string[],
): PlanDef {
  if (parts.length !== kinds.length + 1) {
    throw vincleTypeError(
      `[vincle] jsxPlanDef: expected ${kinds.length + 1} static parts for ${kinds.length} holes, got ${parts.length}`,
      ERR_INVALID_TAG,
    );
  }
  const attrMetas: (AttrMeta | null)[] = Array.from({ length: kinds.length }, () => null);
  let attrIndex = 0;
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    if (kind === "a" || kind === "u") {
      const name = attrNames[attrIndex++];
      if (name === undefined) {
        throw vincleTypeError(
          `[vincle] jsxPlanDef: missing attribute name for hole ${i}`,
          ERR_INVALID_TAG,
        );
      }
      attrMetas[i] = attrMeta(name);
    }
  }
  return {
    parts,
    kinds,
    attrMetas,
    mayLeaveHtml: mayLeaveHtml(parts),
  };
}

/** Trusted HTML from a `dangerouslySetInnerHTML` value, as `jsx()` reads it. */
function dsihText(value: unknown): string {
  return value === null || value === undefined ? "" : trustedHtml(value).value;
}

const DEFER = Symbol("vincle.plan.defer");

/** One hole serialized synchronously, or DEFER when it needs the Provider. */
function syncPlanHole(plan: PlanDef, values: unknown[], i: number): string | typeof DEFER {
  const kind = plan.kinds[i];
  const v = values[i];
  if (kind === "a" || kind === "u") {
    const text = jsxPlanAttrText(plan.attrMetas[i] as AttrMeta, v, kind === "u");
    return text === null ? DEFER : text;
  }
  if (kind === "h") return dsihText(v);
  if (kind === "r") return typeof v === "string" ? v : String(v);
  const text = jsxPlanText(v);
  return text === null ? DEFER : text;
}

// ── Positional plan functions: one generated function per call site ─────────
//
// The transform emits a function whose parameters are the site's holes, so a
// render allocates no values array and pays no kind dispatch: each hole's
// serialization is written out in the body, attr metadata resolved once into
// a hoisted constant. The helpers below are the body's vocabulary. `null`
// from a text/attr helper means "this hole needs the Provider", and the body
// then hands the descriptor, the prefix built so far, and the hole values
// (an array allocated only on that path) to `jsxPlanDefer`, which resumes
// through the same `renderPlanFrom` the descriptor path uses. Semantics are
// therefore the descriptor plan's by construction: synchronous until the
// first deferred hole, bounded concurrent settling after it.

/** Attribute metadata for one positional plan hole, resolved once at load. */
export function jsxPlanAttrMeta(name: string): AttrMeta {
  return attrMeta(name);
}

/** One attr hole serialized synchronously, or null when its value is a promise. */
export function jsxPlanAttrText(meta: AttrMeta, value: unknown, urlList = false): string | null {
  if (value instanceof Promise) return null;
  return serializePlanAttr(meta, value, urlList);
}

/**
 * One text/child hole serialized synchronously, or null when it may run user
 * code (a component, an iterable, a promise) and must render under the
 * eventual Provider. Only shapes that need no coercion answer here.
 */
export function jsxPlanText(v: unknown): string | null {
  if (typeof v === "string") return escapeContent(v);
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (v instanceof RawString) return v.value;
  if (v === null || v === undefined || typeof v === "boolean") return "";
  if (Array.isArray(v)) return arrayText(v);
  // A node of this copy needs no brand test, which would only miss.
  if (v instanceof TemplateNode || v instanceof VNode) return null;
  return isRawString(v) ? v.value : null;
}

/**
 * Escape a string hole: `escapeContent` itself, so a positional body can
 * take the string fast path without a dispatch call in between
 * (`typeof v === "string" ? jsxPlanEscape(v) : jsxPlanText(v)`).
 */
export const jsxPlanEscape: (text: string) => string = escapeContent;

/** Trusted HTML from a `dangerouslySetInnerHTML` value, for a positional body. */
export function jsxPlanDsih(v: unknown): string {
  return dsihText(v);
}

/** The finished markup of a positional plan body. */
export function jsxPlanRaw(text: string): RawString {
  return new RawString(text);
}

/**
 * Resume a positional plan at its first deferred hole: `prefix` is the
 * markup before hole `from`, `values` every hole value in order. The rest
 * renders through `renderPlanFrom`, exactly as a descriptor plan defers.
 */
export function jsxPlanDefer(
  plan: PlanDef,
  prefix: string,
  values: unknown[],
  from: number,
): TemplateNode {
  return deferPlan(plan, prefix, values, from);
}

function renderPlan(plan: PlanDef, values: unknown[]): RawString | TemplateNode {
  let out = plan.parts[0] ?? "";
  for (let i = 0; i < plan.kinds.length; i++) {
    const text = syncPlanHole(plan, values, i);
    if (text === DEFER) return deferPlan(plan, out, values, i);
    out += text + (plan.parts[i + 1] ?? "");
  }
  return new RawString(out);
}

/**
 * `buildAttrs` judges the whole bag against the tag: alias rule, drops and
 * animation URLs. Content that arrives through the spread goes to `jsx()`,
 * which refuses two sources of it and renders it in its own namespace.
 */
function renderSpreadPlan(
  plan: PlanDef,
  tag: string,
  props: Record<string, unknown>,
): RawString | TemplateNode | VNode {
  if (ownChildren(props) != null || props["dangerouslySetInnerHTML"] != null) {
    return jsx(tag, props);
  }
  const finish = (attrs: string): RawString =>
    new RawString((plan.parts[0] ?? "") + attrs + (plan.parts[1] ?? ""));
  const attrs = buildAttrs(props, tag);
  return typeof attrs === "string" ? finish(attrs) : new TemplateNode(() => attrs.then(finish));
}

/**
 * Trusted HTML after the deferred hole is judged now, as `jsx()` judges it at
 * the call: a component may never render the child that holds it.
 */
function deferPlan(plan: PlanDef, prefix: string, values: unknown[], from: number): TemplateNode {
  let trusted = plan.kinds.indexOf("h", from);
  while (trusted !== -1) {
    dsihText(values[trusted]);
    trusted = plan.kinds.indexOf("h", trusted + 1);
  }
  return new DeferredPlan(plan, prefix, values, from);
}

/** A plan stopped at hole `from`, its first that needs the Provider. */
class DeferredPlan extends TemplateNode {
  private readonly plan: PlanDef;
  private readonly prefix: string;
  private readonly values: unknown[];
  private readonly from: number;

  constructor(plan: PlanDef, prefix: string, values: unknown[], from: number) {
    super();
    this.plan = plan;
    this.prefix = prefix;
    this.values = values;
    this.from = from;
  }

  override renderText(ns: Namespace): string | Promise<string> {
    return renderPlanFrom(this.plan, this.prefix, this.values, this.from, ns);
  }
}

/** `renderNode` for a value a plan deferred: most often a node of this copy. */
function renderHole(v: unknown, ns: Namespace): string | Promise<string> {
  return v instanceof TemplateNode ? v.renderText(ns) : renderNode(v, ns);
}

function renderPlanHole(
  plan: PlanDef,
  values: unknown[],
  i: number,
  ns: Namespace,
): string | Promise<string> {
  const kind = plan.kinds[i];
  const v = values[i];
  if (kind === "a" || kind === "u") {
    const meta = plan.attrMetas[i] as AttrMeta;
    const urlList = kind === "u";
    return v instanceof Promise
      ? v.then((resolved) => serializePlanAttr(meta, resolved, urlList))
      : serializePlanAttr(meta, v, urlList);
  }
  if (kind === "h") return dsihText(v);
  if (kind === "r") return typeof v === "string" ? v : String(v);
  const holeNs = ns === NS_HTML && !plan.mayLeaveHtml ? ns : holeNamespace(plan.parts, ns, i);
  return renderHole(v, holeNs);
}

function renderPlanFrom(
  plan: PlanDef,
  prefix: string,
  values: unknown[],
  from: number,
  ns: Namespace,
): string | Promise<string> {
  let out = prefix;
  for (let i = from; i < plan.kinds.length; i++) {
    const text = renderPlanHole(plan, values, i, ns);
    if (typeof text !== "string") {
      // First suspension: the remaining holes start concurrently, in document
      // order out, through the same bounded window as the tree walk.
      const rest = plan.kinds.length - i;
      return settleCapped(rest, (index) =>
        index === 0 ? text : renderPlanHole(plan, values, i + index, ns),
      ).then((texts) => {
        let tail = out;
        for (let j = 0; j < rest; j++) {
          tail += (texts[j] ?? "") + (plan.parts[i + j + 1] ?? "");
        }
        return tail;
      });
    }
    out += text + (plan.parts[i + 1] ?? "");
  }
  return out;
}

/**
 * Rawtext content (`<script>`/`<style>`) whose namespace the compiled tree
 * does not settle: the decision is deferred to render time. In HTML the
 * segments and holes take the rawtext rule and are joined so a closing tag
 * cannot recompose across a boundary; in SVG/MathML they are ordinary
 * markup children.
 */
export function jsxRawText(
  tag: string,
  segments: readonly string[],
  ...values: unknown[]
): TemplateNode {
  return new TemplateNode((ns = NS_HTML) => {
    const html = ns === NS_HTML;
    const fragmentCount = segments.length + values.length;
    const renderFragment = (index: number): string | Promise<string> => {
      if (index % 2 === 0) {
        const segment = segments[index / 2] ?? "";
        return html ? escapeRawTagContent(segment, tag) : escapeContent(segment);
      }
      const value = values[(index - 1) / 2];
      return html ? renderRawtextChild(value, tag) : renderNode(value, ns);
    };
    const join = (out: string, text: string): string =>
      html ? joinRawTagContent(out, text, tag) : out + text;
    let out = "";
    for (let i = 0; i < fragmentCount; i++) {
      const text = renderFragment(i);
      if (typeof text !== "string") {
        const rest = fragmentCount - i;
        return settleCapped(rest, (index) => (index === 0 ? text : renderFragment(i + index))).then(
          (texts) => {
            let tail = out;
            for (const part of texts) tail = join(tail, part);
            return new RawString(tail);
          },
        );
      }
      out = join(out, text);
    }
    return new RawString(out);
  });
}

/**
 * Fused `.map()` child: invoke callbacks eagerly for present array entries,
 * concatenate synchronous rows directly, and defer rendering of rows that
 * need the Provider (components, promises, nested templates). A non-array
 * receiver keeps its own `map`.
 */
export function jsxMap(
  source: unknown,
  callback: (value: any, index: number, array: any[]) => unknown,
): unknown {
  if (!Array.isArray(source)) {
    return (source as { map: (cb: typeof callback) => unknown }).map(callback);
  }
  let out = "";
  let deferred: unknown[] | null = null;
  // Read once, as `.map()` does: the callback may push to the array.
  const { length } = source;
  for (let i = 0; i < length; i++) {
    if (!(i in source)) continue;
    const row = callback(source[i], i, source);
    if (deferred !== null) {
      deferred.push(row);
    } else if (isRawString(row)) {
      out += row.value;
    } else if (typeof row === "string") {
      out += escapeContent(row);
    } else if (typeof row === "number" || typeof row === "bigint") {
      out += row;
    } else if (row === null || row === undefined || typeof row === "boolean") {
      // No text.
    } else {
      deferred = [out, row];
    }
  }
  if (deferred === null) return new RawString(out);
  const parts = deferred;
  return new MapNode(parts);
}

/** A fused list from its first deferred row on: the text before it, then the rows. */
class MapNode extends TemplateNode {
  private readonly parts: unknown[];

  constructor(parts: unknown[]) {
    super();
    this.parts = parts;
  }

  override renderText(ns: Namespace): string | Promise<string> {
    return renderMapParts(this.parts, ns);
  }
}

function renderMapParts(parts: unknown[], ns: Namespace): string | Promise<string> {
  let out = parts[0] as string;
  for (let i = 1; i < parts.length; i++) {
    const text = renderHole(parts[i], ns);
    if (typeof text !== "string") {
      const rest = parts.length - i;
      return settleCapped(rest, (index) =>
        index === 0 ? text : renderHole(parts[i + index], ns),
      ).then((texts) => out + texts.join(""));
    }
    out += text;
  }
  return out;
}

/**
 * A local component compiled to a plan function: the call is deferred to
 * render time (under the eventual Provider), with the same error annotation
 * the tree walk applies. `args` were evaluated at the usage site, in source
 * order, exactly as the props object of `jsx()` would evaluate them.
 */
export function jsxPlanComponent(
  planFn: (...args: any[]) => unknown,
  name: string,
  args: unknown[],
): TemplateNode {
  return new PlanComponentNode(planFn, name, args);
}

/** A plan component awaiting its Provider. */
class PlanComponentNode extends TemplateNode {
  private readonly planFn: (...args: any[]) => unknown;
  private readonly name: string;
  private readonly args: unknown[];

  constructor(planFn: (...args: any[]) => unknown, name: string, args: unknown[]) {
    super();
    this.planFn = planFn;
    this.name = name;
    this.args = args;
  }

  override renderText(ns: Namespace): string | Promise<string> {
    let result: unknown;
    try {
      result = this.planFn(...this.args);
    } catch (error) {
      return Promise.reject(annotateComponentError(error, this.name));
    }
    if (result instanceof Promise) {
      return result.then(
        (value) => renderNode(value, ns),
        (error: unknown) => {
          throw annotateComponentError(error, this.name);
        },
      );
    }
    try {
      return renderNode(result, ns);
    } catch (error) {
      return Promise.reject(annotateComponentError(error, this.name));
    }
  }
}

/**
 * Append one hole's text, dropping the separator a dropped attribute leaves.
 *
 * `<input ${jsxAttr("value", null)}>` renders `<input>`, the same bytes the
 * runtime path emits. Only an empty hole inside a start tag loses the space:
 * text keeps its spaces (`<p>a ${""}b</p>`), and so does a quoted value
 * (`<div title="a ${""}">`), hence the quote count.
 */
function appendHole(out: string, text: string, templates: ArrayLike<string>, hole: number): string {
  if (text !== "") return out + text;
  return out.endsWith(" ") && inStartTag(templates, hole) ? out.slice(0, -1) : out;
}

/**
 * Is `hole` inside a start tag, outside any quoted value? The static parts
 * alone answer: a `<` or a `>` that a hole wrote is a value, not a tag.
 */
function inStartTag(templates: ArrayLike<string>, hole: number): boolean {
  let part = hole;
  let from = -1;
  while (part >= 0 && (from = (templates[part] ?? "").lastIndexOf("<")) === -1) part--;
  if (part < 0) return false;
  let quoted = false;
  for (; part <= hole; part++, from = 0) {
    const text = templates[part] ?? "";
    for (let i = from; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 34) quoted = !quoted;
      else if (code === 62 && !quoted) return false;
    }
  }
  return !quoted;
}

/** Continue a template once the attribute at `hole` has resolved to its final text. */
function resumeAfter(
  prefix: string,
  text: Promise<string>,
  values: unknown[],
  hole: number,
  templates: ArrayLike<string>,
  ns: Namespace,
): RawString | Promise<RawString> {
  return renderTemplateAsync(prefix, text.then(raw), values, hole + 1, templates, ns);
}

/**
 * A hole the synchronous path can't finish alone: a `VNode`, a `Promise`, or a
 * container that may hold one. Same taxonomy as `jsxEscape`; an array holding a
 * `VNode` is where they would diverge, and this public export lets a caller build one.
 */
function isDeferredValue(v: unknown): boolean {
  // Every shape the synchronous path cannot finish is an object or a
  // function, and every object or function is deferred to `renderNode`:
  // the iterable protocol tests cannot change the answer.
  return v !== null && (typeof v === "object" || typeof v === "function");
}

function renderTemplateAsync(
  prefix: string,
  first: unknown,
  values: unknown[],
  from: number,
  templates: ArrayLike<string>,
  ns: Namespace = NS_HTML,
): RawString | Promise<RawString> {
  const renderAt = (v: unknown, i: number): string | Promise<string> =>
    v instanceof ElementAttr
      ? renderElementAttr(v, templates, values, i)
      : v instanceof Promise
        ? v.then((r: unknown) => renderAt(r, i))
        : renderNode(v, holeNamespace(templates, ns, i));
  const firstPart = renderAt(first, from - 1);
  const finishFirst = (text: string) =>
    new RawString(appendHole(prefix, text, templates, from - 1) + (templates[from] ?? ""));
  if (from === values.length)
    return typeof firstPart === "string" ? finishFirst(firstPart) : firstPart.then(finishFirst);
  // Concurrent tail, same rule as `renderChildrenFrom`. `appendHole` runs at
  // join time: it trims the accumulated prefix, which only exists in order.
  return (async () => {
    const texts = await settleCapped(values.length - from + 1, (index) =>
      index === 0 ? firstPart : renderAt(values[from + index - 1], from + index - 1),
    );
    let out = prefix;
    for (let j = 0; j < texts.length; j++) {
      out = appendHole(out, texts[j]!, templates, from + j - 1) + (templates[from + j] ?? "");
    }
    return new RawString(out);
  })();
}

export { jsx, jsxs, Fragment };
export type { VNode } from "./types.js";

// TypeScript resolves `JSX.*` from the module named in `jsxImportSource`;
// declared once in `./jsx-namespace.ts`.
export type { JSX } from "./jsx-namespace.js";
