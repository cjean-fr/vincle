import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { netlifyTarget } from "../src/deploy/netlify.js";
import { runDeploy } from "../src/deploy/run.js";

const token = process.env["NETLIFY_AUTH_TOKEN"];
let out: string;
beforeEach(async () => {
  out = await mkdtemp(path.join(tmpdir(), "vincle-netlify-"));
  process.env["NETLIFY_AUTH_TOKEN"] = "test-token";
});
afterEach(async () => {
  if (token === undefined) delete process.env["NETLIFY_AUTH_TOKEN"];
  else process.env["NETLIFY_AUTH_TOKEN"] = token;
  await rm(out, { recursive: true, force: true });
});

const sha1 = (content: string) => createHash("sha1").update(content).digest("hex");

/** Follows the documented digest flow: preparing, then the missing digests, then ready. */
function service() {
  const contents = new Set<string>();
  const uploads: string[] = [];
  let published: Record<string, string> = {};
  let deploy = { files: {} as Record<string, string>, polls: 0, rejected: false };
  const state = { reject: false };
  const missing = () =>
    [...new Set(Object.values(deploy.files))].filter((sha) => !contents.has(sha));
  const server = Bun.serve({
    port: 0,
    async fetch(incoming) {
      const url = new URL(incoming.url);
      if (incoming.headers.get("authorization") !== "Bearer test-token")
        return new Response(null, { status: 401 });
      const route = `${incoming.method} ${url.pathname}`;
      if (route === "GET /sites/site/files") {
        if (!Object.keys(published).length) return new Response(null, { status: 404 });
        // One file per page, to follow the pagination.
        const files = Object.entries(published).map(([name, sha]) => ({ path: name, sha }));
        const page = Number(url.searchParams.get("page"));
        const link = page < files.length ? `<${url.origin}/next>; rel="next"` : "";
        return Response.json(files.slice(page - 1, page), { headers: { link } });
      }
      if (route === "POST /sites/site/deploys") {
        const { files } = (await incoming.json()) as { files: Record<string, string> };
        deploy = { files, polls: 0, rejected: state.reject };
        return Response.json({ id: "d1", state: "preparing" });
      }
      if (route === "GET /sites/site/deploys/d1") {
        if (deploy.rejected)
          return Response.json({ id: "d1", state: "error", error_message: "bad" });
        if (deploy.polls++ === 0) return Response.json({ id: "d1", state: "preparing" });
        const required = missing();
        if (required.length) return Response.json({ id: "d1", state: "prepared", required });
        published = deploy.files;
        return Response.json({ id: "d1", state: "ready", required: [] });
      }
      if (route.startsWith("PUT /deploys/d1/files/")) {
        uploads.push(decodeURIComponent(url.pathname.slice("/deploys/d1/files/".length)));
        contents.add(sha1(await incoming.text()));
        return Response.json({});
      }
      return new Response(null, { status: 404 });
    },
  });
  return { server, uploads, state, published: () => published };
}

test("netlify receives each missing content once and publishes the exact site", async () => {
  const { server, uploads, state, published } = service();
  try {
    const target = netlifyTarget({ siteId: "site" }, { api: server.url.origin, interval: 1 });
    const deploy = (dryRun = false) => runDeploy(target, out, { dryRun, force: false });
    await writeFile(path.join(out, "index.html"), "home");
    await writeFile(path.join(out, "é copy.txt"), "same");
    await writeFile(path.join(out, "other.txt"), "same");
    expect((await deploy(true)).uploaded).toHaveLength(3);
    expect(uploads).toEqual([]);
    expect((await deploy()).uploaded).toHaveLength(3);
    expect(uploads).toHaveLength(2);
    expect(await deploy()).toEqual({ uploaded: [], removed: [], unchanged: 3 });

    await rm(path.join(out, "other.txt"));
    await writeFile(path.join(out, "index.html"), "changed");
    expect(await deploy()).toEqual({
      uploaded: ["index.html"],
      removed: ["other.txt"],
      unchanged: 1,
    });
    expect(published()).toEqual({ "/index.html": sha1("changed"), "/é copy.txt": sha1("same") });

    state.reject = true;
    await writeFile(path.join(out, "index.html"), "refused");
    await expect(deploy()).rejects.toThrow("Netlify refused the deploy: bad");
    process.env["NETLIFY_AUTH_TOKEN"] = "wrong-token";
    const failed = await deploy().catch((error: unknown) => error as Error);
    expect(String(failed)).toContain("HTTP 401");
    expect(JSON.stringify(failed)).not.toContain("wrong-token");
  } finally {
    await server.stop(true);
  }
});
