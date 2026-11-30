#!/usr/bin/env bun
/**
 * RFC 9842 proof of concept: compress a whole static site against one shared
 * dictionary, and nothing else.
 *
 * The dictionary is built from the markup that every page repeats: the shell,
 * the navigation, the footer, the design-system classes. Those bytes are
 * exactly what a framework that owns the templates can know at build time, and
 * exactly what a bundler never sees.
 *
 * Static only, on purpose. A shared dictionary is public by construction: a
 * page assembled per visitor cannot be compressed against it, and a dictionary
 * carrying one visitor's data becomes a compression oracle. A build-time site
 * has neither problem.
 *
 * Usage (from the repository root, after `bun run build` and a docs generate):
 *   bun poc/ssg-dictionary/build.ts --site apps/docs/dist
 *   bun poc/ssg-dictionary/build.ts --site apps/docs/dist --max-dictionary 65536
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** Magic prefix and dictionary hash required by RFC 9842 for `dcz`. */
const DCZ_MAGIC = Buffer.from([0x5e, 0x2a, 0x4d, 0x18, 0x20, 0x00, 0x00, 0x00]);

/** Lines shorter than this are structural noise, not shared markup. */
const MIN_LINE = 24;

/** A line longer than this is one page's content, not the template. */
const MAX_LINE = 4096;

/** Sampling cap: the dictionary must not make the build grow with the site. */
const SAMPLE_LIMIT = 200;

interface Options {
  site: string;
  out: string;
  match: string;
  maxDictionary: number;
}

interface PageRecord {
  urlPath: string;
  file: string;
  dcz: string;
  htmlBytes: number;
  zstdBytes: number;
  dczBytes: number;
}

function readOption(argv: string[], name: string, fallback: string): string {
  const index = argv.indexOf(`--${name}`);
  const value = index === -1 ? undefined : argv[index + 1];
  return value ?? fallback;
}

function options(argv: string[]): Options {
  return {
    site: resolve(readOption(argv, "site", "apps/docs/dist")),
    out: resolve(readOption(argv, "out", ".out")),
    match: readOption(argv, "match", "/*"),
    maxDictionary: Number(readOption(argv, "max-dictionary", "65536")),
  };
}

function listHtml(directory: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".html")) found.push(full);
    }
  };
  walk(directory);
  return found.sort();
}

function linesOf(buffer: Buffer): Buffer[] {
  const result: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0x0a) {
      result.push(buffer.subarray(start, index));
      start = index + 1;
    }
  }
  if (start < buffer.length) result.push(buffer.subarray(start));
  return result;
}

/**
 * Keep the lines that repeat across pages, ranked by how many bytes they save
 * (occurrences x length), until the budget is spent. Deterministic: same input,
 * same dictionary, same hash, same cached variants.
 */
function buildDictionary(pages: Buffer[], budget: number): Buffer {
  const counts = new Map<string, { count: number; bytes: Buffer }>();

  for (const page of pages) {
    const seen = new Set<string>();
    for (const line of linesOf(page)) {
      if (line.length < MIN_LINE || line.length > MAX_LINE) continue;
      const key = line.toString("latin1");
      if (seen.has(key)) continue;
      seen.add(key);
      const known = counts.get(key);
      if (known === undefined) counts.set(key, { count: 1, bytes: Buffer.from(line) });
      else known.count += 1;
    }
  }

  const ranked = [...counts.values()]
    .filter((entry) => entry.count >= 2)
    .sort((a, b) => {
      const score = b.count * b.bytes.length - a.count * a.bytes.length;
      return score !== 0 ? score : a.bytes.toString("latin1").localeCompare(b.bytes.toString("latin1"));
    });

  const kept: Buffer[] = [];
  let used = 0;
  for (const entry of ranked) {
    if (used + entry.bytes.length + 1 > budget) continue;
    kept.push(entry.bytes, Buffer.from("\n"));
    used += entry.bytes.length + 1;
  }

  return Buffer.concat(kept);
}

/** Zstandard with an external dictionary, as RFC 9842 section 2.3 describes. */
function zstd(args: string[]): Buffer {
  const result = Bun.spawnSync({ cmd: ["zstd", ...args], stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    const message = Buffer.from(result.stderr).toString().trim();
    throw new Error(`zstd ${args.join(" ")} failed: ${message || "unknown error"}`);
  }
  return Buffer.from(result.stdout);
}

function brotliAvailable(): boolean {
  return Bun.which("brotli") !== null;
}

function brotliSize(file: string, binary: string): number | null {
  const result = Bun.spawnSync({ cmd: [binary, "-q", "11", "-c", file], stdout: "pipe", stderr: "pipe" });
  return result.exitCode === 0 ? Buffer.from(result.stdout).length : null;
}

function urlPathOf(relativePath: string): string {
  const posix = relativePath.split("\\").join("/");
  if (posix === "index.html") return "/";
  if (posix.endsWith("/index.html")) return `/${posix.slice(0, -"index.html".length)}`;
  return `/${posix}`;
}

function pad(value: string | number, width: number): string {
  return String(value).padStart(width);
}

function percent(from: number, to: number): string {
  if (from === 0) return "0.0%";
  return `${(((from - to) / from) * 100).toFixed(1)}%`;
}

function main(): void {
  const opts = options(process.argv.slice(2));

  if (!existsSync(opts.site)) {
    console.error(`No site at ${opts.site}. Build the site first, or pass --site <directory>.`);
    process.exit(1);
  }

  if (Bun.which("zstd") === null) {
    console.error("zstd is required: brew install zstd, or apt-get install zstd.");
    process.exit(1);
  }

  const files = listHtml(opts.site);
  if (files.length === 0) {
    console.error(`No HTML file under ${opts.site}.`);
    process.exit(1);
  }

  const dictionary = buildDictionary(
    files.slice(0, SAMPLE_LIMIT).map((file) => readFileSync(file)),
    opts.maxDictionary,
  );

  if (dictionary.length === 0) {
    console.error("The pages share no line long enough to build a dictionary. Nothing to measure.");
    process.exit(1);
  }

  rmSync(opts.out, { recursive: true, force: true });
  mkdirSync(join(opts.out, "pages"), { recursive: true });

  const dictionaryFile = join(opts.out, "dictionary.dat");
  writeFileSync(dictionaryFile, dictionary);

  const hash = createHash("sha256").update(dictionary).digest();
  const id = `vincle-${hash.toString("hex").slice(0, 12)}`;
  const brotli = brotliAvailable() ? Bun.which("brotli") : null;

  const records: PageRecord[] = [];

  for (const file of files) {
    const relativePath = relative(opts.site, file).split("\\").join("/");
    const frame = zstd(["-q", "-19", "-D", dictionaryFile, "-c", file]);
    const dcz = Buffer.concat([DCZ_MAGIC, hash, frame]);
    const dczFile = relativePath.replace(/\.html$/, ".dcz");
    const target = join(opts.out, "pages", dczFile);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, dcz);

    records.push({
      urlPath: urlPathOf(relativePath),
      file: relativePath,
      dcz: `pages/${dczFile}`,
      htmlBytes: readFileSync(file).length,
      zstdBytes: zstd(["-q", "-19", "-c", file]).length,
      dczBytes: dcz.length,
    });
  }

  const totals = records.reduce(
    (sum, record) => ({
      htmlBytes: sum.htmlBytes + record.htmlBytes,
      zstdBytes: sum.zstdBytes + record.zstdBytes,
      dczBytes: sum.dczBytes + record.dczBytes,
    }),
    { htmlBytes: 0, zstdBytes: 0, dczBytes: 0 },
  );

  const manifest = {
    site: opts.site,
    generatedAt: new Date().toISOString(),
    dictionary: {
      file: "dictionary.dat",
      bytes: dictionary.length,
      sha256Base64: hash.toString("base64"),
      sha256Hex: hash.toString("hex"),
      id,
      match: opts.match,
    },
    pages: records,
    totals,
    brotli: brotli === null ? null : brotli,
  };

  writeFileSync(join(opts.out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const width = Math.min(60, Math.max(...records.map((record) => record.urlPath.length)));
  console.log(`\n${records.length} pages, dictionary ${dictionary.length} bytes (${id})\n`);
  console.log(`${"page".padEnd(width)}  ${pad("html", 8)}  ${pad("zstd", 8)}  ${pad("dcz", 8)}  ${pad("vs zstd", 8)}`);
  for (const record of records) {
    console.log(
      `${record.urlPath.padEnd(width)}  ${pad(record.htmlBytes, 8)}  ${pad(record.zstdBytes, 8)}  ${pad(record.dczBytes, 8)}  ${pad(percent(record.zstdBytes, record.dczBytes), 8)}`,
    );
  }

  const saving = totals.zstdBytes - totals.dczBytes;
  const breakEven = saving <= 0 ? Infinity : Math.ceil((dictionary.length * records.length) / saving);

  console.log("");
  console.log(`html  ${totals.htmlBytes} bytes`);
  console.log(`zstd  ${totals.zstdBytes} bytes (${percent(totals.htmlBytes, totals.zstdBytes)} of html)`);
  console.log(`dcz   ${totals.dczBytes} bytes (${percent(totals.htmlBytes, totals.dczBytes)} of html, ${percent(totals.zstdBytes, totals.dczBytes)} vs zstd)`);
  console.log(`dictionary pays for itself after ${breakEven} page views`);
  console.log(brotli === null ? "brotli not installed: rung 3 skipped" : `brotli q11 size: run it per page if you want rung 3 in the table`);

  console.log(`\nManifest: ${join(opts.out, "manifest.json")}`);
  console.log(`Serve it: bun poc/ssg-dictionary/serve.ts --site ${relative(process.cwd(), opts.site) || "."}`);
}

main();
