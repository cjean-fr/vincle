import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as copyA from "../src/jsx-runtime.js";
import { renderToString as renderA } from "../src/render.js";
import { raw as rawA, rawUrl as rawUrlA, RawString, VNode } from "../src/types.js";

/**
 * Two copies of `@vincle/core` in one process (a duplicated dependency, a
 * bundle that inlines it): `instanceof` fails across them, so a node built by
 * one copy used to reach the other as an unknown object and render as
 * "[object Object]". The second copy here is the same source tree copied to a
 * temporary directory, so every module, and every class, is a distinct instance.
 */

let dir = "";
let B: {
  jsx: typeof copyA.jsx;
  jsxTemplate: typeof copyA.jsxTemplate;
  renderToString: typeof renderA;
  raw: typeof rawA;
  rawUrl: typeof rawUrlA;
  VNode: typeof VNode;
  RawString: typeof RawString;
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "vincle-copy-"));
  cpSync(join(import.meta.dir, "../src"), dir, { recursive: true });
  const rt = await import(join(dir, "jsx-runtime.ts"));
  const rs = await import(join(dir, "render.ts"));
  const ty = await import(join(dir, "types.ts"));
  B = {
    jsx: rt.jsx,
    jsxTemplate: rt.jsxTemplate,
    renderToString: rs.renderToString,
    raw: ty.raw,
    rawUrl: ty.rawUrl,
    VNode: ty.VNode,
    RawString: ty.RawString,
  };
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("two copies of the package", () => {
  test("the setup really has two distinct copies", () => {
    expect(B.VNode).not.toBe(VNode);
    expect(B.RawString).not.toBe(RawString);
    expect(B.jsx("p", {}) instanceof VNode).toBe(false);
  });

  test("an element built by copy B renders in copy A, and the reverse", async () => {
    const fromB = B.jsx("p", { class: "x", children: B.jsx("b", { children: "hi<" }) });
    expect(await renderA(fromB)).toBe('<p class="x"><b>hi&lt;</b></p>');
    const fromA = copyA.jsx("p", { children: copyA.jsx("b", { children: "yo" }) });
    expect(await B.renderToString(fromA)).toBe("<p><b>yo</b></p>");
  });

  test("a foreign element nested among native children and in a component", async () => {
    const Wrap = (p: { children?: unknown }) => copyA.jsx("section", { children: p.children });
    const tree = copyA.jsx(Wrap, { children: ["a", B.jsx("i", { children: "b" }), "c"] });
    expect(await renderA(tree)).toBe("<section>a<i>b</i>c</section>");
  });

  test("a foreign raw() stays trusted, a foreign rawUrl() stays escaped", async () => {
    expect(await renderA(copyA.jsx("div", { children: B.raw("<b>ok</b>") }))).toBe(
      "<div><b>ok</b></div>",
    );
    expect(await renderA(copyA.jsx("a", { href: B.rawUrl("javascript:go()") }))).toBe(
      '<a href="javascript:go()"></a>',
    );
    expect(await renderA(copyA.jsx("p", { title: B.raw("<x>") }))).toBe(
      await renderA(copyA.jsx("p", { title: rawA("<x>") })),
    );
  });

  test("a foreign precompiled template renders", async () => {
    const t = B.jsxTemplate(["<em>", "</em>"], "v<");
    expect(await renderA(copyA.jsx("div", { children: t }))).toBe("<div><em>v&lt;</em></div>");
  });
});

describe("the brand is not a shape test", () => {
  test("a plain object shaped like an element is not an element", async () => {
    const fake = { tag: "script", attrs: { src: "//evil" }, children: "x" };
    const out = await renderA(copyA.jsx("div", { children: fake as never }));
    expect(out).not.toContain("<script");
    expect(out).toBe("<div>[object Object]</div>");
  });

  test("a plain object shaped like raw() is not trusted markup", async () => {
    const fake = { value: "<img onerror=x>" };
    const out = await renderA(copyA.jsx("div", { children: fake as never }));
    expect(out).not.toContain("<img");
  });
});
