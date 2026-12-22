import { renderToString } from "@vincle/core";
import { jsxAttr, jsxEscape } from "@vincle/core/jsx-runtime";
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import precompile from "./index.js";

const runtimeSource = "@vincle/core/jsx-runtime";

function compile(source: string, positional = false): string {
  const result = precompile(
    source,
    "fixture.tsx",
    { runtimeSource },
    jsxAttr,
    (value) => {
      const escaped = jsxEscape(value);
      if ("value" in escaped && typeof escaped.value === "string") return escaped.value;
      throw new Error("Expected static text to escape synchronously");
    },
    true,
    true,
    true,
    true,
    true,
    positional,
  );
  if (!result) throw new Error("Expected JSX to precompile");
  return result.code;
}

describe("precompile plans", () => {
  for (const [syntax, fused] of [
    ["rows.map(row => <li>{row}</li>)", true],
    ["rows.map(row => { return <li>{row}</li>; })", true],
    ["rows.map(function (row) { return <li>{row}</li>; })", true],
    ["rows.map(row => <>{row}</>)", true],
    ["rows.map(row => { return <>{row}</>; })", true],
    ['rows["map"](row => <li>{row}</li>)', false],
    ["rows.flatMap(row => <li>{row}</li>)", false],
    ["rows.map(row => <li>{row}</li>, receiver)", false],
    ["rows.map(renderRow)", false],
    ["rows.map(row => row.label)", false],
    ["rows.map(row => { note(row); return <li>{row}</li>; })", false],
    ["rows.map(row => { if (row) return <li>{row}</li>; })", false],
  ] as const) {
    it(`${fused ? "fuses" : "keeps"} ${syntax}`, () => {
      const code = compile(`export const list = <ul>{${syntax}}</ul>;`);
      if (fused) expect(code).toContain("jsxMap(rows,");
      else expect(code).not.toContain("jsxMap(");
    });
  }

  for (const [definition, props, planned] of [
    ["export function Item({ label }) { return <li>{label}</li>; }", 'label="one"', true],
    ["export default function Item({ label }) { return <li>{label}</li>; }", 'label="one"', true],
    ["export const Item = ({ label: text }) => <li>{text}</li>;", 'label="one"', true],
    ["const Item = function ({ label }) { return <>{label}</>; };", 'label="one"', true],
    [
      'const Item = ({ "data-label": text = "none" }) => <li>{text}</li>;',
      'data-label="one"',
      true,
    ],
    ["const Item = props => <li>{props.label}</li>;", 'label="one"', false],
    ["const Item = ({ [field]: label }) => <li>{label}</li>;", 'label="one"', false],
    ["const Item = ({ ...rest }) => <li>{rest.label}</li>;", 'label="one"', false],
    ["const Item = ({ entry: { label } }) => <li>{label}</li>;", "entry={data}", false],
    ["const Item = ({ label = <b>none</b> }) => <li>{label}</li>;", "", false],
    ["function Item({ label }, context) { return <li>{label}</li>; }", 'label="one"', false],
    ["function Item({ label }) { note(label); return <li>{label}</li>; }", 'label="one"', false],
    ["const Item = ({ label }) => label;", 'label="one"', false],
    ["const Item = ({ a, b }) => <li>{a}{b}</li>;", "b={readB()} a={readA()}", false],
    ["const Item = ({ label }) => <li>{label}</li>;", 'label="one" extra={note()}', false],
    ["const Item = ({ label }) => <li>{label}</li>;", "{...props}", false],
  ] as const) {
    it(`${planned ? "plans" : "keeps the call for"} ${definition} with <Item ${props} />`, () => {
      const code = compile(`${definition} export const item = <Item ${props} />;`);
      if (planned) expect(code).toContain('jsxPlanComponent(vinclePlanC0, "Item",');
      else expect(code).toContain("jsx(Item,");
    });
  }

  it("emits an element at most twice, however deep it is nested", () => {
    const depth = 12;
    const nest = (open: string, close: string) => open.repeat(depth) + "{x}" + close.repeat(depth);
    const source = `const Mark = () => <hr />;
      const Late = ({ children, title }) => <p title={title}>{children}</p>;
      export const a = ${nest('<div {...props}><b class="k">', "</b> text</div>")};
      export const b = ${nest('<Mark><b class="k">', "</b></Mark>")};
      export const c = ${nest('<Late><b class="k">', "</b></Late>")};`;
    let emitted = 0;
    const countingAttr: typeof jsxAttr = (name, value) => {
      emitted++;
      return jsxAttr(name, value);
    };
    precompile(
      source,
      "fixture.tsx",
      { runtimeSource },
      countingAttr,
      jsxEscape as never,
      true,
      true,
      true,
      true,
      true,
      true,
    );
    expect(emitted).toBeGreaterThanOrEqual(3 * depth);
    expect(emitted).toBeLessThanOrEqual(2 * 3 * depth);
  });

  it("keeps literal folds, dynamic fallbacks and nested plans byte-identical to JSX", async () => {
    const cases = {
      literals:
        "<p title={`sample`} data-negative={-2} data-positive={+3}>{`name`}{-2}{+3}{null}{false}{undefined}</p>",
      classes:
        '<div class={["card", , false, 2, +3, null, active && "on", active && 10, active ? "yes" : 4]} />',
      nestedClasses: '<div class={["card", [null, , 2, active && "on"], active ? "yes" : "no"]} />',
      dynamicClasses: '<div class={["card", active ? data : "no", active && data]} />',
      styles: '<p style={{ "margin-top": 2, opacity: 0.5 }} />',
      dynamicStyles: '<p style={{ ["color"]: tone, ...otherStyle, padding: size }} />',
      attributes: "<input disabled={active ? true : false} title={active ? `item` : data} />",
      text: '<p>{active ? `text` : "other"}|{`value ${data}`}|{active ? data : ""}</p>',
      spread: '<div id="card" hidden {...{ hidden: false, class: "card" }} title={data} />',
      mapping: '<ol>{["one", "two"].map(value => { return <li>{value}</li>; })}</ol>',
      sparseMapping: `<ol>{sparse.map((value, index) => <li>{read(\`row:\${index}:\${value}\`)}</li>)}</ol>`,
      components: "<div><Badge /><Label tone={tone}>{data}</Label><Label>{data}</Label></div>",
      order: '<Order b={read("b")} a={read("a")} />',
      defaulted: "<Defaulted />",
      asyncComponent: "<AsyncLabel label={data} />",
    };
    const source = `
      const data = "A & B", tone = "navy", size = 2, otherStyle = { margin: 0 };
      const sparse = [, "two", undefined];
      const Badge = () => <span>New</span>;
      const Label = ({ tone = "black", children }) => <span style={{ color: tone }}>{children}</span>;
      const Order = ({ a, b }) => <p>{a}{b}</p>;
      const Defaulted = ({ "data-label": label = "default" }) => <b>{label}</b>;
      const AsyncLabel = async ({ label }) => <i>{label}</i>;
      const read = x => (calls.push(x), x);
      export const calls = [];
      ${Object.entries(cases)
        .map(([key, jsx]) => `export const ${key} = active => ${jsx};`)
        .join("\n")}
    `;
    const directory = await mkdtemp(join(import.meta.dir, "../tmp-plans-"));
    try {
      const reference = join(directory, "reference.tsx");
      await writeFile(reference, `/** @jsxImportSource @vincle/core */\n${source}`);
      type Cases = Record<string, unknown> & { calls: string[] };
      const render = (mod: Cases, key: string, active: boolean) =>
        renderToString((mod[key] as (active: boolean) => unknown)(active));
      const ordinary = (await import(reference)) as Cases;
      for (const positional of [false, true]) {
        const output = join(directory, positional ? "positional.tsx" : "descriptor.tsx");
        const code = compile(source, positional);
        expect(code).toContain(positional ? "jsxPlanDescriptor(" : "jsxPlanDef(");
        expect(code).toContain("jsxMap(sparse,");
        await writeFile(output, code);
        const compiled = (await import(output)) as Cases;
        ordinary.calls.length = 0;
        for (const key of Object.keys(cases)) {
          for (const active of [true, false]) {
            expect(await render(compiled, key, active), `${key} (${active})`).toBe(
              await render(ordinary, key, active),
            );
          }
        }
        expect(ordinary.calls).toEqual([
          "row:1:two",
          "row:2:undefined",
          "row:1:two",
          "row:2:undefined",
          "b",
          "a",
          "b",
          "a",
        ]);
        expect(compiled.calls).toEqual(ordinary.calls);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
