import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { IncrementalState } from "./types.js";

import { failure } from "../errors.js";

export interface FileStateOptions {
  /** Path to one private file. The parent directory must already exist. */
  path: string;
}

const statePaths = new WeakMap<IncrementalState, () => Promise<string>>();
export function resolveStatePath(state: IncrementalState | undefined) {
  return state && statePaths.get(state)?.();
}

export function inside(file: string, parent: string): boolean {
  const relative = path.relative(parent, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function fileState(options: FileStateOptions): IncrementalState {
  const resolve = async () => {
    const file = path.resolve(options.path);
    const parent = await realpath(path.dirname(file));
    const destination = path.join(parent, path.basename(file));
    const info = await lstat(destination).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (info && !info.isFile())
      throw failure(`Not a regular deployment state file: ${destination}`, {
        reason: "DEPLOY_FAILED",
        hint: "Choose a regular file, not a directory or symbolic link.",
        context: { file: destination },
      });
    return destination;
  };
  const state: IncrementalState = {
    name: options.path,
    async read() {
      const file = await resolve();
      try {
        return await readFile(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async write(content) {
      const file = await resolve();
      const staging = await mkdtemp(path.join(path.dirname(file), ".vincle-state-"));
      try {
        const temporary = path.join(staging, "record");
        await writeFile(temporary, content, { mode: 0o600 });
        await rename(temporary, file);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
  };
  statePaths.set(state, resolve);
  return state;
}
