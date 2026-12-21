import { createHash } from "node:crypto";
import { readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { deserialize, serialize } from "node:v8";

import type {
  AssetBuild,
  DiscoveredPage,
  DiscoverPagesOptions,
  ModuleLoader,
  PageContext,
  PageHandler,
  RenderedOutput,
  SsgMeta,
  SsgOptions,
} from "./types.js";

import { writeCacheFile } from "./disk-cache.js";
import { trackedSource } from "./page-cache.js";

/** Bump when the entry format or the rendering contract changes. */
const VERSION = 1;
const MISSING = "missing";
const LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
];

/** What `ssg generate` knows about its configuration, and `build()` cannot. */
export interface RenderCacheConfig {
  /** The configuration file and its imports. */
  files: readonly string[];
  mode: string;
}

interface Entry {
  fingerprint: string;
  meta: string;
  dependencies: [file: string, digest: string][];
  outputs: readonly RenderedOutput[];
}

/** The outcome of a lookup: outputs to reuse, or a way to keep the ones about to be rendered. */
export interface RenderTicket {
  outputs?: readonly RenderedOutput[];
  store?(outputs: readonly RenderedOutput[]): Promise<void>;
}

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const inNodeModules = (file: string) => file.split(path.sep).includes("node_modules");

/** A file's bytes, or the entry names of a directory: what watching it means in development. */
async function digestOf(file: string): Promise<string> {
  try {
    return sha256(await readFile(file));
  } catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return MISSING;
    if (code(error) !== "EISDIR") throw error;
    return `directory:${sha256(JSON.stringify((await readdir(file)).toSorted()))}`;
  }
}

async function digestTree(directory: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (current: string) => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) await walk(file);
      } else if (entry.isFile())
        hash.update(`${path.relative(directory, file)}\0${sha256(await readFile(file))}\0`);
    }
  };
  await walk(directory);
  return hash.digest("hex");
}

function* ancestors(directory: string) {
  for (let current = directory; ; current = path.dirname(current)) {
    yield current;
    if (path.dirname(current) === current) return;
  }
}

async function nearest(root: string, names: readonly string[]): Promise<string | undefined> {
  for (const directory of ancestors(root))
    for (const name of names) {
      const file = path.join(directory, name);
      if ((await digestOf(file)) !== MISSING) return file;
    }
  return undefined;
}

/** The fields of the project's manifest that decide where an import leads. */
async function manifestImports(root: string): Promise<unknown[]> {
  const manifest = await nearest(root, ["package.json"]);
  if (!manifest) return [];
  const content = JSON.parse(await readFile(manifest, "utf8")) as Record<string, unknown>;
  return [content["name"], content["imports"], content["exports"]];
}

/**
 * Packages linked from a workspace, transitively: the lockfile identifies every
 * other package, but not the sources of these ones.
 */
async function linkedPackages(root: string): Promise<string[]> {
  const found = new Set<string>();
  const visit = async (manifest: string) => {
    const content = JSON.parse(await readFile(manifest, "utf8")) as Record<string, object>;
    const names = Object.keys({
      ...content["dependencies"],
      ...content["devDependencies"],
      ...content["optionalDependencies"],
      ...content["peerDependencies"],
    });
    for (const name of names)
      for (const directory of ancestors(path.dirname(manifest))) {
        let target: string;
        try {
          target = await realpath(path.join(directory, "node_modules", name));
        } catch {
          continue;
        }
        if (!inNodeModules(target) && !found.has(target)) {
          found.add(target);
          await visit(path.join(target, "package.json"));
        }
        break;
      }
  };
  const manifest = await nearest(root, ["package.json"]);
  if (manifest) await visit(manifest);
  return [...found].toSorted();
}

/**
 * Identifies metadata as the page and its layout see it. Undefined when a value
 * has no serialized form, unless `renderKey` stands for it.
 */
function metaKey(meta: SsgMeta): string | undefined {
  let opaque = false;
  try {
    const json = JSON.stringify(meta, function (this: Record<string, unknown>, key, value) {
      const original = this[key];
      if (typeof original === "object" && original !== null) {
        const prototype: unknown = Object.getPrototypeOf(original);
        opaque ||=
          !Array.isArray(original) &&
          !(original instanceof Date) &&
          prototype !== null &&
          Object.getPrototypeOf(prototype) !== null;
      } else opaque ||= ["function", "symbol", "bigint"].includes(typeof original);
      return typeof value === "bigint" ? String(value) : (value as unknown);
    });
    return opaque && meta.renderKey === undefined ? undefined : sha256(json);
  } catch {
    return undefined;
  }
}

/** Rendered pages kept on disk between `ssg generate` runs. */
export class RenderCache {
  /** HTML pages published without being rendered. */
  reused = 0;
  private readonly directory: string;
  private readonly fingerprint: string;
  private readonly modules: ModuleLoader;
  private readonly startedAt: number;
  private readonly digests = new Map<string, Promise<string>>();
  private readonly used = new Set<string>();
  private readonly sources = new Map<
    string,
    { direct: Set<string>; roots: Set<string>; render: unknown }
  >();
  /** Modules loaded by a custom `discover`: every page depends on them. */
  private readonly discovery = { direct: new Set<string>(), roots: new Set<string>() };

  private constructor(
    directory: string,
    fingerprint: string,
    modules: ModuleLoader,
    startedAt: number,
  ) {
    this.directory = directory;
    this.fingerprint = fingerprint;
    this.modules = modules;
    this.startedAt = startedAt;
  }

  /** Undefined when something the pages depend on cannot be identified. */
  static async open(
    options: SsgOptions,
    config: RenderCacheConfig,
    build: {
      root: string;
      src: string;
      importSource: string;
      modules: ModuleLoader | undefined;
      assets: readonly AssetBuild[];
      startedAt: number;
    },
  ): Promise<RenderCache | undefined> {
    const { root, src, importSource, modules, assets, startedAt } = build;
    const lockfile = await nearest(root, LOCKFILES);
    if (!lockfile || !modules?.trace) return undefined;
    const pageHooks = (options.plugins ?? []).some(
      (plugin) =>
        (plugin.metadata || plugin.render || plugin.transform) && plugin.incremental !== true,
    );
    if (pageHooks) return undefined;
    const fingerprint = sha256(
      JSON.stringify([
        VERSION,
        process.versions,
        await digestTree(import.meta.dirname),
        await digestOf(lockfile),
        await manifestImports(root),
        await Promise.all((await linkedPackages(root)).map(digestTree)),
        await Promise.all(config.files.toSorted().map(digestOf)),
        config.mode,
        [root, src, importSource, options.site, options.base, options.i18n],
        modules.key,
        // A render wrapper can read what its integration generated, as Vite's manifest.
        await Promise.all(
          assets.map((asset) => asset.render && digestTree(path.resolve(root, asset.directory))),
        ),
      ]),
    );
    const directory = path.join(root, "node_modules", ".cache", "vincle-ssg");
    return new RenderCache(directory, fingerprint, modules, startedAt);
  }

  /** The loader handed to a custom `discover`, whose modules can shape every page. */
  discoveryModules(): ModuleLoader {
    const { modules, discovery } = this;
    return {
      ...modules,
      watchFile(file) {
        discovery.direct.add(path.resolve(file));
        modules.watchFile?.(file);
      },
      load(file, importSource, compiled) {
        discovery.roots.add(path.resolve(file));
        return modules.load(file, importSource, compiled);
      },
    };
  }

  /** Track what each page loads and watches, from discovery to the end of its render. */
  track(handlers: Readonly<Record<string, PageHandler | false>>): DiscoverPagesOptions["handlers"] {
    return Object.fromEntries(
      Object.entries(handlers).map(([extension, handler]) => [
        extension,
        handler && handler.incremental === true
          ? {
              ...handler,
              load: async (source) => {
                const { context, direct, roots, watch } = trackedSource(source);
                const page = await handler.load(context);
                source.watch = watch;
                source.modules = context.modules;
                this.sources.set(source.file, { direct, roots, render: page.render });
                return page;
              },
            }
          : handler,
      ]),
    );
  }

  async lookup(page: DiscoveredPage, context: PageContext): Promise<RenderTicket> {
    const source = this.sources.get(context.file);
    const { incremental } = context.meta;
    if (!source || incremental === false) return {};
    // A render replaced by a custom discover closes over data this cache cannot see.
    if (incremental !== true && page.render !== source.render) return {};
    const meta = metaKey(context.meta);
    if (meta === undefined) return {};
    const name = `${sha256(`${context.relativePath}\0${context.route}`)}.bin`;
    const file = path.join(this.directory, name);
    const entry = await this.read(file);
    if (entry && entry.meta === meta && (await this.current(entry.dependencies))) {
      this.used.add(name);
      if (entry.outputs.some((output) => output.path.endsWith(".html"))) this.reused++;
      return { outputs: entry.outputs };
    }
    return {
      store: async (outputs) => {
        if (metaKey(context.meta) !== meta) return;
        const dependencies = await this.dependencies(source, incremental === true);
        if (!dependencies) return;
        let content: Uint8Array;
        try {
          content = serialize({
            fingerprint: this.fingerprint,
            meta,
            dependencies,
            outputs,
          } satisfies Entry);
        } catch {
          // An output's metadata has no serialized form: render it every time.
          return;
        }
        this.used.add(name);
        await writeCacheFile(file, content);
      },
    };
  }

  /** Drop the entries of removed pages, once the site is published. */
  async prune(): Promise<void> {
    try {
      const stale = (await readdir(this.directory)).filter((name) => !this.used.has(name));
      await Promise.all(stale.map((name) => rm(path.join(this.directory, name), { force: true })));
    } catch {
      // Nothing was cached, or the directory is read-only: the build is complete either way.
    }
  }

  private async read(file: string): Promise<Entry | undefined> {
    try {
      const entry = deserialize(await readFile(file)) as Entry;
      return entry.fingerprint === this.fingerprint ? entry : undefined;
    } catch {
      return undefined;
    }
  }

  /** A file's content, and the settings that compile it. */
  private digest(file: string): Promise<string> {
    let pending = this.digests.get(file);
    if (!pending) {
      const settings = this.modules.fileKey?.(file);
      pending = digestOf(file).then((digest) =>
        digest === MISSING || settings === undefined ? digest : sha256(digest + settings),
      );
      this.digests.set(file, pending);
    }
    return pending;
  }

  private async current(dependencies: Entry["dependencies"]): Promise<boolean> {
    const checks = dependencies.map(async ([file, digest]) => (await this.digest(file)) === digest);
    return (await Promise.all(checks)).every(Boolean);
  }

  private async dependencies(
    source: { direct: ReadonlySet<string>; roots: ReadonlySet<string> },
    vouched: boolean,
  ): Promise<Entry["dependencies"] | undefined> {
    const files = new Set([...source.direct, ...this.discovery.direct]);
    const loaded = new Set<string>();
    for (const root of [...source.roots, ...this.discovery.roots]) {
      const trace = this.modules.trace!(root);
      if (trace.undeclared && !vouched) return undefined;
      for (const file of trace.files) loaded.add(file);
    }
    for (const file of loaded) files.add(file);
    const entries = await Promise.all(
      [...files]
        // The lockfile identifies installed packages.
        .filter((file) => !inNodeModules(file))
        .map(async (file): Promise<[string, string] | undefined> => {
          const digest = await this.digest(file);
          // The render may have read another version of a file changed during the build.
          if (digest === MISSING) return loaded.has(file) ? undefined : [file, digest];
          const info = await stat(file);
          return Math.max(info.mtimeMs, info.ctimeMs) >= this.startedAt
            ? undefined
            : [file, digest];
        }),
    );
    return entries.every((entry) => entry !== undefined) ? entries : undefined;
  }
}
