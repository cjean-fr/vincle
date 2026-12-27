import * as parser from "@typescript-eslint/parser";
import { RuleTester } from "@typescript-eslint/rule-tester";

import { noSuppressContentEditableWarning } from "./no-suppress-content-editable-warning";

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

ruleTester.run("no-suppress-content-editable-warning", noSuppressContentEditableWarning, {
  valid: [
    "<div contentEditable>ok</div>",
    // A component may take a suppressContentEditableWarning prop of its own.
    "<Editor suppressContentEditableWarning />",
    '<div data-suppress-content-editable-warning="not-the-prop" />',
  ],
  invalid: [
    {
      code: "<div contentEditable suppressContentEditableWarning>ok</div>",
      errors: [{ messageId: "noSuppressContentEditableWarning" }],
    },
    {
      code: "<span contentEditable suppressContentEditableWarning={quiet}>ok</span>",
      errors: [{ messageId: "noSuppressContentEditableWarning" }],
    },
  ],
});
