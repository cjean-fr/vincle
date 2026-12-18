import * as precompileRuntime from "@vincle/core/jsx-precompile-runtime";
import precompileTransform from "@vincle/precompile";

const { jsxAttr, jsxEscape } = precompileRuntime;
// The same contract the build adapters apply: `jsxStatic` is additive, so its
// presence is detected, not assumed. A runtime that has it gets the fold.
const hasJsxStatic = typeof precompileRuntime.jsxStatic === "function";
const hasJsxPlan = typeof precompileRuntime.jsxPlanDef === "function";
const hasJsxMap = typeof precompileRuntime.jsxMap === "function";
const hasJsxPlanComponent = typeof precompileRuntime.jsxPlanComponent === "function";
const hasJsxRawText = typeof precompileRuntime.jsxRawText === "function";
const hasJsxPlanFn =
  typeof precompileRuntime.jsxPlanDescriptor === "function" &&
  typeof precompileRuntime.jsxPlanAttrMeta === "function" &&
  typeof precompileRuntime.jsxPlanAttrText === "function" &&
  typeof precompileRuntime.jsxPlanText === "function" &&
  typeof precompileRuntime.jsxPlanEscape === "function" &&
  typeof precompileRuntime.jsxPlanDsih === "function" &&
  typeof precompileRuntime.jsxPlanRaw === "function" &&
  typeof precompileRuntime.jsxPlanDefer === "function";
import * as Vincle from "@vincle/core";
/**
 * Generate the bench's precompiled fixtures from their JSX sources with the
 * real `@vincle/precompile` transform (vincle-dialect serializers, so the
 * emitted bytes are promised equal to the dynamic render):
 *
 *   realworld/shared.tsx   -> realworld/shared.precompiled.mjs
 *   fixtures/list.tsx      -> fixtures/list.precompiled.mjs
 *   fixtures/arrays.tsx    -> fixtures/arrays.precompiled.mjs
 *   fixtures/provider.tsx  -> fixtures/provider.precompiled.mjs
 *
 * Every precompile term in the bench comes from here. A hand-written
 * `jsxTemplate` fixture measures what the transform emitted when the fixture
 * was written, and silently stops measuring the transform the day the
 * emission changes; generating from JSX sources keeps the bench honest by
 * construction.
 *
 * The transform rewrites text, it does not transpile: the TS annotations of the
 * source survive, and Node's type stripping does not reach `.mjs` - the bench
 * runs under Node too. The emitted file is therefore stripped through
 * `Bun.build` with `modules: "preserve"`: transpile only, imports left alone.
 *
 * Regenerate: `bun run gen:precompile`; verify: `bun run gen:precompile --check`
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "oxfmt";

import { renderArray as renderArrayTsx } from "./fixtures/arrays.tsx";
import { renderList as renderListTsx } from "./fixtures/list.tsx";
import {
  renderProviderStatic as renderProviderStaticTsx,
  renderProviderTranslations as renderProviderTranslationsTsx,
} from "./fixtures/provider.tsx";
import { NAME, generatePurchases } from "./realworld/data.js";
import { render as renderTsx } from "./realworld/shared.tsx";
import { render as renderJs } from "./realworld/vincle.js";

const PURCHASES = generatePurchases(1_000);
const ROWS = Array.from({ length: 100 }, (_, i) => ({ index: i, text: `Item ${i}: a & b < c` }));
const TRANSLATED_ROWS = Array.from({ length: 100 }, (_, i) => i);
const ARRAY_FIXTURES = {
  "array-small": Array.from({ length: 16 }, (_, i) => `Item ${i}: a & b < c`),
  "array-large": Array.from({ length: 1000 }, (_, i) => `Item ${i}: a & b < c`),
  "array-mixed": Array.from({ length: 200 }, (_, i) => [
    `Item ${i}: a & b < c`,
    i,
    null,
    false,
    Vincle.raw("<b>trusted</b>"),
  ]).flat(),
};

const JOBS = [
  {
    src: "./realworld/shared.tsx",
    out: "./realworld/shared.precompiled.mjs",
    // Three spellings of one document must emit identical bytes: the `jsx()`
    // port, the JSX source rendered through the dynamic path, and the
    // transformed code. Held here rather than in the bench: the JSX source
    // needs a runtime that reads `.tsx`, and Node's type stripping stops at
    // the extension.
    async check(renderPrecompiled) {
      const [jsPort, tsxPort, precompiled] = await Promise.all([
        renderJs(NAME, PURCHASES),
        renderTsx(NAME, PURCHASES),
        renderPrecompiled(NAME, PURCHASES),
      ]);
      if (jsPort !== tsxPort)
        throw new Error("shared.tsx and shared.js do not render the same page");
      if (tsxPort !== precompiled)
        throw new Error("the transform output and the tree walk do not render the same page");
      return jsPort.length;
    },
  },
  {
    src: "./fixtures/list.tsx",
    out: "./fixtures/list.precompiled.mjs",
    async check(renderPrecompiled) {
      const [tsx, precompiled] = await Promise.all([renderListTsx(ROWS), renderPrecompiled(ROWS)]);
      if (tsx !== precompiled)
        throw new Error("list: the transform output differs from the JSX source");
      return tsx.length;
    },
  },
  {
    src: "./fixtures/arrays.tsx",
    out: "./fixtures/arrays.precompiled.mjs",
    async check(renderPrecompiled) {
      let bytes = 0;
      for (const [kase, values] of Object.entries(ARRAY_FIXTURES)) {
        const [tsx, precompiled] = await Promise.all([
          renderArrayTsx(values),
          renderPrecompiled(values),
        ]);
        if (tsx !== precompiled) throw new Error(`${kase}: the transform output differs`);
        bytes += tsx.length;
      }
      return bytes;
    },
  },
  {
    src: "./fixtures/provider.tsx",
    out: "./fixtures/provider.precompiled.mjs",
    // The source defines and exports its Locale context; bench.js imports
    // that instance from the generated module, so both paths share it.
    async check(_renderPrecompiled, mod) {
      const [staticTsx, staticPre] = await Promise.all([
        renderProviderStaticTsx(),
        mod.renderProviderStatic(),
      ]);
      if (staticTsx !== staticPre) throw new Error("provider-static: the transform output differs");
      const [transTsx, transPre] = await Promise.all([
        renderProviderTranslationsTsx(TRANSLATED_ROWS),
        mod.renderProviderTranslations(TRANSLATED_ROWS),
      ]);
      if (transTsx !== transPre)
        throw new Error("provider-translations: the transform output differs");
      return staticTsx.length + transTsx.length;
    },
  },
];

const config = JSON.parse(readFileSync(new URL("../../../.oxfmtrc.json", import.meta.url), "utf8"));
const checkOnly = process.argv.includes("--check");

for (const job of JOBS) {
  const srcUrl = new URL(job.src, import.meta.url);
  const source = readFileSync(srcUrl, "utf8");
  const result = precompileTransform(
    source,
    fileURLToPath(srcUrl),
    undefined,
    jsxAttr,
    jsxEscape,
    hasJsxStatic,
    hasJsxPlan,
    hasJsxMap,
    hasJsxPlanComponent,
    hasJsxRawText,
    hasJsxPlanFn,
  );
  if (!result) throw new Error(`precompileTransform returned null for ${job.src} - no JSX found?`);

  const dir = mkdtempSync(join(tmpdir(), "vincle-precompile-"));
  // `.tsx`, not `.ts`: a preserved component lands as `${<Comp/>}` inside a
  // template hole, which the TS parser reads as a type assertion in a `.ts` file.
  const tmpFile = join(dir, basename(job.out).replace(/\.mjs$/, ".tsx"));
  try {
    writeFileSync(tmpFile, result.code);
    // The transform rewrites what it can inline; preserved component elements come
    // out as JSX still, for the compilation step to finish - in the real pipeline
    // that is the bundler, here it must use the same runtime the transform
    // injected so the leftover `jsx()` calls land where the helpers do.
    const outDir = join(dir, "out");
    const built = await Bun.build({
      entrypoints: [tmpFile],
      modules: "preserve",
      format: "esm",
      jsx: { importSource: "@vincle/core" },
      // The temp file lives outside the workspace, so nothing resolves; the
      // imports are the bench's own dependencies, kept for the runtime to find.
      external: ["@vincle/core", "@vincle/core/*"],
      outdir: outDir,
    });
    if (!built.success) throw new Error("Bun.build failed: " + JSON.stringify(built.logs));
    const emitted = readdirSync(outDir).find((f) => f.startsWith(basename(job.out, ".mjs")));
    if (!emitted) throw new Error("Bun.build emitted nothing: " + JSON.stringify(built.logs));
    const js = readFileSync(join(outDir, emitted), "utf8")
      // The bundler's sourceURL marker names the temp file; the emitted module is
      // the source of truth, the marker is noise. Keep Bun's script-end tag
      // escapes; only these generated fixtures opt out of no-useless-escape.
      .split("\n")
      .filter((line) => !line.includes("vincle-precompile-"))
      .join("\n");
    const outUrl = new URL(job.out, import.meta.url);
    const banner = `// Generated by gen-precompile.mjs from ${basename(job.src)} - regenerate, don't edit.\n`;
    const formatted = await format(fileURLToPath(outUrl), banner + js, config);
    if (formatted.errors.length)
      throw new Error("oxfmt failed: " + JSON.stringify(formatted.errors));
    if (checkOnly) {
      if (!existsSync(outUrl) || readFileSync(outUrl, "utf8") !== formatted.code) {
        throw new Error(`${job.out} is stale - run \`bun run gen:precompile\``);
      }
      console.log(`${job.out} is fresh`);
    } else {
      writeFileSync(outUrl, formatted.code);
      console.log(`wrote ${formatted.code.length} bytes of transformed code to ${job.out}`);
    }

    const mod = await import(outUrl.href);
    const renderPrecompiled = mod.render ?? mod.renderList ?? mod.renderArray;
    const bytes = await job.check(renderPrecompiled, mod);
    console.log(`equivalence OK (${bytes} bytes)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
