import * as parser from "@typescript-eslint/parser";
import { RuleTester } from "@typescript-eslint/rule-tester";

import { noSuspenseRid } from "./no-suspense-rid";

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

ruleTester.run("no-suspense-rid", noSuspenseRid, {
  valid: [
    "<Suspense fallback={<p>Loading…</p>}><Content /></Suspense>",
    '<div rid="not-suspense" />',
    "<Other rid={requestId} />",
  ],
  invalid: [
    {
      code: "<Suspense rid={requestId} fallback={<p>Loading…</p>}><Content /></Suspense>",
      errors: [{ messageId: "noRid" }],
    },
    {
      code: '<Suspense rid="req-1" fallback={<p>Loading…</p>}><Content /></Suspense>',
      errors: [{ messageId: "noRid" }],
    },
  ],
});
