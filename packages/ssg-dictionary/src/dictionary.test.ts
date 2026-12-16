import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";

import type { Manifest } from "./model.ts";

import { identifyDictionary, selectEncoding, trainDictionary } from "./model.ts";
import { startPreview } from "./preview.ts";

test("training is bounded, deterministic and limited to common lines", () => {
  const shared = "<p>Common layout across the site</p>";
  const a = Buffer.from(`${shared}\nUnique text, not part of the dictionary`);
  const b = Buffer.from(`${shared}\nAnother unique line of site content`);
  const bytes = trainDictionary([a, b], 64);
  expect(bytes.toString()).toBe(`${shared}\n`);
  expect(trainDictionary([b, a], 64)).toEqual(bytes);
  expect(trainDictionary([a, b], 25).length).toBe(0);
  expect(identifyDictionary(bytes).file).not.toBe(identifyDictionary(a).file);
});

test("negotiation requires exact tokens, nonzero quality and matching hash", () => {
  const dictionary = identifyDictionary(Buffer.from("dictionary"));
  const select = (encoding: string, available = dictionary.hash) =>
    selectEncoding(
      new Headers({ "accept-encoding": encoding, "available-dictionary": available }),
      dictionary,
    );
  expect(select("br, DCZ")).toBe("dcz");
  expect(select("br, dcz;q=0")).toBe("br");
  expect(select("br, not-dcz")).toBe("br");
  expect(select("br, dcz", "not the advertised hash")).toBe("br");
  expect(select("dcz", "")).toBe("identity");
  expect(select("br;q=0.7, dcz;q=0.5")).toBe("br");
  expect(select("br;q=0, dcz;q=0, identity;q=0")).toBeNull();
});

// The external compressor is only needed when using the opt-in package.
test.skipIf(!Bun.which("zstd"))(
  "generate and negotiate local variants without changing the site",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "dictionary-test-")));
    const site = join(root, "site");
    const out = join(root, "out");
    const contents = "<p>Common layout across the site</p>\n<h1>Page A</h1>";
    mkdirSync(site);
    writeFileSync(join(site, "index.html"), "<p>Common layout across the site</p>\n<h1>Home</h1>");
    writeFileSync(join(site, "page.html"), contents);
    try {
      const generate = (dest: string) =>
        Bun.spawnSync([
          process.execPath,
          join(import.meta.dir, "generate.ts"),
          "--site",
          site,
          "--out",
          dest,
        ]);
      expect(generate(out).exitCode).toBe(0);
      expect(generate(out).exitCode).not.toBe(0);
      expect(generate(join(site, "nested")).exitCode).not.toBe(0);
      const manifest: Manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
      const preview = startPreview(site, out, 0);
      try {
        const path = new URL("/page", preview.url);
        const available = manifest.dictionary.hash;
        const raw = (prefer: string, hash: string) =>
          fetch(path, {
            headers: { "accept-encoding": prefer, "available-dictionary": hash },
            decompress: false,
          });
        const br = await raw("br, dcz;q=0", available);
        expect(br.headers.get("content-encoding")).toBe("br");
        expect(br.headers.get("vary")).toBe("Accept-Encoding, Available-Dictionary");
        expect(brotliDecompressSync(await br.bytes()).toString()).toBe(contents);
        const dcz = await raw("dcz, br", available);
        expect(dcz.headers.get("content-encoding")).toBe("dcz");
        expect(Buffer.from(await dcz.bytes())).toEqual(
          readFileSync(join(out, "pages/page.html.dcz")),
        );
        const stale = await raw("dcz", "stale");
        expect(await stale.text()).toBe(contents);
        const dictionary = await fetch(new URL(`/${manifest.dictionary.file}`, preview.url));
        expect(dictionary.headers.get("use-as-dictionary")).toBe(
          'match="/*", match-dest=("document")',
        );
        expect(dictionary.headers.get("cache-control")).toContain("immutable");
        expect((await fetch(path, { method: "HEAD" })).status).toBe(200);
      } finally {
        await preview.stop(true);
      }
      expect(readFileSync(join(site, "page.html"), "utf8")).toBe(contents);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
