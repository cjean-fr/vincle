import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/** What this module uses of Rolldown, through the copy Vite itself loads. */
interface Rolldown {
  TsconfigCache?: new (tsconfig?: string) => object;
  resolveTsconfig?(file: string, cache: object): { tsconfig: { compilerOptions: object } } | null;
}

/**
 * Reads the compiler options of a file as Vite does: from the tsconfig that
 * governs it, `extends` merged and paths absolute. Each tsconfig is read once.
 * Undefined when this version of Rolldown cannot tell.
 */
export async function compilerOptionsReader(
  tsconfig?: string,
): Promise<((file: string) => string | undefined) | undefined> {
  const vite = createRequire(import.meta.url).resolve("vite");
  const entry = createRequire(vite).resolve("rolldown/experimental");
  const { TsconfigCache, resolveTsconfig } = (await import(
    /* @vite-ignore */ pathToFileURL(entry).href
  )) as Rolldown;
  if (!TsconfigCache || !resolveTsconfig) return undefined;
  const cache = new TsconfigCache(tsconfig);
  const files = new Map<string, string | undefined>();
  return (file) => {
    if (files.has(file)) return files.get(file);
    const resolved = resolveTsconfig(file, cache);
    const options = resolved ? JSON.stringify(resolved.tsconfig.compilerOptions) : undefined;
    files.set(file, options);
    return options;
  };
}
