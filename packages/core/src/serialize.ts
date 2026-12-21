/**
 * Element writers shared by the tree walk: the single renderer.
 *
 * `serializeElement` writes one element's bytes and is the only thing here that
 * cannot bail: it is given parts that are already final.
 *
 * @module
 */

export { isValidTag, invalidTagMessage, isVoidElement, voidChildrenMessage } from "./tag.js";

/**
 * The ends of an element's tag, joined once per tag name: `<div`, `</div>`, and
 * `<div>` for an element with no attributes. They are the same strings on every
 * element, and building them each time allocates several strings per node.
 * Bounded, so a tag name taken from data cannot grow it.
 */
const TAG_ENDS = new Map<string, readonly [open: string, close: string, bare: string]>();
const TAG_ENDS_MAX = 256;

/**
 * Write one element: a tag around parts that are already final.
 *
 * Any divergence in void-element handling or tag wrapping is a bug to fix here,
 * once, rather than in the renderer.
 *
 * Two writers rather than one that asks: an element with content is never a
 * void tag (the element is refused when it is constructed), so `serializeElement`
 * does not classify the name, and `serializeChildless` below, which does, cannot
 * be handed content.
 */
export function serializeElement(tag: string, attrStr: string, content: string): string {
  let ends = TAG_ENDS.get(tag);
  if (ends === undefined) {
    ends = [`<${tag}`, `</${tag}>`, `<${tag}>`];
    if (TAG_ENDS.size < TAG_ENDS_MAX) TAG_ENDS.set(tag, ends);
  }
  if (attrStr === "") return ends[2] + content + ends[1];
  return ends[0] + attrStr + ">" + content + ends[1];
}

/**
 * Write one element that has no children. A void tag closes nothing, and the
 * list is the spec's fixed one (see `isVoidElement`), so each is written out
 * whole, with and without attributes: nothing is joined for the bare case, and
 * the tag is classified and written in one switch. Any other tag closes empty.
 */
export function serializeChildless(tag: string, attrStr: string): string {
  switch (tag) {
    case "area":
      return attrStr === "" ? "<area>" : "<area" + attrStr + ">";
    case "base":
      return attrStr === "" ? "<base>" : "<base" + attrStr + ">";
    case "br":
      return attrStr === "" ? "<br>" : "<br" + attrStr + ">";
    case "col":
      return attrStr === "" ? "<col>" : "<col" + attrStr + ">";
    case "embed":
      return attrStr === "" ? "<embed>" : "<embed" + attrStr + ">";
    case "hr":
      return attrStr === "" ? "<hr>" : "<hr" + attrStr + ">";
    case "img":
      return attrStr === "" ? "<img>" : "<img" + attrStr + ">";
    case "input":
      return attrStr === "" ? "<input>" : "<input" + attrStr + ">";
    case "link":
      return attrStr === "" ? "<link>" : "<link" + attrStr + ">";
    case "meta":
      return attrStr === "" ? "<meta>" : "<meta" + attrStr + ">";
    case "param":
      return attrStr === "" ? "<param>" : "<param" + attrStr + ">";
    case "source":
      return attrStr === "" ? "<source>" : "<source" + attrStr + ">";
    case "track":
      return attrStr === "" ? "<track>" : "<track" + attrStr + ">";
    case "wbr":
      return attrStr === "" ? "<wbr>" : "<wbr" + attrStr + ">";
    default:
      return serializeElement(tag, attrStr, "");
  }
}
