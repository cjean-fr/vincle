import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import precompileBun from "./bun.js";

/** The plugin hands its work to one `onLoad` callback; this is that callback. */
async function loaderOf(config?: Parameters<typeof precompileBun>[0]) {
  let loaded: ((args: { path: string }) => Promise<unknown>) | undefined;
  await precompileBun(config).setup({
    onLoad(_constraints, callback) {
      loaded = callback as typeof loaded;
    },
  });
  if (loaded === undefined) throw new Error("the plugin registered no loader");
  return loaded;
}

function fileWith(contents: string, name: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "vincle-precompile-")), name);
  writeFileSync(path, contents);
  return path;
}

describe("the bun adapter", () => {
  it("rejects an invalid runtimeSource before loading a file", () => {
    for (const runtimeSource of ["", null, 42]) {
      expect(() => precompileBun({ runtimeSource: runtimeSource as never })).toThrow(
        "runtimeSource must be a non-empty string",
      );
    }
  });

  for (const helper of ["jsxAttr", "jsxEscape"]) {
    it(`rejects a declared Vincle dialect missing ${helper}`, async () => {
      const other = helper === "jsxAttr" ? "jsxEscape" : "jsxAttr";
      const source = `export const precompileDialect = "vincle"; export const ${other} = () => "";`;
      await expect(
        loaderOf({ runtimeSource: `data:text/javascript,${encodeURIComponent(source)}` }),
      ).rejects.toThrow('declares the "vincle" precompile dialect');
    });
  }

  it("precompiles a module carrying JSX", async () => {
    const load = await loaderOf({ runtimeSource: "@vincle/core/jsx-runtime" });
    const path = fileWith('export const a = <div class="x">hi</div>;\n', "page.tsx");

    const result = (await load({ path })) as { contents: string; loader: string };

    // A hole-less template folds to jsxStatic: the adapter detected the real
    // runtime exports it.
    expect(result.contents).toContain("jsxStatic");
    expect(result.contents).toContain('<div class="x">hi</div>');
    expect(result.loader).toBe("tsx");
  });

  it("filters static URLs with a valid Vincle runtime", async () => {
    const load = await loaderOf({ runtimeSource: "@vincle/core/jsx-runtime" });
    const path = fileWith('export const a = <a href="javascript:alert(1)">hi</a>;', "page.tsx");
    const result = (await load({ path })) as { contents: string };
    expect(result.contents).not.toContain("javascript:");
  });

  it("accepts a runtime without a declared Vincle dialect", async () => {
    const source = 'export const jsxTemplate = () => "";';
    const load = await loaderOf({
      runtimeSource: `data:text/javascript,${encodeURIComponent(source)}`,
    });
    const path = fileWith("export const a = <div>hi</div>;", "page.tsx");
    const result = (await load({ path })) as { contents: string };
    expect(result.contents).toContain("jsxTemplate");
  });

  it("forwards the declared runtime's plan capabilities for both default and file runtimes", async () => {
    for (const perFile of [false, true]) {
      const load = await loaderOf(
        perFile
          ? { runtimeSource: "@nothing/here" }
          : { runtimeSource: "@vincle/core/jsx-runtime" },
      );
      const pragma = perFile ? "/** @jsxImportSource @vincle/core */\n" : "";
      const source = `${pragma}
        const Label = ({ value }) => <b>{value}</b>;
        export const x = <article><Label value={value} />{rows.map(row => <i>{row}</i>)}<style>{css}</style></article>;
      `;
      for (const file of ["first.tsx", "second.jsx"]) {
        const result = (await load({ path: fileWith(source, file) })) as {
          contents: string;
          loader: string;
        };
        expect(result.loader).toBe(file.endsWith(".tsx") ? "tsx" : "jsx");
        expect(result.contents).toContain('from "@vincle/core/jsx-runtime"');
        expect(result.contents).toContain("jsxPlanDescriptor(");
        expect(result.contents).toContain("jsxPlanComponent(");
        expect(result.contents).toContain("jsxMap(rows,");
        expect(result.contents).toContain('jsxRawText("style",');
      }
    }
  });

  it("lets Bun handle a file whose runtime does not export jsxTemplate", async () => {
    const load = await loaderOf();
    const path = fileWith(
      "/** @jsxImportSource @nothing/here */\nexport const x = <p>unchanged</p>;",
      "page.tsx",
    );
    expect(await load({ path })).toBeUndefined();
  });

  it("leaves a module with no JSX alone", async () => {
    const load = await loaderOf({ runtimeSource: "@vincle/core/jsx-runtime" });
    const path = fileWith("export const a = 1;\n", "plain.tsx");

    expect(await load({ path })).toBeUndefined();
  });

  it("does not touch a dependency", async () => {
    const load = await loaderOf({ runtimeSource: "@vincle/core/jsx-runtime" });

    expect(await load({ path: "/app/node_modules/dep/page.tsx" })).toBeUndefined();
  });

  it("sets the loader from the extension", async () => {
    const load = await loaderOf({ runtimeSource: "@vincle/core/jsx-runtime" });
    const path = fileWith("export const a = <p>hi</p>;\n", "page.jsx");

    const result = (await load({ path })) as { loader: string };

    expect(result.loader).toBe("jsx");
  });

  it("survives a runtimeSource it cannot import", async () => {
    const load = await loaderOf({ runtimeSource: "@nothing/here" });
    const path = fileWith("export const a = <div>hi</div>;\n", "page.tsx");

    const result = (await load({ path })) as { contents: string };

    expect(result.contents).toContain("jsxTemplate");
  });
});
