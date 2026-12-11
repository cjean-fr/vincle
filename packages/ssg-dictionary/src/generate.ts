import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { brotliCompressSync, constants } from "node:zlib";

import type { Manifest } from "./model.ts";

import { dictionaryError } from "./model.ts";
import { frameDcz, identifyDictionary, trainDictionary } from "./model.ts";

function htmlFiles(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return htmlFiles(root, path);
    return entry.isFile() && entry.name.endsWith(".html") ? [relative(root, path)] : [];
  });
}

function generate(site: string, out: string, limit: number): void {
  if (!Bun.which("zstd"))
    throw dictionaryError("COMPRESSOR_MISSING", "zstd must be installed to generate dcz variants");
  const parent = dirname(out);
  const staged = mkdtempSync(join(parent, ".dictionary-"));
  try {
    const files = htmlFiles(site).toSorted();
    const bytes = trainDictionary(
      files.slice(0, 200).map((file) => readFileSync(join(site, file))),
      limit,
    );
    if (!bytes.length)
      throw dictionaryError("EMPTY_DICTIONARY", "No repeated lines found; no dictionary generated");
    const dictionary = identifyDictionary(bytes);
    const dictionaryPath = join(staged, dictionary.file);
    writeFileSync(dictionaryPath, bytes);
    const manifest: Manifest = { dictionary, pages: [] };
    for (const file of files) {
      const source = join(site, file);
      const html = readFileSync(source);
      const result = Bun.spawnSync(["zstd", "-q", "-19", "-D", dictionaryPath, "-c", source], {
        stderr: "pipe",
      });
      if (result.exitCode !== 0)
        throw dictionaryError(
          "COMPRESSION_FAILED",
          `zstd failed for ${file}: ${result.stderr.toString().trim()}`,
        );
      const dcz = frameDcz(result.stdout, dictionary);
      const br = brotliCompressSync(html, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
      const prefix = `pages/${file}`;
      mkdirSync(dirname(join(staged, prefix)), { recursive: true });
      writeFileSync(join(staged, `${prefix}.br`), br);
      writeFileSync(join(staged, `${prefix}.dcz`), dcz);
      manifest.pages.push({
        file,
        br: `${prefix}.br`,
        dcz: `${prefix}.dcz`,
        bytes: { html: html.length, br: br.length, dcz: dcz.length },
      });
    }
    writeFileSync(join(staged, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    // Reserve a new destination, refusing to overwrite any previous output.
    mkdirSync(out);
    try {
      renameSync(staged, out);
    } catch (error) {
      rmdirSync(out);
      throw error;
    }
    const totals = manifest.pages.reduce(
      (sum, page) => ({ br: sum.br + page.bytes.br, dcz: sum.dcz + page.bytes.dcz }),
      { br: 0, dcz: 0 },
    );
    const savings = totals.br - totals.dcz;
    const views = savings > 0 ? Math.ceil((bytes.length * files.length) / savings) : "never";
    console.log(
      `${files.length} pages: Brotli ${totals.br} B, dcz ${totals.dcz} B, dictionary ${bytes.length} B. Break-even in dcz responses of average savings: ${views}.`,
    );
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      site: { type: "string" },
      out: { type: "string" },
      "max-dictionary": { type: "string", default: "8192" },
    },
  });
  if (!values.site || !values.out)
    throw dictionaryError(
      "INVALID_ARGUMENT",
      "Usage: generate --site <built site> --out <new directory> [--max-dictionary <bytes>]",
    );
  const limit = Number(values["max-dictionary"]);
  if (!Number.isInteger(limit) || limit < 24 || limit > 65536)
    throw dictionaryError(
      "INVALID_ARGUMENT",
      "Dictionary budget must be an integer between 24 and 65536 bytes",
    );
  const site = realpathSync(values.site);
  const dest = resolve(values.out);
  const out = join(realpathSync(dirname(dest)), relative(dirname(dest), dest));
  if (out === site || out.startsWith(`${site}${sep}`))
    throw dictionaryError("INVALID_ARGUMENT", "Output must be outside the built site");
  generate(site, out, limit);
}
