import { defineHastPlugin, type HastContent } from "satteri";

type Element = Extract<HastContent, { type: "element" }>;
type Bar = { label: string; display: string; value: number; highlight: boolean };
type Chart = { title: string; bars: Bar[] };

function element(
  tagName: string,
  properties: Element["properties"],
  ...children: (Element["children"][number] | string)[]
): Element {
  return {
    type: "element",
    tagName,
    properties,
    children: children.map((child) =>
      typeof child === "string" ? { type: "text", value: child } : child,
    ),
  };
}

function elements(node: Element, tag: string) {
  return node.children.filter(
    (child): child is Element => child.type === "element" && child.tagName === tag,
  );
}

function bar(label: string, cell: string, unit: string): Bar {
  const display = cell.split(" ± ")[0] ?? "";
  const number = unit === "pages/s" ? display : display.slice(0, -unit.length).trim();
  const value = Number(number.replaceAll(",", ""));
  if (
    (unit !== "pages/s" && !display.endsWith(unit)) ||
    !/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(number) ||
    !Number.isFinite(value)
  ) {
    throw new Error(`Invalid benchmark value for ${label}: ${cell}`);
  }
  const delta = Math.round((value - 1) * 100);
  return {
    label,
    display:
      unit === "×"
        ? delta === 0
          ? "Equal"
          : `${Math.abs(delta)}% ${delta < 0 ? "lower" : "higher"}`
        : unit === "pages/s"
          ? `${display} ${unit}`
          : display,
    value: unit === "×" ? (value - 1) * 100 : value,
    highlight: label.startsWith("@vincle/core"),
  };
}

function ticks(charts: Chart[], ratios: boolean) {
  const values = charts.flatMap((chart) => chart.bars.map(({ value }) => value));
  if (ratios) {
    const max = Math.ceil(Math.max(100, ...values) / 100) * 100;
    return max > 200 ? [-100, 0, Math.floor(max / 200) * 100, max] : [-100, 0, max];
  }
  const peak = Math.max(...values);
  if (peak <= 0) return [0, 1];
  const unit = 10 ** Math.floor(Math.log10(peak / 5));
  const step = [1, 2, 2.5, 5, 10]
    .map((factor) => factor * unit)
    .find((value) => value >= peak / 5)!;
  return Array.from({ length: Math.ceil(peak / step) + 1 }, (_, index) => index * step);
}

const numberFormat = new Intl.NumberFormat("en", { maximumSignificantDigits: 8 });

function figure(chart: Chart, scale: number[], ratios: boolean) {
  const min = scale[0]!;
  const range = scale.at(-1)! - min;
  const pct = (value: number) => `${(value / range) * 100}%`;
  const position = (value: number) => pct(value - min);
  return element(
    "figure",
    { className: ["docs-bench-card"] },
    element("figcaption", {}, chart.title),
    element(
      "ul",
      { role: "list" },
      ...chart.bars.map(({ label, display, value, highlight }) =>
        element(
          "li",
          { className: highlight ? ["docs-bench-highlight"] : [] },
          element("span", { className: ["docs-bench-label"] }, label),
          element("span", { className: ["docs-bench-value"] }, display),
          element(
            "span",
            { className: ["docs-bench-track"] },
            element("span", {
              className: ["docs-bench-fill"],
              style: `left:${position(Math.min(0, value))};width:${pct(Math.abs(value))}`,
            }),
            ...(ratios
              ? [
                  element("span", {
                    className: ["docs-bench-baseline"],
                    style: `left:${position(0)}`,
                  }),
                ]
              : []),
          ),
        ),
      ),
    ),
    element(
      "div",
      { className: ["docs-bench-axis"] },
      ...(ratios ? scale.slice(1) : scale).map((tick) =>
        element(
          "span",
          { style: `left:${position(tick)}` },
          ratios
            ? `${tick < 0 ? "−" : tick > 0 ? "+" : ""}${numberFormat.format(Math.abs(tick))}%`
            : numberFormat.format(tick),
        ),
      ),
    ),
  );
}

/** Generate the charts from the Markdown table, so the two cannot get out of sync. */
export const benchmarkCharts = defineHastPlugin({
  name: "benchmark-charts",
  element: {
    filter: ["table"],
    visit(table, ctx) {
      const parent = ctx.parent(table);
      if (parent?.type !== "mdxJsxFlowElement" || parent.name !== "div") return;
      const mode = parent.attributes.find(
        (attr) => attr.type === "mdxJsxAttribute" && attr.name === "data-benchmark-chart",
      );
      if (mode?.type !== "mdxJsxAttribute") return;
      const kind = mode.value;
      if (kind !== "ratios" && kind !== "throughput" && kind !== "precompile")
        throw new Error(`Unknown benchmark chart kind: ${String(kind)}`);

      const [head] = elements(table, "thead").flatMap((node) => elements(node, "tr"));
      const columns = head ? elements(head, "th").map((cell) => ctx.textContent(cell).trim()) : [];
      const bodyRows = elements(table, "tbody").flatMap((node) => elements(node, "tr"));
      const rows = bodyRows.map((row) =>
        elements(row, "td").map((cell) => ctx.textContent(cell).trim()),
      );
      const expectedColumns = kind === "ratios" ? 2 : kind === "throughput" ? 3 : 4;
      if (
        !rows.length ||
        columns.length < expectedColumns ||
        rows.some((row) => row.length !== columns.length || row.some((cell) => cell === ""))
      )
        throw new Error(`Missing benchmark data for ${kind}`);

      let charts: Chart[];
      switch (kind) {
        case "ratios":
          charts = rows.map(([title, ...values]) => ({
            title: title!,
            bars: columns.slice(1).map((label, index) => bar(label, values[index] ?? "", "×")),
          }));
          break;
        case "throughput":
          charts = [
            {
              title: "Pages per second",
              bars: rows.map(([label, value]) => bar(label!, value ?? "", "pages/s")),
            },
          ];
          break;
        case "precompile":
          charts = columns.slice(1, 3).map((title, index) => ({
            title,
            bars: rows.map(([label, bun, node, output]) =>
              bar(
                output === "Unescaped" ? `${label} · unescaped` : label!,
                (index === 0 ? bun : node) ?? "",
                "µs",
              ),
            ),
          }));
          break;
      }
      const ratios = kind === "ratios";
      const scale = ticks(charts, ratios);
      const tableLabel = {
        ratios: "Throughput ratios by workload",
        throughput: "Realworld throughput and time per page",
        precompile: "Precompile timings by runtime",
      }[kind];
      const accessibleTable = element(
        "table",
        { ...table.properties, "aria-label": tableLabel },
        ...table.children.map((group) =>
          group.type === "element" && group.tagName === "tbody"
            ? element(
                "tbody",
                group.properties,
                ...group.children.map((row) => {
                  if (row.type !== "element" || row.tagName !== "tr") return row;
                  const label = elements(row, "td")[0];
                  return element(
                    "tr",
                    row.properties,
                    ...row.children.map((cell) =>
                      label && cell === label
                        ? element("th", { scope: "row" }, ...label.children)
                        : cell,
                    ),
                  );
                }),
              )
            : group,
        ),
      );
      return element(
        "div",
        { className: ["docs-bench"] },
        element(
          "div",
          // The named table presents the same data once, with headers and units.
          { className: ["docs-bench-grid", `docs-bench-${kind}`], "aria-hidden": "true" },
          ...charts.map((chart) => figure(chart, scale, ratios)),
        ),
        element(
          "details",
          { className: ["docs-bench-data"] },
          element("summary", {}, `Data table: ${tableLabel}`),
          element(
            "div",
            {
              className: ["docs-table-wrapper"],
              role: "region",
              "aria-label": `Scroll ${tableLabel.toLowerCase()}`,
              tabIndex: 0,
            },
            accessibleTable,
          ),
        ),
      );
    },
  },
});
