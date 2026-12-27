import type {
  Expression,
  JSXAttribute,
  JSXAttributeItem,
  JSXChild,
  JSXElement,
  JSXFragment,
  JSXIdentifier,
} from "oxc-parser";

import { visitorKeys } from "oxc-parser";

import type { AnyNode, Replacement, TransformContext } from "./types.js";

import {
  animationNeedsRuntime,
  isAnimationTag,
  collapseJsxWhitespace,
  decodeJsxEntities,
  escapeAttr,
  escapeContent,
  escapeRawTagContent,
  isLowercaseTag,
  isRawtextTag,
  isVoidElement,
  remapAttrName,
  childNamespace,
  NS_HTML,
  NS_SVG,
  NS_MATH,
} from "./core/index.js";
import { ERR_PRECOMPILE_INTERNAL, vincleError } from "./errors.js";
import { TemplateBuilder } from "./template-builder.js";

/**
 * Walk the visitor keys of an AST node, invoking `visit` for each child with
 * the key it was reached through. Returns `true` if any visit call returned
 * `true` (early termination).
 */
function walkChildren(node: AnyNode, visit: (child: AnyNode, key: string) => boolean): boolean {
  for (const key of visitorKeys[node.type] ?? []) {
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && "type" in item) {
          if (visit(item as AnyNode, key)) return true;
        }
      }
    } else if (val && typeof val === "object" && "type" in val) {
      if (visit(val as AnyNode, key)) return true;
    }
  }
  return false;
}

/**
 * True when the tree holds a JSX element or fragment anywhere, including a
 * component at the root. Used by
 * the Vite adapter to tell genuine JSX from a `.tsx` that only compares with
 * `<` or carries it in a string.
 */
export function hasJsx(node: AnyNode): boolean {
  if (node.type === "JSXElement" || node.type === "JSXFragment") return true;
  return walkChildren(node, (child) => hasJsx(child));
}

/**
 * Walk the tree looking for top-level precompilable JSX. When an eligible
 * element/fragment is found it is replaced wholesale (children are inlined by
 * `transformElement`/`transformFragment`), so we do NOT descend into it: that
 * would produce overlapping replacements. Anything else is traversed so nested
 * host elements (e.g. inside a component) are still picked up.
 *
 * Serves both call sites: top-level module statements, and the nested
 * expressions `replaceNestedJsx` splices back into a local slice of text. The
 * difference is who owns the offsets: the caller, not this function.
 */
export function collectNode(
  node: AnyNode,
  ctx: TransformContext,
  replacements: Replacement[],
): void {
  if (node.type === "JSXElement") {
    const el = node as unknown as JSXElement;
    replacements.push({
      start: el.start,
      end: el.end,
      text: emitElementExpression(el, ctx),
    });
    return;
  }
  if (node.type === "JSXFragment") {
    const frag = node as unknown as JSXFragment;
    replacements.push({
      start: frag.start,
      end: frag.end,
      text: transformFragment(frag, ctx),
    });
    return;
  }

  walkChildren(node, (child) => {
    collectNode(child, ctx, replacements);
    return false;
  });
}

/**
 * Is the element inside `<svg>` or `<math>` for sure, at the place this tree
 * writes it? A tree is compiled without knowing where it will be placed, so
 * an element is foreign only from an `<svg>` or `<math>` written in the same
 * tree, and the answer goes back to "not known" at an integration point, where
 * the parser may read HTML again.
 */
function foreignAfter(tag: string, foreign: boolean): boolean {
  if (!foreign) return childNamespace(tag, undefined, NS_HTML) !== NS_HTML;
  const html = { encoding: "text/html" };
  return (
    childNamespace(tag, html, NS_SVG) !== NS_HTML && childNamespace(tag, html, NS_MATH) !== NS_HTML
  );
}

function isEligibleElement(node: JSXElement, ctx: TransformContext, foreign: boolean): boolean {
  const name = node.openingElement.name;
  if (name.type !== "JSXIdentifier") return false;
  const tag = name.name;
  if (!isLowercaseTag(tag)) return false;
  const attrs = node.openingElement.attributes;
  const briefs = attrs.map((a) =>
    a.type === "JSXSpreadAttribute"
      ? { kind: "spread" as const }
      : { kind: "attribute" as const, name: attrName(a) },
  );
  const dsih = briefs.findIndex(
    (b) => b.kind === "attribute" && b.name === "dangerouslySetInnerHTML",
  );
  if (hasSpread(node) || dsih !== -1) {
    // Written children, or a void element, next to a spread or to
    // `dangerouslySetInnerHTML` may be a conflict: the runtime's refusal to
    // make, so the element stays a call.
    if (!planEnabled(ctx) || isVoidElement(tag) || node.children.some(hasRenderableContent)) {
      return false;
    }
    // Trusted HTML is written after the start tag, so its hole follows every
    // attribute's. An expression the author wrote after it would then run
    // before it: the call keeps the written order.
    if (!hasSpread(node) && attrs.slice(dsih + 1).some(runsAfterTrustedHtml)) return false;
  }
  // An animation writing a value (`<animate attributeName="href" values="…">`):
  // the answer needs the tag and two attributes, and a static attribute run
  // through `jsxAttr` at build time carries one attribute and no tag. Declined,
  // so the runtime judges it at render as it would unprecompiled. Compatibility mode emits Deno's shape instead, which
  // `jsxTemplate` judges from the template itself.
  if (!ctx.compatibility && animationNeedsRuntime(tag, briefs) && !planEnabled(ctx)) return false;
  // Two element shapes the transform declines rather than answer for. Both are
  // handed to jsx directly: the same treatment a component gets, so the
  // runtime that the app compiles against decides, with its own rules.
  //
  // - **A rawtext element with a dynamic hole.** HTML escaping is not merely
  //   unnecessary inside `<script>`/`<style>`, it is wrong: a parser never
  //   decodes an entity there, so `a && b` escaped to `a &amp;&amp; b` reaches
  //   the JavaScript parser as those characters. Getting it right in the template
  //   would take a helper no other precompile runtime exports, and a generated
  //   call the target runtime does not have is a missing import: a build that
  //   fails on Preact or Hono. Static text stays inlined (see `emitChildren`):
  //   that is build-time escaping, not a runtime call.
  // - **A void element carrying content.** `<img>x</img>` has no valid HTML
  //   form, and the runtime refuses it. Declining here instead of emitting a
  //   template leaves one answer to that, and it is the runtime's.
  // …unless this is compatibility mode, where reproducing Deno's output is the
  // whole point: it precompiles such an element and escapes the hole, so the CSS
  // or JS comes out with entities in it. Preact escapes it on its dynamic path
  // too, so nothing diverges *there*; here it does, and that is the price of
  // being the reference.
  if (
    !ctx.compatibility &&
    !rawTextPlanEnabled(ctx) &&
    isRawtextTag(tag) &&
    node.children.some((c) => c.type !== "JSXText")
  ) {
    return false;
  }
  // - **A script or style with text, whose namespace this tree does not settle.** Its text
  //   is raw text in HTML and markup in `<svg>` and `<math>`, and a component
  //   may place this tree in either. Declined, the element reaches the runtime
  //   as a call and is rendered by the walk, which knows where it sits. Inside
  //   an `<svg>` or `<math>` written in the same tree the answer is known: the
  //   text is escaped as ordinary text, at build time.
  // Compatibility mode keeps Deno's call for a tree that does not settle it: the
  // same template, with the text as written. Inside an `<svg>` or `<math>` written
  // in the same tree it is escaped like any text, in both modes.
  if (
    !ctx.compatibility &&
    !rawTextPlanEnabled(ctx) &&
    isRawtextTag(tag) &&
    !foreign &&
    node.children.every((c) => c.type === "JSXText") &&
    node.children.some(hasRenderableContent)
  ) {
    return false;
  }
  if (isVoidElement(tag) && node.children.some(hasRenderableContent)) return false;
  return true;
}

/**
 * Could this child put anything between a tag and its closing tag?
 *
 * Whitespace-only text and an empty expression (`{/* … *\/}`) cannot; a dynamic
 * expression might, and only the runtime can say. Both `<br>{null}</br>` and
 * `<br>x</br>` therefore reach `jsx()`, which accepts the first and refuses the
 * second, where guessing here would refuse a conditional child that renders to
 * nothing.
 */
function hasRenderableContent(child: JSXChild): boolean {
  if (child.type === "JSXText") return collapseJsxWhitespace(child.value) !== "";
  if (child.type === "JSXExpressionContainer")
    return child.expression.type !== "JSXEmptyExpression";
  return true;
}

function hasSpread(node: JSXElement): boolean {
  return node.openingElement.attributes.some((attr) => attr.type === "JSXSpreadAttribute");
}

/**
 * Is this child written into its parent's template? A spread element is not:
 * the runtime builds its start tag from the template's holes, so it is a
 * template of its own.
 */
function isInlineElement(node: JSXElement, ctx: TransformContext, foreign: boolean): boolean {
  return isEligibleElement(node, ctx, foreign) && !hasSpread(node);
}

/** Does an attribute after `dangerouslySetInnerHTML` run code, or replace it? */
function runsAfterTrustedHtml(attr: JSXAttributeItem): boolean {
  if (attr.type === "JSXSpreadAttribute") return true;
  if (attrName(attr) === "dangerouslySetInnerHTML") return true;
  const init = attr.value;
  if (init === null || init.type === "Literal") return false;
  if (init.type !== "JSXExpressionContainer") return true;
  return (
    init.expression.type !== "JSXEmptyExpression" && literalAttrValue(init.expression) === undefined
  );
}

function attrName(attr: JSXAttribute): string {
  if (attr.name.type === "JSXIdentifier") return attr.name.name;
  // JSXNamespacedName: both `namespace` and `name` are JSXIdentifier nodes, so
  // the local part is `attr.name.name.name`, not `attr.name.name` (which would
  // stringify to "[object Object]" and corrupt e.g. `xlink:href`).
  return `${attr.name.namespace.name}:${attr.name.name.name}`;
}

/**
 * One expression for a whole element, with no downstream JSX lowering. Kept per
 * element: a parent that drops one form for another asks again for its children,
 * and emitting them anew would double the work at every nesting level.
 */
function emitElementExpression(node: JSXElement, ctx: TransformContext): string {
  let text = ctx.elements.get(node);
  if (text === undefined) {
    text = isEligibleElement(node, ctx, false)
      ? transformElement(node, ctx)
      : transformCall(node, ctx);
    ctx.elements.set(node, text);
  }
  return text;
}

/** A literal attribute in a call. Deno joins its lines; the runtime gets it as written. */
function callString(value: string, ctx: TransformContext): string {
  const decoded = decodeJsxEntities(value);
  if (!ctx.compatibility) return JSON.stringify(decoded);
  return JSON.stringify(
    decoded
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .map((line) => line.trimStart())
      .join(" "),
  );
}

/** Deno's fallback contract: jsx(tag, props, explicitKey). Shared by both dialects. */
function transformCall(node: JSXElement, ctx: TransformContext): string {
  const planned = planComponentCall(node, ctx);
  if (planned !== null) return planned;
  const name = node.openingElement.name;
  const component =
    name.type === "JSXMemberExpression" ||
    (name.type === "JSXIdentifier" && /^[A-Z]/.test(name.name));
  const tag =
    name.type === "JSXIdentifier"
      ? component
        ? name.name
        : JSON.stringify(name.name)
      : name.type === "JSXNamespacedName"
        ? JSON.stringify(`${name.namespace.name}:${name.name.name}`)
        : ctx.source.slice(name.start, name.end);
  const props: string[] = [];
  let key: string | undefined;
  for (const attr of node.openingElement.attributes) {
    if (attr.type === "JSXSpreadAttribute") {
      props.push(`...(${processExpressionForJsx(attr.argument, ctx)})`);
      continue;
    }
    const rawName = attrName(attr);
    const prop =
      !ctx.compatibility || rawName === "dangerouslySetInnerHTML"
        ? rawName
        : component && attr.name.type === "JSXIdentifier"
          ? rawName
          : attrNameFor(rawName, ctx);
    const init = attr.value;
    let value: string;
    if (init === null) value = "true";
    else if (init.type === "Literal") value = callString(init.value, ctx);
    else if (init.type === "JSXExpressionContainer") {
      if (init.expression.type === "JSXEmptyExpression") continue;
      value = processExpressionForJsx(init.expression, ctx);
    } else {
      value = processExpressionForJsx(init as unknown as Expression, ctx);
    }
    // Bare key is an ordinary true prop. Only a valued attribute is lifted.
    // Moving the last expression after props also matches Deno's evaluation order.
    if (prop === "key" && init !== null) key = value;
    else props.push(`${JSON.stringify(prop)}: (${value})`);
  }
  const children =
    component && !ctx.compatibility
      ? componentChildren(node.children, ctx)
      : callChildren(node.children, ctx);
  if (children !== undefined) props.push(`children: (${children})`);
  ctx.used.add("jsx");
  return `jsx(${tag}, ${props.length ? `{ ${props.join(", ")} }` : "null"}${key === undefined ? "" : `, (${key})`})`;
}

/**
 * One expression that is the whole content. A bracket at its start is the
 * author's, and the parentheses keep it apart from a list written here, which
 * the parent of a fragment spreads.
 */
function loneExpression(expression: string): string {
  return expression.startsWith("[") ? `(${expression})` : expression;
}

/**
 * The `children` a component receives, as ordinary JSX passes them: one value
 * per child, in an array from two on, so a component may count or map them.
 */
function componentChildren(children: JSXChild[], ctx: TransformContext): string | undefined {
  const values: string[] = [];
  for (const child of children) {
    if (child.type === "JSXText") {
      const text = collapseJsxWhitespace(child.value);
      if (text !== "") values.push(JSON.stringify(decodeJsxEntities(text)));
    } else if (child.type === "JSXExpressionContainer") {
      if (child.expression.type !== "JSXEmptyExpression") {
        values.push(processExpressionForJsx(child.expression, ctx));
      }
    } else if (child.type === "JSXElement") {
      values.push(emitElementExpression(child, ctx));
    } else if (child.type === "JSXFragment") {
      // One value, whatever it holds, rendered where the component puts it.
      ctx.used.add("jsx");
      const inner = componentChildren(child.children, ctx);
      values.push(
        `jsx(${ctx.planPrefix}F, ${inner === undefined ? "null" : `{ children: (${inner}) }`})`,
      );
    } else {
      values.push(`...(${processExpressionForJsx(child.expression, ctx)})`);
    }
  }
  if (values.length === 0) return undefined;
  return values.length === 1 && !values[0]!.startsWith("...")
    ? values[0]
    : `[${values.join(", ")}]`;
}

/** Text, a literal or static markup: a child that runs nothing. */
function isStaticChild(child: JSXChild, ctx: TransformContext): boolean {
  if (child.type === "JSXText") return true;
  if (child.type === "JSXElement") {
    return ctx.statics.has(emitElementExpression(child, ctx));
  }
  return (
    child.type === "JSXExpressionContainer" &&
    (child.expression.type === "JSXEmptyExpression" ||
      literalAttrValue(child.expression) !== undefined)
  );
}

/**
 * A fragment in a call: an array, never its bare content. Even empty, it is a
 * written child, which replaces the children of a spread and conflicts with
 * `dangerouslySetInnerHTML`; Deno drops it.
 */
function fragmentCall(inner: string | undefined): string {
  return `[${inner ?? ""}]`;
}

/**
 * Deno's child grouping, the call contract of compatibility mode. Vincle mode
 * uses it for a host element only, where nothing reads the children but the
 * renderer, and without the bytes Deno changes: it trims a lone text and
 * escapes a literal that the runtime escapes again.
 */
function callChildren(children: JSXChild[], ctx: TransformContext): string | undefined {
  if (children.length === 0) return undefined;
  if (children.length === 1) {
    const child = children[0]!;
    if (child.type === "JSXText") {
      const text = collapseJsxWhitespace(child.value);
      if (ctx.compatibility) return JSON.stringify(decodeJsxEntities(text.trimEnd()));
      return text === "" ? undefined : JSON.stringify(decodeJsxEntities(text));
    }
    if (child.type === "JSXExpressionContainer") {
      return child.expression.type === "JSXEmptyExpression"
        ? undefined
        : loneExpression(processExpressionForJsx(child.expression, ctx));
    }
    if (child.type === "JSXElement") return emitElementExpression(child, ctx);
    if (child.type === "JSXFragment") {
      const inner = callChildren(child.children, ctx);
      return ctx.compatibility ? inner : fragmentCall(inner);
    }
    // Deno drops a spread child.
    return ctx.compatibility
      ? undefined
      : `[...(${processExpressionForJsx(child.expression, ctx)})]`;
  }
  let textCount = 0;
  let serializableCount = 0;
  const expressions: string[] = [];
  let text = "";
  const flush = () => {
    if (text) expressions.push(JSON.stringify(text));
    text = "";
  };
  for (const child of children) {
    if (child.type === "JSXText") {
      const value = decodeJsxEntities(collapseJsxWhitespace(child.value));
      if (value) textCount++;
      text += value;
    } else if (child.type === "JSXExpressionContainer") {
      const expr = child.expression;
      if (expr.type === "JSXEmptyExpression") continue;
      if (expr.type === "Literal" && typeof expr.value === "boolean") continue;
      if (
        expr.type === "Literal" &&
        (typeof expr.value === "number" || typeof expr.value === "string")
      ) {
        text +=
          typeof expr.value === "string" && ctx.compatibility
            ? escapeContent(expr.value)
            : String(expr.value);
      } else {
        flush();
        expressions.push(processExpressionForJsx(expr, ctx));
      }
    } else if (child.type === "JSXElement") {
      flush();
      if (isInlineElement(child, ctx, false)) serializableCount++;
      expressions.push(emitElementExpression(child, ctx));
    } else if (child.type === "JSXFragment") {
      flush();
      const inner = callChildren(child.children, ctx);
      if (!ctx.compatibility) expressions.push(fragmentCall(inner));
      else if (inner !== undefined)
        expressions.push(inner.startsWith("[") ? `...(${inner})` : inner);
    } else if (!ctx.compatibility) {
      flush();
      expressions.push(`...(${processExpressionForJsx(child.expression, ctx)})`);
    }
  }
  flush();
  if (serializableCount > 1 || (serializableCount === 1 && textCount > 0)) {
    const out = new TemplateBuilder();
    // The reference merges literal expressions before template emission.
    // Emit that normalized stream, not the original expression containers.
    const normalized = children.filter(
      (child) =>
        !(
          child.type === "JSXExpressionContainer" &&
          (child.expression.type === "JSXEmptyExpression" ||
            (child.expression.type === "Literal" && typeof child.expression.value === "boolean"))
        ),
    );
    for (const child of normalized) {
      if (
        child.type === "JSXExpressionContainer" &&
        child.expression.type === "Literal" &&
        (typeof child.expression.value === "string" || typeof child.expression.value === "number")
      ) {
        out.static(
          typeof child.expression.value === "string"
            ? escapeContent(child.expression.value)
            : String(child.expression.value),
        );
      } else emitChildren([child], out, ctx, undefined);
    }
    return out.build(ctx);
  }
  return expressions.length === 1 && !expressions[0]!.startsWith("...")
    ? loneExpression(expressions[0]!)
    : `[${expressions.join(", ")}]`;
}

function transformElement(node: JSXElement, ctx: TransformContext): string {
  const tag = (node.openingElement.name as JSXIdentifier).name;
  const out = new TemplateBuilder();

  emitOpening(tag, node.openingElement.attributes, out, ctx);
  // A void element that got here has no content: `isEligibleElement` declines
  // the ones that do, so there is nothing to skip and no closing tag to write.
  if (!isVoidElement(tag)) {
    emitChildren(
      node.children,
      out,
      ctx,
      rawtextTagOf(tag, false, ctx),
      ctx.compatibility,
      foreignAfter(tag, false),
    );
    if (rawtextTagOf(tag, false, ctx)) out.endRawText(ctx);
    out.static(`</${tag}>`);
  }

  return out.build(ctx);
}

/**
 * The tag name if `tag` is a rawtext element, else undefined. The transform only
 * reaches this for lowercase tags (`isEligibleElement`), so the name is a valid
 * key for the runtime's rawtext escape map as-is.
 */
function rawtextTagOf(tag: string, foreign: boolean, ctx: TransformContext): string | undefined {
  // Compatibility mode keeps Deno's bytes: the text as written, wherever it sits.
  return isRawtextTag(tag) && (ctx.compatibility || !foreign) ? tag : undefined;
}

function transformFragment(node: JSXFragment, ctx: TransformContext): string {
  const out = new TemplateBuilder();
  emitChildren(node.children, out, ctx, undefined);
  return out.build(ctx);
}

function emitOpening(
  tag: string,
  attrs: JSXAttributeItem[],
  out: TemplateBuilder,
  ctx: TransformContext,
  closingBracket = ">",
): void {
  out.static(`<${tag}`);

  const spreadPlan = planEnabled(ctx) && attrs.some((a) => a.type === "JSXSpreadAttribute");
  if (spreadPlan) {
    // The object `jsx()` would receive, so the order, the last value written
    // and what a spread copies stay the language's own.
    out.setSpreadTag(tag);
    const props: string[] = [];
    for (const attr of attrs) {
      if (attr.type === "JSXSpreadAttribute") {
        props.push(`...(${processExpressionForJsx(attr.argument, ctx)})`);
        continue;
      }
      const init = attr.value;
      let value: string;
      if (init === null) value = "true";
      else if (init.type === "Literal") value = JSON.stringify(decodeJsxEntities(init.value));
      else if (init.type !== "JSXExpressionContainer") {
        value = processExpressionForJsx(init as unknown as Expression, ctx);
      } else if (init.expression.type === "JSXEmptyExpression") continue;
      else value = processExpressionForJsx(init.expression, ctx);
      props.push(`${JSON.stringify(attrName(attr))}: (${value})`);
    }
    out.hole(`{ ${props.join(", ")} }`, false, "s");
    out.static(closingBracket);
    return;
  }

  // An animation with a target writes its values onto that target: the four
  // write attributes are URL lists whenever a target attribute is present,
  // whatever its value — the same rule `animationWritesUrls` applies.
  const resolvedLower = (attr: JSXAttribute): string => remapAttrName(attrName(attr)).toLowerCase();
  const animWrites =
    planEnabled(ctx) &&
    isAnimationTag(tag) &&
    attrs.some((a) => a.type === "JSXAttribute" && resolvedLower(a) === "attributename") &&
    attrs.some(
      (a) => a.type === "JSXAttribute" && ["values", "to", "from", "by"].includes(resolvedLower(a)),
    );

  const written = new Set<string>();
  for (const attr of attrs) {
    if (attr.type === "JSXAttribute") written.add(attrName(attr));
  }

  let trustedHtml: JSXAttribute | undefined;
  for (const attr of attrs) {
    if (attr.type === "JSXAttribute") {
      if (planEnabled(ctx) && attrName(attr) === "dangerouslySetInnerHTML") {
        trustedHtml = attr;
        continue;
      }
      // `<div className="a" class="b">`: the runtime's batch serializer skips an
      // alias whose HTML name is also written out, so the native one wins. Here
      // each attribute is emitted on its own, so both landed in the tag and the
      // *parser* picked: the first one, which is the opposite answer. Attribute
      // names are always static (a spread makes the element ineligible), so the
      // same rule applies at build time, with no runtime cost.
      const name = attrName(attr);
      const html = remapAttrName(name);
      if (html !== name && written.has(html)) continue;
      const planKind =
        animWrites && ["values", "to", "from", "by"].includes(resolvedLower(attr)) ? "u" : "a";
      emitAttribute(attr, out, ctx, planKind);
    } else {
      throw vincleError(
        "[vincle/precompile] internal invariant broken: a spread attribute reached emitOpening: " +
          "isEligibleElement should have rejected this element. This is a bug in vincle, not in your " +
          "code or configuration: report it.",
        ERR_PRECOMPILE_INTERNAL,
      );
    }
  }

  out.static(closingBracket);
  const html = trustedHtml && attrCallValue(trustedHtml, ctx);
  if (html) out.hole(html, false, "h");
}

/** Descriptor plans are a Vincle-dialect emission, detected at build time. */
function planEnabled(ctx: TransformContext): boolean {
  return !ctx.compatibility && ctx.helpers?.jsxPlan === true;
}

function rawTextPlanEnabled(ctx: TransformContext): boolean {
  return planEnabled(ctx) && ctx.helpers?.jsxRawText === true;
}

function mapEnabled(ctx: TransformContext): boolean {
  return !ctx.compatibility && ctx.helpers?.jsxMap === true;
}

function componentPlanEnabled(ctx: TransformContext): boolean {
  return planEnabled(ctx) && ctx.helpers?.jsxPlanComponent === true;
}

/**
 * How many times the module binds or assigns each name, at any depth. A name
 * counted once means its module-level declaration wherever it is read. With a
 * second binding or an assignment, the answer depends on where and when the
 * name is read, and only the running program has it.
 */
function countBindings(body: AnyNode[]): Map<string, number> {
  const counts = new Map<string, number>();
  const bind = (target: unknown): void => {
    const node = target as AnyNode | null | undefined;
    if (node?.type === "Identifier") {
      const name = node["name"] as string;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    } else if (node?.type === "ObjectPattern") {
      for (const property of node["properties"] as AnyNode[]) {
        bind(property.type === "Property" ? property["value"] : property);
      }
    } else if (node?.type === "ArrayPattern") {
      for (const element of node["elements"] as unknown[]) bind(element);
    } else if (node?.type === "AssignmentPattern") {
      bind(node["left"]);
    } else if (node?.type === "RestElement") {
      bind(node["argument"]);
    }
  };
  const visit = (node: AnyNode): boolean => {
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        bind(node["id"]);
        for (const param of node["params"] as unknown[]) bind(param);
        break;
      case "VariableDeclarator":
      case "ClassDeclaration":
      case "ClassExpression":
        bind(node["id"]);
        break;
      case "CatchClause":
        bind(node["param"]);
        break;
      case "AssignmentExpression":
      case "ForInStatement":
      case "ForOfStatement":
        bind(node["left"]);
    }
    walkChildren(node, visit);
    return false;
  };
  for (const statement of body) visit(statement);
  return counts;
}

/**
 * Collect module-level components that can be compiled to positional plan
 * functions: destructured props with simple bindings, and a body that is a
 * single JSX return, under a name the module binds once. Everything else keeps
 * the `jsx()` call, where the component receives its props object exactly as
 * written.
 */
export function analyzeComponentPlans(body: AnyNode[], ctx: TransformContext): void {
  if (!componentPlanEnabled(ctx)) return;
  const bindings = countBindings(body);
  const consider = (name: string, fn: AnyNode): void => {
    if (!/^[A-Z]/.test(name) || bindings.get(name) !== 1) return;
    const params = fn["params"] as AnyNode[] | undefined;
    if (!params || params.length > 1) return;
    const props: { key: string; paramText: string }[] = [];
    if (params.length === 1) {
      const param = params[0] as AnyNode;
      if (param.type !== "ObjectPattern") return;
      const properties = param["properties"] as AnyNode[] | undefined;
      if (!properties) return;
      const seen = new Set<string>();
      for (const property of properties) {
        if (property.type !== "Property" || property["computed"] === true) return;
        const keyNode = property["key"] as AnyNode;
        const key =
          keyNode.type === "Identifier"
            ? (keyNode["name"] as string)
            : keyNode.type === "Literal"
              ? String(keyNode["value"])
              : null;
        if (key === null || seen.has(key)) return;
        seen.add(key);
        const value = property["value"] as AnyNode;
        if (value.type === "Identifier") {
          props.push({ key, paramText: value["name"] as string });
        } else if (
          value.type === "AssignmentPattern" &&
          (value["left"] as AnyNode).type === "Identifier" &&
          !hasJsx(value)
        ) {
          props.push({ key, paramText: ctx.source.slice(value.start, value.end) });
        } else {
          return;
        }
      }
    }
    const fnBody = fn["body"] as AnyNode | undefined;
    if (!fnBody) return;
    let returned: AnyNode | undefined;
    if (fnBody.type === "JSXElement" || fnBody.type === "JSXFragment") {
      returned = fnBody;
    } else if (fnBody.type === "BlockStatement") {
      const statements = fnBody["body"] as AnyNode[] | undefined;
      if (statements?.length === 1 && statements[0]?.type === "ReturnStatement") {
        const argument = statements[0]["argument"] as AnyNode | undefined;
        if (argument?.type === "JSXElement" || argument?.type === "JSXFragment") {
          returned = argument;
        }
      }
    }
    if (!returned) return;
    const bodyText =
      returned.type === "JSXFragment"
        ? transformFragment(returned as unknown as JSXFragment, ctx)
        : emitElementExpression(returned as unknown as JSXElement, ctx);
    ctx.componentPlans.set(name, {
      name,
      planName: `${ctx.planPrefix}C${ctx.componentPlans.size}`,
      props,
      body: returned,
      isAsync: fn["async"] === true,
      staticText: ctx.statics.get(bodyText),
    });
  };

  for (const stmt of body) {
    const node =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
        ? (stmt["declaration"] as AnyNode | undefined)
        : stmt;
    if (!node) continue;
    if (node.type === "FunctionDeclaration") {
      const id = node["id"] as AnyNode | undefined;
      if (id?.type === "Identifier") consider(id["name"] as string, node);
    } else if (node.type === "VariableDeclaration") {
      const declarations = node["declarations"] as AnyNode[] | undefined;
      for (const declaration of declarations ?? []) {
        const id = declaration["id"] as AnyNode | undefined;
        const init = declaration["init"] as AnyNode | undefined;
        if (
          id?.type === "Identifier" &&
          (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")
        ) {
          consider(id["name"] as string, init);
        }
      }
    }
  }
}

/** The plan function declarations for the analyzed components. */
export function componentPlanDeclarations(ctx: TransformContext): string[] {
  if (!componentPlanEnabled(ctx)) return [];
  return [...ctx.componentPlans.values()].map((record) => {
    const params = record.props.map((prop) => prop.paramText).join(", ");
    const body = processExpressionForJsx(record.body as unknown as Expression, ctx);
    return `${record.isAsync ? "async " : ""}function ${record.planName}(${params}) { return ${body}; }`;
  });
}

/** The value text of one attribute in a `jsx()` call, or null to skip it. */
function attrCallValue(attr: JSXAttribute, ctx: TransformContext): string | null {
  const init = attr.value;
  if (init === null) return "true";
  if (init.type === "Literal") return callString(init.value, ctx);
  if (init.type === "JSXExpressionContainer") {
    if (init.expression.type === "JSXEmptyExpression") return null;
    return processExpressionForJsx(init.expression, ctx);
  }
  return processExpressionForJsx(init as unknown as Expression, ctx);
}

/**
 * A usage of a plan-compiled local component, or null to keep `jsx()`.
 * Usages stay on the call path when a prop is spread, unknown to the
 * destructuring, or written out of destructured order: the plan call
 * evaluates its arguments positionally, and reordering side-effectful prop
 * expressions would change the program.
 */
function planComponentCall(node: JSXElement, ctx: TransformContext): string | null {
  if (!componentPlanEnabled(ctx)) return null;
  const name = node.openingElement.name;
  if (name.type !== "JSXIdentifier") return null;
  const record = ctx.componentPlans.get(name.name);
  if (!record) return null;
  if (record.staticText !== undefined) {
    const staticUsage =
      node.openingElement.attributes.every(
        (attr) =>
          attr.type === "JSXAttribute" &&
          (attr.value === null ||
            attr.value.type === "Literal" ||
            (attr.value.type === "JSXExpressionContainer" &&
              (attr.value.expression.type === "JSXEmptyExpression" ||
                literalAttrValue(attr.value.expression) !== undefined))),
      ) && node.children.every((child) => isStaticChild(child, ctx));
    if (staticUsage) {
      const out = new TemplateBuilder();
      out.static(record.staticText);
      return out.build(ctx);
    }
  }
  const propIndex = new Map(record.props.map((prop, index) => [prop.key, index]));
  const args: string[] = record.props.map(() => "undefined");
  let lastIndex = -1;
  let keyExpr: string | undefined;
  for (const attr of node.openingElement.attributes) {
    if (attr.type === "JSXSpreadAttribute") return null;
    const rawName = attrName(attr);
    const value = attrCallValue(attr, ctx);
    if (value === null) continue;
    if (rawName === "key" && attr.value !== null) {
      keyExpr = value;
      continue;
    }
    const index = propIndex.get(rawName);
    if (index === undefined || index < lastIndex) return null;
    lastIndex = index;
    args[index] = `(${value})`;
  }
  const children = componentChildren(node.children, ctx);
  if (children !== undefined) {
    const index = propIndex.get("children");
    if (index === undefined || index !== record.props.length - 1) return null;
    args[index] = `(${children})`;
  }
  if (keyExpr !== undefined) args.push(`(${keyExpr})`);
  ctx.used.add("jsxPlanComponent");
  return `jsxPlanComponent(${record.planName}, ${JSON.stringify(record.name)}, [${args.join(", ")}])`;
}

/**
 * The `.map()` shape worth fusing: one callback whose body is JSX (an
 * expression body, or a block returning JSX once). Anything else keeps the
 * ordinary array rendering, where the callback's own control flow stays
 * exactly as written.
 */
function mapFusion(inner: Expression): { source: Expression; callback: Expression } | null {
  const call = inner as unknown as AnyNode;
  if (call.type !== "CallExpression") return null;
  const callee = call["callee"] as AnyNode | undefined;
  if (!callee || callee.type !== "MemberExpression" || callee["computed"] === true) return null;
  const property = callee["property"] as AnyNode | undefined;
  if (!property || property.type !== "Identifier" || property["name"] !== "map") return null;
  const args = call["arguments"] as AnyNode[] | undefined;
  if (!args || args.length !== 1) return null;
  const callback = args[0] as AnyNode;
  if (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression") {
    return null;
  }
  const body = callback["body"] as AnyNode | undefined;
  if (!body) return null;
  if (body.type === "JSXElement" || body.type === "JSXFragment") {
    return {
      source: callee["object"] as Expression,
      callback: callback as unknown as Expression,
    };
  }
  if (body.type === "BlockStatement") {
    const statements = body["body"] as AnyNode[] | undefined;
    if (statements?.length === 1 && statements[0]?.type === "ReturnStatement") {
      const returned = statements[0]["argument"] as AnyNode | undefined;
      if (returned?.type === "JSXElement" || returned?.type === "JSXFragment") {
        return {
          source: callee["object"] as Expression,
          callback: callback as unknown as Expression,
        };
      }
    }
  }
  return null;
}

/** The static text of a literal child expression, or null when not literal. */
function literalText(expr: Expression): string | null {
  const node = expr as unknown as AnyNode;
  if (node.type === "Literal") {
    const value = node["value"];
    if (typeof value === "string" || typeof value === "number") return String(value);
    if (value === null || typeof value === "boolean") return "";
    return null;
  }
  if (node.type === "TemplateLiteral") {
    const expressions = node["expressions"] as AnyNode[] | undefined;
    const quasis = node["quasis"] as AnyNode[] | undefined;
    if (expressions?.length === 0 && quasis?.length === 1) {
      const cooked = (quasis[0]?.["value"] as { cooked?: unknown } | undefined)?.cooked;
      return typeof cooked === "string" ? cooked : null;
    }
    return null;
  }
  if (node.type === "UnaryExpression" && (node["operator"] === "-" || node["operator"] === "+")) {
    const argument = node["argument"] as AnyNode;
    if (argument.type === "Literal" && typeof argument["value"] === "number") {
      return String(node["operator"] === "-" ? -argument["value"] : argument["value"]);
    }
  }
  if (node.type === "Identifier" && node["name"] === "undefined") return "";
  return null;
}

/** A literal attribute value, or undefined when the expression is not literal. */
function literalAttrValue(expr: Expression): string | number | boolean | null | undefined {
  const node = expr as unknown as AnyNode;
  if (node.type === "Literal") {
    const value = node["value"];
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      return value;
    }
    return undefined;
  }
  if (node.type === "TemplateLiteral") {
    const text = literalText(expr);
    return text === null ? undefined : text;
  }
  if (node.type === "UnaryExpression" && (node["operator"] === "-" || node["operator"] === "+")) {
    const argument = node["argument"] as AnyNode;
    if (argument.type === "Literal" && typeof argument["value"] === "number") {
      return node["operator"] === "-" ? -argument["value"] : argument["value"];
    }
  }
  return undefined;
}

/** Fold a class entry only when its string contribution is known. */
function classItemText(expr: Expression, ctx: TransformContext, out: string[]): boolean {
  const node = expr as unknown as AnyNode;
  // The runtime accepts only non-empty strings from a flat array. Leave
  // nested arrays to it so their expressions are still evaluated in order.
  if (node.type === "ArrayExpression") return false;
  const literal = literalAttrValue(expr);
  if (literal !== undefined) {
    if (typeof literal === "string") out.push(JSON.stringify(literal));
    return true;
  }
  if (node.type === "ConditionalExpression") {
    const consequent = literalAttrValue(node["consequent"] as Expression);
    const alternate = literalAttrValue(node["alternate"] as Expression);
    if (consequent === undefined || alternate === undefined) return false;
    const test = processExpressionForJsx(node["test"] as Expression, ctx);
    out.push(
      `(${test}) ? ${JSON.stringify(typeof consequent === "string" ? consequent : "")} : ${JSON.stringify(typeof alternate === "string" ? alternate : "")}`,
    );
    return true;
  }
  if (node.type === "LogicalExpression" && node["operator"] === "&&") {
    const right = literalAttrValue(node["right"] as Expression);
    if (right === undefined) return false;
    const left = processExpressionForJsx(node["left"] as Expression, ctx);
    out.push(`(${left}) ? ${JSON.stringify(typeof right === "string" ? right : "")} : ""`);
    return true;
  }
  return false;
}

function foldClassArray(expr: AnyNode, ctx: TransformContext): string | null {
  const elements = expr["elements"] as (AnyNode | null)[];
  const items: string[] = [];
  for (const element of elements) {
    if (element !== null && !classItemText(element as unknown as Expression, ctx, items))
      return null;
  }
  // No name left is no attribute, as the runtime reads an empty array.
  return `[${items.join(", ")}].filter(Boolean).join(" ") || null`;
}

function emitAttribute(
  attr: JSXAttribute,
  out: TemplateBuilder,
  ctx: TransformContext,
  planKind: "a" | "u" = "a",
): void {
  const rawName = attrName(attr);
  const init = attr.value;

  // An animation's URL-list attribute: even a literal must be judged as a
  // URL list at render, so it stays a plan hole instead of inlining.
  if (planKind === "u" && planEnabled(ctx)) {
    const htmlName = attrNameFor(rawName, ctx);
    if (init === null) out.hole("true", false, "u", htmlName);
    else if (init.type === "Literal") {
      out.hole(JSON.stringify(decodeJsxEntities(init.value)), false, "u", htmlName);
    } else if (
      init.type === "JSXExpressionContainer" &&
      init.expression.type !== "JSXEmptyExpression"
    ) {
      out.hole(processExpressionForJsx(init.expression, ctx), false, "u", htmlName);
    }
    return;
  }

  // key/ref/defaultValue: routed to the runtime even when static, matching
  // Deno's precompile for key/ref (verified against 2.9.2): the runtime's own
  // policy (vincle drops all three — `defaultValue` is a React-only prop, not
  // an HTML attribute) decides the output, so the transform never duplicates
  // the drop-list. Inlined here, a static `defaultValue="1"` would reach the
  // page as `defaultvalue="1"`.
  if (
    (rawName === "key" || rawName === "ref" || rawName === "defaultValue") &&
    (init === null || init.type === "Literal")
  ) {
    const valueText = init === null ? "true" : JSON.stringify(decodeJsxEntities(init.value));
    if (planEnabled(ctx)) {
      out.hole(valueText, false, "a", rawName);
      return;
    }
    ctx.used.add("jsxAttr");
    out.static(" ");
    out.hole(`jsxAttr(${JSON.stringify(rawName)}, ${valueText})`);
    return;
  }

  // Boolean attribute (no value): <input disabled />, <input readOnly />.
  if (init === null) {
    emitStaticAttr(rawName, true, out, ctx);
    return;
  }

  // Static string literal: class="x", title="hi".
  if (init.type === "Literal") {
    emitStaticAttr(rawName, decodeJsxEntities(init.value), out, ctx);
    return;
  }

  // Dynamic value: always handled by the runtime (name remapping, sanitizing,
  // drop-if-unsafe). The separating space goes in the static text, which is the
  // contract every precompile transform is written against: `jsxAttr` returns
  // `name="value"` bare. A runtime that drops the attribute is left with that
  // space; `@vincle/core` takes it back in `jsxTemplate`, where the tag is
  // being assembled and the space can be recognised as a separator.
  if (init.type === "JSXExpressionContainer") {
    const expr = init.expression;
    if (expr.type !== "JSXEmptyExpression") {
      const htmlName = attrNameFor(rawName, ctx);
      if (planEnabled(ctx) && ctx.helpers) {
        const literal = literalAttrValue(expr);
        if (literal !== undefined) {
          const fragment = ctx.helpers.jsxAttr(htmlName, literal as string | true);
          if (fragment) out.static(` ${fragment}`);
          return;
        }
        const exprNode = expr as unknown as AnyNode;
        if (exprNode.type === "ConditionalExpression") {
          const consequent = literalAttrValue(exprNode["consequent"] as Expression);
          const alternate = literalAttrValue(exprNode["alternate"] as Expression);
          if (consequent !== undefined && alternate !== undefined) {
            const fragmentOf = (value: string | number | boolean | null): string => {
              const fragment = ctx.helpers!.jsxAttr(htmlName, value as string | true);
              return fragment ? ` ${fragment}` : "";
            };
            const test = processExpressionForJsx(exprNode["test"] as Expression, ctx);
            out.hole(
              `(${test}) ? ${JSON.stringify(fragmentOf(consequent))} : ${JSON.stringify(fragmentOf(alternate))}`,
              false,
              "r",
            );
            return;
          }
        }
        if (htmlName === "class" && exprNode.type === "ArrayExpression") {
          const folded = foldClassArray(exprNode, ctx);
          if (folded !== null) {
            out.hole(folded, false, "a", htmlName);
            return;
          }
        }
        if (htmlName === "style" && exprNode.type === "ObjectExpression") {
          const properties = exprNode["properties"] as AnyNode[] | undefined;
          const record: Record<string, unknown> = {};
          let staticStyle = properties !== undefined;
          for (const property of properties ?? []) {
            if (property.type !== "Property" || property["computed"] === true) {
              staticStyle = false;
              break;
            }
            const keyNode = property["key"] as AnyNode;
            const key =
              keyNode.type === "Identifier"
                ? (keyNode["name"] as string)
                : keyNode.type === "Literal"
                  ? String(keyNode["value"])
                  : null;
            const value = literalAttrValue(property["value"] as Expression);
            if (key === null || value === undefined) {
              staticStyle = false;
              break;
            }
            record[key] = value;
          }
          if (staticStyle) {
            const fragment = ctx.helpers.jsxAttr("style", record as unknown as string);
            if (fragment) out.static(` ${fragment}`);
            return;
          }
        }
      }
      const exprText = processExpressionForJsx(expr, ctx);
      if (planEnabled(ctx)) {
        // No separator in the static text: the plan's attr fragment carries
        // its own, and an absent attribute leaves nothing to take back.
        out.hole(exprText, false, planKind, htmlName);
        return;
      }
      out.static(" ");
      if (ctx.compatibility && COMPAT_INLINED_BOOLEAN_ATTRS.has(htmlName)) {
        out.hole(`(${exprText}) ? ${JSON.stringify(htmlName)} : ""`);
        return;
      }
      ctx.used.add("jsxAttr");
      out.hole(`jsxAttr(${JSON.stringify(htmlName)}, ${exprText})`);
      return;
    }
    out.static(` ${attrNameFor(rawName, ctx)}=""`);
  }
}

/**
 * Emit a statically-known attribute (a boolean flag or a string literal).
 *
 * Vincle mode (default, `ctx.helpers` present): the value is run through
 * the runtime's own `jsxAttr` at build time and the serialized result is
 * inlined, so the same URL/CSS/name handling the runtime applies to dynamic
 * values also applies to static ones (`href="javascript:…"` →
 * `href="#blocked"`, unsafe `style` dropped, …), while the output stays fully
 * static.
 *
 * Compatibility mode (`ctx.helpers` is null): static attributes are
 * trusted and inlined. The name is remapped to its HTML form (`className` →
 * `class`, `tabIndex` → `tabindex`): `resolveAttrName` falls back to
 * lowercasing, which covers event-handler names (`onClick` → `onclick`), and
 * the value is HTML-escaped. No value sanitization is applied: only the
 * runtime handles that for *dynamic* values, which always go through `jsxAttr`.
 * This matches Deno's own precompile output.
 */
function emitStaticAttr(
  rawName: string,
  value: string | true,
  out: TemplateBuilder,
  ctx: TransformContext,
): void {
  if (ctx.helpers) {
    // The HTML name, not the authored one: remapping belongs to the transform,
    // which is where Deno does it, and a runtime's `jsxAttr` need not. Preact's
    // does not: it remaps when rendering a VNode, so a precompiled
    // `className="box"` reached the page as `className="box"` and styled
    // nothing. Idempotent for a runtime that remaps too, `@vincle/core`
    // included.
    const text = ctx.helpers.jsxAttr(attrNameFor(rawName, ctx), value);
    if (text) out.static(` ${text}`);
    return;
  }

  const name = attrNameFor(rawName, ctx);

  if (value === true) {
    out.static(` ${name}`);
  } else {
    out.static(` ${name}="${escapeAttr(value)}"`);
  }
}

const RE_TRAILING_SPACE = /\s+$/;

/**
 * The two names Deno's table resolves differently, compatibility only,
 * measured against 2.9.2 and 2.9.6.
 *
 * `xlinkHref` → `href` reflects SVG2 replacing `xlink:href`; both
 * forms still work in a browser. `xmlnsXlink` → `xmlnsxlink` is its default lowercasing
 * with no table entry, and that one is not an attribute at all: the namespace
 * declaration it was meant to be is `xmlns:xlink`. Reproducing both is what
 * opting into its output means.
 */
const COMPAT_NAME_OVERRIDES = new Map([
  ["xlink:href", "href"],
  ["xmlns:xlink", "xmlnsxlink"],
]);

/** The HTML name this attribute gets, per the mode's table. */
function attrNameFor(rawName: string, ctx: TransformContext): string {
  const name = remapAttrName(rawName);
  return ctx.compatibility ? (COMPAT_NAME_OVERRIDES.get(name) ?? name) : name;
}

/**
 * The attributes Deno's precompile inlines as `expr ? "name" : ""` instead of
 * calling `jsxAttr`: measured against 2.9.2 and 2.9.6, in HTML-name form.
 *
 * Its own defects come with it, which is why this is compatibility-only: the
 * value of a non-boolean value is dropped (`readOnly={"x"}` renders `readonly`,
 * not `readonly="x"`), and `""` counts as absent where Preact's dynamic path
 * emits the attribute. `hidden`, `draggable`, `contentEditable` and
 * `spellCheck` are *not* in it: Deno routes those through `jsxAttr`, since
 * they take a value.
 */
const COMPAT_INLINED_BOOLEAN_ATTRS = new Set([
  "allowfullscreen",
  "async",
  "autofocus",
  "autoplay",
  "checked",
  "controls",
  "default",
  "defer",
  "disabled",
  "formnovalidate",
  "inert",
  "ismap",
  "loop",
  "multiple",
  "muted",
  "novalidate",
  "open",
  "playsinline",
  "readonly",
  "required",
  "reversed",
  "selected",
]);

/**
 * `trimTrailingText`: right-trim the text that ends this element, the way
 * Deno's precompile does: `<span>a </span>` becomes `<span>a</span>`.
 *
 * Only in compatibility mode, and it is not a formatting detail: the space is
 * one an HTML parser renders, so `<span>a </span><span>b</span>` reads "ab"
 * there. Deno's own `jsx: "react-jsx"` keeps it, and so does vincle mode
 * here, which follows the JSX rule the runtime path also applies.
 *
 * Only a text node in last position triggers it. A trailing element, an
 * expression or a fragment does not: measured against Deno 2.9.2 and 2.9.6.
 */
function emitChildren(
  children: JSXChild[],
  out: TemplateBuilder,
  ctx: TransformContext,
  rawtextTag: string | undefined,
  trimTrailingText = false,
  foreign = false,
): void {
  const last = children[children.length - 1];
  const rawPlan = rawtextTag !== undefined && rawTextPlanEnabled(ctx);
  if (rawPlan) out.beginRawText(rawtextTag);
  for (const child of children) {
    if (child.type === "JSXText") {
      // Mirrors what the dynamic path does at runtime, so precompiled output
      // is byte-identical. `TemplateBuilder.static` handles the
      // template-literal metacharacters (backtick, `${`, `\`) for all branches.
      const collapsed =
        trimTrailingText && child === last
          ? collapseJsxWhitespace(child.value).replace(RE_TRAILING_SPACE, "")
          : collapseJsxWhitespace(child.value);
      if (rawtextTag && ctx.compatibility) {
        // Compatibility mode: entities stay verbatim, matching Deno's own precompile,
        // an HTML parser never decodes entities inside rawtext anyway.
        out.static(collapsed);
      } else if (rawtextTag) {
        // Vincle mode: decode then re-escape with escapeRawTagContent, which
        // also guards the closing tag: jsxEscape doesn't handle rawtext. A
        // rawtext plan defers that choice to render time instead.
        const decoded = decodeJsxEntities(collapsed);
        if (rawPlan) out.rawTextStatic(decoded);
        else out.static(escapeRawTagContent(decoded, rawtextTag));
      } else {
        // Non-rawtext: decode, then the runtime's own jsxEscape when available
        // (byte-identical to it), else Vincle's escapeContent as fallback.
        const decoded = decodeJsxEntities(collapsed);
        const escaped = ctx.helpers ? ctx.helpers.jsxEscape(decoded) : escapeContent(decoded);
        out.static(escaped);
      }
    } else if (child.type === "JSXExpressionContainer") {
      if (child.expression.type !== "JSXEmptyExpression") {
        const inner = child.expression;
        if (rawPlan) {
          out.rawTextHole(processExpressionForJsx(inner, ctx));
          continue;
        }
        if (planEnabled(ctx)) {
          const literal = literalText(inner);
          if (literal !== null) {
            out.static(escapeContent(literal));
            continue;
          }
          const innerNode = inner as unknown as AnyNode;
          if (innerNode.type === "ConditionalExpression") {
            const consequent = literalText(innerNode["consequent"] as Expression);
            const alternate = literalText(innerNode["alternate"] as Expression);
            if (consequent !== null && alternate !== null) {
              const test = processExpressionForJsx(innerNode["test"] as Expression, ctx);
              out.hole(
                `(${test}) ? ${JSON.stringify(escapeContent(consequent))} : ${JSON.stringify(escapeContent(alternate))}`,
                false,
                "r",
              );
              continue;
            }
          }
        }
        const fused = mapEnabled(ctx) ? mapFusion(inner) : null;
        if (fused) {
          ctx.used.add("jsxMap");
          const sourceText = processExpressionForJsx(fused.source, ctx);
          const callbackText = processExpressionForJsx(fused.callback, ctx);
          out.hole(`jsxMap(${sourceText}, ${callbackText})`, true, "t");
          continue;
        }
        const exprText = processExpressionForJsx(inner, ctx);
        // A JS template literal always evaluates to a string. It cannot
        // contain a VNode that needs rendering under a later Provider.
        const scalar = inner.type === "TemplateLiteral";
        if (planEnabled(ctx)) {
          out.hole(exprText, !scalar, "t");
        } else {
          out.hole(
            ctx.compatibility || scalar ? escapeCall(exprText, ctx, scalar) : exprText,
            !scalar,
          );
        }
      }
    } else if (child.type === "JSXElement") {
      if (rawPlan) {
        out.rawTextHole(processExpressionForJsx(child as unknown as Expression, ctx));
      } else if (isInlineElement(child, ctx, foreign)) {
        const tag = (child.openingElement.name as JSXIdentifier).name;
        emitOpening(tag, child.openingElement.attributes, out, ctx);
        if (!isVoidElement(tag)) {
          emitChildren(
            child.children,
            out,
            ctx,
            rawtextTagOf(tag, foreign, ctx),
            ctx.compatibility,
            foreignAfter(tag, foreign),
          );
          if (rawtextTagOf(tag, foreign, ctx)) out.endRawText(ctx);
          out.static(`</${tag}>`);
        }
      } else {
        // Component / spread / dangerouslySetInnerHTML element: direct jsx call, passed to `jsxTemplate` WITHOUT `jsxEscape`: the
        // Deno/Preact precompile contract. `jsx()` returns a VNode, which is not
        // a value to escape: it is markup to render, and `jsxTemplate` renders
        // it through the tree walk. Wrapping it here would double-handle it
        // (jsxEscape lets VNodes through, but the call is pure overhead).
        const replaced = processExpressionForJsx(child as unknown as Expression, ctx);
        out.hole(replaced, true, "d");
      }
    } else if (child.type === "JSXFragment") {
      emitChildren(child.children, out, ctx, rawtextTag, false, foreign);
    } else if (child.type === "JSXSpreadChild") {
      const exprText = `[...(${processExpressionForJsx(child.expression, ctx)})]`;
      if (rawPlan) out.rawTextHole(exprText);
      else if (planEnabled(ctx)) out.hole(exprText, true, "d");
      else out.hole(escapeCall(exprText, ctx), true);
    }
  }
}

/**
 * The runtime call for a dynamic hole.
 *
 * `jsxEscape` is the only escaper the precompile contract has, and it escapes
 * for HTML, which inside `<script>`/`<style>` produces entities the parser will
 * never decode. There is no rawtext hole to serve here, though:
 * `isEligibleElement` declines a rawtext element that has one, so the element
 * reaches this file's output as a jsx call and its content is the runtime's business.
 */
function escapeCall(exprText: string, ctx: TransformContext, scalar = false): string {
  const helper = ctx.compatibility || scalar ? "jsxEscape" : "jsxEscapeDeferred";
  ctx.used.add(helper);
  return `${helper}(${exprText})`;
}

function processExpressionForJsx(expr: Expression, ctx: TransformContext): string {
  const text = ctx.source.slice(expr.start, expr.end);
  return replaceNestedJsx(expr, text, ctx);
}

function replaceNestedJsx(node: Expression, text: string, ctx: TransformContext): string {
  const nested: Replacement[] = [];
  collectNode(node as unknown as AnyNode, ctx, nested);
  if (nested.length === 0) return text;

  // Spans retain original source offsets. Apply disjoint edits right to left
  // so earlier replacements cannot shift the offsets of later ones.
  let result = text;
  for (let i = nested.length - 1; i >= 0; i--) {
    const n = nested[i];
    if (!n) continue;
    const localStart = n.start - node.start;
    const localEnd = n.end - node.start;
    result = result.slice(0, localStart) + n.text + result.slice(localEnd);
  }
  return result;
}
