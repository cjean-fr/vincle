import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { incrementalState, s3 } from "../src/deploy.js";
import { request } from "../src/deploy/http.js";
import { runDeploy } from "../src/deploy/run.js";
import { sftpTarget } from "../src/deploy/sftp.js";
import { encodeKey, signedHeaders } from "../src/deploy/sigv4.js";

const environment = { ...process.env };
let out: string;
beforeEach(async () => {
  out = await mkdtemp(path.join(tmpdir(), "vincle-s3-"));
  process.env["AWS_ACCESS_KEY_ID"] = "AKIDEXAMPLE";
  process.env["AWS_SECRET_ACCESS_KEY"] = "example-secret";
  delete process.env["AWS_SESSION_TOKEN"];
});
afterEach(async () => {
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"])
    if (environment[name] === undefined) delete process.env[name];
    else process.env[name] = environment[name];
  await rm(out, { recursive: true, force: true });
});

// Published in the Amazon S3 API reference, "Authenticating Requests (AWS Signature Version 4)".
test("signatures match the examples published by AWS", () => {
  const credentials = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  };
  const shared = { region: "us-east-1", date: new Date("2013-05-24T00:00:00Z") };
  const host = "https://examplebucket.s3.amazonaws.com";
  const get = signedHeaders(
    { ...shared, method: "GET", url: new URL(`${host}/test.txt`), headers: { range: "bytes=0-9" } },
    credentials,
  );
  expect(get["authorization"]).toEndWith(
    "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
  const put = signedHeaders(
    {
      ...shared,
      method: "PUT",
      url: new URL(`${host}/${encodeKey("test$file.text")}`),
      headers: {
        date: "Fri, 24 May 2013 00:00:00 GMT",
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      },
      body: new TextEncoder().encode("Welcome to Amazon S3."),
    },
    credentials,
  );
  expect(put["authorization"]).toEndWith(
    "Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
  );
});

test("objects carry their headers, and a header change sends them again", async () => {
  const objects = new Map<string, { body: string; type: string | null; cache: string | null }>();
  using server = Bun.serve({
    port: 0,
    async fetch(incoming) {
      const key = new URL(incoming.url).pathname;
      if (!incoming.headers.get("authorization")?.includes("AKIDEXAMPLE/"))
        return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      if (incoming.method === "GET") {
        const object = objects.get(key);
        return object
          ? new Response(object.body)
          : new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      }
      if (incoming.method === "DELETE") objects.delete(key);
      else
        objects.set(key, {
          body: await incoming.text(),
          type: incoming.headers.get("content-type"),
          cache: incoming.headers.get("cache-control"),
        });
      return new Response(null, { status: incoming.method === "DELETE" ? 204 : 200 });
    },
  });
  const storage = { region: "auto", endpoint: server.url.origin };
  const deploy = (cache?: string, stateBucket = "private") =>
    runDeploy(
      s3({
        bucket: "site",
        ...storage,
        prefix: "docs",
        cacheControl: (file) => (file.endsWith(".css") ? cache : undefined),
      }),
      out,
      {
        dryRun: false,
        force: false,
        incrementalState: incrementalState.s3({
          ...storage,
          bucket: stateBucket,
          key: "docs/deploy.json",
        }),
      },
    );
  await writeFile(path.join(out, "index.html"), "page");
  await writeFile(path.join(out, "é (1)'s.css"), "css");
  await expect(deploy(undefined, "site")).rejects.toThrow("must use different S3 buckets");
  expect(objects.size).toBe(0);
  expect((await deploy()).uploaded).toHaveLength(2);
  expect(objects.get("/site/docs/index.html")).toEqual({
    body: "page",
    type: "text/html; charset=utf-8",
    cache: null,
  });
  expect(objects.has("/site/docs/%C3%A9%20%281%29%27s.css")).toBe(true);
  expect((await deploy()).unchanged).toBe(2);
  expect((await deploy("max-age=60")).uploaded).toEqual(["é (1)'s.css"]);
  await rm(path.join(out, "é (1)'s.css"));
  expect((await deploy()).removed).toEqual(["é (1)'s.css"]);
  expect([...objects.keys()].toSorted()).toEqual([
    "/private/docs/deploy.json",
    "/site/docs/index.html",
  ]);

  process.env["AWS_ACCESS_KEY_ID"] = "OTHER";
  await expect(deploy()).rejects.toThrow("AccessDenied");
  delete process.env["AWS_SECRET_ACCESS_KEY"];
  await expect(deploy()).rejects.toThrow("AWS_SECRET_ACCESS_KEY is not set");
});

test("busy services are retried, refusals are not", async () => {
  const pauses: number[] = [];
  const answer = (...statuses: number[]) =>
    request(
      () => {
        const status = statuses.shift();
        return status
          ? Promise.resolve(new Response(null, { status }))
          : Promise.reject(new Error("offline"));
      },
      async (milliseconds) => void pauses.push(milliseconds),
    );
  expect((await answer(503, 429, 200)).status).toBe(200);
  expect(pauses).toHaveLength(2);
  expect((await answer(403, 200)).status).toBe(403);
  expect((await answer(500, 500, 500, 500, 200)).status).toBe(500);
  await expect(answer()).rejects.toThrow("offline");
});

const sftpServer = [
  "/usr/lib/openssh/sftp-server",
  "/usr/lib/ssh/sftp-server",
  "/usr/libexec/openssh/sftp-server",
  "/usr/libexec/sftp-server",
].find((file) => existsSync(file));

test.skipIf(!sftpServer || !Bun.which("sftp"))(
  "uses SFTP for the site and S3 only for its private record",
  async () => {
    const files = path.join(out, "output");
    const remote = path.join(out, "remote");
    await mkdir(files);
    await mkdir(remote);
    await writeFile(path.join(files, "index.html"), "page");
    let record: string | undefined;
    const writes: string[] = [];
    using server = Bun.serve({
      port: 0,
      async fetch(incoming) {
        const key = new URL(incoming.url).pathname;
        if (key !== "/state/site/deploy.json") return new Response(null, { status: 403 });
        if (incoming.method === "GET") return new Response(record, { status: record ? 200 : 404 });
        writes.push(key);
        record = await incoming.text();
        return new Response(null, { status: 200 });
      },
    });
    const target = sftpTarget("sftp://test", remote, ["-D", sftpServer!]);
    const state = incrementalState.s3({
      bucket: "state",
      region: "auto",
      endpoint: server.url.origin,
      key: "site/deploy.json",
    });
    const deploy = (dryRun: boolean) =>
      runDeploy(target, files, { dryRun, force: false, incrementalState: state });
    expect((await deploy(true)).uploaded).toEqual(["index.html"]);
    expect(writes).toEqual([]);
    expect(await readdir(remote)).toEqual([]);
    expect((await deploy(false)).uploaded).toEqual(["index.html"]);
    expect((await deploy(false)).unchanged).toBe(1);
    expect(writes).toEqual(["/state/site/deploy.json", "/state/site/deploy.json"]);
    expect(await readdir(remote)).toEqual(["index.html"]);
  },
);
