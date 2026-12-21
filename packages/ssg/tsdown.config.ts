import { defineConfig } from "tsdown";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/image.ts",
    "src/vite.ts",
    "src/cli.ts",
    "src/mdx.ts",
    "src/deploy.ts",
  ],
  format: ["esm"],
  dts: true,
  clean: true,
  platform: "node",
  outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
});
