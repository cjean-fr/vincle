import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { DeployFile, DeployTarget } from "./types.js";

import { failure } from "../errors.js";
import { concurrently } from "./concurrency.js";
import { credential, request } from "./http.js";

export interface NetlifyOptions {
  /** Site ID, shown in the site's configuration. */
  siteId: string;
}

interface NetlifyDeploy {
  id: string;
  state: string;
  required?: string[] | null;
  error_message?: string | null;
}

interface NetlifyFile {
  path: string;
  sha: string;
}

/**
 * Deploy to a Netlify site, which receives only the contents it does not have
 * and publishes them at once. The token comes from NETLIFY_AUTH_TOKEN.
 */
export function netlify(options: NetlifyOptions): DeployTarget {
  return netlifyTarget(options, { api: "https://api.netlify.com/api/v1", interval: 1000 });
}

const POLL_LIMIT = 10 * 60 * 1000;

/** Internal: tests provide the API address and a short polling interval. */
export function netlifyTarget(
  { siteId }: NetlifyOptions,
  { api, interval }: { api: string; interval: number },
): DeployTarget {
  const name = `netlify:${siteId}`;
  const site = `/sites/${encodeURIComponent(siteId)}`;
  const send = async (
    method: string,
    path: string,
    body?: object | Uint8Array,
    accepted?: number,
  ) => {
    const token = credential("NETLIFY_AUTH_TOKEN", name);
    const binary = body instanceof Uint8Array;
    const response = await request(() =>
      fetch(api + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "user-agent": "vincle-ssg",
          ...(body
            ? { "content-type": binary ? "application/octet-stream" : "application/json" }
            : {}),
        },
        ...(body
          ? { body: binary ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) }
          : {}),
      }),
    );
    if (response.ok || response.status === accepted) return response;
    await response.body?.cancel();
    throw failure(`${method} ${path} failed: HTTP ${response.status}`, {
      reason: "DEPLOY_FAILED",
      hint:
        response.status === 401 || response.status === 403 || response.status === 404
          ? "Check siteId and that NETLIFY_AUTH_TOKEN belongs to an account with access to the site."
          : "Check the status of Netlify, then deploy again.",
      context: { target: name, status: response.status },
    });
  };

  /** Files of the published deploy, by path. */
  const published = async () => {
    const files = new Map<string, string>();
    for (let page = 1; ; page++) {
      const response = await send(
        "GET",
        `${site}/files?per_page=1000&page=${page}`,
        undefined,
        404,
      );
      // Nothing published yet; a wrong siteId is reported when the deploy is created.
      if (response.status === 404) return files;
      for (const file of (await response.json()) as NetlifyFile[])
        files.set(file.path.replace(/^\//, ""), file.sha);
      if (!/rel="?next"?/.test(response.headers.get("link") ?? "")) return files;
    }
  };

  const waitFor = async (deploy: NetlifyDeploy, states: readonly string[]) => {
    const started = performance.now();
    let current = deploy;
    while (!states.includes(current.state)) {
      if (current.state === "error" || current.state === "rejected")
        throw failure(`Netlify refused the deploy: ${current.error_message ?? current.state}`, {
          reason: "DEPLOY_FAILED",
          hint: "Open the deploy in Netlify for its log. The published site has not changed.",
          context: { target: name, deploy: deploy.id },
        });
      if (performance.now() - started > POLL_LIMIT)
        throw failure(`Netlify is still processing the deploy (${current.state}).`, {
          reason: "DEPLOY_FAILED",
          hint: "Follow the deploy in Netlify: it can still be published.",
          context: { target: name, deploy: deploy.id },
        });
      await delay(interval);
      const response = await send("GET", `${site}/deploys/${encodeURIComponent(deploy.id)}`);
      current = (await response.json()) as NetlifyDeploy;
    }
    return current;
  };

  return {
    name,
    async deploy({ files, dryRun }) {
      const digests = new Map<string, string>();
      const contents = new Map<string, DeployFile>();
      for (const { path } of files)
        if (/[#?]/.test(path))
          throw failure(`Netlify does not accept this file name: ${path}`, {
            reason: "DEPLOY_FAILED",
            hint: "Rename the file without # or ?.",
            context: { target: name, file: path },
          });
      await concurrently(files, 16, async (file) => {
        const digest = createHash("sha1")
          .update(await file.read())
          .digest("hex");
        digests.set(file.path, digest);
        contents.set(digest, file);
      });

      const previous = await published();
      const uploaded = files
        .map(({ path }) => path)
        .filter((path) => previous.get(path) !== digests.get(path));
      const removed = [...previous.keys()].filter((path) => !digests.has(path)).toSorted();
      const report = { uploaded, removed, unchanged: files.length - uploaded.length };
      if (dryRun || (!uploaded.length && !removed.length)) return report;

      const manifest = Object.fromEntries([...digests].map(([path, sha]) => [`/${path}`, sha]));
      const response = await send("POST", `${site}/deploys`, { files: manifest, async: true });
      const created = (await response.json()) as NetlifyDeploy;
      const prepared = await waitFor(created, ["prepared", "uploading", "uploaded", "ready"]);
      // One upload per content, whichever path carries it.
      await concurrently(prepared.required ?? [], 8, async (digest) => {
        const file = contents.get(digest);
        if (!file) return;
        const path = file.path.split("/").map(encodeURIComponent).join("/");
        const id = encodeURIComponent(created.id);
        const upload = await send("PUT", `/deploys/${id}/files/${path}`, await file.read());
        await upload.body?.cancel();
      });
      await waitFor(prepared, ["ready"]);
      return report;
    },
  };
}
