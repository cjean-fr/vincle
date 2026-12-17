import { renderToString } from "@vincle/core";
import { describe, expect, it } from "bun:test";

import { NativeAdapter, TurboAdapter } from "../adapters/index.js";
import { Defer, Suspense, renderToFlowEvents, renderToStream } from "../index.js";
import { collect } from "../test-utils.js";

const quiet = async <T,>(fn: () => Promise<T>): Promise<T> => {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
};

describe("Suspense: kitajs-shaped alias of Defer", () => {
  it("emits the same wire as the equivalent Defer, rid accepted", async () => {
    async function Content() {
      return <p>Loaded</p>;
    }
    const page = (boundary: "defer" | "suspense") => () => (
      <html>
        <body>
          {boundary === "defer" ? (
            <Defer fallback={<p>Loading…</p>}>
              <Content />
            </Defer>
          ) : (
            // oxlint-disable-next-line @vincle/no-suspense-rid -- exercise kitajs source compatibility
            <Suspense rid={42} fallback={<p>Loading…</p>}>
              <Content />
            </Suspense>
          )}
        </body>
      </html>
    );

    const defer = await collect(renderToStream(page("defer"), NativeAdapter));
    const suspense = await collect(renderToStream(page("suspense"), NativeAdapter));
    expect(suspense).toBe(defer);
    expect(suspense).toContain("Loading…");
    expect(suspense).toContain("Loaded");
  });

  it("patches independent boundaries in completion order", async () => {
    const slow = Promise.withResolvers<string>();
    const fast = Promise.withResolvers<string>();
    async function Slow() {
      return <p>{await slow.promise}</p>;
    }
    async function Fast() {
      return <p>{await fast.promise}</p>;
    }
    const reader = renderToFlowEvents(
      () => (
        <html>
          <body>
            {/* oxlint-disable-next-line @vincle/no-suspense-rid -- exercise kitajs source compatibility */}
            <Suspense rid="req-1" fallback={<p>Slow loading</p>}>
              <Slow />
            </Suspense>
            {/* oxlint-disable-next-line @vincle/no-suspense-rid -- exercise kitajs source compatibility */}
            <Suspense rid="req-1" fallback={<p>Fast loading</p>}>
              <Fast />
            </Suspense>
          </body>
        </html>
      ),
      TurboAdapter,
    ).getReader();
    const shell = await reader.read();
    expect(shell.value?.type).toBe("shell");
    fast.resolve("fast result");
    const first = await reader.read();
    slow.resolve("slow result");
    const second = await reader.read();
    const fragments = [first.value, second.value].filter((event) => event?.type === "fragment");
    expect(fragments.map((event) => event.html)).toEqual([
      "<p>fast result</p>",
      "<p>slow result</p>",
    ]);
  });

  it("supports a boundary nested in async children", async () => {
    async function Inner() {
      return <p>Inner result</p>;
    }
    async function Outer() {
      return (
        <section>
          <Suspense fallback={<p>Inner loading</p>}>
            <Inner />
          </Suspense>
        </section>
      );
    }
    const html = await collect(
      renderToStream(
        () => (
          <html>
            <body>
              <Suspense fallback={<p>Outer loading</p>}>
                <Outer />
              </Suspense>
            </body>
          </html>
        ),
        TurboAdapter,
      ),
    );
    expect(html).toContain("Outer loading");
    expect(html).toContain("Inner loading");
    expect(html).toContain("Inner result");
    expect(html.indexOf("Inner loading")).toBeLessThan(html.indexOf("Inner result"));
  });

  it("streams a catch element for async child errors", async () => {
    async function Boom(): Promise<never> {
      throw new Error("boom");
    }
    const html = await quiet(() =>
      collect(
        renderToStream(
          () => (
            <html>
              <body>
                <Suspense fallback={<p>Loading</p>} catch={<p>Failed</p>}>
                  <Boom />
                </Suspense>
              </body>
            </html>
          ),
          TurboAdapter,
        ),
      ),
    );
    expect(html).toContain("Loading");
    expect(html).toContain("Failed");
  });

  it("passes the child error to a catch function", async () => {
    async function Boom(): Promise<never> {
      throw new Error("kaput");
    }
    const html = await quiet(() =>
      collect(
        renderToStream(
          () => (
            <html>
              <body>
                <Suspense
                  fallback={<p>Loading</p>}
                  catch={(error) => <p>Failed: {String(error)}</p>}
                >
                  <Boom />
                </Suspense>
              </body>
            </html>
          ),
          TurboAdapter,
        ),
      ),
    );
    expect(html).toContain("Failed:");
    expect(html).toContain("kaput");
  });

  it("rejects the stream when no catch is given", async () => {
    async function Boom(): Promise<never> {
      throw new Error("unhandled");
    }
    await quiet(async () => {
      await expect(
        collect(
          renderToStream(
            () => (
              <html>
                <body>
                  <Suspense fallback={<p>Loading</p>}>
                    <Boom />
                  </Suspense>
                </body>
              </html>
            ),
            TurboAdapter,
          ),
        ),
      ).rejects.toThrow("unhandled");
    });
  });

  it("does not route fallback errors to catch", async () => {
    async function BrokenFallback(): Promise<never> {
      throw new Error("fallback boom");
    }
    let caught = false;
    await expect(
      collect(
        renderToStream(
          () => (
            <html>
              <body>
                <Suspense
                  fallback={<BrokenFallback />}
                  catch={() => {
                    caught = true;
                    return <p>Caught</p>;
                  }}
                >
                  <p>Loaded</p>
                </Suspense>
              </body>
            </html>
          ),
          TurboAdapter,
        ),
      ),
    ).rejects.toThrow("fallback boom");
    expect(caught).toBe(false);
  });

  it("escapes interpolated strings in the streamed fragment", async () => {
    const hostile = "<script>alert(1)</script>";
    async function Content() {
      return <p>{hostile}</p>;
    }
    const html = await collect(
      renderToStream(
        () => (
          <html>
            <body>
              <Suspense fallback={<p>Loading</p>}>
                <Content />
              </Suspense>
            </body>
          </html>
        ),
        TurboAdapter,
      ),
    );
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain(hostile);
  });

  it("names Suspense when rendered outside a flow render", async () => {
    await expect(
      renderToString(
        <Suspense fallback={<p>Loading</p>}>
          <p>Loaded</p>
        </Suspense>,
      ),
    ).rejects.toThrow("<Suspense> runs outside a flow render");
  });
});
