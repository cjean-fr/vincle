# Internal SSG dictionary compression experiment

This private, opt-in workspace package runs **after** static HTML has been generated. It does not change `@vincle/ssg`, build or deploy the docs, or modify the input site. Only use it with public, static content.

Install Bun and the `zstd` CLI. Run from the repository root (the output's parent must exist, and the output directory must be new and outside the built site):

```sh
bun packages/ssg-dictionary/src/generate.ts --site /path/to/dist --out /tmp/dictionary-build
bun packages/ssg-dictionary/src/preview.ts --site /path/to/dist --out /tmp/dictionary-build
```

The generator writes a content-addressed dictionary, Brotli and `dcz` variants, and a manifest of paths and payload sizes. `--max-dictionary` sets the byte budget (default 8 KiB, maximum 64 KiB); the actual size can be smaller. The reported break-even is the number of already-negotiated `dcz` responses at the **average** Brotli savings needed to repay the dictionary. It ignores request headers, latency, cache misses and actual navigation patterns. It is not a deployment recommendation.

The preview is a loopback-only test server, not a production server. Open it in a browser with a fresh profile: the first navigation normally gets Brotli and fetches the dictionary separately. A later document request can use `dcz` only if it explicitly accepts it and advertises the current SHA-256 hash. A browser without the dictionary or without `dcz` uses Brotli if accepted, otherwise the original HTML if allowed. Both encoding and dictionary request headers are in `Vary`. The dictionary URL changes when its bytes change and can be cached as immutable.

Before deployment, verify which host can correctly serve these variants, including caches and dictionary rotation. Compare realistic first-visit and repeat paths, including the dictionary transfer, against the host's normal compression. Do not enable it merely because the `dcz` files are smaller.

## What the experiments measured

The original standalone prototype (`1f0fa21`) verified a byte-exact local
Chrome round trip. With its 64 KiB dictionary, cached-dictionary HTML was
about 27% smaller, but it took roughly 34 page views to repay the dictionary
on that docs snapshot. Those figures describe the prototype, not this package.
They do not establish a production cache hit rate or a latency gain.
