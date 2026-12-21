import { jsx, renderToString } from "@vincle/core";

import { abortable } from "./abortable.js";

export type AssetType = "style" | "script";

export type AssetContent = string | (() => string | Promise<string>);

export type AssetEntry = {
  type: AssetType;
  content: AssetContent;
  attrs: Record<string, string | boolean>;
};

export type AssetState = {
  /**
   * Every `<Style>` / `<Script>` occurrence, in claim (completion) order.
   * Claims say nothing about document order under concurrent siblings, so the
   * registry records them all and the resolution pass decides which wins.
   */
  occurrences: Array<{ name: string; entry: AssetEntry }>;
  /** Names whose asset markup made it into a successfully resolved document. */
  emitted: Set<string>;
  /** Per-name reservations, released together when a document resolves or fails. */
  pending: Map<string, Promise<void>>;
  /**
   * Suppress every emission, whatever the name. Used for standalone fragment
   * files, which carry no assets of their own: see `renderToStatic`.
   */
  suppressed: boolean;
  /** Random per render, so no markup the author writes can match it. */
  mark: string | undefined;
};

/** `emitted`: names the document already carries, which must not be written again. */
export function createAssetState(emitted?: ReadonlySet<string>): AssetState {
  return {
    occurrences: [],
    emitted: new Set(emitted),
    pending: new Map(),
    suppressed: false,
    mark: undefined,
  };
}

/**
 * A state that emits nothing. It replaces `resolveAssets(html, { isolate: true })`,
 * whose name promised isolation and whose behaviour was suppression: it built a
 * fresh state with no entries, so every marker resolved to nothing and was
 * dropped. Same outcome, decided before the render instead of after it.
 */
export function createSuppressedAssetState(): AssetState {
  return { ...createAssetState(), suppressed: true };
}

const MARK_PREFIX = "<!--vincle-asset-";

/**
 * Record one `<Style>` / `<Script>` occurrence and hand back its mark, or
 * nothing when emission is suppressed.
 *
 * Under concurrent siblings the walk reaches occurrences in completion order,
 * not document order, so this only registers: which occurrence of a name wins
 * is decided by `resolveAssets`, from the marks' positions in the finished
 * document. The winner is the first occurrence *in the document*, the rule
 * sequential rendering used to give for free.
 */
export function claimAsset(state: AssetState, name: string, entry: AssetEntry): string | undefined {
  if (state.suppressed) return undefined;
  const first = state.occurrences.find((o) => o.name === name);
  if (
    first &&
    process.env.NODE_ENV !== "production" &&
    (first.entry.type !== entry.type ||
      JSON.stringify(first.entry.attrs) !== JSON.stringify(entry.attrs))
  ) {
    console.warn(
      `[vincle/flow] Asset "${name}" is declared multiple times with different attributes. The first declaration wins.`,
    );
  }
  state.mark ??= crypto.randomUUID();
  const seq = state.occurrences.length;
  state.occurrences.push({ name, entry });
  return `${MARK_PREFIX}${state.mark}:${seq}-->`;
}

/**
 * Settle every asset mark in a rendered document: the first occurrence of a
 * name in document order renders its tag at the mark's position, the rest
 * leave nothing, markers included.
 *
 * Only a selected occurrence evaluates its factory. The component captures
 * the context of its position so the factory keeps it at resolution time.
 *
 * Order within each document is fixed by its marks. The shell resolves first;
 * fragments can resolve concurrently and dedupe against the shell and any
 * other document that successfully resolves before them.
 */
export async function resolveAssets(
  html: string,
  state: AssetState,
  signal?: AbortSignal,
): Promise<string> {
  if (state.suppressed || state.occurrences.length === 0 || state.mark === undefined) return html;
  const open = `${MARK_PREFIX}${state.mark}:`;
  const marks: Array<{ start: number; end: number; name: string; entry: AssetEntry }> = [];
  const names = new Set<string>();
  let from = 0;
  for (;;) {
    const start = html.indexOf(open, from);
    if (start === -1) break;
    const seqEnd = html.indexOf("-->", start);
    const seq = Number(html.slice(start + open.length, seqEnd));
    const { name, entry } = state.occurrences[seq]!;
    from = seqEnd + 3;
    marks.push({ start, end: from, name, entry });
    names.add(name);
  }
  if (marks.length === 0) return html;

  // Reserve the whole set without awaiting in between. Two documents with
  // the same names in a different order cannot each hold half of the set.
  let reserved: string[];
  for (;;) {
    signal?.throwIfAborted();
    reserved = [];
    let pending: Promise<void> | undefined;
    for (const name of names) {
      if (state.emitted.has(name)) continue;
      pending = state.pending.get(name);
      if (pending) break;
      reserved.push(name);
    }
    if (!pending) break;
    await (signal ? abortable(pending, signal) : pending);
  }
  const done = reserved.length > 0 ? Promise.withResolvers<void>() : undefined;
  if (done) for (const name of reserved) state.pending.set(name, done.promise);

  let out = "";
  from = 0;
  const first = new Set(reserved);
  try {
    for (const { start, end, name, entry } of marks) {
      out += html.slice(from, start);
      from = end;
      if (!first.delete(name)) continue;
      signal?.throwIfAborted();
      const content = typeof entry.content === "function" ? entry.content() : entry.content;
      const tag = renderToString(
        jsx(entry.type, { "data-name": name, ...entry.attrs, children: content }),
      );
      out += await (signal ? abortable(tag, signal) : tag);
    }
    signal?.throwIfAborted();
    // A failed or cancelled render discards its entire HTML, including asset
    // tags that resolved before the failure. Publish the names together.
    for (const name of reserved) state.emitted.add(name);
    return out + html.slice(from);
  } finally {
    for (const name of reserved) state.pending.delete(name);
    done?.resolve();
  }
}
