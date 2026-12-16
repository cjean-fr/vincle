import { expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const CLIENT_DIR = path.resolve(import.meta.dirname, "../src/_client");
const SHARED_STYLESHEET = "highlight/style.css";

// The copy button's placement is defined once, in the shared code-block
// stylesheet, the same for every block. A page stylesheet or a per-block-type
// rule placing it again is how the homepage cards drifted from the hero
// examples.
it("only the shared code-block stylesheet styles the copy button", async () => {
  const files = [...new Bun.Glob("**/*.css").scanSync(CLIENT_DIR)].filter(
    (file) => file !== SHARED_STYLESHEET,
  );
  const offenders: string[] = [];
  for (const file of files) {
    const css = await readFile(path.join(CLIENT_DIR, file), "utf-8");
    if (css.includes("data-docs-copy") || css.includes("docs-copy-tooltip")) offenders.push(file);
  }
  expect(offenders).toEqual([]);
});

it("the shared stylesheet places the button the same way for every block", async () => {
  const css = await readFile(path.join(CLIENT_DIR, SHARED_STYLESHEET), "utf-8");
  // One placement rule, not one per block kind: no variant scoped to a title,
  // a terminal or a page may move the button.
  const scoped = css.match(/[^{}]*\[data-docs-copy\]/g) ?? [];
  expect(
    scoped.filter((selector) => /\.(?:has-title|docs-terminal|docs-hero)/.test(selector)),
  ).toEqual([]);
  // The code area is always at least as tall as the button plus its margins,
  // and the button anchors to the pre's own grid row, so it sits below any
  // caption or terminal bar.
  expect(css).toContain("--docs-copy-size: 2rem;");
  expect(css).toContain("width: var(--docs-copy-size);");
  expect(css).toContain("height: var(--docs-copy-size);");
  expect(css).toContain("padding: var(--docs-code-padding-block) 1.25rem");
  expect(css).toContain(
    "var(--docs-code-padding-block) + (var(--docs-code-line-size) - var(--docs-copy-size)) / 2",
  );
  expect(css).toContain("min-height: calc(var(--docs-copy-size) + var(--docs-copy-top) * 2)");
  expect(css).toMatch(/\[data-docs-copy\][^{]*\{\s*grid-area: 2 \/ 1/);
});
