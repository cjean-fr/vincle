import { jsx } from "@vincle/core/jsx-runtime";
import { createHash } from "node:crypto";
import { Agent, createServer, get } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultDist = fileURLToPath(new URL("../../../packages/flow/dist", import.meta.url));
const [dist = defaultDist, blocks = "8", count = "65", warmup = "150"] = process.argv.slice(2);
if ([blocks, count, warmup].some((n) => !Number.isSafeInteger(Number(n)) || Number(n) < 1))
  throw new Error(
    "Usage: [runtime] flow-http.js [flow-dist-dir] [blocks] [samples-per-block] [warmup]",
  );
const load = (name) => import(pathToFileURL(resolve(dist, `${name}.js`)).href);
const { Defer } = await load("index");
const { NativeAdapter, HtmxAdapter } = await load("adapters/index");
const { serve } = await load("http");
const now = () => performance.now();
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const url = new Request("http://localhost");
const scenarios = [
  ["native-page", NativeAdapter, "html", 48, 0],
  ["native-defer", NativeAdapter, "html", 48, 3],
  ["native-io", NativeAdapter, "html", 48, 3, 12],
  ["htmx-defer", HtmxAdapter, "html", 48, 3],
  ["htmx-sse", HtmxAdapter, "sse", 48, 3],
];
const summary =
  "Un article sur le rendu côté serveur, les mises à jour progressives et le caractère rendu 👋.";
const book = ({ value: i }) =>
  jsx("article", {
    children: [
      jsx("h2", { children: `Article ${i + 1}` }),
      jsx("a", { href: `/articles/${i + 1}`, children: "Lire la suite" }),
      jsx("p", { children: summary }),
    ],
  });
const patch = (i) =>
  jsx("ul", {
    children: [
      jsx("li", { children: "Ça s’affiche sans recharger." }),
      jsx("li", { children: `Notes ${i + 1} 🗒️` }),
      jsx("li", { children: jsx("span", { "data-bench": `patch-${i}` }) }),
    ],
  });
const page =
  (articles, fragments, io = 0) =>
  () =>
    jsx("html", {
      lang: "fr",
      children: [
        jsx("head", { children: jsx("title", { children: "Actualités" }) }),
        jsx("body", {
          children: jsx("main", {
            children: [
              jsx("h1", { children: "Actualités du jour" }),
              Array.from({ length: articles }, (_, i) => jsx(book, { value: i })),
              Array.from({ length: fragments }, (_, i) =>
                jsx("section", {
                  children: [
                    jsx("h2", { children: `Commentaires ${i + 1}` }),
                    jsx(Defer, {
                      target: `comments-${i}`,
                      fallback: jsx("p", { children: "Chargement…" }),
                      children: io
                        ? async () => {
                            await delay(io * (i + 1));
                            return patch(i);
                          }
                        : async () => patch(i),
                    }),
                  ],
                }),
              ),
              jsx("footer", { "data-bench": "shell-end", children: "Fin de la page" }),
            ],
          }),
        }),
      ],
    });
const fixtures = new Map(
  scenarios.map(([name, adapter, transport, articles, fragments, io]) => [
    name,
    {
      fragments,
      shell:
        '<footer data-bench="shell-end">Fin de la page</footer></main>' +
        (transport === "sse" ? "\n\n" : ""),
      patches: Array.from(
        { length: fragments },
        (_, i) =>
          `data-bench="patch-${i}"></span></li></ul>` +
          (adapter === NativeAdapter ? "</template>" : "</div>") +
          (transport === "sse" ? "\n\n" : ""),
      ),
      render: () =>
        serve(
          url,
          page(articles, fragments, io),
          adapter,
          transport === "sse" ? { transport, mode: "partial" } : undefined,
        ),
    },
  ]),
);
const internal = {};
async function run(name) {
  const { render } = fixtures.get(name);
  const start = now();
  const pending = render();
  internal.call = now() - start;
  const response = await pending;
  internal.response = now() - start;
  return response;
}
const bunServer =
  typeof Bun !== "undefined"
    ? Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => run(new URL(req.url).pathname.slice(1)),
      })
    : null;
const server =
  !bunServer &&
  createServer(async (req, res) => {
    try {
      const response = await run(req.url.slice(1));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.flushHeaders();
      await pipeline(Readable.fromWeb(response.body), res);
    } catch (e) {
      res.destroy(e);
    }
  });
if (server) await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
const base = `http://127.0.0.1:${bunServer?.port ?? server.address().port}/`;
const measured = ["call", "response", "headers", "shell", "firstPatch", "lastPatch", "end"];
const ranks = (inOrder, p) => inOrder[Math.ceil(inOrder.length * p) - 1];
// Requests are serial on one keep-alive connection, so `internal` belongs to this response.
function sample(name, verify) {
  const fixture = fixtures.get(name);
  return new Promise((complete, reject) => {
    const start = now();
    get(base + name, { agent }, (res) => {
      const headers = now() - start;
      let shell, firstPatch, lastPatch;
      let prefix = "";
      let bytes = 0;
      const seen = new Set();
      const decoder = new TextDecoder();
      const hash = verify ? createHash("sha256") : null;
      res.on("data", (buffer) => {
        const t = now() - start;
        bytes += buffer.length;
        hash?.update(buffer);
        if (shell === undefined || seen.size < fixture.fragments) {
          prefix += decoder.decode(buffer, { stream: true });
          if (shell === undefined && prefix.includes(fixture.shell)) shell = t;
          for (const mark of fixture.patches) {
            if (!seen.has(mark) && prefix.includes(mark)) {
              seen.add(mark);
              firstPatch ??= t;
              if (seen.size === fixture.fragments) lastPatch = t;
            }
          }
          // Preserve any marker split across TCP reads, without retaining the whole body.
          prefix = prefix.slice(-256);
        }
      });
      res.on("end", () => {
        const end = now() - start;
        if (
          res.statusCode !== 200 ||
          shell === undefined ||
          seen.size !== fixture.fragments ||
          firstPatch < shell
        ) {
          reject(
            new Error(
              `Invalid stream for ${name}: ${res.statusCode}, shell ${shell}, patches ${seen.size}`,
            ),
          );
        } else
          complete({
            ...internal,
            headers,
            shell,
            firstPatch,
            lastPatch,
            end,
            bytes,
            hash: hash?.digest("hex"),
          });
      });
      res.on("error", reject);
    }).on("error", reject);
  });
}
try {
  const output = Object.fromEntries(scenarios.map(([name]) => [name, { blocks: [] }]));
  for (const [name, , , , , io] of scenarios) {
    output[name].wire = await sample(name, true);
    for (let i = 0; i < (io ? 4 : Number(warmup)); i++) await sample(name);
  }
  for (let block = 0; block < Number(blocks); block++) {
    for (const [name, , , , , io] of block % 2 ? scenarios.toReversed() : scenarios) {
      const samples = [];
      for (let i = 0; i < (io ? Math.max(4, Math.ceil(count / 10)) : Number(count)); i++)
        samples.push(await sample(name));
      if (samples.some(({ bytes }) => bytes !== output[name].wire.bytes))
        throw new Error("Variation in response size");
      output[name].blocks.push(
        Object.fromEntries(
          measured.map((key) => {
            const order = samples
              .map((r) => r[key])
              .filter(Number.isFinite)
              .toSorted((a, b) => a - b);
            return [key, [ranks(order, 0.5), ranks(order, 0.95)]];
          }),
        ),
      );
    }
  }
  console.log(JSON.stringify(output, null, 2));
} finally {
  agent.destroy();
  if (bunServer) bunServer.stop(true);
  else server.close();
}
