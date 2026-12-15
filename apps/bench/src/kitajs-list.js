/**
 * kitajs-list.js: the precompile-vs-kitajs list comparison, replayable.
 *
 * The comparison page (apps/docs/src/pages/guide/comparison.mdx) carries a
 * table of Vincle's precompile path against @kitajs/html on a 100-row list.
 * This script is the command that produces it, so the numbers can be
 * re-recorded instead of believed:
 *
 *   bun run bench:kitajs                  # both engines, 7 fresh processes each
 *   bun run bench:kitajs -- --runs 8 --engines bun
 *   bun run bench:kitajs -- --save results/kitajs-list.json
 *
 * Equal work is the point. Vincle escapes every text hole; kitajs escapes
 * only where asked. kitajs documents two ways to ask: the `safe` attribute
 * (its README's route for user input) and the `escapeHtml` helper. Both are
 * measured, both outputs are asserted byte-identical to Vincle's before any
 * timing is trusted (a ratio between two documents would be a ratio between
 * two workloads), and the headline ratio is taken against the faster of the
 * two: kitajs at its best documented escaping route, not its slowest.
 * kitajs with no escaping is measured too, as the different-work reference
 * the page shows, and its output is expected to differ exactly where
 * escaping differs.
 *
 * The Vincle term is the transform-generated fixture (fixtures/list.tsx via
 * gen-precompile.mjs), the same code the `precompile` bench case measures.
 * Each renderer is measured in fresh processes (one per run, order rotated),
 * with mitata's defaults, and the table reports medians. One process is not
 * a measurement; see apps/bench/README.md for the protocol this follows.
 */

import { createElement as kita, escapeHtml } from "@kitajs/html";
import { measure } from "mitata";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { renderList } from "./fixtures/list.precompiled.mjs";

const ROWS = Array.from({ length: 100 }, (_, i) => ({ index: i, text: `Item ${i}: a & b < c` }));

const RENDERERS = {
  "vincle-precompile": () => renderList(ROWS),
  "kitajs-safe": () =>
    kita(
      "ul",
      { class: "list" },
      ROWS.map((row) =>
        kita("li", { class: "item", "data-index": row.index, safe: true }, row.text),
      ),
    ),
  "kitajs-escape": () =>
    kita(
      "ul",
      { class: "list" },
      ROWS.map((row) =>
        kita("li", { class: "item", "data-index": row.index }, escapeHtml(row.text)),
      ),
    ),
  "kitajs-default": () =>
    kita(
      "ul",
      { class: "list" },
      ROWS.map((row) => kita("li", { class: "item", "data-index": row.index }, row.text)),
    ),
};

// Child mode: measure one renderer, print one JSON line. The output is hashed
// before timing so the driver can assert the equal-work pair is byte-identical.
if (process.argv.includes("--measure")) {
  const name = process.argv[process.argv.indexOf("--measure") + 1];
  const fn = RENDERERS[name];
  if (!fn) throw new Error(`unknown renderer: ${name}`);
  const output = String(await fn());
  const hash = createHash("sha256").update(output).digest("hex");
  const { avg } = await measure(fn);
  console.log(
    JSON.stringify({
      renderer: name,
      avgNs: avg,
      bytes: output.length,
      hash,
      runtime: process.versions.bun ?? process.version,
    }),
  );
  process.exit(0);
}

// Driver mode.
const flag = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};
const runs = Number(flag("runs") ?? 7);
const engines = (flag("engines") ?? "both") === "both" ? ["bun", "node"] : [flag("engines")];
const save = flag("save");
const self = fileURLToPath(import.meta.url);

const ENGINE_COMMANDS = {
  bun: (renderer) => ["bun", "--conditions=dist", "run", self, "--measure", renderer],
  node: (renderer) => [
    process.env.VINCLE_BENCH_NODE ?? "node",
    "--conditions=dist",
    "--stack-size=2000",
    self,
    "--measure",
    renderer,
  ],
};

const median = (xs) => {
  const sorted = xs.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const results = {};
const runtimes = {};
for (const engine of engines) {
  results[engine] = {};
  const names = Object.keys(RENDERERS);
  const samples = Object.fromEntries(names.map((n) => [n, []]));
  const hashes = {};
  for (let run = 0; run < runs; run++) {
    // Rotate the order so no renderer always measures first.
    const order = names.map((_, i) => names[(i + run) % names.length]);
    for (const name of order) {
      const [cmd, ...args] = ENGINE_COMMANDS[engine](name);
      const child = spawnSync(cmd, args, {
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production" },
      });
      if (child.status !== 0) {
        throw new Error(`${engine} ${name} failed:\n${child.stderr}\n${child.stdout}`);
      }
      const line = child.stdout.trim().split("\n").at(-1);
      const parsed = JSON.parse(line);
      if (runtimes[engine] && runtimes[engine] !== parsed.runtime)
        throw new Error(`${engine}: runtime changed between samples`);
      runtimes[engine] = parsed.runtime;
      samples[name].push(parsed.avgNs / 1000);
      hashes[name] = { hash: parsed.hash, bytes: parsed.bytes };
    }
  }
  for (const equal of ["kitajs-safe", "kitajs-escape"]) {
    if (hashes["vincle-precompile"].hash !== hashes[equal].hash) {
      throw new Error(
        `${engine}: vincle-precompile and ${equal} outputs differ ` +
          `(${hashes["vincle-precompile"].bytes} vs ${hashes[equal].bytes} bytes); ` +
          `the equal-work comparison is void`,
      );
    }
  }
  for (const name of names) {
    results[engine][name] = {
      medianUs: median(samples[name]),
      samplesUs: samples[name],
      bytes: hashes[name].bytes,
      hash: hashes[name].hash,
    };
  }
}

const fmt = (n) => n.toFixed(2);
console.log(
  `100-row list, medians of ${runs} fresh processes per renderer. ` +
    `Vincle precompile and both kitajs escaping routes are byte-identical ` +
    `(${results[engines[0]]["vincle-precompile"].bytes} bytes); kitajs default ` +
    `differs where escaping differs (${results[engines[0]]["kitajs-default"].bytes} bytes).`,
);
console.log("");
console.log("| Renderer | Bun / JSC | Node / V8 | |");
console.log("| --- | ---: | ---: | --- |");
const row = (label, name, note) => {
  const bun = results.bun ? `${fmt(results.bun[name].medianUs)} µs` : "—";
  const node = results.node ? `${fmt(results.node[name].medianUs)} µs` : "—";
  console.log(`| ${label} | ${bun} | ${node} | ${note} |`);
};
// The headline ratio is against kitajs's faster escaping route on each engine.
const fastestKitajsEscaping = (engine) =>
  Math.min(results[engine]["kitajs-safe"].medianUs, results[engine]["kitajs-escape"].medianUs);
const ratio = (engine) =>
  results[engine]
    ? (fastestKitajsEscaping(engine) / results[engine]["vincle-precompile"].medianUs).toFixed(2)
    : "—";
row("`@vincle/core` (precompile)", "vincle-precompile", "escapes");
row(
  "`@kitajs/html` (`escapeHtml`)",
  "kitajs-escape",
  `escapes → Vincle **${ratio("bun")}×** / **${ratio("node")}×** faster`,
);
row("`@kitajs/html` (`safe` attribute)", "kitajs-safe", "escapes");
row("`@kitajs/html` (default)", "kitajs-default", "does not escape");
console.log("");
console.log(
  `Runtime: ${engines.map((engine) => `${engine} ${runtimes[engine]}`).join(", ")}. ` +
    `Absolute times belong to this machine; the ratios compare better across machines. ` +
    `Re-record, don't compare across sessions.`,
);

if (save) {
  writeFileSync(
    save,
    JSON.stringify(
      { runs, engines, runtimes, recordedAt: new Date().toISOString(), results },
      null,
      2,
    ) + "\n",
  );
  console.log(`saved ${save}`);
}
