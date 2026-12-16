import { describe, expect, it } from "bun:test";

import { declaredRuntimeHelpers } from "./runtime-helpers.js";

function helper() {
  return "";
}

const positional = {
  jsxPlanDescriptor: helper,
  jsxPlanAttrMeta: helper,
  jsxPlanAttrText: helper,
  jsxPlanText: helper,
  jsxPlanEscape: helper,
  jsxPlanDsih: helper,
  jsxPlanRaw: helper,
  jsxPlanDefer: helper,
};

const dialect = { precompileDialect: "vincle", jsxAttr: helper, jsxEscape: helper };

const capabilities = {
  jsxStatic: "jsxStatic",
  jsxPlanDef: "jsxPlan",
  jsxMap: "jsxMap",
  jsxPlanComponent: "jsxPlanComponent",
  jsxRawText: "jsxRawText",
} as const;

describe("precompile runtime capabilities", () => {
  it("keeps optional capabilities off for older runtimes", () => {
    expect(declaredRuntimeHelpers(dialect, "fixture/jsx-runtime")).toEqual({
      jsxAttr: helper,
      jsxEscape: helper,
      jsxStatic: false,
      jsxPlan: false,
      jsxMap: false,
      jsxPlanComponent: false,
      jsxRawText: false,
      jsxPlanFn: false,
    });
  });

  it("requires callable helpers and detects each optional capability independently", () => {
    for (const [name, capability] of Object.entries(capabilities)) {
      const loaded = declaredRuntimeHelpers({ ...dialect, [name]: helper }, "fixture/jsx-runtime");
      expect(loaded?.[capability], name).toBe(true);
      for (const other of Object.values(capabilities)) {
        if (other !== capability)
          expect(loaded?.[other], `${name} does not enable ${other}`).toBe(false);
      }
      expect(
        declaredRuntimeHelpers({ ...dialect, [name]: true }, "fixture/jsx-runtime")?.[capability],
        name,
      ).toBe(false);
    }
  });

  it("keeps descriptor emission unless all positional helpers are callable", () => {
    const complete = { ...dialect, jsxPlanDef: helper, ...positional };
    expect(declaredRuntimeHelpers(complete, "fixture/jsx-runtime")?.jsxPlanFn).toBe(true);
    for (const name of Object.keys(positional)) {
      const partial = declaredRuntimeHelpers({ ...complete, [name]: true }, "fixture/jsx-runtime");
      expect(partial?.jsxPlan, name).toBe(true);
      expect(partial?.jsxPlanFn, name).toBe(false);
    }
  });
});
