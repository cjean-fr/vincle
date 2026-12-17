import { readFile } from "node:fs/promises";
import path from "node:path";

import type {
  DirMeta,
  ResolvedSidebar,
  ResolvedSidebarItem,
  TabConfig,
  DocsConfig,
} from "./types.js";
import type { Page } from "./types.js";

export interface NavLink {
  label: string;
  href: string;
}

/** A node in the content tree built from the pages directory structure. */
interface TreeNode {
  /** URL segment / slug of this node (e.g. "getting-started"). */
  name: string;
  /** Absolute path of the directory this node represents, if any. */
  dir: string;
  /** Index page sitting directly at this node's directory, if any. */
  page: Page | null;
  children: Map<string, TreeNode>;
}

const NO_META: DirMeta = {};

/** Promises, not values: caching the value would leave a window during the `await readFile`. */
const metaCache = new Map<string, Promise<DirMeta>>();

/** Reads a directory's `_meta.json`, caching the result per build. */
export function readDirMeta(dir: string): Promise<DirMeta> {
  const cached = metaCache.get(dir);
  if (cached) return cached;

  const load = async (): Promise<DirMeta> => {
    const file = path.join(dir, "_meta.json");
    try {
      const parsed = JSON.parse(await readFile(file, "utf-8")) as Record<string, unknown>;
      return parsed && typeof parsed === "object" ? (parsed as DirMeta) : NO_META;
    } catch {
      return NO_META;
    }
  };

  const promise = load();
  metaCache.set(dir, promise);
  return promise;
}

/** Clear the `_meta.json` cache (between builds / on rebuild). */
export function clearMetaCache(): void {
  metaCache.clear();
}

export interface SidebarPageInfo {
  categories: readonly string[];
  order: number;
  prev: NavLink | null;
  next: NavLink | null;
}

interface PreparedSidebar {
  firstHref: string;
  pages: ReadonlyMap<string, SidebarPageInfo>;
  forPage(url: string): ResolvedSidebar;
}

/** Group the catalog once, then sort and index each tab's sidebar. */
export async function prepareSidebars(config: DocsConfig, pages: readonly Page[]) {
  const roots = new Map<string, TreeNode>();
  for (const { slug } of config.tabs) {
    roots.set(slug, {
      name: slug,
      dir: path.resolve(config.pages, slug),
      page: null,
      children: new Map(),
    });
  }
  for (const page of pages) {
    const slug = page.url.split("/", 2)[1];
    const root = slug === undefined ? undefined : roots.get(slug);
    if (root) insert(root, page);
  }

  return new Map(
    await Promise.all(
      [...roots].map(
        async ([slug, root]) => [slug, indexSidebar(await treeToItems(root), `/${slug}`)] as const,
      ),
    ),
  );
}

function indexSidebar(items: readonly ResolvedSidebarItem[], fallback: string): PreparedSidebar {
  const links: { link: NavLink; categories: readonly string[]; positions: readonly number[] }[] =
    [];
  function visit(
    nodes: readonly ResolvedSidebarItem[],
    categories: readonly string[],
    parents: readonly number[],
  ) {
    nodes.forEach((item, index) => {
      const positions = [...parents, index];
      if (item.kind === "page") {
        const { label, href } = item;
        links.push({ link: { label, href }, categories, positions });
      } else {
        visit(item.items, [...categories, item.label], positions);
      }
    });
  }
  visit(items, [], []);
  const pages = new Map<string, SidebarPageInfo & { positions: readonly number[] }>();
  links.forEach(({ link, categories, positions }, order) => {
    if (pages.has(link.href)) return;
    pages.set(link.href, {
      categories,
      positions,
      order,
      prev: links[order - 1]?.link ?? null,
      next: links[order + 1]?.link ?? null,
    });
  });
  return {
    firstHref: links[0]?.link.href ?? fallback,
    pages,
    forPage(url) {
      const positions = pages.get(url)?.positions;
      return {
        groups: [{ label: null, items: positions ? activate(items, positions, 0) : items }],
      };
    },
  };
}

/** Only the current page and its ancestors differ from the shared sidebar. */
function activate(
  items: readonly ResolvedSidebarItem[],
  positions: readonly number[],
  depth: number,
): readonly ResolvedSidebarItem[] {
  const position = positions[depth]!;
  const item = items[position]!;
  return items.with(
    position,
    item.kind === "page"
      ? { ...item, current: true }
      : {
          ...item,
          collapsed: false,
          expanded: true,
          items: activate(item.items, positions, depth + 1),
        },
  );
}

/** The tab a URL belongs to: the one rule, for every caller. */
export function tabFor(tabs: readonly TabConfig[], url: string): TabConfig | null {
  const top = url.split("/").find(Boolean) ?? "";
  return tabs.find((t) => t.slug === top) ?? null;
}

function insert(root: TreeNode, page: Page): void {
  // url like /guide/getting-started/installation → segments after the tab.
  const withoutTab = page.url.replace(/^\/[^/]+\/?/, "");
  const segments = withoutTab.split("/").filter(Boolean);
  let node = root;
  for (const seg of segments) {
    let child = node.children.get(seg);
    if (!child) {
      child = {
        name: seg,
        dir: path.join(node.dir, seg),
        page: null,
        children: new Map(),
      };
      node.children.set(seg, child);
    }
    node = child;
  }
  node.page = page;
}

async function treeToItems(node: TreeNode): Promise<ResolvedSidebarItem[]> {
  const meta = await readDirMeta(node.dir);
  const entries = [...node.children.values()];

  // First, sort by _meta order (ascending), then by label, then by slug.
  const ordered = sortEntries(entries, meta);

  const results = await Promise.all(
    ordered.map(async (child): Promise<ResolvedSidebarItem | null> => {
      const entry = meta[child.name] ?? {};
      if (entry.hidden) return null;

      const hasChildren = child.children.size > 0;
      const label = entry.label ?? entry.title;

      if (!hasChildren && child.page) {
        // Leaf page.
        return {
          kind: "page",
          label: label ?? child.page.meta.title,
          href: child.page.url,
          current: false,
        };
      }

      if (hasChildren) {
        // Category (directory). It may also carry an index page.
        return {
          kind: "category",
          label: label ?? child.page?.meta.title ?? titleCase(child.name),
          collapsed: entry.collapsed === true,
          expanded: false,
          items: await treeToItems(child),
        };
      }

      return null;
    }),
  );

  return results.filter((r): r is ResolvedSidebarItem => r !== null);
}

function sortEntries(entries: TreeNode[], meta: DirMeta): TreeNode[] {
  return entries.toSorted((a, b) => {
    const ma = meta[a.name] ?? {};
    const mb = meta[b.name] ?? {};
    const oa = ma.order ?? Number.POSITIVE_INFINITY;
    const ob = mb.order ?? Number.POSITIVE_INFINITY;
    if (oa !== ob) return oa - ob;
    const la = ma.label ?? ma.title ?? titleCase(a.name);
    const lb = mb.label ?? mb.title ?? titleCase(b.name);
    return la.localeCompare(lb) || a.name.localeCompare(b.name);
  });
}

function titleCase(slug: string): string {
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}
