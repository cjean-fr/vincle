import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";
import { renderToString } from "@vincle/core";
import { jsx, jsxAttr, jsxEscape } from "@vincle/core/jsx-runtime";
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import ts from "typescript";

import precompileTransform from "./index.js";

function staticEscape(value: unknown): { value: string } {
  const result = jsxEscape(value);
  if ("value" in result && typeof result.value === "string") return { value: result.value };
  throw new Error("Expected synchronous escaped text for a static compiler input");
}

const RT = "@vincle/core/jsx-runtime";

/**
 * A foreign runtime: no serializer injected, so the output is Deno's.
 *
 * There is no option to pass: the transform emits the reference output for
 * every runtime but one, and `transformVincle` below is that one.
 */
function transform(code: string, id = "/src/app.tsx"): string {
  const result = precompileTransform(code, id, { runtimeSource: RT });
  if (!result) throw new Error("expected a transform result, got null");
  return result.code;
}

/** A runtime declaring the `"vincle"` dialect: corrected, sanitized output. */
function transformVincle(code: string, id = "/src/app.tsx"): string {
  const result = precompileTransform(code, id, { runtimeSource: RT }, jsxAttr, staticEscape, true);
  if (!result) throw new Error("expected a transform result, got null");
  return result.code;
}

/** The same dialect runtime, with descriptor plans detected at build time. */
function transformPlan(code: string, id = "/src/app.tsx"): string {
  const result = precompileTransform(
    code,
    id,
    { runtimeSource: RT },
    jsxAttr,
    staticEscape,
    true,
    true,
    true,
    true,
    true,
  );
  if (!result) throw new Error("expected a transform result, got null");
  return result.code;
}

/** The same dialect runtime, with the positional plan helpers detected too. */
function transformPlanFn(code: string, id = "/src/app.tsx"): string {
  const result = precompileTransform(
    code,
    id,
    { runtimeSource: RT },
    jsxAttr,
    staticEscape,
    true,
    true,
    true,
    true,
    true,
    true,
  );
  if (!result) throw new Error("expected a transform result, got null");
  return result.code;
}

/**
 * Binding errors from the real TypeScript compiler. Module resolution is
 * irrelevant here: the failure this guards against is two local bindings with
 * the same name (TS2300), which the compiler reports before it needs the
 * runtime module.
 */
function duplicateIdentifierErrors(code: string): string[] {
  const fileName = "/src/app.tsx";
  const options: ts.CompilerOptions = {
    noEmit: true,
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
    strict: true,
    skipLibCheck: true,
    noResolve: true,
    noLib: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const source = ts.createSourceFile(fileName, code, options.target!, true, ts.ScriptKind.TSX);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, onError, shouldCreateNewSourceFile) =>
    name === fileName ? source : getSourceFile(name, version, onError, shouldCreateNewSourceFile);
  host.fileExists = (name) => name === fileName || ts.sys.fileExists(name);
  host.readFile = (name) => (name === fileName ? code : ts.sys.readFile(name));

  const program = ts.createProgram([fileName], options, host);
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
    .filter((diagnostic) => diagnostic.code === 2300)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
}

describe("precompileTransform", () => {
  it("returns null when there is no JSX", () => {
    expect(precompileTransform("const x = 1;", "/src/app.tsx")).toBeNull();
  });

  it("leaves a file untouched when its pragma names a different runtime", () => {
    const source = `const x = <div>hi</div>;`;
    const code = `/** @jsxImportSource preact */\n${source}`;
    expect(precompileTransform(code, "/src/app.tsx", { runtimeSource: RT })).toBeNull();
  });

  it("treats @vincle/core and @vincle/core/jsx-runtime as the same runtime", () => {
    const source = `const x = <div>hi</div>;`;
    const code = `/** @jsxImportSource @vincle/core */\n${source}`;
    const result = precompileTransform(code, "/src/app.tsx", { runtimeSource: RT });
    expect(result).not.toBeNull();
    expect(result!.code).toContain("jsx-runtime");
  });

  it("rejects an invalid runtimeSource even when there is no JSX", () => {
    for (const runtimeSource of ["", null, 42]) {
      expect(() =>
        precompileTransform("const x = 1;", "/src/app.tsx", {
          runtimeSource: runtimeSource as never,
        }),
      ).toThrow("runtimeSource must be a non-empty string");
    }
  });

  it("emits jsxTemplate and the runtime import for a static element", () => {
    const out = transform(`const a = <div class="x">hello</div>;`);
    expect(out).toContain(`import { jsxTemplate } from "${RT}";`);
    expect(out).toContain('jsxTemplate`<div class="x">hello</div>`');
  });

  it("wraps dynamic children in jsxEscape", () => {
    const out = transform(`const a = <div>{name}</div>;`);
    expect(out).toContain(`import { jsxEscape, jsxTemplate } from "${RT}";`);
    expect(out).toContain("${jsxEscape(name)}");
  });

  it("keeps a template-literal text hole on the direct path", () => {
    const out = transformVincle("const Reader = ({ name }) => <li>{`Hello ${name}`}</li>;");
    expect(out).toContain("jsxTemplate`<li>${jsxEscape(`Hello ${name}`)}</li>`");
    expect(out).not.toContain("jsxTemplateDeferred");
    expect(out).not.toContain("jsxEscapeDeferred");
  });

  it("serializes dynamic attributes with jsxAttr", () => {
    const out = transform(`const a = <a href={url} class="link">go</a>;`);
    expect(out).toContain("jsxAttr");
    expect(out).toContain('${jsxAttr("href", url)}');
    // static attribute stays inline
    expect(out).toContain('class="link"');
  });

  it("precompiles JSX nested inside an expression (ternary)", () => {
    const out = transform(`const a = <div>{cond ? <span>a</span> : <b>b</b>}</div>;`);
    expect(out).toContain("jsxEscape(cond ? jsxTemplate`<span>a</span>` : jsxTemplate`<b>b</b>`)");
  });

  it("precompiles JSX returned from a .map() callback", () => {
    const out = transform(`const a = <ul>{items.map((i) => <li>{i}</li>)}</ul>;`);
    expect(out).toContain("items.map((i) => jsxTemplate`<li>${jsxEscape(i)}</li>`)");
  });

  it("flattens fragments into the parent template", () => {
    const out = transform(`const a = <><li>one</li><li>two</li></>;`);
    expect(out).toContain("jsxTemplate`<li>one</li><li>two</li>`");
  });

  it("passes component children through to jsxTemplate unwrapped (Deno contract)", () => {
    const out = transform(`const a = <div><Foo x={1} /></div>;`);
    expect(out).toContain('${jsx(Foo, { "x": (1) })}');
    expect(out).not.toContain("jsxEscape(<Foo x={1} />)");
  });

  it("keeps jsxEscape on plain expressions inside the template", () => {
    const out = transform(`const a = <div>{name}</div>;`);
    expect(out).toContain("${jsxEscape(name)}");
  });

  it("does not emit a closing tag for void elements", () => {
    expect(transform(`const a = <input disabled />;`)).toContain("jsxTemplate`<input disabled>`");
    expect(transform(`const a = <input value={v} />;`)).toContain('${jsxAttr("value", v)}>`');
    expect(transform(`const a = <input value={v} />;`)).not.toContain("</input>");
  });

  it("does not emit a closing tag for dynamic void elements nested in a parent", () => {
    const out = transform(`const a = <div><img src={s} alt="x" /></div>;`);
    expect(out).toContain('<div><img ${jsxAttr("src", s)} alt="x"></div>');
    expect(out).not.toContain("</img>");
  });

  it("escapes static literal attribute values", () => {
    expect(transform(`const a = <div title='a"b'>x</div>;`)).toContain('title="a&quot;b"');
    expect(transform(`const a = <div data-x="a&b<c">x</div>;`)).toContain('data-x="a&amp;b&lt;c"');
  });

  it("does not over-escape clean attribute values", () => {
    expect(transform(`const a = <a title="go now" class="link">go</a>;`)).toContain(
      '<a title="go now" class="link">go</a>',
    );
  });

  it("emits a proper closing tag for static non-void child elements", () => {
    expect(transform(`const a = <div><span/></div>;`)).toContain(
      "jsxTemplate`<div><span></span></div>`",
    );
  });

  it("emits no closing tag and no slash for static void child elements", () => {
    const out = transform(`const a = <div>a<br/>b</div>;`);
    expect(out).toContain("jsxTemplate`<div>a<br>b</div>`");
    expect(out).not.toContain("<br/>");
    expect(out).not.toContain("</br>");
  });

  it("keeps nested static elements byte-identical to handwritten HTML", () => {
    expect(transform(`const a = <div><span class="y">deep</span></div>;`)).toContain(
      'jsxTemplate`<div><span class="y">deep</span></div>`',
    );
  });

  it("collapses JSX whitespace between elements (standard JSX rules)", () => {
    const out = transform(
      `const a = (
        <ul>
          <li>one</li>
          <li>two</li>
        </ul>
      );`,
    );
    expect(out).toContain("jsxTemplate`<ul><li>one</li><li>two</li></ul>`");
  });

  it("preserves significant inline whitespace", () => {
    const out = transform(`const a = <p>hello <b>world</b></p>;`);
    expect(out).toContain("jsxTemplate`<p>hello <b>world</b></p>`");
  });

  it("inlines static attributes by default (Deno-aligned, no jsxAttr)", () => {
    const out = transform(`const a = <div class="x" id="y">z</div>;`);
    expect(out).toContain('<div class="x" id="y">');
    expect(out).not.toContain("jsxAttr");
  });

  it("remaps camelCase attribute names to HTML at compile time (inlined)", () => {
    expect(transform(`const a = <div className="box">x</div>;`)).toContain(
      '<div class="box">x</div>',
    );
    expect(transform(`const a = <label htmlFor="id">x</label>;`)).toContain(
      '<label for="id">x</label>',
    );
    expect(transform(`const a = <div tabIndex="0">x</div>;`)).toContain(
      '<div tabindex="0">x</div>',
    );
    // stays static: no runtime call
    expect(transform(`const a = <div className="box">x</div>;`)).not.toContain("jsxAttr");
  });

  it("remaps camelCase boolean attribute names too", () => {
    expect(transform(`const a = <input readOnly />;`)).toContain("jsxTemplate`<input readonly>`");
  });

  it("lowercases event-handler names and inlines them (Deno-aligned)", () => {
    expect(transform(`const a = <button onClick="go()">x</button>;`)).toContain(
      '<button onclick="go()">x</button>',
    );
  });

  it("inlines URL and style attributes verbatim by default (trusted)", () => {
    expect(transform(`const a = <a href="javascript:alert(1)">x</a>;`)).toContain(
      '<a href="javascript:alert(1)">x</a>',
    );
    expect(transform(`const a = <div style="color:red">x</div>;`)).toContain(
      '<div style="color:red">x</div>',
    );
    expect(transform(`const a = <img srcSet="a.png 1x" />;`)).toContain('<img srcset="a.png 1x">');
  });

  describe("build-time sanitization", () => {
    it("sanitizes static URL attributes at build time (output stays static)", () => {
      const out = transformVincle(`const a = <a href="javascript:alert(1)">x</a>;`);
      expect(out).toContain('<a href="#blocked">x</a>');
      expect(out).not.toContain("jsxAttr"); // sanitized at build time, not at runtime
      expect(out).not.toContain("javascript:");
    });

    it("keeps safe URLs intact and still remaps names", () => {
      const out = transformVincle(`const a = <a href="/path" className="link">x</a>;`);
      expect(out).toContain('<a href="/path" class="link">x</a>');
    });

    it("passes through style values (CSS safety is deferred to the runtime)", () => {
      const out = transformVincle(
        `const a = <div style="background:url(javascript:alert(1))">x</div>;`,
      );
      expect(out).toContain("javascript:");
    });

    it("escapes static values through the runtime", () => {
      const out = transformVincle(`const a = <div title='a"b'>x</div>;`);
      expect(out).toContain("a&quot;b");
    });

    // An animation's value is a URL decided by two attributes and the tag, and
    // `jsxAttr` carries one attribute and no tag. So the element goes back to
    // JSX and the runtime judges it: nesting it in an eligible parent is what
    // gives the transform something to emit, and is the shape that keeps the
    // parent's own output static.
    it("declines an animation writing a value, so the runtime judges it", () => {
      const out = transformVincle(
        `const a = <div><animate attributeName="href" values="javascript:alert(1)" /></div>;`,
      );
      expect(out).toContain("jsxTemplateDeferred");
      expect(out).toContain(
        'jsx("animate", { "attributeName": ("href"), "values": ("javascript:alert(1)") })',
      );
      // Not inlined with the URL live: the bytes are the runtime's to produce.
      expect(out).not.toContain('values="#blocked"');
    });

    it("declines it whatever the case of its names", () => {
      for (const src of [
        `const a = <div><animate attributename="href" values="javascript:alert(1)" /></div>;`,
        `const a = <div><animate attributeName="href" VALUES="javascript:alert(1)" /></div>;`,
      ]) {
        expect(transformVincle(src)).toContain("jsxTemplateDeferred");
      }
    });

    it("declines one whose target is computed, since the runtime cannot trust it", () => {
      const out = transformVincle(
        `const a = <div><animate attributeName={t} values="javascript:alert(1)" /></div>;`,
      );
      expect(out).toContain("jsxTemplateDeferred");
    });

    it("leaves an animation with no target, or no value, inlined", () => {
      // Both are animations of nothing, which is the same condition the runtime
      // answers on: if the two disagreed, the same element would be judged
      // twice differently.
      expect(transformVincle(`const a = <div><animate values="0;1;0" /></div>;`)).toContain(
        'values="0;1;0"',
      );
      expect(
        transformVincle(`const a = <div><animate attributeName="opacity" /></div>;`),
      ).toContain('attributeName="opacity"');
    });

    it("leaves the same attributes inlined on an element that animates nothing", () => {
      const out = transformVincle(`const a = <div to="2020" from="2019" />;`);
      expect(out).toContain('<div to="2020" from="2019">');
    });

    it("leaves an ordinary animation of a property inlined, with its value list", () => {
      // Declined on the shape, not on the verdict: an animation of `opacity` is
      // harmless and stays static. What reaches the runtime is a check, not a
      // verdict, and a check that blocks nothing has cost only the inlining.
      const out = transformVincle(
        `const a = <div><animate attributeName="opacity" values="0;1;0" dur="2s" /></div>;`,
      );
      expect(out).toContain('"values": ("0;1;0")');
      expect(out).toContain("jsxTemplateDeferred");
    });

    it("folds a hole-less template to jsxStatic when the runtime exports it", () => {
      const out = transformVincle(`const a = <div class="x">hello</div>;`);
      expect(out).toContain('jsxStatic`<div class="x">hello</div>`');
      expect(out).toContain("jsxStatic");
    });

    it("emits descriptor plans when the runtime exports jsxPlanDef", () => {
      const out = transformPlan(
        `const a = <ul>{rows.map(r => <li data-index={r.index}>{r.text}</li>)}</ul>;`,
      );
      expect(out).toContain('jsxPlanDef(["<li",">","</li>"], "at", ["data-index"])');
      expect(out).toContain("vinclePlan0(r.index, r.text)");
      expect(out).toContain('jsxPlanDef(["<ul>","</ul>"], "t", [])');
      expect(out).toContain("jsxMap(rows, r => vinclePlan0(r.index, r.text))");
      expect(out).not.toContain("jsxAttr");
      expect(out).not.toContain("jsxTemplateDeferred");
    });

    it("declares only the plans its output calls", () => {
      const out = transformPlanFn(
        `const a = <Main><h2>Rows</h2><div class="rows">{rows.map(r => <Item n={r} />)}</div><User /></Main>;`,
      );
      const declared = [...out.matchAll(/function (vinclePlan\d+)\(/g)].map((m) => m[1]!);
      expect(declared.length).toBeGreaterThan(0);
      for (const name of declared) {
        expect(out.split(new RegExp(`\\b${name}\\b`)).length - 1).toBeGreaterThan(1);
      }
    });

    it("emits positional plan functions when the runtime exports the set", () => {
      const out = transformPlanFn(
        `const a = <ul>{rows.map(r => <li data-index={r.index}>{r.text}</li>)}</ul>;`,
      );
      expect(out).toContain("function vinclePlan0(v0, v1) {");
      expect(out).toContain("const t0 = jsxPlanAttrText(vinclePlan0M0, v0, false);");
      expect(out).toContain('const vinclePlan0M0 = jsxPlanAttrMeta("data-index");');
      expect(out).toContain(
        'const t1 = typeof v1 === "string" ? jsxPlanEscape(v1) : jsxPlanText(v1);',
      );
      expect(out).toContain(
        'if (t1 === null) return jsxPlanDefer(vinclePlan0D, "<li" + t0 + ">", [v0, v1], 1);',
      );
      expect(out).toContain('return jsxPlanRaw("<li" + t0 + ">" + t1 + "</li>");');
      expect(out).toContain("vinclePlan0(r.index, r.text)");
      expect(out).not.toContain("jsxPlanDef(");
    });

    it("keeps descriptor plans for spreads and wide plans under positional emission", () => {
      const spread = transformPlanFn(`const a = <div id={id} {...rest} class="x" />;`);
      expect(spread).toContain('vinclePlan0({ "id": (id), ...(rest), "class": ("x") })');
      expect(spread).toContain("jsxPlanDef");
      expect(spread).not.toContain("jsxPlanDefer");
      const holes = Array.from({ length: 17 }, (_, i) => `{v${i}}`).join("");
      const wide = transformPlanFn(`const a = <div>${holes}</div>;`);
      expect(wide).toContain("jsxPlanDef");
      expect(wide).not.toContain("function vinclePlan0(");
      const narrow = transformPlanFn(
        `const a = <div>${Array.from({ length: 16 }, (_, i) => `{v${i}}`).join("")}</div>;`,
      );
      expect(narrow).toContain("function vinclePlan0(v0");
    });

    it("spells dsih, animation and folded holes out in positional bodies", () => {
      const dsih = transformPlanFn(`const a = <div dangerouslySetInnerHTML={{ __html: html }} />;`);
      expect(dsih).toContain("const t0 = jsxPlanDsih(v0);");
      // The trusted HTML lands after the tag's `>`, not at its hole.
      expect(dsih).toContain('jsxPlanRaw("<div>" + t0 + "</div>")');
      const voidDsih = transformPlanFn(
        `const a = <br dangerouslySetInnerHTML={{ __html: html }} />;`,
      );
      expect(voidDsih).toContain('jsx("br"');
      expect(voidDsih).not.toContain("jsxPlanDsih");
      const anim = transformPlanFn(`const a = <animate attributeName="href" values={v} />;`);
      expect(anim).toContain("jsxPlanAttrText(vinclePlan0M0, v0, true)");
      const folded = transformPlanFn(`const a = <div title={ok ? "yes" : "no"}>{n}</div>;`);
      expect(folded).toContain('typeof v0 === "string" ? v0 : String(v0)');
    });

    it("compiles a local component to a plan function", () => {
      const out = transformPlan(
        `function Item({ name, price }) { return <li>{name}:{price}</li>; } const a = <ul>{items.map(p => <Item name={p.name} price={p.price} />)}</ul>;`,
      );
      expect(out).toContain("function vinclePlanC0(name, price) { return vinclePlan");
      expect(out).toContain('jsxPlanComponent(vinclePlanC0, "Item", [(p.name), (p.price)])');
      expect(out).toContain("jsxMap(items, p => jsxPlanComponent");
    });

    it("plans rawtext, dsih, animations and spreads", () => {
      const script = transformPlan(`const a = <script>{JSON.stringify(data)}</script>;`);
      expect(script).toContain('jsxRawText("script", ["",""]');
      const dsih = transformPlan(`const a = <div dangerouslySetInnerHTML={{ __html: html }} />;`);
      expect(dsih).toContain('"h"');
      const anim = transformPlan(`const a = <animate attributeName="href" values={v} />;`);
      expect(anim).toContain('"u", ["values"]');
      const spread = transformPlan(`const a = <div id={id} {...rest} class="x" />;`);
      expect(spread).toContain('vinclePlan0({ "id": (id), ...(rest), "class": ("x") })');
      expect(spread).toContain('"div"');
    });

    it("folds literal holes, conditional literals, class arrays and static styles", () => {
      const out = transformPlan(
        `const a = <div class={["btn", on && "on"]} style={{ color: "red" }} title={ok ? "yes" : "no"}>{42}{ok ? "<yes>" : "no"}</div>;`,
      );
      expect(out).toContain("color:red");
      expect(out).toContain(".filter(Boolean).join");
      expect(out).toContain('"arr"');
      expect(out).toContain("42");
      expect(out).not.toContain("vinclePlan0(42");
    });

    it("folds a static style with a number to the px the runtime writes", () => {
      const out = transformPlan(`const a = <div style={{ fontSize: 12, opacity: 0.5 }} />;`);
      expect(out).toContain("font-size:12px");
      expect(out).toContain("opacity:0.5");
    });

    it("folds a static local component usage to jsxStatic", () => {
      const out = transformPlan(
        `function Badge() { return <span class="badge">new</span>; } const a = <div><Badge /></div>;`,
      );
      expect(out).toContain('<span class="badge">new</span>');
      expect(out).not.toContain("jsxPlanComponent(vinclePlanC0");
    });

    it("keeps jsx() for a local component usage it cannot prove", () => {
      const out = transformPlan(
        `function Item({ name }) { return <li>{name}</li>; } const a = <Item {...props} />;`,
      );
      expect(out).toContain("jsx(Item, { ...(props) })");
      expect(out).not.toContain("jsxPlanComponent(vinclePlanC0");
    });

    it("keeps tagged templates when the runtime predates jsxPlanDef", () => {
      const out = transformVincle(`const a = <div id={id}>{text}</div>;`);
      expect(out).toContain("jsxTemplateDeferred");
      expect(out).not.toContain("jsxPlanDef");
    });

    it("never emits descriptor plans in compatibility mode", () => {
      const out = transform(`const a = <div id={id}>{text}</div>;`);
      expect(out).not.toContain("jsxPlanDef");
      expect(out).toContain("jsxAttr");
    });

    it("deduplicates identical plans and avoids identifier collisions", () => {
      const out = transformPlan(
        `const vinclePlan0 = 1; const a = <div>{x}</div>; const b = <div>{y}</div>;`,
      );
      expect(out).toContain("const vinclePlan_0 = jsxPlanDef");
      expect(out).toContain("vinclePlan_0(x)");
      expect(out).toContain("vinclePlan_0(y)");
      expect(out.match(/jsxPlanDef\(/g)).toHaveLength(1);
    });

    it("keeps jsxTemplate for a hole-less template when the runtime predates jsxStatic", () => {
      // The additive-helper rule: an older runtime that declares the dialect
      // without exporting jsxStatic gets the emission it can import.
      const result = precompileTransform(
        `const a = <div class="x">hello</div>;`,
        "/src/app.tsx",
        { runtimeSource: RT },
        jsxAttr,
        staticEscape,
      );
      expect(result!.code).toContain('jsxTemplate`<div class="x">hello</div>`');
      expect(result!.code).not.toContain("jsxStatic");
    });

    it("never emits jsxStatic in compatibility mode", () => {
      const out = transform(`const a = <div class="x">hello</div>;`);
      expect(out).toContain('jsxTemplate`<div class="x">hello</div>`');
      expect(out).not.toContain("jsxStatic");
    });

    it("escapes static text content using the runtime's own jsxEscape", () => {
      const out = transformVincle(`const a = <div>hello & world</div>;`);
      // jsxEscape from @vincle/core escapes & < >: same as escapeContent
      // for Vincle. For other runtimes (Preact, Hono) the escaping differs;
      // using the runtime's own jsxEscape guarantees byte-identity.
      expect(out).toContain("jsxStatic`<div>hello &amp; world</div>`");
    });

    it("leaves a script or style to the runtime when the tree does not say where it sits", () => {
      // Raw text in HTML, markup under <svg> and <math>: a component may place
      // this tree in either, so the runtime walk decides, with the entities
      // decoded the way the JS compiler does (`&gt;` is a real `>`).
      const style = transformVincle("const a = <style>.a &gt; .b</style>;");
      expect(style).toContain('jsx("style", { children: (".a > .b") })');
      expect(style).not.toContain("jsxStatic");
      const script = transformVincle("const a = <script>a &amp;&amp; b</script>;");
      expect(script).toContain('jsx("script", { children: ("a && b") })');
      const nested = transformVincle("const a = <div><script>a</script></div>;");
      expect(nested).toContain('jsx("script"');
      // No text, nothing for the namespace to change: `<script src>` stays templated.
      const external = transformVincle('const a = <div><script src="/a.js"></script></div>;');
      expect(external).toContain('<script src="/a.js"></script>');
      expect(external).not.toContain('jsx("script"');
    });

    it("escapes a script or style written inside <svg> or <math> as text, at build time", () => {
      const svg = transformVincle("const a = <svg><script>a &lt; b &amp;&amp; c</script></svg>;");
      expect(svg).toContain("jsxStatic`<svg><script>a &lt; b &amp;&amp; c</script></svg>`");
      const math = transformVincle("const a = <math><style>.a &gt; .b</style></math>;");
      expect(math).toContain("jsxStatic`<math><style>.a &gt; .b</style></math>`");
      // The closing tag cannot leave the element: it is text there.
      const guard = transformVincle("const a = <svg><script>x &lt;/script&gt; y</script></svg>;");
      expect(guard).toContain("jsxStatic`<svg><script>x &lt;/script&gt; y</script></svg>`");
    });

    it("hands the script of an integration point back to the runtime", () => {
      for (const tag of ["foreignObject", "desc", "title"]) {
        const out = transformVincle(`const a = <svg><${tag}><script>a</script></${tag}></svg>;`);
        expect(out).toContain('jsx("script"');
        expect(out).not.toContain("jsxStatic");
      }
      const math = transformVincle("const a = <math><mtext><style>a</style></mtext></math>;");
      expect(math).toContain('jsx("style"');
    });
  });

  it("registers every helper it uses in a single import", () => {
    const out = transform(`const a = <a href={url}>{text}</a>;`);
    const importLine = out.split("\n")[0]!;
    expect(importLine).toContain("jsxTemplate");
    expect(importLine).toContain("jsxAttr");
    expect(importLine).toContain("jsxEscape");
    // exactly one import from the runtime
    expect(out.match(new RegExp(RT, "g"))?.length).toBe(1);
  });

  it("keeps an indexed array in a fragment apart from the fragment's own list", () => {
    // Deno 2.9.6 passes the value: spreading `[n][0]` would throw on a number.
    expect(transform(`const a = <C><b /><>{[n][0]}</></C>;`)).toContain(", ([n][0])]");
    expect(transform(`const a = <C><b /><>{n}{m}</></C>;`)).toContain(", ...([n, m])]");
  });

  it("lowers elements with spread attributes to direct jsx calls", () => {
    expect(
      precompileTransform(`const a = <div {...props} id="x" />;`, "/src/app.tsx", {
        runtimeSource: RT,
      })?.code,
    ).toContain('jsx("div", { ...(props), "id": ("x") })');
  });

  it("merges missing helpers into an existing runtime import, preserving aliases", () => {
    const code = [
      `import { jsxTemplate as tpl } from "${RT}";`,
      `const a = <div>{name}</div>;`,
    ].join("\n");
    const result = precompileTransform(code, "/src/app.tsx", {
      runtimeSource: RT,
    })!;
    expect(result.code).toContain(
      `import { jsxTemplate as tpl, jsxEscape, jsxTemplate } from "${RT}";`,
    );
    expect(result.code.match(new RegExp(RT, "g"))?.length).toBe(1);
  });

  it("promotes an inline type-only helper without a duplicate binding", () => {
    const result = precompileTransform(
      `import { type jsxAttr } from "${RT}";\nexport const x = <a href={href}>hi</a>;`,
      "/src/app.tsx",
      { runtimeSource: RT },
    )!;
    expect(result.code).toContain(`import { jsxAttr, jsxTemplate } from "${RT}";`);
    expect(duplicateIdentifierErrors(result.code)).toEqual([]);
    expect(result.code).not.toContain("type jsxAttr");
  });

  it("preserves inline type-only aliases while adding the value binding", () => {
    const result = precompileTransform(
      `import { type jsxAttr as Attr } from "${RT}";\nexport const x = <a href={href}>hi</a>;`,
      "/src/app.tsx",
      { runtimeSource: RT },
    )!;
    expect(result.code).toContain("type jsxAttr as Attr");
    expect(result.code).toContain(", jsxAttr");
    expect(duplicateIdentifierErrors(result.code)).toEqual([]);
  });

  it("promotes a declaration-level type-only helper instead of duplicating it", () => {
    const result = precompileTransform(
      `import type { jsxAttr } from "${RT}";\nexport const x = <a href={href}>hi</a>;`,
      "/src/app.tsx",
      { runtimeSource: RT },
    )!;
    expect(result.code).toContain(`import { jsxAttr, jsxTemplate } from "${RT}";`);
    expect(result.code).not.toContain("import type { jsxAttr }");
    expect(duplicateIdentifierErrors(result.code)).toEqual([]);
  });

  it("promotes inline helpers in later runtime declarations without duplicate locals", () => {
    const result = precompileTransform(
      `import { jsx } from "${RT}";\nimport { type jsxAttr } from "${RT}";\nexport const x = <a href={href}>hi</a>;`,
      "/src/app.tsx",
      { runtimeSource: RT },
    )!;
    expect(duplicateIdentifierErrors(result.code)).toEqual([]);
    expect(result.code).not.toContain("type jsxAttr");
  });

  it("keeps unused declaration-level type imports and aliases", () => {
    const result = precompileTransform(
      `import type { jsxAttr as Attr, Foo } from "${RT}";\nexport const x = <a href={href}>hi</a>;`,
      "/src/app.tsx",
      { runtimeSource: RT },
    )!;
    expect(result.code).toContain(`import type { jsxAttr as Attr, Foo } from "${RT}";`);
    expect(result.code).toContain(`import { jsxAttr, jsxTemplate } from "${RT}";`);
    expect(duplicateIdentifierErrors(result.code)).toEqual([]);
  });

  it("merges a promoted declaration-level helper into an existing value import", () => {
    const result = precompileTransform(
      [
        `import type { jsxAttr, Foo } from "${RT}";`,
        `import { jsxTemplate } from "${RT}";`,
        `export const x = <a href={href}>hi</a>;`,
      ].join("\n"),
      "/src/app.tsx",
      { runtimeSource: RT },
    )!;
    expect(result.code).toContain(`import type { Foo } from "${RT}";`);
    expect(result.code).toContain(`import { jsxTemplate, jsxAttr } from "${RT}";`);
    expect(duplicateIdentifierErrors(result.code)).toEqual([]);
  });

  it("merges into an import block that carries a brace of its own", () => {
    // A string specifier or a comment inside the block holds the first `}` in
    // source order. Locating the closing brace by scanning for one splices the
    // helpers into the middle of that literal, and the file no longer parses.
    const blocks = [
      `import { "a}b" as x } from "${RT}";`,
      `import {\n  jsx, // closes with }\n} from "${RT}";`,
      `import { jsx /* } */ } from "${RT}";`,
    ];
    for (const block of blocks) {
      const result = precompileTransform(`${block}\nconst a = <div>{name}</div>;`, "/src/app.tsx", {
        runtimeSource: RT,
      })!;
      const reparsed = parseSync("/src/app.tsx", result.code, {
        lang: "tsx",
        sourceType: "unambiguous",
      });
      expect(reparsed.errors.filter((e) => e.severity === "Error")).toEqual([]);
      expect(result.code).toContain("jsxTemplate");
      expect(result.code).toContain("jsxEscape");
    }
  });

  describe("sourcemaps", () => {
    function tracePosition(code: string, needle: string) {
      const result = precompileTransform(code, "/src/app.tsx", {
        runtimeSource: RT,
      });
      if (!result?.map) throw new Error("expected a transform result with a map");
      const lines = result.code.split("\n");
      const lineIdx = lines.findIndex((l) => l.includes(needle));
      if (lineIdx < 0) throw new Error(`"${needle}" not found in output`);
      // @ts-expect-error: TraceMap accepts EncodedSourceMap but result.map is SourceMap from OXC; they're structurally compatible
      const tracer = new TraceMap(result.map);
      return originalPositionFor(tracer, {
        line: lineIdx + 1,
        column: lines[lineIdx]!.indexOf(needle),
      });
    }

    it("emits non-empty mappings when a transform happens", () => {
      const result = precompileTransform(`const a = <div>{name}</div>;`, "/src/app.tsx", {
        runtimeSource: RT,
      })!;
      expect(result.map).toBeDefined();
      expect(result.map!.mappings.length).toBeGreaterThan(0);
    });

    it("maps a dynamic expression back to its source line when the import is prepended", () => {
      // The injected import shifts every line down by one: the map must
      // describe the final code, not the pre-injection code (regression).
      const code = [`const before = 1;`, `const a = <div>{userName}</div>;`].join("\n");
      const pos = tracePosition(code, "userName");
      expect(pos.line).toBe(2);
    });

    it("maps a dynamic expression back to its source line when merging an existing import", () => {
      const code = [
        `import { jsxTemplate } from "${RT}";`,
        `const x = 1;`,
        `const a = <div>{userName}</div>;`,
      ].join("\n");
      const pos = tracePosition(code, "userName");
      expect(pos.line).toBe(3);
    });
  });

  describe("static content escaping", () => {
    it("escapes backticks in static text so codegen stays valid", () => {
      const out = transform("const a = <div>price `x`</div>;");
      expect(out).toContain("jsxTemplate`<div>price \\`x\\`</div>`");
      // the emitted module parses as valid JS
      expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(out)).not.toThrow();
    });

    it("escapes backticks in static attribute values", () => {
      const out = transform("const a = <div title='a`b'>x</div>;");
      expect(out).toContain('title="a\\`b"');
      expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(out)).not.toThrow();
    });

    it("serializes namespaced static attributes (xlink:href)", () => {
      const out = transformVincle('const a = <use xlink:href="#i" />;');
      expect(out).toContain('xlink:href="#i"');
      expect(out).not.toContain("[object Object]");
    });

    it("decodes then re-escapes entities in static text (Deno-aligned, byte-identical to the runtime)", () => {
      // Bare `&` → `&amp;`; `&amp;` round-trips to `&amp;`; named entities like
      // `&copy;` decode to their character (`©`). Verified against Deno's own
      // precompile transform.
      const out = transform("const a = <div>fish & chips &amp; &copy;</div>;");
      expect(out).toContain("jsxTemplate`<div>fish &amp; chips &amp; ©</div>`");
    });

    it("keeps `<` / `>` escaped after decoding (no breakout via &lt;)", () => {
      const out = transform("const a = <div>&lt;script&gt;alert(1)&lt;/script&gt;</div>;");
      expect(out).toContain("jsxTemplate`<div>&lt;script&gt;alert(1)&lt;/script&gt;</div>`");

      expect(out).not.toContain("<script>");
    });

    it("keeps rawtext entities verbatim in compatibility mode", () => {
      // Rawtext entities stay literal: the HTML parser never decodes entities
      // in <script>/<style> content, so keeping them verbatim is safe and
      // matches Deno's own precompile output.
      const style = transform("const a = <style>.a &gt; .b</style>;");
      expect(style).toContain("jsxTemplate`<style>.a &gt; .b</style>`");
      const script = transform("const a = <script>a &amp;&amp; b</script>;");
      expect(script).toContain("jsxTemplate`<script>a &amp;&amp; b</script>`");
      // </script> encoded as entities stays safe: browser won't decode
      // entities in rawtext, so no breakout.
      const guard = transform("const a = <script>x &lt;/script&gt; y</script>;");
      expect(guard).toContain("&lt;/script&gt;");
    });

    it("writes a script or style inside <svg> as Deno does, the text as written", () => {
      // Inside <svg> the parser reads the text as markup and decodes the
      // entities, so the bytes Deno writes are the bytes the runtime writes.
      expect(transform("const a = <svg><script>a &amp; b</script></svg>;")).toContain(
        "jsxTemplate`<svg><script>a &amp; b</script></svg>`",
      );
      expect(transform("const a = <math><style>a &lt; b</style></math>;")).toContain(
        "jsxTemplate`<math><style>a &lt; b</style></math>`",
      );
    });

    it("…and decodes them for the vincle dialect", () => {
      // The entities are decoded so the CSS and JS are what the author wrote;
      // the runtime then applies the rule of the place the element sits in.
      expect(transformVincle("const a = <style>.a &gt; .b</style>;")).toContain('".a > .b"');
      expect(transformVincle("const a = <script>x &lt;/script&gt; y</script>;")).toContain(
        '"x </script> y"',
      );
    });
  });

  describe("vincle mode renders what the runtime renders", () => {
    /**
     * Toggling the plugin changes no byte: the invariant vincle mode
     * exists to hold, checked end to end rather than on the shape of the
     * generated code.
     *
     * Every entry is a case that diverged at some point or could: boolean
     * attributes with every kind of value, a hole in rawtext, tabs, trailing
     * text, the names with two spellings, the shapes the transform declines.
     * The compatibility mode deliberately breaks several of these, which is why
     * it is not measured here.
     */
    const TAB = String.fromCharCode(9);
    const CASES: [label: string, jsx: string, expectedHtml?: string][] = [
      ["static", `<div class="box" id="x">hi</div>`],
      ["static alias", `<div className="box" tabIndex="0">hi</div>`],
      ["static boolean", `<input readOnly />`],
      ["href javascript statique", `<a href="javascript:alert(1)">x</a>`],
      ["style string statique", `<div style="position:fixed">x</div>`],
      ["onclick statique", `<button onclick="go()">x</button>`],
      ["titre dynamique", `<div title={s}>x</div>`],
      ["dynamic alias", `<div className={s} htmlFor={s}>x</div>`],
      ["readOnly true", `<input readOnly={yes} />`],
      ["readOnly false", `<input readOnly={no} />`],
      ["readOnly str", `<input readOnly={s} />`],
      ["readOnly vide", `<input readOnly={empty} />`],
      ["disabled zero", `<input disabled={zero} />`],
      ["value nullish", `<input value={nul} />`],
      ["href dynamique bloque", `<a href={bad}>x</a>`],
      ["style objet", `<div style={styleObj}>x</div>`],
      ["aria + data", `<div aria-hidden={s} data-x={s}>x</div>`],
      ["dynamic xlink", `<use xlinkHref={s} />`],
      ["static xlink", `<use xlinkHref="#i" />`],
      ["xmlns", `<svg xmlnsXlink="u" />`],
      ["texte + entites", `<p>fish &amp; chips &copy; &lt;b&gt;</p>`],
      ["text hole", `<p>{s}</p>`],
      ["deux holes", `<p>{s}{s}</p>`],
      ["tabs", `<div>${TAB}x${TAB}</div>`],
      ["pre tabs", `<pre>${TAB}x\\n${TAB}y</pre>`],
      ["multi-line", `<div>  a\\n   b  </div>`],
      ["espace fermante", `<p><span>a </span><span>b</span></p>`],
      // RCDATA still decodes references, unlike <style>. Escape exactly once
      // after JSX decoding, and treat an entity-looking value from a hole as text.
      // https://htmlparser.info/parser/#rcdata-rawtext-and-plaintext-states
      ["title RCDATA", `<title>&lt;em&gt; &amp;lt;</title>`, "<title>&lt;em&gt; &amp;lt;</title>"],
      [
        "textarea RCDATA with deferred text",
        `<div><textarea>{Promise.resolve("A < B &lt; C")}</textarea><p>after</p></div>`,
        "<div><textarea>A &lt; B &amp;lt; C</textarea><p>after</p></div>",
      ],
      // A JSX self-closing custom element needs a real end tag in HTML;
      // otherwise the following paragraph would become its child.
      // https://htmlparser.info/syntax/#start-tags
      [
        "non-void custom element followed by a sibling",
        `<div><demo-box data-name={s} /><p>after</p></div>`,
        '<div><demo-box data-name="S"></demo-box><p>after</p></div>',
      ],
      ["static rawtext", `<style>.a &gt; .b</style>`],
      ["script statique", `<script>a &amp;&amp; b</script>`],
      ["rawtext hole", `<style>{css}</style>`],
      ["script hole", `<script>{js}</script>`],
      ["svg script", `<svg><script>a &lt; b &amp;&amp; c</script></svg>`],
      ["svg style", `<svg><style>.a &gt; .b</style></svg>`],
      ["svg script closer", `<svg><script>x &lt;/script&gt;&lt;img&gt;</script></svg>`],
      ["math style", `<math><style>.a &gt; .b</style></math>`],
      [
        "foreignObject script",
        `<svg><foreignObject><script>a &lt; b</script></foreignObject></svg>`,
      ],
      ["svg title style", `<svg><title><style>a &lt; b</style></title></svg>`],
      ["mtext script", `<math><mtext><script>a &lt; b</script></mtext></math>`],
      [
        "svg nested svg in object",
        `<svg><foreignObject><svg><style>a &lt; b</style></svg></foreignObject></svg>`,
      ],
      ["svg element hole", `<svg>{<script>a &lt; b</script>}</svg>`],
      ["svg component", `<svg><g><Foo x={1} /></g></svg>`],
      [
        "svg and html scripts",
        `<div><svg><script>a &lt; b</script></svg><script>a &lt; b</script></div>`,
      ],
      ["void au milieu", `<div>a<br />b</div>`],
      ["fragment", `<><li>one</li><li>two</li></>`],
      ["component", `<div><Foo x={1} /></div>`],
      ["spread", `<div {...spread}>x</div>`],
      ["innerHTML", `<div dangerouslySetInnerHTML={{ __html: html }} />`],
      [
        "nested innerHTML",
        `<p><i title="a>b" dangerouslySetInnerHTML={{ __html: html }} /><b>{s}</b></p>`,
        '<p><i title="a>b"><b>h</b></i><b>S</b></p>',
      ],
      [
        "innerHTML of two siblings",
        `<div><p dangerouslySetInnerHTML={{ __html: html }} /><p dangerouslySetInnerHTML={{ __html: js }} /></div>`,
      ],
      // Outside its <script>, the JSON is markup and the image loads.
      [
        "JSON-LD in head",
        `<head><script type="application/ld+json" dangerouslySetInnerHTML={{ __html: '{"n":"<img src=x>"}' }} /></head>`,
        '<head><script type="application/ld+json">{"n":"<img src=x>"}</script></head>',
      ],
      [
        "innerHTML after a promise attribute",
        `<p><i title={Promise.resolve("t")} dangerouslySetInnerHTML={{ __html: html }} /></p>`,
      ],
      [
        "innerHTML before a promise attribute",
        `<p><i dangerouslySetInnerHTML={{ __html: html }} title={Promise.resolve("t")} /></p>`,
      ],
      [
        "innerHTML after a promise child",
        `<p>{Promise.resolve("t")}<i dangerouslySetInnerHTML={{ __html: html }} /></p>`,
      ],
      ["innerHTML null", `<p><i dangerouslySetInnerHTML={null} /></p>`],
      ["innerHTML not a string", `() => <p><i dangerouslySetInnerHTML={{ __html: 5 }} /></p>`],
      ["spread children", `<div class="c" {...{ children: s }} />`, '<div class="c">S</div>'],
      ["spread element children", `<div {...{ children: [<b>{s}</b>, "<"] }} />`],
      ["spread script children", `<script {...{ children: js }} />`, "<script>a && b</script>"],
      ["spread svg children", `<svg {...{ children: <style>{css}</style> }} />`],
      ["spread innerHTML", `<p><i {...{ dangerouslySetInnerHTML: { __html: html } }} /></p>`],
      [
        "spread innerHTML and children",
        `() => <div {...{ dangerouslySetInnerHTML: { __html: html }, children: s }} />`,
      ],
      ["spread __proto__", `<div {...JSON.parse('{"__proto__":{"id":"x"},"title":"t"}')} />`],
      ["spread under a dynamic attribute", `<p class={s}><b {...spread} /></p>`],
      ["spread after text", `<p>{s}<b {...spread} /></p>`],
      ["spread before an attribute", `<p><b {...spread} /><i title={s} /></p>`],
      ["two spreads", `<div><a {...spread} /><b {...{ id: s }} /></div>`],
      ["spread with a promise", `<p>{s}<b {...spread} title={Promise.resolve("t")} /></p>`],
      ["spread children replaced by an empty fragment", `<div {...{ children: s }}><></></div>`],
      ["spread children replaced by a null fragment", `<div {...{ children: s }}><>{nul}</></div>`],
      ["spread with written text", `<p><b {...spread}>x {"a & b"} </b>y</p>`],
      ["spread with an indexed array in a fragment", `<p {...spread}><b /><>{[zero][0]}</></p>`],
      ["component with written text", `<p><Planned x={<Kept>a </Kept>} />{"b"}</p>`],
      ["component attribute on two lines", `<Planned x="a\n   b" />`, "<i>a\n   b</i>"],
      ["children as an array", `<Shape><li>a</li><li>{s}</li></Shape>`, "2: object, object"],
      ["children of text and an element", `<Shape>a <b>b</b></Shape>`, "2: string, object"],
      ["children literals", `<Shape>a{"b"}{1}{true}{null}</Shape>`],
      ["children of one element", `<Shape><b>b</b></Shape>`, "object"],
      ["children of one fragment", `<Shape><><b>b</b><i>i</i></></Shape>`, "object"],
      ["children of a fragment and text", `<Shape><>{s}</> t</Shape>`, "2: object, string"],
      ["children of an empty fragment", `<Shape><></></Shape>`, "object"],
      ["children mapped by a component", `<Each><b>{s}</b><i>i</i> t</Each>`],
      [
        "children through a member component",
        `<UI.Shape>a<b>b</b></UI.Shape>`,
        "2: string, object",
      ],
      ["children fragment in rawtext", `<Css><>{css}</></Css>`, "<style>.a > .b</style>"],
      ["no children", `<Shape>{/* none */}</Shape>`, "undefined"],
      [
        "invalid trusted html in a child never rendered",
        `() => <Ignored><p title={Promise.resolve(s)} dangerouslySetInnerHTML={{ __html: 1 }} /></Ignored>`,
        "THREW ERR_VINCLE_DANGEROUS_HTML",
      ],
      [
        "spread child of a component",
        `<Shape>a{...[s, <b>b</b>]}</Shape>`,
        "3: string, string, object",
      ],
      ["lone spread child of a component", `<Shape>{...[s]}</Shape>`],
      [
        "spread child of an element",
        `<ul>{...[1, 2].map((i) => <li>{i}</li>)}</ul>`,
        "<ul><li>1</li><li>2</li></ul>",
      ],
      [
        "lone spread child of a call",
        `<ul {...{ id: s }}>{...[1, 2].map((i) => <li>{i}</li>)}</ul>`,
        '<ul id="S"><li>1</li><li>2</li></ul>',
      ],
      [
        "spread child of a call",
        `<ul {...{ id: s }}>a{...[1, 2].map((i) => <li>{i}</li>)}</ul>`,
        '<ul id="S">a<li>1</li><li>2</li></ul>',
      ],
      ["class array without a name", `<p class={[no && "a", yes ? "" : "b"]}>x</p>`, "<p>x</p>"],
      ["planned component", `<div><Planned x={s} /></div>`],
      [
        "component shadowed by a prop",
        `(({ Shadowed }) => <div><Shadowed x={1} /></div>)({ Shadowed: () => "prop" })`,
        "<div>prop</div>",
      ],
      [
        "component shadowed by a local",
        `(() => { const Local = () => "local"; return <div><Local x={1} /></div>; })()`,
        "<div>local</div>",
      ],
      ["component reassigned", `<div><Wrapped x={1} /></div>`, "<div><b><i>1</i></b></div>"],
      ["imbrication", `<div><span class="y">{s}</span></div>`],
      ["img void", `<img src={s} alt="a" />`],
      // The animation shapes: the element, not the attribute, decides whether
      // the value is a URL, so these are the cases where a per-attribute
      // transform and a per-element runtime could disagree. Wrapped in a
      // component so the element is built at render time, where a throw is an
      // outcome to compare rather than a failed import.
      ["animate url", `() => <svg><a><animate attributeName="href" values={bad} /></a></svg>`],
      ["animate handler", `() => <svg><a><set attributeName="onclick" to="alert(1)" /></a></svg>`],
      [
        "animate property",
        `() => <svg><animate attributeName="opacity" values="0;1;0" dur="2s" /></svg>`,
      ],
      ["animate computed target", `() => <svg><animate attributeName={s} values={bad} /></svg>`],
      ["animate no target", `() => <svg><animate values="0;1;0" /></svg>`],
      [
        "animate data image",
        `() => <svg><a><animate attributeName="href" values="data:image/png;base64,iVBO" /></a></svg>`,
      ],
      ["to-from on a div", `() => <div to={bad} from={bad} />`],
    ];

    const PLANS = [true, true, true, true, true] as const;
    it.each([
      ["templates", []],
      ["descriptor plans", PLANS],
      ["positional plans", [...PLANS, true]],
    ] as const)("renders identically with and without the plugin, with %s", async (_, helpers) => {
      const prelude = [
        `const s = "S"; const yes = true; const no = false; const empty = ""; const zero = 0;`,
        `const nul = null; const bad = "javascript:alert(1)"; const css = ".a > .b";`,
        `const js = "a && b"; const html = "<b>h</b>"; const spread = { z: 1 };`,
        `const styleObj = { color: "red", fontSize: 12 };`,
        `const Foo = (p: { x: number }) => "[Foo]";`,
        `const Planned = ({ x }) => <i>{x}</i>;`,
        `const Kept = (props) => props.children;`,
        `const shape = (c) => (Array.isArray(c) ? c.length + ": " + c.map((x) => typeof x).join(", ") : typeof c);`,
        `const Shape = ({ children }) => <>{shape(children)}</>;`,
        `const UI = { Shape };`,
        `const Ignored = () => <hr />;`,
        `const Each = ({ children }) => <ul>{children.map((c) => <li>{c}</li>)}</ul>;`,
        `const Css = ({ children }) => <style>{children}</style>;`,
        `const Shadowed = ({ x }) => <i>{x}</i>;`,
        `const Local = ({ x }) => <i>{x}</i>;`,
        `let Wrapped = ({ x }) => <i>{x}</i>;`,
        `const Bare = Wrapped;`,
        `Wrapped = (props) => <b><Bare {...props} /></b>;`,
      ].join("\n");
      const body = CASES.map(([, expr], i) => `export const c${i} = ${expr};`).join("\n");
      const source = `${prelude}\n${body}`;
      const id = Math.random().toString(36).slice(2);

      const runtimePath = join(TMP, `iso-rt-${id}.tsx`);
      writeFileSync(runtimePath, `/** @jsxImportSource @vincle/core */\n${source}`);
      const rtMod = (await import(runtimePath)) as Record<string, unknown>;

      const result = precompileTransform(
        source,
        "/src/app.tsx",
        { runtimeSource: RT },
        jsxAttr,
        staticEscape,
        ...helpers,
      );
      const outputPath = join(TMP, `iso-pre-${id}.tsx`);
      writeFileSync(outputPath, `/** @jsxImportSource @vincle/core */\n${result!.code}`);
      const preMod = (await import(outputPath)) as Record<string, unknown>;

      // The contract is the same *outcome*, and a throw is one of them:
      // comparing bytes alone would crash the harness on it rather than compare.
      const outcome = async (v: unknown): Promise<string> => {
        try {
          // Called here, not above: a component case builds its element when it
          // runs, so that is where a throw happens, and it has to land inside
          // the same `try` to be an outcome rather than a crash.
          return await renderToString(typeof v === "function" ? (v as () => unknown)() : v);
        } catch (e) {
          return `THREW ${(e as { code?: string }).code ?? (e as Error).message}`;
        }
      };

      const divergences: string[] = [];
      for (const [i, [label, , expectedHtml]] of CASES.entries()) {
        const runtime = await outcome(rtMod[`c${i}`]);
        const precompiled = await outcome(preMod[`c${i}`]);
        if (runtime !== precompiled || (expectedHtml !== undefined && runtime !== expectedHtml)) {
          const expected =
            expectedHtml === undefined ? "" : `\n  expected:    ${JSON.stringify(expectedHtml)}`;
          divergences.push(
            `${label}\n  runtime:     ${JSON.stringify(runtime)}\n  precompiled: ${JSON.stringify(precompiled)}${expected}`,
          );
        }
      }
      expect(divergences).toEqual([]);
    });

    it("renders the svg and math script and style cases as the runtime does, in compatibility mode", async () => {
      // Compatibility mode keeps Deno's bytes. Written inside <svg> or <math>,
      // a script or style text is the same bytes as the runtime's. Not listed:
      // a root script or style, and one under an integration point, where Deno
      // keeps the entities of the JSX text and the runtime decodes them.
      const LABELS = new Set([
        "svg script",
        "svg style",
        "svg script closer",
        "math style",
        "svg nested svg in object",
        "svg element hole",
        "svg component",
      ]);
      const picked = CASES.filter(([label]) => LABELS.has(label));
      expect(picked.length).toBe(LABELS.size);
      const prelude = `const Foo = (p: { x: number }) => "[Foo]";`;
      const body = picked.map(([, expr], i) => `export const c${i} = ${expr};`).join("\n");
      const source = `${prelude}\n${body}`;
      const id = Math.random().toString(36).slice(2);

      const runtimePath = join(TMP, `compat-rt-${id}.tsx`);
      writeFileSync(runtimePath, `/** @jsxImportSource @vincle/core */\n${source}`);
      const rtMod = (await import(runtimePath)) as Record<string, unknown>;

      // No helpers: compatibility mode.
      const result = precompileTransform(source, "/src/app.tsx", { runtimeSource: RT });
      const outputPath = join(TMP, `compat-pre-${id}.tsx`);
      writeFileSync(outputPath, `/** @jsxImportSource @vincle/core */\n${result!.code}`);
      const preMod = (await import(outputPath)) as Record<string, unknown>;

      const divergences: string[] = [];
      for (const [i, [label]] of picked.entries()) {
        const runtime = await renderToString(rtMod[`c${i}`]);
        const precompiled = await renderToString(preMod[`c${i}`]);
        if (runtime !== precompiled) {
          divergences.push(
            `${label}\n  runtime:     ${JSON.stringify(runtime)}\n  precompiled: ${JSON.stringify(precompiled)}`,
          );
        }
      }
      expect(divergences).toEqual([]);
    });

    // Deno's output shape: static attributes inlined verbatim, `jsxAttr` with no
    // tag. The vincle runtime still judges the animation, from the template.
    it("judges an animation in Deno's output shape as the runtime does", async () => {
      const ANIMATIONS = [
        `() => <svg><a><animate attributeName="href" values={bad} /></a></svg>`,
        `() => <svg><a><animate values={bad} attributeName="href" /></a></svg>`,
        `() => <svg><a><set attributeName="onclick" to={code} /></a></svg>`,
        `() => <svg><a><animate attributeName={target} to={bad} /></a></svg>`,
        `() => <svg><animate attributeName="opacity" values={list} /></svg>`,
        `() => <div to={custom} />`,
      ];
      const prelude = [
        `const bad = "#;javascript:alert(1)"; const code = "alert(1)"; const target = "href";`,
        `const list = "0;1;0"; const custom = "user:1";`,
      ].join("\n");
      const source = `${prelude}\n${ANIMATIONS.map((e, i) => `export const c${i} = ${e};`).join("\n")}`;
      const id = Math.random().toString(36).slice(2);

      const runtimePath = join(TMP, `deno-rt-${id}.tsx`);
      writeFileSync(runtimePath, `/** @jsxImportSource @vincle/core */\n${source}`);
      const rtMod = (await import(runtimePath)) as Record<string, unknown>;

      // No helpers: compatibility mode, Deno's output.
      const result = precompileTransform(source, "/src/app.tsx", { runtimeSource: RT });
      const outputPath = join(TMP, `deno-pre-${id}.tsx`);
      writeFileSync(outputPath, `/** @jsxImportSource @vincle/core */\n${result!.code}`);
      const preMod = (await import(outputPath)) as Record<string, unknown>;

      const render = (v: unknown): Promise<string> => renderToString((v as () => unknown)());
      for (const [i, expr] of ANIMATIONS.entries()) {
        expect(await render(preMod[`c${i}`]), expr).toBe(await render(rtMod[`c${i}`]));
      }
      expect(result!.code).toContain("jsxAttr");
    });
  });

  describe("compatibility mode against Deno's own transform", () => {
    /**
     * The fixture is what Deno's `jsx: "precompile"` emitted, captured by
     * `scripts/capture-deno-trace.mjs`, so this runs without Deno installed,
     * and regenerating it is a deliberate act with a version recorded in the
     * file. A trace, not rendered HTML: every helper call in order with the
     * names chosen, since a name resolved differently is a divergence even
     * when the page looks the same.
     *
     * What the runtime then does with an identical template is the runtime's
     * promise, not this one's.
     */
    const fixture = JSON.parse(
      readFileSync(join(import.meta.dir, "../test-fixtures/deno-precompile-trace.json"), "utf8"),
    ) as {
      source: string;
      prelude: string;
      cases: { label: string; jsx: string; trace: string[] }[];
    };

    it("emits the same helper call trace as Deno, including Providers", async () => {
      const id = Math.random().toString(36).slice(2);
      const spyDir = join(TMP, `spy-${id}`);
      mkdirSync(spyDir, { recursive: true });
      const spyPath = join(spyDir, "jsx-runtime.ts");
      writeFileSync(
        spyPath,
        [
          `export const seen: string[] = [];`,
          `export const mark = (i: number): number => (seen.push(\`- case \${i}\`), i);`,
          `export function jsxTemplate(templates: ArrayLike<string>, ...values: unknown[]): string {`,
          `  seen.push(\`tpl \${JSON.stringify([...(templates as string[])])} holes=\${values.length}\`);`,
          `  return "T";`,
          `}`,
          `export function jsxAttr(name: string, value: unknown): string {`,
          `  seen.push(\`attr \${JSON.stringify(name)}\`);`,
          `  return value == null ? "" : \`\${name}="\${String(value)}"\`;`,
          `}`,
          `export function jsxEscape(v: unknown): string {`,
          `  seen.push("escape");`,
          `  return v == null ? "" : String(v);`,
          `}`,
          `export function jsx(): string {`,
          `  seen.push("jsx");`,
          `  return "J";`,
          `}`,
          `export const Fragment = "F";`,
        ].join("\n"),
      );
      writeFileSync(
        join(spyDir, "jsx-dev-runtime.ts"),
        'export { Fragment, jsx, jsx as jsxDEV } from "./jsx-runtime.ts";\n',
      );

      const source = [
        `import { mark } from "${spyPath}";`,
        fixture.prelude,
        ...fixture.cases.map(
          (c, i) => `export const m${i} = mark(${i});\nexport const c${i} = ${c.jsx};`,
        ),
      ].join("\n");

      const result = precompileTransform(source, "/src/app.tsx", {
        runtimeSource: spyPath,
      });
      const outputPath = join(TMP, `deno-conf-${id}.tsx`);
      writeFileSync(
        outputPath,
        `/** @jsxImportSource ${spyDir} */\n${result!.code}\nexport { seen } from "${spyPath}";\n`,
      );
      const { seen } = (await import(outputPath)) as { seen: string[] };

      const byCase = new Map<number, string[]>();
      let current = -1;
      for (const line of seen) {
        const marker = /^- case (\d+)$/.exec(line);
        if (marker) {
          current = Number(marker[1]);
          byCase.set(current, []);
          continue;
        }
        byCase.get(current)?.push(line);
      }

      const diverged: string[] = [];
      fixture.cases.forEach((c, i) => {
        const ours = byCase.get(i) ?? [];
        if (JSON.stringify(ours) !== JSON.stringify(c.trace)) diverged.push(c.label);
      });

      // One deliberate divergence: Deno right-trims the text that ends an
      // element, we keep the space (see "trailing text is kept" below). The
      // four cases that exercise it are named here so a new divergence, or
      // this one silently disappearing, both fail.
      expect(diverged).toEqual(["trailing text", "padded text", "multi-line", "tabs"]);
    });
  });

  describe("defects reproduced on purpose in compatibility mode", () => {
    // Opting in means opting into Deno's output, defects included. Each of
    // these was measured against 2.9.2 and 2.9.6.

    it("inlines a boolean attribute instead of calling jsxAttr", () => {
      // `expr ? "name" : ""`, no runtime call at all, which is how the value
      // of `readOnly={"x"}` is lost and `readOnly={""}` becomes no attribute.
      const out = transform("const a = <input readOnly={b} disabled={d} />;");
      expect(out).toContain('${(b) ? "readonly" : ""}');
      expect(out).toContain('${(d) ? "disabled" : ""}');
      expect(out).not.toContain("jsxAttr");
    });

    it("…for the list Deno inlines, and not for the ones it does not", () => {
      // `hidden`, `draggable`, `contentEditable`, `spellCheck` take a value, so
      // Deno routes them through `jsxAttr`, and so do we.
      for (const name of ["hidden", "draggable", "contentEditable", "spellCheck"]) {
        expect(transform(`const a = <div ${name}={v} />;`)).toContain("jsxAttr(");
      }
      for (const name of ["checked", "selected", "autoFocus", "formNoValidate"]) {
        expect(transform(`const a = <input ${name}={v} />;`)).not.toContain("jsxAttr(");
      }
    });

    it("precompiles a rawtext element with a hole, escaping it", () => {
      // The escape is wrong for CSS and JS: an HTML parser decodes nothing in
      // there, and it is what Deno emits. Vincle mode declines instead.
      const compat = transform("const a = <style>{css}</style>;");
      expect(compat).toContain("jsxTemplate`<style>${jsxEscape(css)}</style>`");

      // For the vincle dialect the element is declined: alone in a file there
      // is nothing left to rewrite, and nested it stays JSX for the runtime to
      // answer for.
      expect(transformVincle("const a = <style>{css}</style>;")).toContain(
        'jsx("style", { children: (css) })',
      );
      const nested = transformVincle("const a = <div><style>{css}</style></div>;");
      expect(nested).toContain('jsx("style", { children: (css) })');
      expect(nested).not.toContain("jsxEscape(css)");
    });

    it("resolves the two attribute names Deno resolves differently", () => {
      // SVG2 renamed `xlink:href` to `href`, which Deno applies; `xmlnsXlink`
      // it simply lowercases, into an attribute that does not exist.
      expect(transform('const a = <use xlinkHref="#i" />;')).toContain('href="#i"');
      expect(transform("const a = <use xlinkHref={h} />;")).toContain('jsxAttr("href", h)');
      expect(transform('const a = <svg xmlnsXlink="u" />;')).toContain('xmlnsxlink="u"');

      expect(transformVincle('const a = <use xlinkHref="#i" />;')).toContain('xlink:href="#i"');
      expect(transformVincle("const a = <use xlinkHref={h} />;")).toContain(
        'jsxAttr("xlink:href", h)',
      );
      expect(transformVincle('const a = <svg xmlnsXlink="u" />;')).toContain('xmlns:xlink="u"');
    });
  });

  describe("the name handed to the runtime", () => {
    it("is the HTML name, not the authored one", () => {
      // Remapping belongs to the transform: Deno (2.9.2 and 2.9.6) calls
      // `jsxAttr("class", …)` for `className`, static or dynamic, and a
      // runtime's own helper need not remap: Preact's does not, it remaps
      // when rendering a VNode. Passing `className` through put
      // `className="box"` in the page, styling nothing.
      const seen: string[] = [];
      const spy = (name: string, value: unknown): { value: string } => {
        seen.push(name);
        return { value: `${name}="${String(value)}"` };
      };
      precompileTransform(
        `const a = <div className="box" tabIndex="0" htmlFor="i" readOnly />;`,
        "/src/app.tsx",
        { runtimeSource: RT },
        spy,
      );
      expect(seen).toEqual(["class", "tabindex", "for", "readonly"]);
    });

    it("…and the same name reaches a dynamic hole", () => {
      const out = transform(`const a = <div className={c} htmlFor={f}>x</div>;`);
      expect(out).toContain('jsxAttr("class", c)');
      expect(out).toContain('jsxAttr("for", f)');
    });
  });

  describe("trailing text is kept, in both modes", () => {
    // Deno's precompile right-trims the text that ends an element (measured
    // against 2.9.2 and 2.9.6: `<span>a </span>` → `<span>a</span>`). That
    // defect is not reproduced: the space is rendered by an HTML parser, and
    // a precompiled page must give the same bytes as the runtime path.
    const TAB = String.fromCharCode(9);

    it("compatibility mode keeps the trailing space, unlike Deno", () => {
      expect(transform("const a = <span> / </span>;")).toContain("`<span> / </span>`");
      expect(transform("const a = <span>x </span>;")).toContain("`<span>x </span>`");
      expect(transform("const a = <div>  x  </div>;")).toContain("`<div>  x  </div>`");
      expect(transform("const a = <div> </div>;")).toContain("`<div> </div>`");
      expect(transform("const a = <svg><script>var a = 1; </script></svg>;")).toContain(
        "`<svg><script>var a = 1; </script></svg>`",
      );
      expect(transform(`const a = <div>${TAB}x${TAB}</div>;`)).toContain(
        `\`<div>${TAB}x${TAB}</div>\``,
      );
    });

    it("leading and repeated spaces, and text next to an expression, survive", () => {
      expect(transform("const a = <span>  x</span>;")).toContain("`<span>  x</span>`");
      expect(transform("const a = <span>x   y </span>;")).toContain("`<span>x   y </span>`");
      expect(transform("const a = <div>x {y} </div>;")).toContain("} </div>`");
      expect(transform('const a = <span>{" / "}</span>;')).toContain('jsxEscape(" / ")');
    });

    it("the vincle dialect keeps it, like the JSX rule and the runtime path", () => {
      expect(transformVincle("const a = <span>x </span>;")).toContain("`<span>x </span>`");
      expect(transformVincle("const a = <div>  x  </div>;")).toContain("`<div>  x  </div>`");
      expect(transformVincle(`const a = <div>${TAB}x${TAB}</div>;`)).toContain(
        `\`<div>${TAB}x${TAB}</div>\``,
      );
    });
  });

  // ── Runtime integration tests ─────────────────────────────────────────────
  // These verify the transformed code actually executes and produces correct
  // HTML: the same pattern documented on /integration/precompile.
  //
  // Each test creates a custom runtime adapter (simulating the React/Hono/Preact
  // adapter from the docs), writes the transformed output to a temp file, then
  // imports and evaluates it at runtime.

  // Write test files inside the package so workspace module resolution works
  // (the package's node_modules has @vincle/core). Anchored on import.meta.dir,
  // not process.cwd(): a root-level `bun test` run would otherwise place them
  // outside the package, where "@vincle/core/*" does not resolve.
  const TMP = join(import.meta.dir, "..", `tmp/.tmp-int-${Date.now()}`);

  beforeAll(() => {
    mkdirSync(TMP, { recursive: true });
  });

  afterAll(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  describe("runtime integration: custom runtimeSource", () => {
    it("executes the precompiled output with a custom runtime adapter", async () => {
      const adapterName = `./adapter-${Math.random().toString(36).slice(2)}.ts`;
      const adapterPath = join(TMP, adapterName.slice(2));
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.ts`);

      // 1. Write the custom runtime adapter (exact pattern from docs examples)
      writeFileSync(
        adapterPath,
        [
          `export { jsxTemplate, jsxAttr, jsxEscape }`,
          `  from "@vincle/core/jsx-precompile-runtime";`,
        ].join("\n"),
      );

      // 2. Transform JSX with runtimeSource pointing to the custom adapter.
      //    `name` is in scope because we define it on the same line.
      const code = [
        `const name = "world";`,
        `export const x = <div class="hello">{name}</div>;`,
      ].join("\n");
      const result = precompileTransform(code, "/src/app.tsx", {
        runtimeSource: adapterPath,
      });
      expect(result).not.toBeNull();
      expect(result!.code).toContain(adapterPath);

      // 3. Write the transformed code to a temp file
      writeFileSync(outputPath, result!.code);

      // 4. Import and execute the generated module
      const mod = (await import(outputPath)) as { x: { value: string } };
      expect(mod.x.value).toBe('<div class="hello">world</div>');
    });

    it("works with build-time sanitization + custom runtime", async () => {
      const adapterName = `./adapter-${Math.random().toString(36).slice(2)}.ts`;
      const adapterPath = join(TMP, adapterName.slice(2));
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.ts`);

      writeFileSync(
        adapterPath,
        [
          `export { jsxTemplate, jsxAttr, jsxEscape }`,
          `  from "@vincle/core/jsx-precompile-runtime";`,
        ].join("\n"),
      );

      const code = `export const x = <a href="javascript:alert(1)">x</a>;`;
      const result = precompileTransform(
        code,
        "/src/app.tsx",
        {
          runtimeSource: adapterPath,
        },
        jsxAttr,
      );
      expect(result).not.toBeNull();

      writeFileSync(outputPath, result!.code);
      const mod = (await import(outputPath)) as { x: { value: string } };
      expect(mod.x.value).toBe('<a href="#blocked">x</a>');
    });

    it("executes dynamic attributes with a separating space (regression: glued <divtitle=…> output)", async () => {
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.ts`);
      const code = [
        `const t = "ok";`,
        `export const x = <div title={t} class="c">hi</div>;`,
        `export const y = <input disabled={true} type="text" />;`,
      ].join("\n");
      // With `jsxAttr` injected: what the plugin does for a runtime declaring the dialect,
      // the space comes from the runtime, and the output matches the runtime
      // path byte for byte.
      const result = precompileTransform(code, "/src/app.tsx", { runtimeSource: RT }, jsxAttr);
      writeFileSync(outputPath, result!.code);
      const mod = (await import(outputPath)) as {
        x: { value: string };
        y: { value: string };
      };
      expect(mod.x.value).toBe('<div title="ok" class="c">hi</div>');
      expect(mod.y.value).toBe('<input disabled type="text">');
    });

    it("an attribute the runtime drops leaves no space behind", async () => {
      // The invariant: toggling the plugin changes no byte. The transform emits
      // no separator of its own when the runtime's `jsxAttr` carries one, so a
      // dropped attribute takes its space with it.
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.tsx`);
      const runtimePath = join(TMP, `rt-${Math.random().toString(36).slice(2)}.tsx`);
      const body = [
        `const empty = null;`,
        `const off = false;`,
        `export const x = <input value={empty} />;`,
        `export const y = <input class="c" value={empty} />;`,
        `export const z = <input disabled={off} name={empty} />;`,
      ].join("\n");

      writeFileSync(runtimePath, `/** @jsxImportSource @vincle/core */\n${body}`);
      const rtMod = (await import(runtimePath)) as Record<string, unknown>;

      const result = precompileTransform(body, "/src/app.tsx", { runtimeSource: RT }, jsxAttr);
      writeFileSync(outputPath, result!.code);
      const preMod = (await import(outputPath)) as Record<string, unknown>;

      for (const key of ["x", "y", "z"]) {
        expect(await renderToString(preMod[key])).toBe(await renderToString(rtMod[key]));
      }
      expect(await renderToString(preMod["x"])).toBe("<input>");
      expect(await renderToString(preMod["y"])).toBe('<input class="c">');
    });

    it("positional plans render identically to the runtime path", async () => {
      const id = Math.random().toString(36).slice(2);
      const outputPath = join(TMP, `planfn-pre-${id}.tsx`);
      const runtimePath = join(TMP, `planfn-rt-${id}.tsx`);
      const body = [
        `const rows = [{ index: 0, text: "<a>" }, { index: 1, text: "b&c" }];`,
        `const Theme = null;`,
        `export const list = <ul>{rows.map(r => <li data-index={r.index}>{r.text}</li>)}</ul>;`,
        `export const link = <a href={Promise.resolve("/ok")}>x</a>;`,
        `export const mixed = <p>{Promise.resolve("a")}|{[<b>c</b>, "d"]}</p>;`,
        `export const comp = <div>{rows.map(r => <span>{r.text}</span>)}</div>;`,
        `export const dsih = <div dangerouslySetInnerHTML={{ __html: "<i>y</i>" }} />;`,
        `export const anim = <animate attributeName="href" values={"/ok;javascript:alert(1)"} />;`,
        `export const spread = <div id="a" {...{ class: "s", title: "t" }} />;`,
        `export const folded = <div title={rows.length > 1 ? "yes" : "no"}>{rows.length}</div>;`,
      ].join("\n");

      writeFileSync(runtimePath, `/** @jsxImportSource @vincle/core */\n${body}`);
      const rtMod = (await import(runtimePath)) as Record<string, unknown>;

      const result = precompileTransform(
        body,
        "/src/app.tsx",
        { runtimeSource: RT },
        jsxAttr,
        staticEscape,
        true,
        true,
        true,
        true,
        true,
        true,
      );
      expect(result!.code).toContain("function vinclePlan");
      writeFileSync(outputPath, result!.code);
      const preMod = (await import(outputPath)) as Record<string, unknown>;

      for (const key of ["list", "link", "mixed", "comp", "dsih", "anim", "spread", "folded"]) {
        expect(await renderToString(preMod[key])).toBe(await renderToString(rtMod[key]));
      }
      expect(await renderToString(preMod["list"])).toBe(
        '<ul><li data-index="0">&lt;a&gt;</li><li data-index="1">b&amp;c</li></ul>',
      );
    });

    it("a tab in static text survives the plugin, like every other byte", async () => {
      // `collapseJsxWhitespace` used to turn a tab into a space, which the JSX
      // compilers do not, so the same source rendered differently with the
      // plugin on, visibly inside `<pre>`.
      const TAB = String.fromCharCode(9);
      const body = [
        `export const a = <div>${TAB}x${TAB}</div>;`,
        `export const b = <pre>${TAB}x\n${TAB}y</pre>;`,
        `export const c = <div>x${TAB}y</div>;`,
      ].join("\n");
      const id = Math.random().toString(36).slice(2);

      const runtimePath = join(TMP, `rt-${id}.tsx`);
      writeFileSync(runtimePath, `/** @jsxImportSource @vincle/core */\n${body}`);
      const rtMod = (await import(runtimePath)) as Record<string, unknown>;

      const result = precompileTransform(
        body,
        "/src/app.tsx",
        { runtimeSource: RT },
        jsxAttr,
        staticEscape,
      );
      const outputPath = join(TMP, `pre-${id}.tsx`);
      writeFileSync(outputPath, `/** @jsxImportSource @vincle/core */\n${result!.code}`);
      const preMod = (await import(outputPath)) as Record<string, unknown>;

      for (const key of ["a", "b", "c"]) {
        expect(await renderToString(preMod[key])).toBe(await renderToString(rtMod[key]));
      }
      expect(await renderToString(preMod["a"])).toBe(`<div>${TAB}x${TAB}</div>`);
    });

    it("writes the separating space into the static text, whatever the runtime", () => {
      // The precompile contract: `jsxAttr` returns `name="value"` bare, so the
      // separator is the transform's to write. Verified against the reference
      // implementation: Deno 2.9.2 and 2.9.6 emits `["<input ", ">"]` for
      // `<input value={v} />`, and Preact 10.29.7 returns `""` for a nullish
      // value, which is why that pile renders `<input >`.
      //
      // Taking the space back is the runtime's job, where the tag is being
      // assembled: `@vincle/core` does, so a template of this shape renders
      // `<div>` either way. Emitting the space unconditionally is what keeps
      // the output runnable on any runtime holding the contract.
      const emitted = (renderAttr?: typeof jsxAttr): string =>
        precompileTransform(
          `const t = "ok";\nexport const x = <div title={t}>hi</div>;`,
          "/src/app.tsx",
          { runtimeSource: RT },
          renderAttr,
        )!.code;

      expect(emitted(jsxAttr)).toContain('<div ${jsxAttr("title", t)}>');
      expect(emitted()).toContain('<div ${jsxAttr("title", t)}>');
    });

    it("routes static key/ref and React-only props through jsxAttr so the runtime drops them", async () => {
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.ts`);
      const code = `export const x = <input key="k1" ref="r1" defaultValue="1" defaultChecked suppressHydrationWarning suppressContentEditableWarning title="ok" />`;
      const result = precompileTransform(code, "/src/app.tsx", {
        runtimeSource: RT,
      });
      expect(result!.code).toContain('jsxAttr("key", "k1")');
      expect(result!.code).toContain('jsxAttr("ref", "r1")');
      expect(result!.code).toContain('jsxAttr("defaultValue", "1")');
      expect(result!.code).toContain('jsxAttr("defaultChecked", true)');
      expect(result!.code).toContain('jsxAttr("suppressHydrationWarning", true)');
      expect(result!.code).toContain('jsxAttr("suppressContentEditableWarning", true)');
      writeFileSync(outputPath, result!.code);
      const mod = (await import(outputPath)) as { x: { value: string } };
      // The template has Deno's shape: a space per hole in the static text,
      // and `@vincle/core` takes back the ones its dropped attributes left.
      expect(mod.x.value).toBe('<input title="ok">');
    });

    it("wraps a precompiled child of a component in a JSX expression container (regression: literal JSXText)", async () => {
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.tsx`);
      const code = [
        `/** @jsxImportSource @vincle/core */`,
        `function Comp({ children }: { children?: unknown }) {`,
        `  return children;`,
        `}`,
        `export const x = <Comp><div>x</div></Comp>;`,
      ].join("\n");
      const result = precompileTransform(code, "/src/app.tsx", {
        runtimeSource: RT,
      });
      expect(result!.code).toContain("jsx(Comp, { children: (jsxTemplate`<div>x</div>`) })");
      writeFileSync(outputPath, result!.code);
      const mod = (await import(outputPath)) as { x: unknown };
      expect(await renderToString(mod.x)).toBe("<div>x</div>");
    });

    it("wraps precompiled fragments and dangerouslySetInnerHTML fallback children too", () => {
      const out1 = transform(`const x = <Comp><>hi</></Comp>;`);
      expect(out1).toContain('jsx(Comp, { children: ("hi") })');
      const out2 = transform(
        `const y = <div dangerouslySetInnerHTML={{ __html: h }}><span>fb</span></div>;`,
      );
      expect(out2).toContain("children: (jsxTemplate`<span>fb</span>`)");
      // Attribute expressions of a preserved element stay expression position.
      const out3 = transform(`const z = <Comp icon={<b>i</b>}>t</Comp>;`);
      expect(out3).toContain('"icon": (jsxTemplate`<b>i</b>`)');
      expect(out3).not.toContain("icon={{");
    });

    it("component children render real HTML end-to-end (regression: [object Object])", async () => {
      // The bug: the precompiled path escaped the component VNode through
      // jsxEscape → RawString("[object Object]"). The transform now leaves the
      // component element in place (Deno contract); the runtime's jsxTemplate
      // renders the VNode through the tree walk. Bun's transpiler plays the
      // role esbuild/Vite plays in the real pipeline (jsxImportSource →
      // @vincle/core/jsx-runtime).
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.tsx`);
      const code = [
        `/** @jsxImportSource @vincle/core */`,
        `const Foo = (props: { x: number }) => <b>x={props.x}</b>;`,
        `export const Page = () => <div><Foo x={1} /><span>static</span>{"dynamic"}</div>;`,
      ].join("\n");
      const result = precompileTransform(code, "/src/app.tsx", {
        runtimeSource: RT,
      });
      // The transform must NOT escape the component element.
      expect(result!.code).not.toContain("jsxEscape(<Foo");
      writeFileSync(outputPath, result!.code);
      const mod = (await import(outputPath)) as { Page: () => unknown };
      expect(await renderToString(mod.Page())).toBe(
        "<div><b>x=1</b><span>static</span>dynamic</div>",
      );
    });

    it("defers a precompiled descendant until its Provider renders", async () => {
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.tsx`);
      const code = [
        `/** @jsxImportSource @vincle/core */`,
        `import { createContext, useContext } from "@vincle/core";`,
        `export const Locale = createContext("fr");`,
        `export const Reader = () => <b>{useContext(Locale)}</b>;`,
        `export const Page = () => <Locale.Provider value="en"><section><i>static</i><Reader /></section></Locale.Provider>;`,
        `export const ListPage = () => <Locale.Provider value="de"><ul>{[0, 1].map(() => <Reader />)}</ul></Locale.Provider>;`,
      ].join("\n");
      const result = precompileTransform(
        code,
        "/src/app.tsx",
        { runtimeSource: RT },
        jsxAttr,
        staticEscape,
      );
      expect(result!.code).toContain("jsxTemplateDeferred`<section><i>static</i>");
      expect(result!.code).toContain("[0, 1].map(() => jsx(Reader, null))");
      expect(result!.code).not.toContain("jsxEscapeDeferred([0, 1].map");
      writeFileSync(outputPath, result!.code);
      const mod = (await import(outputPath)) as {
        Locale: { Provider: (props: any) => unknown };
        Reader: () => unknown;
        Page: () => unknown;
        ListPage: () => unknown;
      };
      const ordinary = jsx(mod.Locale.Provider, {
        value: "en",
        children: jsx("section", {
          children: [jsx("i", { children: "static" }), jsx(mod.Reader, {})],
        }),
      });
      expect(await renderToString(mod.Page())).toBe(await renderToString(ordinary));
      expect(await renderToString(mod.Page())).toBe("<section><i>static</i><b>en</b></section>");
      expect(await renderToString(mod.ListPage())).toBe("<ul><b>de</b><b>de</b></ul>");
    });

    it("component holes overlap under async rendering, output in document order", async () => {
      // Sibling component holes start in document order and overlap once one
      // suspends; the output is joined in document order. The gate, not a
      // timer, orders the race: the Writer cannot write before the Reader has
      // read, so the reader sees the seed every time: core shares the Scope
      // and does not arbitrate it (render.ts and tests/execution-order.test.ts
      // state awaited Scope writes race, so a 1 ms vs 5 ms margin leaned on
      // event-loop timing no contract guarantees; CI flipped it once and the
      // Set below collected two outputs). The watchdog only fires if the holes
      // ever stop overlapping. `context(id)` is deterministic across module
      // boundaries, so the test can reset the same key the module writes.
      const outputPath = join(TMP, `output-${Math.random().toString(36).slice(2)}.tsx`);
      const code = [
        `/** @jsxImportSource @vincle/core */`,
        `import { Scope } from "@vincle/core";`,
        `const KEY = Scope.key<string>("e2e:order");`,
        `// Assigned by the Writer, released by the Reader once it has read.`,
        `let releaseWriter = (): void => { throw new Error("Reader settled before the Writer started"); };`,
        `const Writer = async () => { await new Promise<void>((resolve, reject) => { const watchdog = setTimeout(() => reject(new Error("the Writer was never released: the holes did not overlap")), 1000); releaseWriter = () => { clearTimeout(watchdog); resolve(); }; }); Scope.set(KEY, "written"); return "w"; };`,
        `const Reader = async () => { await Promise.resolve(); const value = Scope.get(KEY); releaseWriter(); return value; };`,
        `export const build = () => <div><Writer /><Reader /></div>;`,
      ].join("\n");
      const result = precompileTransform(code, "/src/app.tsx", {
        runtimeSource: RT,
      });
      writeFileSync(outputPath, result!.code);
      const mod = (await import(outputPath)) as { build: () => unknown };
      const { Scope } = await import("@vincle/core");
      const KEY = Scope.key<string>("e2e:order");
      const results = new Set<string>();
      for (let i = 0; i < 5; i++) {
        results.add(
          await Scope.with(async () => {
            Scope.set(KEY, "initial");
            return String(await renderToString(mod.build()));
          }),
        );
      }
      expect(results.size).toBe(1);
      expect([...results][0]).toBe("<div>winitial</div>");
    });

    it("re-export adapter produces byte-identical transform to direct @vincle/core import", () => {
      const adapterPath = join(TMP, `adapter-reexport-${Math.random().toString(36).slice(2)}.ts`);
      writeFileSync(
        adapterPath,
        [
          `export { jsxTemplate, jsxAttr, jsxEscape }`,
          `  from "@vincle/core/jsx-precompile-runtime";`,
        ].join("\n"),
      );

      const code = `const x = <div class="hello">{name}</div>;`;
      const fromDirect = precompileTransform(code, "/src/app.tsx", {
        runtimeSource: RT,
      })!.code;
      const fromAdapter = precompileTransform(code, "/src/app.tsx", {
        runtimeSource: adapterPath,
      })!.code;

      const stripPath = (s: string) =>
        s.replace(/".*jsx(-precompile)?-runtime"/, "SRC").replace(/".*adapter-.*\.ts"/, "SRC");
      expect(stripPath(fromDirect)).toBe(stripPath(fromAdapter));
    });

    it("entities: precompiled output is byte-identical to the dynamic runtime path", async () => {
      // The invariant that matters (I-03): toggling the plugin on/off must never
      // change output. The runtime file lets Bun compile the JSX with the
      // automatic runtime (its own entity decoding); the precompiled file uses
      // our decode + escapeContent. Both must land on the same bytes.
      const body = `<div title="Tom &amp; Jerry &copy; &#169; &notreal;">Tom &amp; Jerry &lt;b&gt; &copy; &mdash; &#169; &#x27; fish & chips &notreal;</div>`;
      const rand = () => Math.random().toString(36).slice(2);

      const runtimePath = join(TMP, `rt-${rand()}.tsx`);
      writeFileSync(
        runtimePath,
        `/** @jsxImportSource @vincle/core */\nexport const html = ${body};`,
      );
      const rtMod = (await import(runtimePath)) as { html: unknown };

      const preSrc = precompileTransform(`export const html = ${body};`, "/src/app.tsx", {
        runtimeSource: RT,
      })!.code;
      const prePath = join(TMP, `pre-${rand()}.ts`);
      writeFileSync(prePath, preSrc);
      const preMod = (await import(prePath)) as { html: unknown };

      // The dynamic path answers a VNode (the single renderer), the precompiled
      // one a RawString: bytes are the comparison, and they are the invariant.
      expect(await renderToString(preMod.html)).toBe(await renderToString(rtMod.html));
    });

    it("rawtext: a static <style> is rendered by the runtime, byte-identical to the dynamic path", async () => {
      const rand = () => Math.random().toString(36).slice(2);
      const body = `<div><style>.a &gt; .b, .c:not(.d)</style></div>`;

      const runtimePath = join(TMP, `rt-${rand()}.tsx`);
      writeFileSync(
        runtimePath,
        `/** @jsxImportSource @vincle/core */\nexport const html = ${body};`,
      );
      const rtMod = (await import(runtimePath)) as { html: unknown };

      const preSrc = precompileTransform(
        `export const html = ${body};`,
        "/src/app.tsx",
        {
          runtimeSource: RT,
        },
        jsxAttr,
      )!.code;
      expect(preSrc).toContain("jsxTemplate");
      const prePath = join(TMP, `pre-${rand()}.ts`);
      writeFileSync(prePath, preSrc);
      const preMod = (await import(prePath)) as { html: unknown };

      expect(await renderToString(preMod.html)).toBe(await renderToString(rtMod.html));
    });

    it("rawtext: a <style> with a dynamic hole is handed to the runtime, not templated", async () => {
      // Escaping a hole for HTML inside rawtext is wrong (a parser decodes
      // nothing there), and escaping it correctly would take a helper the
      // precompile contract does not have. So the element is left as JSX and its
      // own runtime applies its own rule, which is also why the output must
      // still compile against a runtime that is not vincle.
      const out = precompileTransform(
        `const css = ".a{color:red}";\nexport const html = <div><style>{css}</style></div>;`,
        "/src/app.tsx",
        { runtimeSource: RT },
        jsxAttr,
      );

      expect(out!.code).not.toContain("jsxEscape(css)");
      expect(out!.code).toContain('jsx("style", { children: (css) })');
      expect(importedHelpers(out!.code)).toEqual(["jsx", "jsxTemplateDeferred"]);
    });
  });

  // ── React alias vs native name, on one element ────────────────────────────

  describe("an alias and its HTML name on the same element", () => {
    // Both spellings type-check (`VincleOverrides` declares `class` and
    // `className`), so this is reachable. The runtime resolves it: the native
    // name wins, and emitting both let the parser resolve it instead, the other
    // way round: it keeps the *first* attribute.
    const emit = (code: string): string =>
      precompileTransform(code, "/src/app.tsx", { runtimeSource: RT }, jsxAttr)!.code;

    it("keeps the native name, whichever order they are written in", () => {
      expect(emit('export const a = <div className="a" class="b">x</div>;')).toContain(
        '<div class="b">',
      );
      expect(emit('export const a = <div class="b" className="a">x</div>;')).toContain(
        '<div class="b">',
      );
    });

    it("drops the alias even when its value is dynamic", () => {
      const out = emit('export const a = <div className={x} class="b">y</div>;');
      expect(out).toContain('<div class="b">');
      expect(out).not.toContain("jsxAttr");
    });

    it("agrees with the runtime's own answer", async () => {
      // The same props through the runtime: this is the byte the template has
      // to match, and it is the reason the rule is "native wins" and not
      // "first wins".
      expect(await renderToString(jsx("div", { className: "a", class: "b", children: "x" }))).toBe(
        '<div class="b">x</div>',
      );
      expect(await renderToString(jsx("label", { htmlFor: "i", for: "j", children: "x" }))).toBe(
        '<label for="j">x</label>',
      );
    });

    it("leaves a lone alias alone", () => {
      expect(emit('export const a = <div className="only">x</div>;')).toContain(
        '<div class="only">',
      );
      expect(emit('export const a = <label htmlFor="i">x</label>;')).toContain('<label for="i">');
    });
  });

  // ── The precompile contract, as the only thing the output may import ──────

  /**
   * `jsxTemplate`, `jsxAttr` and `jsxEscape`: the three helpers Deno's
   * precompile defined and Preact and Hono also export. A generated call to
   * anything else is not a wrong byte, it is a missing import: the build breaks,
   * and only for the runtime that lacks it.
   */
  // `jsxStatic` is the dialect's additive member: emitted only when the
  // runtime is known to export it, so the import can never dangle.
  const CONTRACT = new Set(["jsx", "jsxAttr", "jsxEscape", "jsxTemplate"]);

  describe("a runtime that answers outside the contract", () => {
    // The transform accepts whatever shape a runtime's helper returns: a plain
    // string (Deno, Preact) or a `RawString` (@vincle/core). Anything else has
    // to name itself: this message is the only thing standing between a broken
    // runtime and an attribute serialized as `undefined` into a start tag.
    const code = `export const x = <div title="hi">hello</div>;`;

    it("names jsxAttr and the attribute when the shape is unknown", () => {
      const bogus = (() => 42) as unknown as Parameters<typeof precompileTransform>[3];
      expect(() => precompileTransform(code, "/src/app.tsx", { runtimeSource: RT }, bogus)).toThrow(
        /jsxAttr returned neither a string nor a \{ value: string \}.*"title".*number/s,
      );
    });

    it("says a Promise is a Promise, rather than reporting the wrong cause", () => {
      const pending = (async () => 'title="hi"') as unknown as Parameters<
        typeof precompileTransform
      >[3];
      expect(() =>
        precompileTransform(code, "/src/app.tsx", { runtimeSource: RT }, pending),
      ).toThrow(/jsxAttr returned a Promise for the static value "title"/);
    });
  });

  describe("the generated code imports only the precompile contract", () => {
    const cases: Record<string, string> = {
      "rawtext hole": "export const a = <div><style>{css}</style></div>;",
      "rawtext static": "export const a = <style>.x{'{'}color:red{'}'}</style>;",
      "script hole": "export const a = <div><script>{code}</script></div>;",
      "void with content": "export const a = <div><img>{alt}</img></div>;",
      "void bare": 'export const a = <div><img src="/a.png" /></div>;',
      "dynamic attribute": "export const a = <a href={url}>x</a>;",
      "dynamic child": "export const a = <p>{name}</p>;",
      "component child": "export const a = <p><Comp /></p>;",
      fragment: "export const a = <>{one}<b>two</b></>;",
      "array child": "export const a = <ul>{items.map((i) => <li>{i}</li>)}</ul>;",
    };

    for (const [name, code] of Object.entries(cases)) {
      it(`${name}: no helper outside the contract`, () => {
        for (const compatibility of [true, false]) {
          const out = precompileTransform(
            code,
            "/src/app.tsx",
            { runtimeSource: RT },
            compatibility ? undefined : jsxAttr,
            undefined,
            !compatibility,
          );
          if (!out) continue;
          const allowed = compatibility
            ? CONTRACT
            : new Set([...CONTRACT, "jsxTemplateDeferred", "jsxEscapeDeferred", "jsxStatic"]);
          const outside = importedHelpers(out.code).filter((h) => !allowed.has(h));
          expect(outside, `compatibility: ${compatibility}`).toEqual([]);
        }
      });
    }
  });
});

/** The named imports the transform injected, sorted. */
function importedHelpers(code: string): string[] {
  const names = new Set<string>();
  for (const m of code.matchAll(/import \{([^}]*)\} from/g)) {
    for (const part of m[1]!.split(",")) {
      const name = part.trim();
      if (name) names.add(name);
    }
  }
  return [...names].toSorted();
}
