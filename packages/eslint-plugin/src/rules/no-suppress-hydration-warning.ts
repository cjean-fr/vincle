import type { RuleModule } from "../types.js";

export const noSuppressHydrationWarning: RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow the React-only suppressHydrationWarning prop." },
    schema: [],
    messages: {
      noSuppressHydrationWarning:
        "suppressHydrationWarning is a React-only prop with no meaning in Vincle's static rendering: nothing hydrates, so it is dropped, not rendered.",
    },
  },
  defaultOptions: [],
  create(context) {
    return {
      JSXAttribute(node: any) {
        const element = node.parent?.name;
        if (
          node.name?.type === "JSXIdentifier" &&
          node.name.name === "suppressHydrationWarning" &&
          // A component may take a suppressHydrationWarning prop of its own;
          // only a host element (lowercase tag) drops it.
          element?.type === "JSXIdentifier" &&
          /^[a-z]/.test(element.name)
        ) {
          context.report({ node, messageId: "noSuppressHydrationWarning" });
        }
      },
    };
  },
};
