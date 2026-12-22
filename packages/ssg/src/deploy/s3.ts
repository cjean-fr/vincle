import path from "node:path";

import type { DeployTarget, IncrementalState } from "./types.js";

import { failure } from "../errors.js";
import { resolveMimeTypes, type MimeTypes } from "../mime.js";
import { isValidRelativePath } from "../outputs.js";
import { concurrently } from "./concurrency.js";
import { fileTarget } from "./file-target.js";
import { credential, request } from "./http.js";
import { encodeKey, signedHeaders } from "./sigv4.js";

interface S3Connection {
  bucket: string;
  /** The bucket's region; `auto` for Cloudflare R2. */
  region: string;
  /** Endpoint of an S3-compatible service, such as `https://<account>.r2.cloudflarestorage.com`. */
  endpoint?: string;
}

export interface S3Options extends S3Connection {
  /** Directory of the bucket that holds the site, such as `docs`. */
  prefix?: string;
  /** `Cache-Control` of each file; undefined sends none. */
  cacheControl?(path: string): string | undefined;
  /** Add or override content types by extension. */
  mimeTypes?: MimeTypes;
}

export interface S3StateOptions extends S3Connection {
  /** One object key in a private bucket, unique to this deployment target. */
  key: string;
}

const stateBuckets = new WeakMap<IncrementalState, string>();

function s3Client(options: S3Connection, name: string) {
  const { bucket, region } = options;
  // A dot in a virtual-hosted bucket name does not match the service's certificate.
  const base = options.endpoint
    ? `${options.endpoint.replace(/\/+$/, "")}/${bucket}`
    : bucket.includes(".")
      ? `https://s3.${region}.amazonaws.com/${bucket}`
      : `https://${bucket}.s3.${region}.amazonaws.com`;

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
    const url = new URL(`${base}/${encodeKey(file)}`);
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
  return {
    check: () => void credentials(),
    send,
    async read(file: string) {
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
  };
}

/**
 * Deploy to an S3 bucket or a compatible service. Credentials come from
 * AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and, when temporary, AWS_SESSION_TOKEN.
 */
export function s3(options: S3Options): DeployTarget {
  const { bucket, prefix, cacheControl } = options;
  const name = `s3://${bucket}${prefix ? `/${prefix}` : ""}`;
  if (prefix !== undefined && !isValidRelativePath(prefix))
    throw failure(`Invalid S3 prefix: ${JSON.stringify(prefix)}`, {
      reason: "INVALID_CONFIG",
      hint: "Use a relative path without a leading or trailing slash, such as docs/v2, or omit prefix.",
      context: { bucket, prefix },
    });
  const mimeTypes = resolveMimeTypes(options.mimeTypes);
  const objectHeaders = (file: string): Record<string, string> => {
    const cache = cacheControl?.(file);
    return {
      "content-type":
        mimeTypes[path.posix.extname(file).toLowerCase()] ?? "application/octet-stream",
      ...(cache === undefined ? {} : { "cache-control": cache }),
    };
  };
  const client = s3Client(options, name);
  const key = (file: string) => (prefix ? `${prefix}/${file}` : file);
  return fileTarget({
    name,
    attributes: (file) => JSON.stringify(objectHeaders(file)),
    check({ incrementalState }) {
      if (incrementalState && stateBuckets.get(incrementalState) === bucket)
        throw failure("The incremental state and the site must use different S3 buckets.", {
          reason: "DEPLOY_FAILED",
          hint: "Choose a private bucket for incrementalState, not another prefix in the site bucket.",
          context: { bucket },
        });
      client.check();
    },
    write: (files) =>
      concurrently(files, 16, async (file) => {
        const response = await client.send(
          "PUT",
          key(file.path),
          await file.read(),
          objectHeaders(file.path),
        );
        await response.body?.cancel();
      }),
    remove: (files) =>
      concurrently(files, 16, async (file) => {
        await (await client.send("DELETE", key(file))).body?.cancel();
      }),
  });
}

/** Store one deployment record in a private S3 or compatible bucket. */
export function s3State(options: S3StateOptions): IncrementalState {
  const { bucket, key } = options;
  if (!isValidRelativePath(key))
    throw failure(`Invalid S3 deployment state key: ${JSON.stringify(key)}`, {
      reason: "INVALID_CONFIG",
      hint: "Use a relative object key, such as docs/deploy.json.",
      context: { bucket, key },
    });
  const name = `s3://${bucket}/${key}`;
  const client = s3Client(options, name);
  const state: IncrementalState = {
    name,
    read: () => client.read(key),
    async write(content) {
      const response = await client.send("PUT", key, content, {
        "cache-control": "no-store",
        "content-type": "application/json",
      });
      await response.body?.cancel();
    },
  };
  stateBuckets.set(state, bucket);
  return state;
}
