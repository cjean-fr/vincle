import type { VNode } from "@vincle/core";

import { describe, it, expect } from "bun:test";

import { TurboAdapter, NativeAdapter, WebPlatformAdapter, EsiAdapter } from "./adapters/index.js";
import { renderToStatic, Defer } from "./index.js";

describe("renderToStatic", () => {
  it("works without options for pure-static rendering", async () => {
    const result = await renderToStatic(async (ctx) => {
      const html = await ctx.renderPage(() => (
        <html>
          <body>
            <p>hi</p>
          </body>
        </html>
      ));
      return html;
    });
    expect(result).toContain("<p>hi</p>");
    // pure-static (no fragments) → no adapter, no polyfill
    expect(result).not.toContain("<script>");
  });

  it("accepts a plain string as Defer fallback, since JSX.Element covers Renderable", async () => {
    const result = await renderToStatic(
      async (ctx) => {
        const html = await ctx.renderPage(() => (
          <html>
            <body>
              <Defer target="content" fallback="Loading & waiting">
                <span>real</span>
              </Defer>
            </body>
          </html>
        ));
        return html;
      },
      { adapter: NativeAdapter },
    );
    expect(result).toContain("Loading &amp; waiting");
  });

  it("collects fragments without flushing them", async () => {
    const AsyncContent = async () => (<span>real</span>) as VNode;
    const result = await renderToStatic(
      async (ctx) => {
        const html = await ctx.renderPage(() => (
          <html>
            <body>
              <Defer target="content">{AsyncContent()}</Defer>
            </body>
          </html>
        ));
        // The shell is complete before any flush: that's what this suite checks.
        const ids: string[] = [];
        await ctx.emitFragments((id) => void ids.push(id));
        return { html, ids };
      },
      { adapter: TurboAdapter },
    );
    expect(result.html).toContain('id="content"');
    expect(result.html).not.toContain("turbo-stream");
    expect(result.ids).toEqual(["content"]);
  });

  it("applies adapter.transformShell: polyfill injected when fragments exist", async () => {
    const AsyncContent = async () => (<span>x</span>) as VNode;
    const result = await renderToStatic(
      async (ctx) =>
        ctx.renderPage(() => (
          <html>
            <head></head>
            <body>
              <Defer target="x">{AsyncContent()}</Defer>
            </body>
          </html>
        )),
      { adapter: NativeAdapter },
    );
    expect(result).toContain("MutationObserver");
  });

  describe("ctx.emitFragments", () => {
    it("wraps each fragment in adapter.Frame and hands it to the callback", async () => {
      const written: Array<{ id: string; url: string; html: string }> = [];
      await renderToStatic(
        async (ctx) => {
          await ctx.renderPage(() => (
            <html>
              <body>
                <Defer target="content">
                  <span>real</span>
                </Defer>
              </body>
            </html>
          ));
          await ctx.emitFragments((id, url, html) => void written.push({ id, url, html }));
        },
        { adapter: TurboAdapter },
      );
      expect(written).toHaveLength(1);
      expect(written[0]!.id).toBe("content");
      expect(written[0]!.url).toBe("/fragments/content.html");
      expect(written[0]!.html).toContain("<turbo-frame");
      expect(written[0]!.html).toContain("<span>real</span>");
    });

    it("uses a custom generatePath", async () => {
      const urls: string[] = [];
      await renderToStatic(
        async (ctx) => {
          await ctx.renderPage(() => (
            <html>
              <body>
                <Defer target="content">
                  <span>real</span>
                </Defer>
              </body>
            </html>
          ));
          await ctx.emitFragments((_id, url) => void urls.push(url));
        },
        { adapter: TurboAdapter, generatePath: (id) => `/f/${id}.html` },
      );
      expect(urls).toEqual(["/f/content.html"]);
    });

    it("throws a clear error when <Defer> is used without an adapter", async () => {
      const AsyncContent = async () => (<span>x</span>) as VNode;
      const result = renderToStatic(async (ctx: any) => {
        await ctx.renderPage(() => (
          <html>
            <body>
              <Defer target="x">{AsyncContent()}</Defer>
            </body>
          </html>
        ));
        await ctx.emitFragments(() => {});
      });
      await expect(result).rejects.toThrow("Defer requires an adapter");
    });

    it("wraps each fragment in adapter.Frame when adapter is configured", async () => {
      const written: Array<{ id: string; html: string }> = [];
      await renderToStatic(
        async (ctx) => {
          await ctx.renderPage(() => (
            <html>
              <body>
                <Defer target="content">
                  <span>real</span>
                </Defer>
              </body>
            </html>
          ));
          await ctx.emitFragments((id, _url, html) => void written.push({ id, html }));
        },
        { adapter: NativeAdapter },
      );
      expect(written).toHaveLength(1);
      expect(written[0]!.id).toBe("content");
      expect(written[0]!.html).toBe("<span>real</span>");
    });
  });

  it("ESI: placeholders become esi:include, fragments materialize as-is", async () => {
    const files: Record<string, string> = {};
    const AsyncContent = async () => (<span>real</span>) as VNode;
    await renderToStatic(
      async (ctx) => {
        const page = await ctx.renderPage(() => (
          <html>
            <body>
              <Defer target="content">{AsyncContent()}</Defer>
            </body>
          </html>
        ));
        files["index"] = page;
        await ctx.emitFragments((_id, url, html) => void (files[url] = html));
      },
      { adapter: EsiAdapter, generatePath: (id) => `/esi/${id}.html` },
    );
    expect(files["index"]).toContain("esi:include");
    expect(files["index"]).toContain('src="/esi/content.html"');
    expect(files["/esi/content.html"]).toContain("<span>real</span>");
  });

  it("prefixes the generated ids with idPrefix, in the page and in the files", async () => {
    const urls: string[] = [];
    const page = await renderToStatic(
      async (ctx) => {
        const html = await ctx.renderPage(() => <Defer>{async () => <span>real</span>}</Defer>);
        await ctx.emitFragments((_id, url) => void urls.push(url));
        return html;
      },
      { adapter: EsiAdapter, idPrefix: "news-" },
    );
    expect(urls).toEqual(["/fragments/news-1.html"]);
    expect(page).toContain('src="/fragments/news-1.html"');
  });

  describe("SSG stress: concurrency (regression: initFlowAssets race)", () => {
    const PAGE_COUNT = 50;

    it("renders many pages concurrently without cross-contamination", async () => {
      const pages = await Promise.all(
        Array.from({ length: PAGE_COUNT }, (_, i) =>
          renderToStatic(async (ctx) =>
            ctx.renderPage(() => (
              <html>
                <body>
                  <p>page-{i}</p>
                </body>
              </html>
            )),
          ),
        ),
      );

      expect(pages).toHaveLength(PAGE_COUNT);
      for (let i = 0; i < PAGE_COUNT; i++) {
        expect(pages[i]).toContain(`<p>page-${i}</p>`);
        for (let j = 0; j < PAGE_COUNT; j++) {
          if (j !== i) {
            expect(pages[i]).not.toContain(`<p>page-${j}</p>`);
          }
        }
      }
    });

    it("renders many pages with fragments concurrently", async () => {
      const pages = await Promise.all(
        Array.from({ length: PAGE_COUNT }, (_, i) =>
          renderToStatic(
            async (ctx) => {
              const AsyncContent = async () => (<span>frag-{i}</span>) as VNode;
              const html = await ctx.renderPage(() => (
                <html>
                  <body>
                    <p>page-{i}</p>
                    <Defer target={`frag-${i}`}>{AsyncContent()}</Defer>
                  </body>
                </html>
              ));
              const ids: string[] = [];
              await ctx.emitFragments((id) => void ids.push(id));
              return { html, ids };
            },
            { adapter: TurboAdapter },
          ),
        ),
      );

      expect(pages).toHaveLength(PAGE_COUNT);
      for (let i = 0; i < PAGE_COUNT; i++) {
        const page = pages[i]!;
        expect(page.html).toContain(`<p>page-${i}</p>`);
        expect(page.ids).toEqual([`frag-${i}`]);
      }
    });

    it("handles mixed load with and without fragments, high concurrency", async () => {
      const [purePages, fragmentPages]: [string[], Array<{ html: string; ids: string[] }>] =
        await Promise.all([
          Promise.all(
            Array.from({ length: PAGE_COUNT / 2 }, (_, k) => {
              const i = k * 2;
              return renderToStatic(async (ctx) => {
                const html = await ctx.renderPage(() => (
                  <html>
                    <body>
                      <p>page-{i}</p>
                    </body>
                  </html>
                ));
                return html;
              });
            }),
          ),
          Promise.all(
            Array.from({ length: PAGE_COUNT / 2 }, (_, k) => {
              const i = k * 2 + 1;
              return renderToStatic(
                async (ctx) => {
                  const AsyncContent = async () => (<span>odd-{i}</span>) as VNode;
                  const html = await ctx.renderPage(() => (
                    <html>
                      <body>
                        <p>page-{i}</p>
                        <Defer target={`t-${i}`}>{AsyncContent()}</Defer>
                      </body>
                    </html>
                  ));
                  const ids: string[] = [];
                  await ctx.emitFragments((id) => void ids.push(id));
                  return { html, ids };
                },
                { adapter: TurboAdapter },
              );
            }),
          ),
        ]);

      for (let k = 0; k < PAGE_COUNT / 2; k++) {
        const pure = purePages[k]!;
        const frag = fragmentPages[k]!;
        const iEven = k * 2;
        const iOdd = k * 2 + 1;
        expect(pure).toContain(`<p>page-${iEven}</p>`);
        expect(frag.html).toContain(`<p>page-${iOdd}</p>`);
        expect(frag.ids).toEqual([`t-${iOdd}`]);
      }
    });
  });

  it("<Defer> with async content uses NativeAdapter when explicitly passed", async () => {
    const AsyncContent = async () => (<span>real</span>) as VNode;
    const html = await renderToStatic(
      async (ctx) =>
        ctx.renderPage(() => (
          <html>
            <head></head>
            <body>
              <Defer target="content">{AsyncContent()}</Defer>
            </body>
          </html>
        )),
      { adapter: NativeAdapter },
    );
    expect(html).toContain('<?start name="content">'); // Native placeholder marker
    expect(html).toContain("MutationObserver"); // polyfill injected: a fragment exists
  });
});

describe("emitFragments across pages", () => {
  // The site-generator shape: render a page, write its fragments, next page.
  // `flushFragments` tracks processed ids per call, so the store used to keep
  // every earlier page's templates: page N re-emitted N fragments and replayed
  // each lazy factory, which for a `(signal) => fetch(...)` means one refetch
  // per remaining page.
  it("emits only the current page's fragments, and runs each factory once", async () => {
    let factoryCalls = 0;
    const emitted: string[][] = [];

    await renderToStatic(
      async (ctx) => {
        for (const page of ["one", "two", "three"]) {
          await ctx.renderPage(() => (
            <html>
              <body>
                <Defer target={page}>
                  {() => {
                    factoryCalls++;
                    return <b>{page}</b>;
                  }}
                </Defer>
              </body>
            </html>
          ));
          const ids: string[] = [];
          await ctx.emitFragments((id) => void ids.push(id));
          emitted.push(ids);
        }
      },
      { adapter: TurboAdapter },
    );

    expect(emitted).toEqual([["one"], ["two"], ["three"]]);
    expect(factoryCalls).toBe(3);
  });
});

describe("WICG Fragment Include static output", () => {
  it("fetches a raw fragment with native src and keeps fallback in the target range", async () => {
    const files: Record<string, string> = {};
    const shell = await renderToStatic(
      async (ctx) => {
        const html = await ctx.renderPage(() => (
          <html>
            <body>
              <Defer target="header" fallback={<p>Loading</p>}>
                <nav>Links</nav>
              </Defer>
            </body>
          </html>
        ));
        await ctx.emitFragments((_id, url, content) => {
          files[url] = content;
        });
        return html;
      },
      { adapter: WebPlatformAdapter },
    );
    expect(shell).toContain('<?start name="header"><p>Loading</p><?end>');
    expect(shell).toContain('<template for="header" src="/fragments/header.html"></template>');
    expect(shell).not.toContain("data-src");
    expect(shell).not.toContain("<script");
    expect(files["/fragments/header.html"]).toBe("<nav>Links</nav>");
  });
});
