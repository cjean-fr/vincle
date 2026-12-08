import { serve } from "@hono/node-server";
import { renderToString } from "@vincle/core";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const contacts = [
  { name: "Ada Lovelace", email: "ada@example.com" },
  { name: "Alan Turing", email: "alan@example.com" },
  { name: "Edsger Dijkstra", email: "edsger@example.com" },
  { name: "Grace Hopper", email: "grace@example.com" },
  { name: "Katherine Johnson", email: "katherine@example.com" },
  { name: "Margaret Hamilton", email: "margaret@example.com" },
  { name: "Radia Perlman", email: "radia@example.com" },
  { name: "Barbara Liskov", email: "barbara@example.com" },
];

function ContactList({ q }: { q: string }) {
  const query = q.trim().toLowerCase();
  const matches = contacts.filter(
    (contact) =>
      contact.name.toLowerCase().includes(query) || contact.email.toLowerCase().includes(query),
  );
  if (matches.length === 0) {
    // The query is interpolated as text: Vincle escapes it, markup and all.
    return <p class="empty">No contact matches “{q}”.</p>;
  }
  return (
    <ul>
      {matches.map((contact) => (
        <li>
          <strong>{contact.name}</strong> <a href={`mailto:${contact.email}`}>{contact.email}</a>
        </li>
      ))}
    </ul>
  );
}

function Page() {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Vincle + Hono + htmx</title>
        <script src="/htmx.min.js" defer></script>
        <style>{`
          body { font-family: system-ui, sans-serif; max-width: 36rem; margin: 2rem auto; padding: 0 1rem; }
          input { width: 100%; box-sizing: border-box; padding: 0.5rem 0.75rem; font-size: 1rem; border: 1px solid #cbd5e1; border-radius: 0.375rem; }
          ul { list-style: none; padding: 0; margin: 1rem 0; }
          li { padding: 0.5rem 0; border-bottom: 1px solid #e2e8f0; }
          li a { color: #475569; margin-left: 0.5rem; }
          .empty, .hint { color: #64748b; }
          .hint { font-size: 0.875rem; }
          code { background: #f1f5f9; padding: 0.125rem 0.25rem; border-radius: 0.25rem; }
        `}</style>
      </head>
      <body>
        <h1>Contacts</h1>
        <p>
          Rendered by <code>@vincle/core</code> inside a Hono app. htmx swaps only the list below.
        </p>
        <input
          type="search"
          name="q"
          placeholder="Search contacts…"
          autocomplete="off"
          hx-get="/search"
          hx-trigger="input changed delay:300ms, search"
          hx-target="#results"
        />
        <div id="results">
          <ContactList q="" />
        </div>
        <p class="hint">
          Escaping is structural, not a setting: search for{" "}
          <code>{"<img src=x onerror=alert(1)>"}</code> and it comes back as text.
        </p>
      </body>
    </html>
  );
}

const require = createRequire(import.meta.url);
const htmx = readFileSync(require.resolve("htmx.org/dist/htmx.min.js"));

const app = new Hono();

app.get("/", async (c) => c.html(`<!doctype html>${await renderToString(<Page />)}`));
app.get("/search", async (c) =>
  c.html(await renderToString(<ContactList q={c.req.query("q") ?? ""} />)),
);
app.get("/htmx.min.js", (c) =>
  c.body(htmx, 200, { "content-type": "text/javascript; charset=utf-8" }),
);

const port = Number(process.env.PORT ?? 4323);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Vincle + Hono + htmx: http://localhost:${info.port}/`);
});
