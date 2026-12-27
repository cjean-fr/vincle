# @vincle/precompile

## Unreleased

- Fold a static style object with a number to what the runtime renders, with React's implicit `px`: `style={{ fontSize: 12 }}` inlines `font-size:12px`. The fold goes through the core's own serializer, so the build-time bytes and the runtime bytes stay identical.

## 0.11.0 — 2026-12-22

- Compile eligible JSX to hoisted plans with hole kinds known at build time: descriptor plans, fused `.map` children, module-level components with destructured props, trusted HTML, animation URL lists and spread plans. Literal text and attribute expressions, conditional literal branches, class arrays, static style objects and hole-less local components are folded at build time. Unproven usages keep `jsx()`.
- Emit one positional function per eligible call site: holes are parameters, attribute metadata is hoisted and each hole's serialization is written out, so a render allocates no values array and pays no kind dispatch. Plans with a spread or more than sixteen holes keep the descriptor. Detection is additive: a runtime without the plan helpers keeps the earlier emission.
- Leave a `<script>` or `<style>` to the runtime when the tree does not place it in foreign content: its text is raw text in HTML and markup under `<svg>` and `<math>`, and a component may place the tree in either. Inside an `<svg>` or `<math>` written in the same tree, the text is escaped as ordinary text at build time, and a script or style under an integration point (`foreignObject`, `desc`, `title`, MathML text elements, `annotation-xml`) goes back to the runtime. Compatibility mode is unchanged: it keeps Deno's call and bytes, and the text of JSX is entity-encoded markup that is inert wherever the template lands.
- Emit `jsxStatic` for a hole-less template when the runtime exports it: the static-leaf collapse the core's `jsx()` no longer performs, recovered at compile time — one `RawString` per call site, hoisted to a module constant next to the plans, instead of one `jsxTemplate` call and allocation per render. Compatibility mode is unchanged (Deno's contract has no such helper), and a runtime that declares the `"vincle"` dialect without exporting `jsxStatic` keeps the `jsxTemplate` emission: the helper's presence is detected, never assumed.
- Render the text and literals written inside a component, or inside an element with a spread, as the runtime does: `<C>hello {"a & b"}</C>` is no longer escaped twice, `<C>a </C>` keeps its space, a string attribute keeps its line breaks, and an empty fragment replaces the children of a spread. Compatibility mode keeps Deno's bytes.
- Pass a component its `children` as ordinary JSX does: one value per child, in an array from two on, so `children.length` and `children.map` work precompiled too. A fragment stays one child. Compatibility mode keeps Deno's grouping.
- Compile the JSX written inside a spread child, `<ul>{...items.map((i) => <li>{i}</li>)}</ul>`: it was left as JSX in the output. Vincle mode also keeps the spread children of a component and of an element with a spread, which Deno drops.
- Precompile a file whose `@jsxImportSource` pragma names the runtime the Vite plugin detected: `/** @jsxImportSource @vincle/core */` left it to the bundler without a word. The compiled files import their helpers from that runtime, and the virtual module `virtual:vincle-precompile-runtime` is removed.
- Compile deeply nested JSX in linear time: the children of a component or of an element with a spread could be compiled twice, so the time doubled with each nesting level.
- Pass an expression that starts with a bracket as one child when it is alone in a fragment: `<C><b /><>{[n][0]}</></C>` threw on a number. Both modes.

## 0.10.0 — 2026-11-01

- Lower components and non-template host elements to Deno-style direct `jsx` calls instead of leaving JSX for a later compiler. Preserve spread props, explicit `key` as a third argument, and Deno child grouping, with native Deno 2.9.8 call-oracle regressions. Keep Vincle's runtime host-prop policies and pass the explicit key there too.

- Promote a declaration-level `import type { jsxAttr }` to a value binding without emitting a second local identifier, and keep other type imports and aliases intact.
- On Vite 8, detect the JSX runtime from the resolved `oxc` config only: follow an `esbuild.jsxImportSource` Vite converted when `esbuild.jsx` is `"automatic"`, and ignore `oxc: false`, `jsx: "preserve"`, a classic runtime and an empty source. Vite 5–7 keep the esbuild fallback when `oxc` is absent.
- Fail the build only when genuine host or component JSX reaches it with no detectable runtime; a `.tsx` with no JSX, such as a less-than comparison or a `"<"` string, no longer trips the check.
- Declare `engines.node` (`>=22.12.0`), the minimum Node that oxc-parser accepts on the Node 22 line, so a package manager can warn or refuse on an unsupported Node.
- Decode HTML entities in static attribute values, as the JSX compilers do: `title="Tom &amp; Jerry"` now renders `Tom &amp; Jerry`, identical to the runtime path, instead of `Tom &amp;amp; Jerry`.
- Leave a file untouched when its `/** @jsxImportSource … */` pragma names a runtime other than the one configured for the build: a `@jsxImportSource preact` (or `@vincle/core/xml`) file is no longer precompiled in silence with Vincle's helpers and HTML rules. A file with no pragma is still transformed, as before.
- When a file's pragma names a compatible runtime (one that exports `jsxTemplate`, and optionally declares the `"vincle"` precompile dialect for corrected, sanitized output), precompile it with that runtime instead of delegating to the bundler. An incompatible or unloadable runtime still delegates.

## 0.9.0 — 2026-10-05

- Initial npm publication of the JSX precompile transform.
- Separate emission and runtime helpers; retain build-time sanitization and runtime escaping.
- Update `magic-string` to 1.4.3 and the OXC parser to 0.153.0. Keep Preact as a development dependency for runtime-compatibility tests.
