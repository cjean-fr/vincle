import { ERR_FUNCTION_ATTR, vincleError } from "./errors.js";
import { escapeAttr, isSafeScheme } from "./escape.js";
import { isAnimationTag } from "./tag.js";
import { isRawString, isRawUrl, RawString } from "./types.js";

// ── camelCase → kebab-case ──────────────────────────────────────────
// Shared by SVG attribute names and style property names: the same boundary
// rule, applied to two vocabularies. Declared here because the SVG table below
// is built from it at module load.

const RE_UPPERCASE = /[A-Z]/g;

const camelToKebab = (name: string): string =>
  name.replace(RE_UPPERCASE, (m) => "-" + m.toLowerCase());

// Three name families, one of which is a rule: React aliases (`className` →
// `class`), SVG names (data, since `strokeWidth` vs `tabIndex` needs the
// element to tell apart), and everything else, lowercased. `attrMeta` memoizes
// the lookup.

/**
 * SVG attributes that are hyphenated in the spec, listed under the camelCase
 * name `@types/react` declares. The values are derived, not typed out, so the table
 * cannot contain a mistyped target: `attrs.test.ts` checks a sample against the
 * spec by hand, which is the part a derivation cannot verify about itself.
 */
const SVG_HYPHENATED: ReadonlyMap<string, string> = new Map(
  [
    "accentHeight",
    "alignmentBaseline",
    "arabicForm",
    "baselineShift",
    "capHeight",
    "clipPath",
    "clipRule",
    "colorInterpolation",
    "colorInterpolationFilters",
    "colorProfile",
    "colorRendering",
    "dominantBaseline",
    "enableBackground",
    "fillOpacity",
    "fillRule",
    "floodColor",
    "floodOpacity",
    "fontFamily",
    "fontSize",
    "fontSizeAdjust",
    "fontStretch",
    "fontStyle",
    "fontVariant",
    "fontWeight",
    "glyphName",
    "glyphOrientationHorizontal",
    "glyphOrientationVertical",
    "horizAdvX",
    "horizOriginX",
    "imageRendering",
    "letterSpacing",
    "lightingColor",
    "markerEnd",
    "markerMid",
    "markerStart",
    "overlinePosition",
    "overlineThickness",
    "paintOrder",
    "pointerEvents",
    "renderingIntent",
    "shapeRendering",
    "stopColor",
    "stopOpacity",
    "strikethroughPosition",
    "strikethroughThickness",
    "strokeDasharray",
    "strokeDashoffset",
    "strokeLinecap",
    "strokeLinejoin",
    "strokeMiterlimit",
    "strokeOpacity",
    "strokeWidth",
    "textAnchor",
    "textDecoration",
    "textRendering",
    "underlinePosition",
    "underlineThickness",
    "unicodeBidi",
    "unicodeRange",
    "unitsPerEm",
    "vAlphabetic",
    "vHanging",
    "vIdeographic",
    "vMathematical",
    "vectorEffect",
    "vertAdvY",
    "vertOriginX",
    "vertOriginY",
    "wordSpacing",
    "writingMode",
    "xHeight",
  ].map((key) => [key, camelToKebab(key)]),
);
const SVG_CASE_SENSITIVE: ReadonlySet<string> = new Set([
  "allowReorder",
  "attributeName",
  "attributeType",
  "autoReverse",
  "baseFrequency",
  "baseProfile",
  "calcMode",
  "clipPathUnits",
  "contentScriptType",
  "contentStyleType",
  "diffuseConstant",
  "edgeMode",
  "externalResourcesRequired",
  "filterRes",
  "filterUnits",
  "glyphRef",
  "gradientTransform",
  "gradientUnits",
  "kernelMatrix",
  "kernelUnitLength",
  "keyPoints",
  "keySplines",
  "keyTimes",
  "lengthAdjust",
  "limitingConeAngle",
  "markerHeight",
  "markerUnits",
  "markerWidth",
  "maskContentUnits",
  "maskUnits",
  "numOctaves",
  "pathLength",
  "patternContentUnits",
  "patternTransform",
  "patternUnits",
  "pointsAtX",
  "pointsAtY",
  "pointsAtZ",
  "preserveAlpha",
  "preserveAspectRatio",
  "primitiveUnits",
  "refX",
  "refY",
  "repeatCount",
  "repeatDur",
  "requiredExtensions",
  "requiredFeatures",
  "specularConstant",
  "specularExponent",
  "spreadMethod",
  "startOffset",
  "stdDeviation",
  "stitchTiles",
  "surfaceScale",
  "systemLanguage",
  "tableValues",
  "targetX",
  "targetY",
  "textLength",
  "viewBox",
  "viewTarget",
  "xChannelSelector",
  "yChannelSelector",
  "zoomAndPan",
]);

export function resolveAttrName(key: string): string {
  switch (key) {
    case "className":
      return "class";
    case "htmlFor":
      return "for";
    case "acceptCharset":
      return "accept-charset";
    case "httpEquiv":
      return "http-equiv";
    case "xmlnsXlink":
      return "xmlns:xlink";
    case "xmlLang":
      return "xml:lang";
    case "xmlBase":
      return "xml:base";
    case "xmlSpace":
      return "xml:space";
    // The whole `xlink:` family: lowercasing any of these gives `xlinkactuate`,
    // `xlinktitle`, …: attributes with no meaning at all.
    case "xlinkActuate":
      return "xlink:actuate";
    case "xlinkArcrole":
      return "xlink:arcrole";
    case "xlinkHref":
      return "xlink:href";
    case "xlinkRole":
      return "xlink:role";
    case "xlinkShow":
      return "xlink:show";
    case "xlinkTitle":
      return "xlink:title";
    case "xlinkType":
      return "xlink:type";
  }
  const hyphenated = SVG_HYPHENATED.get(key);
  if (hyphenated !== undefined) return hyphenated;
  if (SVG_CASE_SENSITIVE.has(key)) return key;
  return key.toLowerCase();
}

/** @internal Exposed for the consistency checks in `attrs.test.ts`. */
export const ATTR_NAME_TABLES = { SVG_HYPHENATED, SVG_CASE_SENSITIVE };

// ── Attributes whose value is a URL ──────────────────────────────────
//
// Read by name, at every layer: the runtime judges the value, the precompile
// transform runs static ones through the same `jsxAttr` at build time, and
// `no-javascript-urls` asks the same question at author time. One set is what
// keeps the three from answering differently.

export const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "xlink:href",
  // `<object data>` / `<embed src>` navigate the same way `<iframe src>` does;
  // `data` is the only one of the two not already covered by `src`.
  "data",
  // Single-URL attributes judged as `href` is, as defence in depth. `ping` (a
  // list) and `srcset` (image candidates) are not judged: that would need
  // parsing.
  "cite",
  "poster",
  "background",
  "manifest",
]);

/**
 * The four attributes an animation writes its target through.
 *
 * `<animate attributeName="href" values="javascript:…">` is a `href` the source
 * never spells: the URL lands on a navigable attribute when the animation runs
 * rather than when the page is parsed, and every browser honours it (`href`
 * unconditionally, `xlink:href` given an explicit `xmlns:xlink`). A name-only
 * filter never saw them, so on an animation element these four are judged as
 * URLs by `buildAttrs`, which is the one place holding both the tag and the bag.
 * Item by item: `values` is a `;`-separated list the animation applies in turn,
 * so `"#;javascript:…"` is two URLs, and a whole-string check sees neither.
 *
 * @see https://html.spec.whatwg.org/multipage/dynamic-markup-insertion.html#built-in-animating-url-attributes-list
 */
export const ANIMATED_URL_ATTRIBUTES: ReadonlySet<string> = new Set(["values", "to", "from", "by"]);

// ── HTML boolean attributes ─────────────────────────────────────────
const BOOLEAN_ATTRIBUTES = new Set([
  "allowfullscreen",
  "async",
  "autofocus",
  "autoplay",
  "buffer",
  "checked",
  "controls",
  "declare",
  "default",
  "defer",
  "disabled",
  "formnovalidate",
  "hidden",
  "inert",
  "ismap",
  "itemscope",
  "loop",
  "multiple",
  "muted",
  "nomodule",
  "novalidate",
  "open",
  "playsinline",
  "readonly",
  "required",
  "reversed",
  "selected",
  "sanitize",
  "truespeed",
]);

// Gate for React→HTML name resolution: only names with an uppercase letter can
// be a React alias (className, htmlFor, …) or need lowercasing.
const RE_HAS_UPPER = /[A-Z]/;

// Reject attribute names that can break out of a tag: whitespace, `"`, `'`,
// `<`, `>`, `/`, `=`, control chars: the HTML spec's forbidden set. A backtick
// is *not* in it: it is legal in a name, and only ever acted as a quote in
// attribute *values*, in browsers no longer shipped. `isValidTag` is stricter
// (it also rejects `` ` `` and `\`) because a tag name is a wider surface.
const RE_INVALID_ATTR_NAME = /[\s"'<>/=\p{C}]/u;

export function isValidAttrName(name: string): boolean {
  // The empty name emits ` ="v"`, which a parser reads as an attribute called
  // `="v"`: no injection, but nothing anyone wrote either.
  return name.length > 0 && !RE_INVALID_ATTR_NAME.test(name);
}

// Resolving a name means four lookups depending only on the key (alias gate,
// alias table, validity regex, URL-attribute set), recomputed per element from
// a small closed vocabulary. `attrMeta` collapses them into one Map hit: worth
// it mainly because `\p{C}` under `/u` forces Unicode table lookups and alone
// costs about a third of `buildAttrs`.
export interface AttrMeta {
  /** Resolved HTML name (`className` → `class`). */
  readonly name: string;
  readonly valid: boolean;
  /** ` name="`: the opening of a string attribute written after a space, built once. */
  readonly spaced: string;
  /** `name="`: the same opening without the separator, for a template hole. */
  readonly bare: string;
  readonly isUrlAttribute: boolean;
  /**
   * Whether the value's judge depends on the element it sits on: an
   * animation's `attributeName`, or one of the four it writes through. One
   * attribute cannot answer that alone, so `jsxAttr` defers it to the template
   * that holds the start tag (see {@link ElementAttr}).
   */
  readonly elementBound: boolean;
  /** Serialized string fragments already seen under this name; `null` once it stopped memoizing. */
  escaped: Map<string, readonly [bare: string, spaced: string]> | null;
}

const ATTR_META = new Map<string, AttrMeta>();

// Keys can come from a caller-controlled `{...spread}`, so the cache must not
// grow without bound. Past the cap, resolution still happens: just uncached.
const ATTR_META_MAX = 1024;

/**
 * @internal Shared with vincle's own tooling (`@vincle/precompile`,
 * `@vincle/eslint-plugin`) via `@vincle/core/html`, not app-level API.
 *
 * Everything about an attribute *name*, memoized.
 *
 * Shared with `jsxAttr`: `resolveAttrName`, `isValidAttrName` and the URL
 * question are evaluated once per name here. That includes the `\p{C}` regex,
 * which would otherwise run for every attribute at each call site. One question,
 * one place, one cache.
 *
 * The URL answer is the name's own, and nothing else: whether `values` carries a
 * URL depends on the element it sits on, which `attrMeta` is not given. See
 * {@link ANIMATED_URL_ATTRIBUTES} for the pair that needs both.
 */
export function attrMeta(key: string): AttrMeta {
  let meta = ATTR_META.get(key);
  if (meta === undefined) {
    const name = RE_HAS_UPPER.test(key) ? resolveAttrName(key) : key;
    const cacheable = ATTR_META.size < ATTR_META_MAX;
    meta = {
      name,
      valid: isValidAttrName(name),
      spaced: ` ${name}="`,
      bare: `${name}="`,
      isUrlAttribute: URL_ATTRIBUTES.has(name),
      // `attributename` too: the parser adjusts it to `attributeName` in SVG.
      elementBound: ANIMATED_URL_ATTRIBUTES.has(name) || name.toLowerCase() === "attributename",
      escaped: cacheable ? new Map() : null,
    };
    if (cacheable) ATTR_META.set(key, meta);
  }
  return meta;
}

// Whether a value repeats depends on the name that carries it: `class` or `type`
// take a few literals, `id` or `href` take data. A hit skips both escaping and
// joining the fragment; a miss still hashes the whole string. Each name memoizes
// until it has shown too many distinct values, then stops for
// good and releases them. The total is capped too: names can come from data. A
// long value is never kept: the caps count values, not the memory they hold.
const ESCAPED_PER_NAME_MAX = 256;
const ESCAPED_TOTAL_MAX = 1024;
const ESCAPED_LENGTH_MAX = 256;
let escapedTotal = 0;

// `str` has already passed the element-specific URL decision, if any. Cache the
// two spellings because a template hole is bare and the tree walk needs a space.
function escapeRepeated(meta: AttrMeta, str: string, spaced: boolean): string {
  const memo = meta.escaped;
  const index = spaced ? 1 : 0;
  if (memo === null || str.length > ESCAPED_LENGTH_MAX)
    return (spaced ? meta.spaced : meta.bare) + escapeAttr(str) + '"';
  const cached = memo.get(str);
  if (cached !== undefined) return cached[index];
  const bare = meta.bare + escapeAttr(str) + '"';
  const prefixed = " " + bare;
  if (memo.size < ESCAPED_PER_NAME_MAX && escapedTotal < ESCAPED_TOTAL_MAX) {
    memo.set(str, [bare, prefixed]);
    escapedTotal++;
  } else {
    escapedTotal -= memo.size;
    meta.escaped = null;
  }
  return spaced ? prefixed : bare;
}

// No dedicated branch for event handlers: a string serializes escaped, a
// function throws, same as any other attribute. Discouraging the practice is
// `@vincle/eslint-plugin`'s job, not the hot path's — what escapes a handler
// written as one is the same `escapeAttr` as any other value. A handler is the
// author's code however it is spelled, `onclick="…"` or an animation targeting
// `onclick`: this module judges data, not what the author chose to write.

/** How `attrFragment` judges a value: not at all, as one URL, as a `;` list of them. */
type UrlCheck = typeof NOT_URL | typeof ONE_URL | typeof URL_LIST;
const NOT_URL = 0;
const ONE_URL = 1;
const URL_LIST = 2;

/** A `URL_LIST` is blocked whole when any item is: the animation reaches each in turn. */
function isAllowedUrl(str: string, url: typeof ONE_URL | typeof URL_LIST): boolean {
  if (url === ONE_URL) return isSafeScheme(str);
  for (const item of str.split(";")) if (!isSafeScheme(item.trim())) return false;
  return true;
}

/**
 * One message for both serialization paths (`serializeAttr`, `buildAttrs`), so
 * the precompile and dynamic routes can never drift apart on what a function
 * attribute means and how to fix it.
 */
function functionAttrMessage(key: string): string {
  return `[vincle/core] Attribute "${key}" got a function, not serializable to HTML. Pass a string, or drop it.`;
}

/**
 * A `RawString` used as an *attribute* value, emitted trusted except for `"`.
 *
 * `raw()` means "trusted markup", which is not the same promise as "trusted
 * attribute value": the one character a double-quoted value cannot hold is the
 * quote that ends it: `title={raw('" onmouseover="alert(1)')}` would close the
 * attribute and reopen the tag. Escaping only that one keeps `raw()` trusted
 * where it counts: an attribute value is entity-decoded before it reaches CSS,
 * JS or the DOM, so `style={raw('font-family:"Foo"')}` still means what it says.
 */
function rawAttrValue(value: string): string {
  return value.includes('"') ? value.replaceAll('"', "&quot;") : value;
}

/**
 * The attribute *value* taxonomy: one value, already past its caller's gates, to
 * the text that carries it into a start tag. `prefix` is the separator the
 * caller needs: a space inside a tag, nothing for a standalone fragment, and
 * is emitted only when the attribute is, so a value that serializes to nothing
 * leaves no stray space behind.
 *
 * Both serialization paths call this, rather than each stating the taxonomy. The
 * order of these branches is load-bearing (a `RawString` is an object and must
 * be recognised before the style bag), and two copies of an order can drift the
 * same way on the same day, which an equivalence test, comparing them only to
 * each other, would not see.
 *
 * It returns text, not a `RawString`: the 13–16% that once paid for the copy was
 * an object allocated per attribute, not the call. A string fragment is what the
 * caller was building anyway.
 *
 * `url` is a parameter, not `meta.isUrlAttribute`, because one case is not the name's
 * own: on an animation element, `values`/`to`/`from`/`by` carry the URL of the
 * attribute named by a sibling. The element decides (`buildAttrs`), this obeys.
 *
 * @throws on a function value: a function cannot be serialized to HTML.
 */
function attrFragment(
  key: string,
  meta: AttrMeta,
  value: unknown,
  prefix: " " | "",
  url: UrlCheck,
): string {
  const attrName = meta.name;
  const type = typeof value;

  // Frequency order, from here down.
  if (type === "string") {
    let str = value as string;
    if (url !== NOT_URL && !isAllowedUrl(str, url)) str = "#blocked";
    return escapeRepeated(meta, str, prefix === " ");
  }

  const opening = prefix === " " ? meta.spaced : meta.bare;

  if (type === "boolean") {
    if (BOOLEAN_ATTRIBUTES.has(attrName)) return value ? `${prefix}${attrName}` : "";
    return opening + value + '"';
  }

  if (type === "number" || type === "bigint") {
    return opening + value + '"';
  }

  // A function can't be serialized; discouraging it is
  // `no-unsafe-event-handlers`'s job, not a per-render console.warn here.
  if (type === "function") {
    throw vincleError(functionAttrMessage(key), ERR_FUNCTION_ATTR);
  }

  // Checked before style/class: a RawString is an object, so testing it after
  // would iterate its own keys as if it were a style bag.
  if (isRawString(value)) {
    return opening + rawAttrValue(value.value) + '"';
  }

  // A trusted scheme, and nothing else: the value is still escaped, so unlike
  // `raw()` this cannot be used to smuggle markup, and a `RawUrl` on a
  // non-URL attribute is just a string. The branch answers no position
  // differently, which is why it needs no `url`.
  if (isRawUrl(value)) {
    return opening + escapeAttr(value.value) + '"';
  }

  // Only a plain object is a style bag: a class instance (`style={new Date()}`)
  // isn't, and falls through to `String(value)` like any other attribute.
  if (attrName === "style" && isPlainObject(value)) {
    const styleStr = styleToString(value as Record<string, string | number | null | undefined>);
    return styleStr ? opening + escapeAttr(styleStr) + '"' : "";
  }

  if (attrName === "class" && Array.isArray(value)) {
    const s = classToString(value as unknown[]);
    return s ? opening + escapeAttr(s) + '"' : "";
  }

  let str = String(value);
  if (url !== NOT_URL && !isAllowedUrl(str, url)) str = "#blocked";
  return opening + escapeAttr(str) + '"';
}

/**
 * Serialize one attribute to a bare `name="value"` fragment.
 *
 * No separating space: `jsxAttr` hands this to a precompile template whose
 * static text already carries one. `buildAttrs` passes `" "` straight to
 * `attrFragment` instead, since it writes a whole start tag itself.
 */
export function serializeAttr(key: string, value: unknown): RawString {
  return new RawString(soloFragment(key, attrMeta(key), value));
}

/**
 * One attribute judged by its name alone: `meta.isUrlAttribute`, no tag, no sibling.
 * Exact for every attribute but the element-bound ones, which is why
 * `serializeTemplateAttr` wraps those instead of answering for them.
 */
function soloFragment(key: string, meta: AttrMeta, value: unknown): string {
  if (value === null || value === undefined) return "";
  // `defaultValue`/`defaultChecked` and the `suppress*Warning` pair are
  // React-only props, like `ref`: no HTML attribute bears those names, a
  // static render has no uncontrolled state for the `default*` pair to seed,
  // and nothing hydrates or warns for the `suppress*` pair to silence.
  // Dropped, not converted to `value`/`checked` — the author writes those for
  // that, and the matching `@vincle/no-*` lint rules say so at author time.
  // Judged by the resolved name too: the precompile transform hands this
  // serializer the HTML name (`defaultvalue`), the runtime path the authored
  // one.
  if (
    key === "children" ||
    key === "key" ||
    key === "ref" ||
    key === "dangerouslySetInnerHTML" ||
    meta.name === "defaultvalue" ||
    meta.name === "defaultchecked" ||
    meta.name === "suppresshydrationwarning" ||
    meta.name === "suppresscontenteditablewarning"
  )
    return "";
  // The validity gate matters here as much as in the batch path: a name reaching
  // a runtime helper may be caller-controlled (spread, computed key), not
  // author-written.
  if (!meta.valid) return "";
  return attrFragment(key, meta, value, "", meta.isUrlAttribute ? ONE_URL : NOT_URL);
}

/**
 * An attribute whose judge needs the element: `jsxAttr`'s answer for an
 * `elementBound` name, which the template holding the start tag resolves with
 * {@link serializeInElement}.
 *
 * Not a `RawString`, so no consumer can emit it as markup by mistake. `value` is
 * the name-only serialization: what a precompile transform inlines at build
 * time, which is exact there because `@vincle/precompile` hands every element
 * the rule applies to back to the runtime instead.
 *
 * Part of the internal precompile contract (see `jsx-precompile-runtime.ts`):
 * opaque to consumers. The only supported move is to hand it back to the
 * runtime through the template it arrived in.
 */
export class ElementAttr {
  readonly name: string;
  readonly raw: unknown;
  readonly value: string;
  constructor(name: string, raw: unknown, value: string) {
    this.name = name;
    this.raw = raw;
    this.value = value;
  }
}

/**
 * Plan-attr serializer: the spaced fragment (` name="..."`, or `""`) for an
 * attribute whose metadata the plan resolved once at module load.
 *
 * Name-only judgement is exact here because the precompile transform only
 * puts an element in a plan when no attribute needs its element to be judged
 * (animation writes still fall back to `jsx()`), and `meta` was built from the
 * HTML name the transform emitted, the same name `jsxAttr` would receive.
 */
export function serializePlanAttr(meta: AttrMeta, value: unknown, urlList = false): string {
  if (value === null || value === undefined) return "";
  if (
    meta.name === "children" ||
    meta.name === "key" ||
    meta.name === "ref" ||
    meta.name === "defaultvalue" ||
    meta.name === "defaultchecked" ||
    meta.name === "suppresshydrationwarning" ||
    meta.name === "suppresscontenteditablewarning"
  )
    return "";
  if (!meta.valid) return "";
  return attrFragment(
    meta.name,
    meta,
    value,
    " ",
    urlList ? URL_LIST : meta.isUrlAttribute ? ONE_URL : NOT_URL,
  );
}

/** `jsxAttr`'s serializer: final text, or an {@link ElementAttr} to resolve in its element. */
export function serializeTemplateAttr(key: string, value: unknown): RawString | ElementAttr {
  const meta = attrMeta(key);
  const text = soloFragment(key, meta, value);
  return meta.elementBound ? new ElementAttr(key, value, text) : new RawString(text);
}

/**
 * An {@link ElementAttr} judged in its element: the same rule `buildAttrs`
 * applies, once the template has said whether the element animates an attribute.
 */
export function serializeInElement(attr: ElementAttr, animates: boolean): string {
  if (!animates || attr.value === "") return attr.value;
  const meta = attrMeta(attr.name);
  if (!ANIMATED_URL_ATTRIBUTES.has(meta.name)) return attr.value;
  return attrFragment(attr.name, meta, attr.raw, "", URL_LIST);
}

export function buildAttrs(attrs: Record<string, unknown>, tag: string): string | Promise<string> {
  // An animation writes `to`/`from`/`by`/`values` onto whatever `attributeName`
  // names, so for those four the element — not the name — says whether the value
  // is a URL. Asked once, before the loop: a switch on the tag, then nothing
  // else unless this element is one of the five that animate.
  const animateUrls = isAnimationTag(tag) && animationWritesUrls(attrs);

  let out = "";

  for (const key in attrs) {
    // Own properties only. `for…in` walks the prototype, so an enumerable
    // property on `Object.prototype`: what a prototype-pollution bug in the
    // application writes: would be an attribute on every element rendered.
    if (!Object.hasOwn(attrs, key)) continue;
    if (key === "children" || key === "key" || key === "ref" || key === "dangerouslySetInnerHTML")
      continue;
    const meta = attrMeta(key);
    const attrName = meta.name;
    // React-only prop, dropped like `ref` (see `soloFragment`).
    if (
      attrName === "defaultvalue" ||
      attrName === "defaultchecked" ||
      attrName === "suppresshydrationwarning" ||
      attrName === "suppresscontenteditablewarning"
    )
      continue;
    // `Object.hasOwn`, not `in`: `in` traverses the prototype, so an attribute
    // resolving to an `Object.prototype` key (`<div Constructor="x" />`) is
    // dropped instead of falling back to the native one already present.
    if (attrName !== key && Object.hasOwn(attrs, attrName)) continue;

    const value = attrs[key];
    if (value === null || value === undefined) continue;
    if (!meta.valid) continue;

    // The one shape the fragment taxonomy does not answer, because the answer is
    // not a fragment. Restart fully async rather than resume the loop. Two
    // passes on a rare case beat one more branch on every element, and that is
    // what keeps the fallback from stringifying a pending promise to
    // `[object Promise]`.
    if (value instanceof Promise) return buildAttrsAsync(attrs, tag);

    out += attrFragment(
      key,
      meta,
      value,
      " ",
      meta.isUrlAttribute
        ? ONE_URL
        : animateUrls && ANIMATED_URL_ATTRIBUTES.has(attrName)
          ? URL_LIST
          : NOT_URL,
    );
  }

  return out;
}

/**
 * Could this animation write its values onto a URL attribute, so they must be
 * judged as URLs?
 *
 * Two attributes deciding one thing is why this cannot live in `attrMeta`, and
 * why `@vincle/precompile` hands animation elements back to the runtime rather
 * than inlining them one attribute at a time: a name-only question has no answer
 * here, and guessing at one would be a second copy of the rule to keep in step.
 *
 * Called only once `isAnimationTag` has said yes, and the caller asks that
 * inline: every element rendered pays the tag question, which rejects on the
 * first character and the length, and only the five animation tags pay the walk.
 *
 * Names are judged resolved, as `buildAttrs` serializes them: `VALUES` is
 * emitted as `values`, and `attributename` is the `attributeName` the parser
 * adjusts it to. Own keys only, for the reason `buildAttrs` asks `hasOwn`: a
 * polluted `Object.prototype.attributeName` would otherwise URL-judge every
 * animation in the process.
 *
 * Whatever the target, its values are judged as URLs: the target is not read.
 * That costs nothing — a property animation's value (`"0;1;0"`,
 * `"rotate(0,360)"`) carries no scheme — and leaves no target spelling, literal
 * or computed, to get wrong.
 */
export function animationWritesUrls(attrs: Record<string, unknown>): boolean {
  let targets = false;
  let writes = false;
  for (const key in attrs) {
    if (!Object.hasOwn(attrs, key)) continue;
    const name = attrMeta(key).name;
    if (ANIMATED_URL_ATTRIBUTES.has(name)) writes = true;
    else if (name.toLowerCase() === "attributename") targets = true;
  }
  // Nothing to write is an animation of nothing: it animates no attribute, so
  // there is no URL to have filtered. Also the condition `@vincle/precompile`
  // uses to decide whether declining the element would change anything, and the
  // two must agree on it.
  return targets && writes;
}

/**
 * Await every promised attribute value, then serialize normally.
 *
 * Resolve into a copy and re-enter `buildAttrs` instead of resuming the loop.
 * This produces the same bytes whether or not an attribute was a promise,
 * because both paths use the serializer above.
 * Sequential awaits, like the child walk in `render.ts`: attribute order is
 * document order.
 */
async function buildAttrsAsync(attrs: Record<string, unknown>, tag: string): Promise<string> {
  const resolved: Record<string, unknown> = {};
  for (const key in attrs) {
    if (!Object.hasOwn(attrs, key)) continue;
    const value = attrs[key];
    resolved[key] = value instanceof Promise ? await value : value;
  }
  // `resolved` holds no promise, so this cannot ask to be awaited again, and
  // `await` says so without a cast having to be believed.
  return await buildAttrs(resolved, tag);
}

// ── Array class → string ─────────────────────────────────────────────
export function classToString(value: unknown[]): string {
  let s = "";
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (item && typeof item === "string") {
      if (s) s += " ";
      s += item;
    }
  }
  return s;
}

// ── Style object → CSS string ───────────────────────────────────────
//
// `styleToString` enumerates own keys, which only means something for an object
// literal. `isPlainObject` is the gate: an array, a `RawString`, a `Date` or any
// class instance is not a bag of declarations and must not be read as one.
function isPlainObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

// A property *name* carrying `:` or `;` injects declarations: unfiltered,
// `{ "color:red;position": "fixed" }` writes `color:red;position:fixed`.
// No script, but arbitrary CSS (clickjacking) once keys come from data.
const RE_INVALID_STYLE_PROP = /[;:{}<>"'\s]|\p{C}/u;

// A *value* carrying `;` injects them just the same: `{ color: data }` with
// `data = "red;position:fixed"`. Values are repaired rather than dropped:
// `url(data:image/png;base64,…)` is a legitimate value, and CSS reads `\;`
// back as `;`, so escaping changes nothing a browser parses. The backslash is
// escaped by the same pass: otherwise a smuggled `red\;` would survive as a
// live separator. Control characters have no business in a value at all and
// are dropped, like invalid names.
const RE_UNSAFE_STYLE_VALUE = /[\\;\p{Cc}]/u;
const RE_STYLE_VALUE_CONTROLS = /\p{Cc}/u;
const RE_STYLE_VALUE_ESCAPE = /[\\;]/g;

/**
 * React's `unitlessNumbers`, verbatim: the properties whose number is already a
 * plain CSS number, so React's implicit `px` must not be appended.
 *
 * Copied rather than derived, quirks included (`WebKitBoxFlexGroup` with a
 * capital K, `msZoom`, `msFlex`): a style object is the one piece of a React
 * component that moves over unchanged, so the answer has to be React's, not a
 * tidier one that renders `-webkit-box-flex-group:2px`. The prefixed names are
 * spelled out for the same reason: React lists them instead of building the
 * cross product of three prefixes, so `WebkitLineClamp` is unitless and
 * `msLineHeight` is not.
 */
const UNITLESS_STYLE_PROPS = new Set(
  "animationIterationCount aspectRatio borderImageOutset borderImageSlice borderImageWidth boxFlex boxFlexGroup boxOrdinalGroup columnCount columns flex flexGrow flexPositive flexShrink flexNegative flexOrder gridArea gridRow gridRowEnd gridRowSpan gridRowStart gridColumn gridColumnEnd gridColumnSpan gridColumnStart fontWeight lineClamp lineHeight opacity order orphans scale tabSize widows zIndex zoom fillOpacity floodOpacity stopOpacity strokeDasharray strokeDashoffset strokeMiterlimit strokeOpacity strokeWidth MozAnimationIterationCount MozBoxFlex MozBoxFlexGroup MozLineClamp msAnimationIterationCount msFlex msZoom msFlexGrow msFlexNegative msFlexOrder msFlexPositive msFlexShrink msGridColumn msGridColumnSpan msGridRow msGridRowSpan WebkitAnimationIterationCount WebkitBoxFlex WebKitBoxFlexGroup WebkitBoxOrdinalGroup WebkitColumnCount WebkitColumns WebkitFlex WebkitFlexGrow WebkitFlexPositive WebkitFlexShrink WebkitLineClamp".split(
    " ",
  ),
);

/**
 * A style property name, kebab-cased: with the one vendor prefix `camelToKebab`
 * cannot reach: `ms` is the only one spelled lowercase, so `msFlexAlign` kebabs to
 * `ms-flex-align` and needs the leading hyphen back. Same rule as React's
 * `hyphenateStyleName`; `WebkitBoxOrient` and `--custom-prop` are already right.
 */
const STYLE_PROP_CACHE = new Map<string, string | null>();
const STYLE_PROP_CACHE_MAX = 512;

function styleProp(key: string): string | null {
  let prop = STYLE_PROP_CACHE.get(key);
  if (prop !== undefined) return prop;
  const kebab = camelToKebab(key);
  const resolved = kebab.startsWith("ms-") ? "-" + kebab : kebab;
  prop = RE_INVALID_STYLE_PROP.test(resolved) ? null : resolved;
  if (STYLE_PROP_CACHE.size < STYLE_PROP_CACHE_MAX) STYLE_PROP_CACHE.set(key, prop);
  return prop;
}

/**
 * One declaration's value, with React's implicit `px`.
 *
 * `style={{ fontSize: 12 }}` used to render `font-size:12`, which no browser
 * applies: a number with no unit is invalid CSS, and it fails without a word.
 * React appends `px` to a number on every property but three cases: the
 * property is unitless (see above), the value is `0`, which is valid without a
 * unit, or the name is a custom property (`--gap: 3` is the caller's own value,
 * not a length). Following React rather than CSS is the point: this is where a
 * React user's code is expected to behave the same.
 *
 * Only a number pays for the lookup: a string value is its own CSS, and a
 * number that is not a number renders as React renders it (`NaNpx`).
 */
function styleValue(key: string, value: string | number): string {
  if (typeof value !== "number" || value === 0) return String(value);
  if (key.startsWith("--") || UNITLESS_STYLE_PROPS.has(key)) return String(value);
  return value + "px";
}

function styleToString(obj: Record<string, string | number | null | undefined>): string {
  let out = "";
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue; // same prototype rule as `buildAttrs`
    const value = obj[key];
    if (value === null || value === undefined) continue;
    const prop = styleProp(key);
    if (prop === null) continue;
    const str = styleValue(key, value);
    if (RE_UNSAFE_STYLE_VALUE.test(str)) {
      if (RE_STYLE_VALUE_CONTROLS.test(str)) continue;
      if (out) out += ";";
      out += `${prop}:${str.replace(RE_STYLE_VALUE_ESCAPE, "\\$&")}`;
      continue;
    }
    if (out) out += ";";
    out += `${prop}:${str}`;
  }
  return out;
}
