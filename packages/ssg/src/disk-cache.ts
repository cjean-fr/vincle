import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Write a cache entry so that a concurrent reader never sees a partial file.
 * Best-effort: a cache failure never fails a build.
 */
export async function writeCacheFile(target: string, content: Uint8Array): Promise<void> {
  try {
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(temporary, content);
    await rename(temporary, target);
  } catch {
    // Caching is an optimization; the caller keeps its value.
  }
}
