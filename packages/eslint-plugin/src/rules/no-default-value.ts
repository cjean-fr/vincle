import type { RuleModule } from "../types.js";

export const noDefaultValue: RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow the React-only defaultValue prop." },
    schema: [],
    messages: {
      noDefaultValue:
        "defaultValue is a React-only prop with no meaning in Vincle's static rendering: it is dropped, not rendered as value. Write value for the initial value.",
    },
  },
  defaultOptions: [],
  create(context) {
    return {
      JSXAttribute(node: any) {
        const element = node.parent?.name;
        if (
          node.name?.type === "JSXIdentifier" &&
          node.name.name === "defaultValue" &&
          // A component may take a defaultValue prop of its own; only a host
          // element (lowercase tag) drops it.
          element?.type === "JSXIdentifier" &&
          /^[a-z]/.test(element.name)
        ) {
          context.report({ node, messageId: "noDefaultValue" });
        }
      },
    };
  },
};
