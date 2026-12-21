import { Scope } from "@vincle/core";
import { loadViteManifest, setVite } from "@vincle/vite-plugin";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  build as buildVite,
  createServer,
  mergeConfig,
  resolveConfig,
  type InlineConfig,
  type Plugin,
} from "vite";

import type { AssetIntegration, JsxRuntime } from "./types.js";

import { withBase } from "./base.js";
import { clientEntries } from "./conventions.js";
import { failure, diagnose } from "./errors.js";
import { createModuleLoader, vincleExternals } from "./modules.js";
import { compilerOptionsReader } from "./tsconfig.js";
import { flattenPlugins, loadViteConfig } from "./vite-config.js";

/**
 * Assets and server pages share production configuration, aliases and plugins.
 *
 * `config` applies to builds; the development server is configured through `dev.vite`,
 * so `dev()` prepares no client build and lets Vite serve source assets.
 */
export function viteAssets(config: InlineConfig = {}): AssetIntegration {
  return {
    prepare(context) {
      return diagnose(() => prepareVite(config, context), "Could not prepare Vite assets/pages", {
        reason: "ASSETS_FAILED",
        hint: "Check vite.config, entry files/imports and filesystem permissions. Inspect the original Vite error in cause.",
        context: { root: context.root, src: context.src, phase: "assets" },
      });
    },
    dev(context) {
      return diagnose(
        async () => {
          // Vite serves client assets in development; nothing is prebuilt.
          await mkdir(context.out, { recursive: true });
          return {
            directory: context.out,
            render: (runtime, create) =>
              Scope.with(() =>
                runtime.render(() => {
                  // Vite applies the development base during transformHtml.
                  setVite(null, { base: "/" });
                  return create();
                }),
              ),
          };
        },
        "Could not prepare Vite development assets",
        {
          reason: "ASSETS_FAILED",
          hint: "Check filesystem permissions on the preparation directory. The development server is configured through dev.vite.",
          context: { root: context.root, src: context.src, phase: "assets" },
        },
      );
    },
  };
}

/** Keep the build-selected plugin set when using Vite's server module runner. */
async function productionPlugins(
  options: NonNullable<InlineConfig["plugins"]>,
  config: InlineConfig,
): Promise<Plugin[]> {
  const plugins: Plugin[] = [];
  for (const plugin of await flattenPlugins(options)) {
    if (plugin.apply === "serve") continue;
    if (
      typeof plugin.apply === "function" &&
      !plugin.apply(config, { command: "build", mode: config.mode ?? "production" })
    )
      continue;
    // Class plugins keep hooks/getters on the prototype and may define own
    // accessors: copy descriptors without invoking them and keep the prototype.
    // Only `apply` is replaced on the clone, so the original plugin is untouched.
    // Vite plugins expose `apply` as an own data property; private class fields
    // stay out of this contract because no test guarantees them.
    const descriptors = Object.getOwnPropertyDescriptors(plugin);
    descriptors.apply = { value: undefined, writable: true, configurable: true, enumerable: true };
    const selected = Object.create(Object.getPrototypeOf(plugin), descriptors) as Plugin;
    plugins.push(selected);
  }
  return plugins;
}

async function prepareVite(
  config: InlineConfig,
  {
    root,
    src,
    out,
    runtime,
    base,
  }: { root: string; src: string; out: string; runtime: JsxRuntime; base?: string },
) {
  const mode = config.mode ?? "production";
  const files = new Set<string>();
  const user = withBase(
    await loadViteConfig(config, root, { command: "build", mode }, files),
    base,
  );
  const shared: InlineConfig = mergeConfig(user, {
    configFile: false,
    mode,
    root: user.root ? path.resolve(root, user.root) : root,
    // One runtime choice for the client and server source graphs.
    oxc: { jsx: { runtime: "automatic", importSource: runtime.importSource, development: false } },
    build: { outDir: out, emptyOutDir: true, manifest: true, write: true, copyPublicDir: false },
  });
  const resolved = await resolveConfig(shared, "build");
  let hasClientInput = Boolean(
    resolved.build.rolldownOptions.input || resolved.input || resolved.build.lib,
  );
  if (!hasClientInput) {
    const entries = await clientEntries(root, src);
    if (entries.length) {
      shared.build = {
        ...shared.build,
        // Keep user options, not resolved defaults: resolveConfig also resolves
        // the SSR environment, whose Node platform must not leak into clients.
        rolldownOptions: { ...shared.build?.rolldownOptions, input: entries },
      };
      hasClientInput = true;
    }
  }
  if (!hasClientInput) {
    try {
      hasClientInput = (await stat(path.join(resolved.root, "index.html"))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (hasClientInput) await buildVite(shared);
  else await mkdir(out, { recursive: true });
  const manifest = hasClientInput
    ? await loadViteManifest(path.join(out, ".vite/manifest.json"))
    : {};
  if (!manifest)
    throw failure("Vite did not produce its asset manifest.", {
      reason: "ASSETS_FAILED",
      hint: "Ensure plugins do not disable/relocate build.manifest; .vite/manifest.json must exist in the preparation directory.",
      context: { root, manifest: path.join(out, ".vite/manifest.json") },
    });
  const sourceModules = await createViteModules(shared, user, runtime.importSource, files);
  return {
    directory: out,
    ...sourceModules,
    render(selected: JsxRuntime, create: () => unknown) {
      return Scope.with(() =>
        selected.render(() => {
          setVite(manifest, { base: resolved.base });
          return create();
        }),
      );
    },
  };
}

/** Reuse a Vite configuration with an already-built asset pipeline. */
export async function viteModules(config: InlineConfig = {}, importSource = "@vincle/core") {
  const root = path.resolve(config.root ?? process.cwd());
  const mode = config.mode ?? "production";
  return diagnose(
    async () => {
      const files = new Set<string>();
      const user = await loadViteConfig(config, root, { command: "build", mode }, files);
      const shared: InlineConfig = mergeConfig(user, {
        configFile: false,
        root,
        mode,
        oxc: { jsx: { runtime: "automatic", importSource, development: false } },
      });
      return createViteModules(shared, user, importSource, files);
    },
    "Could not prepare Vite page modules",
    {
      reason: "COMPILATION_FAILED",
      hint: "Check the shared Vite configuration, aliases and plugins. Inspect the original cause.",
      context: { root, phase: "compile" },
    },
  );
}

async function createViteModules(
  shared: InlineConfig,
  user: InlineConfig,
  importSource: string,
  configFiles: ReadonlySet<string>,
) {
  const root = shared.root ?? process.cwd();
  const loader = createModuleLoader(importSource, root);
  const ssr = user.ssr ?? {};
  const ssrEnvironment = user.environments?.["ssr"] ?? {};
  const resolve = ssrEnvironment.resolve ?? {};
  const fallback = ssr.resolve ?? {};
  const conditions = "Bun" in globalThis ? ["bun"] : [];
  const server = await createServer({
    ...shared,
    plugins: [loader.plugin, ...(await productionPlugins(user.plugins ?? [], shared))],
    appType: "custom",
    server: { ...user.server, middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    environments: {
      ...user.environments,
      ssr: {
        ...ssrEnvironment,
        resolve: {
          ...resolve,
          external: vincleExternals,
          conditions: [...(resolve.conditions ?? fallback.conditions ?? ["node"]), ...conditions],
          externalConditions: [
            ...(resolve.externalConditions ?? fallback.externalConditions ?? ["node"]),
            ...conditions,
          ],
        },
      },
    },
    ssr: {
      ...ssr,
      external:
        ssr.external === true
          ? true
          : [
              ...(ssr.external ?? []),
              "@vincle/core",
              "@vincle/vite-plugin",
              "@vincle/ssg",
              "@vincle/ssg/image",
            ],
      resolve: {
        ...fallback,
        externalConditions: [...(fallback.externalConditions ?? ["node"]), ...conditions],
      },
    },
  });
  try {
    loader.environment();
    // Everything that reaches evaluated modules without being one of their files.
    const hash = createHash("sha256");
    hash.update(JSON.stringify([server.config.env, server.config.define]));
    for (const file of [...configFiles].toSorted()) hash.update(await readFile(file));
    loader.modules.key = hash.digest("hex");
    const compilerOptions = await compilerOptionsReader(server.config.tsconfig);
    if (compilerOptions) loader.modules.fileKey = compilerOptions;
    // A page whose aliases cannot be identified is rendered every time.
    else delete loader.modules.trace;
    return {
      modules: loader.modules,
      async dispose() {
        loader.dispose();
        await server.close();
      },
    };
  } catch (error) {
    await server.close();
    throw error;
  }
}
