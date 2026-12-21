import { describe, expect, it } from "bun:test";

import { prepareNativeTemplates } from "./native-shell.js";

// Native must own its templates even when the browser implements only part of WICG.
describe("native template preparation", () => {
  it("protects target attributes while preserving values and unrelated markup", () => {
    const html =
      '<label for="field">Label</label><template data-note="a > b" FOR="nav" src="/nav.html"></template>';
    expect(prepareNativeTemplates(html)).toEqual({
      html: '<label for="field">Label</label><template data-note="a > b" data-FOR="nav" src="/nav.html"></template>',
      active: true,
    });
  });

  it("detects src-only and empty-for includes and stays idempotent", () => {
    for (const html of [
      '<template src="/nav.html"></template>',
      '<template for=""></template>',
      '<TEMPLATE for="nav"></TEMPLATE>',
    ]) {
      const prepared = prepareNativeTemplates(html);
      expect(prepared.active).toBe(true);
      expect(prepareNativeTemplates(prepared.html)).toEqual(prepared);
    }
  });

  it("reads attributes however they are written", () => {
    for (const [html, expected] of [
      ["<template\nfor=a>", "<template\ndata-for=a>"],
      ["<template\tid=x/y\ffor=a>", "<template\tid=x/y\fdata-for=a>"],
      ["<template hidden/for = 'a>b' >", "<template hidden/data-for = 'a>b' >"],
      ['<template id\r= "for" for>', '<template id\r= "for" data-for>'],
      ["<template é for=a>", "<template é data-for=a>"],
    ] as const) {
      expect(prepareNativeTemplates(html)).toEqual({ html: expected, active: true });
    }
    const other = "<template form=a data-format=b x=for y=src></template>";
    expect(prepareNativeTemplates(other)).toEqual({ html: other, active: false });
  });

  it("knows which templates are inside another", () => {
    const inert = (inner: string) => `<template id="t">${inner}</template>`;
    const include = '<template src="/a"></template>';
    for (const [html, active] of [
      [inert(include), false],
      [inert(inert("") + include), false],
      [inert("") + include, true],
      ["</template>" + inert(include), false],
      ["</template>" + include, true],
    ] as const) {
      expect(prepareNativeTemplates(html).active).toBe(active);
    }
  });

  it("reads on after a comment and after an element read as text", () => {
    for (const before of [
      "<!-- < > -->",
      "<!---->",
      "<!-->",
      "<!--->",
      "<script>a</b></SCRIPT\n>",
      "</title>",
      "</>",
    ]) {
      expect(prepareNativeTemplates(`${before}<template for=a>`)).toEqual({
        html: `${before}<template data-for=a>`,
        active: true,
      });
    }
  });

  it("finds a template after characters that change length in lower case", () => {
    expect(
      prepareNativeTemplates('<p>İstanbul</p><template for="nav" src="/n"></template>'),
    ).toEqual({
      html: '<p>İstanbul</p><template data-for="nav" src="/n"></template>',
      active: true,
    });
  });

  it("finds a template after a < that opens no tag", () => {
    expect(prepareNativeTemplates('1 < 2 <template for="nav"></template>').html).toBe(
      '1 < 2 <template data-for="nav"></template>',
    );
  });

  it("stops where the parser would: an unclosed quote, comment, script or a plaintext", () => {
    for (const open of [
      '<a title="',
      "<a title='",
      "<!-- ",
      "<script>",
      "<title>",
      "<plaintext>",
    ]) {
      const html = `${open}<template for=nav></template>`;
      expect(prepareNativeTemplates(html)).toEqual({ html, active: false });
    }
  });

  it("returns on a document that ends inside a tag", () => {
    for (const end of [
      "<",
      "</",
      "<di",
      "<div cla",
      "<div class=",
      "<div class=a",
      "<script>a</scr",
    ]) {
      const html = `<template></template>${end}`;
      expect(prepareNativeTemplates(html)).toEqual({ html, active: false });
    }
  });

  it("keeps inert templates free of runtime requirements", () => {
    expect(
      prepareNativeTemplates('<template><template for="nav" src="/nav.html"></template></template>')
        .active,
    ).toBe(false);
    expect(prepareNativeTemplates("<template><p>Saved content</p></template>").active).toBe(false);
  });

  it("ignores template text in comments, attributes, scripts, styles and textareas", () => {
    for (const html of [
      '<!-- <template for="nav" src="/nav.html"> -->',
      '<!-- > <template for="nav" src="/nav.html"> -->',
      "<div data-note='> <template for=nav src=/nav.html>'></div>",
      '<div data-note="<template for=nav src=/nav.html>"></div>',
      '<script>const text = "<template for=nav src=/nav.html>";</script>',
      '<script>const text = "</scripture><template for=nav src=/nav.html>";</script>',
      '<style>p::after { content: "<template for=nav>" }</style>',
      '<textarea><template for="nav" src="/nav.html"></textarea>',
    ]) {
      expect(prepareNativeTemplates(html)).toEqual({ html, active: false });
    }
  });
});
