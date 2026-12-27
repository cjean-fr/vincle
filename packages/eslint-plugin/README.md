# @vincle/eslint-plugin

ESLint rules for server-side JSX with Vincle: catch unsupported React patterns,
unsafe attributes and incompatible JSX types.

## Install

```sh
bun add -D @vincle/eslint-plugin
pnpm add -D @vincle/eslint-plugin
npm install -D @vincle/eslint-plugin
```

## Usage

Add the recommended rules to your flat config alongside your JSX/TypeScript
parser configuration:

```js
// eslint.config.js
import vincle from "@vincle/eslint-plugin";

export default [vincle.configs.recommended];
```

## Rules

Rule names use the `@vincle/` prefix. All are enabled as errors by the
recommended config, except `no-unsafe-event-handlers`, `no-default-value`, `no-default-checked`, `no-suppress-hydration-warning` and `no-suppress-content-editable-warning` (warnings).

| Rule                                   | Checks                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------- |
| `no-react-imports`                     | React and React DOM imports                                                   |
| `no-react-hooks`                       | React hooks                                                                   |
| `no-unsafe-event-handlers`             | Inline handler strings and function-valued HTML attributes                    |
| `no-javascript-urls`                   | `javascript:` links                                                           |
| `no-context`                           | React context                                                                 |
| `no-ambiguous-html-children`           | Children plus `dangerouslySetInnerHTML` on a component                        |
| `no-refs`                              | React refs                                                                    |
| `no-default-value`                     | React-only `defaultValue` prop, dropped in static rendering                   |
| `no-default-checked`                   | React-only `defaultChecked` prop, dropped in static rendering                 |
| `no-suppress-hydration-warning`        | React-only `suppressHydrationWarning` prop, dropped in static rendering       |
| `no-suppress-content-editable-warning` | React-only `suppressContentEditableWarning` prop, dropped in static rendering |
| `no-suspense-rid`                      | Ignored kitajs `rid` prop on `<Suspense>`                                     |
| `no-global-jsx-namespace`              | Global JSX types instead of Vincle types                                      |

[Documentation](https://vincle.cjean.fr) ·
[Rule implementations](https://github.com/cjean-fr/vincle/tree/main/packages/eslint-plugin/src/rules)

MIT © Christophe Jean
