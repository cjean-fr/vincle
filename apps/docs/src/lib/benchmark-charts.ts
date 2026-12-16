import { defineHastPlugin, type HastContent } from "satteri";

type Element = Extract<HastContent, { type: "element" }>;
type Bar = {
  label: string;
  detail: string;
  display: string;
  value: number;
  highlight: boolean;
};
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

const renderers = new Map<
  string,
  readonly [name: string, packageName: string, entryPoint?: string]
>([
  ["@vincle/core", ["Vincle", "@vincle/core"]],
  ["@kitajs/html", ["KitaJS", "@kitajs/html"]],
  ["preact", ["Preact", "preact-render-to-string"]],
  ["preact-render-to-string", ["Preact", "preact-render-to-string"]],
  ["react", ["React", "react-dom", "react-dom/server"]],
  ["react-dom/server", ["React", "react-dom", "react-dom/server"]],
  ["hono/jsx", ["Hono", "hono", "hono/jsx"]],
] as const);

function renderer(label: string, versions: Map<string, string>, unescaped: boolean) {
  const versus = label.startsWith("vs ");
  const [entry, variant] = label.slice(versus ? 3 : 0).split(" (", 2);
  const match = entry && renderers.get(entry);
  if (!match) throw new Error(`Unknown benchmark renderer: ${label}`);
  const [name, packageName, entryPoint = packageName] = match;
  const version = versions.get(packageName);
  if (!version) throw new Error(`Missing benchmark snapshot version for ${packageName}`);
  const mode = variant?.slice(0, -1);
  return {
    label: versus ? `vs ${name}` : name,
    detail: [`${entryPoint} ${version}`, mode, unescaped ? "unescaped" : undefined]
      .filter(Boolean)
      .join(" · "),
    highlight: name === "Vincle",
  };
}

function bar(
  label: string,
  cell: string,
  unit: string,
  versions: Map<string, string>,
  unescaped = false,
): Bar {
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
  const isRatio = unit === "×";
  return {
    ...renderer(label, versions, unescaped),
    display:
      unit === "×"
        ? delta === 0
          ? "Equal"
          : `${Math.abs(delta)}% ${delta < 0 ? "lower" : "higher"}`
        : unit === "pages/s"
          ? `${display} ${unit}`
          : display,
    value: isRatio ? value * 100 : value,
  };
}

/** One bar per renderer, each the speed relative to Vincle (Vincle = 100%), from the "vs" ratios. */
function relativeBars(
  columns: string[],
  cells: string[],
  versions: Map<string, string>,
  title: string,
): Bar[] {
  const bars = columns.map((label, index) => {
    const ratio = Number((cells[index] ?? "").split(" ± ")[0]?.replace(/×$/, ""));
    if (!Number.isFinite(ratio) || ratio <= 0)
      throw new Error(`Invalid benchmark ratio for ${title}/${label}: ${cells[index]}`);
    const percent = Math.round(100 / ratio);
    return {
      ...renderer(label, versions, false),
      label: renderer(label, versions, false).label.replace(/^vs /, ""),
      display: `${percent}%`,
      value: 100 / ratio,
    };
  });
  return [
    { ...renderer("@vincle/core", versions, false), display: "100%", value: 100 },
    ...bars,
  ].toSorted((a, b) => b.value - a.value);
}

function domain(charts: Chart[], ratios: boolean): [min: number, max: number] {
  const values = charts.flatMap((chart) => chart.bars.map(({ value }) => value));
  if (ratios) {
    return [0, Math.ceil(Math.max(100, ...values) / 100) * 100];
  }
  const peak = Math.max(...values);
  if (peak <= 0) return [0, 1];
  const unit = 10 ** Math.floor(Math.log10(peak / 5));
  const step = [1, 2, 2.5, 5, 10]
    .map((factor) => factor * unit)
    .find((value) => value >= peak / 5)!;
  return [0, Math.ceil(peak / step) * step];
}

function figure(chart: Chart, [min, max]: [number, number], ratios: boolean) {
  const range = max - min;
  const pct = (value: number) => `${(value / range) * 100}%`;
  const position = (value: number) => pct(value - min);
  return element(
    "figure",
    { className: ["docs-bench-card"] },
    element("figcaption", {}, chart.title),
    element(
      "ul",
      { role: "list" },
      ...chart.bars.map(({ label, detail, display, value, highlight }) =>
        element(
          "li",
          { className: highlight ? ["docs-bench-highlight"] : [] },
          element(
            "span",
            { className: ["docs-bench-label"] },
            element("span", { className: ["docs-bench-name"] }, label),
            element("span", { className: ["docs-bench-detail"] }, detail),
          ),
          element("span", { className: ["docs-bench-value"] }, display),
          element(
            "span",
            { className: ["docs-bench-track"] },
            element("span", {
              className: value < 0 ? ["docs-bench-fill", "is-negative"] : ["docs-bench-fill"],
              style: `left:${position(Math.min(0, value))};width:${pct(Math.abs(value))}`,
            }),
            ...(ratios
              ? [
                  element("span", {
                    className: ["docs-bench-baseline"],
                    style: `left:${position(100)}`,
                  }),
                ]
              : []),
          ),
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

      const snapshot = ctx
        .parent(parent)
        ?.children.find(
          (node) =>
            node.type === "mdxJsxFlowElement" &&
            node.attributes.some(
              (attr) =>
                attr.type === "mdxJsxAttribute" &&
                attr.name === "data-benchmark-snapshot" &&
                attr.value === (kind === "precompile" ? "precompile" : "tree"),
            ),
        );
      const versions = new Map<string, string>();
      let conditions: string | undefined;
      // Read the versions recorded alongside these measurements, never the current lockfile.
      if (snapshot?.type === "mdxJsxFlowElement") {
        for (const paragraph of snapshot.children) {
          if (paragraph.type !== "element" || paragraph.tagName !== "p") continue;
          const text = ctx.textContent(paragraph);
          const machine = /(?:linux|darwin|win32) \((.+?), (\d+) vCPU, (\d+) GiB RAM, [^)]+\)/.exec(
            text,
          );
          if (machine) {
            const runtimes = [/Bun (\d[\w.-]*?)[,.] /.exec(text), /Node (\d[\w.-]*?)\. /.exec(text)]
              .flatMap((match, i) => (match ? [`${i ? "Node" : "Bun"} ${match[1]}`] : []))
              .join(" + ");
            conditions = [
              machine[1]!.replace(/\((?:R|TM)\)/g, ""),
              `${machine[2]} vCPU`,
              `${machine[3]} GiB RAM`,
              runtimes,
            ]
              .filter(Boolean)
              .join(" · ");
          }
          for (const [index, node] of paragraph.children.entries()) {
            if (node.type !== "element" || node.tagName !== "code") continue;
            const packageName = ctx.textContent(node);
            const following = paragraph.children[index + 1];
            const version =
              following?.type === "text"
                ? /^\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]*[0-9A-Za-z])?(?:\+[0-9A-Za-z.-]*[0-9A-Za-z])?)/.exec(
                    following.value,
                  )?.[1]
                : undefined;
            if (version) versions.set(packageName, version);
          }
        }
      }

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
            bars: relativeBars(columns.slice(1), values, versions, title!),
          }));
          break;
        case "throughput":
          charts = [
            {
              title: "Pages per second",
              bars: rows.map(([label, value]) => bar(label!, value ?? "", "pages/s", versions)),
            },
          ];
          break;
        case "precompile":
          charts = columns.slice(1, 3).map((title, index) => ({
            title,
            bars: rows.map(([label, bun, node, output]) =>
              bar(label!, (index === 0 ? bun : node) ?? "", "µs", versions, output === "Unescaped"),
            ),
          }));
          break;
      }
      const ratios = kind === "ratios";
      const scale = domain(charts, ratios);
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
          {
            className: [
              "docs-bench-grid",
              `docs-bench-${kind}`,
              ...(ratios ? ["docs-bench-throughput"] : []),
            ],
            "aria-hidden": "true",
          },
          ...charts.map((chart) =>
            figure(
              chart,
              ratios ? [0, Math.max(...chart.bars.map(({ value }) => value))] : scale,
              false,
            ),
          ),
        ),
        ...(conditions
          ? [
              element(
                "p",
                { className: ["docs-bench-conditions"], "aria-hidden": "true" },
                `Measured on ${conditions}`,
              ),
            ]
          : []),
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
