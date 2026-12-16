import { serve } from "@hono/node-server";
import { renderToString } from "@vincle/core";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// A searchable directory, rendered on the server by Vincle inside Hono.
// htmx swaps the result list; the only script on the page is htmx itself.
// `npm start` serves this file precompiled (see build.mjs): the JSX below
// becomes template literals at build time, Deno-style, on Node.

type Contact = { name: string; email: string; role: string };

const contacts: Contact[] = [
  { name: "Ada Lovelace", email: "ada@example.com", role: "Algorithms" },
  { name: "Alan Turing", email: "alan@example.com", role: "Computation" },
  { name: "Edsger Dijkstra", email: "edsger@example.com", role: "Algorithms" },
  { name: "Grace Hopper", email: "grace@example.com", role: "Compilers" },
  { name: "Katherine Johnson", email: "katherine@example.com", role: "Orbital mechanics" },
  { name: "Margaret Hamilton", email: "margaret@example.com", role: "Flight software" },
  { name: "Radia Perlman", email: "radia@example.com", role: "Networks" },
  { name: "Barbara Liskov", email: "barbara@example.com", role: "Programming languages" },
  { name: "Donald Knuth", email: "donald@example.com", role: "Algorithms" },
  { name: "Frances Allen", email: "frances@example.com", role: "Compilers" },
  { name: "Tim Berners-Lee", email: "tim@example.com", role: "Web" },
  { name: "Vint Cerf", email: "vint@example.com", role: "Networks" },
  { name: "Karen Spärck Jones", email: "karen@example.com", role: "Information retrieval" },
  { name: "Leslie Lamport", email: "leslie@example.com", role: "Distributed systems" },
  { name: "Sophie Wilson", email: "sophie@example.com", role: "Processors" },
  { name: "Lynn Conway", email: "lynn@example.com", role: "VLSI design" },
];

// Async on purpose: swap this body for a database query or a fetch and
// nothing else changes. Vincle components await natively — no Suspense
// boundary, no client runtime waiting on the other side.
async function searchContacts(q: string): Promise<Contact[]> {
  const query = q.trim().toLowerCase();
  return contacts.filter(
    (contact) =>
      contact.name.toLowerCase().includes(query) ||
      contact.email.toLowerCase().includes(query) ||
      contact.role.toLowerCase().includes(query),
  );
}

async function ContactList({ q }: { q: string }) {
  const matches = await searchContacts(q);
  if (matches.length === 0) {
    // The query is interpolated as text: Vincle escapes it, markup and all.
    return <p class="empty">No contact matches “{q}”.</p>;
  }
  return (
    <>
      <p class="count">
        {matches.length} of {contacts.length} contacts
      </p>
      <ul>
        {matches.map((contact) => (
          <li>
            <strong>{contact.name}</strong>
            <span class="role">{contact.role}</span>
            <a href={`mailto:${contact.email}`}>{contact.email}</a>
          </li>
        ))}
      </ul>
    </>
  );
}

const require = createRequire(import.meta.url);
const htmxVersion = require("htmx.org/package.json").version as string;
const htmxPath = `/htmx-${htmxVersion}.min.js`;
const htmx = readFileSync(require.resolve("htmx.org/dist/htmx.min.js"));

function Page() {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Vincle + Hono + htmx</title>
        <script src={htmxPath} defer></script>
        <style>{`
          :root { color-scheme: light dark; }
          body { font-family: system-ui, sans-serif; max-width: 38rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
          h1 { margin-bottom: 0.25rem; }
          .lede { color: #64748b; margin-top: 0; }
          input { width: 100%; box-sizing: border-box; padding: 0.6rem 0.8rem; font-size: 1rem; border: 1px solid #94a3b8; border-radius: 0.5rem; }
          ul { list-style: none; padding: 0; margin: 0.5rem 0; }
          li { display: flex; gap: 0.75rem; align-items: baseline; padding: 0.55rem 0; border-bottom: 1px solid #e2e8f0; }
          li .role { color: #64748b; font-size: 0.875rem; }
          li a { color: #475569; margin-left: auto; font-size: 0.875rem; }
          .count, .empty, .hint, footer { color: #64748b; font-size: 0.875rem; }
          code { background: #f1f5f9; padding: 0.125rem 0.25rem; border-radius: 0.25rem; }
          @media (prefers-color-scheme: dark) {
            li { border-bottom-color: #334155; }
            code { background: #1e293b; }
          }
        `}</style>
      </head>
      <body>
        <h1>Contacts</h1>
        <p class="lede">
          JSX rendered to final HTML by <code>@vincle/core</code> inside Hono, precompiled at
          build time. htmx swaps only the list below — view source: the only script is htmx.
        </p>
        <label>
          Search by name, email or field
          <input
            type="search"
            name="q"
            placeholder="Search contacts…"
            aria-label="Search contacts"
            autocomplete="off"
            hx-get="/search"
            hx-trigger="input changed delay:300ms, search"
            hx-target="#results"
          />
        </label>
        <div id="results">
          <ContactList q="" />
        </div>
        <p class="hint">
          Escaping is structural, not a setting: search for{" "}
          <code>{"<img src=x onerror=alert(1)>"}</code> and it comes back as text.
        </p>
        <footer id="render-time"></footer>
      </body>
    </html>
  );
}

// Measure every render and say so: in the page footer for the first load,
// under the list for htmx fragments, and as a Server-Timing header always.
// These are this machine's numbers for this request, not a benchmark claim.
function formatMs(ms: number): string {
  return ms < 1 ? `${Math.round(ms * 1000)} µs` : `${ms.toFixed(2)} ms`;
}

async function render(node: unknown): Promise<{ html: string; ms: number }> {
  const start = performance.now();
  const html = await renderToString(node);
  return { html, ms: performance.now() - start };
}

const app = new Hono();

app.get("/", async (c) => {
  const { html, ms } = await render(<Page />);
  const footer = `This page rendered on the server in ${formatMs(ms)}, no client runtime.`;
  c.header("server-timing", `render;dur=${ms.toFixed(3)}`);
  return c.html(
    `<!doctype html>${html.replace('<footer id="render-time"></footer>', `<footer id="render-time">${footer}</footer>`)}`,
  );
});

app.get("/search", async (c) => {
  const { html, ms } = await render(<ContactList q={c.req.query("q") ?? ""} />);
  c.header("server-timing", `render;dur=${ms.toFixed(3)}`);
  return c.html(`${html}<p class="count">Fragment rendered in ${formatMs(ms)}.</p>`);
});

// Versioned URL, served from the npm package (not a CDN), cacheable forever.
app.get(htmxPath, (c) =>
  c.body(htmx, 200, {
    "content-type": "text/javascript; charset=utf-8",
    "cache-control": "public, max-age=31536000, immutable",
  }),
);

const port = Number(process.env.PORT ?? 4323);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Vincle + Hono + htmx: http://localhost:${info.port}/`);
});
