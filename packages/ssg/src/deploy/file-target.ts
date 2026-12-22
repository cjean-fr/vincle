import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";

import type { DeployFile, DeployReport, DeploySite, DeployTarget, FileStore } from "./types.js";

import { failure } from "../errors.js";
import { isValidRelativePath } from "../outputs.js";
import { concurrently } from "./concurrency.js";
import { inside, resolveStatePath } from "./local-state.js";

/** Name reserved for the deployment record used by older versions. */
export const RECORD = ".vincle-deploy.json";

/** Digest of each deployed file; null while it is being replaced or removed. */
type Deployed = Map<string, string | null>;

function invalidRecord(name: string, cause?: unknown) {
  return failure(
    `The deployment record of ${name} is not valid.`,
    {
      reason: "DEPLOY_FAILED",
      hint: "Restore a valid record or choose a new private state file. Without a record, obsolete files will stay until you remove them.",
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
  if (
    record?.version !== 1 ||
    typeof record.files !== "object" ||
    record.files === null ||
    Array.isArray(record.files)
  )
    throw invalidRecord(name);
  const files = Object.entries(record.files);
  // The record is remote data, and its paths name files to delete.
  if (
    files.some(
      ([path, digest]) => !isValidRelativePath(path) || reserved(path) || !isDigest(digest),
    )
  )
    throw invalidRecord(name);
  return new Map(files);
}

const isDigest = (value: unknown) => value === null || typeof value === "string";

const reserved = (path: string) => path === RECORD || path.startsWith(`${RECORD}/`);

function serializeRecord(deployed: Deployed): Uint8Array {
  const files = Object.fromEntries([...deployed].toSorted(([a], [b]) => (a < b ? -1 : 1)));
  return new TextEncoder().encode(JSON.stringify({ version: 1, files }));
}

async function upload(store: FileStore, changed: readonly DeployFile[]) {
  // Pages go last, once everything they reference is available.
  const isPage = ({ path }: DeployFile) => path.endsWith(".html");
  for (const files of [changed.filter((file) => !isPage(file)), changed.filter(isPage)])
    if (files.length) await store.write(files);
}

function* parents(path: string) {
  for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1))
    yield path.slice(0, end);
}

/**
 * Deploy to a storage of plain files. With private state, send only what changed
 * and remove only the files listed in that state.
 */
export function fileTarget(store: FileStore): DeployTarget {
  return {
    name: store.name,
    async deploy(site: DeploySite): Promise<DeployReport> {
      await store.check?.(site);
      if (site.files.some((file) => reserved(file.path)))
        throw failure(`The site contains the reserved path ${RECORD}.`, {
          reason: "DEPLOY_FAILED",
          hint: "Keep deployment records outside the generated site.",
          context: { file: RECORD },
        });

      const state = site.incrementalState;
      if (!state) {
        if (!site.dryRun) await upload(store, site.files);
        return {
          uploaded: site.files.map((file) => file.path).toSorted(),
          removed: [],
          unchanged: 0,
        };
      }
      const stateFile = await resolveStatePath(state);
      if (stateFile && inside(stateFile, await realpath(site.directory)))
        throw failure("The incremental state file must not be in the generated site.", {
          reason: "DEPLOY_FAILED",
          hint: "Set incrementalState to a private file outside the generated site.",
          context: { file: stateFile, out: site.directory },
        });
      const content = await state.read();
      const deployed: Deployed =
        content === undefined ? new Map() : parseRecord(state.name, content);
      const next: Deployed = new Map();
      await concurrently(site.files, 16, async (file) => {
        const hash = createHash("sha256").update(await file.read());
        const attributes = store.attributes?.(file.path);
        if (attributes) hash.update(`\0${attributes}`);
        next.set(file.path, hash.digest("hex"));
      });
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
      await state.write(serializeRecord(pending));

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

      await upload(store, changed);
      const remaining = obsolete.filter((path) => !blocking.has(path));
      if (remaining.length) await store.remove(remaining);
      await state.write(serializeRecord(next));
      return report;
    },
  };
}
