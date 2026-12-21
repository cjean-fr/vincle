import type { Namespace } from "./tag.js";
// ── VNode ──────────────────────────────────────────────────────────────────
//
// Defined here (not in `jsx-runtime.ts`) because both `render.ts` and
// `jsx-runtime.ts` test `isVNode`; living in the module both already
// import keeps the dependency acyclic.

/**
 * One element of the tree: a tag, its props, its children. Pure representation,
 * the tag is validated at the door (`jsx()`), so the tree walk trusts what it finds.
 */
export class VNode {
  readonly tag: string | ((props: any) => any);
  readonly attrs: Record<string, unknown>;
  readonly children: unknown;

  constructor(
    tag: string | ((props: any) => any),
    attrs: Record<string, unknown>,
    children: unknown,
  ) {
    this.tag = tag;
    this.attrs = attrs;
    this.children = children;
  }
}

/** Trusted, already-escaped HTML: rendered trusted (unescaped). Build one with {@link raw}. */
export class RawString {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }

  /**
   * Makes this class nominally distinct from {@link RawUrl}. Both declare the
   * same public members, so structural typing alone would let either stand in
   * for the other — while the renderer, which tests `instanceof`, treats them in
   * opposite ways: `raw()` is emitted trusted (unescaped), a `RawUrl` is escaped. A private
   * member on *both* sides is what says "two promises, not one shape twice", so
   * handing a `RawUrl` to a `RawString` parameter is a type error rather than a
   * value that quietly stops being markup.
   */
  declare private readonly __raw: undefined;
}

/**
 * A URL whose scheme this runtime will not judge. Build one with {@link rawUrl}.
 *
 * A separate type from {@link RawString} because the promise is narrower, and
 * the difference shows in every position: a `RawString` is markup, so it is
 * emitted trusted, while a `RawUrl` is a URL, so it is escaped like any other
 * value and only the scheme check is skipped. That is what makes it harmless to
 * hand a `RawUrl` to a plain `title` by mistake, and what keeps it from
 * becoming an HTML injection primitive the way `raw()` is.
 */
export class RawUrl {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }

  /**
   * Makes this class nominally distinct from {@link RawString}, which it would
   * otherwise be interchangeable with: the two have identical members, so
   * structural typing would let a `RawUrl` be passed wherever a `RawString` is
   * declared — and the runtime, which tests `instanceof`, treats them in opposite
   * ways. A `private` member is the standard way to say "these are two classes,
   * not one shape twice": neither is assignable to the other, so a mistake here
   * is a type error instead of a silently escaped `raw()`.
   */
  declare private readonly __url: undefined;
}

/**
 * Markup whose component holes must be evaluated at render time.
 *
 * Part of the internal precompile contract (see `jsx-precompile-runtime.ts`):
 * opaque to consumers. It implements `Promise<RawString>` so a template result
 * can be awaited; no other member is public, and constructing one outside the
 * runtime is not supported.
 */
export class TemplateNode implements Promise<RawString> {
  /** `ns`: the parsing rules where the template is placed, for the holes that hold a `<script>` or `<style>`. */
  readonly render: (ns?: Namespace) => RawString | Promise<RawString>;
  constructor(render: (ns?: Namespace) => RawString | Promise<RawString> = renderFromText) {
    this.render = render;
  }

  /**
   * The text the walk needs, without the `RawString` that `render` owes the
   * contract. Only a node of this copy of the runtime is sure to have it.
   *
   * @internal
   */
  renderText(ns: Namespace): string | Promise<string> {
    const rendered = this.render(ns);
    return rendered instanceof Promise ? rendered.then((raw) => raw.value) : rendered.value;
  }

  get [Symbol.toStringTag](): string {
    return "Promise";
  }

  // oxlint-disable-next-line unicorn/no-thenable -- Preserves await on jsxTemplate for existing callers.
  then<TResult1 = RawString, TResult2 = never>(
    onfulfilled?: ((value: RawString) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve()
      .then(() => this.render())
      .then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<RawString | TResult> {
    return this.then(undefined, onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<RawString> {
    return this.then().finally(onfinally);
  }
}

/** `render` of a subclass that overrides `renderText`, for a caller that knows only the contract. */
function renderFromText(this: TemplateNode, ns: Namespace = 0): RawString | Promise<RawString> {
  const text = this.renderText(ns);
  return typeof text === "string"
    ? new RawString(text)
    : text.then((value) => new RawString(value));
}

// ── Brands ─────────────────────────────────────────────────────────────────
//
// `instanceof` compares against one copy of a class, so two copies of
// `@vincle/core` in a dependency tree (a pinned transitive version, a bundle
// that inlines it, a second realm) cannot recognise each other's nodes: a
// `VNode` built by copy A reached copy B's renderer as an unknown object and
// came out as "[object Object]". Each class instead carries, on its prototype,
// a `Symbol.for` key from the global registry, the same symbol in every copy.
// Unlike a shape test, a brand is not something JSON or plain data can carry.
// Only code that sets the symbol can, and that code is `@vincle/core`.

/** @internal */
export const VNODE_BRAND = Symbol.for("vincle.vnode");
/** @internal */
export const RAW_STRING_BRAND = Symbol.for("vincle.raw-string");
/** @internal */
export const RAW_URL_BRAND = Symbol.for("vincle.raw-url");
/** @internal */
export const TEMPLATE_NODE_BRAND = Symbol.for("vincle.template-node");

const stamp = (cls: { prototype: object }, key: symbol): void => {
  Object.defineProperty(cls.prototype, key, { value: true });
};
stamp(VNode, VNODE_BRAND);
stamp(RawString, RAW_STRING_BRAND);
stamp(RawUrl, RAW_URL_BRAND);
stamp(TemplateNode, TEMPLATE_NODE_BRAND);

const hasBrand = (v: unknown, brand: symbol): boolean =>
  v !== null && typeof v === "object" && (v as Record<symbol, unknown>)[brand] === true;

/** @internal */
export const isVNode = (v: unknown): v is VNode => v instanceof VNode || hasBrand(v, VNODE_BRAND);
/** @internal */
export const isRawString = (v: unknown): v is RawString =>
  v instanceof RawString || hasBrand(v, RAW_STRING_BRAND);
/** @internal */
export const isRawUrl = (v: unknown): v is RawUrl =>
  v instanceof RawUrl || hasBrand(v, RAW_URL_BRAND);
/** @internal */
export const isTemplateNode = (v: unknown): v is TemplateNode =>
  v instanceof TemplateNode || hasBrand(v, TEMPLATE_NODE_BRAND);

/**
 * Key under which a component carries its own render: the tree walk calls it
 * instead of the component. `createContext` sets it, so the walk never imports
 * the provider module and a render without context ships no `AsyncLocalStorage`.
 *
 * @internal
 */
export const providerMarker = Symbol("vincle.provider");

/** @internal */
export type ProvideFn = (
  value: unknown,
  render: () => string | Promise<string>,
) => string | Promise<string>;

/**
 * Mark a string as trusted HTML: rendered as trusted output, unescaped. The only way to
 * bypass escaping, and deliberately greppable: audit `raw(` call sites to audit safety.
 */
export const raw = (value: string): RawString => new RawString(value);

/**
 * Mark a URL as trusted: its scheme is not judged, and nothing else changes.
 *
 * The narrow escape hatch for a scheme off the filter's allowlist (relative,
 * `http`, `https`, `mailto`, `tel`, `sms`, image `data:`): a custom protocol
 * handler (`phpstorm://`, `vscode://`, `slack://`) or `geo:` is blocked unless
 * the application vouches for it here.
 *
 * The value is still escaped, so it cannot end its attribute or reopen the tag,
 * and in content position it is text like any other — `raw()` gives all of that
 * up along with the check. Reach for `raw()` when the value is markup; for a
 * URL, this says exactly what is being vouched for.
 *
 * @example
 * ```tsx
 * <a href={rawUrl("phpstorm://open?file=src/app.ts")}>open in the IDE</a>
 * ```
 */
export const rawUrl = (value: string): RawUrl => new RawUrl(value);

/** A value, or a promise of that value. */
export type Awaitable<T> = T | Promise<T>;

/**
 * Every value the renderers accept: what a component may return and what
 * `children` receives. `JSX.Element` names this same union, so the React-habit
 * annotation type-checks; one union, not a narrow/wide pair, is what removes
 * the casts.
 */
export type Renderable = Awaitable<
  | VNode
  | RawString
  | TemplateNode
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | Iterable<Renderable>
  | AsyncIterable<Renderable>
>;

/**
 * A `class` attribute. The array form is what `classToString` accepts: a flat
 * list whose falsy entries are dropped, so `class={["btn", active && "on"]}`
 * needs no helper.
 */
export type ClassValue =
  | string
  | false
  | null
  | undefined
  | readonly (string | false | null | undefined)[];
