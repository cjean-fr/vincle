import * as parser from "@typescript-eslint/parser";
import { RuleTester } from "@typescript-eslint/rule-tester";

import { noDefaultChecked } from "./no-default-checked";

const ruleTester = new RuleTester({
  languageOptions: {
    parser,
    parserOptions: {
      ecmaFeatures: {
        jsx: true,
      },
    },
  },
});

ruleTester.run("no-default-checked", noDefaultChecked, {
  valid: [
    '<input type="checkbox" checked />',
    // A component may take a defaultChecked prop of its own.
    "<Toggle defaultChecked />",
    '<div data-default-checked="not-the-prop" />',
  ],
  invalid: [
    {
      code: '<input type="checkbox" defaultChecked />',
      errors: [{ messageId: "noDefaultChecked" }],
    },
    {
      code: '<input type="radio" defaultChecked={choice} />',
      errors: [{ messageId: "noDefaultChecked" }],
    },
  ],
});
