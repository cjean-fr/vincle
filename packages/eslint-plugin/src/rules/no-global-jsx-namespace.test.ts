import * as parser from "@typescript-eslint/parser";
import { RuleTester } from "@typescript-eslint/rule-tester";

import { noGlobalJsxNamespace } from "./no-global-jsx-namespace";

const ruleTester = new RuleTester({
  languageOptions: {
    parser,
  },
});

ruleTester.run("no-global-jsx-namespace", noGlobalJsxNamespace, {
  valid: [
    // `JSX` explicitly imported from @vincle/core → not the global one.
    'import { JSX } from "@vincle/core";\ntype A = JSX.Element;',
    'import type { JSX } from "@vincle/core";\ntype A = JSX.IntrinsicElements["div"];',
    // The recommended public annotation.
    'import type { VNode } from "@vincle/core";\ntype A = VNode;',
    // A local binding named JSX shadows the global.
    "declare namespace JSX {\n  type Element = unknown;\n}\ntype A = JSX.Element;",
    // Unrelated type references.
    "type A = string;",
    "type A = Array<number>;",
  ],
  invalid: [
    {
      code: "type A = JSX.Element;",
      output: 'import type { JSX } from "@vincle/core";\ntype A = JSX.Element;',
      errors: [
        {
          messageId: "preferImportedJsx",
          suggestions: [
            {
              messageId: "useVNode",
              output: 'import type { VNode } from "@vincle/core";\ntype A = VNode;',
            },
          ],
        },
      ],
    },
    {
      // Non-Element member → import auto-fix, but no VNode suggestion.
      code: 'let x: JSX.IntrinsicElements["div"];',
      output: 'import type { JSX } from "@vincle/core";\nlet x: JSX.IntrinsicElements["div"];',
      errors: [{ messageId: "preferImportedJsx" }],
    },
    {
      code: "function f(): JSX.Element {\n  return null as never;\n}",
      output:
        'import type { JSX } from "@vincle/core";\nfunction f(): JSX.Element {\n  return null as never;\n}',
      errors: [
        {
          messageId: "preferImportedJsx",
          suggestions: [
            {
              messageId: "useVNode",
              output:
                'import type { VNode } from "@vincle/core";\nfunction f(): VNode {\n  return null as never;\n}',
            },
          ],
        },
      ],
    },
    // The import goes below what only counts at the top of a file.
    ...[
      "/** @jsxImportSource @vincle/core */",
      "/** The list. */\n// @ts-nocheck",
      '/// <reference types="node" />',
      "#!/usr/bin/env bun",
      '"use strict";',
      '// @ts-expect-error untyped\nimport list from "list";\nimport "./setup";',
    ].map((top) => ({
      code: `${top}\ntype A = JSX.Fragment;`,
      output: `${top}\nimport type { JSX } from "@vincle/core";\ntype A = JSX.Fragment;`,
      errors: [{ messageId: "preferImportedJsx" as const }],
    })),
    {
      // The comment stays with the declaration it documents.
      code: "/** A list. */\ntype A = JSX.Fragment;",
      output: 'import type { JSX } from "@vincle/core";\n/** A list. */\ntype A = JSX.Fragment;',
      errors: [{ messageId: "preferImportedJsx" }],
    },
    {
      // `VNode` is already there: the suggestion only renames.
      code: 'import type { VNode } from "@vincle/core";\ntype A = JSX.Element | VNode;',
      output:
        'import type { VNode } from "@vincle/core";\nimport type { JSX } from "@vincle/core";\ntype A = JSX.Element | VNode;',
      errors: [
        {
          messageId: "preferImportedJsx",
          suggestions: [
            {
              messageId: "useVNode",
              output: 'import type { VNode } from "@vincle/core";\ntype A = VNode | VNode;',
            },
          ],
        },
      ],
    },
  ],
});
