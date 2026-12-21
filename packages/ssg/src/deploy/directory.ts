import { lstat, mkdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { DeployTarget } from "./types.js";

import { failure } from "../errors.js";
import { concurrently } from "./concurrency.js";
import { fileTarget } from "./file-target.js";

export interface DirectoryOptions {
  /** Existing directory that receives the site; relative paths resolve from the project root. */
  path: string;
}

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const inside = (file: string, parent: string) =>
  file === parent || file.startsWith(parent + path.sep);

/** Deploy to a local or mounted directory, such as `/var/www/site`. */
export function directory(options: DirectoryOptions): DeployTarget {
  /** The directory itself may be a link chosen by its administrator; nothing below it may. */
  const resolveRoot = async () => {
    const root = path.resolve(options.path);
    try {
      const real = await realpath(root);
      if ((await lstat(real)).isDirectory()) return real;
    } catch (error) {
      if (code(error) !== "ENOENT") throw error;
    }
    throw failure(`The deployment directory does not exist: ${root}`, {
      reason: "DEPLOY_FAILED",
      hint: "Create the directory or mount its volume, or fix the path given to directory().",
      context: { path: root },
    });
  };
  const locate = async (root: string, name: string) => {
    let current = root;
    for (const part of name.split("/").slice(0, -1)) {
      current = path.join(current, part);
      const info = await lstat(current).catch((error: unknown) => {
        if (code(error) === "ENOENT") return undefined;
        throw error;
      });
      if (!info) break;
      if (!info.isDirectory())
        throw failure(`Not a real directory in the deployment target: ${current}`, {
          reason: "DEPLOY_FAILED",
          hint: "Remove this file or symbolic link: the site needs a directory at this path.",
          context: { path: current },
        });
    }
    return path.join(root, name);
  };
  return fileTarget({
    name: options.path,
    async check(site) {
      const root = await resolveRoot();
      const source = await realpath(site.directory);
      if (inside(root, source) || inside(source, root))
        throw failure("The site and its deployment directory must not contain one another.", {
          reason: "DEPLOY_FAILED",
          hint: "Give directory() a path outside the output directory of ssg generate.",
          context: { path: root, out: source },
        });
    },
    async read(name) {
      try {
        return await readFile(await locate(await resolveRoot(), name));
      } catch (error) {
        if (code(error) === "ENOENT") return undefined;
        throw error;
      }
    },
    async write(files) {
      const root = await resolveRoot();
      await concurrently(files, 16, async (file) => {
        const target = await locate(root, file.path);
        await mkdir(path.dirname(target), { recursive: true });
        const temporary = `${target}.${process.pid}.vincle-tmp`;
        try {
          await writeFile(temporary, await file.read());
          await rename(temporary, target);
        } catch (error) {
          await rm(temporary, { force: true });
          throw error;
        }
      });
    },
    async remove(names) {
      const root = await resolveRoot();
      for (const name of names) {
        const target = await locate(root, name);
        await rm(target, { force: true });
        for (let parent = path.dirname(target); parent !== root; parent = path.dirname(parent)) {
          try {
            await rmdir(parent);
          } catch (error) {
            if (code(error) === "ENOENT") continue;
            if (code(error) === "ENOTEMPTY" || code(error) === "EEXIST") break;
            throw error;
          }
        }
      }
    },
  });
}
