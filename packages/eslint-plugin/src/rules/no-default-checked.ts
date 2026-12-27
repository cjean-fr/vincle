import type { RuleModule } from "../types.js";

export const noDefaultChecked: RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow the React-only defaultChecked prop." },
    schema: [],
    messages: {
      noDefaultChecked:
        "defaultChecked is a React-only prop with no meaning in Vincle's static rendering: it is dropped, not rendered as checked. Write checked for the initial state.",
    },
  },
  defaultOptions: [],
  create(context) {
    return {
      JSXAttribute(node: any) {
        const element = node.parent?.name;
        if (
          node.name?.type === "JSXIdentifier" &&
          node.name.name === "defaultChecked" &&
          // A component may take a defaultChecked prop of its own; only a host
          // element (lowercase tag) drops it.
          element?.type === "JSXIdentifier" &&
          /^[a-z]/.test(element.name)
        ) {
          context.report({ node, messageId: "noDefaultChecked" });
        }
      },
    };
  },
};
