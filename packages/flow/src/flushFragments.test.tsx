import type { VNode } from "@vincle/core";

import { describe, it, expect } from "bun:test";
import { mock } from "node:test";

import type { FlowConfig } from "./types.js";
import type { FlowEvent } from "./types.js";

import { TurboAdapter } from "./adapters/index.js";
import { flushFragments } from "./flushFragments.js";
import { createFragmentStore, type FragmentStore } from "./fragment-store.js";
import { renderToStream, Defer } from "./index.js";
import { renderToFlowEvents } from "./render.js";
import { collect, collectEvents, type FragmentEvent } from "./test-utils.js";

const drain = async (store: FragmentStore, opts?: Parameters<typeof flushFragments>[2]) => {
  const results: FlowEvent[] = [];
  await flushFragments({ fragments: store }, async (ev) => void results.push(ev), opts);
  return results;
};

const cfg: FlowConfig = { adapter: TurboAdapter, mode: "streaming" };

describe("flushFragments", () => {
  it("emits a fragment for a one-shot node entry", async () => {
    const store = createFragmentStore(cfg);
    store.register("t1", { content: <div>Hello</div>, merge: "replace" });
    const results = await drain(store);
    expect(results).toHaveLength(1);
    expect(results[0]!.type).toBe("fragment");
    if (results[0]!.type === "fragment") expect(results[0]!.html).toContain("Hello");
  });

  it("emits a fragment for plain JSX content (no factory)", async () => {
    const store = createFragmentStore(cfg);
    store.register("t2", { content: <div>Plain</div>, merge: "replace" });
    const results = await drain(store);
    expect(results).toHaveLength(1);
    if (results[0]!.type === "fragment") expect(results[0]!.html).toContain("Plain");
  });

  it("streams each item of an async-iterable entry", async () => {
    async function* rows() {
      yield (<li>a</li>) as VNode;
      yield (<li>b</li>) as VNode;
    }
    const store = createFragmentStore(cfg);
    store.register("feed", { content: rows(), merge: "append" });
    const results = await drain(store);
    const fragments = results.filter((e) => e.type === "fragment");
    expect(fragments).toHaveLength(2);
  });

  it("handles rejected promise content via onError", async () => {
    const store = createFragmentStore(cfg);
    // Use withResolvers: promise starts pending, rejected only when drain runs
    const { promise, reject } = Promise.withResolvers<VNode>();
    const content = promise.then(
      () => {
        throw new Error("fail");
      },
      () => {
        throw new Error("fail");
      },
    );
    content.catch(() => {}); // suppress unhandled rejection

    store.register("bad", { content: content as any, merge: "replace" });

    // Start drain and reject synchronously: renderToString will await content
    // which rejects via the .then() chain
    reject(new Error("trigger"));

    const results = await drain(store, {
      onError: () => <span>error-fallback</span>,
    });
    expect(results).toHaveLength(1);
    if (results[0]!.type === "fragment") expect(results[0]!.html).toContain("error-fallback");
  });

  it("a per-entry onError overrides the global one", async () => {
    const store = createFragmentStore(cfg);
    const { promise, reject } = Promise.withResolvers<VNode>();
    const content = promise.then(
      () => {
        throw new Error("fail");
      },
      () => {
        throw new Error("fail");
      },
    );
    content.catch(() => {});

    store.register("bad", {
      content: content as any,
      merge: "replace",
      onError: () => <span>local</span>,
    });

    reject(new Error("trigger"));

    const results = await drain(store, {
      onError: () => <span>global</span>,
    });
    if (results[0]!.type === "fragment") expect(results[0]!.html).toContain("local");
  });
});

describe("edge cases: streaming", () => {
  it("reader cancel stops an infinite generator", async () => {
    async function* inf() {
      let i = 0;
      while (true) {
        i++;
        yield (<li>{i}</li>) as VNode;
        await Promise.resolve();
      }
    }
    const stream = renderToStream(
      () => (
        <html>
          <body>
            <ul id="feed" />
            <Defer target="feed" merge="append">
              {inf()}
            </Defer>
          </body>
        </html>
      ),
      TurboAdapter,
    );
    const reader = stream.getReader();
    await reader.read(); // shell
    await reader.read(); // fragment 1
    await reader.read(); // fragment 2
    await reader.read(); // fragment 3
    await reader.cancel();
    const last = await reader.read();
    expect(last.done).toBe(true);
  });

  it("backpressure: producer parks while reading is paused, then completes", async () => {
    let produced = 0;
    async function* many() {
      for (let i = 0; i < 100; i++) {
        produced++;
        yield (<span>{i}</span>) as VNode;
      }
    }
    const stream = renderToStream(
      () => (
        <html>
          <body>
            <div id="out" />
            <Defer target="out" merge="append">
              {many()}
            </Defer>
          </body>
        </html>
      ),
      TurboAdapter,
    );
    const reader = stream.getReader();
    for (let i = 0; i < 10; i++) if ((await reader.read()).done) break;
    // Give the producer every runnable turn without offering another read.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(produced).toBeLessThan(50);
    let remaining = 0;
    while (!(await reader.read()).done) remaining++;
    expect(remaining).toBe(92);
    expect(produced).toBe(100);
  });

  it("rejected promise with onError → error fragment, good siblings still emit", async () => {
    const events = await collectEvents(
      renderToFlowEvents(
        () => {
          const { promise, reject } = Promise.withResolvers<VNode>();
          const content = promise.then(
            () => {
              throw new Error("crash");
            },
            () => {
              throw new Error("crash");
            },
          );
          content.catch(() => {});
          reject(new Error("trigger"));

          return (
            <html>
              <body>
                <Defer target="crash">{content as any}</Defer>
                <Defer target="ok">
                  <span>ok</span>
                </Defer>
              </body>
            </html>
          );
        },
        TurboAdapter,
        { onError: () => <div>err-fallback</div> },
      ),
    );
    const fragments = events.filter((e): e is FragmentEvent => e.type === "fragment");
    expect(fragments.find((p) => p.id === "crash")?.html).toContain("err-fallback");
    expect(fragments.find((p) => p.id === "ok")?.html).toContain("ok");
  });

  it("stream throw mid-iteration → onError kind=stream", async () => {
    const errors: Array<{ kind: string }> = [];
    async function* g() {
      yield (<span>first</span>) as VNode;
      throw new Error("mid-crash");
    }
    await collect(
      renderToStream(
        () => (
          <html>
            <body>
              <div id="out" />
              <Defer target="out" merge="append">
                {g()}
              </Defer>
            </body>
          </html>
        ),
        TurboAdapter,
        {
          onError(_err, info) {
            errors.push(info);
            return (<span>recovered</span>) as VNode;
          },
        },
      ),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]!.kind).toBe("stream");
  });
});

describe("flushFragments: error propagation", () => {
  it("rejects when emit() itself fails (allSettled must not swallow)", async () => {
    const store = createFragmentStore(cfg);
    store.register("t1", { content: <div>Hello</div>, merge: "replace" });

    const brokenEmit = async () => {
      throw new Error("emit: stream closed");
    };

    // Without the fix, flushFragments resolves silently → this test fails.
    // With the fix, the error propagates/rejects.
    await expect(flushFragments({ fragments: store }, brokenEmit, {})).rejects.toThrow(
      "emit: stream closed",
    );
  });

  it("still emits siblings when emit() fails on one fragment", async () => {
    const store = createFragmentStore(cfg);
    store.register("good", { content: <span>ok</span>, merge: "replace" });
    store.register("bad", { content: <span>fail</span>, merge: "replace" });

    let callCount = 0;
    const emit = async (_ev: FlowEvent) => {
      callCount++;
      if (callCount === 2) throw new Error("second emit fails");
    };

    // The fix must let the "good" fragment emit before rejecting
    await expect(flushFragments({ fragments: store }, emit, {})).rejects.toThrow(
      "second emit fails",
    );

    expect(callCount).toBe(2);
  });
});

const ARM_MS = 10;

describe("flushFragments: timeout and AbortSignal wiring", () => {
  it("passes a real, unaborted AbortSignal to a lazy factory", async () => {
    const store = createFragmentStore(cfg);
    let received: AbortSignal | undefined;
    store.register("t", {
      content: (signal: AbortSignal) => {
        received = signal;
        return (<div>ok</div>) as VNode;
      },
      merge: "replace",
    });
    await drain(store);
    expect(received).toBeInstanceOf(AbortSignal);
    expect(received?.aborted).toBe(false);
  });

  it("routes a one-shot fragment to onError, instead of emitting it, once its timeout elapses first", async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const Slow = async () => {
      started.resolve();
      await gate.promise;
      return (<div>too late</div>) as VNode;
    };
    const store = createFragmentStore(cfg);
    store.register("slow", { content: <Slow />, merge: "replace", timeout: ARM_MS });

    const errors: Array<{ id: string; kind: string }> = [];
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const draining = drain(store, {
        onError: (_err, info) => {
          errors.push(info);
          return (<div>timed out</div>) as VNode;
        },
      });
      await started.promise;
      mock.timers.tick(ARM_MS);
      const results = await draining;
      expect(errors).toEqual([{ id: "slow", kind: "fragment" }]);
      expect(results).toHaveLength(1);
      if (results[0]!.type === "fragment") expect(results[0]!.html).toContain("timed out");
    } finally {
      mock.timers.reset();
      gate.resolve();
    }
  });

  it("applies the per-fragment timeout to a streaming factory too", async () => {
    const secondStarted = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    async function* slowFeed() {
      yield (<li>a</li>) as VNode;
      secondStarted.resolve();
      await gate.promise;
      yield (<li>b</li>) as VNode;
    }
    const store = createFragmentStore(cfg);
    store.register("feed", { content: slowFeed(), merge: "append", timeout: ARM_MS });

    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const draining = drain(store);
      await secondStarted.promise;
      mock.timers.tick(ARM_MS);
      const results = await draining;
      const fragments = results.filter((e) => e.type === "fragment");
      expect(fragments).toHaveLength(1);
      if (fragments[0]!.type === "fragment") expect(fragments[0]!.html).toContain("a");
    } finally {
      mock.timers.reset();
      gate.resolve();
    }
  });

  it("starts a fragment that a running stream registers, without waiting for the other streams", async () => {
    const gate = Promise.withResolvers<void>();
    const reader = renderToFlowEvents(
      () => (
        <div>
          <Defer target="a">
            {async function* () {
              yield (
                <p>
                  first
                  <Defer target="nested">{async () => <b>nested</b>}</Defer>
                </p>
              );
            }}
          </Defer>
          <Defer target="idle">
            {async function* () {
              await gate.promise;
              yield <p>late</p>;
            }}
          </Defer>
        </div>
      ),
      TurboAdapter,
    ).getReader();
    const seen: string[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.type !== "fragment") continue;
        seen.push(value.id);
        if (value.id === "nested") {
          expect(seen).not.toContain("idle");
          gate.resolve();
        }
      }
    } finally {
      gate.resolve();
      await reader.cancel();
    }
    expect(seen).toContain("nested");
    expect(seen).toContain("idle");
  });
});

it("limits active lazy factories and reports their lifecycle", async () => {
  const store = createFragmentStore(cfg);
  let active = 0;
  let peak = 0;
  const phases: string[] = [];
  const firstPair = Promise.withResolvers<void>();
  for (let i = 0; i < 8; i++) {
    store.register(`bounded-${i}`, {
      merge: "replace",
      content: async () => {
        active++;
        peak = Math.max(peak, active);
        await firstPair.promise;
        active--;
        return <p>done</p>;
      },
    });
  }
  const draining = drain(store, {
    maxConcurrency: 2,
    onObserve: (event) => {
      phases.push(event.phase);
      expect(event.durationMs).toBeGreaterThanOrEqual(0);
    },
  });
  try {
    expect(active).toBe(2);
  } finally {
    firstPair.resolve();
  }
  const results = await draining;
  expect(peak).toBe(2);
  expect(results).toHaveLength(8);
  expect(phases.filter((p) => p === "start")).toHaveLength(8);
  expect(phases.filter((p) => p === "complete")).toHaveLength(8);
});

it("isolates observer failures and reports timeouts", async () => {
  const store = createFragmentStore(cfg);
  const phases: string[] = [];
  store.register("slow", { merge: "replace", content: () => new Promise(() => {}) });
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const draining = drain(store, {
      defaultTimeout: ARM_MS,
      onObserve: ({ phase }) => {
        phases.push(phase);
        throw new Error("metrics unavailable");
      },
      onError: () => <p>fallback</p>,
    });
    expect(phases).toEqual(["start"]);
    mock.timers.tick(ARM_MS);
    await draining;
    expect(phases).toEqual(["start", "timeout"]);
  } finally {
    mock.timers.reset();
  }
});

it("rejects invalid concurrency before starting work", async () => {
  for (const maxConcurrency of [0, -1, 1.5, Infinity]) {
    await expect(drain(createFragmentStore(cfg), { maxConcurrency })).rejects.toThrow(
      "maxConcurrency",
    );
  }
});

it("counts live streams and does not start queued factories after cancellation", async () => {
  const store = createFragmentStore(cfg);
  const controller = new AbortController();
  let started = false;
  const phases: string[] = [];
  store.register("live", {
    merge: "append",
    content: async function* () {
      yield <p>first</p>;
      await new Promise(() => {});
    },
  });
  store.register("queued", {
    merge: "replace",
    content: () => {
      started = true;
      return <p>queued</p>;
    },
  });
  await flushFragments(
    { fragments: store },
    async () => {
      controller.abort();
    },
    {
      maxConcurrency: 1,
      signal: controller.signal,
      onObserve: ({ phase }) => {
        phases.push(phase);
      },
    },
  );
  expect(started).toBe(false);
  expect(phases).toEqual(["start", "cancel"]);
});
