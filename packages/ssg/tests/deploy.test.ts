import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { directory, fileTarget, type DeployTarget, type FileStore } from "../src/deploy.js";
import { runDeploy } from "../src/deploy/run.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const RECORD = ".vincle-deploy.json";

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "vincle-deploy-"));
  roots.push(root);
  const out = path.join(root, "dist");
  const remote = path.join(root, "remote");
  await mkdir(remote);
  /** Replace the generated site. */
  const generate = async (files: Record<string, string>) => {
    await rm(out, { recursive: true, force: true });
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(out, name)), { recursive: true });
      await writeFile(path.join(out, name), content);
    }
  };
  const published = async () =>
    (await readdir(remote, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name !== RECORD)
      .map((entry) => path.relative(remote, path.join(entry.parentPath, entry.name)))
      .toSorted();
  const deploy = (options = {}, target: DeployTarget = directory({ path: remote })) =>
    runDeploy(target, out, { dryRun: false, force: false, ...options });
  return { root, out, remote, generate, published, deploy };
}

test("only differences are sent, and files the site does not own are kept", async () => {
  const { remote, generate, published, deploy } = await workspace();
  await writeFile(path.join(remote, "foreign.txt"), "someone else's");
  await generate({ "index.html": "one", "a/index.html": "a", "assets/x.css": "x" });
  expect(await deploy({ dryRun: true })).toMatchObject({ unchanged: 0, removed: [] });
  expect(await published()).toEqual(["foreign.txt"]);

  expect((await deploy()).uploaded).toEqual(["a/index.html", "assets/x.css", "index.html"]);
  expect(await deploy()).toEqual({ uploaded: [], removed: [], unchanged: 3 });
  expect((await deploy({ force: true })).uploaded).toHaveLength(3);

  await generate({ "index.html": "two", "assets/x.css": "x" });
  expect(await deploy()).toEqual({
    uploaded: ["index.html"],
    removed: ["a/index.html"],
    unchanged: 1,
  });
  expect(await published()).toEqual(["assets/x.css", "foreign.txt", "index.html"]);
  expect(await readdir(remote)).not.toContain("a");
  expect(await readFile(path.join(remote, "index.html"), "utf8")).toBe("two");
});

test("a path can turn from a file into a directory and back", async () => {
  const { generate, published, deploy } = await workspace();
  await generate({ guide: "file" });
  await deploy();
  await generate({ "guide/index.html": "page" });
  await deploy();
  expect(await published()).toEqual(["guide/index.html"]);
  await generate({ guide: "file" });
  await deploy();
  expect(await published()).toEqual(["guide"]);
});

test("an interrupted deployment is completed, even when the site returns to its previous state", async () => {
  const { out, generate, published, deploy } = await workspace();
  const stored = new Map<string, Uint8Array>();
  let failing = "";
  const store: FileStore = {
    name: "memory",
    read: (name) => stored.get(name),
    async write(files) {
      for (const file of files) {
        if (file.path === failing) throw new Error("connection lost");
        stored.set(file.path, await file.read());
      }
    },
    remove(names) {
      for (const name of names) {
        if (name === failing) throw new Error("connection lost");
        stored.delete(name);
      }
    },
  };
  const target = fileTarget(store);
  const content = () =>
    Object.fromEntries(
      [...stored]
        .filter(([name]) => name !== RECORD)
        .map(([name, bytes]) => [name, new TextDecoder().decode(bytes)]),
    );
  const first = { "a.css": "old", "gone.txt": "old", "index.html": "old", "z.txt": "old" };
  await generate(first);
  await deploy({}, target);

  await generate({ "a.css": "new", "index.html": "new" });
  failing = "index.html";
  await expect(deploy({}, target)).rejects.toMatchObject({ reason: "DEPLOY_FAILED" });
  failing = "z.txt";
  await expect(deploy({}, target)).rejects.toThrow("connection lost");
  failing = "";
  await generate(first);
  await deploy({}, target);
  expect(content()).toEqual(first);
  expect(await published()).toEqual([]);

  await rm(out, { recursive: true });
  await expect(deploy({}, target)).rejects.toThrow("Run ssg generate first");
  expect(content()).toEqual(first);
});

test("remote data cannot direct a deletion or a write outside the target", async () => {
  const { root, remote, generate, deploy } = await workspace();
  await writeFile(path.join(root, "secret.txt"), "keep");
  await generate({ "index.html": "page" });
  await writeFile(
    path.join(remote, RECORD),
    JSON.stringify({ version: 1, files: { "../secret.txt": "x" } }),
  );
  await expect(deploy()).rejects.toMatchObject({ reason: "DEPLOY_FAILED" });
  await rm(path.join(remote, RECORD));

  await mkdir(path.join(root, "elsewhere"));
  await symlink(path.join(root, "elsewhere"), path.join(remote, "assets"));
  await generate({ "assets/x.css": "x" });
  await expect(deploy()).rejects.toThrow("Not a real directory");
  expect(await readdir(path.join(root, "elsewhere"))).toEqual([]);
  expect(await readFile(path.join(root, "secret.txt"), "utf8")).toBe("keep");
});

test("the deployment directory must exist and stay apart from the site", async () => {
  const { root, out, generate, deploy } = await workspace();
  await generate({ "index.html": "page" });
  const to = (name: string) => deploy({}, directory({ path: name }));
  await expect(to(path.join(root, "missing"))).rejects.toThrow("does not exist");
  await expect(to(out)).rejects.toThrow("must not contain one another");
  await expect(to(root)).rejects.toThrow("must not contain one another");
});
