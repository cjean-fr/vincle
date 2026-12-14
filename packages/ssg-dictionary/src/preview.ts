import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import type { Manifest, Page } from "./model.ts";

import { dictionaryError } from "./model.ts";
import { pageRoutes, selectEncoding, vary } from "./model.ts";

/** Both input trees are trusted output owned by the developer running this preview. */
export function startPreview(site: string, out: string, port: number) {
  const manifest: Manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  const dictionaryPath = `/${manifest.dictionary.file}`;
  const routes = new Map<string, Page>();
  // Exact file paths win over aliases; foo.html wins over foo/index.html for /foo.
  for (const page of manifest.pages) {
    for (const route of pageRoutes(page.file)) {
      if (!routes.has(route) || route.endsWith(".html")) routes.set(route, page);
    }
  }
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      const path = new URL(request.url).pathname;
      const send = (file: string, headers?: Record<string, string>) => {
        const data = Bun.file(file);
        return new Response(request.method === "HEAD" ? null : data, {
          headers: { "content-length": String(data.size), "content-type": data.type, ...headers },
        });
      };
      if (path === dictionaryPath) {
        return send(join(out, manifest.dictionary.file), {
          "content-type": "application/octet-stream",
          "cache-control": "public, max-age=31536000, immutable",
          "use-as-dictionary": 'match="/*", match-dest=("document")',
        });
      }
      const page = routes.get(path);
      if (page) {
        const encoding = selectEncoding(request.headers, manifest.dictionary);
        if (!encoding) return new Response(null, { status: 406, headers: { vary } });
        const file = encoding === "identity" ? join(site, page.file) : join(out, page[encoding]);
        return send(file, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          link: `<${dictionaryPath}>; rel="compression-dictionary"`,
          vary,
          ...(encoding === "identity" ? {} : { "content-encoding": encoding }),
        });
      }
      try {
        const candidate = realpathSync(resolve(site, `.${decodeURIComponent(path)}`));
        if (candidate.startsWith(`${site}${sep}`) && statSync(candidate).isFile())
          return send(candidate);
      } catch {
        // Malformed path, missing file or unreadable asset.
      }
      return new Response("Not found", { status: 404 });
    },
  });
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      site: { type: "string" },
      out: { type: "string" },
      port: { type: "string", default: "8787" },
    },
  });
  if (!values.site || !values.out)
    throw dictionaryError(
      "INVALID_ARGUMENT",
      "Usage: preview --site <built site> --out <generated artifacts> [--port <number>]",
    );
  const server = startPreview(
    realpathSync(values.site),
    realpathSync(values.out),
    Number(values.port),
  );
  console.log(`Preview on ${server.url}`);
}
