import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import type { DeployFile, DeployReport, DeployTarget } from "./types.js";

import { diagnose, failure } from "../errors.js";
import { isValidRelativePath } from "../outputs.js";

/** Send the generated site to its target. */
export async function runDeploy(
  target: DeployTarget,
  directory: string,
  options: { dryRun: boolean; force: boolean },
): Promise<DeployReport> {
  return diagnose(
    async () => {
      const files = await siteFiles(directory);
      return await target.deploy({ directory, files, ...options });
    },
    `Could not deploy to ${target.name}`,
    {
      reason: "DEPLOY_FAILED",
      hint: "Fix the cause below and run ssg deploy again: it resumes with the files still to send.",
      context: { target: target.name, out: directory },
    },
  );
}

async function siteFiles(directory: string): Promise<DeployFile[]> {
  const files: DeployFile[] = [];
  const walk = async (current: string) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const source = path.join(current, entry.name);
      const name = path.relative(directory, source).split(path.sep).join("/");
      if (entry.isDirectory()) await walk(source);
      else if (entry.isFile() && isValidRelativePath(name))
        files.push({
          path: name,
          source,
          read: () => readFile(source),
        });
      else
        throw failure(`Cannot deploy this entry of the site: ${source}`, {
          reason: "DEPLOY_FAILED",
          hint: "The output directory must hold regular files without a backslash in their names, not links. Run ssg generate again.",
          context: { file: source },
        });
    }
  };
  try {
    await walk(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // An empty site would remove everything already deployed.
  if (!files.length)
    throw failure("There is no generated site to deploy.", {
      reason: "DEPLOY_FAILED",
      hint: "Run ssg generate first.",
      context: { out: directory },
    });
  return files.toSorted((a, b) => (a.path < b.path ? -1 : 1));
}

/** The differences of a dry run, then a one-line summary. */
export function deploySummary(
  target: string,
  report: DeployReport,
  milliseconds: number,
  dryRun: boolean,
): string {
  const { uploaded, removed, unchanged } = report;
  const counts = `${uploaded.length} uploaded, ${removed.length} removed, ${unchanged} unchanged`;
  if (!dryRun) return `${target}: ${counts} in ${(milliseconds / 1000).toFixed(2)} s`;
  return [
    ...uploaded.map((file) => `+ ${file}`),
    ...removed.map((file) => `- ${file}`),
    `Dry run, nothing sent. ${target}: ${counts}`,
  ].join("\n");
}
