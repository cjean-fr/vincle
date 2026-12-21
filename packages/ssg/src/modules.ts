import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { isRunnableDevEnvironment, type Plugin, type ViteDevServer } from "vite";

import type { ModuleLoader } from "./types.js";

import { diagnose, failure } from "./errors.js";
import { compilerOptionsReader } from "./tsconfig.js";
import { compiledReadsUndeclaredInput, readsUndeclaredInput } from "./undeclared.js";

const suffix = ".vincle-compiled.js";
const sourceOf = (file: string) => (file.endsWith(suffix) ? file.slice(0, -suffix.length) : file);

/**
 * Vincle's own packages evaluate in the host process, never in the module runner,
 * so pages share one Core instance with the SSG.
 */
export const vincleExternals = [
  "@vincle/core",
  "@vincle/core/jsx-runtime",
  "@vincle/core/jsx-dev-runtime",
  "@vincle/vite-plugin",
  "@vincle/ssg",
  "@vincle/ssg/image",
];

/**
 * The one source module loader: build() wraps it around its own Vite server and
 * dev() plugs it into the development server, so module identity, invalidation
 * and diagnostics are the same on both paths.
 */
export function createModuleLoader(importSource: string, sourceDirectory: string) {
  const compiled = new Map<string, string>();
  /** Compiled module id -> logical source file that produced it. */
  const origins = new Map<string, string>();
  const watched = new Set<string>();
  const originals = new Set<string>();
  const forgotten = new Set<unknown>();
  const stamps = new Map<string, string>();
  const undeclared = new Set<string>();
  let server: ViteDevServer;
  /**
   * Native module resolution keys linked files by their target unless
   * `resolve.preserveSymlinks` keeps the link. Compiled virtual modules must use
   * the same identity so their relative imports resolve on the same side.
   */
  function canonicalSource(file: string) {
    if (server.config.resolve.preserveSymlinks) return file;
    try {
      return realpathSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return file;
      throw error;
    }
  }
  const plugin: Plugin = {
    name: "vincle-ssg-modules",
    enforce: "pre",
    configureServer(value) {
      server = value;
      if (watched.size) value.watcher.add([...watched]);
    },
    resolveId(id) {
      if (compiled.has(id)) return id;
      return undefined;
    },
    load(id) {
      if (compiled.has(id)) {
        // Watch the link and its target: either side may change on disk.
        this.addWatchFile(origins.get(id) ?? sourceOf(id));
        this.addWatchFile(sourceOf(id));
        return compiled.get(id);
      }
      return undefined;
    },
    transform(code, id) {
      // The options are read once, now: an edit during the build cannot pass for what compiled this file.
      modules.fileKey?.(id);
      if (compiled.has(id) || id.includes("/node_modules/") || /[?&](?:raw|url|inline)\b/.test(id))
        return;
      if (readsUndeclaredInput(code)) undeclared.add(id);
      else undeclared.delete(id);
    },
  };
  function environment() {
    const value = server.environments["ssr"];
    if (!value || !isRunnableDevEnvironment(value))
      throw failure("Vite has no runnable SSR environment.", {
        reason: "COMPILATION_FAILED",
        hint: "Keep a Node-compatible ssr environment, or provide a custom AssetIntegration with a ModuleLoader for your runtime.",
        context: { root: server.config.root },
      });
    return value;
  }
  function invalidate(id: string) {
    const env = environment();
    const mod = env.moduleGraph.getModuleById(id);
    if (mod) env.moduleGraph.invalidateModule(mod);
    const evaluated = env.runner.evaluatedModules;
    const seen = new Set<string>();
    const visit = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      const node = evaluated.getModuleById(key);
      if (!node) return;
      for (const importer of node.importers) visit(importer);
      evaluated.invalidateModule(node);
    };
    visit(id);
  }
  // Vite invalidates deleted files but deliberately retains their graph nodes.
  // Drop only deleted source nodes and their stable MDX companions, not live modules.
  function forget(id: string) {
    const env = environment();
    invalidate(id);
    const node = env.moduleGraph.getModuleById(id);
    if (node) {
      forgotten.add(node);
      for (const dependency of node.importedModules) dependency.importers.delete(node);
      for (const importer of node.importers) {
        importer.importedModules.delete(node);
        importer.acceptedHmrDeps.delete(node);
      }
      for (const [key, value] of env.moduleGraph.urlToModuleMap)
        if (value === node) env.moduleGraph.urlToModuleMap.delete(key);
      env.moduleGraph.idToModuleMap.delete(id);
      if (node.file) {
        const siblings = env.moduleGraph.fileToModulesMap.get(node.file);
        siblings?.delete(node);
        if (!siblings?.size) env.moduleGraph.fileToModulesMap.delete(node.file);
      }
    }
    const graph = env.runner.evaluatedModules;
    const evaluated = graph.getModuleById(id);
    if (evaluated) {
      // Invalidation clears imports, so also remove obsolete reverse edges.
      for (const module of graph.idToModuleMap.values()) {
        module.importers.delete(id);
        module.imports.delete(id);
      }
      graph.idToModuleMap.delete(id);
      for (const [key, value] of graph.urlToIdModuleMap)
        if (value === evaluated) graph.urlToIdModuleMap.delete(key);
      for (const [file, modules] of graph.fileToModulesMap) {
        modules.delete(evaluated);
        if (!modules.size) graph.fileToModulesMap.delete(file);
      }
    }
  }
  const modules: ModuleLoader = {
    watchFile(file) {
      if (!watched.has(file)) server.watcher.add(file);
      watched.add(file);
    },
    async load(file, source, code) {
      if (source !== importSource)
        throw failure("Source runtime differs from the module loader runtime.", {
          reason: "INVALID_CONFIG",
          hint: "Use one runtime.importSource for the whole build, including pages and layouts.",
          context: { file, importSource: source, expected: importSource },
        });
      const id = code === undefined ? file : canonicalSource(file) + suffix;
      if (code !== undefined) {
        originals.add(file);
        origins.set(id, file);
        if (compiled.get(id) !== code) {
          compiled.set(id, code);
          if (compiledReadsUndeclaredInput(code)) undeclared.add(id);
          else undeclared.delete(id);
          invalidate(id);
        }
      }
      return diagnose(
        () => environment().runner.import<Record<string, unknown>>(id),
        "Could not compile or evaluate Vite source",
        {
          reason: "COMPILATION_FAILED",
          hint: "Check source syntax/imports and the shared Vite aliases/plugins. Inspect the original module-runner error in cause.",
          context: { file, phase: "compile" },
        },
      );
    },
  };
  modules.trace = trace;
  async function refresh() {
    const env = environment();
    const changed = new Set<string>();
    const files = new Set([...env.moduleGraph.fileToModulesMap.keys(), ...originals, ...watched]);
    const compilerOptions = await compilerOptionsReader(server.config.tsconfig);
    await Promise.all(
      [...files].map(async (file) => {
        if (compiled.has(file) || file.includes("/node_modules/")) return;
        let stamp = "missing";
        try {
          const info = await stat(file);
          stamp = `${info.mtimeMs}:${info.ctimeMs}:${info.size}:${compilerOptions?.(file)}`;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const modified = stamps.has(file) && stamps.get(file) !== stamp;
        if (modified) changed.add(file);
        if (stamp === "missing") {
          for (const node of env.moduleGraph.getModulesByFile(file) ?? [])
            if (node.id) forget(node.id);
          for (const node of env.runner.evaluatedModules.getModulesByFile(file) ?? [])
            forget(node.id);
          if (originals.delete(file)) {
            // The link may already be gone: recover the compiled identity from
            // its recorded origin, never from a new realpath lookup.
            for (const [id, origin] of origins) {
              if (origin !== file) continue;
              forget(id);
              compiled.delete(id);
              origins.delete(id);
            }
          }
          if (watched.has(file)) stamps.set(file, stamp);
          else stamps.delete(file);
          return;
        }
        if (modified) {
          for (const node of env.moduleGraph.getModulesByFile(file) ?? [])
            if (node.id) invalidate(node.id);
          if (originals.has(file)) invalidate(canonicalSource(file) + suffix);
        }
        stamps.set(file, stamp);
      }),
    );
    if (forgotten.size) {
      // Vite 8 also memoizes raw URLs as promises of nodes. Public graph maps
      // alone cannot release deleted nodes or correctly resolve recreated files.
      const cache: unknown = Reflect.get(env.moduleGraph, "_unresolvedUrlToModuleMap");
      if (!(cache instanceof Map))
        throw failure("The Vite module graph cannot release deleted source nodes.", {
          reason: "COMPILATION_FAILED",
          hint: "Use a supported Vite 8 version; the module graph cleanup adapter must match Vite's raw URL cache.",
          context: { phase: "dev" },
        });
      await Promise.all(
        [...cache].map(async ([key, value]) => {
          try {
            if (forgotten.has(await value)) cache.delete(key);
          } catch {
            cache.delete(key);
          }
        }),
      );
      forgotten.clear();
    }
    return changed;
  }
  const dependencies = (file: string) => trace(file).files;
  function trace(file: string) {
    let reads = false;
    const graph = environment().moduleGraph;
    const files = new Set<string>([file]);
    const seen = new Set<unknown>();
    const visit = (node: NonNullable<ReturnType<typeof graph.getModuleById>>) => {
      if (seen.has(node)) return;
      seen.add(node);
      // A virtual module's content comes from a plugin, not from a file.
      if (node.id && (undeclared.has(node.id) || node.id.startsWith("\0"))) reads = true;
      if (node.file) files.add(sourceOf(node.file));
      for (const dependency of node.importedModules) visit(dependency);
    };
    // Vite keys linked modules by their target unless its native option keeps links.
    const resolved = canonicalSource(file);
    // Raw and compiled modules may be keyed by either the logical or real path.
    const ids = new Set([file, resolved, file + suffix, resolved + suffix]);
    for (const id of ids) {
      const node = graph.getModuleById(id);
      if (node) visit(node);
    }
    const evaluated = environment().runner.evaluatedModules;
    const evaluatedSeen = new Set<string>();
    const collect = (id: string) => {
      if (evaluatedSeen.has(id)) return;
      evaluatedSeen.add(id);
      const current = evaluated.getModuleById(id);
      if (!current) return;
      if (path.isAbsolute(current.file)) files.add(sourceOf(current.file));
      for (const dependency of current.imports) collect(dependency);
    };
    for (const id of ids) collect(id);
    return { files, undeclared: reads };
  }
  return {
    plugin,
    modules,
    environment,
    refresh,
    dependencies,
    async setWatched(files: Iterable<string>) {
      const next = new Set(files);
      const inside = (file: string, directory: string) =>
        file === directory || file.startsWith(directory + path.sep);
      const stale = [...watched].filter(
        (file) =>
          !next.has(file) &&
          !inside(file, server.config.root) &&
          !inside(file, sourceDirectory) &&
          !environment().moduleGraph.getModulesByFile(file) &&
          ![...next].some((dependency) => inside(dependency, file)),
      );
      if (stale.length) await server.watcher.unwatch(stale);
      watched.clear();
      for (const file of next) watched.add(file);
      for (const file of stamps.keys())
        if (!watched.has(file) && !environment().moduleGraph.getModulesByFile(file))
          stamps.delete(file);
    },
    dispose() {
      watched.clear();
      compiled.clear();
      origins.clear();
      originals.clear();
      stamps.clear();
      undeclared.clear();
      forgotten.clear();
    },
  };
}
