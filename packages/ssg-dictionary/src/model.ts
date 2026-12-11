import { createHash } from "node:crypto";

export const vary = "Accept-Encoding, Available-Dictionary";
const magic = Buffer.from([0x5e, 0x2a, 0x4d, 0x18, 0x20, 0, 0, 0]);

export interface Dictionary {
  file: string;
  hash: string;
  bytes: number;
}

export interface Page {
  file: string;
  dcz: string;
  br: string;
  bytes: { html: number; br: number; dcz: number };
}

export interface Manifest {
  dictionary: Dictionary;
  pages: Page[];
}

/** Rank shared lines, never unique page content. Bound sampling and dictionary size. */
export function trainDictionary(pages: readonly Buffer[], limit: number): Buffer {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const unique = new Set(page.toString("latin1").split("\n"));
    for (const line of unique) {
      if (line.length >= 24 && line.length <= 4096) counts.set(line, (counts.get(line) ?? 0) + 1);
    }
  }
  const shared = [...counts].filter(([, n]) => n >= 2);
  shared.sort(([a, ac], [b, bc]) => bc * b.length - ac * a.length || (a < b ? -1 : 1));
  const selected: string[] = [];
  let bytes = 0;
  for (const [line] of shared) {
    if (bytes + line.length + 1 > limit) continue;
    selected.push(`${line}\n`);
    bytes += line.length + 1;
  }
  return Buffer.from(selected.join(""), "latin1");
}

export function identifyDictionary(bytes: Uint8Array): Dictionary {
  const digest = createHash("sha256").update(bytes).digest();
  return {
    file: `dictionary-${digest.toString("hex")}.dat`,
    hash: `:${digest.toString("base64")}:`,
    bytes: bytes.length,
  };
}

export function frameDcz(frame: Uint8Array, dictionary: Dictionary): Buffer {
  return Buffer.concat([magic, Buffer.from(dictionary.hash.slice(1, -1), "base64"), frame]);
}

function encodingQualities(header: string): Map<string, number> {
  const qualities = new Map<string, number>();
  for (const entry of header.split(",")) {
    const match =
      /^\s*([a-z0-9!#$%&'*+.^_`|~-]+)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(
        entry,
      );
    const token = match?.[1]?.toLowerCase();
    if (token) {
      const q = Number(match?.[2] ?? 1);
      qualities.set(token, Math.min(qualities.get(token) ?? 1, q));
    }
  }
  return qualities;
}

export function selectEncoding(
  headers: Headers,
  dictionary: Dictionary,
): "dcz" | "br" | "identity" | null {
  const q = encodingQualities(headers.get("accept-encoding") ?? "");
  // Dictionary transport requires the explicit dcz token and exact dictionary hash.
  const dcz = headers.get("available-dictionary") === dictionary.hash ? (q.get("dcz") ?? 0) : 0;
  const br = q.get("br") ?? q.get("*") ?? 0;
  const identity = q.get("identity") ?? (q.get("*") === 0 ? 0 : undefined);
  if (identity !== undefined && identity > Math.max(dcz, br)) return "identity";
  if (dcz > 0 && dcz >= br) return "dcz";
  if (br > 0) return "br";
  return identity === 0 ? null : "identity";
}

export function pageRoutes(file: string): string[] {
  const route = `/${file.split("/").map(encodeURIComponent).join("/")}`;
  if (route === "/index.html") return ["/", route];
  if (route.endsWith("/index.html")) {
    const directory = route.slice(0, -"index.html".length);
    return [directory, directory.slice(0, -1), route];
  }
  const bare = route.slice(0, -".html".length);
  return [bare, `${bare}/`, route];
}

export function dictionaryError(
  code: "INVALID_ARGUMENT" | "COMPRESSOR_MISSING" | "COMPRESSION_FAILED" | "EMPTY_DICTIONARY",
  message: string,
) {
  return Object.assign(new Error(message), { code: `ERR_VINCLE_DICTIONARY_${code}` });
}
