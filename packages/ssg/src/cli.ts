import { access } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfigFromFile, mergeConfig, type ConfigEnv } from "vite";

import type { SsgConfig, SsgConfigEnv } from "./config.js";

import { buildIncremental, build, buildSummary } from "./build.js";
import { deploySummary, runDeploy } from "./deploy/run.js";
import { dev } from "./dev.js";
import { diagnose, failure } from "./errors.js";

const invalidCommand = (message: string) =>
  failure(message, {
    reason: "INVALID_CONFIG",
    hint: "Run ssg --help for supported commands and options.",
    context: { phase: "cli" },
  });

const help = `Usage: ssg <dev|generate|deploy> [options]

  --config <file>  Use a specific SSG configuration
  --root <path>    Project directory (default: current directory)
  --mode <name>    Configuration mode (default: development or production)
  --no-incremental Render every page instead of reusing unchanged ones
  --dry-run       List what ssg deploy would send, without sending it
  --force         Send every file, unchanged ones included
  --port <number> Development server port
  --host <host>   Development server address
  --help          Show this help

Automatically loads ssg.config.ts (also .mts, .js, .mjs, .cts and .cjs).
"ssg build" is deprecated: use "ssg generate".
`;

/** Parse and validate command-line inputs before loading project configuration. */
function cliArguments(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    allowNegative: true,
    options: {
      config: { type: "string" },
      root: { type: "string" },
      mode: { type: "string" },
      incremental: { type: "boolean" },
      "dry-run": { type: "boolean" },
      force: { type: "boolean" },
      port: { type: "string" },
      host: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || !positionals.length) {
    console.log(help);
    return;
  }
  const requested = positionals[0];
  if (
    positionals.length !== 1 ||
    (requested !== "dev" &&
      requested !== "generate" &&
      requested !== "deploy" &&
      requested !== "build")
  )
    throw invalidCommand("Expected ssg dev, ssg generate or ssg deploy. Run ssg --help.");
  if (requested === "build")
    console.warn('Warning: "ssg build" is deprecated and will be removed. Use "ssg generate".');
  const command = requested === "build" ? "generate" : requested;
  if (command !== "dev" && (values.port !== undefined || values.host !== undefined))
    throw invalidCommand("--port and --host apply only to ssg dev.");
  if (command !== "generate" && values.incremental !== undefined)
    throw invalidCommand("--incremental and --no-incremental apply only to ssg generate.");
  if (command !== "deploy" && (values["dry-run"] !== undefined || values.force !== undefined))
    throw invalidCommand("--dry-run and --force apply only to ssg deploy.");
  const port = values.port === undefined ? undefined : Number(values.port);
  if (
    port !== undefined &&
    (!/^\d+$/.test(values.port!) || !Number.isInteger(port) || port < 0 || port > 65535)
  )
    throw invalidCommand("--port must be an integer between 0 and 65535.");
  return { values, command, port };
}

export async function runCli(args: string[]): Promise<void> {
  const parsed = cliArguments(args);
  if (!parsed) return;
  const { values, command, port } = parsed;
  const root = path.resolve(values.root ?? process.cwd());
  const mode = values.mode ?? (command === "dev" ? "development" : "production");
  const files = new Set<string>();
  const config = await loadSsgConfig(
    root,
    { command: command === "dev" ? "serve" : command, mode },
    values.config,
    files,
  );
  const { dev: development, incremental = true, deploy, incrementalState, ...shared } = config;
  const projectRoot = values.root ? root : path.resolve(root, shared.root ?? ".");
  process.chdir(projectRoot);
  if (command === "deploy") {
    if (!deploy) throw invalidCommand("No deployment target: set deploy in ssg.config.ts.");
    const started = performance.now();
    const dryRun = values["dry-run"] === true;
    const report = await runDeploy(deploy, path.resolve(projectRoot, shared.out ?? "dist"), {
      dryRun,
      force: values.force === true,
      ...(incrementalState === undefined ? {} : { incrementalState }),
    });
    console.log(deploySummary(deploy.name, report, performance.now() - started, dryRun));
    return;
  }
  if (command === "generate") {
    const started = performance.now();
    const options = { ...shared, root: projectRoot };
    const result =
      (values.incremental ?? incremental)
        ? await buildIncremental(options, { files: [...files], mode })
        : { ...(await build(options)), reused: 0 };
    console.log(buildSummary(result.files, performance.now() - started, result.reused));
    return;
  }
  const serverPromise = dev({
    ...shared,
    ...development,
    root: projectRoot,
    vite: mergeConfig(development?.vite ?? {}, {
      mode: values.mode ?? "development",
      server: {
        ...(port === undefined ? {} : { port }),
        ...(values.host === undefined ? {} : { host: values.host }),
      },
    }),
  });
  await serveCli(serverPromise);
}

/** Keep startup and signal-driven shutdown in one lifecycle. */
async function serveCli(serverPromise: ReturnType<typeof dev>): Promise<void> {
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    // Vite can complete its signal handler first; normal shutdown is successful.
    process.exitCode = 0;
    try {
      await (await serverPromise).close();
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const server = await serverPromise;
    if (!stopping) server.vite.printUrls();
  } catch (error) {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    throw error;
  }
}

const names = [
  "ssg.config.ts",
  "ssg.config.mts",
  "ssg.config.js",
  "ssg.config.mjs",
  "ssg.config.cts",
  "ssg.config.cjs",
];

export async function loadSsgConfig(
  root: string,
  env: SsgConfigEnv,
  explicit?: string,
  /** Receives the configuration file and its imports. */
  files?: Set<string>,
): Promise<SsgConfig> {
  return diagnose(
    async () => {
      let file: string | undefined;
      for (const name of explicit ? [explicit] : names) {
        const candidate = path.resolve(root, name);
        try {
          await access(candidate);
          file = candidate;
          break;
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
          throw error;
        }
      }
      if (!file) {
        if (!explicit) return {};
        throw failure("The specified SSG configuration does not exist", {
          reason: "INVALID_CONFIG",
          hint: "Check --config or create an ssg.config.ts file.",
          context: { file: path.resolve(root, explicit) },
        });
      }
      // Vite only forwards the environment to the config factory; "generate" is ours.
      const loaded = await loadConfigFromFile(env as ConfigEnv, file, root, "silent");
      if (!loaded)
        throw failure("The SSG configuration could not be loaded", {
          reason: "INVALID_CONFIG",
          hint: "Check the configuration file and its default export.",
          context: { file },
        });
      for (const dependency of [loaded.path, ...loaded.dependencies])
        files?.add(path.resolve(root, dependency));
      return loaded.config as SsgConfig;
    },
    "Could not load SSG configuration",
    {
      reason: "INVALID_CONFIG",
      hint: "Export a configuration object or a function using defineConfig from @vincle/ssg.",
      context: { root, phase: "config" },
    },
  );
}
