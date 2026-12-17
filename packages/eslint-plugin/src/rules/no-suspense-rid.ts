import type { RuleModule } from "../types.js";

export const noSuspenseRid: RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow the ignored rid prop on Suspense." },
    schema: [],
    messages: {
      noRid:
        "The rid prop on <Suspense> is accepted for kitajs compatibility but ignored: @vincle/flow isolates each render by context, so it can be removed.",
    },
  },
  defaultOptions: [],
  create(context) {
    return {
      JSXAttribute(node: any) {
        const element = node.parent?.name;
        if (
          node.name?.type === "JSXIdentifier" &&
          node.name.name === "rid" &&
          element?.type === "JSXIdentifier" &&
          element.name === "Suspense"
        ) {
          context.report({ node, messageId: "noRid" });
        }
      },
    };
  },
};
