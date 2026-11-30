#!/usr/bin/env bun
/**
 * Serves a built site with RFC 9842 content negotiation, so the POC can be
 * checked in a real browser instead of only in bytes.
 *
 * - `Use-As-Dictionary` advertises the dictionary for document requests.
 * - `Link: rel="compression-dictionary"` makes the browser fetch it in idle
 *   time, without touching the page HTML (no injection, so the pre-compressed
 *   variants stay byte-identical to the files on disk).
 * - When a request advertises `dcz` and our dictionary hash, the `dcz` variant
 *   is served; otherwise the plain HTML.
 *
 * Usage:
 *   bun poc/ssg-dictionary/serve.ts --site apps/docs/dist --out .out --port 8787
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";

interface PageRecord {
  urlPath: string;
  file: string;
  dcz: string;
  htmlBytes: number;
  zstdBytes: number;
  dczBytes: number;
}

interface Manifest {
  dictionary: { file: string; bytes: number; sha256Base64: string; id: string; match: string };
  pages: PageRecord[];
  totals: { htmlBytes: number; zstdBytes: number; dczBytes: number };
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".xml": "application/xml",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff2": "font/woff2",
};

function readOption(argv: string[], name: string, fallback: string): string {
  const index = argv.indexOf(`--${name}`);
  const value = index === -1 ? undefined : argv[index + 1];
  return value ?? fallback;
}

const argv = process.argv.slice(2);
const site = resolve(readOption(argv, "site", "apps/docs/dist"));
const out = resolve(readOption(argv, "out", ".out"));
const port = Number(readOption(argv, "port", "8787"));

if (!existsSync(site)) {
  console.error(`No site at ${site}. Run build.ts first, then build the site.`);
  process.exit(1);
}

const manifestPath = join(out, "manifest.json");
if (!existsSync(manifestPath)) {
  console.error(`No manifest at ${manifestPath}. Run build.ts first.`);
  process.exit(1);
}

const manifest: Manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const dictionary = readFileSync(join(out, manifest.dictionary.file));
const advertised = `:${manifest.dictionary.sha256Base64}:`;
const pages = new Map(manifest.pages.map((page) => [page.file, page]));

/** Resolve a URL path to a file inside `site`, refusing anything outside it. */
function resolveFile(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  const candidates = decoded.endsWith("/")
    ? [join(site, decoded, "index.html")]
    : [join(site, decoded), join(site, decoded, "index.html")];

  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (!resolved.startsWith(site + sep)) continue;
    if (existsSync(resolved) && statSync(resolved).isFile()) return resolved;
  }

  return null;
}

function log(kind: string, pathname: string, bytes: number): void {
  const size = `${bytes}`.padStart(7);
  console.log(`${kind.padEnd(6)} ${size}  ${pathname}`);
}

const server = Bun.serve({
  port,
  fetch(request) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === "/dictionary.dat") {
      log("dict", pathname, dictionary.length);
      return new Response(dictionary, {
        headers: {
          "content-type": "application/octet-stream",
          "cache-control": "public, max-age=86400",
          "use-as-dictionary": `match="${manifest.dictionary.match}", match-dest=("document"), id="${manifest.dictionary.id}"`,
        },
      });
    }

    const file = resolveFile(pathname);
    if (file === null) {
      return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
    }

    const relativePath = relative(site, file).split(sep).join("/");
    const record = pages.get(relativePath);
    const headers = new Headers({
      "cache-control": "public, max-age=60, stale-while-revalidate=86400",
      "vary": "Accept-Encoding, Available-Dictionary",
    });

    if (record !== undefined) {
      headers.set("content-type", "text/html; charset=utf-8");
      headers.set("link", '</dictionary.dat>; rel="compression-dictionary"');

      const accepted = (request.headers.get("accept-encoding") ?? "").toLowerCase();
      const available = request.headers.get("available-dictionary");
      const delta = accepted.includes("dcz") && available === advertised;

      if (delta) {
        const body = readFileSync(join(out, record.dcz));
        headers.set("content-encoding", "dcz");
        log("delta", pathname, body.length);
        return new Response(body, { headers });
      }

      const body = readFileSync(file);
      log("html", pathname, body.length);
      return new Response(body, { headers });
    }

    headers.set("content-type", TYPES[extname(file)] ?? "application/octet-stream");
    const body = readFileSync(file);
    log("asset", pathname, body.length);
    return new Response(body, { headers });
  },
});

console.log(`\nServing ${site}`);
console.log(`dictionary ${manifest.dictionary.bytes} bytes, ${manifest.pages.length} pages`);
console.log(`http://127.0.0.1:${server.port}/  (Chromium 130+ only for the delta path)\n`);
