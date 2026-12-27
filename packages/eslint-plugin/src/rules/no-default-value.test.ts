import * as parser from "@typescript-eslint/parser";
import { RuleTester } from "@typescript-eslint/rule-tester";

import { noDefaultValue } from "./no-default-value";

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

ruleTester.run("no-default-value", noDefaultValue, {
  valid: [
    '<input value="1" />',
    // A component may take a defaultValue prop of its own.
    '<Field defaultValue="1" />',
    '<div data-default-value="not-the-prop" />',
  ],
  invalid: [
    {
      code: '<input defaultValue="1" />',
      errors: [{ messageId: "noDefaultValue" }],
    },
    {
      code: "<textarea defaultValue={text} />",
      errors: [{ messageId: "noDefaultValue" }],
    },
    {
      code: '<select defaultValue={choice}><option value="a">A</option></select>',
      errors: [{ messageId: "noDefaultValue" }],
    },
  ],
});
