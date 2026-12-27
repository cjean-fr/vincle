import { describe, it, expect } from "bun:test";

import plugin from "./index.js";

const rules = plugin.rules!;
const configs = plugin.configs!;
const recommended = configs["recommended"]!;

describe("plugin index", () => {
  it("default exports the plugin object", () => {
    expect(plugin).toBeDefined();
    expect(typeof plugin).toBe("object");
  });

  it("has all 13 rules", () => {
    const ruleNames = Object.keys(rules).toSorted();
    expect(ruleNames).toEqual([
      "no-ambiguous-html-children",
      "no-context",
      "no-default-checked",
      "no-default-value",
      "no-global-jsx-namespace",
      "no-javascript-urls",
      "no-react-hooks",
      "no-react-imports",
      "no-refs",
      "no-suppress-content-editable-warning",
      "no-suppress-hydration-warning",
      "no-suspense-rid",
      "no-unsafe-event-handlers",
    ]);
  });

  it("each rule has meta, no schema, and at least one message", () => {
    for (const [, rule] of Object.entries(rules) as Array<
      [
        string,
        {
          meta?: {
            type?: string;
            schema?: Array<unknown>;
            messages?: Record<string, string>;
          };
        },
      ]
    >) {
      expect(rule.meta).toBeDefined();
      expect(rule.meta!.schema).toEqual([]);
      expect(rule.meta!.messages).toBeDefined();
      expect(Object.keys(rule.meta!.messages!).length).toBeGreaterThanOrEqual(1);
    }
  });

  it("has recommended config", () => {
    expect(configs).toBeDefined();
    expect(recommended).toBeDefined();
  });

  it("recommended config has all 13 rules with correct severities", () => {
    expect(recommended.rules).toEqual({
      "@vincle/no-react-imports": "error",
      "@vincle/no-react-hooks": "error",
      "@vincle/no-unsafe-event-handlers": "warn",
      "@vincle/no-javascript-urls": "error",
      "@vincle/no-context": "error",
      "@vincle/no-ambiguous-html-children": "error",
      "@vincle/no-refs": "error",
      "@vincle/no-default-value": "warn",
      "@vincle/no-default-checked": "warn",
      "@vincle/no-suppress-hydration-warning": "warn",
      "@vincle/no-suppress-content-editable-warning": "warn",
      "@vincle/no-suspense-rid": "error",
      "@vincle/no-global-jsx-namespace": "error",
    });
  });

  it("every rule in recommended config exists in rules map", () => {
    const prefix = "@vincle/";
    const ruleKeys = Object.keys(rules);
    for (const key of Object.keys(recommended.rules!)) {
      const ruleName = key.startsWith(prefix) ? key.slice(prefix.length) : key;
      expect(ruleKeys).toContain(ruleName);
    }
  });

  it("recommended config references the plugin object itself", () => {
    expect(recommended.plugins!["@vincle"]).toBe(plugin);
  });
});
