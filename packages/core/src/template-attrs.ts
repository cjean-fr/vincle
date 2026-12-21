/**
 * The element around a template hole: what `jsxTemplate` knows that `jsxAttr`
 * does not.
 *
 * A precompile transform hands `jsxAttr` one attribute and no tag, and inlines
 * every static attribute into the template text, trusted as Deno does. So whether
 * an animation writes a URL is only answerable here: the tag and the static
 * attributes are in the template's own text, the dynamic ones in its other holes.
 *
 * @module
 */

import { attrMeta, ElementAttr, serializeInElement } from "./attrs.js";
import { isAnimationTag } from "./tag.js";

/**
 * Does the start tag around a hole animate an attribute? The static text answers,
 * unless the `attributeName` may be in one of the holes `from` to `to`, excluded.
 */
type Animates = boolean | { readonly from: number; readonly to: number };

// Read once per template and hole: a transform's template array is created
// once per call site and handed to every render, so identity is the cache key.
const START_TAGS = new WeakMap<object, (Animates | undefined)[]>();

const RE_TAG_NAME = /^[a-z][^\s/>]*/i;

/** `attributeName` among the names of a start tag whose quoted values are blanked. */
const RE_ANIMATION_TARGET = /[\s/]attributename(?:[\s=/]|$)/i;

/**
 * Resolve `attr`, the attribute at `values[hole]`, against its element: the same rule
 * `buildAttrs` applies to a whole bag, from the tag and the siblings.
 *
 * A sibling still pending (`jsxAttr` on a promise) is awaited first: its name is
 * only known once it resolves, and it may be the `attributeName` that decides.
 * These are attribute values already in flight, not component calls, so awaiting
 * them together changes no execution order.
 */
export function renderElementAttr(
  attr: ElementAttr,
  templates: ArrayLike<string>,
  values: readonly unknown[],
  hole: number,
): string | Promise<string> {
  const animates = animatesAround(templates, hole);
  if (typeof animates === "boolean") return serializeInElement(attr, animates);

  let pending: Promise<unknown>[] | undefined;
  for (let i = animates.from; i < animates.to; i++) {
    const sibling = values[i];
    if (isAnimationTarget(sibling)) return serializeInElement(attr, true);
    if (sibling instanceof Promise) (pending ??= []).push(sibling);
  }
  if (pending === undefined) return serializeInElement(attr, false);
  return Promise.all(pending).then((siblings) =>
    serializeInElement(attr, siblings.some(isAnimationTarget)),
  );
}

const isAnimationTarget = (value: unknown): boolean =>
  value instanceof ElementAttr && attrMeta(value.name).name.toLowerCase() === "attributename";

function animatesAround(templates: ArrayLike<string>, hole: number): Animates {
  if (typeof templates !== "object") return readStartTag(templates, hole);
  let byHole = START_TAGS.get(templates);
  if (byHole === undefined) START_TAGS.set(templates, (byHole = []));
  return (byHole[hole] ??= readStartTag(templates, hole));
}

/**
 * Read the start tag `hole` sits in, from the template text alone.
 *
 * Its `<` is the last one before the hole: a transform escapes `<` in text and in
 * attribute values, and a hole in attribute position is never preceded by one of
 * its own. From there, the text is read to the unquoted `>`, across holes, since
 * a sibling may follow the hole (`<animate values={x} attributeName="href">`).
 *
 * A start tag this cannot read is judged as the worst it could be: an animation.
 */
function readStartTag(templates: ArrayLike<string>, hole: number): Animates {
  let from = hole;
  let at = -1;
  while (from >= 0 && (at = (templates[from] ?? "").lastIndexOf("<")) === -1) from--;
  if (from < 0) return true;

  const text = (templates[from] ?? "").slice(at + 1);
  const tag = RE_TAG_NAME.exec(text)?.[0];
  if (tag === undefined) return true; // `</`, `<!`: not a start tag
  return isAnimationTag(tag) && readAnimationTarget(text, templates, from, hole);
}

/** Look for `attributeName` in a start tag that begins with `text`, in part `from`. */
function readAnimationTarget(
  text: string,
  templates: ArrayLike<string>,
  from: number,
  hole: number,
): Animates {
  let names = "";
  let quote = "";
  for (let to = from; to < templates.length; text = templates[++to] ?? "") {
    for (const c of text) {
      if (quote !== "") {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") {
        quote = c;
        names += " ";
      } else if (c === ">") {
        if (to <= hole) return true; // the tag ends before the hole
        return RE_ANIMATION_TARGET.test(names) || { from, to };
      } else names += c;
    }
    names += " ";
  }
  return true;
}
