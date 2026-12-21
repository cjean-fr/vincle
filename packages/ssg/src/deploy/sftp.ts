import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { DeployTarget } from "./types.js";

import { failure } from "../errors.js";
import { fileTarget } from "./file-target.js";

export interface SftpOptions {
  /** Host name, or a `Host` alias from `~/.ssh/config`. */
  host: string;
  /** Existing directory of the server that receives the site. */
  path: string;
  user?: string;
  port?: number;
  /** Private key file; by default OpenSSH uses its configuration and the agent. */
  identityFile?: string;
}

/**
 * Deploy over SSH with the system's `sftp` command, so keys, the agent, known
 * hosts and `~/.ssh/config` apply as in a terminal. It never prompts.
 */
export function sftp(options: SftpOptions): DeployTarget {
  const destination = options.user ? `${options.user}@${options.host}` : options.host;
  return sftpTarget(`sftp://${destination}/${options.path.replace(/^\//, "")}`, options.path, [
    ...(options.port === undefined ? [] : ["-P", String(options.port)]),
    ...(options.identityFile === undefined ? [] : ["-i", options.identityFile]),
    "--",
    destination,
  ]);
}

/** Commands are lines: quotes and backslashes are escaped, and a newline cannot be. */
function quote(value: string): string {
  if (/[\n\r\0]/.test(value))
    throw failure(`This name cannot be sent over SFTP: ${JSON.stringify(value)}`, {
      reason: "DEPLOY_FAILED",
      hint: "Rename the file without line breaks.",
      context: { file: value },
    });
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/** Every directory above the given files, parents first. */
function directoriesOf(files: readonly string[]): string[] {
  const found = new Set<string>();
  for (const file of files)
    for (let parent = path.posix.dirname(file); parent !== "."; parent = path.posix.dirname(parent))
      found.add(parent);
  return [...found].toSorted();
}

const missing = /not found|No such file/i;

/** Internal: `connection` selects the server, or a local one in tests. */
export function sftpTarget(
  name: string,
  directory: string,
  connection: readonly string[],
): DeployTarget {
  /** Run a batch in the site's directory; a leading `-` lets a command fail. */
  const run = async (commands: readonly string[]): Promise<string> => {
    const child = spawn("sftp", ["-b", "-", "-o", "BatchMode=yes", ...connection], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (errors += chunk));
    // The command may exit before reading the batch: its exit code tells why.
    child.stdin.on("error", () => {});
    child.stdin.end([`cd ${quote(directory)}`, ...commands, ""].join("\n"));
    const status = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw failure("The sftp command is not installed.", {
        reason: "DEPLOY_FAILED",
        hint: "Install the OpenSSH client on the machine that runs ssg deploy.",
        context: { target: name },
      });
    });
    if (status !== 0)
      throw failure(`sftp stopped: ${errors.trim().split(/\s*\n/).slice(-3).join("; ")}`, {
        reason: "DEPLOY_FAILED",
        hint: `Check that sftp connects without a prompt, and that ${directory} exists and is writable there.`,
        context: { target: name, status: status ?? "interrupted" },
      });
    return errors;
  };
  const refuse = (errors: string) => {
    const line = errors.split("\n").find((text) => text.trim() && !missing.test(text));
    if (line)
      throw failure(`sftp: ${line.trim()}`, {
        reason: "DEPLOY_FAILED",
        hint: `Check the permissions of ${directory} on the server.`,
        context: { target: name },
      });
  };
  const withTemporary = async <T>(use: (temporary: string) => Promise<T>): Promise<T> => {
    const temporary = await mkdtemp(path.join(tmpdir(), "vincle-sftp-"));
    try {
      return await use(temporary);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  };
  return fileTarget({
    name,
    read: (file) =>
      withTemporary(async (temporary) => {
        const local = path.join(temporary, "file");
        const errors = await run([`-get ${quote(file)} ${quote(local)}`]);
        try {
          return await readFile(local);
        } catch {
          // Only a missing file means a first deployment.
          if (!missing.test(errors)) refuse(errors || "the file could not be read");
          return undefined;
        }
      }),
    write: (files) =>
      withTemporary(async (temporary) => {
        const commands = directoriesOf(files.map((file) => file.path)).map(
          (parent) => `-mkdir ${quote(parent)}`,
        );
        for (const [index, file] of files.entries()) {
          let { source } = file;
          if (!source) {
            source = path.join(temporary, String(index));
            await writeFile(source, await file.read(), { mode: 0o644 });
          }
          const upload = quote(`${file.path}.vincle-tmp`);
          commands.push(`put ${quote(source)} ${upload}`, `rename ${upload} ${quote(file.path)}`);
        }
        await run(commands);
      }),
    async remove(files) {
      refuse(await run(files.map((file) => `-rm ${quote(file)}`)));
      const parents = directoriesOf(files).toReversed();
      // A directory that still holds files refuses to be removed.
      if (parents.length) await run(parents.map((parent) => `-rmdir ${quote(parent)}`));
    },
  });
}
