# SSG + shared compression dictionaries

A proof of concept for [RFC 9842, Compression Dictionary Transport](https://www.rfc-editor.org/rfc/rfc9842.html),
scoped to the one place where it pays for a Vincle site: **static output**.

Not a package, not wired into CI, not published. `poc/` exists so the question
"is this worth adopting?" can be answered with bytes instead of opinions.

## What it does

1. Reads a built site (`apps/docs/dist`, or any directory of HTML).
2. Builds one dictionary from the lines every page repeats: shell, navigation,
   footer, design-system classes.
3. Compresses each page against it with Zstandard, and wraps the result in the
   `dcz` framing (magic bytes + SHA-256 of the dictionary + frame).
4. Writes a manifest with per-page sizes and totals.
5. Serves the site with `Use-As-Dictionary` / `Available-Dictionary`
   negotiation, so it can be checked in Chromium.

## Why static only

A shared dictionary is public by construction. The browser announces the hash of
a resource it already has, and the server sends the delta against those bytes.
That only works when the bytes are the same for everyone.

- A page assembled per request cannot be a dictionary, and cannot be compressed
  against one: its content is not in the dictionary.
- A dictionary that encodes one visitor's data turns compression into an
  oracle: if the response shrinks when an attacker injects text, the attacker
  learns that text was in the dictionary.
- A build-time site has neither problem. Nothing personal is in the templates.

The second consequence matters for Vincle specifically: this is a **static**
optimisation, and the dynamic path (`renderToStream`, per-request `<Defer>`)
is out of scope by design, not by omission.

## What it measures

Three rungs, and the honest comparison is rung 2 against rung 3, not against
uncompressed HTML:

| | |
| --- | --- |
| html | what the server writes |
| zstd -19 | what a normal `Content-Encoding: zstd` gives |
| dcz | the same, compressed against the dictionary |

The build prints the delta per page, the totals, and one number that decides
everything: **after how many page views the dictionary has paid for itself**.
A first visit downloads the dictionary; every later page is cheaper.

That number is the whole business case. On a documentation site with a shared
chrome, it is small. On a single-page site, it is infinite, and the answer is
no.

## Run it

```sh
brew install zstd          # or: apt-get install zstd
bun run build              # packages
cd apps/docs && bun run generate
cd ../..
bun poc/ssg-dictionary/build.ts --site apps/docs/dist
bun poc/ssg-dictionary/serve.ts --site apps/docs/dist
```

Then open <http://127.0.0.1:8787/> in Chromium 130+ and compare the first load
with the second. Options: `--max-dictionary` (bytes, default 64 KiB),
`--match` (the URL Pattern advertised to the browser, default `/*`),
`--out` (output directory, default `.out`).

## What it does not prove

- **No real browser coverage.** It proves bytes, not behaviour. The negotiation
  path is a few headers and one hash comparison; whether Chromium accepts the
  framing has to be checked in DevTools, network panel, on the second load.
- **No CDN.** Cloudflare exposes this in passthrough mode only: it forwards the
  headers and the `dcb`/`dcz` encodings, and varies its cache key, but the
  origin still produces the deltas. A CDN that recompresses or drops `Vary`
  breaks the whole thing silently.
- **No intermediaries.** Buffering proxies are a separate risk, and this POC
  does not pretend to test them.
- **No freshness handling.** The separate-dictionary path avoids the trap MDN
  documents for HTML-as-dictionary (a page served `no-cache` is dropped as a
  dictionary without an error), but a real integration still has to decide
  `Cache-Control` on the dictionary itself.
- **No multi-version deltas.** It keeps one dictionary per build. Keeping the
  last N versions multiplies cache entries, and that cost is not measured here.

## If it ever graduates

The shape would be a build step in `@vincle/ssg`, not a new package:

- `dictionary: true` in `ssg.config.ts`, plus the size budget.
- The generator already knows the layouts and the shared markup; that is the
  part no bundler can do, and the reason this belongs here rather than in a
  generic asset pipeline.
- Emit `dictionary.dat` and the variants next to the HTML, plus the
  `Use-As-Dictionary` headers in `_headers` for hosts that read them.
- Keep it opt-in, and keep it off until the measurement above is printed in the
  build output.

Browser support today: Chromium 130+ (Chrome, Edge, Opera, Samsung); Firefox
has an implementation in progress; Safari has announced nothing. The design
degrades to plain Brotli/Zstandard, so the downside is a build artefact nobody
downloads.
