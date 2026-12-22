import MagicString from "magic-string";
import { parseSync, type Program } from "oxc-parser";

import type {
  AnyNode,
  PluginConfig,
  RenderAttr,
  RenderEscape,
  Replacement,
  TransformContext,
  TransformResult,
} from "./types.js";

import { assertRuntimeSource } from "./config.js";
import { RUNTIME_SOURCE } from "./core/index.js";
import { analyzeComponentPlans, collectNode, componentPlanDeclarations } from "./emit.js";
import { detectJsxImportSource, normalizeJsxSource } from "./jsx-source.js";
import { normalizeRuntimeHelpers } from "./runtime-helpers.js";
import { injectRuntimeImport } from "./runtime-import.js";
import { positionalPlanDeclarations, staticTemplate } from "./template-builder.js";

export type { PluginConfig, RenderAttr, RenderEscape, TransformResult } from "./types.js";

export default function precompileTransform(
  code: string,
  id: string,
  config?: PluginConfig,
  renderAttr?: RenderAttr,
  renderEscape?: RenderEscape,
  jsxStatic?: boolean,
  jsxPlan?: boolean,
  jsxMap?: boolean,
  jsxPlanComponent?: boolean,
  jsxRawText?: boolean,
  jsxPlanFn?: boolean,
): TransformResult | null {
  assertRuntimeSource(config);
  const rtSource = config?.runtimeSource ?? RUNTIME_SOURCE;

  // Respect the JSX import source declared by the file. A file whose source
  // is not the runtime configured for this build is left untouched: its JSX
  // is compiled later by the bundler's own transform, which honours the
  // pragma. Returning `null` means "no change" (verbatim source).
  const declared = detectJsxImportSource(code);
  if (declared !== null && normalizeJsxSource(declared) !== normalizeJsxSource(rtSource)) {
    return null;
  }

  const lang = id.endsWith(".tsx") ? "tsx" : "jsx";

  const result = parseSync(id, code, {
    lang,
    sourceType: "unambiguous",
    range: true,
    preserveParens: false,
  });

  if (result.errors.length > 0) {
    const isCritical = result.errors.some((e: { severity: string }) => e.severity === "Error");
    if (isCritical) return null;
  }

  const program = result.program as Program;
  const helpers = normalizeRuntimeHelpers(
    renderAttr,
    renderEscape,
    jsxStatic,
    jsxPlan,
    jsxMap,
    jsxPlanComponent,
    jsxRawText,
    jsxPlanFn,
  );
  let planPrefix = "vinclePlan";
  while (code.includes(planPrefix)) planPrefix += "_";
  const ctx: TransformContext = {
    source: code,
    used: new Set<string>(),
    helpers,
    // The two are one decision: no attribute serializer means no way to improve
    // on Deno's output, so Deno's output is what gets emitted.
    compatibility: helpers === null,
    plans: [],
    statics: new Map(),
    componentPlans: new Map(),
    elements: new Map(),
    planPrefix,
  };
  analyzeComponentPlans(program.body as unknown as AnyNode[], ctx);
  const replacements: Replacement[] = [];

  for (const stmt of program.body) {
    collectNode(stmt as unknown as AnyNode, ctx, replacements);
  }

  if (replacements.length === 0) return null;

  // Component plan bodies transform here, before the import and plan
  // constants are written: they register their own plans and helpers.
  const componentDeclarations = componentPlanDeclarations(ctx);

  const s = new MagicString(code);
  for (const r of replacements) s.overwrite(r.start, r.end, r.text);
  // Inject the import through the same MagicString, BEFORE generateMap,
  // a post-hoc string splice would shift every line below it out of the map.
  injectRuntimeImport(s, program, code, rtSource, [...ctx.used]);

  // A plan registered for a nested template loses its call site when the
  // enclosing template is planned whole; only plans the output calls are declared.
  const emitted = replacements.map((r) => r.text).concat(componentDeclarations);
  const isLive = (constant: string): boolean => {
    const name = new RegExp(`(?<![\\w$])${constant}(?![\\w$])`);
    return emitted.some((text) => name.test(text));
  };
  const livePlans = ctx.plans.filter((plan) => isLive(plan.name));
  const statics = [...ctx.statics]
    .filter(([name]) => isLive(name))
    .map(([name, text]) => `const ${name} = ${staticTemplate("jsxStatic", text)};`);
  // The module's own fragment: importing the runtime's could clash with a
  // `Fragment` the author already binds.
  const fragment = `${planPrefix}F`;
  const fragments = emitted.some((text) => text.includes(`jsx(${fragment}, `))
    ? [`function ${fragment}(props) { return props.children; }`]
    : [];
  const declarations = livePlans
    .flatMap((plan) =>
      plan.positional
        ? positionalPlanDeclarations(plan)
        : [
            `const ${plan.name} = jsxPlanDef(${JSON.stringify(plan.parts)}, ${JSON.stringify(plan.kinds)}, ${JSON.stringify(plan.attrs)}${plan.spreadTag === null ? "" : `, ${JSON.stringify(plan.spreadTag)}`});`,
          ],
    )
    .concat(statics, componentDeclarations, fragments);
  if (declarations.length > 0) {
    const text = declarations.join("\n") + "\n";
    const anchor = program.body.find((stmt) => stmt.type !== "ImportDeclaration");
    if (anchor) s.appendLeft(anchor.start, text);
    else s.prepend(text);
  }

  if (!s.hasChanged()) return null;
  return {
    code: s.toString(),
    map: s.generateMap({ hires: "boundary", source: id, includeContent: true }),
  };
}
