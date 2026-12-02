// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { parseCScript } from "../src/ast.js";
import { checkMisraEssentialTypes, classifyCType } from "../src/formal/misra-essential-types.js";
import { computeWorstCaseStackUsage, verifyMisraSemanticRules } from "../src/formal/misra-semantic-checks.js";

describe("@modelscript/c MISRA Essential Types (Rules 10.1–10.8)", () => {
  test("classifies all 6 MISRA essential type categories and bit-widths", () => {
    const enums = new Set(["Mode"]);
    assert.deepEqual(classifyCType("bool"), { category: "Boolean", bits: 8, rawType: "bool" });
    assert.deepEqual(classifyCType("_Bool"), { category: "Boolean", bits: 8, rawType: "_Bool" });
    assert.deepEqual(classifyCType("char"), { category: "Character", bits: 8, rawType: "char" });
    assert.deepEqual(classifyCType("int16_t"), { category: "Signed", bits: 16, rawType: "int16_t" });
    assert.deepEqual(classifyCType("uint32_t"), { category: "Unsigned", bits: 32, rawType: "uint32_t" });
    assert.deepEqual(classifyCType("uint64_t"), { category: "Unsigned", bits: 64, rawType: "uint64_t" });
    assert.deepEqual(classifyCType("float"), { category: "Floating", bits: 32, rawType: "float" });
    assert.deepEqual(classifyCType("double"), { category: "Floating", bits: 64, rawType: "double" });
    assert.deepEqual(classifyCType("enum Mode", enums), {
      category: "Enum",
      bits: 32,
      enumName: "Mode",
      rawType: "enum Mode",
    });
  });

  test("Rule 10.1: flags bitwise on Signed/Floating/Boolean and arithmetic on Boolean, allows valid Unsigned bitwise", () => {
    const badSrc = `
void test_10_1(void) {
  int32_t s = 5;
  float f = 1.5f;
  bool b1 = true;
  bool b2 = false;
  int32_t r1 = s & 3;
  uint32_t r2 = ~s;
  bool r3 = b1 + b2;
  float r4 = f & 1.0f;
}
`;
    const diags = checkMisraEssentialTypes(badSrc);
    const r101 = diags.filter((d) => d.code === "MISRA_10_1");
    assert.ok(r101.length >= 4, `Expected >= 4 MISRA_10_1 diagnostics, got: ${JSON.stringify(diags)}`);

    const goodSrc = `
void ok_10_1(void) {
  uint32_t u = 0x0Fu;
  uint32_t masked = u & 0xFFu;
  uint32_t shifted = u << 2u;
  bool both = (masked > 0u) && (shifted > 0u);
}
`;
    const goodDiags = checkMisraEssentialTypes(goodSrc);
    assert.equal(goodDiags.length, 0, `Expected 0 diagnostics, got: ${JSON.stringify(goodDiags)}`);
  });

  test("Rule 10.3: separates provably-safe vs risky narrowing using interval bounds and catches cross-category assignments", () => {
    const narrowingSrc = `
void narrow_test(int32_t safe_val, int32_t risky_val) {
  int16_t a = safe_val;
  int16_t b = risky_val;
}
`;
    const intervals = new Map<string, { min: number; max: number }>([
      ["safe_val", { min: -100, max: 200 }],
      ["risky_val", { min: 0, max: 50000 }],
    ]);
    const diags = checkMisraEssentialTypes(narrowingSrc, { intervals });
    const r103 = diags.filter((d) => d.code === "MISRA_10_3");
    assert.equal(r103.length, 2, `Expected 2 MISRA_10_3 diagnostics, got: ${JSON.stringify(r103)}`);

    const safeDiag = r103.find((d) => d.provablySafe === true);
    const riskyDiag = r103.find((d) => d.provablySafe === false);
    assert.ok(safeDiag, "Expected provably-safe narrowing diagnostic");
    assert.equal(safeDiag.severity, "info");
    assert.ok(riskyDiag, "Expected risky narrowing diagnostic");
    assert.equal(riskyDiag.severity, "error");

    const crossSrc = `
void cross_test(void) {
  int32_t s = -5;
  uint32_t u = s;
  float f = 3.5f;
  int32_t k = f;
  enum State { IDLE, RUN };
  enum State st = IDLE;
  int32_t si = st;
}
`;
    const crossDiags = checkMisraEssentialTypes(crossSrc).filter((d) => d.code === "MISRA_10_3");
    assert.ok(crossDiags.length >= 3, `Expected >= 3 cross-category 10.3 errors, got: ${JSON.stringify(crossDiags)}`);
  });

  test("Rule 10.4: detects mixed essential categories in binary arithmetic/comparison and accepts CStmt[] AST", () => {
    const mixedSrc = `
void mix(int32_t s, uint32_t u, float f) {
  int32_t a = s + u;
  bool c = s < f;
}
`;
    const ast = parseCScript(mixedSrc);
    const diags = checkMisraEssentialTypes(ast);
    const r104 = diags.filter((d) => d.code === "MISRA_10_4");
    assert.equal(r104.length, 2, `Expected 2 MISRA_10_4 diagnostics, got: ${JSON.stringify(diags)}`);

    const cleanSrc = `
void clean(int32_t s1, int32_t s2) {
  int32_t sum = s1 + s2;
  bool ok = sum > 0;
}
`;
    assert.equal(checkMisraEssentialTypes(cleanSrc).length, 0);
  });

  test("Rules 10.5, 10.6, 10.7, 10.8: catches composite expression promotion hazards and inappropriate casts", () => {
    const hazardSrc = `
void composite_hazards(uint16_t u16a, uint16_t u16b, uint32_t u32, int32_t s32) {
  uint32_t comp_assign_1 = ~u16a;
  uint32_t comp_assign_2 = u16a - u16b;
  uint32_t comp_pair = (u16a + u16b) + u32;
  uint32_t comp_cast = (uint32_t)(u16a + u16b);
  bool bad_cast = (bool)s32;
}
`;
    const diags = checkMisraEssentialTypes(hazardSrc);
    assert.ok(
      diags.some((d) => d.code === "MISRA_10_6"),
      `Expected MISRA_10_6 in ${JSON.stringify(diags)}`,
    );
    assert.ok(
      diags.some((d) => d.code === "MISRA_10_7"),
      `Expected MISRA_10_7 in ${JSON.stringify(diags)}`,
    );
    assert.ok(
      diags.some((d) => d.code === "MISRA_10_8"),
      `Expected MISRA_10_8 in ${JSON.stringify(diags)}`,
    );
    assert.ok(
      diags.some((d) => d.code === "MISRA_10_5"),
      `Expected MISRA_10_5 in ${JSON.stringify(diags)}`,
    );

    const safeCastSrc = `
void safe_widening(uint16_t u16a, uint16_t u16b) {
  uint32_t ok_sum = (uint32_t)u16a + (uint32_t)u16b;
  uint16_t ok_inv = ~u16a;
}
`;
    const safeDiags = checkMisraEssentialTypes(safeCastSrc);
    assert.equal(
      safeDiags.length,
      0,
      `Expected 0 diagnostics for safe operand casts, got: ${JSON.stringify(safeDiags)}`,
    );
  });
});

describe("@modelscript/c MISRA Semantic Checks (17.2, WCSU, 13.x, 14.x, 2.1, 18.x)", () => {
  test("Rule 17.2: detects direct and mutual recursion via computeCallGraphSccs, allows acyclic DAGs", () => {
    const directSrc = `
int fact(int n) {
  if (n <= 1) {
    return 1;
  }
  return n * fact(n - 1);
}
`;
    const directReport = verifyMisraSemanticRules(directSrc);
    assert.equal(directReport.compliant, false);
    assert.ok(directReport.recursiveFunctions.includes("fact"));
    assert.ok(directReport.diagnostics.some((d) => d.code === "MISRA_17_2_RECURSION" && d.functionName === "fact"));

    const mutualSrc = `
int is_even(int n) {
  if (n == 0) {
    return 1;
  }
  return is_odd(n - 1);
}
int is_odd(int n) {
  if (n == 0) {
    return 0;
  }
  return is_even(n - 1);
}
`;
    const mutualReport = verifyMisraSemanticRules(mutualSrc);
    assert.ok(mutualReport.recursiveFunctions.includes("is_even"));
    assert.ok(mutualReport.recursiveFunctions.includes("is_odd"));
    assert.equal(mutualReport.diagnostics.filter((d) => d.code === "MISRA_17_2_RECURSION").length, 2);

    const acyclicSrc = `
int leaf(int x) {
  return x + 1;
}
int caller(int y) {
  return leaf(y);
}
`;
    const acyclicReport = verifyMisraSemanticRules(acyclicSrc);
    assert.equal(acyclicReport.recursiveFunctions.length, 0);
    assert.equal(acyclicReport.diagnostics.filter((d) => d.code === "MISRA_17_2_RECURSION").length, 0);
  });

  test("WCSU: computes longest-path DAG stack frame upper bound and flags budget exceedance", () => {
    const src = `
void small_leaf(int a) {
  int x = a;
}
void big_leaf(int b) {
  uint8_t buf[128];
  buf[0] = 0u;
}
void mid(int m) {
  int k = m;
  big_leaf(k);
}
void entry(void) {
  int z = 0;
  small_leaf(z);
  mid(z);
}
`;
    const wcsu = computeWorstCaseStackUsage(src, { pointerSizeBytes: 8 });
    assert.equal(wcsu.budgetExceeded, false);
    assert.deepEqual(wcsu.criticalPath, ["entry", "mid", "big_leaf"]);
    assert.ok(wcsu.maxStackBytes >= 128, `Expected maxStackBytes >= 128, got ${wcsu.maxStackBytes}`);

    const tightReport = verifyMisraSemanticRules(src, { stackBudgetBytes: 100, pointerSizeBytes: 8 });
    assert.equal(tightReport.compliant, false);
    assert.equal(tightReport.wcsu.budgetExceeded, true);
    assert.ok(tightReport.diagnostics.some((d) => d.code === "MISRA_WCSU_BUDGET_EXCEEDED"));

    const ampleReport = verifyMisraSemanticRules(src, { stackBudgetBytes: 512, pointerSizeBytes: 8 });
    assert.equal(ampleReport.wcsu.budgetExceeded, false);
    assert.equal(ampleReport.diagnostics.filter((d) => d.code === "MISRA_WCSU_BUDGET_EXCEEDED").length, 0);
  });

  test("Rules 13.2, 13.5, 13.6: catches unsequenced modifications, RHS side effects in &&/||, and sizeof side effects", () => {
    const badSrc = `
void g(int a, int b) {
  int c = a + b;
}
int impure_inc(int *p) {
  *p = *p + 1;
  return *p;
}
void side_effects(int flag) {
  int a[4];
  int i = 0;
  a[i] = i++;
  g(i++, i++);
  if (flag > 0 && i++ > 1) {
    i = i + 1;
  }
  if (flag > 0 || impure_inc(&i) > 0) {
    i = i + 1;
  }
  int sz = sizeof(i++);
}
`;
    const report = verifyMisraSemanticRules(badSrc);
    const r132 = report.diagnostics.filter((d) => d.code === "MISRA_13_2_UNSEQUENCED_MODIFICATION");
    const r135 = report.diagnostics.filter((d) => d.code === "MISRA_13_5_RHS_SIDE_EFFECT");
    const r136 = report.diagnostics.filter((d) => d.code === "MISRA_13_6_SIZEOF_SIDE_EFFECT");
    assert.ok(r132.length >= 2, `Expected >= 2 MISRA 13.2 diagnostics, got: ${JSON.stringify(report.diagnostics)}`);
    assert.ok(r135.length >= 2, `Expected >= 2 MISRA 13.5 diagnostics, got: ${JSON.stringify(report.diagnostics)}`);
    assert.equal(r136.length, 1, `Expected 1 MISRA 13.6 diagnostic, got: ${JSON.stringify(report.diagnostics)}`);

    const goodSrc = `
int pure_positive(int x) {
  return x > 0;
}
void clean_seq(int x) {
  int i = 0;
  i = i + 1;
  if (x > 0 && pure_positive(i)) {
    int sz = sizeof(i);
    i = sz;
  }
}
`;
    const goodReport = verifyMisraSemanticRules(goodSrc);
    assert.equal(
      goodReport.diagnostics.length,
      0,
      `Expected 0 diagnostics, got: ${JSON.stringify(goodReport.diagnostics)}`,
    );
  });

  test("Rules 14.1, 14.2, 14.3, 2.1: detects float loop counters, malformed for loops, invariant conditions, and unreachable code", () => {
    const badSrc = `
int control_violations(unsigned int u) {
  for (float f = 0.0f; f < 1.0f; f += 0.1f) {
    int k = 0;
  }
  for (int i = 0; i < 10; i++) {
    i += 2;
  }
  int j = 0;
  for (; j < 5; j++) {
    int m = j;
  }
  if (u < 0) {
    int dead1 = 1;
  }
  if (0) {
    int dead2 = 2;
  }
  return 0;
  int dead3 = 3;
}
`;
    const report = verifyMisraSemanticRules(badSrc);
    assert.ok(report.diagnostics.some((d) => d.code === "MISRA_14_1_FLOAT_LOOP_COUNTER"));
    assert.ok(report.diagnostics.filter((d) => d.code === "MISRA_14_2_MALFORMED_FOR_LOOP").length >= 2);
    assert.ok(report.diagnostics.filter((d) => d.code === "MISRA_14_3_INVARIANT_CONDITION").length >= 2);
    const deadDiags = report.diagnostics.filter((d) => d.code === "MISRA_2_1_UNREACHABLE_CODE");
    assert.ok(deadDiags.length >= 3);
    for (const dd of deadDiags) {
      assert.equal(dd.rule, "2.1");
      assert.deepEqual(dd.tags, ["unnecessary"]);
      assert.ok(dd.endLine !== undefined && dd.endCol !== undefined);
      assert.ok(dd.startOffset !== undefined && dd.endOffset !== undefined);
      assert.ok(dd.relatedInformation && dd.relatedInformation.length >= 1);
    }

    const goodSrc = `
int clean_control(int n) {
  int sum = 0;
  for (int i = 0; i < 10; i++) {
    sum += i;
  }
  if (n < 0) {
    return -1;
  }
  return sum;
}
`;
    const goodReport = verifyMisraSemanticRules(goodSrc);
    assert.equal(
      goodReport.diagnostics.length,
      0,
      `Expected 0 diagnostics, got: ${JSON.stringify(goodReport.diagnostics)}`,
    );

    const multiDeadSrc = `
int multi_dead(int x) {
  return x + 1;
  int dead_a = 1;
  int dead_b = dead_a + 2;
}
`;
    const multiReport = verifyMisraSemanticRules(multiDeadSrc);
    const multiDead = multiReport.diagnostics.filter((d) => d.code === "MISRA_2_1_UNREACHABLE_CODE");
    assert.equal(multiDead.length, 1, `Expected 1 spanning MISRA_2_1 diagnostic, got: ${JSON.stringify(multiDead)}`);
    assert.equal(multiDead[0]!.rule, "2.1");
    assert.deepEqual(multiDead[0]!.tags, ["unnecessary"]);
    assert.equal(multiDead[0]!.line, 4);
    assert.equal(multiDead[0]!.endLine, 5);
    assert.equal(multiDead[0]!.relatedInformation?.[0]?.line, 3);
    assert.equal(multiDead[0]!.relatedInformation?.[0]?.message, "Control flow terminated here.");
  });

  test("Rules 18.2, 18.3, 18.6: detects cross-object pointer subtraction/comparison and stack address escape", () => {
    const badSrc = `
int *g_ptr;
int *escape_return(int **out) {
  int local = 42;
  g_ptr = &local;
  *out = &local;
  return &local;
}
void distinct_ptrs(void) {
  int arr1[4];
  int arr2[4];
  int *p = arr1;
  int *q = arr2;
  int diff = p - q;
  if (p < q) {
    diff = 0;
  }
}
`;
    const report = verifyMisraSemanticRules(badSrc);
    const r182 = report.diagnostics.filter((d) => d.code === "MISRA_18_2_POINTER_SUBTRACTION");
    const r183 = report.diagnostics.filter((d) => d.code === "MISRA_18_3_POINTER_COMPARISON");
    const r186 = report.diagnostics.filter((d) => d.code === "MISRA_18_6_STACK_ESCAPE");

    assert.equal(r182.length, 1, `Expected 1 MISRA 18.2 diagnostic, got: ${JSON.stringify(report.diagnostics)}`);
    assert.equal(r183.length, 1, `Expected 1 MISRA 18.3 diagnostic, got: ${JSON.stringify(report.diagnostics)}`);
    assert.equal(
      r186.length,
      3,
      `Expected 3 MISRA 18.6 diagnostics (global, out-param, return), got: ${JSON.stringify(report.diagnostics)}`,
    );

    const goodSrc = `
int g_val = 10;
int *g_safe;
void safe_ptrs(void) {
  g_safe = &g_val;
  int arr[4];
  int *p = arr;
  int *q = arr + 3;
  int diff = q - p;
  if (p < q) {
    diff = 1;
  }
}
`;
    const goodReport = verifyMisraSemanticRules(goodSrc);
    assert.equal(
      goodReport.diagnostics.length,
      0,
      `Expected 0 diagnostics, got: ${JSON.stringify(goodReport.diagnostics)}`,
    );
  });
});
