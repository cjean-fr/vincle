import { createContext, renderToString, useContext } from "@vincle/core";

/**
 * The provider cases as genuine JSX. gen-precompile.mjs emits
 * provider.precompiled.mjs from this source; bench.js holds the same two
 * documents as `jsx()` calls for the tree-walk term and imports Locale from
 * the generated module, so both paths read one context instance and the
 * byte-equality assertion compares two renderers, not two programs.
 *
 * `provider-static` is mostly literal markup under a root Provider, with one
 * reader at the end; `provider-translations` is a hundred readers in a map.
 * Both paths perform the same work outside what the transform itself can
 * eliminate; a runtime map versus precomputed literals would not.
 */

export const Locale = createContext("fr");

function StaticReader() {
  return <b>{useContext(Locale)}</b>;
}

function LocaleReader({ index }: { index: number }) {
  return <li>{`${useContext(Locale)}:${index}`}</li>;
}

export function renderProviderStatic(): Promise<string> {
  return renderToString(
    <Locale.Provider value="en">
      <main>
        <p class="row">Static 0</p>
        <p class="row">Static 1</p>
        <p class="row">Static 2</p>
        <p class="row">Static 3</p>
        <p class="row">Static 4</p>
        <p class="row">Static 5</p>
        <p class="row">Static 6</p>
        <p class="row">Static 7</p>
        <p class="row">Static 8</p>
        <p class="row">Static 9</p>
        <StaticReader />
      </main>
    </Locale.Provider>,
  );
}

export function renderProviderTranslations(rows: number[]): Promise<string> {
  return renderToString(
    <Locale.Provider value="en">
      <ul>
        {rows.map((index) => (
          <LocaleReader index={index} />
        ))}
      </ul>
    </Locale.Provider>,
  );
}
