import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { build, buildIncremental } from "../src/build.js";
import { loadSsgConfig } from "../src/cli.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function site(files: Record<string, string>) {
  const root = await mkdtemp(path.join(import.meta.dirname, "../.ssg-incremental-test-"));
  roots.push(root);
  let written = 0;
  const put = async (name: string, content: string | null) => {
    const file = path.join(root, name);
    if (content === null) return rm(file, { recursive: true });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    written = Math.ceil((await stat(file)).ctimeMs);
  };
  // Without its own manifest, the site depends on the workspace packages, where other tests write.
  await put("package.json", '{"type":"module"}');
  await mkdir(path.join(root, "node_modules/@vincle"), { recursive: true });
  await symlink(path.join(import.meta.dirname, ".."), path.join(root, "node_modules/@vincle/ssg"));
  for (const [name, content] of Object.entries(files)) await put(name, content);

  const configuration = async () => {
    const dependencies = new Set<string>();
    const env = { command: "generate", mode: "production" } as const;
    const options = await loadSsgConfig(root, env, undefined, dependencies);
    return { options: { ...options, root }, files: [...dependencies], mode: env.mode };
  };
  const snapshot = async (out: string) => {
    const directory = path.join(root, out);
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    const contents = await Promise.all(
      entries
        .filter((entry) => entry.isFile())
        .map(async (entry) => {
          const file = path.join(entry.parentPath, entry.name);
          return [path.relative(directory, file), await readFile(file, "latin1")] as const;
        }),
    );
    return Object.fromEntries(contents.toSorted(([a], [b]) => (a < b ? -1 : 1)));
  };
  /** Build incrementally, prove the result equals a full build, and count the reused pages. */
  const generate = async () => {
    // A file written in the millisecond the build starts counts as changed during the build.
    while (Date.now() <= written) await new Promise(setImmediate);
    const { options, ...config } = await configuration();
    const { reused } = await buildIncremental(options, config);
    const incremental = await snapshot("dist");
    await build({ ...options, out: "full" });
    expect(incremental).toEqual(await snapshot("full"));
    return { reused, files: incremental };
  };
  return { root, put, generate };
}

const layout = (name: string) =>
  `export default ({children, meta}) => <html><head></head><body data-layout="${name}" title={meta.title}>{children}</body></html>;`;

test("an incremental build equals a full build after every kind of change", async () => {
  const { put, generate } = await site({
    "src/_layout.tsx": layout("root"),
    "src/_shared.ts": 'export const shared = "one";',
    "src/_data.json": '{"text":"data one"}',
    "src/index.tsx": `import {shared} from "./_shared"; export const meta = {title: "Home"}; export default () => <p>{shared}</p>;`,
    "src/data.tsx": `import {readFile} from "node:fs/promises"; export const meta = {title: "Data", incremental: true}; export default async (ctx) => { ctx.watch("./_data.json"); return <p>{JSON.parse(await readFile(new URL("./_data.json", import.meta.url), "utf8")).text}</p>; };`,
    "src/guide/a.md": "# A",
    "src/guide/b.mdx": "# B {1 + 1}",
    "_suffix.ts": 'export default "!";',
    "ssg.config.ts": `import suffix from "./_suffix"; export default { site: "https://example.test", plugins: [{ name: "suffix", incremental: true, transform: (output) => output.path.endsWith(".html") ? { ...output, content: output.content + suffix } : output }, { name: "catalog", async publish(site) { await site.emit({ path: "catalog.json", content: JSON.stringify(await Promise.all(site.outputs.map(async (page) => [page.url, page.meta.title, (await page.read()).length]))) }); } }] };`,
  });
  const pages = 4;
  expect((await generate()).reused).toBe(0);
  expect((await generate()).reused).toBe(pages);

  await put("src/guide/a.md", "---\ntitle: New title\n---\n\n# A changed");
  expect((await generate()).reused).toBe(pages - 1);
  await put("src/_shared.ts", 'export const shared = "two";');
  expect((await generate()).reused).toBe(pages - 1);
  await put("src/_data.json", '{"text":"data two"}');
  expect((await generate()).reused).toBe(pages - 1);

  await put("src/guide/_layout.tsx", layout("guide"));
  const nested = await generate();
  expect(nested.reused).toBe(pages - 2);
  expect(nested.files["guide/a/index.html"]).toContain('data-layout="guide"');
  await put("src/guide/_layout.tsx", null);
  expect((await generate()).reused).toBe(pages - 2);
  await put("src/_layout.tsx", layout("changed"));
  expect((await generate()).reused).toBe(0);

  await put("_suffix.ts", 'export default "?";');
  expect((await generate()).reused).toBe(0);
  await put("src/guide/a.md", null);
  const removed = await generate();
  expect(removed.reused).toBe(pages - 1);
  expect(removed.files["guide/a/index.html"]).toBeUndefined();
}, 60_000);

test("client assets, Vite settings and the lockfile invalidate every page", async () => {
  const { put, generate } = await site({
    "src/_client/main.ts": 'console.log("one");',
    "src/pages/index.tsx": `import {Asset} from "@vincle/vite-plugin"; export default () => <html><head><Asset entry="src/_client/main.ts" /></head><body>{__VALUE__}</body></html>;`,
    "vite.config.ts": 'export default { logLevel: "silent", define: { __VALUE__: "1" } };',
    "package-lock.json": '{"lockfileVersion":3}',
  });
  await generate();
  expect((await generate()).reused).toBe(1);
  await put("src/_client/main.ts", 'console.log("two");');
  expect((await generate()).reused).toBe(0);
  await put("vite.config.ts", 'export default { logLevel: "silent", define: { __VALUE__: "2" } };');
  expect((await generate()).reused).toBe(0);
  await put("package-lock.json", '{"lockfileVersion":4}');
  expect((await generate()).reused).toBe(0);
  expect((await generate()).reused).toBe(1);
}, 60_000);

test("a changed module resolution invalidates the pages, wherever it is configured", async () => {
  const paths = (target: string) =>
    JSON.stringify({ compilerOptions: { paths: { "@shared/*": [target] } } });
  const { put, generate } = await site({
    "one/title.ts": 'export const title = "one";',
    "two/title.ts": 'export const title = "two";',
    "src/pages/index.tsx": `import {title} from "@shared/title"; export default () => <p>{title}</p>;`,
    "src/pages/import.tsx": `import {title} from "#shared/title"; export default () => <p>{title}</p>;`,
    "package.json": '{"type":"module","imports":{"#shared/*":"./one/*.ts"}}',
    "config/aliases.json": paths("../one/*"),
    "config/base.json": '{"extends":"./aliases.json"}',
    "tsconfig.json": '{"extends":"./config/base.json"}',
    "bun.lock": "{}",
  });
  const changed = async (name: string, content: string, page: string, title: string) => {
    expect((await generate()).reused).toBe(2);
    await put(name, content);
    const { files } = await generate();
    expect(files[page]).toBe(`<p>${title}</p>`);
  };
  await generate();
  await changed("config/aliases.json", paths("../two/*"), "index.html", "two");
  // The merged options count, not the text of the files.
  await put(
    "config/base.json",
    '{"extends":"./aliases.json","compilerOptions":{"strict":true}} //',
  );
  expect((await generate()).reused).toBe(2);
  await changed("tsconfig.json", paths("./one/*"), "index.html", "one");
  await changed("src/tsconfig.json", paths("../two/*"), "index.html", "two");
  const manifest = '{"type":"module","imports":{"#shared/*":"./two/*.ts"}}';
  await changed("package.json", manifest, "import/index.html", "two");
}, 60_000);

test("a page listing the others is rendered on every build, without declaring anything", async () => {
  const { put, generate } = await site({
    "src/pages/blog/first.md": "---\ntitle: First\n---\n\nHello.",
    "src/pages/blog/_posts.ts": `import {discoverPages} from "@vincle/ssg"; export const posts = async (src) => (await discoverPages({src})).filter((page) => page.source.route.startsWith("/blog/")).map((page) => page.meta.title);`,
    "src/pages/blog/index.tsx": `import {posts} from "./_posts"; export default async ({src}) => <ul>{(await posts(src)).map((title) => <li>{title}</li>)}</ul>;`,
    "src/pages/feed.xml.ts": `import {posts} from "./blog/_posts"; export default async ({src}) => (await posts(src)).join();`,
    "src/pages/glob.tsx": `const pages = import.meta.glob("./blog/*.md", {query: "?raw", import: "default", eager: true}); export default () => <p>{Object.keys(pages).join()}</p>;`,
    "src/pages/sample.mdx":
      'Text {1 + 1}\n\n```ts\nimport fs from "node:fs";\nawait fetch(new Date());\n```',
    "src/pages/clock.mdx": "export const year = () => typeof Date.now()\n\n{year()}",
    "src/pages/temporal.tsx": "export default () => <p>{typeof Temporal.Now.instant()}</p>;",
    "src/pages/date.tsx": "export default () => <p>{typeof Date()}</p>;",
    "src/pages/env.tsx": `import {env} from "node:process"; export default () => <p>{env.HOME}</p>;`,
    "src/pages/env-fields.tsx": `const {env} = process; export default () => <p>{env.HOME}</p>;`,
  });
  await generate();
  await put("src/pages/blog/second.md", "---\ntitle: Second\n---\n\nMore.");
  const { reused, files } = await generate();
  expect(files["blog/index.html"]).toContain("Second");
  expect(files["feed.xml"]).toContain("Second");
  expect(files["glob/index.html"]).toContain("second.md");
  // first.md, and sample.mdx whose code block only shows a fetch.
  expect(reused).toBe(2);
}, 60_000);

test("metadata without a serialized form needs a renderKey, and unreadable entries are rendered", async () => {
  const config = (key: string) =>
    `export default { discover: async (options, discover) => (await discover(options)).map((page) => ({ ...page, meta: { ...page.meta, label: () => "label", ${key} } })) };`;
  const { root, put, generate } = await site({
    "src/_layout.tsx": `export default ({children, meta}) => <main title={meta.label()}>{children}</main>;`,
    "src/index.md": "# Home",
    "ssg.config.ts": config(""),
  });
  await generate();
  expect((await generate()).reused).toBe(0);
  await put("ssg.config.ts", config('renderKey: "1"'));
  await generate();
  expect((await generate()).reused).toBe(1);

  const cache = path.join(root, "node_modules/.cache/vincle-ssg");
  for (const name of await readdir(cache)) await writeFile(path.join(cache, name), "truncated");
  expect((await generate()).reused).toBe(0);
  expect((await generate()).reused).toBe(1);
}, 60_000);

test("page hooks and handlers are rendered unless declared incremental", async () => {
  const { put, generate } = await site({
    "src/index.md": "# Home",
    "ssg.config.ts": `export default { plugins: [{ name: "local", transform: () => {} }] };`,
  });
  await generate();
  expect((await generate()).reused).toBe(0);
  await put(
    "ssg.config.ts",
    `import {readFile} from "node:fs/promises"; export default { handlers: { ".md": { name: "own", load: (source) => ({ render: async () => ({ path: source.outputPath(), content: await readFile(source.file) }) }) } } };`,
  );
  await generate();
  expect((await generate()).reused).toBe(0);
}, 60_000);
