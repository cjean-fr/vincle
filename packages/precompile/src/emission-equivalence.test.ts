import { renderToString } from "@vincle/core";
import { jsxAttr, jsxEscape } from "@vincle/core/jsx-runtime";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import precompile from "./index.js";

/**
 * Differential fuzzer for the compiler: random JSX **source**, rendered as
 * written and precompiled, must give the same bytes, or both fail.
 *
 * `precompile-equivalence.test.ts` in `@vincle/core` draws values and compares
 * the runtime helpers. It never sees what the transform emits, where a defect
 * is one of combination: an element that renders alone and breaks next to
 * another one.
 *
 * Two differences are by design and not drawn here, because a precompiled
 * element is already markup: a component that reads the props of a child finds
 * none, and an attribute that holds a function is refused when the element is
 * created, even in a child the component never renders.
 */

// Seeded PRNG (mulberry32), as in the `@vincle/core` fuzzer.
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `VINCLE_FUZZ_SEEDS` seeds after `VINCLE_FUZZ_OFFSET`; a malformed value is refused. */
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

type Random = () => number;
const pick = <T>(items: readonly T[], r: Random): T => items[Math.floor(r() * items.length)]!;
const times = (count: number, draw: () => string): string =>
  Array.from({ length: count }, draw).join("");
/** Up to `max` draws, and seldom none: combinations are what this looks for. */
const many = (max: number, r: Random, draw: () => string): string =>
  times(r() < 0.1 ? 0 : 1 + Math.floor(r() * max), draw);

/** What every generated expression reads. `read` records the evaluation order. */
const PRELUDE = `
import { createContext, raw, useContext } from "@vincle/core";
export const log = [];
const read = (value) => (log.push(String(value)), value);
const s = "a & <b> \\"c\\"", n = 7, yes = true, no = false, nul = null;
const html = { __html: "<u>h</u>" };
const bags = {
  attrs: { id: "i", className: "k" },
  content: { children: s },
  element: { title: "t", children: <em>{s}</em> },
  html: { dangerouslySetInnerHTML: html },
  later: { title: Promise.resolve("p") },
  none: null,
};
const Item = ({ label, children }) => <i title={label}>{children}</i>;
const Fixed = () => <hr class="f" />;
const shape = (c) => (Array.isArray(c) ? c.map((x) => typeof x).join(",") : typeof c);
const Shape = ({ children }) => <kbd title={shape(children)}>{children}</kbd>;
const Later = async ({ label }) => <s>{label}</s>;
const LaterCode = async ({ label }) => <g><style>{label}</style></g>;
const Opaque = (props) => <q {...props} />;
const Taken = ({ label }) => <b>{label}</b>;
const Theme = createContext("light");
const Reader = ({ label }) => <var title={label}>{useContext(Theme)}</var>;
const Slot = ({ head, children }) => <dl>{head}{children}</dl>;
const UI = { Item, Slot };
const taken = ({ Taken }) => <p><Taken label={s} /></p>;
`;

const VALUES = [
  "s",
  "n",
  "nul",
  "yes",
  "no && s",
  'yes ? "x" : "<"',
  "`t${n}`",
  '"lit > \\" &"',
  "-3",
  "read(s)",
  "read(n)",
  "Promise.resolve(s)",
  'raw("<u>r</u>")',
  "[s, null, [n, false]]",
];

const ATTRS = [
  'title="a>b"',
  'title="&lt;x&gt; &amp;"',
  "hidden",
  'className="c"',
  'href="javascript:x"',
  'class={["a", no && "b"]}',
  'class={[no && "b", yes ? "" : "c"]}',
  'style={{ color: "red", margin: n }}',
  'key="k"',
  'xlink:href="javascript:x"',
  'data-x="line\n  break"',
  "aria-hidden={no}",
];

function genAttrs(r: Random): string {
  const seen = new Set<string>();
  return times(Math.floor(r() * 4), () => {
    const roll = r();
    const attr =
      roll < 0.5
        ? pick(ATTRS, r)
        : roll < 0.8
          ? `${pick(["id", "title", "href", "data-x", "onClick"], r)}={${pick(VALUES, r)}}`
          : roll < 0.9
            ? `{...bags.${pick(["attrs", "content", "element", "html", "later", "none"], r)}}`
            : `dangerouslySetInnerHTML={${pick(["html", "read(html)", "nul", "{ __html: n }"], r)}}`;
    // JSX refuses nothing here, but TypeScript refuses a name written twice.
    const name = attr.startsWith("{") ? attr : attr.split("=")[0]!;
    if (seen.has(name)) return "";
    seen.add(name);
    return ` ${attr}`;
  });
}

function genElement(r: Random, depth: number): string {
  const tag = pick(
    [
      "p",
      "div",
      "span",
      "svg",
      "math",
      "title",
      "script",
      "style",
      "br",
      "textarea",
      "foreignObject",
      "animate",
    ],
    r,
  );
  const attrs = genAttrs(r);
  // Two sources of content are an error, which hides the rest of the tree.
  const filled = attrs.includes("dangerouslySetInnerHTML") || attrs.includes("bags.html");
  if (tag === "br" || (filled && r() < 0.98)) {
    return `<${tag}${attrs} />`;
  }
  if (tag === "script" || tag === "style") {
    return `<${tag}${attrs}>${many(2, r, () => pick(["a &gt; b", "{s}", "{n}", '{"</script>"}'], r))}</${tag}>`;
  }
  return `<${tag}${attrs}>${many(3, r, () => genChild(r, depth - 1))}</${tag}>`;
}

function genComponent(r: Random, depth: number): string {
  const label = `label={${pick(VALUES, r)}}`;
  const child = many(3, r, () => genChild(r, depth - 1));
  return pick(
    [
      `<Item ${label} />`,
      `<Item ${label}>${child}</Item>`,
      `<Item>${child}</Item>`,
      "<Fixed />",
      `<Fixed>${child}</Fixed>`,
      `<Shape>${child}</Shape>`,
      `<Later ${label} />`,
      `<LaterCode ${label} />`,
      `<Opaque title={s}>${child}</Opaque>`,
      `<>{taken({ Taken: Item })}</>`,
      `<Taken ${label} />`,
      `<Reader ${label} />`,
      `<Theme.Provider value="dark">${child}</Theme.Provider>`,
      `<UI.Item ${label}>${child}</UI.Item>`,
      `<Slot head={<b ${label}>${child}</b>}>${child}</Slot>`,
      `<UI.Slot head={<>${child}</>} />`,
    ],
    r,
  );
}

const genTree = (r: Random): string => `<main>${times(4, () => genChild(r, 4))}</main>`;

function genChild(r: Random, depth: number): string {
  const roll = r();
  if (depth <= 0 || roll < 0.15) return pick(["text ", "a &amp; b", "\n  line\n  ", " "], r);
  if (roll < 0.27) return `{${pick(VALUES, r)}}`;
  if (roll < 0.52) return genElement(r, depth);
  if (roll < 0.78) return genComponent(r, depth);
  if (roll < 0.86) return `<>${many(2, r, () => genChild(r, depth - 1))}</>`;
  if (roll < 0.88) return `{yes && ${genElement(r, depth)}}`;
  if (roll < 0.9)
    return `{${pick(["yes", "no"], r)} ? ${genElement(r, depth)} : ${genComponent(r, depth)}}`;
  if (roll < 0.93) return `{...[n, ${genElement(r, depth)}]}`;
  return `{[1, s].map((row) => <li>{row}${genChild(r, depth - 1)}</li>)}`;
}

interface Generated {
  log: string[];
  cases: (() => unknown)[];
}

/**
 * The bytes of one case with the order its expressions ran in. Of an error,
 * only that there is one: a tree that holds two may meet either first.
 */
async function outcome(module: Generated, index: number): Promise<string> {
  module.log.length = 0;
  try {
    const html = await renderToString(module.cases[index]!());
    return `${html} [${module.log.join(", ")}]`;
  } catch {
    return "THREW";
  }
}

const MODES = {
  templates: [],
  descriptors: [true, true, true, true, true],
  positional: [true, true, true, true, true, true],
} as const;

/** Every divergence of one batch, compiled as one module per mode. */
async function divergences(seeds: number[], directory: string): Promise<string[]> {
  const sources = seeds.map((seed) => genTree(mulberry32(seed)));
  const source = `${PRELUDE}\nexport const cases = [\n${sources.map((jsx) => `() => ${jsx},`).join("\n")}\n];`;
  const load = async (name: string, code: string): Promise<Generated> => {
    const file = join(directory, `${name}-${seeds[0]}.tsx`);
    await writeFile(file, `/** @jsxImportSource @vincle/core */\n${code}`);
    return (await import(file)) as Generated;
  };
  const written = await load("written", source);
  const found: string[] = [];
  for (const [mode, helpers] of Object.entries(MODES)) {
    const compiled = precompile(
      source,
      "fuzz.tsx",
      { runtimeSource: "@vincle/core/jsx-runtime" },
      jsxAttr,
      (value) => jsxEscape(value) as { value: string },
      ...helpers,
    );
    const module = await load(mode, compiled!.code);
    for (const [index, seed] of seeds.entries()) {
      const expected = await outcome(written, index);
      const actual = await outcome(module, index);
      if (actual === expected) continue;
      found.push(
        `seed=${seed} (${mode})\n  source:      ${sources[index]}\n` +
          `  as written:  ${expected}\n  precompiled: ${actual}`,
      );
    }
  }
  return found;
}

const BATCH = 250;

describe("emission equivalence: precompiled ≡ as written", () => {
  test(
    `byte-identical output across ${SEEDS.length} random sources`,
    async () => {
      const root = join(import.meta.dir, "../tmp");
      await mkdir(root, { recursive: true });
      const directory = await mkdtemp(join(root, "emission-"));
      try {
        const failures: string[] = [];
        for (let i = 0; i < SEEDS.length; i += BATCH) {
          failures.push(...(await divergences(SEEDS.slice(i, i + BATCH), directory)));
        }
        expect(failures.length, failures.slice(0, 3).join("\n")).toBe(0);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    5000 + SEEDS.length * 5,
  );
});
