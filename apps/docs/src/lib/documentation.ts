import type { DiscoverPagesOptions, DiscoveredPage, PageContext, SsgOptions } from "@vincle/ssg";

import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";

import type { DocsRenderContext } from "./context.js";
import type { SidebarPageInfo } from "./sidebar.js";
import type { Page } from "./types.js";

import config from "../../docs.config.js";
import { t } from "./messages.js";
import { editUrlFor, readPageHistory } from "./page-history.js";
import { discoverPages } from "./pages.js";
import { clearMetaCache, readDirMeta, prepareSidebars, tabFor } from "./sidebar.js";

interface Navigation {
  key: string;
  forPage(page: Page): DocsRenderContext;
  pageInfo(page: Page, url: string): SidebarPageInfo | undefined;
}
let navigationSnapshot: Navigation | undefined;

/** Equal catalogs share a snapshot; changed catalogs never overwrite existing contexts. */
async function documentationContexts(pages: Page[]): Promise<Navigation> {
  const configuration = { ...config };
  const history = await readPageHistory();
  const siteLastUpdated = pages.some((page) => page.url === "/")
    ? await history.lastModified(configuration.pages)
    : null;
  const pageDates = new Map(
    await Promise.all(
      pages.map(
        async (page) =>
          [
            page.file,
            page.file.endsWith(".mdx") ? await history.lastModified(page.file) : null,
          ] as const,
      ),
    ),
  );
  const published = pages.filter((page) => !page.meta.draft);
  if (new Set(published.map((page) => page.url)).size !== published.length) {
    throw new Error("[@vincle/docs] duplicate page URLs detected.");
  }
  const root = path.resolve(configuration.pages);
  const directories = new Set<string>([root]);
  for (const page of pages) {
    for (let dir = path.dirname(page.file); dir !== root; dir = path.dirname(dir)) {
      directories.add(dir);
    }
  }
  const navigation = await Promise.all(
    [...directories]
      .toSorted()
      .map(async (dir) => [path.join(dir, "_meta.json"), await readDirMeta(dir)] as const),
  );
  const key = createHash("sha256")
    .update(
      JSON.stringify({
        configuration,
        pages: pages.map((page) => [page.file, page.url, page.meta]),
        navigation,
        siteLastUpdated,
        pageDates: [...pageDates],
      }),
    )
    .digest("hex");
  if (navigationSnapshot?.key === key) return navigationSnapshot;
  const sidebars = await prepareSidebars(configuration, pages);
  const resolvedTabs = configuration.tabs.map((tab) => ({
    label:
      tab.slug === "guide" || tab.slug === "integration" || tab.slug === "api"
        ? t(tab.slug)
        : tab.label,
    slug: tab.slug,
    href: sidebars.get(tab.slug)?.firstHref ?? `/${tab.slug}`,
  }));
  return (navigationSnapshot = {
    key,
    pageInfo(page, url) {
      const tab = tabFor(configuration.tabs, page.url);
      return tab ? sidebars.get(tab.slug)?.pages.get(url) : undefined;
    },
    forPage(page) {
      const currentTab = tabFor(configuration.tabs, page.url);
      const sidebar = currentTab ? sidebars.get(currentTab.slug) : undefined;
      const links = sidebar?.pages.get(page.url);
      return {
        config: configuration,
        currentPage: page.url,
        hasMarkdownAlternate: page.file.endsWith(".mdx"),
        meta: page.meta,
        sidebar: sidebar?.forPage(page.url) ?? { groups: [] },
        currentTab,
        resolvedTabs,
        lastUpdated: page.url === "/" ? siteLastUpdated : (pageDates.get(page.file) ?? null),
        editUrl: editUrlFor(configuration.editUrl, page.file),
        prev: links?.prev ?? null,
        next: links?.next ?? null,
      };
    },
  });
}

/** Documentation pages carry their navigation context to the layout. */
export async function discoverDocumentation(
  options: DiscoverPagesOptions,
  discover?: Parameters<NonNullable<SsgOptions["discover"]>>[1],
): Promise<DiscoveredPage[]> {
  clearMetaCache();
  const allPages = await discoverPages(config, new Date(), options.modules, discover);
  const navigation = await documentationContexts(allPages);
  const icons = path.resolve("src/icons");
  const iconFiles = (await readdir(icons)).map((name) => path.join(icons, name));
  return allPages.map((page) => {
    const extension = path.extname(page.file);
    const documentation = navigation.forPage(page);
    return Object.assign({}, page, {
      source: { ...page.source, runtime: options.runtime ?? page.source.runtime },
      meta: {
        ...page.meta,
        locale: "en",
        documentation: () => Promise.resolve(documentation),
        documentationNavigation: (url: string) => navigation.pageInfo(page, url),
        prose: page.meta.prose ?? (extension === ".mdx" || extension === ".md"),
        // Everything a page shows of the catalog, the configuration and the Git history.
        renderKey: createHash("sha256").update(JSON.stringify(documentation)).digest("hex"),
        incremental: page.meta.incremental ?? true,
      },
      render(context: PageContext) {
        // Icons are read from disk, not imported.
        for (const file of iconFiles) context.watch(file);
        return page.render(context);
      },
    });
  });
}

export { documentationArtifacts } from "./publication.js";
