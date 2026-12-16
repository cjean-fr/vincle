/**
 * Repeated-run benchmark harness: N runs in fresh processes, mean ± standard
 * deviation, and a delta expressed in standard errors of the difference.
 *
 * Usage:
 *   bun run bench:stats                          # measure, print table
 *   bun run bench:stats -- --save base.json      # measure and save
 *   bun run bench:stats -- --against base.json   # measure and compare
 *   bun run bench:stats -- --runs 12
 *   bun run bench:stats -- --together            # all cases in one process per run
 *
 *   bun run bench:stats -- --ab <A> <B>         # is build A faster than build B?
 *
 * `--ab` runs the crossover A/B of `ab.js`: pairs of fresh processes, the
 * build order alternating, each ratio taken inside the process against a
 * competitor control, and the verdict on the paired ratio. A and B are two
 * package roots (package.json + dist/), built once each. For comparing git
 * revisions without building them by hand, `compare.ts` does that part.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { abMain, REF } from "./ab.js";
import {
  comparisonDelta,
  environmentDifferences,
  readMeasurement,
  repositoryState,
} from "./measurement.js";

/** Below this many standard errors of the difference, a delta is not a finding. */
const SIGNIFICANCE_SIGMAS = 3;

function parseArgs(argv) {
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
  };
  const abAt = argv.indexOf("--ab");
  return {
    runs: Number(flag("runs") ?? 8),
    save: flag("save"),
    against: flag("against"),
    engines: flag("engines") ?? "bun",
    metric: flag("metric") ?? "ratios",
    // `--ab A B`: two package roots to pit against each other.
    ab: abAt === -1 ? undefined : [argv[abAt + 1], argv[abAt + 2]],
    // What divides the machine out of each pair: `all` (geometric mean of the
    // competitors), `none` (raw), or a single competitor's name.
    control: flag("control") ?? "all",
    // How many A/A pairs to run first to measure the design's own noise floor.
    calibrate: Number(flag("calibrate") ?? 3),
    // Every case of a run in one process, in the file's order (each inherits the
    // previous one's warm-up). Only to reproduce numbers taken that way.
    together: argv.includes("--together"),
  };
}

/**
 * How each engine is asked to run the benchmark.
 *
 * Both, on demand rather than by default: an effect present under JSC **and** V8
 * is structural, one present under a single engine is that engine's own
 * deoptimisation, but the daily question is "did I break something", and paying
 * two engines for it doubles the wait.
 */
const ENGINES = {
  bun: (file) => ["bun", "--conditions=dist", "run", file, "--json"],
  // The `stack` case renders trees 1000 components deep, like the preact suite it
  // ports. preact-render-to-string needs two frames of its recursive renderer per
  // level, which overflows V8's default 984 KB stack. The bench measures
  // throughput, not the recursion limit, so every library gets the larger stack.
  node: (file) => [
    process.env.VINCLE_BENCH_NODE ?? "node",
    "--conditions=dist",
    "--stack-size=2000",
    file,
    "--json",
  ],
};

// Ratios measured in the same process: that is what survives a change of
// machine, and what CI could keep. Ratio > 1 = vincle is faster.

/**
 * One fresh process, for the given cases (all of them when `kase` is undefined).
 * `extra` is appended to the command line.
 */
async function measureOnce(engine, kase, extra = []) {
  const env = { ...process.env, NODE_ENV: "production" };
  if (kase !== undefined) env.VINCLE_BENCH_CASES = kase;
  const proc = Bun.spawn([...ENGINES[engine](`${import.meta.dir}/bench.js`), ...extra], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`benchmark exited ${exitCode} under ${engine}\n${stderr}`);
  }
  // The JSON is the last line; the runtime may print before it.
  return readMeasurement(stdout, stderr);
}

/**
 * One run: every case in a fresh process of its own.
 *
 * A case that follows another in the same process inherits its optimised code and
 * inline caches. Preact's `stack` is the measured example: about 385 ops/s in a
 * process of its own, 575 to 650 once `text` has run before it, while Core stays
 * at 645 either way. Nothing inside a process undoes that, so each case starts
 * cold. The cost is the start-up and the equivalence checks, once per case.
 */
async function measureRun(engine, cases) {
  const rows = [];
  let environment;
  for (const kase of cases) {
    const run = await measureOnce(engine, kase);
    rows.push(...run.rows);
    environment ??= run.environment;
  }
  if (environment) {
    environment.harness.cases = process.env.VINCLE_BENCH_CASES ? cases.toSorted() : "all";
    environment.harness.isolation = "process per case";
  }
  return { rows, environment };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

/**
 * Aggregate raw runs into one entry per (case, name).
 *
 * The ratio is taken INSIDE each process, then averaged: the machine's mood is
 * common to both terms and divides out. A ratio of two aggregate means keeps the
 * noise of both, and has no standard deviation of its own.
 *
 * @returns {Map<string, {engine: string, case: string, name: string, mean: number, sd: number, n: number, ratio?: number, ratioSd?: number}>}
 */
function aggregate(runs) {
  const byKey = new Map();
  for (const { engine, rows } of runs) {
    const refOf = new Map();
    for (const { case: kase, name, opsPerSec } of rows) {
      if (name === REF) refOf.set(kase, opsPerSec);
    }
    for (const { case: kase, name, opsPerSec } of rows) {
      const key = `${engine}\0${kase}\0${name}`;
      const entry =
        byKey.get(key) ??
        byKey.set(key, { engine, case: kase, name, samples: [], ratios: [] }).get(key);
      entry.samples.push(opsPerSec);
      const ref = refOf.get(kase);
      if (name !== REF && ref !== undefined) entry.ratios.push(ref / opsPerSec);
    }
  }
  const out = new Map();
  for (const [key, { engine, case: kase, name, samples, ratios }] of byKey) {
    out.set(key, {
      engine,
      case: kase,
      name,
      mean: mean(samples),
      sd: stdev(samples),
      n: samples.length,
      ratio: ratios.length === 0 ? undefined : mean(ratios),
      ratioSd: ratios.length === 0 ? undefined : stdev(ratios),
    });
  }
  return out;
}

const num = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });

function printTable(stats) {
  console.log(
    `\n${"case".padEnd(11)}${"implementation".padEnd(31)}${"mean ops/s".padStart(12)}` +
      `${"± sd".padStart(9)}${"cv".padStart(7)}${"vs ref".padStart(14)}`,
  );
  console.log("─".repeat(84));
  let currentCase = "";
  let currentEngine = "";
  for (const s of stats.values()) {
    if (s.engine !== currentEngine) {
      console.log(`${currentEngine === "" ? "" : "\n"}── ${s.engine} ──`);
      currentEngine = s.engine;
      currentCase = "";
    }
    if (s.case !== currentCase) {
      if (currentCase) console.log();
      currentCase = s.case;
    }
    const ratio =
      s.name === REF
        ? "ref"
        : s.ratio === undefined
          ? "-"
          : `×${s.ratio.toFixed(2)} ± ${s.ratioSd.toFixed(2)}`;
    console.log(
      `${(s.case === currentCase && s.name === REF ? s.case : "").padEnd(11)}` +
        `${s.name.padEnd(31)}${num(s.mean).padStart(12)}${num(s.sd).padStart(9)}` +
        `${((s.sd / s.mean) * 100).toFixed(1).padStart(6)}%${ratio.padStart(14)}`,
    );
  }
}

function printComparison(now, before, metric) {
  const ratios = metric === "ratios";
  const format = ratios ? (value) => `×${value.toFixed(3)}` : num;
  console.log(
    ratios
      ? "\nComparing Vincle/entry ratios (higher is better)."
      : "\nComparing absolute throughput.",
  );
  console.log(
    `\n${"case".padEnd(11)}${"implementation".padEnd(31)}${"before".padStart(11)}` +
      `${"after".padStart(11)}${"delta".padStart(9)}${"sigmas".padStart(8)}  verdict`,
  );
  console.log("─".repeat(92));
  let currentEngine = "";
  for (const [key, s] of now) {
    if (ratios && s.name === REF) continue;
    if (s.engine !== currentEngine) {
      console.log(`${currentEngine === "" ? "" : "\n"}── ${s.engine} ──`);
      currentEngine = s.engine;
    }
    const b = before.get(key);
    if (b === undefined) {
      const value = ratios ? s.ratio : s.mean;
      console.log(
        `${s.case.padEnd(11)}${s.name.padEnd(31)}${"-".padStart(11)}${(value === undefined ? "-" : format(value)).padStart(11)}${"".padStart(17)}  new case`,
      );
      continue;
    }
    const comparison = comparisonDelta(s, b, metric);
    if (!comparison) {
      console.log(`${s.case.padEnd(11)}${s.name.padEnd(31)}  no comparable ${metric} in baseline`);
      continue;
    }
    const { delta, sigmas } = comparison;
    const verdict =
      sigmas < SIGNIFICANCE_SIGMAS ? "noise, not a finding" : delta > 0 ? "improved" : "REGRESSED";
    console.log(
      `${s.case.padEnd(11)}${s.name.padEnd(31)}${format(comparison.before).padStart(11)}${format(comparison.after).padStart(11)}` +
        `${(delta >= 0 ? "+" : "") + delta.toFixed(1)}%`.padStart(9) +
        `${sigmas === Infinity ? "∞" : sigmas.toFixed(1)}`.padStart(8) +
        `  ${verdict}`,
    );
  }
  console.log(
    `\n  A delta under ${SIGNIFICANCE_SIGMAS}σ is indistinguishable from between-run variance.` +
      ` Raise --runs to resolve it,\n  or accept that the change is not measurable and decide on other grounds.`,
  );
}

// ── main ────────────────────────────────────────────────────────────────────

const opts = parseArgs(process.argv.slice(2));
if (!["ratios", "throughput"].includes(opts.metric)) {
  console.error("--metric must be ratios or throughput");
  process.exit(1);
}
if (!Number.isInteger(opts.runs) || opts.runs < 2) {
  console.error("--runs must be an integer ≥ 2; a single run cannot yield a standard deviation.");
  process.exit(1);
}
if (!Number.isInteger(opts.calibrate) || opts.calibrate < 0) {
  console.error("--calibrate must be an integer ≥ 0");
  process.exit(1);
}

const engines = opts.engines === "both" ? ["bun", "node"] : [opts.engines];
if (engines.some((engine) => ENGINES[engine] === undefined)) {
  console.error(`--engines must be one of: bun, node, both (got "${opts.engines}")`);
  process.exit(1);
}

if (opts.ab !== undefined) {
  if (opts.ab.length !== 2 || opts.ab.some((v) => v === undefined)) {
    console.error("--ab takes two package roots: --ab <A> <B>");
    process.exit(1);
  }
  for (const engine of engines) {
    console.log(`\nA/B engine: ${engine}`);
    const save = opts.save && engines.length > 1 ? `${opts.save}.${engine}.json` : opts.save;
    await abMain(opts.ab[0], opts.ab[1], opts.control, opts.runs, opts.calibrate, save, engine);
  }
  process.exit(0);
}

let before;
let savedBaseline;
if (opts.against !== undefined) {
  if (!existsSync(opts.against)) {
    console.error(`baseline not found: ${opts.against}`);
    process.exit(1);
  }
  const saved = JSON.parse(readFileSync(opts.against, "utf8"));
  savedBaseline = saved;
  // A baseline recorded before `--engines` existed carries no engine and was bun.
  before = new Map(saved.entries.map((e) => [`${e.engine ?? "bun"}\0${e.case}\0${e.name}`, e]));
  console.log(`baseline: ${opts.against} (${saved.runs} runs, ${saved.recordedAt})`);
}

console.log(
  `measuring: ${opts.runs} runs, ${opts.together ? "one process per run" : "one fresh process per case"}, under ${engines.join(" and ")}…`,
);
const runs = [];
for (const engine of engines) {
  const cases = opts.together ? [] : (await measureOnce(engine, undefined, ["--list-cases"])).rows;
  for (let i = 0; i < opts.runs; i++) {
    runs.push({
      engine,
      ...(opts.together ? await measureOnce(engine) : await measureRun(engine, cases)),
    });
    process.stdout.write(`\r  ${engine} ${i + 1}/${opts.runs}`);
  }
}
process.stdout.write("\r".padEnd(20) + "\r");

const stats = aggregate(runs);
const environments = Object.fromEntries(
  engines.map((engine) => [engine, runs.find((run) => run.engine === engine)?.environment]),
);
let incompatible = false;
if (savedBaseline) {
  for (const engine of engines) {
    const oldEnvironment = savedBaseline.environments?.[engine];
    if (!oldEnvironment || !environments[engine]) {
      console.error(
        `${engine}: baseline environment is unknown; cross-session differences cannot establish a code regression.`,
      );
      continue;
    }
    const differences = environmentDifferences(environments[engine], oldEnvironment);
    if (differences.length) {
      console.error(
        `${engine}: incompatible baseline (${differences.join(", ")}); re-record it with the same environment and harness.`,
      );
      incompatible = true;
    }
  }
}

if (before === undefined || incompatible) printTable(stats);
else printComparison(stats, before, opts.metric);

if (opts.save !== undefined) {
  mkdirSync(dirname(opts.save), { recursive: true });
  writeFileSync(
    opts.save,
    JSON.stringify(
      {
        schemaVersion: 2,
        recordedAt: new Date().toISOString(),
        runs: opts.runs,
        repository: repositoryState(import.meta.dir),
        environments,
        entries: [...stats.values()],
        samples: runs,
      },
      null,
      2,
    ),
  );
  console.log(`\nsaved: ${opts.save}`);
}
if (incompatible) process.exit(1);
