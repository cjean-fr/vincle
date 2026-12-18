import { describe, it, expect } from "bun:test";

import {
  claimAsset,
  createAssetState,
  createSuppressedAssetState,
  resolveAssets,
} from "./assets.js";

// `<Style>` and `<Script>` claim in completion order under concurrent
// siblings, so deduplication cannot be decided at claim time: this module
// records every occurrence, brackets it with a mark, and `resolveAssets`
// keeps the first occurrence of a name in *document* order. The old
// substitution pass scanned the whole document with a regex over the tag
// itself; the marks are random per render, so author markup cannot collide.

describe("createAssetState", () => {
  it("starts empty and emitting", () => {
    const state = createAssetState();
    expect(state.occurrences.length).toBe(0);
    expect(state.emitted.size).toBe(0);
    expect(state.suppressed).toBe(false);
  });
});

describe("claimAsset", () => {
  it("records every occurrence, duplicates included", () => {
    const state = createAssetState();
    expect(claimAsset(state, "base", { type: "style", content: "a", attrs: {} })).toBeDefined();
    expect(claimAsset(state, "base", { type: "style", content: "b", attrs: {} })).toBeDefined();
    expect(state.occurrences.length).toBe(2);
  });

  it("hands back a mark that names its occurrence", () => {
    const state = createAssetState();
    const mark = claimAsset(state, "x", { type: "style", content: "", attrs: {} })!;
    expect(mark).toBe(`<!--vincle-asset-${state.mark}:0-->`);
  });

  it("refuses every name on a suppressed state", () => {
    const state = createSuppressedAssetState();
    expect(
      claimAsset(state, "anything", { type: "style", content: "", attrs: {} }),
    ).toBeUndefined();
    expect(state.occurrences.length).toBe(0);
  });
});

describe("resolveAssets", () => {
  const style = (content: string | (() => string), attrs = {}) => ({
    type: "style" as const,
    content,
    attrs,
  });

  it("keeps the first occurrence in document order, whatever the claim order", async () => {
    const state = createAssetState();
    // The later-in-document occurrence claims first, as happens when the
    // earlier sibling is async: resolution must still pick the early one.
    const late = claimAsset(state, "x", style(".late{}"))!;
    const early = claimAsset(state, "x", style(".early{}"))!;
    const html = `<p>${early}</p><div>${late}</div>`;
    expect(await resolveAssets(html, state)).toBe(
      '<p><style data-name="x">.early{}</style></p><div></div>',
    );
    expect(state.emitted.has("x")).toBe(true);
  });

  it("renders the tag with its attributes through the core serializer", async () => {
    const state = createAssetState();
    const mark = claimAsset(state, "m", {
      type: "script",
      content: "let a = 1 < 2;",
      attrs: { src: "/a.js", type: "module", defer: true },
    })!;
    expect(await resolveAssets(mark, state)).toBe(
      '<script data-name="m" src="/a.js" type="module" defer>let a = 1 < 2;</script>',
    );
  });

  it("evaluates only the winning occurrence's factory", async () => {
    const state = createAssetState();
    let loserRuns = 0;
    const winner = claimAsset(
      state,
      "x",
      style(() => ".w{}"),
    )!;
    claimAsset(state, "x", {
      type: "style",
      content: () => {
        loserRuns++;
        return ".l{}";
      },
      attrs: {},
    });
    const html = `${winner}${state.mark ? `<!--vincle-asset-${state.mark}:1-->` : ""}`;
    await resolveAssets(html, state);
    expect(loserRuns).toBe(0);
  });

  it("dedupes against names already emitted by an earlier document", async () => {
    const state = createAssetState();
    const first = claimAsset(state, "x", style(".shell{}"))!;
    await resolveAssets(`<body>${first}</body>`, state);
    // A fragment rendered afterwards loses to the shell, like before.
    const second = claimAsset(state, "x", style(".fragment{}"))!;
    expect(await resolveAssets(`<div>${second}</div>`, state)).toBe("<div></div>");
  });

  it("releases a name when the winning factory fails, so a later document can emit", async () => {
    const state = createAssetState();
    let goodRuns = 0;
    const bad = claimAsset(state, "x", {
      type: "style",
      content: async () => {
        throw new Error("factory boom");
      },
      attrs: {},
    })!;
    await expect(resolveAssets(`<div>${bad}</div>`, state)).rejects.toThrow("factory boom");
    expect(state.emitted.has("x")).toBe(false);

    // The failed fragment's error is absorbed upstream; a later fragment
    // carrying the same name must still emit instead of being suppressed.
    const good = claimAsset(state, "x", {
      type: "style",
      content: () => {
        goodRuns++;
        return ".good{}";
      },
      attrs: {},
    })!;
    expect(await resolveAssets(`<div>${good}</div>`, state)).toBe(
      '<div><style data-name="x">.good{}</style></div>',
    );
    expect(goodRuns).toBe(1);
  });

  it("lets a waiting document retry a name after the first factory fails", async () => {
    const state = createAssetState();
    const factory = Promise.withResolvers<string>();
    const owner = claimAsset(state, "x", { ...style(""), content: () => factory.promise })!;
    const contender = claimAsset(state, "x", style(".replacement{}"))!;
    const failure = resolveAssets(owner, state).catch((error: unknown) => error);
    const retry = resolveAssets(contender, state);
    expect(state.emitted.has("x")).toBe(false);
    factory.reject(new Error("factory failed"));
    expect(await failure).toEqual(new Error("factory failed"));
    expect(await retry).toBe('<style data-name="x">.replacement{}</style>');
  });

  it("lets unrelated assets resolve while overlapping documents wait for a whole set", async () => {
    const state = createAssetState();
    const factory = Promise.withResolvers<string>();
    const x1 = claimAsset(state, "x", { ...style(""), content: () => factory.promise })!;
    const y1 = claimAsset(state, "y", style(".first{}"))!;
    const y2 = claimAsset(state, "y", style(".second{}"))!;
    const x2 = claimAsset(state, "x", style(".second{}"))!;
    const z = claimAsset(state, "z", style(".unrelated{}"))!;
    const first = resolveAssets(x1 + y1, state);
    const second = resolveAssets(y2 + x2, state);
    expect(await resolveAssets(z, state)).toBe('<style data-name="z">.unrelated{}</style>');
    factory.resolve(".first{}");
    expect(await first).toBe(
      '<style data-name="x">.first{}</style><style data-name="y">.first{}</style>',
    );
    expect(await second).toBe("");
  });

  it("releases reservations on abort even when a factory ignores cancellation", async () => {
    const state = createAssetState();
    const controller = new AbortController();
    const owner = claimAsset(state, "x", {
      ...style(""),
      content: () => new Promise<string>(() => {}),
    })!;
    const contender = claimAsset(state, "x", style(".replacement{}"))!;
    const failure = resolveAssets(owner, state, controller.signal).catch((error: unknown) => error);
    const retry = resolveAssets(contender, state);
    controller.abort(new Error("stopped"));
    expect(await failure).toEqual(new Error("stopped"));
    expect(await retry).toBe('<style data-name="x">.replacement{}</style>');
  });

  it("treats names independently", async () => {
    const state = createAssetState();
    const a = claimAsset(state, "a", style(".a{}"))!;
    const b = claimAsset(state, "b", style(".b{}"))!;
    expect(await resolveAssets(`${a}${b}`, state)).toBe(
      '<style data-name="a">.a{}</style><style data-name="b">.b{}</style>',
    );
  });
});
