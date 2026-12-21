import { createHash } from "node:crypto";

import type { DeployFile, DeployReport, DeploySite, DeployTarget, FileStore } from "./types.js";

import { failure } from "../errors.js";
import { isValidRelativePath } from "../outputs.js";
import { concurrently } from "./concurrency.js";

/** Kept on the target: the files deployed there, by content. */
export const RECORD = ".vincle-deploy.json";

/** Digest of each deployed file; null while it is being replaced or removed. */
type Deployed = Map<string, string | null>;

function invalidRecord(name: string, cause?: unknown) {
  return failure(
    `The deployment record of ${name} is not valid.`,
    {
      reason: "DEPLOY_FAILED",
      hint: `Delete ${RECORD} from the target and deploy again: every file is sent, and obsolete files stay until you remove them.`,
      context: { target: name, file: RECORD },
    },
    cause,
  );
}

function parseRecord(name: string, content: Uint8Array): Deployed {
  let record: { version?: unknown; files?: unknown } | null;
  try {
    record = JSON.parse(new TextDecoder().decode(content)) as typeof record;
  } catch (error) {
    throw invalidRecord(name, error);
  }
  if (record?.version !== 1 || typeof record.files !== "object" || record.files === null)
    throw invalidRecord(name);
  const files = Object.entries(record.files);
  // The record is remote data, and its paths name files to delete.
  if (files.some(([path, digest]) => !isValidRelativePath(path) || !isDigest(digest)))
    throw invalidRecord(name);
  return new Map(files);
}

const isDigest = (value: unknown) => value === null || typeof value === "string";

function recordFile(deployed: Deployed): DeployFile {
  const files = Object.fromEntries([...deployed].toSorted(([a], [b]) => (a < b ? -1 : 1)));
  const content = new TextEncoder().encode(JSON.stringify({ version: 1, files }));
  return { path: RECORD, read: () => Promise.resolve(content) };
}

function* parents(path: string) {
  for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1))
    yield path.slice(0, end);
}

/**
 * Deploy to a storage of plain files, sending only what changed since the last
 * deployment. The target keeps a record of what was deployed: files it does not
 * list belong to someone else and are never removed.
 */
export function fileTarget(store: FileStore): DeployTarget {
  return {
    name: store.name,
    async deploy(site: DeploySite): Promise<DeployReport> {
      await store.check?.(site);
      const next: Deployed = new Map();
      await concurrently(site.files, 16, async (file) => {
        const hash = createHash("sha256").update(await file.read());
        const attributes = store.attributes?.(file.path);
        if (attributes) hash.update(`\0${attributes}`);
        next.set(file.path, hash.digest("hex"));
      });
      if (next.has(RECORD))
        throw failure(`The site contains a file named ${RECORD}.`, {
          reason: "DEPLOY_FAILED",
          hint: "Remove this file from the generated site: the target stores its deployment record under that name.",
          context: { file: RECORD },
        });

      const content = await store.read(RECORD);
      const deployed: Deployed = content ? parseRecord(store.name, content) : new Map();
      const changed = site.files.filter(
        ({ path }) => site.force || deployed.get(path) !== next.get(path),
      );
      const obsolete = [...deployed.keys()].filter((path) => !next.has(path)).toSorted();
      const report = {
        uploaded: changed.map(({ path }) => path).toSorted(),
        removed: obsolete,
        unchanged: site.files.length - changed.length,
      };
      if (site.dryRun || (!changed.length && !obsolete.length)) return report;

      // An interrupted deployment leaves these files in an unknown state.
      const pending: Deployed = new Map(deployed);
      for (const path of [...report.uploaded, ...obsolete]) pending.set(path, null);
      await store.write([recordFile(pending)]);

      // A path that turns from a file into a directory, or back, must be freed first.
      const added = new Set(report.uploaded);
      const addedDirectories = new Set(report.uploaded.flatMap((path) => [...parents(path)]));
      const blocking = new Set(
        obsolete.filter(
          (path) =>
            addedDirectories.has(path) || [...parents(path)].some((parent) => added.has(parent)),
        ),
      );
      if (blocking.size) await store.remove([...blocking]);

      // Pages go last, once everything they reference is available.
      const isPage = ({ path }: DeployFile) => path.endsWith(".html");
      for (const files of [changed.filter((file) => !isPage(file)), changed.filter(isPage)])
        if (files.length) await store.write(files);
      const remaining = obsolete.filter((path) => !blocking.has(path));
      if (remaining.length) await store.remove(remaining);
      await store.write([recordFile(next)]);
      return report;
    },
  };
}
