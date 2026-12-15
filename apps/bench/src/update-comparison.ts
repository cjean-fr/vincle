import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { format } from "oxfmt";

const cases = ["text", "stack", "realworld"];
const renderers = [
  { name: "@kitajs/html", label: "`@kitajs/html`", ratioLabel: "`@kitajs/html`" },
  { name: "@vincle/core", label: "`@vincle/core` (tree walk)", ratioLabel: null },
  { name: "preact (render)", label: "`preact-render-to-string`", ratioLabel: "`preact`" },
  { name: "react (renderToStaticMarkup)", label: "`react-dom/server`", ratioLabel: "`react`" },
  { name: "hono/jsx (toString)", label: "`hono/jsx`", ratioLabel: "`hono/jsx`" },
];
const listRenderers = [
  ["vincle-precompile", "`@vincle/core` (precompile)", "Escaped"],
  ["kitajs-escape", "`@kitajs/html` (`escapeHtml`)", "Escaped"],
  ["kitajs-safe", "`@kitajs/html` (`safe`)", "Escaped"],
  ["kitajs-default", "`@kitajs/html` (default)", "Unescaped"],
] as const;

type Tree = {
  recordedAt: string;
  runs: number;
  repository: { head: string; coreDirty: boolean };
  environments: {
    bun: {
      runtime: { version: string };
      host: { platform: string; cpu: string; arch: string };
      dependencies: Record<string, string>;
    };
  };
  entries: {
    case: string;
    engine: string;
    name: string;
    n: number;
    mean: number;
    sd: number;
    ratio?: number;
    ratioSd?: number;
  }[];
};
type Engine = "bun" | "node";
type List = {
  recordedAt: string;
  runs: number;
  runtimes: Record<Engine, string>;
  results: Record<Engine, Record<string, { medianUs: number; bytes: number; samplesUs: number[] }>>;
};

function replaceBlock(source: string, attribute: string, id: string, content: string) {
  const opening = `<div ${attribute}="${id}">`;
  const start = source.indexOf(opening);
  const end = source.indexOf("</div>", start + opening.length);
  if (start < 0 || end < 0 || source.indexOf(opening, start + opening.length) >= 0)
    throw new Error(`Expected exactly one ${id} block in comparison.mdx`);
  return `${source.slice(0, start + opening.length)}\n\n${content}\n\n${source.slice(end)}`;
}

function table(headers: string[], rows: string[][]) {
  return [
    headers,
    headers.map((header, i) => (i === 0 || header === "Output" ? "---" : "---:")),
    ...rows,
  ]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
}

function number(value: number | undefined, label: string) {
  if (value === undefined || !Number.isFinite(value) || value < 0)
    throw new Error(`Invalid benchmark measurement: ${label}`);
  return value;
}

function metadata(value: string | undefined, label: string) {
  if (!value?.trim() || /[\r\n<>{}`]/.test(value))
    throw new Error(`Invalid benchmark metadata: ${label}`);
  return value;
}

const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" });
const count = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export async function refresh(source: string, tree: Tree, list: List) {
  const env = tree.environments.bun;
  const revision = metadata(tree.repository.head, "Git revision").slice(0, 8);
  const core = `Core at \`${revision}\`${tree.repository.coreDirty ? " (with local Core changes)" : ""}`;
  const host = `${metadata(env.host.platform, "OS")} (${metadata(env.host.cpu, "CPU")}, ${metadata(env.host.arch, "architecture")})`;
  const bun = metadata(env.runtime.version, "Bun version");
  if (bun !== list.runtimes.bun) throw new Error("The Bun version changed between benchmarks");
  const node = metadata(list.runtimes.node, "Node version").replace(/^v/, "");
  const dep = (name: string) => `\`${name}\` ${metadata(env.dependencies[name], name)}`;
  const get = (workload: string, name: string) => {
    const matches = tree.entries.filter(
      (row) => row.engine === "bun" && row.case === workload && row.name === name,
    );
    if (matches.length !== 1 || matches[0]?.n !== tree.runs)
      throw new Error(`Incomplete benchmark: ${workload}/${name}`);
    return matches[0];
  };
  const ratios = renderers.filter((renderer) => renderer.ratioLabel !== null);
  const ratioRows = cases.map((workload) => [
    `\`${workload}\``,
    ...ratios.map(({ name }) => {
      const row = get(workload, name);
      return `${number(row.ratio, name).toFixed(2)}× ± ${number(row.ratioSd, name).toFixed(2)}`;
    }),
  ]);
  const throughputRows = renderers
    .map(({ name, label }) => {
      const row = get("realworld", name);
      const mean = number(row.mean, name);
      if (mean <= 0) throw new Error(`Non-positive throughput: ${name}`);
      return {
        mean,
        cells: [
          label,
          `${count.format(mean)} ± ${count.format(number(row.sd, name))}`,
          `${(1000 / mean).toFixed(3)} ms`,
        ],
      };
    })
    .toSorted((a, b) => b.mean - a.mean)
    .map(({ cells }) => cells);
  const timing = (engine: Engine, name: string) => {
    const result = list.results[engine][name];
    if (!result || result.samplesUs.length !== list.runs || result.medianUs <= 0)
      throw new Error(`Incomplete benchmark: ${engine}/${name}`);
    return `${number(result.medianUs, name).toFixed(2)} µs`;
  };
  const listRows = listRenderers.map(([name, label, output]) => [
    label,
    timing("bun", name),
    timing("node", name),
    output,
  ]);
  const bytes = (engine: Engine, name: string) => number(list.results[engine][name]?.bytes, name);
  const escaped = bytes("bun", "vincle-precompile");
  const unescaped = bytes("bun", "kitajs-default");
  if (
    escaped !== bytes("node", "vincle-precompile") ||
    unescaped !== bytes("node", "kitajs-default")
  )
    throw new Error("Bun and Node produced different output sizes");
  const blocks = {
    ratios: table(["Case", ...ratios.map(({ ratioLabel }) => `vs ${ratioLabel}`)], ratioRows),
    throughput: table(["Renderer", "Pages/s", "Time/page"], throughputRows),
    precompile: table(["Renderer", "Bun", "Node", "Output"], listRows),
  };
  for (const [id, chart] of Object.entries(blocks)) {
    const formatted = await format("benchmark.mdx", chart);
    if (formatted.errors.length) throw new Error(JSON.stringify(formatted.errors));
    source = replaceBlock(source, "data-benchmark-chart", id, formatted.code.trim());
  }
  source = replaceBlock(
    source,
    "data-benchmark-snapshot",
    "tree",
    `Tree-rendering snapshot: ${date.format(new Date(tree.recordedAt))} (UTC), ${core}, ${host}, Bun ${bun}, ${tree.runs} fresh processes per workload. Competitors: ${["@kitajs/html", "preact", "preact-render-to-string", "react", "react-dom", "hono"].map(dep).join(", ")}.`,
  );
  return replaceBlock(
    source,
    "data-benchmark-snapshot",
    "precompile",
    `Precompiled list snapshot: ${date.format(new Date(list.recordedAt))} (UTC), ${core}, ${host}, Bun ${bun}, Node ${node}, ${dep("@kitajs/html")}. Each figure is the median of ${list.runs} fresh processes per renderer. Escaped output: ${count.format(escaped)} bytes; unescaped output: ${count.format(unescaped)} bytes.`,
  );
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      "tree-runs": { type: "string", default: "8" },
      "list-runs": { type: "string", default: "7" },
    },
  });
  for (const value of Object.values(values)) {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 2)
      throw new Error("Run counts must be integers of at least 2");
  }
  const app = join(import.meta.dir, "..");
  const page = join(app, "../docs/src/pages/guide/comparison.mdx");
  const original = await readFile(page, "utf8");
  const results = join(app, "results");
  await mkdir(results, { recursive: true });
  const run = await mkdtemp(join(results, "comparison-"));
  const treePath = join(run, "tree.json");
  const listPath = join(run, "kitajs.json");
  const bench = (script: string, flags: string[], extra = {}) => {
    const result = Bun.spawnSync([process.execPath, "--conditions=dist", script, ...flags], {
      cwd: app,
      env: { ...process.env, NODE_ENV: "production", ...extra },
      stdout: "inherit",
      stderr: "inherit",
    });
    if (!result.success) throw new Error(`${script} failed; comparison.mdx was not updated`);
  };
  bench("src/gen-precompile.mjs", ["--check"]);
  bench("src/stats.js", ["--runs", values["tree-runs"], "--engines", "bun", "--save", treePath], {
    VINCLE_BENCH_CASES: cases.join(","),
  });
  bench("src/kitajs-list.js", [
    "--runs",
    values["list-runs"],
    "--engines",
    "both",
    "--save",
    listPath,
  ]);
  const source = await refresh(
    original,
    await Bun.file(treePath).json(),
    await Bun.file(listPath).json(),
  );
  const staging = await mkdtemp(join(dirname(page), ".comparison-"));
  try {
    const next = join(staging, "comparison.mdx");
    await writeFile(next, source);
    if (original !== (await readFile(page, "utf8")))
      throw new Error("comparison.mdx changed during the benchmark; refusing to overwrite it");
    await rename(next, page);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(`Updated apps/docs/src/pages/guide/comparison.mdx. Raw results: ${run}`);
}
