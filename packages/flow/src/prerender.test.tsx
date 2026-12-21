import { createContext, Scope, useContext } from "@vincle/core";
import { describe, expect, it, spyOn } from "bun:test";

import type { StreamingAdapter } from "./types.js";

import {
  EsiAdapter,
  HtmxAdapter,
  NativeAdapter,
  TurboAdapter,
  WebPlatformAdapter,
} from "./adapters/index.js";
import { Style } from "./components/index.js";
import { Defer, prerender, renderToStream, Slot, Suspense } from "./index.js";
import { collect } from "./test-utils.js";

const User = Scope.key<string>("test:prerender-user");
const Site = Scope.key<string>("test:prerender-site");
const Lang = createContext("no provider");
const CSS = ".box{color:red}";

const read = (body: ReadableStream<Uint8Array<ArrayBuffer>>) => new Response(body).text();

const Box = () => (
  <>
    <Style name="box">{CSS}</Style>
    <i>
      {useContext(Lang)} {Scope.get(Site)}
    </i>
  </>
);

async function Cart() {
  const before = Scope.get(User);
  // Give way a different number of times per user, so concurrent responses interleave.
  for (let i = 0; i < before.length % 5; i++) await Promise.resolve();
  return (
    <ul>
      <li>
        {before}={Scope.get(User)}
      </li>
      <Box />
      <Defer target="aside">{() => <p>aside for {before}</p>}</Defer>
    </ul>
  );
}

const Nested = () => (
  <Defer fallback="nested…">{() => <em>nested for {Scope.get(User)}</em>}</Defer>
);

async function* Ticker() {
  yield <b>1</b>;
  await Promise.resolve();
  yield <b>2 {Scope.get(User)}</b>;
}

function Page() {
  Scope.set(Site, "vincle");
  return (
    <html>
      <head>
        <title>Shop</title>
      </head>
      <body>
        <Slot name="late">late…</Slot>
        <Slot name="aside">aside…</Slot>
        <Lang.Provider value="fr">
          <Box />
          <Defer target="cart" fallback="cart…">
            <Cart />
          </Defer>
          <Suspense fallback="outer…">
            <Nested />
          </Suspense>
          <Defer target="ticker">{() => Ticker()}</Defer>
        </Lang.Provider>
        <Defer target="late">{() => <p>late for {Scope.get(User)}</p>}</Defer>
      </body>
    </html>
  );
}

// One fragment at a time, so both renders write their patches in the same order.
const inOrder = { maxConcurrency: 1 };

const renderWhole = (adapter: StreamingAdapter, user: string) =>
  collect(
    renderToStream(
      () => {
        Scope.set(User, user);
        return <Page />;
      },
      adapter,
      inOrder,
    ),
  );

describe("prerender", () => {
  const adapters = { HtmxAdapter, NativeAdapter, TurboAdapter, WebPlatformAdapter };
  for (const [name, adapter] of Object.entries(adapters)) {
    it(`answers each request with the bytes of a whole render (${name})`, async () => {
      await renderWhole(adapter, "warm-up");
      const page = await prerender(() => <Page />, adapter);
      for (const user of ["ada", "<Bob>"]) {
        const html = await read(page.respond(() => Scope.set(User, user), inOrder));
        expect(html).toBe(await renderWhole(adapter, user));
      }
    });
  }

  it("keeps the context, the styles and the ids of the shell", async () => {
    const page = await prerender(() => <Page />, NativeAdapter);
    const html = await read(page.respond(() => Scope.set(User, "ada")));
    expect(html).toContain("ada=ada");
    expect(html).not.toContain("no provider");
    expect(html.split(CSS)).toHaveLength(2);
    const patched = [...html.matchAll(/data-for="(fragment-\d+)"/g)].map(([, id]) => id);
    expect(patched.toSorted()).toEqual(["fragment-1", "fragment-2"]);
  });

  it("renders the shell once, whatever the number of responses", async () => {
    let shells = 0;
    const Shell = () => {
      shells++;
      return <Defer target="user">{() => Scope.get(User)}</Defer>;
    };
    const page = await prerender(() => <Shell />, NativeAdapter);
    await read(page.respond(() => Scope.set(User, "ada")));
    await read(page.respond(() => Scope.set(User, "bob")));
    expect(shells).toBe(1);
  });

  it("isolates responses rendered at the same time", async () => {
    const page = await prerender(() => <Page />, NativeAdapter);
    const users = Array.from({ length: 50 }, (_, i) => `user${i}${"x".repeat(i % 5)}!`);
    const pages = await Promise.all(
      users.map((user) => read(page.respond(() => Scope.set(User, user)))),
    );
    pages.forEach((html, i) => {
      expect(new Set(html.match(/user\d+x*!/g))).toEqual(new Set([users[i]!]));
    });
  });

  it("survives a consumer that overwrites the bytes it received", async () => {
    const page = await prerender(() => <p>shared</p>, NativeAdapter);
    for await (const chunk of page.respond(() => {})) chunk.fill(0);
    expect(await read(page.respond(() => {}))).toBe("<p>shared</p>\n");
  });

  it("sends the whole page to a consumer slower than the render", async () => {
    const page = await prerender(() => <Page />, NativeAdapter);
    const text = new TextDecoder();
    let html = "";
    for await (const chunk of page.respond(() => Scope.set(User, "ada"))) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      html += text.decode(chunk);
    }
    expect(html).toStartWith("<html>");
    expect(html).toEndWith("</body></html>\n");
  });

  it("sends the shell before an asynchronous setup has finished", async () => {
    const session = Promise.withResolvers<string>();
    const page = await prerender(() => <Page />, NativeAdapter);
    const reader = page
      .respond(async () => Scope.set(User, await session.promise))
      .pipeThrough(new TextDecoderStream())
      .getReader();
    expect((await reader.read()).value).toContain("cart…");
    session.resolve("ada");
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += r.value;
    expect(rest).toContain("ada=ada");
  });

  it("closes when the request is aborted during the setup", async () => {
    const request = new AbortController();
    const page = await prerender(() => <p>shell</p>, NativeAdapter);
    const started = Promise.withResolvers<void>();
    const setup = () => {
      started.resolve();
      return new Promise<never>(() => {});
    };
    const body = read(page.respond(setup, { signal: request.signal }));
    await started.promise;
    request.abort();
    expect(await body).toBe("<p>shell</p>\n");
  });

  it("fails the response when the setup throws", async () => {
    const page = await prerender(() => <p>shell</p>, NativeAdapter);
    const body = read(
      page.respond(() => {
        throw new Error("no session");
      }),
    );
    await expect(body).rejects.toThrow("no session");
  });

  it("applies the options of the response to its fragments", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const page = await prerender(() => <Page />, NativeAdapter);
    const html = await read(page.respond(() => {}, { onError: (_, { id }) => <p>lost {id}</p> }));
    expect(html).toContain("<p>lost cart</p>");
    log.mockRestore();
  });

  it("refuses a shell that reads a value of the request", async () => {
    const Greeting = () => <p>{Scope.get(User)}</p>;
    await expect(prerender(() => <Greeting />, NativeAdapter)).rejects.toThrow("never set");
  });

  it("refuses deferred content that is already running", async () => {
    const running = {
      promise: Promise.resolve("a"),
      stream: Ticker(),
      list: ["a", [Promise.resolve("b")]],
      iterator: ["a"].values(),
    };
    for (const content of Object.values(running)) {
      const page = prerender(() => <Defer target="x">{content as never}</Defer>, NativeAdapter);
      await expect(page).rejects.toMatchObject({ code: "ERR_VINCLE_FLOW_SHARED_CONTENT" });
      await expect(page).rejects.toThrow('<Defer target="x"> holds a promise');
    }
    const page = await prerender(() => <Defer target="x">{null}</Defer>, NativeAdapter);
    expect(await read(page.respond(() => {}))).toContain('<template data-for="x"></template>');
  });

  it("refuses an adapter that cannot stream, and options that are not valid", async () => {
    await expect(prerender(() => <p />, EsiAdapter as never)).rejects.toMatchObject({
      code: "ERR_VINCLE_FLOW_NO_STREAMING",
      message: expect.stringContaining("prerender()"),
    });
    const page = await prerender(() => <p />, NativeAdapter);
    expect(() => page.respond(() => {}, { maxConcurrency: -1 })).toThrow("respond: maxConcurrency");
  });
});
