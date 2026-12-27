import * as parser from "@typescript-eslint/parser";
import { RuleTester } from "@typescript-eslint/rule-tester";

import { noSuppressHydrationWarning } from "./no-suppress-hydration-warning";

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

ruleTester.run("no-suppress-hydration-warning", noSuppressHydrationWarning, {
  valid: [
    "<div>ok</div>",
    // A component may take a suppressHydrationWarning prop of its own.
    "<Clock suppressHydrationWarning />",
    '<div data-suppress-hydration-warning="not-the-prop" />',
  ],
  invalid: [
    {
      code: "<div suppressHydrationWarning>ok</div>",
      errors: [{ messageId: "noSuppressHydrationWarning" }],
    },
    {
      code: "<span suppressHydrationWarning={quiet}>ok</span>",
      errors: [{ messageId: "noSuppressHydrationWarning" }],
    },
  ],
});
