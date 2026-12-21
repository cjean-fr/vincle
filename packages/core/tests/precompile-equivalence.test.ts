import { describe, expect, test } from "bun:test";

import { escapeAttr } from "../src/escape.js";
import {
  jsxAttr,
  jsxEscape,
  jsxPlanDef,
  jsxTemplate,
  jsxTemplateDeferred,
  jsx,
  Fragment,
} from "../src/jsx-runtime.js";
import { renderToString } from "../src/render.js";
import { raw, RawString, VNode } from "../src/types.js";

/**
 * Path-equivalence fuzzer for the **third** renderer.
 *
 * `path-equivalence.test.ts` proves the static path and the tree walk emit the same
 * bytes. It says nothing about the precompile runtime: `jsxEscape`,
 * `jsxTemplate`, and Vincle's context-preserving `jsxTemplateDeferred`.
 * These helpers traverse the same value taxonomy through a third rendering
 * path that was pinned only by a hand-written case list.
 *
 * The hole such a list leaves is the class this kind of fuzzer exists to catch:
 * a value kind one path handles and the other mishandles. An array of VNodes is
 * that shape: `jsxTemplate` sends every container down its deferred path, so
 * `valueToText`, which refuses a VNode, is never asked to flatten one.
 * `@vincle/precompile` wraps every hole in `jsxEscape`, so its own
 * output never depended on that; but `jsxTemplate` is a public export, and GOAL
 * wants the precompilation brick to serve any runtime that exposes one.
 *
 * So the comparison here is per *value*, not per tree: for every shape a hole
 * can hold, the walk and all three precompile helpers must agree byte for byte.
 *
 * Values are regenerated from the seed for each path, never shared: a generator
 * and an async generator are consumed once, and handing the same one to several
 * paths would measure exhaustion instead of equivalence.
 */

// Seeded PRNG (mulberry32): same seed ⇒ same sequence ⇒ same logical value.
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The seed window: `VINCLE_FUZZ_SEEDS` seeds after `VINCLE_FUZZ_OFFSET`.
 *
 * The default window is fixed, so a CI divergence replays from the failure
 * message alone; widening the sweep takes no edit. A malformed value is
 * refused, never clamped: a NaN count loops zero times, and a fuzzer that
 * checks nothing reports green.
 */
function seedWindow(count: number): number[] {
  const read = (name: string, fallback: number, min: number): number => {
    const value = process.env[name];
    if (value === undefined || value === "") return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) {
      throw new Error(
        `[vincle fuzz] ${name} must be an integer >= ${min}, got ${JSON.stringify(value)}`,
      );
    }
    return n;
  };
  const offset = read("VINCLE_FUZZ_OFFSET", 0, 0);
  return Array.from({ length: read("VINCLE_FUZZ_SEEDS", count, 1) }, (_, i) => offset + i + 1);
}

const SEEDS = seedWindow(1000);

const TEXTS = [
  "hello world",
  "a & b < c > d",
  "\"quoted\" & 'apos'",
  "café ☕ résumé",
  "</script> injection & <div>",
  "",
];

const pick = <T>(arr: readonly T[], r: () => number): T => arr[Math.floor(r() * arr.length)]!;

function genLeaf(r: () => number): unknown {
  const roll = r();
  if (roll < 0.3) return pick(TEXTS, r);
  if (roll < 0.45) return Math.floor(r() * 1000);
  if (roll < 0.55) return BigInt(Math.floor(r() * 10000));
  if (roll < 0.68) return r() < 0.33 ? null : r() < 0.5 ? undefined : r() < 0.5;
  if (roll < 0.8) return raw("<em>" + pick(TEXTS, r) + "</em>");
  // Objects with a `toString`: both taxonomies must fall through to String().
  // The text is drawn *now*, not inside `toString`. A leaf that draws from the
  // PRNG when stringified is not the same value twice, and the comparison then
  // measures how many times each path calls `String()` instead of what it
  // emits, which is a real difference: wrap a value in an element and the static path
  // stringifies a leaf before declining on a dynamic sibling, so the walk
  // stringifies it a second time. That is wasted work on a pure `toString` and
  // invisible; it made one seed in a thousand look like a renderer divergence.
  if (roll < 0.9) {
    const text = pick(TEXTS, r);
    return { toString: () => text };
  }
  return {};
}

/** Any value a precompile hole can hold, at bounded depth. */
function genValue(r: () => number, depth: number): unknown {
  if (depth <= 0) return genLeaf(r);
  const roll = r();

  if (roll < 0.24) return genLeaf(r);

  if (roll < 0.32) {
    // Element that cannot be serialized: a dynamic child keeps it a VNode.
    const child = genValue(r, depth - 1);
    return jsx("div", { class: pick(["a", "b c"], r), children: [child] });
  }

  if (roll < 0.4) {
    // Component returning a single subtree.
    const body = genValue(r, depth - 1);
    return jsx(() => body, {});
  }

  if (roll < 0.47) {
    // Component returning an array.
    const n = 1 + Math.floor(r() * 3);
    const items = Array.from({ length: n }, () => genValue(r, depth - 1));
    return jsx(() => items, {});
  }

  if (roll < 0.54) {
    // Async component: the shape GOAL calls the distinctive one.
    const body = genValue(r, depth - 1);
    return jsx(async () => body, {});
  }

  if (roll < 0.61) {
    const n = 1 + Math.floor(r() * 3);
    const kids = Array.from({ length: n }, () => genValue(r, depth - 1));
    return jsx(Fragment, { children: kids });
  }

  if (roll < 0.73) {
    // Array: possibly nested, possibly holding VNodes. The hole that was open.
    const n = Math.floor(r() * 4);
    return Array.from({ length: n }, () => genValue(r, depth - 1));
  }

  if (roll < 0.79) {
    // Non-array sync iterable.
    const items = Array.from({ length: 1 + Math.floor(r() * 3) }, () => genValue(r, depth - 1));
    if (r() < 0.5) return new Set(items);
    return (function* () {
      for (const item of items) yield item;
    })();
  }

  if (roll < 0.87) {
    const items = Array.from({ length: 1 + Math.floor(r() * 3) }, () => genValue(r, depth - 1));
    return (async function* () {
      for (const item of items) yield item;
    })();
  }

  // A nested compiled template exercises jsxTemplateDeferred's TemplateNode
  // branch, including the render-time boundary around component holes.
  if (roll < 0.93) return jsxTemplateDeferred(["<i>", "</i>"], genValue(r, depth - 1));

  // Promise of anything: including a promise of a container.
  return Promise.resolve(genValue(r, depth - 1));
}

// ── The paths from one value to HTML ────────────────────────────────────────

const viaWalk = (v: unknown): Promise<string> => renderToString(v);

async function viaEscape(v: unknown): Promise<string> {
  const escaped = await jsxEscape(v);
  // `jsxEscape` lets a VNode through untouched by contract: the caller is the
  // rendez-vous that walks it. That is what a transform's generated code does.
  return escaped instanceof VNode ? renderToString(escaped) : escaped.value;
}

async function viaTemplate(v: unknown): Promise<string> {
  const out = await jsxTemplate(["", ""], v);
  return out.value;
}

const viaDeferredTemplate = (v: unknown): Promise<string> =>
  renderToString(jsxTemplateDeferred(["", ""], v));

// ── The same comparison, inside a rawtext element ───────────────────────────

/**
 * Why this needs its own block: the fuzzer above compares a value *in
 * isolation*, and `<script>` / `<style>` are the one context where the rule
 * changes.
 *
 * The regression that made it necessary: a hole inside rawtext was escaped for
 * HTML, so `a && b` came out `a &amp;&amp; b`, and an HTML parser never decodes
 * an entity in rawtext, so the JavaScript parser received those characters
 * literally. The tree walk had the rule, the static path was reconciled with it, and
 * the precompile path was the third renderer nobody had checked.
 *
 * There is no third copy of the rule any more, and that is what this block now
 * holds: the transform stops precompiling a rawtext element that has a dynamic
 * hole and emits the element itself as a template hole: an ordinary `jsx()`
 * call, the shape it already uses for components. So the rule stays where the
 * runtime keeps it, and the target runtime is whichever one the app compiles
 * against. The two forms below are the two sides of that: the same element,
 * rendered directly and rendered as a hole.
 */
const viaWalkRawtext = (v: unknown, tag: string): Promise<string> =>
  renderToString(jsx("div", { children: jsx(tag, { children: v }) }));

async function viaTemplateRawtext(v: unknown, tag: string): Promise<string> {
  const out = await jsxTemplate(["<div>", "</div>"], jsx(tag, { children: v }));
  return out.value;
}

// ── The same values, in a template with more than one hole ─────────────────

/**
 * A template is its static fragments interleaved with its holes, in order, and
 * the walk of that same interleaving is the oracle.
 *
 * The comparison above cannot see the interleaving: one value and two empty
 * fragments leave the loop over `values` and the `templates[i + 1]` it appends
 * pinned by nothing, so the sequencing rule: holes in document order, no
 * `Promise.all` over siblings: rests on a single hand-written case.
 *
 * `frags.length` is always `vals.length + 1`, the shape a tagged template has
 * and the only one a transform emits. A template with a spare fragment drops it,
 * which is a property of a call no transform makes.
 */
const FRAGMENTS = ["", "<p>", "</p>", "|", "<ul><li>", "</li></ul>", " & ", "\n"];

function genTemplate(r: () => number, depth: number): { frags: string[]; vals: unknown[] } {
  const n = 1 + Math.floor(r() * 4);
  // Values first, then fragments: the draw order has to be the same for every
  // path, or the two runs are not the same template.
  const vals = Array.from({ length: n }, () => genValue(r, depth));
  const frags = Array.from({ length: n + 1 }, () => pick(FRAGMENTS, r));
  return { frags, vals };
}

const viaWalkTemplate = ({
  frags,
  vals,
}: {
  frags: string[];
  vals: unknown[];
}): Promise<string> => {
  const parts: unknown[] = [];
  for (let i = 0; i < frags.length; i++) {
    parts.push(raw(frags[i]!));
    if (i < vals.length) parts.push(vals[i]);
  }
  return renderToString(parts);
};

const viaTemplateMulti = async ({
  frags,
  vals,
}: {
  frags: string[];
  vals: unknown[];
}): Promise<string> => (await jsxTemplate(frags, ...vals)).value;

const viaDeferredTemplateMulti = ({
  frags,
  vals,
}: {
  frags: string[];
  vals: unknown[];
}): Promise<string> => renderToString(jsxTemplateDeferred(frags, ...vals));

const viaPlanMulti = ({ frags, vals }: { frags: string[]; vals: unknown[] }): Promise<string> =>
  renderToString(jsxPlanDef(frags, "t".repeat(vals.length))(...vals));

// ── An animation, judged from the template that holds it ────────────────────

/**
 * `jsx()` judges `to`/`from`/`by`/`values` from the props of the element; a
 * template only has its static text and the holes around. Static values are the
 * author's, and trusted on that path alone: they are harmless here.
 */
const ANIMATED = ["to", "from", "by", "values"];
const ANIMATED_VALUES = ["javascript:alert(1)", "#;javascript:alert(1)", "user:1", "0;1", null];

function genAnimation(r: () => number) {
  const tag = pick(["animate", "set", "animateTransform", "a", "div"], r);
  const names = [
    ...(r() < 0.75 ? [pick(["attributeName", "attributename"], r)] : []),
    ...ANIMATED.filter(() => r() < 0.4),
    ...["title", "hidden"].filter(() => r() < 0.4),
  ];
  const props: Record<string, unknown> = {};
  const frags = [`<${tag}`];
  const holes: unknown[] = [];
  while (names.length > 0) {
    const name = names.splice(Math.floor(r() * names.length), 1)[0]!;
    const dynamic = r() < 0.5;
    let value: unknown;
    if (name === "hidden") value = true;
    else if (name === "title") value = pick(["a>b", ' attributeName="x" ', "it's", ""], r);
    else if (ANIMATED.includes(name)) value = dynamic ? pick(ANIMATED_VALUES, r) : "0;1";
    else value = pick(["href", "opacity"], r);
    props[name] = dynamic && r() < 0.3 ? Promise.resolve(value) : value;
    if (dynamic) {
      frags[frags.length - 1] += " ";
      holes.push(jsxAttr(name, props[name]));
      frags.push("");
    } else {
      frags[frags.length - 1] +=
        value === true ? ` ${name}` : ` ${name}="${escapeAttr(String(value))}"`;
    }
  }
  frags[frags.length - 1] += `></${tag}>`;
  return { tag, props, frags, holes };
}

describe("path equivalence: precompile ≡ tree-walk", () => {
  test(`one judgement of an animation across ${SEEDS.length} random elements`, async () => {
    for (const seed of SEEDS) {
      const { tag, props, frags, holes } = genAnimation(mulberry32(seed));
      const [walk, template] = await Promise.all([
        renderToString(jsx(tag, props)),
        renderToString(jsxTemplate(frags, ...holes)),
      ]);
      if (walk !== template) {
        throw new Error(
          `seed=${seed}\n  jsx:         ${JSON.stringify(walk)}\n  jsxTemplate: ${JSON.stringify(template)}`,
        );
      }
    }
  });

  test(`byte-identical output across ${SEEDS.length} random values`, async () => {
    const failures: {
      seed: number;
      walk: string;
      escape: string;
      template: string;
      deferred: string;
    }[] = [];

    for (const seed of SEEDS) {
      // One fresh value per path: generators are single-use.
      const [walk, escape, template, deferred] = await Promise.all([
        viaWalk(genValue(mulberry32(seed), 4)),
        viaEscape(genValue(mulberry32(seed), 4)),
        viaTemplate(genValue(mulberry32(seed), 4)),
        viaDeferredTemplate(genValue(mulberry32(seed), 4)),
      ]);
      if (walk !== escape || walk !== template || walk !== deferred) {
        failures.push({ seed, walk, escape, template, deferred });
      }
    }

    if (failures.length > 0) {
      const f = failures[0]!;
      throw new Error(
        `${failures.length}/${SEEDS.length} values diverged. First failing seed=${f.seed}\n` +
          `  tree-walk:   ${JSON.stringify(f.walk)}\n` +
          `  jsxEscape:   ${JSON.stringify(f.escape)}\n` +
          `  jsxTemplate: ${JSON.stringify(f.template)}\n` +
          `  deferred:    ${JSON.stringify(f.deferred)}`,
      );
    }
    expect(failures.length).toBe(0);
  });

  test(`byte-identical across ${SEEDS.length} multi-hole templates`, async () => {
    const failures: {
      seed: number;
      walk: string;
      template: string;
      deferred: string;
      plan: string;
    }[] = [];

    for (const seed of SEEDS) {
      const [walk, template, deferred, plan] = await Promise.all([
        viaWalkTemplate(genTemplate(mulberry32(seed), 3)),
        viaTemplateMulti(genTemplate(mulberry32(seed), 3)),
        viaDeferredTemplateMulti(genTemplate(mulberry32(seed), 3)),
        viaPlanMulti(genTemplate(mulberry32(seed), 3)),
      ]);
      if (walk !== template || walk !== deferred || walk !== plan) {
        failures.push({ seed, walk, template, deferred, plan });
      }
    }

    if (failures.length > 0) {
      const f = failures[0]!;
      throw new Error(
        `${failures.length}/${SEEDS.length} templates diverged. First failing seed=${f.seed}\n` +
          `  tree-walk:   ${JSON.stringify(f.walk)}\n` +
          `  jsxTemplate: ${JSON.stringify(f.template)}\n` +
          `  deferred:    ${JSON.stringify(f.deferred)}\n` +
          `  plan:        ${JSON.stringify(f.plan)}`,
      );
    }
    expect(failures.length).toBe(0);
  });

  test.each(["script", "style"])(
    `byte-identical inside <%s> across ${SEEDS.length} random values`,
    async (tag) => {
      const failures: { seed: number; walk: string; template: string }[] = [];

      for (const seed of SEEDS) {
        const [walk, template] = await Promise.all([
          viaWalkRawtext(genValue(mulberry32(seed), 4), tag),
          viaTemplateRawtext(genValue(mulberry32(seed), 4), tag),
        ]);
        if (walk !== template) failures.push({ seed, walk, template });
      }

      if (failures.length > 0) {
        const f = failures[0]!;
        throw new Error(
          `${failures.length}/${SEEDS.length} values diverged inside <${tag}>. First failing seed=${f.seed}\n` +
            `  tree-walk:          ${JSON.stringify(f.walk)}\n` +
            `  jsxTemplate hole:   ${JSON.stringify(f.template)}`,
        );
      }
      expect(failures.length).toBe(0);
    },
  );

  test("a hole in rawtext is not escaped for HTML", async () => {
    // The regression itself, spelled out: these are the bytes that broke.
    expect(await viaTemplateRawtext("if (a && b < c) {}", "script")).toBe(
      "<div><script>if (a && b < c) {}</script></div>",
    );
    expect(await viaTemplateRawtext("a > b", "style")).toBe("<div><style>a > b</style></div>");
  });

  test("…but the closing tag is still neutralized", async () => {
    const out = await viaTemplateRawtext("x = '</script><img onerror=alert(1)>'", "script");
    expect(out).not.toContain("</script><img");
    expect(await viaWalkRawtext("x = '</script><img onerror=alert(1)>'", "script")).toBe(out);
  });

  test("an array of VNodes renders the same through every path", async () => {
    const build = (): unknown[] => [
      jsx(() => jsx("b", { children: "one" }), {}),
      jsx(async () => jsx("i", { children: "two" }), {}),
    ];

    const expected = "<b>one</b><i>two</i>";
    expect(await viaWalk(build())).toBe(expected);
    expect(await viaEscape(build())).toBe(expected);
    expect(await viaTemplate(build())).toBe(expected);
    expect(await viaDeferredTemplate(build())).toBe(expected);
  });

  test("a nested deferred template keeps its markup through every path", async () => {
    const build = () =>
      jsxTemplateDeferred(
        ["<i>", "</i>"],
        jsx(() => "a & b", {}),
      );
    const expected = "<i>a &amp; b</i>";
    expect(await viaWalk(build())).toBe(expected);
    expect(await viaEscape(build())).toBe(expected);
    expect(await viaTemplate(build())).toBe(expected);
    expect(await viaDeferredTemplate(build())).toBe(expected);
  });

  test("jsxTemplate interleaves its static fragments around every hole shape", async () => {
    const out = await jsxTemplate(
      ["<ul>", "|", "</ul>"],
      [jsx(() => jsx("li", { children: "a" }), {})],
      new Set(["x", "y"]),
    );
    expect(out.value).toBe("<ul><li>a</li>|xy</ul>");
  });

  test("a RawString hole is not escaped twice", async () => {
    const v = raw("<b>&amp;</b>");
    expect(await viaWalk(v)).toBe("<b>&amp;</b>");
    expect(await viaEscape(v)).toBe("<b>&amp;</b>");
    expect(await viaTemplate(v)).toBe("<b>&amp;</b>");
    expect(jsxEscape(v)).toBeInstanceOf(RawString);
  });
});
