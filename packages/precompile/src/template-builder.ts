import type { PlanDefRecord, TransformContext } from "./types.js";

/**
 * The widest plan emitted as a generated positional function. Each hole adds
 * roughly 120 bytes of straight-line body; past sixteen the descriptor's
 * loop amortizes better than a multi-kilobyte function the engine is
 * unlikely to inline, and such templates are rare next to the small plans
 * that dominate rendering.
 */
export const MAX_POSITIONAL_HOLES = 16;

/** May this plan be emitted as a positional function? */
function positionalEligible(
  ctx: TransformContext,
  parts: string[],
  kinds: string,
  spreadTag: string | null,
): boolean {
  // A spread plan's start tag is judged whole by `buildAttrs` from a merged
  // record; spelling that out positionally would duplicate the judgement
  // instead of specializing it, so spreads keep the descriptor. A dsih plan
  // whose parts never close the tag has nowhere for the trusted HTML to
  // land positionally; the descriptor's assembler answers for it.
  return (
    ctx.helpers?.jsxPlanFn === true &&
    spreadTag === null &&
    !kinds.includes("s") &&
    kinds.length <= MAX_POSITIONAL_HOLES &&
    (!kinds.includes("h") || tagClose(parts) !== null)
  );
}

/** The runtime helpers one positional body references, by hole kind. */
function positionalHelpers(kinds: string): string[] {
  const used = ["jsxPlanDescriptor", "jsxPlanDefer", "jsxPlanRaw"];
  if (kinds.includes("a") || kinds.includes("u")) used.push("jsxPlanAttrMeta", "jsxPlanAttrText");
  if (kinds.includes("t") || kinds.includes("d")) used.push("jsxPlanText", "jsxPlanEscape");
  if (kinds.includes("h")) used.push("jsxPlanDsih");
  return used;
}

/**
 * The start tag's closing `>` in the static parts: its part index and offset,
 * quote-aware so a `>` inside a static attribute value is skipped. Attr holes
 * render balanced quotes, so quote state carries across parts. Null when no
 * part closes the tag.
 */
function tagClose(parts: string[]): { part: number; offset: number } | null {
  let quoteOpen = false;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p] ?? "";
    for (let i = 0; i < part.length; i++) {
      const code = part.charCodeAt(i);
      if (code === 34) quoteOpen = !quoteOpen;
      else if (code === 62 && !quoteOpen) return { part: p, offset: i };
    }
  }
  return null;
}

/**
 * A concatenation of static parts and hole texts, empty parts omitted. With
 * a dsih insertion, the trusted-HTML text lands just after the tag's `>`
 * instead of at its hole, which sits among the attributes.
 */
function concatExpr(
  parts: string[],
  holeTexts: (string | null)[],
  upto: number,
  dsih: { part: number; offset: number; text: string } | null = null,
): string {
  const terms: string[] = [];
  let lastStatic = false;
  const pushStatic = (text: string): void => {
    if (text === "") return;
    if (lastStatic) {
      terms[terms.length - 1] = JSON.stringify(
        JSON.parse(terms[terms.length - 1] as string) + text,
      );
    } else {
      terms.push(JSON.stringify(text));
    }
    lastStatic = true;
  };
  const pushHole = (text: string): void => {
    terms.push(text);
    lastStatic = false;
  };
  for (let i = 0; i <= upto; i++) {
    const part = parts[i] ?? "";
    if (dsih !== null && dsih.part === i) {
      pushStatic(part.slice(0, dsih.offset + 1));
      pushHole(dsih.text);
      pushStatic(part.slice(dsih.offset + 1));
    } else {
      pushStatic(part);
    }
    // A null hole text is a dsih hole: its text lands through the insertion
    // above, or not yet (a defer prefix before the tag closes, where the
    // runtime assembler still holds it).
    if (i < upto && holeTexts[i] !== null) pushHole(holeTexts[i] as string);
  }
  return terms.length === 0 ? '""' : terms.join(" + ");
}

/**
 * The hoisted declarations for one positional plan: its descriptor (the
 * deferred path resumes through it), one attr-metadata constant per distinct
 * attribute name, and the generated function itself. The body serializes
 * holes in order and defers at the first hole that needs the Provider,
 * handing `jsxPlanDefer` the prefix built so far — the descriptor plan's
 * discipline, with the values array allocated only on that path.
 */
export function positionalPlanDeclarations(plan: PlanDefRecord): string[] {
  const { name, parts, kinds, attrs } = plan;
  const descriptor = `${name}D`;
  const declarations = [
    `const ${descriptor} = jsxPlanDescriptor(${JSON.stringify(parts)}, ${JSON.stringify(kinds)}, ${JSON.stringify(attrs)});`,
  ];
  const metaByAttr = new Map<string, string>();
  const holeAttr: (string | null)[] = [];
  let attrIndex = 0;
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    if (kind === "a" || kind === "u") {
      const attr = attrs[attrIndex++] as string;
      holeAttr.push(attr);
      if (!metaByAttr.has(attr)) {
        const meta = `${name}M${metaByAttr.size}`;
        metaByAttr.set(attr, meta);
        declarations.push(`const ${meta} = jsxPlanAttrMeta(${JSON.stringify(attr)});`);
      }
    } else {
      holeAttr.push(null);
    }
  }
  const params = [...kinds].map((_, i) => `v${i}`).join(", ");
  const values = `[${[...kinds].map((_, i) => `v${i}`).join(", ")}]`;
  const holeTexts: (string | null)[] = [...kinds].map((kind, i) => (kind === "h" ? null : `t${i}`));
  // Trusted HTML lands after the tag's `>`; with duplicate dsih attributes
  // the last one wins, as in the props record `jsx()` builds.
  const close = kinds.includes("h") ? tagClose(parts) : null;
  const lastDsih = kinds.lastIndexOf("h");
  const dsihAt = (upto: number): { part: number; offset: number; text: string } | null =>
    close !== null && close.part <= upto
      ? { part: close.part, offset: close.offset, text: `t${lastDsih}` }
      : null;
  const body: string[] = [];
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    if (kind === "a" || kind === "u") {
      body.push(
        `const t${i} = jsxPlanAttrText(${metaByAttr.get(holeAttr[i] as string)}, v${i}, ${kind === "u"});`,
      );
    } else if (kind === "h") {
      body.push(`const t${i} = jsxPlanDsih(v${i});`);
    } else if (kind === "r") {
      body.push(`const t${i} = typeof v${i} === "string" ? v${i} : String(v${i});`);
    } else {
      // The string fast path skips the dispatch call: most text holes hold
      // strings, and `jsxPlanEscape` is `escapeContent` itself.
      body.push(
        `const t${i} = typeof v${i} === "string" ? jsxPlanEscape(v${i}) : jsxPlanText(v${i});`,
      );
    }
    if (kind === "a" || kind === "u" || kind === "t" || kind === "d") {
      body.push(
        `if (t${i} === null) return jsxPlanDefer(${descriptor}, ${concatExpr(parts, holeTexts, i, dsihAt(i))}, ${values}, ${i});`,
      );
    }
  }
  body.push(
    `return jsxPlanRaw(${concatExpr(parts, holeTexts, kinds.length, dsihAt(kinds.length))});`,
  );
  declarations.push(`function ${name}(${params}) { ${body.join(" ")} }`);
  return declarations;
}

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
          positional: positionalEligible(ctx, this.#parts, kinds, this.#spreadTag),
        };
        ctx.plans.push(plan);
      }
      if (plan.positional) {
        for (const helper of positionalHelpers(kinds)) ctx.used.add(helper);
      } else {
        ctx.used.add("jsxPlanDef");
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
