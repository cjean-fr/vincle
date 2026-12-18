import { describe, it, expect, beforeAll } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import config from "../docs.config.js";
import { editUrlFor, lastModified } from "../src/lib/page-history.js";
import ssg from "../ssg.config.js";

const PROJECT_DIR = path.resolve(import.meta.dirname, "..");
const DIST_DIR = path.join(PROJECT_DIR, "dist");

// `ssg generate` is the production path: the tests read what it publishes.
beforeAll(() => {
  const proc = Bun.spawnSync(["bun", "run", "generate"], { cwd: PROJECT_DIR });
  if (!proc.success) throw new Error(proc.stderr.toString());
}, 120_000);

describe("SSG build", () => {
  it("keeps the homepage marker phrasing-only and gives links and tables contextual names", async () => {
    const dist = DIST_DIR;
    const home = await readFile(path.join(dist, "index.html"), "utf8");
    expect(home).toContain('<span class="docs-example-mark" aria-hidden="true">&lt;/&gt;</span>');
    const overview = await readFile(path.join(dist, "integration/flow/overview.html"), "utf8");
    expect(overview).toMatch(/href="\/integration\/flow\/overview"[^>]*>Flow overview<\/a>/);
    expect(overview).toMatch(/href="\/integration\/ssg\/overview"[^>]*>SSG overview<\/a>/);
    const intro = await readFile(path.join(dist, "guide/introduction.html"), "utf8");
    expect(intro).toContain('<table aria-label="Add packages as you need them">');
    const security = await readFile(path.join(dist, "guide/security.html"), "utf8");
    expect(security).toMatch(
      /<div class="docs-table-wrapper">\s*<table aria-label="Auto-escaping contexts and functions">/,
    );
    expect(security).toContain('<th scope="col">Characters escaped</th>');
  });

  it("draws comparison charts with a common scale and preserves exact benchmark data", async () => {
    const route = path.join(DIST_DIR, "guide/comparison");
    const html = await readFile(`${route}.html`, "utf8");
    const markdown = await readFile(`${route}.md`, "utf8");
    expect(html.match(/<figure class="docs-bench-card">/g)).toHaveLength(6);
    expect(html).not.toContain("docs-bench-baseline");
    expect(html.indexOf("docs-bench-throughput")).toBeLessThan(html.indexOf("docs-bench-ratios"));
    expect(
      html.match(
        /class="docs-bench-conditions" aria-hidden="true">Measured on [^<]+ · \d+ vCPU · \d+ GiB RAM · Bun /g,
      ),
    ).toHaveLength(3);
    expect(html).toMatch(/class="docs-bench-value">[\d,]+ pages\/s<\/span>/);
    expect(html).toMatch(/class="docs-bench-value">\d+%<\/span>/);
    expect(html).toContain('class="docs-bench-value">100%</span>');
    const figures = [...html.matchAll(/<figure class="docs-bench-card">.*?<\/figure>/gs)].map(
      ([figure]) => figure,
    );
    expect(html).not.toContain("(tree walk)");
    expect(markdown).not.toContain("(tree walk)");
    expect(figures.join("")).not.toContain("docs-bench-axis");
    const measuredVersion = (snapshot: string, name: string) => {
      const block = markdown
        .split(`<div data-benchmark-snapshot="${snapshot}">`)[1]
        ?.split("</div>")[0];
      const version = block?.split(`\`${name}\` `)[1]?.split(/[,\s]/)[0]?.replace(/\.$/, "");
      expect(version).toMatch(/^\d+\.\d+\.\d+/);
      return version;
    };
    const preact = measuredVersion("tree", "preact-render-to-string");
    const hono = measuredVersion("tree", "hono");
    const react = measuredVersion("tree", "react-dom");
    const kita = measuredVersion("precompile", "@kitajs/html");
    expect(figures[0]).toContain(
      `<span class="docs-bench-name">Preact</span><span class="docs-bench-detail">preact-render-to-string ${preact}</span>`,
    );
    expect(figures[0]).toContain(`class="docs-bench-detail">hono/jsx ${hono}</span>`);
    expect(figures[1]).toContain('class="docs-bench-name">React</span>');
    expect(figures[1]).toContain(`class="docs-bench-detail">react-dom/server ${react}</span>`);
    expect(figures[4]).toContain(
      `class="docs-bench-detail">@kitajs/html ${kita} · default · unescaped</span>`,
    );
    expect(html).toMatch(/class="docs-bench-value">[\d.]+ µs<\/span>/);
    expect(html.match(/class="docs-bench-grid [^"]+" aria-hidden="true"/g)).toHaveLength(3);

    const tables = [
      ["throughput", "Realworld throughput and time per page", 5],
      ["ratios", "Throughput ratios by workload", 3],
      ["precompile", "Precompile timings by runtime", 4],
    ] as const;
    for (const [kind, label, rowCount] of tables) {
      const disclosure = html
        .split(`<summary>Data table: ${label}</summary>`)[1]
        ?.split("</details>")[0];
      expect(disclosure).toMatch(
        /<section class="docs-table-wrapper" aria-label="Scroll [^"]+" tabindex="0"><table aria-label=/,
      );
      expect(disclosure).toContain(`<table aria-label="${label}">`);
      expect(disclosure).toContain('scope="col"');
      expect(disclosure?.match(/scope="row"/g)).toHaveLength(rowCount);
      const htmlRows = Array.from(disclosure!.matchAll(/<tr>(.*?)<\/tr>/gs), ([, row]) =>
        Array.from(row!.matchAll(/<t[dh]\b[^>]*>(.*?)<\/t[dh]>/gs), ([, cell]) =>
          cell!.replace(/<[^>]+>/g, "").trim(),
        ),
      );
      const source = markdown.split(`<div data-benchmark-chart="${kind}">`)[1]?.split("</div>")[0];
      const markdownRows = source!
        .trim()
        .split("\n")
        .filter((_, index) => index !== 1)
        .map((row) =>
          row
            .split("|")
            .slice(1, -1)
            .map((cell) => cell.trim().replaceAll("`", "")),
        );
      expect(htmlRows).toHaveLength(rowCount + 1);
      expect(markdownRows).toEqual(htmlRows);
    }
    expect(markdown).toContain("so Vincle is always 100%.");
    expect(markdown).toContain("above 1× Vincle is faster");
    expect(markdown).toContain("time per page derives from that rounded figure.");
    expect(markdown).toContain("The timings are in microseconds (µs) for both runtimes.");
  });

  it("publishes MIME-sniffing protection without overriding asset content types", async () => {
    const headers = await readFile(path.join(DIST_DIR, "_headers"), "utf8");
    expect(headers).toContain("/*\n  X-Content-Type-Options: nosniff");
    expect(headers).not.toContain("Content-Type: text/plain");
  });

  it("keeps one main per page and connects the project to its author", async () => {
    for (const route of ["index", "guide/views"]) {
      const html = await readFile(path.join(DIST_DIR, `${route}.html`), "utf8");
      expect(html.match(/<main\b/g)).toHaveLength(1);
      expect(html.match(/<h1\b/g)).toHaveLength(1);
      const nodes = [
        ...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g),
      ].flatMap((match) => {
        const data = JSON.parse(match[1]!);
        return data["@graph"] ?? [data];
      });
      const person = nodes.find((node) => node["@type"] === "Person");
      const project = nodes.find((node) => node["@type"] === "SoftwareSourceCode");
      const website = nodes.find((node) => node["@type"] === "WebSite");
      expect(person).toMatchObject({ name: "Christophe Jean", url: "https://www.cjean.fr/" });
      expect(project.codeRepository).toBe("https://github.com/cjean-fr/vincle");
      expect(project.author["@id"]).toBe(person["@id"]);
      expect(website.creator["@id"]).toBe(person["@id"]);
      expect(website.about["@id"]).toBe(project["@id"]);
      expect(nodes.filter((node) => node["@type"] === "Person")).toHaveLength(1);
    }
  });

  it("distinguishes the Flow and SSG overview titles in page metadata and discovery", async () => {
    const index = JSON.parse(await readFile(path.join(DIST_DIR, "search-index.json"), "utf8"));
    for (const [section, title] of [
      ["flow", "Flow overview"],
      ["ssg", "SSG overview"],
    ]) {
      const route = `/integration/${section}/overview`;
      const html = await readFile(path.join(DIST_DIR, `${route}.html`), "utf8");
      expect(html).toContain(`<title>${title} - Vincle</title>`);
      expect(html).toContain(`property="og:title" content="${title} - Vincle"`);
      expect(html).toContain(`name="twitter:title" content="${title} - Vincle"`);
      expect(html).toContain(`rel="canonical" href="https://vincle.cjean.fr${route}"`);
      expect(index.find((page: { url: string }) => page.url === route)?.title).toBe(title);
    }
  });

  it("produces search-index.json (array of entries with body text)", async () => {
    const index = await readFile(path.join(DIST_DIR, "search-index.json"), "utf-8");
    const data = JSON.parse(index);
    expect(Array.isArray(data)).toBe(true);
    expect(data.length).toBeGreaterThan(0);
    expect(data[0]).toHaveProperty("url");
    expect(data[0]).toHaveProperty("title");
    expect(data[0]).toHaveProperty("text");
    const sitemap = await readFile(path.join(DIST_DIR, "sitemap.xml"), "utf8");
    expect(sitemap).not.toContain("/404");
    expect(new Set(data.map((page: { url: string }) => page.url)).size).toBe(data.length);
    for (const page of data) {
      expect(sitemap).toContain(`<loc>https://vincle.cjean.fr${page.url}</loc>`);
      expect(page.title.length).toBeGreaterThan(0);
      expect(page.text.length).toBeGreaterThan(0);
      expect(page.text).not.toMatch(/^\s*(?:<!doctype html|<html(?:\s|>))/i);
    }
    expect(await readFile(path.join(DIST_DIR, "llms-full.txt"), "utf8")).toContain(data[0].title);
    const recipes = data.find((d: { url: string }) => d.url === "/integration/flow/recipes");
    expect(recipes?.text).toContain("Browsers with declarative partial updates");
    expect(recipes?.keywords).toEqual(["suspense", "out-of-order", "progressive rendering"]);
    const flowOverview = data.find((d: { url: string }) => d.url === "/integration/flow/overview");
    expect(flowOverview).not.toHaveProperty("keywords");
    const deployment = data.find((d: { url: string }) => d.url === "/integration/ssg/deployment");
    expect(deployment?.trail).toEqual(["Integration", "SSG"]);
    const intro = data.find((d: { url: string }) => d.url === "/guide/introduction");
    expect(intro?.trail).toEqual(["Guide"]);
    const home = data.find((d: { url: string }) => d.url === "/");
    expect(home).not.toHaveProperty("trail");
    expect(deployment?.headings).toContainEqual({ id: "content-types", text: "Content types" });
  });

  it("Installation promotes the Vincle skill in a callout, not a tab", async () => {
    const html = await readFile(
      path.join(DIST_DIR, "guide/getting-started/installation.html"),
      "utf-8",
    );
    expect(html).toContain("docs-agent-callout");
    expect(html.replace(/<[^>]+>/g, "")).toContain("Let your agent do it for you");
    expect(html.replace(/<[^>]+>/g, "")).toContain("npx skills add cjean-fr/vincle");
    expect(html).not.toContain('data-docs-tab-label="agent"');
  });

  it("the agent setup prompt sits in the callout, points at published pages and asks for a check and a report", async () => {
    const html = await readFile(
      path.join(DIST_DIR, "guide/getting-started/installation.html"),
      "utf-8",
    );
    const callout = html.slice(html.indexOf("docs-agent-callout"), html.indexOf("</aside>"));
    const codes = [...callout.matchAll(/<code[^>]*>([\s\S]*?)<\/code>/g)].map(([, code]) =>
      code!.replace(/<[^>]+>/g, ""),
    );
    const prompt = codes.find((code) => code.includes("vincle.cjean.fr"));
    expect(prompt).toBeDefined();
    const urls = [...prompt!.matchAll(/https:\/\/vincle\.cjean\.fr\/([^\s)<]+)/g)];
    expect(urls.length).toBeGreaterThan(0);
    for (const [, file] of urls)
      expect(existsSync(path.join(DIST_DIR, file!.replace(/[.,]$/, "")))).toBe(true);
    expect(prompt).toContain("type check");
    expect(prompt).toContain("anything you could not verify");
  });

  it("emits meta keywords for a page that declares them", async () => {
    const html = await readFile(path.join(DIST_DIR, "integration/flow/recipes.html"), "utf-8");
    expect(html).toContain(
      '<meta name="keywords" content="suspense, out-of-order, progressive rendering">',
    );
    const overview = await readFile(path.join(DIST_DIR, "integration/ssg/overview.html"), "utf-8");
    expect(overview).toContain('<meta name="keywords" content="pre-rendering">');
    expect(await readFile(path.join(DIST_DIR, "index.html"), "utf-8")).not.toContain(
      'name="keywords"',
    );
  });

  it("injects Vite assets in pages", async () => {
    const html = await readFile(path.join(DIST_DIR, "index.html"), "utf-8");
    expect(html).toMatch(/<script.*?type="module".*?src="\/assets\/main-.*?\.js".*?>/);
    expect(html).toMatch(/<link.*?rel="stylesheet".*?href="\/assets\/main-.*?\.css".*?>/);
  });

  it("the print stylesheet agrees with ssg.site", async () => {
    // `@media print` repeats the host, and CSS cannot read the config.
    const css = await readFile(path.join(PROJECT_DIR, "src/_client/main.css"), "utf-8");
    const match = /content: " \((https:\/\/[^"]*?)" attr\(href\)/.exec(css);
    expect(match, "no absolute-URL rule in the print stylesheet").not.toBeNull();
    expect(ssg.site, "ssg.site is unset: nothing to agree with").toBeTruthy();
    expect(match![1]).toBe(ssg.site!);
  });

  it("produces llms.txt", async () => {
    const data = await readFile(path.join(DIST_DIR, "llms.txt"), "utf-8");
    expect(data).toContain("Vincle");
    expect(data).toContain("Installation");
  });

  it("produces every advertised Markdown twin", async () => {
    const htmls = [...new Bun.Glob("**/*.html").scanSync(DIST_DIR)]
      .filter((f) => !/(?:^|\/)404\.html$/.test(f))
      .toSorted();
    expect(htmls.length).toBeGreaterThan(0);
    for (const html of htmls) {
      const rendered = await readFile(path.join(DIST_DIR, html), "utf-8");
      if (!rendered.includes('type="text/markdown"')) continue;
      const twin =
        html === "fr.html"
          ? path.join(DIST_DIR, "fr/index.md")
          : html === "index.html"
            ? path.join(DIST_DIR, "index.md")
            : path.join(DIST_DIR, html.replace(/\.html$/, ".md"));
      expect(await Bun.file(twin).exists(), `no .md twin for ${html}`).toBe(true);
    }
  });

  it("ships a verbatim MDX copy as each page's .md twin", async () => {
    for (const page of [
      "guide/getting-started/installation.mdx",
      "api/core/rendertostring.mdx",
      "integration/flow/recipes.mdx",
    ]) {
      const twin = await readFile(path.join(DIST_DIR, `${page.replace(/\.mdx$/, ".md")}`), "utf-8");
      const source = await readFile(path.join(PROJECT_DIR, "src/pages", page), "utf-8");
      expect(twin, `${page} twin differs from source`).toBe(source);
    }
  });

  it("announces each twin from the page head, not from error pages", async () => {
    const index = await readFile(path.join(DIST_DIR, "index.html"), "utf-8");
    expect(index).toContain('<link rel="alternate" type="text/markdown" href="/index.md">');
    const page = await readFile(
      path.join(DIST_DIR, "guide/getting-started/installation.html"),
      "utf-8",
    );
    expect(page).toContain(
      '<link rel="alternate" type="text/markdown" href="/guide/getting-started/installation.md">',
    );
    for (const status of ["404.html"]) {
      const error = await readFile(path.join(DIST_DIR, status), "utf-8");
      expect(error).toContain("Page Not Found");
      expect(error).not.toContain('rel="alternate"');
    }
  });

  it("produces the agent discovery files", async () => {
    const robots = await readFile(path.join(DIST_DIR, "robots.txt"), "utf-8");
    expect(robots).toBe(
      "User-agent: *\nAllow: /\n\nSitemap: https://vincle.cjean.fr/sitemap.xml\n",
    );

    const headers = await readFile(path.join(DIST_DIR, "_headers"), "utf-8");
    expect(headers).toContain('rel="alternate"; type="text/markdown"');
    expect(headers).toContain("Access-Control-Allow-Origin: *");
    expect(headers).toContain('rel="service-desc"');

    const catalog = JSON.parse(
      await readFile(path.join(DIST_DIR, ".well-known/ai-catalog.json"), "utf-8"),
    );
    expect(catalog.specVersion).toBeTruthy();
    expect(catalog.host.identifier).toBe("did:web:vincle.cjean.fr");
    expect(catalog.entries.length).toBeGreaterThan(0);
    for (const entry of catalog.entries) {
      expect(entry.identifier).toMatch(/^urn:air:vincle\.cjean\.fr:/);
      expect(entry.representativeQueries.length).toBeGreaterThanOrEqual(2);
    }

    const index = JSON.parse(
      await readFile(path.join(DIST_DIR, ".well-known/agent-skills/index.json"), "utf-8"),
    );
    expect(index.$schema).toBe("https://schemas.agentskills.io/discovery/0.2.0/schema.json");
    const skill = index.skills.find((s: { name: string }) => s.name === "vincle-docs");
    expect(skill).toBeDefined();
    const skillBody = await readFile(
      path.join(DIST_DIR, ".well-known/agent-skills/vincle-docs/SKILL.md"),
      "utf-8",
    );
    const digest = "sha256:" + createHash("sha256").update(skillBody).digest("hex");
    expect(skill.digest).toBe(digest);
  });

  it("includes meta tags from specification.website", async () => {
    const html = await readFile(path.join(DIST_DIR, "index.html"), "utf-8");
    expect(html).toStartWith("<!DOCTYPE html>");
    expect(html).toContain("</html>");
    expect(html).toContain('name="color-scheme"');
    expect(html).toContain('name="theme-color"');
    expect(html).toContain('name="referrer"');
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain('http-equiv="Permissions-Policy"');
    expect(html).toContain('type="application/ld+json"');
    expect(html).toContain("inert");
  });
});

describe("published page metadata", () => {
  const SITE = "https://vincle.cjean.fr";
  const pageFiles = (): string[] =>
    [...new Bun.Glob("**/*.html").scanSync(DIST_DIR)]
      .filter((file) => !/(?:^|\/)404\.html$/.test(file))
      .toSorted();
  const routeOf = (file: string): string =>
    file === "index.html" ? "/" : `/${file.replace(/\.html$/, "")}`;

  it("gives every published page a nonempty unique title and description", async () => {
    const files = pageFiles();
    expect(files.length).toBeGreaterThan(0);
    const titles = new Map<string, string>();
    const descriptions = new Map<string, string>();
    for (const file of files) {
      const html = await readFile(path.join(DIST_DIR, file), "utf-8");
      const title = /<title>([^<]+)<\/title>/.exec(html)?.[1];
      const description = /<meta name="description" content="([^"]*)">/.exec(html)?.[1];
      expect(title, `${file} has no page title`).toMatch(/^.+ - Vincle$/);
      expect(description, `${file} has no page-specific description`).toBeTruthy();
      expect(description, `${file} falls back to the site description`).not.toBe(
        config.description,
      );
      expect(titles.get(title!), `${file} reuses the title from ${titles.get(title!)}`).toBe(
        undefined,
      );
      expect(
        descriptions.get(description!),
        `${file} reuses the description from ${descriptions.get(description!)}`,
      ).toBe(undefined);
      titles.set(title!, file);
      descriptions.set(description!, file);
    }
  });

  it("keeps every published route and canonical URL unchanged", async () => {
    for (const file of pageFiles()) {
      const html = await readFile(path.join(DIST_DIR, file), "utf-8");
      const canonical = /<link rel="canonical" href="([^"]+)">/.exec(html)?.[1];
      // Pages served with robots noindex deliberately declare no canonical.
      if (/<meta name="robots" content="noindex"/.test(html)) {
        expect(canonical, `${file} canonical`).toBeUndefined();
        continue;
      }
      expect(canonical, `${file} canonical`).toBe(`${SITE}${routeOf(file)}`);
    }
  });

  it("links the Flow overview to the FAQ answer on streaming HTML", async () => {
    const overview = await readFile(path.join(DIST_DIR, "integration/flow/overview.html"), "utf-8");
    const link =
      /<a\b[^>]*href="\/guide\/faq#can-i-use-vincle-for-streaming-html"[^>]*>([\s\S]*?)<\/a>/.exec(
        overview,
      );
    const linkText = link?.[1]?.replace(/<[^>]+>/g, "").trim();
    expect(linkText).toBe("Can I use Vincle for streaming HTML?");
    const faq = await readFile(path.join(DIST_DIR, "guide/faq.html"), "utf-8");
    expect(faq).toContain('id="can-i-use-vincle-for-streaming-html"');
  });
});

describe("breadcrumb JSON-LD", () => {
  const SITE = "https://vincle.cjean.fr";
  async function breadcrumbs(file: string) {
    const html = await readFile(path.join(DIST_DIR, file), "utf-8");
    const documents = [
      ...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g),
    ].map((match) => JSON.parse(match[1]!));
    return documents.filter((document) => document["@type"] === "BreadcrumbList");
  }
  const steps = (list: { itemListElement: { name: string; item: string }[] }) =>
    list.itemListElement.map((step) => [step.name, step.item]);

  it("lists Home, the tab's landing page and the page, with positions from 1", async () => {
    const lists = await breadcrumbs("guide/jsx/components.html");
    expect(lists).toHaveLength(1);
    expect(steps(lists[0])).toEqual([
      ["Vincle", `${SITE}/`],
      ["Guide", `${SITE}/guide/introduction`],
      ["JSX components", `${SITE}/guide/jsx/components`],
    ]);
    expect(lists[0].itemListElement.map((step: { position: number }) => step.position)).toEqual([
      1, 2, 3,
    ]);
  });

  it("skips the tab on its own landing page", async () => {
    const [list] = await breadcrumbs("guide/introduction.html");
    expect(steps(list)).toEqual([
      ["Vincle", `${SITE}/`],
      ["Introduction to Vincle", `${SITE}/guide/introduction`],
    ]);
  });

  it("only links pages that exist and matches each page's canonical URL", async () => {
    for (const file of ["api/flow/reference.html", "integration/ssg/deployment.html"]) {
      const html = await readFile(path.join(DIST_DIR, file), "utf-8");
      const [list] = await breadcrumbs(file);
      const urls: string[] = list.itemListElement.map((step: { item: string }) => step.item);
      for (const url of urls) {
        const local = new URL(url).pathname;
        expect(
          existsSync(path.join(DIST_DIR, local === "/" ? "index.html" : `${local}.html`)),
        ).toBe(true);
      }
      expect(html).toContain(`<link rel="canonical" href="${urls.at(-1)}">`);
    }
  });

  it("declares none on the home page, outside a tab or on the 404", async () => {
    for (const file of ["index.html", "legal.html", "404.html"]) {
      expect(await breadcrumbs(file)).toHaveLength(0);
    }
  });
});

/** What a page declares must exist. */
describe("everything a page declares exists", () => {
  /**
   * A real parser, not a regex: a code example showing `href="/app.css"` as
   * plain text (or inside a `data-code` copy-button attribute) is not a link.
   */
  async function declaredLocalPaths(html: string): Promise<Set<string>> {
    const urls = new Set<string>();
    const record = (raw: string | null): void => {
      if (!raw || !raw.startsWith("/")) return;
      const url = raw.split(/[#?]/)[0]!;
      if (url !== "/") urls.add(url);
    };
    await new HTMLRewriter()
      .on("[href]", {
        element(el) {
          record(el.getAttribute("href"));
        },
      })
      .on("[src]", {
        element(el) {
          record(el.getAttribute("src"));
        },
      })
      .transform(new Response(html))
      .text();
    return urls;
  }

  it("no local path leads nowhere", async () => {
    // Edge Function routes are served dynamically at deploy time: they have
    // no file in dist, but netlify.toml declares them.
    const netlifyToml = await readFile(path.join(PROJECT_DIR, "netlify.toml"), "utf-8");
    const edgeRoutes = new Set(
      [...netlifyToml.matchAll(/^path\s*=\s*"([^"]+)"/gm)].map((match) => match[1]),
    );
    const resolves = async (url: string): Promise<boolean> =>
      edgeRoutes.has(url) ||
      (await Bun.file(path.join(DIST_DIR, url)).exists()) ||
      (await Bun.file(path.join(DIST_DIR, `${url}.html`)).exists()) ||
      (await Bun.file(path.join(DIST_DIR, url, "index.html")).exists());

    const broken: string[] = [];
    for (const file of [...new Bun.Glob("**/*.html").scanSync(DIST_DIR)].toSorted()) {
      const html = await readFile(path.join(DIST_DIR, file), "utf-8");
      for (const url of await declaredLocalPaths(html)) {
        if (!(await resolves(url))) broken.push(`${file} → ${url}`);
      }
    }
    expect(broken).toEqual([]);
  });
});

/** A shared link's card is built per page; a 404 on it would only show on the social network. */
describe("social cards", () => {
  it("every content page points og:image at a published 1200×630 image", async () => {
    const broken: string[] = [];
    for (const file of [...new Bun.Glob("**/*.html").scanSync(DIST_DIR)].toSorted()) {
      if (/(?:^|\/)404\.html$/.test(file)) continue;
      const html = await readFile(path.join(DIST_DIR, file), "utf-8");
      // Pages opted out of indexing carry no card.
      if (/<meta name="robots" content="noindex"/.test(html)) continue;
      const image = /<meta property="og:image" content="([^"]+)"/.exec(html)?.[1];
      if (!image?.startsWith(`${ssg.site}/`)) {
        broken.push(`${file} → ${image ?? "no og:image"}`);
        continue;
      }
      const card = Bun.file(path.join(DIST_DIR, image.slice(ssg.site!.length)));
      if (!(await card.exists())) {
        broken.push(`${file} → ${image}`);
        continue;
      }
      const header = new DataView(await card.slice(0, 30).arrayBuffer());
      // PNG: width and height are the big-endian words at 16 and 20.
      // Lossy WebP ("VP8 " chunk): little-endian 14-bit words at 26 and 28.
      const size =
        header.getUint32(0) === 0x89504e47
          ? `${header.getUint32(16)}×${header.getUint32(20)}`
          : header.getUint32(0, true) === 0x46464952 &&
              header.getUint32(8, true) === 0x50424557 &&
              header.getUint32(12, true) === 0x20385056
            ? `${header.getUint16(26, true) & 0x3fff}×${header.getUint16(28, true) & 0x3fff}`
            : "unknown format";
      if (size !== "1200×630") broken.push(`${file} → ${size}`);
    }
    expect(broken).toEqual([]);
  });
});

/** Nothing may inline the code-block assets: they belong to the client bundle. */
describe("code-block assets are shipped once, in the bundle", () => {
  const pageFiles = (): string[] => [...new Bun.Glob("**/*.html").scanSync(DIST_DIR)].toSorted();

  /**
   * A real parser, not a regex: `guide/security.html` carries an *escaped*
   * `<script>` inside a `data-code` attribute, twice.
   */
  async function inlineBlocks(html: string): Promise<string[]> {
    const blocks: string[] = [];
    let current = "";
    const collect = {
      element(): void {
        current = "";
      },
      text(chunk: { text: string; lastInTextNode: boolean }): void {
        current += chunk.text;
        if (chunk.lastInTextNode && current !== "") {
          blocks.push(current);
          current = "";
        }
      },
    };
    await new HTMLRewriter()
      .on("style", collect)
      .on("script", collect)
      .transform(new Response(html))
      .text();
    return blocks;
  }

  it("no page carries the same style or script block twice", async () => {
    const offenders: string[] = [];
    for (const file of pageFiles()) {
      const blocks = await inlineBlocks(await readFile(path.join(DIST_DIR, file), "utf-8"));
      if (new Set(blocks).size !== blocks.length) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("the client bundle carries the stylesheet and the JS instead", async () => {
    const assets = path.join(DIST_DIR, "assets");
    const read = async (pattern: string): Promise<string> => {
      const files = [...new Bun.Glob(pattern).scanSync(assets)];
      expect(files.length, `no ${pattern} in dist/assets`).toBeGreaterThan(0);
      return (
        await Promise.all(files.map((file) => readFile(path.join(assets, file), "utf-8")))
      ).join("\n");
    };
    const css = await read("main-*.css");
    expect(css).toContain(".docs-code-block");
    expect(css).toContain("--shiki-token-keyword");
    expect(css).toContain("--shiki-token-function");
    expect(css).not.toContain(".hljs-");
    const js = await read("main-*.js");
    expect(js).toContain("data-docs-copy");
    expect(js).not.toContain("@shikijs/");
    expect(js).not.toContain("createHighlighter");
  });
});

/** `PageFooter` gates on `editUrl` and `lastUpdated`; both were hardcoded to null. */
describe("page footer", () => {
  const contentPages = (): string[] =>
    [...new Bun.Glob("**/*.html").scanSync(DIST_DIR)]
      .filter((f) => !/(?:^|\/)404\.html$/.test(f))
      .toSorted();

  it("every content page links to its own source file", async () => {
    const missing: string[] = [];
    for (const file of contentPages()) {
      const html = await readFile(path.join(DIST_DIR, file), "utf-8");
      const match = /href="https:\/\/github\.com\/[^"]*\/edit\/main\/apps\/docs\/([^"]+)"/.exec(
        html,
      );
      if (!match) missing.push(file);
    }
    expect(missing).toEqual([]);
  });

  it("the file each link points at exists", async () => {
    // A well-formed link can still 404; only the filesystem says so.
    const broken: string[] = [];
    for (const file of contentPages()) {
      const html = await readFile(path.join(DIST_DIR, file), "utf-8");
      const match = /\/edit\/main\/apps\/docs\/([^"]+)"/.exec(html);
      if (match && !existsSync(path.join(PROJECT_DIR, match[1]!))) {
        broken.push(`${file} → ${match[1]}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("shows the tracked revision date of each document, not a shared deployment date", async () => {
    const latest = await lastModified(config.pages);
    const home = await readFile(path.join(DIST_DIR, "index.html"), "utf-8");
    if (latest) expect(home).toContain(`datetime="${latest}"`);
    else expect(home).not.toContain("docs-page-footer-updated");
    for (const source of ["guide/introduction.mdx", "guide/views.mdx"]) {
      const date = await lastModified(path.join(config.pages, source));
      const html = await readFile(path.join(DIST_DIR, source.replace(/\.mdx$/, ".html")), "utf-8");
      if (date) {
        expect(html).toContain(`datetime="${date}"`);
        expect(html).toContain(`"dateModified":"${date}"`);
      } else {
        expect(html).not.toContain("docs-page-footer-updated");
        expect(html).not.toContain('"dateModified"');
      }
    }
  });

  it("error pages have no footer: they have no source file", async () => {
    for (const file of ["404.html"]) {
      const html = await readFile(path.join(DIST_DIR, file), "utf-8");
      expect(html, file).not.toContain("/edit/main/");
    }
  });
});

describe("editUrlFor", () => {
  const base = "https://example.test/edit/main/apps/docs";
  const inside = path.join(PROJECT_DIR, "src/pages/guide/faq.mdx");

  it("appends the path within the app", () => {
    expect(editUrlFor(base, inside)).toBe(`${base}/src/pages/guide/faq.mdx`);
  });

  it("tolerates a trailing slash on the base", () => {
    expect(editUrlFor(`${base}/`, inside)).toBe(`${base}/src/pages/guide/faq.mdx`);
  });

  it("returns null when unconfigured", () => {
    expect(editUrlFor(null, inside)).toBeNull();
  });

  it("returns null for a file outside the app", () => {
    expect(editUrlFor(base, "/etc/passwd")).toBeNull();
  });
});

describe("search shortcut", () => {
  it("ships an empty kbd and lets an inline head script flag the platform", async () => {
    const html = await readFile(path.join(DIST_DIR, "index.html"), "utf8");
    expect(html).toMatch(/<kbd[^>]*data-search-shortcut[^>]*><\/kbd>/);
    expect(html).not.toContain("⌘");
    expect(html).not.toContain("Ctrl K");
    expect(html).toMatch(/<script>[^<]*setAttribute\("data-docs-shortcut"[^<]*<\/script>/);
  });
});

describe("English documentation", () => {
  it("publishes English pages without French routes or links", async () => {
    expect(existsSync(path.join(DIST_DIR, "fr"))).toBe(false);
    const html = await readFile(path.join(DIST_DIR, "index.html"), "utf8");
    expect(html).toContain('<html lang="en"');
    expect(html).not.toContain('hreflang="fr"');
    const headers = await readFile(path.join(DIST_DIR, "_headers"), "utf8");
    expect(headers).not.toContain("/fr");
  });
});
