import { describe, expect, test } from "bun:test";

import { buildAttrs, serializeAttr } from "./attrs.js";
import {
  jsxTemplate,
  jsxStatic,
  jsxPlanDef,
  jsxPlanDescriptor,
  jsxPlanAttrMeta,
  jsxPlanAttrText,
  jsxPlanText,
  jsxPlanEscape,
  jsxPlanDsih,
  jsxPlanRaw,
  jsxPlanDefer,
  jsxMap,
  jsxPlanComponent,
  jsxRawText,
  jsxAttr,
  jsxEscape,
} from "./jsx-precompile-runtime.js";
import { jsx } from "./jsx-runtime.js";
import { createContext, useContext } from "./provider.js";
import { renderToString } from "./render.js";
import { Scope } from "./scope.js";
import { raw, RawString, VNode } from "./types.js";

describe("jsxStatic", () => {
  test("folds a hole-less template to a RawString", () => {
    expect((jsxStatic`<div class="x">hello</div>` as RawString).value).toBe(
      '<div class="x">hello</div>',
    );
  });

  test("returns the same RawString on every evaluation of the site", () => {
    // One allocation per call site, ever: the tagged-template spec hands the
    // same strings array to every call at the site, and it keys the cache.
    const site = () => jsxStatic`<b>bold</b>`;
    expect(site()).toBe(site());
  });

  test("two sites with identical text do not share their RawString", () => {
    const a = () => jsxStatic`<b>bold</b>`;
    const b = () => jsxStatic`<b>bold</b>`;
    expect(a()).not.toBe(b());
    expect((a() as RawString).value).toBe((b() as RawString).value);
  });

  test("an empty template folds to an empty RawString", () => {
    expect((jsxStatic`` as RawString).value).toBe("");
  });
});

describe("jsxPlanDef", () => {
  test("a script in a hole under a static <svg> is escaped as markup", async () => {
    const script = jsx("script", { children: "</script><img onerror=x>" });
    const inSvg = jsxPlanDef(["<svg>", "</svg>"], "d");
    expect(await renderToString(inSvg(script))).toBe(
      "<svg><script>&lt;/script&gt;&lt;img onerror=x&gt;</script></svg>",
    );
    const inDiv = jsxPlanDef(["<div>", "</div>"], "d");
    expect(await renderToString(inDiv(script))).toBe(
      "<div><script>\\u003c/script><img onerror=x></script></div>",
    );
  });

  test("renders attr and text holes with plan metadata", () => {
    const row = jsxPlanDef(["<li", ">", "</li>"], "at", ["data-index"]);
    expect((row(3, "<x>") as RawString).value).toBe('<li data-index="3">&lt;x&gt;</li>');
  });

  test("an absent attribute leaves no separator behind", () => {
    const el = jsxPlanDef(["<div", "", ">x</div>"], "aa", ["id", "title"]);
    expect((el(null, "a&b") as RawString).value).toBe('<div title="a&amp;b">x</div>');
    expect((el(undefined, undefined) as RawString).value).toBe("<div>x</div>");
  });

  test("URL attributes keep the runtime judgement", () => {
    const link = jsxPlanDef(["<a", ">x</a>"], "a", ["href"]);
    expect((link("javascript:alert(1)") as RawString).value).toBe('<a href="#blocked">x</a>');
  });

  test("component holes render under the eventual Provider", async () => {
    const Theme = createContext("light");
    const Reader = () => jsx("span", { children: useContext(Theme) });
    const plan = jsxPlanDef(["<div>", "</div>"], "d");
    const node = plan(jsx(Reader, null));
    const out = await renderToString(jsx(Theme.Provider, { value: "dark", children: node }));
    expect(out).toBe("<div><span>dark</span></div>");
  });

  test("arrays and promises suspend through the bounded tail", async () => {
    const plan = jsxPlanDef(["<p>", "|", "</p>"], "td");
    const out = await renderToString(
      plan(Promise.resolve("a"), [jsx("b", { children: "c" }), "d"]),
    );
    expect(out).toBe("<p>a|<b>c</b>d</p>");
  });

  test("a promise attribute resolves before serialization", async () => {
    const plan = jsxPlanDef(["<a", ">x</a>"], "a", ["href"]);
    expect(await renderToString(plan(Promise.resolve("/ok")))).toBe('<a href="/ok">x</a>');
  });
});

describe("positional plan helpers", () => {
  // The bodies below are written the way the transform emits them: holes as
  // parameters, serialization spelled out, deferral through the descriptor.
  const descriptor = jsxPlanDescriptor(["<li", ">", "</li>"], "at", ["data-index"]);
  const meta = jsxPlanAttrMeta("data-index");
  const row = (v0: unknown, v1: unknown) => {
    const t0 = jsxPlanAttrText(meta, v0, false);
    if (t0 === null) return jsxPlanDefer(descriptor, "<li", [v0, v1], 0);
    const t1 = jsxPlanText(v1);
    if (t1 === null) return jsxPlanDefer(descriptor, "<li" + t0 + ">", [v0, v1], 1);
    return jsxPlanRaw("<li" + t0 + ">" + t1 + "</li>");
  };

  test("the synchronous body matches the descriptor plan byte for byte", () => {
    const plan = jsxPlanDef(["<li", ">", "</li>"], "at", ["data-index"]);
    for (const [index, text] of [
      [3, "<x>"],
      [null, "a&b"],
      [undefined, 42],
      [0, null],
    ] as const) {
      expect((row(index, text) as RawString).value).toBe((plan(index, text) as RawString).value);
    }
  });

  test("text and attr helpers defer exactly the shapes the descriptor defers", () => {
    expect(jsxPlanText("a<b")).toBe("a&lt;b");
    expect(jsxPlanEscape("a<b & c")).toBe("a&lt;b &amp; c");
    expect(jsxPlanText(3)).toBe("3");
    expect(jsxPlanText(null)).toBe("");
    expect(jsxPlanText(raw("<b>"))).toBe("<b>");
    expect(jsxPlanText(["x<", 1, null, [raw("<b>")]])).toBe("x&lt;1<b>");
    expect(jsxPlanText(["x", [Promise.resolve("y")]])).toBeNull();
    expect(jsxPlanText(Promise.resolve("x"))).toBeNull();
    expect(jsxPlanText({ toString: () => "x" })).toBeNull();
    expect(jsxPlanAttrText(meta, "v", false)).toBe(' data-index="v"');
    expect(jsxPlanAttrText(meta, null, false)).toBe("");
    expect(jsxPlanAttrText(meta, Promise.resolve("v"), false)).toBeNull();
  });

  test("a deferred hole resumes under the eventual Provider", async () => {
    const Theme = createContext("light");
    const Reader = () => jsx("span", { children: useContext(Theme) });
    const out = await renderToString(
      jsx(Theme.Provider, { value: "dark", children: row(1, jsx(Reader, null)) }),
    );
    expect(out).toBe('<li data-index="1"><span>dark</span></li>');
  });

  test("a promise attribute defers at hole zero and resolves in place", async () => {
    expect(await renderToString(row(Promise.resolve(7), "x"))).toBe('<li data-index="7">x</li>');
  });

  test("dsih and raw finish the body", () => {
    expect(jsxPlanDsih({ __html: "<b>x</b>" })).toBe("<b>x</b>");
    expect(jsxPlanDsih(null)).toBe("");
    expect(jsxPlanRaw("<p>x</p>").value).toBe("<p>x</p>");
  });
});

describe("jsxMap", () => {
  test("concatenates synchronous rows without an intermediate array render", () => {
    const row = jsxPlanDef(["<li>", "</li>"], "t");
    const out = jsxMap(["a", "<b>"], (text) => row(text));
    expect((out as RawString).value).toBe("<li>a</li><li>&lt;b&gt;</li>");
  });

  test("component rows render under the eventual Provider", async () => {
    const Theme = createContext("light");
    const Reader = ({ label }: { label: string }) =>
      jsx("span", { children: `${label}:${useContext(Theme)}` });
    const out = jsxMap(["x", "y"], (label) => jsx(Reader, { label }));
    expect(await renderToString(jsx(Theme.Provider, { value: "dark", children: out }))).toBe(
      "<span>x:dark</span><span>y:dark</span>",
    );
  });

  test("a non-array receiver keeps its own map", () => {
    const source = { map: (cb: (v: string, i: number, a: string[]) => string) => cb("z", 0, []) };
    expect(jsxMap(source, (v) => v)).toBe("z");
  });

  test("a callback that grows the array sees the entries it started with, as .map() does", async () => {
    const grow = (map: (source: number[], row: (n: number) => unknown) => unknown) => {
      const source = [1, 2];
      return renderToString(
        map(source, (n) => {
          if (source.length < 20) source.push(n + 10);
          return jsx("i", { children: n });
        }),
      );
    };
    expect(await grow(jsxMap)).toBe(await grow((source, row) => source.map((n) => row(n))));
  });
});

describe("jsxPlanComponent", () => {
  test("calls the plan under the eventual Provider and annotates errors", async () => {
    const Theme = createContext("light");
    const plan = (label: string) =>
      jsxPlanDef(["<span>", ":", "</span>"], "tt")(label, useContext(Theme));
    const out = jsxPlanComponent(plan, "Reader", ["x"]);
    expect(await renderToString(jsx(Theme.Provider, { value: "dark", children: out }))).toBe(
      "<span>x:dark</span>",
    );
    await expect(
      renderToString(
        jsxPlanComponent(
          () => {
            throw new Error("boom");
          },
          "Boom",
          [],
        ),
      ),
    ).rejects.toThrow("[Boom] boom");
  });
});

describe("plan eligibility shapes", () => {
  test("dsih holes insert trusted HTML like jsx()", () => {
    const plan = jsxPlanDef(["<div>", "</div>"], "h");
    expect((plan({ __html: "<b>x</b>" }) as RawString).value).toBe("<div><b>x</b></div>");
    expect((plan(null) as RawString).value).toBe("<div></div>");
    expect(() => plan({ __html: 3 })).toThrow("__html must be a string");
  });

  test("animation URL-list holes are judged whole", () => {
    const plan = jsxPlanDef(["<animate", "", "/>"], "au", ["attributeName", "values"]);
    expect((plan("href", "/ok;javascript:alert(1)") as RawString).value).toBe(
      '<animate attributeName="href" values="#blocked"/>',
    );
    expect((plan("opacity", "0;1") as RawString).value).toBe(
      '<animate attributeName="opacity" values="0;1"/>',
    );
  });

  test("spread plans build the start tag from the props", async () => {
    const plan = jsxPlanDef(["<div", "></div>"], "s", [], "div");
    expect((plan({ id: "a", className: "c", hidden: false }) as RawString).value).toBe(
      '<div id="a" class="c"></div>',
    );
    expect(await renderToString(plan({ id: Promise.resolve("a") }))).toBe('<div id="a"></div>');
  });

  test("spread plans hand content to jsx()", async () => {
    const plan = jsxPlanDef(["<div", "></div>"], "s", [], "div");
    const dangerouslySetInnerHTML = { __html: "<i>y</i>" };
    expect(await renderToString(plan({ children: "<" }))).toBe("<div>&lt;</div>");
    expect(await renderToString(plan({ dangerouslySetInnerHTML }))).toBe("<div><i>y</i></div>");
    expect(() => plan({ dangerouslySetInnerHTML, children: "x" })).toThrow("cannot have both");
  });

  test("rawtext plans decide by namespace at render time", async () => {
    const script = jsxRawText("script", ["const x = ", ";"], "</script>");
    expect(
      await renderToString(jsx("div", { children: jsx("script", { children: script }) })),
    ).toBe("<div><script>const x = \\u003c/script>;</script></div>");
    const inSvg = jsxRawText("script", ["a < b"], "");
    expect(
      await renderToString(jsx("svg", { children: jsx("script", { children: inSvg }) })),
    ).toContain("a &lt; b");
  });
});

describe("jsxTemplate", () => {
  test("static template", () => {
    expect((jsxTemplate`<div class="x">hello</div>` as RawString).value).toBe(
      '<div class="x">hello</div>',
    );
  });

  test("template with escaped content", () => {
    const name = "world";
    expect((jsxTemplate`<div>${jsxEscape(name)}</div>` as RawString).value).toBe(
      "<div>world</div>",
    );
  });

  test("template with escaped content needing escaping", () => {
    expect((jsxTemplate`<div>${jsxEscape("<script>")}</div>` as RawString).value).toBe(
      "<div>&lt;script&gt;</div>",
    );
  });

  test("template with dynamic attribute", () => {
    expect((jsxTemplate`<div ${jsxAttr("class", "foo")}>text</div>` as RawString).value).toBe(
      '<div class="foo">text</div>',
    );
  });

  test("a dropped attribute leaves no space after a quoted >", () => {
    expect((jsxTemplate`<i title="a>b" ${jsxAttr("id", null)}></i>` as RawString).value).toBe(
      '<i title="a>b"></i>',
    );
  });

  test("template with multiple dynamic parts", () => {
    expect(
      (jsxTemplate`<a ${jsxAttr("href", "/page")}>${jsxEscape("click")}</a>` as RawString).value,
    ).toBe('<a href="/page">click</a>');
  });

  test("nested jsxTemplate", () => {
    const inner = jsxTemplate`<span>${jsxEscape("inner")}</span>` as RawString;
    expect((jsxTemplate`<div>${jsxEscape(inner)}</div>` as RawString).value).toBe(
      "<div><span>inner</span></div>",
    );
  });

  test("boolean attribute true", () => {
    expect((jsxTemplate`<input ${jsxAttr("disabled", true)}>` as RawString).value).toBe(
      "<input disabled>",
    );
  });

  test("boolean attribute false leaves no separator behind", () => {
    // `jsxAttr` carries the separating space, so an attribute it drops takes
    // the space with it: the byte-for-byte match with the runtime path, which
    // renders `<input disabled={false} />` as `<input>`.
    expect((jsxTemplate`<input ${jsxAttr("disabled", false)}>` as RawString).value).toBe("<input>");
  });

  test("null/undefined attribute", () => {
    expect((jsxAttr("hidden", null) as RawString).value).toBe("");
    expect((jsxAttr("hidden", undefined) as RawString).value).toBe("");
  });

  test("className mapping", () => {
    expect((jsxTemplate`<div ${jsxAttr("className", "box")}>text</div>` as RawString).value).toBe(
      '<div class="box">text</div>',
    );
  });

  test("style string attribute", () => {
    expect((jsxTemplate`<div ${jsxAttr("style", "color:red")}>text</div>` as RawString).value).toBe(
      '<div style="color:red">text</div>',
    );
  });

  test("style object attribute", () => {
    expect(
      (
        jsxTemplate`<div ${jsxAttr("style", { color: "red", fontSize: "14px" })}>text</div>` as RawString
      ).value,
    ).toBe('<div style="color:red;font-size:14px">text</div>');
  });

  test("class array", () => {
    expect((jsxTemplate`<div ${jsxAttr("class", ["a", "b"])}>text</div>` as RawString).value).toBe(
      '<div class="a b">text</div>',
    );
  });

  test("RawString pass-through", () => {
    expect((jsxTemplate`<div>${jsxEscape(raw("<b>safe</b>"))}</div>` as RawString).value).toBe(
      "<div><b>safe</b></div>",
    );
  });

  test("number value", () => {
    expect((jsxTemplate`<span>${jsxEscape(42)}</span>` as RawString).value).toBe("<span>42</span>");
  });

  test("htmlFor mapping", () => {
    expect(
      (jsxTemplate`<label ${jsxAttr("htmlFor", "email")}>Email</label>` as RawString).value,
    ).toBe('<label for="email">Email</label>');
  });

  test("blocks javascript: href", () => {
    expect((jsxAttr("href", "javascript:alert(1)") as RawString).value).toContain("#blocked");
  });

  test("blocks javascript: href via jsxTemplate", () => {
    expect(
      (jsxTemplate`<a ${jsxAttr("href", "javascript:alert(1)")}>x</a>` as RawString).value,
    ).toBe('<a href="#blocked">x</a>');
  });

  test("allows http href", () => {
    expect((jsxAttr("href", "https://example.com") as RawString).value).toBe(
      'href="https://example.com"',
    );
  });

  test("allows relative href", () => {
    expect((jsxAttr("href", "/page") as RawString).value).toBe('href="/page"');
    expect((jsxAttr("href", "#section") as RawString).value).toBe('href="#section"');
    expect((jsxAttr("href", "?query") as RawString).value).toBe('href="?query"');
  });

  test("allows mailto href", () => {
    expect((jsxAttr("href", "mailto:test@example.com") as RawString).value).toBe(
      'href="mailto:test@example.com"',
    );
  });

  test("blocks vbscript: href", () => {
    expect((jsxAttr("href", "vbscript:msgbox(1)") as RawString).value).toContain("#blocked");
  });

  test("safe src is unaffected", () => {
    expect((jsxAttr("src", "/image.png") as RawString).value).toBe('src="/image.png"');
  });

  test("blocks javascript: src", () => {
    expect((jsxAttr("src", "javascript:alert(1)") as RawString).value).toContain("#blocked");
  });

  test("non-URL attribute is not checked", () => {
    expect((jsxAttr("id", "javascript:is-ok-here") as RawString).value).toBe(
      'id="javascript:is-ok-here"',
    );
  });

  test("allows javascript: in srcset (no JS execution vector)", () => {
    expect((jsxAttr("srcSet", "javascript:alert(1) 1x") as RawString).value).toBe(
      'srcset="javascript:alert(1) 1x"',
    );
  });

  test("safe srcset is unaffected", () => {
    expect((jsxAttr("srcSet", "/img.png 1x, /img2.png 2x") as RawString).value).toContain(
      "/img.png",
    );
  });
});

// ── jsxAttr: the async wrapper ─────────────────────────────────────────────
//
// The value taxonomy lives in `serializeAttr` (`attrs.ts`): pinned there, once,
// in `attrs.test.ts`. What remains here is the wrapper's own contract: a
// promised value recurses per attribute (where `buildAttrsAsync` resolves the
// batch), and everything else is delegated.
//
// This used to be a second attribute serializer tested for equivalence against
// `buildAttrs`. The two drifted four times. In one case,
// `jsxAttr('x"><script>', v)` closed the start tag and enabled injection.
// The equivalence suite died with
// the duplication; the taxonomy is tested once, the static path's inline copy is kept
// aligned by the residual equivalence below.

describe("jsxAttr: the async wrapper", () => {
  test("a promised value is awaited, not stringified", async () => {
    expect((await jsxAttr("href", Promise.resolve("/late"))).value).toBe('href="/late"');
  });

  test("a promised value is still checked for an unsafe scheme", async () => {
    expect((await jsxAttr("href", Promise.resolve("javascript:alert(1)"))).value).toBe(
      'href="#blocked"',
    );
  });

  test("a function throws: the taxonomy throws, the wrapper propagates", () => {
    expect(() => jsxAttr("onClick", () => {})).toThrow(/not serializable/);
  });

  test("a RawString passes through untouched", () => {
    expect((jsxAttr("title", raw("<b>trusted</b>")) as RawString).value).toBe(
      'title="<b>trusted</b>"',
    );
  });
});

// ── Residual equivalence: buildAttrs ≡ serializeAttr ────────────────────────
//
// `buildAttrs` stays inline on purpose: delegation costs the static path 13–16% (the
// RawString allocation per attribute is the price, not the branch). That leaves
// two copies of the value taxonomy in the engine: the inline one and
// `serializeAttr`. The tables (`attrMeta`, style/class helpers, escape) are
// shared, so only the branch order can drift. This case list keeps the inline
// copy honest.

describe("buildAttrs ≡ serializeAttr", () => {
  /**
   * `buildAttrs` emits ` name="v"`; `serializeAttr` emits `name="v"`.
   *
   * The tag is one that animates nothing: an animation judges `values`/`to`/
   * `from`/`by` as URLs, which is the one shape where the two paths are allowed
   * to differ — and it cannot reach `serializeAttr`, since `@vincle/precompile`
   * declines those elements rather than inlining them.
   */
  const viaBuildAttrs = async (key: string, value: unknown): Promise<string> =>
    (await buildAttrs({ [key]: value }, "div")).trimStart();
  const viaSerializeAttr = (key: string, value: unknown): string => serializeAttr(key, value).value;

  const CASES: [string, unknown][] = [
    ["onClick", 'alert("x") & 1'],
    ["onClick", 42],
    ["class", "foo"],
    ["className", "foo"],
    ["class", ["a", "", "b"]],
    ["href", "javascript:alert(1)"],
    ["href", "java\tscript:alert(1)"],
    ["href", "/page"],
    ["href", "recherche?q=café:test"],
    ["data", "javascript:alert(1)"],
    ["style", { backgroundColor: "red" }],
    ["style", { "color:red;position": "fixed" }],
    ["disabled", true],
    ["disabled", false],
    ["buffer", true],
    ["buffer", false],
    ["sanitize", true],
    ["sanitize", false],
    ["data-active", true],
    ["data-active", false],
    ["title", "a & b < c"],
    ["title", raw("<b>trusted</b>")],
    ["tabIndex", 3],
    ["style", raw("color:red")],
    ["style", new Date(0)],
    ['x"><script>alert(1)</script>', "y"],
    ["a b", "y"],
    ["a=b", "y"],
  ];

  for (const [key, value] of CASES) {
    test(`${key}=${JSON.stringify(value) ?? String(value)}`, async () => {
      expect(viaSerializeAttr(key, value)).toBe(await viaBuildAttrs(key, value));
    });
  }

  // Equivalence alone would be satisfied by both paths being wrong, so the
  // shape that used to break out of the tag is pinned to its value too.
  test("a hostile name produces nothing at all", async () => {
    expect(viaSerializeAttr('x"><script>', "y")).toBe("");
    expect(await viaBuildAttrs('x"><script>', "y")).toBe("");
  });
});

// ── The async surface ──────────────────────────────────────────────────────
//
// `jsxEscape` handles arrays, iterables, async iterables and promises; that is
// the "async is native, the developer asks for nothing" promise on the
// precompiled path. None of it was covered: `escapeArray`, `collectAsyncIterable`
// and `jsxTemplate`'s promise branch were three untested functions: including
// the call a precompiled list page spends most of its time in.
//
// Every case below is checked against the same value rendered through the VNode
// engine, because "it produces something" is not the contract: "it produces the
// same document" is.

describe("jsxEscape: synchronous collections", () => {
  const value = async (v: unknown): Promise<string> => {
    const r = await jsxEscape(v);
    if (r instanceof VNode) throw new Error("unexpected VNode from jsxEscape");
    return renderToString(r);
  };

  test("an array is concatenated, each item escaped", async () => {
    expect(await value(["a & b", 1, null, undefined, false, true, 2n])).toBe("a &amp; b12");
  });

  test("primitive array holes preserve numeric text and escape symbol descriptions", async () => {
    expect(await value([NaN, Infinity, -Infinity, -0, Symbol("<&>"), 2n])).toBe(
      "NaNInfinity-Infinity0Symbol(&lt;&amp;&gt;)2",
    );
  });

  test("nested arrays flatten", async () => {
    expect(await value([["a", ["b", ["c"]]], "d"])).toBe("abcd");
  });

  test("a RawString inside an array is not re-escaped", async () => {
    expect(await value(["<", raw("<b>x</b>"), ">"])).toBe("&lt;<b>x</b>&gt;");
  });

  test("a non-array iterable is drained", async () => {
    expect(await value(new Set(["a", "<b>"]))).toBe("a&lt;b&gt;");
    // A Map yields `[key, value]` pairs, which are arrays, so they flatten.
    expect(await value(new Map([["k", "v"]]))).toBe("kv");
    function* gen() {
      yield "x";
      yield 1;
    }
    expect(await value(gen())).toBe("x1");
  });

  test("an empty collection produces nothing", async () => {
    expect(await value([])).toBe("");
    expect(await value(new Set())).toBe("");
  });
});

describe("jsxEscape: promises and async iterables", () => {
  const value = async (v: unknown): Promise<string> => {
    const r = await jsxEscape(v);
    if (r instanceof VNode) throw new Error("unexpected VNode from jsxEscape");
    return renderToString(r);
  };

  test("a promise is awaited and its result escaped", async () => {
    expect(await value(Promise.resolve("a & b"))).toBe("a &amp; b");
    expect(await value(Promise.resolve(raw("<b>x</b>")))).toBe("<b>x</b>");
  });

  test("a promise of a promise is flattened", async () => {
    expect(await value(Promise.resolve().then(() => Promise.resolve("deep")))).toBe("deep");
  });

  test("a promise of an array is escaped item by item", async () => {
    expect(await value(Promise.resolve(["<", "a"]))).toBe("&lt;a");
  });

  // The bail-to-async path: everything before the first promise is already final
  // text and must survive verbatim, in order, however many promises follow.
  test("an array mixing sync and async keeps document order", async () => {
    expect(await value(["a", Promise.resolve("b"), "c", Promise.resolve("d"), "e"])).toBe("abcde");
  });

  test("a promise in first position still keeps the tail", async () => {
    expect(await value([Promise.resolve("a"), "b", "c"])).toBe("abc");
  });

  test("a slow item does not overtake a fast one that follows it", async () => {
    const slow = Promise.withResolvers<string>();
    const fast = Promise.withResolvers<string>();
    const rendered = value([slow.promise, fast.promise]);
    fast.resolve("fast");
    slow.resolve("slow");
    expect(await rendered).toBe("slowfast");
  });

  test("an async iterable is drained in order", async () => {
    async function* gen() {
      yield "a";
      yield await Promise.resolve("b");
      yield ["c", Promise.resolve("d")];
      yield raw("<i>e</i>");
    }
    expect(await value(gen())).toBe("abcd<i>e</i>");
  });

  test("an async iterable yielding nothing produces nothing", async () => {
    async function* empty(): AsyncGenerator<string> {}
    expect(await value(empty())).toBe("");
  });

  test("a rejection propagates instead of being swallowed", async () => {
    await expect(renderToString(jsxEscape(Promise.reject(new Error("boom"))))).rejects.toThrow(
      "boom",
    );
    await expect(
      renderToString(jsxEscape(["ok", Promise.reject(new Error("boom"))])),
    ).rejects.toThrow("boom");
  });
});

describe("jsxTemplate: promise holes", () => {
  const value = (v: unknown): Promise<string> => renderToString(v);

  test("a promised hole is awaited, and the static parts stay put", async () => {
    expect(await value(jsxTemplate`<p>${jsxEscape(Promise.resolve("x & y"))}</p>`)).toBe(
      "<p>x &amp; y</p>",
    );
  });

  test("the prefix before the first promise is preserved verbatim", async () => {
    expect(
      await value(
        jsxTemplate`<a ${jsxAttr("href", "/p")}>${jsxEscape("sync")}|${jsxEscape(Promise.resolve("async"))}</a>`,
      ),
    ).toBe('<a href="/p">sync|async</a>');
  });

  test("several promised holes interleave with their templates in order", async () => {
    expect(
      await value(
        jsxTemplate`[${jsxEscape(Promise.resolve("1"))}|${jsxEscape(Promise.resolve("2"))}|${jsxEscape("3")}]`,
      ),
    ).toBe("[1|2|3]");
  });

  test("a promised attribute lands inside the tag", async () => {
    expect(await value(jsxTemplate`<a ${jsxAttr("href", Promise.resolve("/late"))}>x</a>`)).toBe(
      '<a href="/late">x</a>',
    );
  });

  test("a raw promise hole, not wrapped in jsxEscape: is awaited too", async () => {
    expect(await value(jsxTemplate`<p>${Promise.resolve(raw("<b>x</b>"))}</p>`)).toBe(
      "<p><b>x</b></p>",
    );
  });

  test("a rejected hole rejects the template", async () => {
    await expect(
      renderToString(jsxTemplate`<p>${Promise.reject(new Error("boom"))}</p>`),
    ).rejects.toThrow("boom");
  });
});

// ── VNode holes: the Deno/Preact precompile contract ──────────────────────
//
// The transform leaves component elements in place (`jsxTemplate`(…, `<Foo/>`,
// …)); the compiler turns them into `jsx(Foo, …)` VNodes. `jsxEscape` must let
// a VNode pass through untouched: it is markup to render, not a value to
// escape, and `jsxTemplate` renders it through the tree walk. Stringifying
// the VNode was the `[object Object]` bug that broke every component once the
// precompile plugin was enabled.

describe("jsxEscape: VNode contract", () => {
  test("a VNode passes through untouched, not stringified", () => {
    const vnode = jsx("div", { children: "x" });
    expect(jsxEscape(vnode)).toBe(vnode);
  });

  test("a VNode inside an array passes through the escape walk", async () => {
    const vnode = jsx("b", { children: "bold" });
    expect(await renderToString(jsxEscape(["a ", vnode, " c"]))).toBe("a <b>bold</b> c");
  });
});

describe("jsxTemplate: returned by an async component", () => {
  test("a script or style in it follows the rules of the place it lands in", async () => {
    const css = "</style><img onerror=x>";
    const Later = async () => jsxTemplate`<g>${jsx("style", { children: css })}</g>`;
    expect(await renderToString(jsx("svg", { children: jsx(Later, {}) }))).toBe(
      "<svg><g><style>&lt;/style&gt;&lt;img onerror=x&gt;</style></g></svg>",
    );
  });
});

describe("jsxTemplate: VNode holes", () => {
  const value = (v: unknown): Promise<string> => renderToString(v);

  test("a component hole renders its markup", async () => {
    const Foo = ({ x }: { x: number }) => jsx("b", { children: `x=${x}` });
    expect(await value(jsxTemplate`<div>${jsx(Foo, { x: 1 })}</div>`)).toBe(
      "<div><b>x=1</b></div>",
    );
  });

  test("an async component hole is awaited", async () => {
    const AsyncFoo = async () => {
      await Promise.resolve();
      return jsx("i", { children: "late" });
    };
    expect(await value(jsxTemplate`<div>${jsx(AsyncFoo, {})}</div>`)).toBe(
      "<div><i>late</i></div>",
    );
  });

  test("a component hole inside an array renders", async () => {
    const Li = () => jsx("li", { children: "item" });
    expect(await value(jsxTemplate`<ul>${jsxEscape([jsx(Li, {}), jsx(Li, {})])}</ul>`)).toBe(
      "<ul><li>item</li><li>item</li></ul>",
    );
  });

  test("a raw JSX element expression, not wrapped in jsxEscape: renders", async () => {
    // What the transform emits for `{<Foo/>}`: jsxEscape around the expression,
    // whose result is the VNode.
    const Foo = () => jsx("span", { children: "hi" });
    expect(await value(jsxTemplate`<div>${jsxEscape(jsx(Foo, {}))}</div>`)).toBe(
      "<div><span>hi</span></div>",
    );
  });

  test("a conditional expression yielding a component renders", async () => {
    const Foo = () => jsx("span", { children: "foo" });
    const tpl = (cond: boolean) => jsxTemplate`<div>${jsxEscape(cond ? jsx(Foo, {}) : null)}</div>`;
    expect(await value(tpl(true))).toBe("<div><span>foo</span></div>");
    expect(await value(tpl(false))).toBe("<div></div>");
  });

  // Sibling holes follow the same rule as the tree walk: they start in
  // document order and overlap once one suspends; the output is joined in
  // document order. A `Scope.set` that awaits is not visible to a faster
  // right sibling: core shares the Scope and does not arbitrate it.
  test("component holes overlap once one suspends; output keeps document order", async () => {
    const KEY = Scope.key<string>("precompile-order");
    const read = Promise.withResolvers<void>();
    const Writer = async () => {
      await read.promise;
      Scope.set(KEY, "written");
      return "w";
    };
    const Reader = async () => {
      await Promise.resolve();
      const observed = Scope.get(KEY);
      read.resolve();
      return observed;
    };

    const build = () => jsxTemplate`<div>${jsx(Writer, {})}${jsx(Reader, {})}</div>`;

    const html = await Scope.with(() => {
      Scope.set(KEY, "initial");
      return value(build());
    });
    expect(html).toBe("<div>winitial</div>");
  });

  test("the same tree renders identically through precompile and tree walk", async () => {
    const KEY = Scope.key<string>("precompile-equivalence");
    let read = Promise.withResolvers<void>();
    const Writer = async () => {
      await read.promise;
      Scope.set(KEY, "w");
      return "W";
    };
    const Reader = async () => {
      await Promise.resolve();
      const observed = Scope.get(KEY);
      read.resolve();
      return observed;
    };

    const viaPrecompile = () => jsxTemplate`<p>${jsx(Writer, {})}|${jsx(Reader, {})}</p>`;
    const viaTreeWalk = () => jsx("p", { children: [jsx(Writer, {}), "|", jsx(Reader, {})] });

    const a = await Scope.with(async () => {
      Scope.set(KEY, "i");
      return value(viaPrecompile());
    });
    read = Promise.withResolvers<void>();
    const b = await Scope.with(async () => {
      Scope.set(KEY, "i");
      return renderToString(viaTreeWalk());
    });
    expect(a).toBe(b);
    // The reader releases the writer only after reading the initial value.
    expect(a).toBe("<p>W|i</p>");
  });
});

// ── An animation under a third-party precompile ─────────────────────────────
//
// Deno's transform inlines static attributes into the template and calls
// `jsxAttr` with one attribute and no tag, so the element is only known to
// `jsxTemplate`. Each case is the template such a transform emits, set against
// the same element rendered through `jsx`: the two must agree, refusal included.

describe("jsxTemplate judges an animation from its start tag, as jsx does", () => {
  const bad = "javascript:alert(1)";
  const outcome = async (build: () => unknown): Promise<string> => {
    try {
      return await renderToString(build());
    } catch (e) {
      return `throws ${(e as { code?: string }).code}`;
    }
  };

  const CASES: [string, () => unknown, () => unknown][] = [
    [
      "a static target, a dynamic value",
      () => jsxTemplate(['<animate attributeName="href" ', "></animate>"], jsxAttr("values", bad)),
      () => jsx("animate", { attributeName: "href", values: bad }),
    ],
    [
      "a value list",
      () =>
        jsxTemplate(
          ['<animate attributeName="href" ', "></animate>"],
          jsxAttr("values", `#;${bad}`),
        ),
      () => jsx("animate", { attributeName: "href", values: `#;${bad}` }),
    ],
    [
      "the target after the value",
      () => jsxTemplate(["<animate ", ' attributeName="href"></animate>'], jsxAttr("to", bad)),
      () => jsx("animate", { to: bad, attributeName: "href" }),
    ],
    [
      "a '>' in a static value before the hole",
      () =>
        jsxTemplate(
          ['<animate title="a>b" attributeName="href" ', "></animate>"],
          jsxAttr("to", bad),
        ),
      () => jsx("animate", { title: "a>b", attributeName: "href", to: bad }),
    ],
    [
      "a handler target, a dynamic value",
      () => jsxTemplate(['<set attributeName="onclick" ', "></set>"], jsxAttr("to", "alert(1)")),
      () => jsx("set", { attributeName: "onclick", to: "alert(1)" }),
    ],
    [
      "a promised target",
      () =>
        jsxTemplate(
          ["<animate ", " ", "></animate>"],
          jsxAttr("attributeName", Promise.resolve("href")),
          jsxAttr("values", bad),
        ),
      () => jsx("animate", { attributeName: Promise.resolve("href"), values: bad }),
    ],
    [
      "a property animation",
      () =>
        jsxTemplate(
          ["<animate ", " ", "></animate>"],
          jsxAttr("attributeName", "opacity"),
          jsxAttr("values", "0;1;0"),
        ),
      () => jsx("animate", { attributeName: "opacity", values: "0;1;0" }),
    ],
    [
      "an animation of nothing",
      () => jsxTemplate(["<animate ", "></animate>"], jsxAttr("values", bad)),
      () => jsx("animate", { values: bad }),
    ],
    [
      "the same names off an animation",
      () => jsxTemplate(['<div attributeName="href" ', "></div>"], jsxAttr("to", "user:1")),
      () => jsx("div", { attributeName: "href", to: "user:1" }),
    ],
  ];

  for (const [name, template, element] of CASES) {
    test(name, async () => {
      expect(await outcome(template)).toBe(await outcome(element));
    });
  }

  test("a hole whose start tag cannot be read is judged as in an animation, whatever the tag", async () => {
    const around = ["animate", "div"].flatMap((tag) => [
      ["", ""],
      ["</p ", ">"],
      [`<${tag} `, ""],
      [`<${tag} `, " "],
      [`<${tag}> `, `</${tag}>`],
      [`<${tag} title='>'> `, `</${tag}>`],
      [`<${tag} title="`, `"></${tag}>`],
      [`<${tag} title='x `, `'></${tag}>`],
      [`<${tag} title=`, `></${tag}>`],
      [`<${tag} title = `, `></${tag}>`],
      [`<${tag} title=x`, `></${tag}>`],
      [`<${tag} title=x="y"`, `></${tag}>`],
      [`<${tag} title="x `, `></${tag}>`],
      [`<${tag} attributeName="href" title="a<b" `, `></${tag}>`],
      [`<${tag} attributeName="href" title="a<b>c" `, `></${tag}>`],
      [`<${tag} title='a <b c' `, ` attributeName="href"></${tag}>`],
      [`<${tag} `, `" title="></${tag}>`],
      [`<${tag} x= title="a>b" `, `></${tag}>`],
    ]);
    const unjudged: string[] = [];
    for (const [before, after] of around) {
      const html = await outcome(() => jsxTemplate([before!, after!], jsxAttr("to", bad)));
      if (html !== `${before}to="#blocked"${after}`) unjudged.push(html);
    }
    expect(unjudged).toEqual([]);
  });

  test("a target glued to the value before it still counts", async () => {
    const parts = ['<animate title="x"attributeName="href" ', "></animate>"];
    expect(await outcome(() => jsxTemplate(parts, jsxAttr("to", bad)))).toContain('to="#blocked"');
  });

  test("the URL case is the one judged", async () => {
    expect(await outcome(CASES[0]![1])).toBe(
      '<animate attributeName="href" values="#blocked"></animate>',
    );
    expect(await outcome(CASES[4]![1])).toBe('<set attributeName="onclick" to="alert(1)"></set>');
    expect(await outcome(CASES[8]![1])).toBe('<div attributeName="href" to="user:1"></div>');
  });

  test("a hole whose start tag cannot be read is judged as the worst element", async () => {
    expect(await outcome(() => jsxTemplate(["", ""], jsxAttr("values", bad)))).toBe(
      'values="#blocked"',
    );
  });
});

describe("primitive template holes", () => {
  test("escapes strings and preserves numeric text next to trusted markup", async () => {
    const value = jsxTemplate`<p>${"<&>"}${0}${-0}${NaN}${Infinity}${42n}${raw("<b>ok</b>")}</p>`;
    expect(await renderToString(value)).toBe("<p>&lt;&amp;&gt;00NaNInfinity42<b>ok</b></p>");
  });

  test("keeps empty text spacing outside attribute separators", async () => {
    expect(await renderToString(jsxTemplate`<p>a ${""}b ${null}c</p>`)).toBe("<p>a b c</p>");
    expect(await renderToString(jsxTemplate`<input ${""}>`)).toBe("<input>");
  });
});
