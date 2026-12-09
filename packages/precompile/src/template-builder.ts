import type { TransformContext } from "./types.js";

/**
 * The template being written: the static slices, and the runtime expressions
 * that separate them.
 *
 * Vocabulary map, one per layer: in tagged-template emission these slices
 * become the runtime's `templates` and the expressions its `values`
 * (`jsxTemplate(templates, ...values)`); in plan emission they become a
 * `jsxPlanDef`'s parts and the plan function's arguments. A `hole` here is
 * one expression slot, while a `chunk` elsewhere is a stream piece
 * (`render.ts`), never a template slot.
 *
 * Hole kinds, for plan emission: `a` attribute (the runtime serializes it
 * from metadata resolved once, separator included), `u` an animation's
 * URL-list attribute, `h` trusted HTML (`dangerouslySetInnerHTML`), `s` a
 * spread entry in a spread plan's start tag, `t` text/child expression, `d`
 * deferred child (a component call or spread child, rendered under the
 * eventual Provider). Tagged-template emission ignores kinds.
 *
 * `parts.length === exprs.length + 1` is enforced here and nowhere else: the
 * emit helpers append through `static` and `hole`, so no caller can leave the
 * two out of step. Parts are stored raw; template-literal escaping happens
 * only when a tagged template is actually emitted.
 */
export class TemplateBuilder {
  #parts: string[] = [""];
  #exprs: string[] = [];
  #kinds: string[] = [];
  #attrs: (string | null)[] = [];
  #deferred = false;
  #spreadTag: string | null = null;
  #rawTag: string | null = null;
  #rawSegments: string[] = [];
  #rawExprs: string[] = [];

  /** Append text to the current slice. */
  static(str: string): void {
    this.#parts[this.#parts.length - 1] = (this.#parts[this.#parts.length - 1] ?? "") + str;
  }

  /** Close the current slice with a runtime expression, and open the next. */
  hole(
    expr: string,
    deferred = false,
    kind: "a" | "u" | "h" | "s" | "r" | "t" | "d" = "t",
    attrName?: string,
  ): void {
    this.#exprs.push(expr);
    this.#kinds.push(kind);
    this.#attrs.push(kind === "a" || kind === "u" ? (attrName ?? "") : null);
    this.#parts.push("");
    this.#deferred ||= deferred;
  }

  /** Mark this template as a spread plan: the runtime builds the start tag. */
  setSpreadTag(tag: string): void {
    this.#spreadTag = tag;
  }

  /** Begin collecting rawtext content for `jsxRawText`. */
  beginRawText(tag: string): void {
    if (this.#rawTag !== null) return;
    this.#rawTag = tag;
    this.#rawSegments = [""];
    this.#rawExprs = [];
  }

  rawTextStatic(text: string): void {
    this.#rawSegments[this.#rawSegments.length - 1] =
      (this.#rawSegments[this.#rawSegments.length - 1] ?? "") + text;
  }

  rawTextHole(expr: string): void {
    this.#rawExprs.push(expr);
    this.#rawSegments.push("");
  }

  /** Close the rawtext collection into one deferred hole. */
  endRawText(ctx: TransformContext): void {
    if (this.#rawTag === null) return;
    if (this.#rawExprs.length === 0 && this.#rawSegments.join("") === "") {
      this.#rawTag = null;
      this.#rawSegments = [];
      return;
    }
    ctx.used.add("jsxRawText");
    const args = [
      JSON.stringify(this.#rawTag),
      JSON.stringify(this.#rawSegments),
      ...this.#rawExprs,
    ];
    this.#rawTag = null;
    this.#rawSegments = [];
    this.#rawExprs = [];
    this.hole(`jsxRawText(${args.join(", ")})`, true, "d");
  }

  build(ctx: TransformContext): string {
    if (this.#exprs.length === 0) {
      // No holes: the whole template is one compile-time string. A runtime
      // that exports `jsxStatic` gets it folded once per call site instead of
      // once per render; anything else (compatibility mode, an older runtime
      // that declares the dialect without the helper) keeps `jsxTemplate`.
      const helper = !ctx.compatibility && this.#deferred ? "jsxTemplateDeferred" : "jsxTemplate";
      const staticHelper = ctx.helpers?.jsxStatic === true ? "jsxStatic" : helper;
      ctx.used.add(staticHelper);
      return `${staticHelper}\`${escapeForTemplate(this.#parts[0] ?? "")}\``;
    }

    if (!ctx.compatibility && ctx.helpers?.jsxPlan === true) {
      ctx.used.add("jsxPlanDef");
      const kinds = this.#kinds.join("");
      const attrs = this.#attrs.filter((name): name is string => name !== null);
      const key = JSON.stringify([this.#parts, kinds, attrs, this.#spreadTag]);
      let plan = ctx.plans.find(
        (candidate) =>
          JSON.stringify([
            candidate.parts,
            candidate.kinds,
            candidate.attrs,
            candidate.spreadTag,
          ]) === key,
      );
      if (!plan) {
        plan = {
          name: `${ctx.planPrefix}${ctx.plans.length}`,
          parts: [...this.#parts],
          kinds,
          attrs,
          spreadTag: this.#spreadTag,
        };
        ctx.plans.push(plan);
      }
      return `${plan.name}(${this.#exprs.join(", ")})`;
    }

    // Deferred holes render under the eventual Provider context; compatibility
    // mode keeps the reference runtime contract even when holes are deferred.
    const helper = !ctx.compatibility && this.#deferred ? "jsxTemplateDeferred" : "jsxTemplate";
    ctx.used.add(helper);

    let result = `${helper}\`${escapeForTemplate(this.#parts[0] ?? "")}`;
    for (let i = 0; i < this.#exprs.length; i++) {
      result += `\${${this.#exprs[i] ?? ""}}${escapeForTemplate(this.#parts[i + 1] ?? "")}`;
    }
    result += "`";
    return result;
  }
}

/**
 * Escape what has special meaning inside a template-literal slice: `` ` ``,
 * `\`, and `${`. Left as-is, a backtick or `${` coming from static JSX text or
 * an attribute value breaks codegen, or injects an arbitrary interpolation into
 * the generated template.
 */
function escapeForTemplate(str: string): string {
  return str.replace(/[\\`]/g, "\\$&").replace(/\$\{/g, "\\${");
}
