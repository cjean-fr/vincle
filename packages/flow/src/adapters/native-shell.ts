const TEMPLATE_TAG = /<template/i;

/** Elements whose content the parser reads as text: what looks like a tag in there is not one. */
const TEXT_ELEMENTS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
]);

/** The attributes the browser code acts on. */
const ACTIVE_ATTRIBUTES = new Set(["for", "data-for", "src"]);

const SPACE = 1;
const GREATER = 2;
const SLASH = 4;
const EQUALS = 8;
/** The class of each character that delimits something in a tag; the others have none. */
const CLASS = new Uint8Array(128);
for (const space of " \n\r\t\f") CLASS[space.charCodeAt(0)] = SPACE;
CLASS[">".charCodeAt(0)] = GREATER;
CLASS["/".charCodeAt(0)] = SLASH;
CLASS["=".charCodeAt(0)] = EQUALS;

interface Tag {
  name: string;
  closing: boolean;
  /** Start and end of each attribute name, read for a template only. */
  attributes: Array<[start: number, end: number]>;
  end: number;
}

/** Keep partially implemented native patching from consuming templates owned by the polyfill. */
export function prepareNativeTemplates(html: string): { html: string; active: boolean } {
  // Only a template start tag can change the answer; most shells hold none.
  if (!TEMPLATE_TAG.test(html)) return { html, active: false };
  const targets: number[] = [];
  let active = false;
  let depth = 0;
  for (const { closing, attributes } of templateTags(html)) {
    if (closing) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    for (const [start, end] of attributes) {
      const name = html.slice(start, end).toLowerCase();
      if (name === "for") targets.push(start);
      // A template inside another is inert: nothing to run until it is cloned.
      if (depth === 0 && ACTIVE_ATTRIBUTES.has(name)) active = true;
    }
    depth++;
  }
  return { html: prefixTargets(html, targets), active };
}

/** The template tags of the document, except in a comment or in an element read as text. */
function templateTags(html: string): Tag[] {
  const found: Tag[] = [];
  let at = html.indexOf("<");
  while (at !== -1) {
    let from: number;
    if (html.startsWith("<!--", at)) {
      // From the opening dashes: the parser reads `<!-->` as a whole comment.
      from = endOf(html, "-->", at + 2);
    } else {
      const tag = readTag(html, at);
      if (tag.name === "template") found.push(tag);
      from = tag.closing ? tag.end : skipText(html, tag);
    }
    at = html.indexOf("<", from);
  }
  return found;
}

function readTag(html: string, start: number): Tag {
  const closing = html[start + 1] === "/";
  const nameStart = start + (closing ? 2 : 1);
  const nameEnd = until(html, nameStart, SPACE | GREATER | SLASH);
  const name = html.slice(nameStart, nameEnd).toLowerCase();
  const attributes: Tag["attributes"] = [];
  // A lone `<` is text: whatever follows it can still open a tag.
  if (name === "") return { name, closing, attributes, end: nameEnd };

  let i = skip(html, nameEnd, SPACE | SLASH);
  while (i < html.length && html[i] !== ">") {
    const end = until(html, i, SPACE | GREATER | SLASH | EQUALS);
    if (name === "template") attributes.push([i, end]);
    i = skip(html, skipValue(html, end), SPACE | SLASH);
  }
  return { name, closing, attributes, end: i + 1 };
}

/** The end of an attribute's value, or of its name when it has none. */
function skipValue(html: string, nameEnd: number): number {
  const equals = skip(html, nameEnd, SPACE);
  if (html[equals] !== "=") return equals;
  const start = skip(html, equals + 1, SPACE);
  const quote = html[start];
  if (quote === '"' || quote === "'") return endOf(html, quote, start + 1);
  return until(html, start, SPACE | GREATER);
}

/** Where to read on after a start tag: past its content when the parser reads that as text. */
function skipText(html: string, { name, end }: Tag): number {
  if (name === "plaintext") return html.length;
  if (!TEXT_ELEMENTS.has(name)) return end;
  for (let at = html.indexOf("</", end); at !== -1; at = html.indexOf("</", at + 2)) {
    const closer = html.slice(at + 2, until(html, at + 2, SPACE | GREATER | SLASH));
    if (closer.toLowerCase() === name) return at;
  }
  return html.length;
}

function prefixTargets(html: string, targets: number[]): string {
  let out = "";
  let from = 0;
  for (const target of targets) {
    out += html.slice(from, target) + "data-";
    from = target;
  }
  return out + html.slice(from);
}

/** The first character at or after `from` that belongs to one of `classes`. */
function until(html: string, from: number, classes: number): number {
  let i = from;
  while (i < html.length && !(CLASS[html.charCodeAt(i)]! & classes)) i++;
  return i;
}

/** The first character at or after `from` that belongs to none of `classes`. */
function skip(html: string, from: number, classes: number): number {
  let i = from;
  while (CLASS[html.charCodeAt(i)]! & classes) i++;
  return i;
}

/** Just past the next `mark`, or the end of the document without one. */
function endOf(html: string, mark: string, from: number): number {
  const at = html.indexOf(mark, from);
  return at === -1 ? html.length : at + mark.length;
}
