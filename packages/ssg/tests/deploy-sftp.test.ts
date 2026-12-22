import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { incrementalState } from "../src/deploy.js";
import { runDeploy } from "../src/deploy/run.js";
import { sftpTarget } from "../src/deploy/sftp.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// `sftp -D` talks to a local server process: the real protocol, without SSH.
const server = [
  "/usr/lib/openssh/sftp-server",
  "/usr/lib/ssh/sftp-server",
  "/usr/libexec/openssh/sftp-server",
  "/usr/libexec/sftp-server",
].find((file) => existsSync(file));

test.skipIf(!server || !Bun.which("sftp"))(
  "sftp replaces, removes and keeps files, whatever their names",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "vincle-sftp-test-"));
    roots.push(root);
    const out = path.join(root, "dist");
    const remote = path.join(root, "my remote");
    await mkdir(path.join(out, "a/b"), { recursive: true });
    await mkdir(remote);
    await writeFile(path.join(remote, "foreign.txt"), "keep");
    const odd = "a/b/[id] é'\"s *.html";
    await writeFile(path.join(out, odd), "odd");
    await writeFile(path.join(out, "a/b/plain.html"), "plain");
    await writeFile(path.join(out, "index.html"), "one");
    const target = (directory: string) => sftpTarget("sftp://test", directory, ["-D", server!]);
    const state = incrementalState.file({ path: path.join(root, "state.json") });
    const deploy = (directory = remote) =>
      runDeploy(target(directory), out, { dryRun: false, force: false, incrementalState: state });

    expect((await deploy()).uploaded).toHaveLength(3);
    expect(await readFile(path.join(remote, odd), "utf8")).toBe("odd");
    expect((await deploy()).unchanged).toBe(3);

    await writeFile(path.join(out, "index.html"), "two");
    await rm(path.join(out, "a"), { recursive: true });
    // Already gone from the server: removing it again is not an error.
    await rm(path.join(remote, "a/b/plain.html"));
    expect(await deploy()).toMatchObject({ uploaded: ["index.html"], unchanged: 0 });
    expect((await readdir(remote)).toSorted()).toEqual(["foreign.txt", "index.html"]);
    expect(await readFile(path.join(remote, "index.html"), "utf8")).toBe("two");
    await expect(deploy(path.join(root, "missing"))).rejects.toMatchObject({
      reason: "DEPLOY_FAILED",
    });
  },
);
