import { expect, test } from "bun:test";

import { refresh } from "./update-comparison.js";

const base = `# Comparison

${["throughput", "ratios", "precompile"].map((id) => `<div data-benchmark-chart="${id}">\n\nold chart\n\n</div>`).join("\n\n")}

${["tree", "precompile"].map((id) => `<div data-benchmark-snapshot="${id}">\n\nold snapshot\n\n</div>`).join("\n\n")}

Unchanged  prose.
`;
const recordedAt = "2026-12-15T10:00:00Z";
const dependencies = Object.fromEntries(
  ["@kitajs/html", "preact", "preact-render-to-string", "react", "react-dom", "hono"].map(
    (name) => [name, "1.2.3"],
  ),
);
const tree = {
  recordedAt,
  runs: 8,
  repository: { head: "12345678abcdef", coreDirty: false },
  environments: {
    bun: {
      runtime: { version: "1.4.5" },
      host: { platform: "linux", cpu: "Test CPU", cores: 4, memoryGiB: 16, arch: "x64" },
      dependencies,
      core: { version: "0.11.0" },
    },
  },
  entries: ["text", "stack", "realworld"].flatMap((workload) =>
    [
      "@kitajs/html",
      "@vincle/core",
      "preact (render)",
      "react (renderToStaticMarkup)",
      "hono/jsx (toString)",
    ].map((name, i) => ({
      case: workload,
      engine: "bun",
      name,
      n: 8,
      mean: 1600 - i * 100,
      sd: 8,
      ratio: 0.75,
      ratioSd: 0.02,
    })),
  ),
};
const samples = Object.fromEntries(
  ["vincle-precompile", "kitajs-escape", "kitajs-safe", "kitajs-default"].map((name) => [
    name,
    {
      medianUs: 27.33,
      bytes: name === "kitajs-default" ? 5602 : 6302,
      samplesUs: Array(7).fill(27.33),
    },
  ]),
);
const list = {
  recordedAt,
  runs: 7,
  runtimes: { bun: "1.4.5", node: "v26.3.0" },
  results: { bun: samples, node: samples },
};

test("updates the three comparison tables and records measurement provenance", async () => {
  const output = await refresh(base, tree, list);
  expect(output).not.toContain("old chart");
  expect(output).not.toContain("old snapshot");
  expect(output).toMatch(/1,600 ± 8\s+\|\s+0.625 ms/);
  expect(output).toMatch(/\| `@vincle\/core`\s+\|\s+1,500 ± 8\s+\|\s+0.667 ms/);
  expect(output).toContain("0.75× ± 0.02");
  expect(output).toContain("27.33 µs");
  expect(output).not.toContain("Core at");
  expect(output).toContain("Test CPU");
  expect(output).toContain("Node 26.3.0");
  expect(output).toContain("Packages: `@vincle/core` 0.11.0, `@kitajs/html` 1.2.3");
  expect(output).toContain("Packages: `@vincle/core` 0.11.0 and `@kitajs/html` 1.2.3");
  expect(output).toContain("unescaped output: 5,602 bytes");
  expect(output).toContain("Unchanged  prose.\n");
});

test("rejects missing measurements and an edited marker instead of updating a partial snapshot", async () => {
  await expect(refresh(base, { ...tree, entries: tree.entries.slice(1) }, list)).rejects.toThrow(
    "Incomplete benchmark",
  );
  await expect(
    refresh(
      base.replace('data-benchmark-chart="ratios"', 'data-benchmark-chart="other"'),
      tree,
      list,
    ),
  ).rejects.toThrow("exactly one ratios block");
});
