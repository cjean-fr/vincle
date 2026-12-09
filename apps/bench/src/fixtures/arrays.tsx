import type { Renderable } from "@vincle/core";

import { renderToString } from "@vincle/core";

/**
 * The array cases' document as genuine JSX: one element whose only child is
 * an array hole. gen-precompile.mjs emits arrays.precompiled.mjs from this
 * source; bench.js feeds both paths the same values (escaped strings, numbers,
 * empties, trusted markup) and asserts identical bytes before measuring.
 */
export function renderArray(values: Renderable[]): Promise<string> {
  return renderToString(<div>{values}</div>);
}
