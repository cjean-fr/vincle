import { describe, expect, test } from "bun:test";

import { jsx, jsxEscape, jsxTemplate } from "../src/jsx-runtime.js";
import { settleCapped, renderToString } from "../src/render.js";
import { Scope } from "../src/scope.js";

/**
 * Siblings render concurrently; output stays in document order.
 *
 * The engine starts children left to right. As long as every child is
 * synchronous that is the whole story. The first time a child suspends, the
 * remaining siblings start through a bounded window (1024 at a time) and
 * their asynchronous work overlaps. Whatever the completion order, the
 * emitted document keeps the document order: a slow first sibling never
 * pushes a fast second one out of place.
 *
 * Scope is shared by the whole render and the engine does not arbitrate it:
 * a write made before a component's first await is visible to every sibling
 * (their synchronous prefixes run in document order); a write made after an
 * await races with the other siblings' continuations, so which reader sees
 * which value depends on timing. Cross-sibling communication that must be
 * deterministic goes through markup (`<Defer>` / `<Slot>` in `@vincle/flow`),
 * not through awaited Scope writes.
 */

const KEY = Scope.key<string>("execution-order");
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const seedInitial = () => Scope.set(KEY, "initial");

describe("siblings start left to right, then overlap", () => {
  test("a slow first sibling does not delay a fast second one", async () => {
    const calls: string[] = [];
    const fastFinished = Promise.withResolvers<void>();
    const Slow = () => {
      calls.push("slow:start");
      return fastFinished.promise.then(() => {
        calls.push("slow:end");
        return "slow";
      });
    };
    const Fast = () => {
      calls.push("fast:start");
      return Promise.resolve().then(() => {
        calls.push("fast:end");
        fastFinished.resolve();
        return "fast";
      });
    };

    expect(await renderToString(jsx("p", { children: [jsx(Slow, {}), jsx(Fast, {})] }))).toBe(
      "<p>slowfast</p>",
    );
    // Both start in document order; the fast one finishes first; the document
    // still reads slow then fast.
    expect(calls).toEqual(["slow:start", "fast:start", "fast:end", "slow:end"]);
  });

  test("a synchronous component throw does not stop later siblings either", async () => {
    let reached = false;
    const Boom = () => {
      throw new Error("boom");
    };
    const After = () => {
      reached = true;
      return "after";
    };
    await expect(
      renderToString(jsx("p", { children: [jsx(Boom, {}), jsx(After, {})] })),
    ).rejects.toThrow("boom");
    // `renderNode` normalizes a component's synchronous throw to a rejection,
    // so from the sibling list it is indistinguishable from an async failure:
    // the remaining siblings still start, and the failure still surfaces.
    expect(reached).toBe(true);
  });

  test("an asynchronous failure does not stop later siblings", async () => {
    let reached = false;
    const Boom = async () => {
      throw new Error("boom");
    };
    const After = () => {
      reached = true;
      return "after";
    };
    await expect(
      renderToString(jsx("p", { children: [jsx(Boom, {}), jsx(After, {})] })),
    ).rejects.toThrow("boom");
    // Boom suspended, After started: sibling work already in flight is not
    // cancelled. The rejection still surfaces.
    expect(reached).toBe(true);
  });

  test("the first failure in time surfaces, whatever the document order", async () => {
    const late = Promise.withResolvers<never>();
    const First = () => late.promise;
    const Second = async () => {
      throw new Error("second-in-doc");
    };
    try {
      await expect(
        renderToString(jsx("p", { children: [jsx(First, {}), jsx(Second, {})] })),
      ).rejects.toThrow("second-in-doc");
    } finally {
      late.reject(new Error("first-in-doc"));
    }
  });

  test("a failure rejects without waiting for a sibling that never settles", async () => {
    const Fail = async () => {
      throw new Error("fast-fail");
    };
    const Hangs = () => new Promise<string>(() => {});
    await expect(
      renderToString(jsx("p", { children: [jsx(Fail, {}), jsx(Hangs, {})] })),
    ).rejects.toThrow("fast-fail");
  });

  test("a late sibling rejection after the reported one is swallowed, not unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const early = Promise.withResolvers<never>();
      const late = Promise.withResolvers<never>();
      const slow = Promise.withResolvers<string>();
      const FailEarly = () => early.promise;
      const FailLate = () => late.promise;
      const Slow = () => slow.promise;
      const rendering = renderToString(
        jsx("p", { children: [jsx(FailEarly, {}), jsx(FailLate, {}), jsx(Slow, {})] }),
      );
      early.reject(new Error("reported"));
      await expect(rendering).rejects.toThrow("reported");
      late.reject(new Error("late"));
      slow.resolve("slow");
      // Unhandled rejections are reported at the event-loop boundary.
      await nextTurn();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("Scope is shared; the engine does not arbitrate sibling writes", () => {
  test("a write before the first await is visible to later siblings", async () => {
    const Writer = () => {
      Scope.set(KEY, "written");
      return Promise.resolve("w(written)");
    };
    const Reader = () => Scope.get(KEY);
    expect(
      await Scope.with(async () => {
        seedInitial();
        return renderToString(jsx("div", { children: [jsx(Writer, {}), jsx(Reader, {})] }));
      }),
    ).toBe("<div>w(written)written</div>");
  });

  // The counterpart of the guarantee above: once a writer awaits, its write
  // races with the other siblings' continuations. Core makes no promise here;
  // the document legitimately depends on timing. Both outcomes are pinned so
  // the contract stays honest rather than silently timing-dependent.
  test("an awaited write races with sibling readers", async () => {
    const renderWith = (readFirst: boolean) =>
      Scope.with(async () => {
        seedInitial();
        const first = Promise.withResolvers<void>();
        const Writer = async () => {
          if (readFirst) await first.promise;
          else await Promise.resolve();
          Scope.set(KEY, "written");
          if (!readFirst) first.resolve();
          return "w";
        };
        const Reader = async () => {
          if (!readFirst) await first.promise;
          else await Promise.resolve();
          const value = Scope.get(KEY);
          if (readFirst) first.resolve();
          return value;
        };
        return renderToString(jsx("div", { children: [jsx(Writer, {}), jsx(Reader, {})] }));
      });
    expect(await renderWith(true)).toBe("<div>winitial</div>");
    expect(await renderWith(false)).toBe("<div>wwritten</div>");
  });

  test("a parent's write reaches its own children", async () => {
    const Child = () => Scope.get(KEY);
    const Parent = async () => {
      await Promise.resolve();
      Scope.set(KEY, "from-parent");
      return jsx("span", { children: jsx(Child, {}) });
    };
    expect(
      await Scope.with(async () => {
        seedInitial();
        return renderToString(jsx("div", { children: jsx(Parent, {}) }));
      }),
    ).toBe("<div><span>from-parent</span></div>");
  });

  // A scope is one execution stack, not one render: a write is still there for
  // the next render in the same `Scope.with`. That is what makes `Scope.with` the
  // per-request boundary, and why the helper above seeds each render separately.
  test("a write outlives the render that made it, within its scope", async () => {
    await Scope.with(async () => {
      Scope.set(KEY, "initial");
      const Writer = async () => {
        await Promise.resolve();
        Scope.set(KEY, "written");
        return "w";
      };
      const Reader = () => Scope.get(KEY);
      await renderToString(jsx("p", { children: jsx(Writer, {}) }));
      expect(await renderToString(jsx("p", { children: jsx(Reader, {}) }))).toBe("<p>written</p>");
    });
  });

  test("concurrent renders stay isolated from each other", async () => {
    const Reader = async () => {
      await Promise.resolve();
      return Scope.get(KEY);
    };
    const render = (value: string) =>
      Scope.with(async () => {
        Scope.set(KEY, value);
        return renderToString(jsx("p", { children: jsx(Reader, {}) }));
      });
    expect(await Promise.all([render("aaa"), render("bb"), render("c")])).toEqual([
      "<p>aaa</p>",
      "<p>bb</p>",
      "<p>c</p>",
    ]);
  });
});

const orderedPaths: [string, (children: unknown[]) => unknown][] = [
  ["tree walk", (children) => jsx("p", { children })],
  [
    "precompiled holes",
    (children) => jsxTemplate(["<p>", ...children.slice(1).map(() => ""), "</p>"], ...children),
  ],
  ["precompiled array", (children) => jsxTemplate(["<p>", "</p>"], jsxEscape(children))],
  ["rawtext tree walk", (children) => jsx("script", { children })],
];

for (const [name, build] of orderedPaths) {
  describe(`${name}: concurrent async tail`, () => {
    test("siblings start once one suspends; output keeps document order", async () => {
      const calls: string[] = [];
      const Writer = (value: string) => async () => {
        calls.push(`${value}:start`);
        await Promise.resolve();
        Scope.set(KEY, value);
        calls.push(`${value}:end`);
        return value;
      };
      const Reader = () => {
        calls.push("read");
        return Scope.get(KEY) ?? "unset";
      };
      const html = await Scope.with(() => {
        seedInitial();
        return renderToString(
          build([
            "prefix",
            jsx(Writer("first"), {}),
            jsx(Writer("second"), {}),
            jsx(Reader, {}),
            "suffix",
          ]),
        );
      });
      const tag = name === "rawtext tree walk" ? "script" : "p";
      // Starts stay in document order; the reader runs before either awaited
      // write lands, so it sees the seed; the output never reorders.
      expect(calls).toEqual(["first:start", "second:start", "read", "first:end", "second:end"]);
      expect(html).toBe(`<${tag}>prefixfirstsecondinitialsuffix</${tag}>`);
    });

    for (const inTail of [false, true]) {
      for (const asynchronous of [false, true]) {
        test(`${inTail ? "tail" : "first"} failure (${asynchronous ? "async" : "sync"}) does not stop later components`, async () => {
          let reached = false;
          const error = new Error("stop");
          const Boom = () => {
            if (asynchronous) return Promise.reject(error);
            throw error;
          };
          const After = () => {
            reached = true;
            return "after";
          };
          const children = [jsx(Boom, {}), jsx(After, {})];
          if (inTail) children.unshift(jsx(async () => "first", {}));
          // Component failures always arrive as rejections (`renderNode`
          // normalizes the synchronous throw), so siblings always overlap and
          // in-flight work completes; the rejection still surfaces.
          await expect(renderToString(build(children))).rejects.toBe(error);
          expect(reached).toBe(true);
        });
      }
    }
  });
}

test("precompiled async tails remove only absent attribute separators", async () => {
  expect(
    await renderToString(
      jsxTemplate(["<input ", " ", " ", ">"], Promise.resolve(null), null, Promise.resolve(null)),
    ),
  ).toBe("<input>");
  expect(
    await renderToString(
      jsxTemplate(
        ['<div title="a ', " ", '">a ', " b</div>"],
        Promise.resolve(null),
        null,
        Promise.resolve(null),
      ),
    ),
  ).toBe('<div title="a  ">a  b</div>');
});

describe("mixed concurrent parts", () => {
  test("keeps synchronous gaps in document order", async () => {
    const first = Promise.withResolvers<string>();
    const last = Promise.withResolvers<string>();
    const parts: Array<string | Promise<string>> = [
      first.promise,
      "",
      "middle",
      last.promise,
      "tail",
    ];
    const rendered = settleCapped(parts.length, (i) => parts[i]!);
    last.resolve("last");
    first.resolve("first");
    expect(await rendered).toEqual(["first", "", "middle", "last", "tail"]);
    expect(await settleCapped(3, (i) => ["a", "", "b"][i]!)).toEqual(["a", "", "b"]);
    expect(await settleCapped(0, () => "unused")).toEqual([]);
  });

  test("rejects before an earlier pending part settles and handles late failures", async () => {
    const first = Promise.withResolvers<string>();
    const last = Promise.withResolvers<string>();
    const failure = new Error("first failure");
    const parts: Array<string | Promise<string>> = [first.promise, "middle", last.promise];
    const rendered = settleCapped(parts.length, (i) => parts[i]!);
    last.reject(failure);
    await expect(rendered).rejects.toBe(failure);
    first.reject(new Error("late failure"));
    await Promise.resolve();
  });
});

describe("bounded sibling window", () => {
  for (const [name, build] of orderedPaths) {
    test(`${name}: at most 1024 suspended siblings run at once, starts keep document order`, async () => {
      const gate = Promise.withResolvers<void>();
      let inFlight = 0;
      let maxInFlight = 0;
      const starts: number[] = [];
      const Child = (i: number) => async () => {
        starts.push(i);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await gate.promise;
        inFlight--;
        return String(i);
      };
      const children = [
        "pre",
        ...Array.from({ length: 1100 }, (_, i) => jsx(Child(i), {})),
        "post",
      ];
      const tag = name === "rawtext tree walk" ? "script" : "p";
      const rendering = renderToString(build(children));
      // Every sibling waits on the gate, so the window fills and nothing else starts.
      await nextTurn();
      expect(starts).toEqual(Array.from({ length: 1024 }, (_, i) => i));
      gate.resolve();
      const html = await rendering;
      const joined = Array.from({ length: 1100 }, (_, i) => String(i)).join("");
      expect(html).toBe(`<${tag}>pre${joined}post</${tag}>`);
      expect(maxInFlight).toBe(1024);
      expect(starts).toEqual(Array.from({ length: 1100 }, (_, i) => i));
    });
  }

  test("a rejection stops the siblings that never started", async () => {
    const gate = Promise.withResolvers<void>();
    const failure = Promise.withResolvers<never>();
    const starts: number[] = [];
    const Fail = () => failure.promise;
    const Child = (i: number) => async () => {
      starts.push(i);
      await gate.promise;
      return String(i);
    };
    const children = [jsx(Fail, {}), ...Array.from({ length: 1100 }, (_, i) => jsx(Child(i), {}))];
    const rendering = renderToString(jsx("p", { children }));
    // The window holds the failing sibling plus 1023 more; the rest wait for a free slot.
    await nextTurn();
    failure.reject(new Error("fast-fail"));
    await expect(rendering).rejects.toThrow("fast-fail");
    gate.resolve();
    // Let the in-flight siblings settle quietly before the test ends.
    await nextTurn();
    expect(starts).toEqual(Array.from({ length: 1023 }, (_, i) => i));
  });
});
