import { noAmbiguousHtmlChildren } from "./rules/no-ambiguous-html-children.js";
import { noContext } from "./rules/no-context.js";
import { noDefaultChecked } from "./rules/no-default-checked.js";
import { noDefaultValue } from "./rules/no-default-value.js";
import { noGlobalJsxNamespace } from "./rules/no-global-jsx-namespace.js";
import { noJavascriptUrls } from "./rules/no-javascript-urls.js";
import { noReactHooks } from "./rules/no-react-hooks.js";
import { noReactImports } from "./rules/no-react-imports.js";
import { noRefs } from "./rules/no-refs.js";
import { noSuppressContentEditableWarning } from "./rules/no-suppress-content-editable-warning.js";
import { noSuppressHydrationWarning } from "./rules/no-suppress-hydration-warning.js";
import { noSuspenseRid } from "./rules/no-suspense-rid.js";
import { noUnsafeEventHandlers } from "./rules/no-unsafe-event-handlers.js";

const rules = {
  "no-react-imports": noReactImports,
  "no-react-hooks": noReactHooks,
  "no-unsafe-event-handlers": noUnsafeEventHandlers,
  "no-javascript-urls": noJavascriptUrls,
  "no-context": noContext,
  "no-ambiguous-html-children": noAmbiguousHtmlChildren,
  "no-refs": noRefs,
  "no-default-value": noDefaultValue,
  "no-default-checked": noDefaultChecked,
  "no-suppress-hydration-warning": noSuppressHydrationWarning,
  "no-suppress-content-editable-warning": noSuppressContentEditableWarning,
  "no-suspense-rid": noSuspenseRid,
  "no-global-jsx-namespace": noGlobalJsxNamespace,
};

/**
 * One prefix, `@vincle`, everywhere.
 *
 * There were three: `meta.name` said `vincle`, `recommended` registered the
 * plugin under `@vincle/core`: the name of the *renderer*, which is not an
 * ESLint plugin at all, and the repo's own oxlint config used `vincle/`. A
 * user who enabled `recommended` and then tried to override one rule with any
 * of the other two spellings got "Could not find plugin".
 *
 * `@vincle` is ESLint's own convention for a package named
 * `@vincle/eslint-plugin`: the prefix is the scope. It is what someone writes
 * without reading the docs.
 */
const PREFIX = "@vincle";

const plugin = {
  meta: { name: PREFIX },
  rules,
  configs: {} as Record<string, any>,
};

const configs = {
  recommended: {
    plugins: {
      [PREFIX]: plugin,
    },
    rules: {
      [`${PREFIX}/no-react-imports`]: "error",
      [`${PREFIX}/no-react-hooks`]: "error",
      [`${PREFIX}/no-unsafe-event-handlers`]: "warn",
      [`${PREFIX}/no-javascript-urls`]: "error",
      [`${PREFIX}/no-context`]: "error",
      [`${PREFIX}/no-ambiguous-html-children`]: "error",
      [`${PREFIX}/no-refs`]: "error",
      // A warning, not an error: the prop is dropped, so the page renders,
      // just without the initial value its author expected.
      [`${PREFIX}/no-default-value`]: "warn",
      [`${PREFIX}/no-default-checked`]: "warn",
      [`${PREFIX}/no-suppress-hydration-warning`]: "warn",
      [`${PREFIX}/no-suppress-content-editable-warning`]: "warn",
      [`${PREFIX}/no-suspense-rid`]: "error",
      [`${PREFIX}/no-global-jsx-namespace`]: "error",
    },
  },
};

plugin.configs = configs;

export default plugin;
export { rules, configs };
