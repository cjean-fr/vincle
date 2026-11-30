import { describe, expect, it } from "bun:test";

import { NS_HTML, NS_MATH, NS_SVG, type Namespace } from "./tag.js";
import { holeNamespace } from "./template-namespace.js";

/** The namespace of every hole, read from a template made fresh for each call. */
function holes(strings: string[], ns: Namespace = NS_HTML): Namespace[] {
  const out: Namespace[] = [];
  for (let i = 0; i < strings.length - 1; i++) out.push(holeNamespace([...strings], ns, i));
  return out;
}

describe("holeNamespace", () => {
  it("reads every hole in the placement namespace when the text cannot leave HTML", () => {
    expect(holes(["<div>", "</div>"])).toEqual([NS_HTML]);
    expect(holes(["<mat>", "<sv>", ""])).toEqual([NS_HTML, NS_HTML]);
    expect(holes(["<svx>", ""])).toEqual([NS_HTML]);
    expect(holes(["a < b", ""])).toEqual([NS_HTML]);
    expect(holes(["<div>", "</div>"], NS_SVG)).toEqual([NS_SVG]);
    expect(holes(["<div>", "</div>"], NS_MATH)).toEqual([NS_MATH]);
  });

  it("tracks svg and math elements opened and closed around holes", () => {
    expect(holes(["<svg>", "</svg>", ""])).toEqual([NS_SVG, NS_HTML]);
    expect(holes(["<math>", "</math>", ""])).toEqual([NS_MATH, NS_HTML]);
    expect(holes(["<SVG>", "</SVG>", ""])).toEqual([NS_SVG, NS_HTML]);
    expect(holes(["<Math>", "</Math>", ""])).toEqual([NS_MATH, NS_HTML]);
    expect(holes(["<p>", "<svg><g>", "</g></svg>", "</p>", ""])).toEqual([
      NS_HTML,
      NS_SVG,
      NS_HTML,
      NS_HTML,
    ]);
    expect(holes(["a < b <svg>", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["<<svg>", ""])).toEqual([NS_SVG]);
    expect(holes(["<svg></svg><svg>", ""])).toEqual([NS_SVG]);
  });

  it("finds a svg or math tag that is not first in a later string", () => {
    expect(holes(["<p>", "<math>", "</math>"])).toEqual([NS_HTML, NS_MATH]);
    expect(holes(["<p>", "<svg>", "</svg>"])).toEqual([NS_HTML, NS_SVG]);
    // A tag name split by a hole is not followed: only a split attribute list is.
    expect(holes(["<p>", "<mat", "h>", ""])).toEqual([NS_HTML, NS_HTML, NS_HTML]);
  });

  it("does not pop past the root on stray end tags", () => {
    expect(holes(["</div></div><svg>", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["</svg>", "<svg>", ""])).toEqual([NS_HTML, NS_SVG]);
  });

  it("switches back to HTML inside foreignObject, desc and title", () => {
    expect(holes(["<svg><foreignObject>", "</foreignObject>", "</svg>"])).toEqual([
      NS_HTML,
      NS_SVG,
    ]);
    expect(holes(["<svg><FOREIGNOBJECT>", "</FOREIGNOBJECT>", "</svg>"])).toEqual([
      NS_HTML,
      NS_SVG,
    ]);
    expect(holes(["<svg><desc>", "</desc><title>", "</title>", "</svg>"])).toEqual([
      NS_HTML,
      NS_HTML,
      NS_SVG,
    ]);
    expect(holes(["<svg><foreignObject><p>", "</p></foreignObject>", "</svg>"])).toEqual([
      NS_HTML,
      NS_SVG,
    ]);
  });

  it("reads MathML text integration points and annotation-xml", () => {
    for (const tag of ["mi", "mo", "mn", "ms", "mtext"]) {
      expect(holes([`<math><${tag}>`, `</${tag}>`, "</math>"])).toEqual([NS_HTML, NS_MATH]);
    }
    expect(holes(["<math><mrow>", "</mrow>", "</math>"])).toEqual([NS_MATH, NS_MATH]);
    expect(holes(["<math><annotation-xml>", "</annotation-xml>", "</math>"])).toEqual([
      NS_MATH,
      NS_MATH,
    ]);
  });

  it("reads the encoding attribute of annotation-xml in every quoting style", () => {
    const html = (attrs: string) =>
      holes([`<math><annotation-xml ${attrs}>`, "</annotation-xml>", "</math>"])[0];
    expect(html('encoding="text/html"')).toBe(NS_HTML);
    expect(html("encoding='text/html'")).toBe(NS_HTML);
    expect(html("encoding=text/html")).toBe(NS_HTML);
    expect(html('encoding = "text/html"')).toBe(NS_HTML);
    expect(html('encoding\n=\t"TEXT/HTML"')).toBe(NS_HTML);
    expect(html('encoding="application/xhtml+xml"')).toBe(NS_HTML);
    expect(html('ENCODING="text/html"')).toBe(NS_HTML);
    expect(html('id="a" encoding="text/html"')).toBe(NS_HTML);
    expect(html("id='a'encoding=text/html")).toBe(NS_HTML);
    expect(html('id="a"encoding="text/html"')).toBe(NS_HTML);
    expect(html("encoding=text/html id=a")).toBe(NS_HTML);
    expect(html('encoding="text/xml"')).toBe(NS_MATH);
    expect(html('encoding=""')).toBe(NS_MATH);
    expect(html("encoding")).toBe(NS_MATH);
    expect(html("encoding ")).toBe(NS_MATH);
    expect(html("encoding=")).toBe(NS_MATH);
    expect(html('xencoding="text/html"')).toBe(NS_MATH);
    expect(html('encodingx="text/html"')).toBe(NS_MATH);
    expect(html('data-encoding="text/html"')).toBe(NS_MATH);
    expect(html('id="x" encoding id=y')).toBe(NS_MATH);
    expect(html('encoding="text/html')).toBe(NS_MATH);
    expect(html('title="encoding" encoding="text/html"')).toBe(NS_HTML);
    expect(html('encoding="text/xml" encoding="text/html"')).toBe(NS_MATH);
    expect(html('encodingencoding="text/html"')).toBe(NS_MATH);
    expect(html('encoding encoding="text/html"')).toBe(NS_HTML);
    expect(html('x encoding="text/html"')).toBe(NS_HTML);
    expect(html('encoding\f=\r"text/html"')).toBe(NS_HTML);
  });

  it("does not read the encoding of other math elements", () => {
    expect(holes(['<math><mrow encoding="text/html">', "</mrow>", "</math>"])).toEqual([
      NS_MATH,
      NS_MATH,
    ]);
  });

  it("ends a start tag at the first > outside quotes", () => {
    expect(holes(['<svg><g title="><foreignObject>">', "</g></svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><g title='><foreignObject>'>", "</g></svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><g title='\"><foreignObject>\"'>", "</g></svg>"])).toEqual([NS_SVG]);
    expect(holes(['<svg><g title="a" id="b">', "</g>", "</svg>"])).toEqual([NS_SVG, NS_SVG]);
    expect(holes(["<svg><g a=\"1\" b='2'><foreignObject>", "</foreignObject></g></svg>"])).toEqual([
      NS_HTML,
    ]);
    expect(holes(['<svg><g a="1"><foreignObject>', "</foreignObject></g>", "</svg>"])).toEqual([
      NS_HTML,
      NS_SVG,
    ]);
  });

  it("reads a hole inside a start tag in the namespace of the parent", () => {
    expect(holes(['<svg><a href="', '">', "</a></svg>"])).toEqual([NS_SVG, NS_SVG]);
    expect(holes(['<div title="', '"><svg>', "</svg></div>"])).toEqual([NS_HTML, NS_SVG]);
    expect(holes(["<svg><foreignObject", ">", "</foreignObject>", "</svg>"])).toEqual([
      NS_SVG,
      NS_HTML,
      NS_SVG,
    ]);
    expect(holes(["<svg><foreignObject ", " >", "</foreignObject>", "</svg>"])).toEqual([
      NS_SVG,
      NS_HTML,
      NS_SVG,
    ]);
  });

  it("follows an annotation-xml start tag split by an attribute hole", () => {
    expect(
      holes(['<math><annotation-xml encoding="text/', 'html">', "</annotation-xml></math>"]),
    ).toEqual([NS_MATH, NS_MATH]);
    expect(
      holes(['<math><annotation-xml encoding="text/html" ', ">", "</annotation-xml></math>"]),
    ).toEqual([NS_MATH, NS_HTML]);
    expect(
      holes(['<math><annotation-xml id="', '" encoding="text/html">', "</annotation-xml></math>"]),
    ).toEqual([NS_MATH, NS_HTML]);
    expect(holes(['<math><annotation-xml encoding="', '">', "</annotation-xml></math>"])).toEqual([
      NS_MATH,
      NS_MATH,
    ]);
  });

  it("honours self-closing tags only outside HTML", () => {
    expect(holes(["<svg/>", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><g/>", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><foreignObject/>", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><foreignObject />", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><foreignObject a=b/>", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><foreignObject a=b / >", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(['<svg><foreignObject a="x/">', "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(['<svg><foreignObject a="/" b>', "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><foreignObject a/ b>", "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<math><mi/>", "</math>"])).toEqual([NS_MATH]);
    expect(holes(["<svg><svg/>", "</svg>", ""])).toEqual([NS_SVG, NS_HTML]);
  });

  it("does not open void elements", () => {
    expect(holes(["<div><svg></svg><br>", "</div>"])).toEqual([NS_HTML]);
    expect(holes(["<div><svg></svg><br/>", "</div>"])).toEqual([NS_HTML]);
    expect(holes(["<svg></svg><img src=x>", "</svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg></svg><IMG>", ""])).toEqual([NS_HTML]);
    expect(holes(["<svg></svg><div>", "</div>"])).toEqual([NS_HTML]);
  });

  it("skips comments, doctypes and processing instructions", () => {
    expect(holes(["<svg><!-- a --><g>", "</g></svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><!-- a --><foreignObject>", "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><!doctype x><foreignObject>", "</foreignObject></svg>"])).toEqual([
      NS_HTML,
    ]);
    expect(holes(["<svg><?x y?><foreignObject>", "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><!-- ", " -->", "</svg>"])).toEqual([NS_SVG, NS_SVG]);
  });

  it("ignores a < that does not start a tag", () => {
    expect(holes(["<svg>1 < 2 ", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg>1 <2><foreignObject>", "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg> < svg>", ""])).toEqual([NS_SVG]);
    expect(holes(["<svg><", ""])).toEqual([NS_SVG]);
    expect(holes(["<svg>a<Z>", "</Z></svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg><foreignObject>x<a>", "</a>y</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><foreignObject>x<z>", "</z>y</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><foreignObject>x<A>", "</A>y</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><foreignObject>x<Z>", "</Z>y</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><foreignObject>x<@>", "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><foreignObject>x<`>", "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><foreignObject>x<[>", "</foreignObject></svg>"])).toEqual([NS_HTML]);
    expect(holes(["<svg><foreignObject>x<{>", "</foreignObject></svg>"])).toEqual([NS_HTML]);
  });

  it("reads script and style bodies in HTML as raw text up to their closer", () => {
    expect(holes(["<svg></svg><script>", "</script>", ""])).toEqual([NS_HTML, NS_HTML]);
    expect(holes(["<svg></svg><script><svg>", "</script>", ""])).toEqual([NS_HTML, NS_HTML]);
    expect(holes(["<svg></svg><script>a<b>", "</SCRIPT>", ""])).toEqual([NS_HTML, NS_HTML]);
    expect(holes(["<svg></svg><SCRIPT>a<svg>", "</script>", ""])).toEqual([NS_HTML, NS_HTML]);
    expect(holes(["<svg></svg><style><svg>", "</style>", ""])).toEqual([NS_HTML, NS_HTML]);
    expect(holes(["<svg></svg><style><svg>", "</STYLE>", ""])).toEqual([NS_HTML, NS_HTML]);
    expect(holes(["<svg></svg><script>x", "y", "z</script>", ""])).toEqual([
      NS_HTML,
      NS_HTML,
      NS_HTML,
    ]);
    expect(holes(["<svg></svg><script>x</script><svg>", "</svg>"])).toEqual([NS_SVG]);
    expect(holes(["<svg></svg><script>x</script><p>", "</p>"])).toEqual([NS_HTML]);
    expect(holes(["<svg></svg><script></script><svg>", ""])).toEqual([NS_SVG]);
    expect(holes(["<svg></svg><script>1</script2><svg></script>", ""])).toEqual([NS_HTML]);
  });

  it("opens script and style as ordinary elements inside svg", () => {
    expect(holes(["<svg><script><g>", "</g></script>", "</svg>"])).toEqual([NS_SVG, NS_SVG]);
    expect(holes(["<svg><style><foreignObject>", "</foreignObject></style>", "</svg>"])).toEqual([
      NS_HTML,
      NS_SVG,
    ]);
  });

  it("starts from the placement namespace", () => {
    expect(holes(["", ""], NS_SVG)).toEqual([NS_SVG]);
    expect(holes(["", ""], NS_MATH)).toEqual([NS_MATH]);
    expect(holes(["<foreignObject>", "</foreignObject>", ""], NS_SVG)).toEqual([NS_HTML, NS_SVG]);
    expect(holes(["<mi>", "</mi>", ""], NS_MATH)).toEqual([NS_HTML, NS_MATH]);
    expect(holes(["<svg>", "</svg>", ""], NS_SVG)).toEqual([NS_SVG, NS_SVG]);
    expect(holes(["<div>", "</div>", ""], NS_SVG)).toEqual([NS_SVG, NS_SVG]);
  });

  it("answers the placement namespace for a hole the text does not have", () => {
    expect(holeNamespace(["<g>", "</g>"], NS_SVG, 3)).toBe(NS_SVG);
    expect(holeNamespace(["<g>", "</g>"], NS_MATH, 3)).toBe(NS_MATH);
    expect(holeNamespace(["<g>", "</g>"], NS_HTML, 3)).toBe(NS_HTML);
    expect(holeNamespace(["<svg>", "</svg>"], NS_HTML, 5)).toBe(NS_HTML);
    expect(holeNamespace(["<svg>"], NS_HTML, 0)).toBe(NS_HTML);
  });

  it("gives the same answers when the same template is read again", () => {
    const clean = ["<div>", "</div>"];
    for (let i = 0; i < 4; i++) expect(holeNamespace(clean, NS_HTML, 0)).toBe(NS_HTML);
    // The same array placed in svg is read again under svg rules, not from the HTML entry.
    expect(holeNamespace(clean, NS_SVG, 0)).toBe(NS_SVG);
    expect(holeNamespace(clean, NS_MATH, 0)).toBe(NS_MATH);
    expect(holeNamespace(clean, NS_HTML, 0)).toBe(NS_HTML);

    const foreign = ["<svg>", "</svg>", ""];
    for (let i = 0; i < 4; i++) {
      expect(holeNamespace(foreign, NS_HTML, 0)).toBe(NS_SVG);
      expect(holeNamespace(foreign, NS_HTML, 1)).toBe(NS_HTML);
    }
    expect(holeNamespace(foreign, NS_SVG, 1)).toBe(NS_SVG);
    expect(holeNamespace(foreign, NS_MATH, 1)).toBe(NS_MATH);
    expect(holeNamespace(foreign, NS_HTML, 1)).toBe(NS_HTML);
  });

  it("keeps clean templates apart from each other", () => {
    const a = ["<div>", "</div>"];
    const b = ["<p>", "</p>"];
    const c = ["<svg>", "</svg>"];
    expect(holeNamespace(a, NS_HTML, 0)).toBe(NS_HTML);
    expect(holeNamespace(b, NS_HTML, 0)).toBe(NS_HTML);
    expect(holeNamespace(c, NS_HTML, 0)).toBe(NS_SVG);
    expect(holeNamespace(a, NS_HTML, 0)).toBe(NS_HTML);
    expect(holeNamespace(b, NS_HTML, 0)).toBe(NS_HTML);
    expect(holeNamespace(c, NS_HTML, 0)).toBe(NS_SVG);
    expect(holeNamespace(a, NS_HTML, 0)).toBe(NS_HTML);
  });

  it("accepts array-likes", () => {
    const strings = { 0: "<svg>", 1: "</svg>", length: 2 };
    expect(holeNamespace(strings, NS_HTML, 0)).toBe(NS_SVG);
    const sparse = { 0: "<svg>", length: 3 };
    expect(holeNamespace(sparse, NS_HTML, 0)).toBe(NS_SVG);
    expect(holeNamespace(sparse, NS_HTML, 1)).toBe(NS_SVG);
    const sparseClean = { length: 2 };
    expect(holeNamespace(sparseClean, NS_HTML, 0)).toBe(NS_HTML);
  });
});
