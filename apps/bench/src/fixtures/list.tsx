import { renderToString } from "@vincle/core";

export type Row = { index: number; text: string };

/**
 * The `precompile` case's list as genuine JSX: the input the transform starts
 * from. gen-precompile.mjs emits list.precompiled.mjs from this source, so
 * the bench measures what the transform actually emits today (plans, fused
 * maps), not a hand-kept copy of what it emitted when the fixture was written.
 * bench.js holds the same list as `jsx()` calls for the tree-walk term and
 * asserts the two emit identical bytes.
 */
export function renderList(rows: Row[]): Promise<string> {
  return renderToString(
    <ul class="list">
      {rows.map((row) => (
        <li class="item" data-index={row.index}>
          {row.text}
        </li>
      ))}
    </ul>,
  );
}
