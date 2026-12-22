# Changelog

## Unreleased

- **Security**: `ssg deploy` no longer stores its deployment record with the published site. Existing `deploy` configurations send all files and leave obsolete files alone by default. Set `incrementalState` to private storage to skip unchanged files, remove obsolete files owned by the site and resume interrupted deployments. The built-in state stores are `incrementalState.file({ path })` for a file and `incrementalState.s3({ bucket, region, key })` for a private bucket. These can be used independently of the deployment target. To keep the 0.8.0 inventory, block public access to the old `.vincle-deploy.json`, copy it to the private location, verify with `ssg deploy --dry-run`, then remove the old copy. The upgrade never reads or removes the old copy on its own.

## 0.8.0 — 2026-12-22

- **Security**: refuse JavaScript frontmatter (`---js`) in `.md` and `.mdx` pages with an `INVALID_METADATA` error. The block was evaluated at build time, so a Markdown file could run code. YAML and JSON frontmatter are unchanged.
- **Breaking**: `ssg generate` reuses the pages whose inputs did not change since the last run, from `node_modules/.cache/vincle-ssg`. Inputs are the source, its imports and layouts, `meta`, files passed to `context.watch`, the `tsconfig` options that compile them, `imports` in `package.json`, the configuration, the lockfile and the client assets. A page or project module that uses `fetch`, `node:fs`, `process.env`, the current date, `import.meta.glob` or `discoverPages` is always rendered, unless it sets `meta.incremental: true`. **Action needed** when a page gets changing data through an installed package, such as a CMS client: set `meta.incremental: false` on it. `ssg generate --no-incremental` and `incremental: false` in the configuration render everything; `build()` always does. A custom `ModuleLoader` takes part by implementing the new optional `trace`.
- Add `ssg deploy` and `@vincle/ssg/deploy`. The command sends the generated site to the target set in `deploy`, transfers only the files that differ from the last deployment, and removes only files it deployed itself. `--dry-run` lists the differences and `--force` sends everything. `directory()` publishes to a local or mounted directory; `s3()` publishes to an S3 bucket or a compatible service such as Cloudflare R2, with a content type and an optional `Cache-Control` per file; `sftp()` publishes to a server over SSH with the system's OpenSSH client; `fileTarget()` builds a target from read, write and remove functions. `SsgConfigEnv.command` can now be `"deploy"`.
- Add a `format` export to `_og-image` modules. Cards stay PNG by default; `{ type: "webp", quality }` writes lossy WebP instead (`og.webp`, `og-<name>.webp`), with `quality` an integer from 1 to 100 (default 90). `meta.image` and the content-addressed cache follow the module's format. Not every link-preview crawler reads WebP, so keep the default PNG when the preview must work everywhere.

## 0.7.0 — 2026-12-08

- **Breaking**: render social cards with Takumi instead of `satori` and `@resvg/resvg-js`. The optional peers are now `@takumi-rs/core` and `@takumi-rs/helpers` (`^2.22.1`); the `satori` and `@resvg/resvg-js` peers are removed. Cards stay PNG files at the same paths, and the `_og-image` module contract (components, `size`, `variants`, `fonts`) is unchanged. To migrate, run `bun add @takumi-rs/core @takumi-rs/helpers` (or the npm equivalent) and remove `satori` and `@resvg/resvg-js` if nothing else uses them. Takumi lays text out with its own engine, so card pixels and line breaks can differ slightly from `satori`; check your cards after upgrading. Gradients are dithered before the 8-bit conversion, so dark gradients no longer show diagonal bands. Each card now renders in about a fifth of the time and the PNG is about a quarter of the size on the measured test card (1200 × 630, 5 ms and 35 KB against 25 ms and 130 KB).
- Keep one content-addressed PNG cache entry per card (key: converted tree, size and fonts) instead of a layout entry plus a PNG entry. Existing `node_modules/.cache/vincle-og-images` entries are ignored and can be deleted.

## 0.6.1 — 2026-11-27

- Update the MDX compiler `satteri` from `^0.10.5` to `^0.11.7`. For a `0.x` package the old range did not accept 0.11, so installing `@vincle/ssg` now resolves satteri 0.11.

## 0.6.0 — 2026-11-27

- Add social cards. A `_og-image` module placed in `src/pages` gives every page of its subtree a card, written to `<route>/og.png` in the same build and published through `meta.image` and `meta.imageSize`. Lookup and overrides work like `_layout`; the module can export a size, named variants and fonts. `satori` and `@resvg/resvg-js` are optional peer dependencies, loaded only when a site has an `_og-image` module. See the Social cards guide.
- Add dynamic routes. A page whose file or directory name has a `[name]` segment (`item/[id].tsx`) exports `paths`, a list of `{ params, meta? }`, and builds one page per entry with the same layout, plugins, sitemap and `outputs` as any page. `PageContext` gains `params` (empty for other pages). New types `SsgPath` and `SsgPaths`. A literal file name that contains `[name]` is now read as a dynamic route and needs `paths`.
- Build and development load page, layout and compiled sources through one Vite module loader, with the same module identity, invalidation and diagnostics on both paths. A Markdown/MDX source reached through a symbolic link now resolves the relative imports of its compiled module from the link target in `ssg build` too, matching `ssg dev`.

- **Breaking**: compile pages, layouts and MDX through Vite in every build, and remove the esbuild fallback compiler along with the `esbuild` dependency. Sites without a `vite.config` or client entries build as before, and the consumer's tsconfig path aliases stay resolved. When `assets` disables the conventional integration, a project `vite.config` now also applies to page compilation, as it already did in `ssg dev`. `viteModules()` from `@vincle/ssg/vite` supplies the same compiler to custom pipelines.
- URL-encode each segment of the public URL derived from a route or file path, as `imageUrl()` already does, so a page named `100%.md` is listed as `/100%25` and served from `100%/index.html`, in `ssg dev` as by a static host. Non-ASCII routes now appear encoded in `PublishedPage.url` (`/caf%C3%A9`); the sitemap is unchanged. An explicit `output.url` is used as given.

## 0.5.1 — 2026-11-09

- Give JSX and TSX pages the route as their public URL, as Markdown and MDX pages already have. `/about` replaces `/about/` in the built-in sitemap, in sitemap translation alternates and in the `url` of plugin outputs (`PublishedPage.url`, for example in a search index), so a canonical link built from the route matches the sitemap. The files stay at `about/index.html` and the host still serves both forms. Custom handlers and module producers keep the URL of their file path unless they set `output.url`.

## 0.5.0 — 2026-11-01

- Follow eligible non-private symbolic source links and resolve relative imports from their target by default; Vite's `resolve.preserveSymlinks` keeps link-side resolution. Broken or cyclic links fail discovery.
- URL-encode each segment in `imageUrl()` while generated files keep the raw variant path, so names such as `#lesgens.jpg` and `100%completed.png` are served unchanged.
- Keep automatic layout lookup inside the source boundary for custom-discovered sources outside `src`; explicit `meta.layout` remains an intentional selection.
- Depend on `@vincle/core` and `@vincle/vite-plugin` with caret ranges (`^0.10.0` and `^0.9.1` in the packed manifest) instead of exact versions, so a project that updates Core receives one copy shared with SSG, and a Core fix reaches SSG users without a new SSG release.
- Declare `engines.node` (`>=22.12.0`), the minimum Node that Vite 8 and oxc-parser accept on the Node 22 line, so a package manager can warn or refuse on an unsupported Node.
- Add `ssg generate`, the command that writes the site. `ssg build` still works as a deprecated alias and prints a warning; it will be removed in a later release.
- **Breaking**: remove build timings: the `timings` option, `ssg build --timings`, the `timings` field of the `build()` result and the `BuildTimings` type. The build summary line stays.
- Answer a malformed percent-encoded path in `ssg dev` with 400 instead of a 500 and a stack trace.
- **Breaking**: a `notFound` function now receives the percent-decoded path, the same one pages are resolved with, instead of the raw request path. `/caf%C3%A9` reaches it as `/café`.
- Warn when discovery finds no route files, naming the rule that skips names starting with `.` or `_` and the `src` option; an empty `src/pages` used to build zero pages silently.
- Point the missing-default-export hint at the `_` prefix for helper modules that are not pages.

## 0.4.0 — 2026-10-24

- Add `base`, the path prefix the site is served under, next to `site`, now the public origin. It sets the sitemap URLs and Vite's `base` in builds and in dev; a different Vite `base` is a configuration error. A path in `site` alone is still accepted.
- Accept several asset integrations in `assets`, prepared, copied and released in declaration order, the first declared wrapping the renderer innermost; an explicit array (`[]` included) disables conventional detection. **Breaking**: `assets` is no longer a single integration, and `DevOptions` no longer omits it, so `ssg dev` prepares the declared integrations instead of Vite's alone. A single integration stays valid.
- Add an optional `dev()` pendant, prepared once per session and reused across rebuilds, and `watch`, whose files rebuild the site; integrations without `dev()` run `prepare` on every rebuild. **Breaking**: an integration that only implemented `prepare` and relied on the development server's own Vite preparation now runs on every rebuild.
- **Breaking**: resolve `AssetBuild.directory` from the project root, so an integration may return a relative preparation directory; a relative directory that used to resolve against the working directory now resolves against `root`.
- Add `@vincle/ssg/image`: `images({ converter, descriptors })` validates its descriptors when called, then generates every declared width and format through a project-provided converter, memoizing decoding by source state and encoding per variant, and watching the masters. `imageUrl()` is the single source of the public variant path.
- Add `<Picture>`, which renders a declared descriptor as one `<source>` per format except the last, plus an `<img>` fallback from the last format, prefixes the configured `base` once, and fails the build with `ERR_VINCLE_IMAGE_UNDECLARED` or `ERR_VINCLE_IMAGE_INVALID` instead of publishing a 404. `setImages()` installs the registry outside a build.

## 0.3.2 — 2026-10-15

- Connect custom discovery to the development page cache and invalidate navigation-dependent output through render keys, so `ssg dev` reuses rendered pages across rebuilds.
- Preserve the previous publication's cached snapshots when a publication fails, and share layout probes within each build.
- Simplify the SSG lifecycle, CLI and publication functions.

## 0.3.1 — 2026-10-15

- Keep Node platform defaults out of client builds: the shared Vite configuration no longer spreads resolved defaults, whose SSR environment targets Node, into the client `rolldownOptions`.

## 0.3.0

- Keep the CLI launcher in the package before compilation so clean workspace installs create the `ssg` executable.

- Consolidate layout rendering and CLI configuration loading; remove the generated-JavaScript recognizer in favor of direct static HTML or normal MDX module evaluation.

- Use Sätteri as the only Markdown/MDX compiler, including the default handlers; preserve module metadata, additional outputs and custom JSX runtimes. Remove `@mdx-js/mdx`.

- Detect standalone `main.css` alongside the conventional client script, removing the need for an asset config in sites using these conventions.

- Add `@vincle/ssg/mdx` with configurable lazy Sätteri compilation, bounded caching, static HTML and Markdown alternates; migrate documentation to this shared pipeline.

- Prefer src/pages for routes and src/_client for client assets, retaining flat src compatibility.

- Exclude private/generated directories from dev watching and recover from ENOSPC using polling.

- Add final-page publication records for search plugins and configurable page discovery.
- Generate multilingual sitemap alternates from locale/translation metadata.
- Enable the installed Tailwind Vite plugin automatically and default dev to loopback/PORT/4321.

- Add the `ssg dev` / `ssg build` CLI with typed `ssg.config` discovery and `defineConfig`.
- Keep development output in the OS temporary directory and coordinate Vite/SSG shutdown.
- Add configurable MIME types, Markdown/JPEG XL defaults, development redirects and error pages/statuses.

## 0.2.0

- Publish development changes incrementally, preserving unchanged outputs and removing obsolete files while retaining complete hook inspection and collision checks.

- Consolidate content loading under the modern `PageHandler` contract and migrate documentation handlers/rendering.
- Add metadata, render, transform and pre-publication plugin phases, including staged file inspection and derived outputs.
- Share Vite production configuration, aliases, build plugins and server module graphs across pages, layouts, MDX and assets.

- Reject missing/non-directory source roots before preparing assets or publishing outputs.
- Standardize SSG errors as human-readable, actionable and JSON-serializable diagnostics with stable reasons and original causes.
- Use Vite's `rolldownOptions` and honor explicit top-level asset inputs.

- Rename the package from `@vincle/site` to `@vincle/ssg`.
- Add convention-based source routes, default JS/TS/JSX/TSX/Markdown/MDX handlers and multiple text/binary outputs.
- Share metadata between handlers, components, layouts and plugins, with per-source/output sitemap controls.
- Add inherited layouts with page overrides and configurable JSX runtimes.
- Prepare Vite assets and manifests with page outputs, detecting project configuration or private client entries.
- Retain the lower-level writer and generic discovery for existing consumer pipelines.

## 0.1.0

- Generate complete static sites from text and binary outputs, including async producers.
- Copy public resources, preserve external assets, and remove obsolete generated files.
- Reject invalid paths, symbolic copies, and file collisions.
- Prepare outputs before publication so production failures retain the previous site.

- Split built-in sitemaps at 50,000 URLs or 52,428,800 UTF-8 bytes and generate a bounded sitemap index when needed.
- Add `dev()` with Vite middleware, file watching, browser reload and error overlays, using isolated generated output.

- Release deleted development pages from MDX, Vite resolution and runner caches; clear owned caches on close and coalesce concurrent rebuild requests.

- Cache dev page rendering with import/layout/file dependency invalidation, `context.watch`, per-page opt-out, conservative extension policies and forced rebuilds. Publication and sitemap retain the complete output set.
