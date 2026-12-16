import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mock } from "node:test";

import { createTimeoutSignal } from "./timeout.js";

const ARM_MS = 10;

describe("createTimeoutSignal", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  describe("without a timeout", () => {
    it("hands back the request signal itself, so the caller keeps one identity", () => {
      const request = new AbortController();
      const { signal } = createTimeoutSignal(undefined, request.signal, "t");

      expect(signal).toBe(request.signal);
    });

    it("still aborts with the request, since it is that very signal", () => {
      const request = new AbortController();
      const { signal } = createTimeoutSignal(undefined, request.signal, "t");
      const reason = new Error("request gone");

      request.abort(reason);

      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe(reason);
    });

    it("substitutes a signal that never aborts when there is no request either", () => {
      const { signal } = createTimeoutSignal(undefined, undefined, "t");

      expect(signal.aborted).toBe(false);
      mock.timers.tick(ARM_MS);
      expect(signal.aborted).toBe(false);
    });

    it("returns a cleanup that is safe to call, and to call twice", () => {
      const { cleanup } = createTimeoutSignal(undefined, undefined, "t");

      expect(() => {
        cleanup();
        cleanup();
      }).not.toThrow();
    });
  });

  describe("with a timeout", () => {
    it("does not abort before the delay elapses", () => {
      const { signal, cleanup } = createTimeoutSignal(ARM_MS, undefined, "t");

      mock.timers.tick(ARM_MS - 1);
      expect(signal.aborted).toBe(false);
      cleanup();
    });

    it("aborts once the delay elapses, naming the entry and the delay", () => {
      const { signal, cleanup } = createTimeoutSignal(ARM_MS, undefined, "hero");

      mock.timers.tick(ARM_MS);

      expect(signal.aborted).toBe(true);
      expect((signal.reason as Error).message).toBe(
        `[vincle/flow] Fragment "hero" timed out after ${ARM_MS}ms: its content did not finish in time. ` +
          "Increase the timeout (the fragment's timeout prop or defaultTimeout), or make the " +
          "content finish faster, e.g. by forwarding the abort signal to fetch().",
      );
      cleanup();
    });

    it("combines with the request signal instead of replacing it", () => {
      const request = new AbortController();
      const { signal, cleanup } = createTimeoutSignal(ARM_MS, request.signal, "t");

      expect(signal).not.toBe(request.signal);

      mock.timers.tick(ARM_MS);

      expect(signal.aborted).toBe(true);
      expect(request.signal.aborted).toBe(false);
      cleanup();
    });

    it("aborts on the request when the request comes first, keeping its reason", () => {
      const request = new AbortController();
      const { signal, cleanup } = createTimeoutSignal(ARM_MS, request.signal, "t");
      const reason = new Error("client disconnected");

      request.abort(reason);

      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe(reason);
      cleanup();
    });

    it("disarms the timer on cleanup, so a finished entry never aborts", () => {
      const { signal, cleanup } = createTimeoutSignal(ARM_MS, undefined, "t");

      cleanup();
      mock.timers.tick(ARM_MS);

      expect(signal.aborted).toBe(false);
    });

    it("disarms the combined timer too, leaving the request free to abort later", () => {
      const request = new AbortController();
      const { signal, cleanup } = createTimeoutSignal(ARM_MS, request.signal, "t");

      cleanup();
      mock.timers.tick(ARM_MS);
      expect(signal.aborted).toBe(false);

      const reason = new Error("late");
      request.abort(reason);
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe(reason);
    });

    it("treats 0 as a real delay rather than an absent one", () => {
      const { signal, cleanup } = createTimeoutSignal(0, undefined, "zero");

      expect(signal.aborted).toBe(false);
      mock.timers.tick(1);

      expect(signal.aborted).toBe(true);
      expect((signal.reason as Error).message).toBe(
        '[vincle/flow] Fragment "zero" timed out after 0ms: its content did not finish in time. ' +
          "Increase the timeout (the fragment's timeout prop or defaultTimeout), or make the " +
          "content finish faster, e.g. by forwarding the abort signal to fetch().",
      );
      cleanup();
    });
  });
});
