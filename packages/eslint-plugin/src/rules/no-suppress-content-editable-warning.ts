import type { RuleModule } from "../types.js";

export const noSuppressContentEditableWarning: RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow the React-only suppressContentEditableWarning prop." },
    schema: [],
    messages: {
      noSuppressContentEditableWarning:
        "suppressContentEditableWarning is a React-only prop with no meaning in Vincle's static rendering: nothing warns, so it is dropped, not rendered.",
    },
  },
  defaultOptions: [],
  create(context) {
    return {
      JSXAttribute(node: any) {
        const element = node.parent?.name;
        if (
          node.name?.type === "JSXIdentifier" &&
          node.name.name === "suppressContentEditableWarning" &&
          // A component may take a suppressContentEditableWarning prop of its
          // own; only a host element (lowercase tag) drops it.
          element?.type === "JSXIdentifier" &&
          /^[a-z]/.test(element.name)
        ) {
          context.report({ node, messageId: "noSuppressContentEditableWarning" });
        }
      },
    };
  },
};
