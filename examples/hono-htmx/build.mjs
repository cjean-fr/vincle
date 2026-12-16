// Precompile server.tsx into dist/server.js.
//
// @vincle/precompile rewrites the JSX as template literals — Deno's
// precompile, on Node — so each request assembles strings instead of
// walking a VNode tree. That pays per repeated render, which is exactly
// what a server does; a page generated once gains little.
//
// The transform rewrites JSX, it does not strip types, so the result goes
// through the TypeScript compiler already in devDependencies. In a Vite or
// Bun project you would use the @vincle/precompile plugin instead of this
// script; the emitted code is the same.
import precompileTransform from "@vincle/precompile";
import { jsxAttr, jsxEscape } from "@vincle/core/jsx-runtime";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("./server.tsx", import.meta.url), "utf8");

// Passing jsxAttr/jsxEscape selects Vincle's own output: same bytes as the
// runtime render, static attributes sanitized at build time.
const result = precompileTransform(
  source,
  "server.tsx",
  { runtimeSource: "@vincle/core/jsx-runtime" },
  jsxAttr,
  jsxEscape,
);
if (result === null || !result.code.includes("jsxTemplate")) {
  throw new Error("precompile: nothing was transformed in server.tsx");
}

const { outputText } = ts.transpileModule(result.code, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});

mkdirSync(new URL("./dist", import.meta.url), { recursive: true });
writeFileSync(new URL("./dist/server.js", import.meta.url), outputText);
console.log("precompiled server.tsx -> dist/server.js");
