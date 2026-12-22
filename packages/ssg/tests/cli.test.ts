import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, readdir, rm, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

const roots: string[] = [];
const bin = path.resolve(import.meta.dirname, "../bin.js");
async function fixture() {
  const root = await mkdtemp(path.join(import.meta.dirname, "../.ssg-cli-test-"));
  roots.push(root);
  // Without its own manifest, the site depends on the workspace packages, where other tests write.
  await writeFile(path.join(root, "package.json"), '{"type":"module"}');
  await mkdir(path.join(root, "node_modules/@vincle"), { recursive: true });
  await symlink(path.join(import.meta.dirname, ".."), path.join(root, "node_modules/@vincle/ssg"));
  await mkdir(path.join(root, "src"));
  await writeFile(
    path.join(root, "src/index.ts"),
    'export default "<html><head></head><body>CLI first</body></html>";',
  );
  await writeFile(
    path.join(root, "ssg.config.ts"),
    'import {defineConfig} from "@vincle/ssg"; export default defineConfig(({mode})=>({site:"https://example.test",assets:false,dev:{vite:{server:{host:"127.0.0.1",port:0,watch:{usePolling:true,interval:50}}}}}));',
  );
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function command(args: string[], cwd: string) {
  const child = Bun.spawn([process.execPath, bin, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("compiled CLI builds TypeScript configuration and diagnoses bad commands/configs", async () => {
  const root = await fixture();
  expect((await command(["--help"], root)).stdout).toContain("ssg <dev|generate|deploy>");
  const result = await command(["generate"], root);
  expect(result.code).toBe(0);
  expect(result.stdout).toMatch(/^1 page generated in \d+(?: ms|\.\d\d s)$/m);
  expect(await readFile(path.join(root, "dist/index.html"), "utf8")).toContain("CLI first");
  expect((await command(["generate"], root)).stdout).toMatch(
    /^1 page generated in .+ \(1 reused\)$/m,
  );
  expect((await command(["generate", "--no-incremental"], root)).stdout).not.toContain("reused");
  expect(await readFile(path.join(root, "dist/sitemap.xml"), "utf8")).toContain(
    "https://example.test/",
  );
  expect((await command(["unknown"], root)).code).toBe(1);
  expect((await command(["dev", "--port", "abc"], root)).stderr).toContain("--port must be");
  const missing = await command(["generate", "--config", "missing.ts"], root);
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("INVALID_CONFIG");
});
test("compiled CLI deploys the generated site to the configured target", async () => {
  const root = await fixture();
  expect((await command(["deploy"], root)).stderr).toContain("No deployment target");
  await writeFile(
    path.join(root, "ssg.config.ts"),
    'import {directory} from "@vincle/ssg/deploy"; export default {assets:false, deploy: directory({path: "www"})};',
  );
  await mkdir(path.join(root, "www"));
  expect((await command(["deploy"], root)).stderr).toContain("Run ssg generate first");
  await command(["generate"], root);
  expect((await command(["deploy", "--dry-run"], root)).stdout).toContain("+ index.html\nDry run");
  expect(await readdir(path.join(root, "www"))).toEqual([]);
  expect((await command(["deploy"], root)).stdout).toMatch(/^www: 1 uploaded, 0 removed, 0 unch/m);
  expect(await readFile(path.join(root, "www/index.html"), "utf8")).toContain("CLI first");
  expect(await readdir(path.join(root, "www"))).toEqual(["index.html"]);
  expect((await command(["deploy"], root)).stdout).toMatch(/^www: 1 uploaded, 0 removed, 0 unch/m);
  await writeFile(
    path.join(root, "ssg.config.ts"),
    'import {defineConfig} from "@vincle/ssg"; import {directory, incrementalState} from "@vincle/ssg/deploy"; export default defineConfig({assets:false, deploy: directory({path:"www"}), incrementalState: incrementalState.file({path:"private/state.json"})});',
  );
  const privateDir = path.join(root, "private");
  await mkdir(privateDir);
  expect((await command(["deploy", "--dry-run"], root)).stdout).toContain("+ index.html\nDry run");
  expect(await readdir(privateDir)).toEqual([]);
  expect((await command(["deploy"], root)).stdout).toMatch(/^www: 1 uploaded, 0 removed, 0 unch/m);
  expect((await command(["deploy"], root)).stdout).toMatch(/^www: 0 uploaded, 0 removed, 1 unch/m);
  expect(await readdir(privateDir)).toEqual(["state.json"]);
  expect(await readdir(path.join(root, "www"))).toEqual(["index.html"]);
  expect((await command(["generate", "--force"], root)).stderr).toContain("only to ssg deploy");
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  test(`CLI dev watches sources and removes temporary output on ${signal}`, async () => {
    const root = await fixture();
    const temporary = await mkdtemp(path.join(tmpdir(), "ssg-cli-temp-"));
    roots.push(temporary);
    const before = (await readdir(temporary)).filter((name) => name.startsWith("vincle-dev-"));
    const child = spawn(process.execPath, [bin, "dev"], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: temporary },
    });
    const exited = once(child, "exit");
    let output = "";
    let incoming = Promise.withResolvers<void>();
    const receive = (chunk: Buffer) => {
      output += chunk.toString();
      incoming.resolve();
    };
    child.stdout.on("data", receive);
    child.stderr.on("data", receive);
    const stopped = exited.then(() => {
      throw new Error(output || "CLI dev exited early");
    });
    // A normal shutdown after the waits should not report an unhandled rejection.
    void stopped.catch(() => {});
    async function waitForOutput(pattern: RegExp, from = 0) {
      while (!pattern.test(stripVTControlCharacters(output.slice(from)))) {
        await Promise.race([incoming.promise, stopped]);
        incoming = Promise.withResolvers<void>();
      }
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const watchdog = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("CLI dev startup timed out")), 10000);
      });
      const localUrl = /Local:\s+(http:\/\/(?:localhost|127\.0\.0\.1):\d+\/)/;
      await Promise.race([waitForOutput(localUrl), watchdog]);
      clearTimeout(timeout);
      const url = stripVTControlCharacters(output).match(localUrl)?.[1];
      expect(url).toBeDefined();
      expect(await (await fetch(url!)).text()).toContain("CLI first");
      let after = output.length;
      await writeFile(
        path.join(root, "src/index.ts"),
        'export default "<html><body>CLI changed</body></html>";',
      );
      let html: string;
      do {
        await waitForOutput(/\[vincle\/ssg\] 1 page generated/, after);
        after = output.length;
        html = await (await fetch(url!)).text();
      } while (!html.includes("CLI changed"));
      expect(html).toContain("CLI changed");
      child.kill(signal);
      await exited;
      expect((await readdir(root)).some((name) => name.startsWith(".vincle-"))).toBe(false);
      expect(
        (await readdir(temporary)).filter((name) => name.startsWith("vincle-dev-")).toSorted(),
      ).toEqual(before.toSorted());
      expect(output).not.toMatch(/page reload .*vincle-dev-/);
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await exited;
      }
    }
  }, 15000);

test("compiled CLI prints only the build summary", async () => {
  const root = await fixture();
  const result = await command(["generate"], root);
  expect(result.code).toBe(0);
  expect(result.stdout.trim()).toMatch(/^1 page generated in \d+(?: ms|\.\d\d s)$/);
});

test("compiled CLI keeps ssg build as a deprecated alias of ssg generate", async () => {
  const root = await fixture();
  const result = await command(["build"], root);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain('"ssg build" is deprecated');
  expect(result.stdout.trim()).toMatch(/^1 page generated in \d+(?: ms|\.\d\d s)$/);
});
