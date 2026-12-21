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
import {
  escapeContent,
  escapeRawTagContent,
  isAsyncIterable,
  isIterable,
  joinRawTagContent,
  valueToText,
} from "./escape.js";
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
  ) as { __html: string | null | undefined } | undefined;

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
    const html = dsih.__html;
    if (typeof html === "string") children = raw(html);
    else if (html === null || html === undefined) children = raw("");
    else
      throw vincleTypeError(
        `[vincle/core] dangerouslySetInnerHTML.__html must be a string (or null/undefined to clear), got ${typeof html}. ` +
          'Pass markup as a string: { __html: "<b>hi</b>" }.',
        ERR_DANGEROUS_HTML,
      );
  }

  // A void element takes neither children nor `__html`. Read once, here:
  // this is the read the `VNode` keeps.
  if (isStringTag && isVoidElement(tag) && children !== undefined) {
    throw vincleTypeError(voidChildrenMessage(tag), ERR_VOID_CHILDREN);
  }

  return new VNode(tag, props, children);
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
 * Escape an array in one pass. Primitives and `RawString`s accumulate; the
 * first value that may run user code (an object, a function, a node, a
 * promise, or a nested array holding one) defers the whole array instead, so
 * coercion and component rendering still happen under the eventual Provider.
 * The accumulated prefix is pure text, so discarding it on that rare path
 * changes no evaluation order.
 */
function escapeArray(
  arr: unknown[],
): RawString | VNode | TemplateNode | Promise<RawString | VNode> {
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    const value = arr[i];
    if (typeof value === "string") {
      out += escapeContent(value);
      continue;
    }
    if (isRawString(value)) {
      out += value.value;
      continue;
    }
    if (value === null || value === undefined || typeof value === "boolean") continue;
    if (typeof value === "number" || typeof value === "bigint") {
      out += value;
      continue;
    }
    if (Array.isArray(value)) {
      const nested = escapeArray(value);
      if (!isRawString(nested)) return jsxEscapeDeferred(arr);
      out += nested.value;
      continue;
    }
    return jsxEscapeDeferred(arr);
  }
  return new RawString(out);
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
 * so `appendHole` can read the accumulated prefix. A single pass avoids three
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
      out = text === "" ? appendHole(out, "") : out + text;
    } else if (typeof v === "number" || typeof v === "bigint") {
      out += v;
    } else if (isRawString(v)) {
      out = v.value === "" ? appendHole(out, "") : out + v.value;
    } else if (v === null || v === undefined || typeof v === "boolean") {
      out = appendHole(out, "");
    } else if (isDeferredValue(v)) {
      if (!(v instanceof ElementAttr))
        return new TemplateNode((ns = NS_HTML) =>
          renderTemplateAsync(out, v, values, i + 1, templates, ns),
        );
      const text = renderElementAttr(v, templates, values, i);
      if (typeof text !== "string")
        return new TemplateNode((ns = NS_HTML) => resumeAfter(out, text, values, i, templates, ns));
      out = text === "" ? appendHole(out, "") : out + text;
    } else {
      const text = valueToText(v);
      out = text === "" ? appendHole(out, "") : out + text;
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
      const finish = (text: string) => new RawString(appendHole(prefix, text) + suffix);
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
        new RawString(appendHole(prefix, result.value) + suffix);
      return part instanceof Promise ? part.then(finish) : finish(part);
    });
  }
  return renderTemplate(templates, values);
}

// ── Descriptor plans: the Vincle-dialect fast path ──────────────────────────
//
// A plan is one call site's template with its hole kinds known at build time:
// `a` attribute (metadata resolved once, here), `t` text/child expression,
// `d` deferred child (component call, spread child). The transform emits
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
  /** Entry names for a spread plan's leading attr/spread holes, else null. */
  readonly entryNames: readonly (string | null)[] | null;
  readonly spreadTag: string | null;
  /** Whether a hole holds trusted HTML that must wait for the start tag to close. */
  readonly hasDsih: boolean;
  /** Whether the static parts open foreign content, so a hole may leave HTML. */
  readonly mayLeaveHtml: boolean;
}

export type JsxPlan = (...values: unknown[]) => RawString | TemplateNode;

/**
 * The descriptor behind a plan, without the calling convention: positional
 * plan functions (`jsxPlanFn` emission) hold one for their deferred path,
 * where the remaining holes still render through `renderPlanFrom`.
 */
export function jsxPlanDescriptor(
  parts: readonly string[],
  kinds: string,
  attrNames: readonly string[] = [],
  spreadTag: string | null = null,
): PlanDef {
  return makePlanDef(parts, kinds, attrNames, spreadTag);
}

export function jsxPlanDef(
  parts: readonly string[],
  kinds: string,
  attrNames: readonly string[] = [],
  spreadTag: string | null = null,
): JsxPlan {
  const plan = makePlanDef(parts, kinds, attrNames, spreadTag);
  return (...values: unknown[]) => renderPlan(plan, values);
}

function makePlanDef(
  parts: readonly string[],
  kinds: string,
  attrNames: readonly string[],
  spreadTag: string | null,
): PlanDef {
  if (parts.length !== kinds.length + 1) {
    throw vincleTypeError(
      `[vincle] jsxPlanDef: expected ${kinds.length + 1} static parts for ${kinds.length} holes, got ${parts.length}`,
      ERR_INVALID_TAG,
    );
  }
  const attrMetas: (AttrMeta | null)[] = Array.from({ length: kinds.length }, () => null);
  const entryNames: (string | null)[] = [];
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
      entryNames.push(name);
    } else if (kind === "s") {
      entryNames.push(null);
    }
  }
  return {
    parts,
    kinds,
    attrMetas,
    entryNames: spreadTag === null ? null : entryNames,
    spreadTag,
    hasDsih: kinds.includes("h"),
    mayLeaveHtml: mayLeaveHtml(parts),
  };
}

/** Trusted HTML from a `dangerouslySetInnerHTML` value, as `jsx()` reads it. */
function dsihText(value: unknown): string {
  if (value === null || value === undefined) return "";
  const html = (value as { __html?: unknown }).__html;
  if (html === null || html === undefined) return "";
  return raw(html as string).value;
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
 * code (a component, a container, a promise) and must render under the
 * eventual Provider. Only shapes that need no coercion answer here.
 */
export function jsxPlanText(v: unknown): string | null {
  if (typeof v === "string") return escapeContent(v);
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (isRawString(v)) return v.value;
  if (v === null || v === undefined || typeof v === "boolean") return "";
  return null;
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

/**
 * Where a plan's trusted HTML is waiting to land. A `dangerouslySetInnerHTML`
 * hole sits among the start tag's attributes, where the transform met it, but
 * its text belongs after the tag's `>`: the assembler holds it until the
 * static part that closes the tag, then inserts it there. A plan whose first
 * part already closes the tag (a hand-written descriptor) inserts at the
 * hole instead. The scan is quote-aware so a `>` inside a static attribute
 * value is not mistaken for the tag's end; attr holes render balanced
 * quotes, so quote state carries across parts unchanged.
 *
 * `null` for a plan without such a hole: its parts are appended unread.
 */
interface TagState {
  closed: boolean;
  quoteOpen: boolean;
  pending: string | null;
}

function scanTagPart(part: string, quoteOpen: boolean): { gt: number; quoteOpen: boolean } {
  let quote = quoteOpen;
  for (let i = 0; i < part.length; i++) {
    const code = part.charCodeAt(i);
    if (code === 34) quote = !quote;
    else if (code === 62 && !quote) return { gt: i, quoteOpen: quote };
  }
  return { gt: -1, quoteOpen: quote };
}

function appendPlanPart(state: TagState | null, out: string, part: string): string {
  if (state === null || state.closed) return out + part;
  const { gt, quoteOpen } = scanTagPart(part, state.quoteOpen);
  state.quoteOpen = quoteOpen;
  if (gt === -1) return out + part;
  state.closed = true;
  if (state.pending === null) return out + part;
  const dsih = state.pending;
  state.pending = null;
  return out + part.slice(0, gt + 1) + dsih + part.slice(gt + 1);
}

function appendPlanHole(
  state: TagState | null,
  out: string,
  kind: string | undefined,
  text: string,
): string {
  if (kind === "h" && state !== null && !state.closed) {
    state.pending = text;
    return out;
  }
  return out + text;
}

/** The tag state after static parts `0..upto`, for a plan resuming mid-tag. */
function tagStateThrough(plan: PlanDef, values: unknown[], upto: number): TagState | null {
  if (!plan.hasDsih) return null;
  const state: TagState = { closed: false, quoteOpen: false, pending: null };
  for (let i = 0; i <= upto && !state.closed; i++) {
    const { gt, quoteOpen } = scanTagPart(plan.parts[i] ?? "", state.quoteOpen);
    state.quoteOpen = quoteOpen;
    if (gt !== -1) state.closed = true;
  }
  if (!state.closed) {
    // A dsih hole before the resume point was already read by the caller;
    // its text is still waiting for the tag to close.
    for (let i = upto - 1; i >= 0; i--) {
      if (plan.kinds[i] === "h") {
        state.pending = dsihText(values[i]);
        break;
      }
    }
  }
  return state;
}

function renderPlan(plan: PlanDef, values: unknown[]): RawString | TemplateNode {
  if (plan.spreadTag !== null) return renderSpreadPlan(plan, values);
  const state: TagState | null = plan.hasDsih
    ? { closed: false, quoteOpen: false, pending: null }
    : null;
  let out = appendPlanPart(state, "", plan.parts[0] ?? "");
  for (let i = 0; i < plan.kinds.length; i++) {
    const text = syncPlanHole(plan, values, i);
    if (text === DEFER) return deferPlan(plan, out, values, i);
    out = appendPlanPart(
      state,
      appendPlanHole(state, out, plan.kinds[i], text),
      plan.parts[i + 1] ?? "",
    );
  }
  return new RawString(out);
}

/**
 * A spread plan's start tag: merge the entries in source order into one
 * props record (later wins, as the object `jsx()` builds), then let
 * `buildAttrs` judge the whole bag against the tag — alias rule, drops and
 * animation URLs included.
 */
function spreadStartTag(
  plan: PlanDef,
  values: unknown[],
): { text: string | Promise<string>; entries: number; dsih: string } {
  const record: Record<string, unknown> = {};
  let entries = 0;
  for (let i = 0; i < plan.kinds.length; i++) {
    const kind = plan.kinds[i];
    if (kind !== "a" && kind !== "s") break;
    entries++;
    if (kind === "s") {
      const spread = values[i];
      if (spread !== null && spread !== undefined) Object.assign(record, spread);
    } else {
      record[plan.entryNames?.[i] as string] = values[i];
    }
  }
  const dsih = Object.hasOwn(record, "dangerouslySetInnerHTML")
    ? dsihText(record["dangerouslySetInnerHTML"])
    : "";
  return { text: buildAttrs(record, plan.spreadTag as string), entries, dsih };
}

function renderSpreadPlan(plan: PlanDef, values: unknown[]): RawString | TemplateNode {
  const start = spreadStartTag(plan, values);
  const afterStart = (attrText: string): RawString | TemplateNode => {
    const rest = plan.parts[start.entries] ?? "";
    const gt = rest.indexOf(">");
    const out =
      (plan.parts[0] ?? "") + attrText + rest.slice(0, gt + 1) + start.dsih + rest.slice(gt + 1);
    let tail = out;
    for (let i = start.entries; i < plan.kinds.length; i++) {
      const text = syncPlanHole(plan, values, i);
      if (text === DEFER) return deferPlan(plan, tail, values, i);
      tail += text + (plan.parts[i + 1] ?? "");
    }
    return new RawString(tail);
  };
  if (typeof start.text !== "string") {
    const pending = start.text;
    return new TemplateNode((ns = NS_HTML) =>
      pending.then((attrText) => {
        const rendered = afterStart(attrText);
        return rendered instanceof TemplateNode ? rendered.render(ns) : rendered;
      }),
    );
  }
  return afterStart(start.text);
}

function deferPlan(plan: PlanDef, prefix: string, values: unknown[], from: number): TemplateNode {
  return new TemplateNode((ns = NS_HTML) => renderPlanFrom(plan, prefix, values, from, ns));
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
  return renderValue(v, holeNs);
}

function renderPlanFrom(
  plan: PlanDef,
  prefix: string,
  values: unknown[],
  from: number,
  ns: Namespace,
): RawString | Promise<RawString> {
  const state = tagStateThrough(plan, values, from);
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
          tail = appendPlanPart(
            state,
            appendPlanHole(state, tail, plan.kinds[i + j], texts[j] ?? ""),
            plan.parts[i + j + 1] ?? "",
          );
        }
        return new RawString(tail);
      });
    }
    out = appendPlanPart(
      state,
      appendPlanHole(state, out, plan.kinds[i], text),
      plan.parts[i + 1] ?? "",
    );
  }
  return new RawString(out);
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
      return html ? renderRawtextChild(value, tag) : renderValue(value, ns);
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
  for (let i = 0; i < source.length; i++) {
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
  return new TemplateNode((ns = NS_HTML) => renderMapParts(parts, ns));
}

function renderMapParts(parts: unknown[], ns: Namespace): RawString | Promise<RawString> {
  let out = parts[0] as string;
  for (let i = 1; i < parts.length; i++) {
    const text = renderValue(parts[i], ns);
    if (typeof text !== "string") {
      const rest = parts.length - i;
      return settleCapped(rest, (index) =>
        index === 0 ? text : renderValue(parts[i + index], ns),
      ).then((texts) => new RawString(out + texts.join("")));
    }
    out += text;
  }
  return new RawString(out);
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

/** `render` of every {@link PlanComponentNode}: shared, so a node allocates no closure. */
function renderPlanComponent(
  this: PlanComponentNode,
  ns: Namespace = NS_HTML,
): RawString | Promise<RawString> {
  const rendered = this.renderText(ns);
  return rendered instanceof Promise
    ? rendered.then((text) => new RawString(text))
    : new RawString(rendered);
}

/**
 * A plan component awaiting its Provider. `renderText` is the fast path the
 * plan and map renderers take: it calls the plan function and renders its
 * result to text directly, without the `RawString` round-trip `render()`
 * owes the public `TemplateNode` contract.
 */
class PlanComponentNode extends TemplateNode {
  private readonly planFn: (...args: any[]) => unknown;
  private readonly name: string;
  private readonly args: unknown[];

  constructor(planFn: (...args: any[]) => unknown, name: string, args: unknown[]) {
    super(renderPlanComponent);
    this.planFn = planFn;
    this.name = name;
    this.args = args;
  }

  renderText(ns: Namespace): string | Promise<string> {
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
function appendHole(out: string, text: string): string {
  if (text !== "") return out + text;
  return out.endsWith(" ") && inStartTag(out) ? out.slice(0, -1) : out;
}

/** Is the tail of `out` inside a start tag, outside any quoted value? */
function inStartTag(out: string): boolean {
  const open = out.lastIndexOf("<");
  if (open === -1 || open < out.lastIndexOf(">")) return false;
  let quotes = 0;
  for (let i = open; i < out.length; i++) {
    if (out.charCodeAt(i) === 34) quotes++;
  }
  return quotes % 2 === 0;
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
  // function, and every object or function is deferred to `renderValue`:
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
        : renderValue(v, holeNamespace(templates, ns, i));
  const firstPart = renderAt(first, from - 1);
  const finishFirst = (text: string) =>
    new RawString(appendHole(prefix, text) + (templates[from] ?? ""));
  if (from === values.length)
    return typeof firstPart === "string" ? finishFirst(firstPart) : firstPart.then(finishFirst);
  // Concurrent tail, same rule as `renderChildrenFrom`. `appendHole` runs at
  // join time: it reads the accumulated prefix, which only exists in order.
  return (async () => {
    const texts = await settleCapped(values.length - from + 1, (index) =>
      index === 0 ? firstPart : renderAt(values[from + index - 1], from + index - 1),
    );
    let out = prefix;
    for (let j = 0; j < texts.length; j++) {
      out = appendHole(out, texts[j]!) + (templates[from + j] ?? "");
    }
    return new RawString(out);
  })();
}

/**
 * One template hole to final text: a `VNode` through the tree walk, a promise
 * awaited recursively, and anything else through `valueToText` (escape.ts).
 * Containers delegate to `renderNode` so `jsxTemplate` and `jsxEscape` agree;
 * see `isDeferredValue`.
 */
function renderValue(v: unknown, ns: Namespace = NS_HTML): string | Promise<string> {
  if (v instanceof PlanComponentNode) return v.renderText(ns);
  if (isTemplateNode(v)) {
    const rendered = v.render(ns);
    return rendered instanceof Promise ? rendered.then((value) => value.value) : rendered.value;
  }
  if (v instanceof Promise) return v.then((r) => renderValue(r, ns));
  if (isVNode(v)) return renderNode(v, ns);
  if (Array.isArray(v) || isIterable(v) || isAsyncIterable(v)) return renderNode(v, ns);
  return valueToText(v);
}

export { jsx, jsxs, Fragment };
export type { VNode } from "./types.js";

// TypeScript resolves `JSX.*` from the module named in `jsxImportSource`;
// declared once in `./jsx-namespace.ts`.
export type { JSX } from "./jsx-namespace.js";
