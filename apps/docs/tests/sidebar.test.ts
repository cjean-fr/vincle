import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Page, TabConfig } from "../src/lib/types.js";

import config from "../docs.config.js";
import { clearMetaCache, prepareSidebars, tabFor } from "../src/lib/sidebar.js";

const TABS: TabConfig[] = [
  { label: "Guide", slug: "guide" },
  { label: "API", slug: "api" },
];

const page = (url: string, title: string): Page => ({ url, meta: { title } }) as Page;

describe("tabFor", () => {
  it("matches the first segment", () => {
    expect(tabFor(TABS, "/guide/introduction")?.slug).toBe("guide");
    expect(tabFor(TABS, "/api/core/raw")?.slug).toBe("api");
    expect(tabFor(TABS, "/guide")?.slug).toBe("guide");
  });

  it("returns null when no tab owns the URL", () => {
    // This used to fall back to the guide: `/privacy` got the guide's
    // sidebar, with no active tab to explain why.
    expect(tabFor(TABS, "/privacy")).toBeNull();
    expect(tabFor(TABS, "/")).toBeNull();
    expect(tabFor(TABS, "")).toBeNull();
  });
});

describe("prepareSidebars", () => {
  it("indexes visible pages by tab in editorial order and keeps activity local to each page", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "vincle-docs-sidebar-"));
    try {
      await mkdir(path.join(directory, "guide/topic"), { recursive: true });
      await writeFile(
        path.join(directory, "guide/_meta.json"),
        JSON.stringify({
          topic: { label: "Topic", collapsed: true, order: 0 },
          hide: { hidden: true },
        }),
      );
      const sidebars = await prepareSidebars({ ...config, pages: directory, tabs: TABS }, [
        page("/guide/start", "Start"),
        page("/guide/topic", "Topic index"),
        page("/guide/topic/deep/details", "Details"),
        page("/guide/hide", "Hidden"),
        page("/api/core/raw", "raw"),
        page("/privacy", "Privacy"),
      ]);
      const guide = sidebars.get("guide")!;
      const details = "/guide/topic/deep/details";
      expect(guide.firstHref).toBe(details);
      expect(guide.pages.get(details)).toMatchObject({
        categories: ["Topic", "Deep"],
        order: 0,
        prev: null,
        next: { href: "/guide/start", label: "Start" },
      });
      expect(guide.pages.get("/guide/start")).toMatchObject({
        categories: [],
        order: 1,
        prev: { href: details, label: "Details" },
        next: null,
      });
      expect([...guide.pages.keys()]).toEqual([details, "/guide/start"]);
      expect([...sidebars.get("api")!.pages.keys()]).toEqual(["/api/core/raw"]);

      const detailSidebar = guide.forPage(details);
      const startSidebar = guide.forPage("/guide/start");
      expect(detailSidebar.groups[0]!.items).toMatchObject([
        {
          label: "Topic",
          expanded: true,
          collapsed: false,
          items: [{ label: "Deep", expanded: true, items: [{ href: details, current: true }] }],
        },
        { href: "/guide/start", current: false },
      ]);
      expect(startSidebar.groups[0]!.items).toMatchObject([
        {
          label: "Topic",
          expanded: false,
          collapsed: true,
          items: [{ label: "Deep", expanded: false, items: [{ href: details, current: false }] }],
        },
        { href: "/guide/start", current: true },
      ]);
      expect(guide.forPage(details)).toEqual(detailSidebar);
      expect(guide.forPage("/guide/hide").groups[0]!.items).toMatchObject([
        { expanded: false, collapsed: true },
        { current: false },
      ]);
    } finally {
      clearMetaCache();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("links empty tabs to their root and does not assign unrelated pages", async () => {
    const tabs = await prepareSidebars({ ...config, tabs: TABS }, [page("/privacy", "Privacy")]);
    const api = tabs.get("api")!;
    expect(api.firstHref).toBe("/api");
    expect(api.pages.size).toBe(0);
    expect(api.forPage("/api").groups).toEqual([{ label: null, items: [] }]);
  });
});
