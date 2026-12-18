import { ERR_SCOPE_COLLISION, vincleError } from "./errors.js";

/**
 * Shared `AsyncLocalStorage` detection for `scope` and `provider`: the two
 * subsystems that need per-async-context state, each with its own store type.
 *
 * Resolves the runtime's `AsyncLocalStorage`: `globalThis.AsyncLocalStorage`
 * first (Node's global, Deno, Bun, Cloudflare with node compat), then
 * `node:async_hooks` (Node). Returns an instance typed with the caller's own
 * store type, or `undefined` when the runtime has neither: the caller then
 * falls back to `SyncStore`, and keeps the warning about the guarantee it
 * degrades, since that guarantee differs per consumer.
 *
 * @internal
 */

/** The shape of `AsyncLocalStorage` the consumers depend on, nothing more. */
export interface AsyncLocalStorageLike<T> {
  run<R>(store: T, callback: () => R): R;
  getStore(): T | undefined;
}

export async function resolveAsyncLocalStorage<T>(): Promise<AsyncLocalStorageLike<T> | undefined> {
  const globalCtor = (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage;
  if (typeof globalCtor === "function") {
    return new (globalCtor as new () => AsyncLocalStorageLike<T>)();
  }
  try {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    return new AsyncLocalStorage<T>();
  } catch {
    return undefined;
  }
}

interface SyncFrame<T> {
  store: T;
  parent: SyncFrame<T> | undefined;
  active: boolean;
}

/**
 * Fallback for runtimes with no `AsyncLocalStorage`. Synchronous nesting works,
 * and a new entry is rejected while a callback has a pending promise, even
 * inside one render. This protects entries, not arbitrary reads: use real
 * async context isolation for concurrent renders.
 */
export class SyncStore<T> implements AsyncLocalStorageLike<T> {
  #current: SyncFrame<T> | undefined;
  /**
   * Async `fn`s still in flight. A depth, not a boolean: an async `run()`
   * nested in another's synchronous prefix is admitted before the outer
   * `fn` has returned its promise, and its settling must not reopen the
   * store while the outer one is still in flight.
   */
  #pending = 0;
  readonly #collision: string;

  /** `collision`: the message thrown when a second render enters mid-flight. */
  constructor(collision: string) {
    this.#collision = collision;
  }

  run<R>(store: T, fn: () => R): R {
    if (this.#pending > 0) throw vincleError(this.#collision, ERR_SCOPE_COLLISION);

    const frame: SyncFrame<T> = { store, parent: this.#current, active: true };
    this.#current = frame;

    let result: R;
    try {
      result = fn();
    } catch (error) {
      this.#close(frame);
      throw error;
    }

    // A synchronous `fn` closes its store right away, so nesting works. An
    // async one keeps it installed until it settles: otherwise a read after
    // the first `await` would see nothing.
    if (result instanceof Promise) {
      this.#pending++;
      const settle = (): void => {
        this.#pending--;
        this.#close(frame);
      };
      // Attached alongside rather than chained, so `fn`'s result passes through
      // untouched and the caller stays the sole recipient of a rejection.
      result.then(settle, settle);
      return result;
    }

    this.#close(frame);
    return result;
  }

  #close(frame: SyncFrame<T>): void {
    frame.active = false;
    // Only leave the current frame when it closes. A parent may have already
    // finished, so walk past closed ancestors rather than restoring them.
    while (this.#current && !this.#current.active) this.#current = this.#current.parent;
  }

  getStore(): T | undefined {
    return this.#current?.store;
  }
}
