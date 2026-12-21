import path from "node:path";

import type { DeployTarget } from "./types.js";

import { failure } from "../errors.js";
import { resolveMimeTypes, type MimeTypes } from "../mime.js";
import { isValidRelativePath } from "../outputs.js";
import { concurrently } from "./concurrency.js";
import { fileTarget } from "./file-target.js";
import { credential, request } from "./http.js";
import { encodeKey, signedHeaders } from "./sigv4.js";

export interface S3Options {
  bucket: string;
  /** The bucket's region; `auto` for Cloudflare R2. */
  region: string;
  /** Endpoint of an S3-compatible service, such as `https://<account>.r2.cloudflarestorage.com`. */
  endpoint?: string;
  /** Directory of the bucket that holds the site, such as `docs`. */
  prefix?: string;
  /** `Cache-Control` of each file; undefined sends none. */
  cacheControl?(path: string): string | undefined;
  /** Add or override content types by extension. */
  mimeTypes?: MimeTypes;
}

/**
 * Deploy to an S3 bucket or a compatible service. Credentials come from
 * AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and, when temporary, AWS_SESSION_TOKEN.
 */
export function s3(options: S3Options): DeployTarget {
  const { bucket, region, prefix, cacheControl } = options;
  const name = `s3://${bucket}${prefix ? `/${prefix}` : ""}`;
  if (prefix !== undefined && !isValidRelativePath(prefix))
    throw failure(`Invalid S3 prefix: ${JSON.stringify(prefix)}`, {
      reason: "INVALID_CONFIG",
      hint: "Use a relative path without a leading or trailing slash, such as docs/v2, or omit prefix.",
      context: { bucket, prefix },
    });
  const mimeTypes = resolveMimeTypes(options.mimeTypes);
  // A dot in a virtual-hosted bucket name does not match the service's certificate.
  const base = options.endpoint
    ? `${options.endpoint.replace(/\/+$/, "")}/${bucket}`
    : bucket.includes(".")
      ? `https://s3.${region}.amazonaws.com/${bucket}`
      : `https://${bucket}.s3.${region}.amazonaws.com`;

  const objectHeaders = (file: string): Record<string, string> => {
    const cache = cacheControl?.(file);
    return {
      "content-type":
        mimeTypes[path.posix.extname(file).toLowerCase()] ?? "application/octet-stream",
      ...(cache === undefined ? {} : { "cache-control": cache }),
    };
  };
  const credentials = () => ({
    accessKeyId: credential("AWS_ACCESS_KEY_ID", name),
    secretAccessKey: credential("AWS_SECRET_ACCESS_KEY", name),
    sessionToken: process.env["AWS_SESSION_TOKEN"],
  });
  const send = async (
    method: "GET" | "PUT" | "DELETE",
    file: string,
    body?: Uint8Array,
    headers?: Record<string, string>,
  ): Promise<Response> => {
    const url = new URL(`${base}/${encodeKey(prefix ? `${prefix}/${file}` : file)}`);
    const response = await request(() =>
      fetch(url, {
        method,
        headers: signedHeaders(
          { method, url, headers, body, region, date: new Date() },
          credentials(),
        ),
        ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}),
      }),
    );
    if (response.ok || (response.status === 404 && method !== "PUT")) return response;
    const code = /<Code>([^<]*)<\/Code>/.exec(await response.text())?.[1];
    throw failure(`${method} ${file} failed: HTTP ${response.status}${code ? ` ${code}` : ""}`, {
      reason: "DEPLOY_FAILED",
      hint:
        response.status === 403
          ? "Check the credentials and allow s3:GetObject, s3:PutObject, s3:DeleteObject and s3:ListBucket. Without s3:ListBucket, S3 also answers 403 for a file that does not exist yet."
          : "Check bucket, region and endpoint, then deploy again.",
      context: { target: name, file, status: response.status },
    });
  };
  return fileTarget({
    name,
    attributes: (file) => JSON.stringify(objectHeaders(file)),
    check: () => void credentials(),
    async read(file) {
      const response = await send("GET", file);
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
      // A missing file and a missing bucket are both 404.
      if ((await response.text()).includes("<Code>NoSuchBucket</Code>"))
        throw failure(`The bucket does not exist: ${bucket}`, {
          reason: "DEPLOY_FAILED",
          hint: "Create the bucket, or fix bucket, region and endpoint.",
          context: { target: name },
        });
      return undefined;
    },
    write: (files) =>
      concurrently(files, 16, async (file) => {
        const response = await send(
          "PUT",
          file.path,
          await file.read(),
          // The record changes on every deployment and must never be served from a cache.
          file.source ? objectHeaders(file.path) : { "cache-control": "no-store" },
        );
        await response.body?.cancel();
      }),
    remove: (files) =>
      concurrently(files, 16, async (file) => {
        await (await send("DELETE", file)).body?.cancel();
      }),
  });
}
