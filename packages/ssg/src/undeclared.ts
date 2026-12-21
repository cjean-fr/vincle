/**
 * Inputs a cached render cannot see. `context.watch` and imports declare files;
 * these read something else, so the page is rendered on every build unless its
 * author sets `meta.incremental: true`.
 */
const imports =
  /\b(?:from|import|require)\s*\(?\s*["'](?:(?:node:)?(?:fs|fs\/promises|child_process|https?|net|os|process)|(?:node|bun):sqlite|bun)["']/;
const reads =
  /\bimport\.meta\.glob\b|\bdiscoverPages\b|\bfetch\s*\(|\bprocess\.env\b|\}\s*=\s*process\b|\b(?:Bun|Deno)\.|\bDate\.now\s*\(|\bDate\s*\(\s*\)|\bTemporal\.Now\b|\bnew Date\b(?!\s*\(\s*[^\s)])|\bMath\.random\s*\(|\brandomUUID\s*\(/;
const strings = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;

export function readsUndeclaredInput(code: string): boolean {
  return imports.test(code) || reads.test(code);
}

/** Compiled MDX holds its code samples as string literals, which read nothing. */
export function compiledReadsUndeclaredInput(code: string): boolean {
  return imports.test(code) || reads.test(code.replace(strings, '""'));
}
