import type { JSX } from "@vincle/core";
import type { PageContext } from "@vincle/ssg";

import { Layout } from "./components/Layout.js";
import { setDocs, type DocsRenderContext } from "./lib/context.js";
import { useToc } from "./lib/toc.js";

/** SSG selects this layout and owns rendering; docs supply their navigation context. */
export default async function DocumentationLayout({
  children,
  meta,
}: PageContext & { children: JSX.Element }) {
  const resolveContext = meta["documentation"] as (() => Promise<DocsRenderContext>) | undefined;
  if (!resolveContext) throw new Error("Documentation layout requires its discovery context.");
  const documentation = await resolveContext();
  // The build adds the social card to the page's meta after discovery.
  setDocs({
    ...documentation,
    meta: { ...documentation.meta, image: meta.image, imageSize: meta.imageSize },
    toc: useToc(),
  });
  return Layout({
    children: meta["prose"] ? <div class="docs-prose">{children}</div> : children,
  });
}
