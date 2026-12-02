// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { verifyCWorkspace } from "../src/formal/workspace-verifier.js";

describe("@modelscript/c Multi-File Interprocedural Workspace Verifier", () => {
  test("propagates zero return interval from helper.c to trigger C_VERIFY_DIV_BY_ZERO in main.c", () => {
    const helperC = `
int get_divisor() {
  return 0;
}
`;
    const mainC = `
int compute(int x) {
  int d = get_divisor();
  return x / d;
}
`;

    // Intentionally pass main.c before helper.c to verify bottom-up SCC ordering
    const res = verifyCWorkspace([
      { uri: "main.c", source: mainC },
      { uri: "helper.c", source: helperC },
    ]);

    assert.equal(res.verified, false);
    assert.equal(res.converged, true);
    assert.ok(res.summaries.has("get_divisor"));
    assert.equal(res.summaries.get("get_divisor")?.returnInterval?.low, 0);
    assert.equal(res.summaries.get("get_divisor")?.returnInterval?.high, 0);

    const mainIdx = res.sccOrder.findIndex((scc) => scc.includes("compute"));
    const helperIdx = res.sccOrder.findIndex((scc) => scc.includes("get_divisor"));
    assert.ok(helperIdx !== -1 && mainIdx !== -1 && helperIdx < mainIdx, "helper.c must be analyzed before main.c");

    const mainDiags = res.diagnosticsByFile.get("main.c") ?? [];
    assert.ok(
      mainDiags.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO" && d.uri === "main.c"),
      `Expected C_VERIFY_DIV_BY_ZERO in main.c, got: ${JSON.stringify(res.diagnostics)}`,
    );
    assert.equal((res.diagnosticsByFile.get("helper.c") ?? []).length, 0);
  });

  test("propagates NULL and non-null pointer returns across translation units", () => {
    const ptrHelperC = `
int *get_null_ptr() {
  return NULL;
}
int *forward_valid_ptr(int *p) {
  return p;
}
`;
    const callerC = `
void trigger_null() {
  int *q = get_null_ptr();
  *q = 42;
}
void safe_use() {
  int local = 10;
  int *ok = forward_valid_ptr(&local);
  *ok = 20;
}
`;

    const res = verifyCWorkspace([
      { uri: "caller.c", source: callerC },
      { uri: "ptr_helper.c", source: ptrHelperC },
    ]);

    assert.equal(res.verified, false);
    const callerDiags = res.diagnosticsByFile.get("caller.c") ?? [];
    const nullDiags = callerDiags.filter((d) => d.code === "C_VERIFY_NULL_DEREF");
    assert.equal(nullDiags.length, 1, `Expected only trigger_null to fail, got: ${JSON.stringify(callerDiags)}`);
    assert.equal(nullDiags[0]?.functionName, "trigger_null");
    assert.ok(
      nullDiags[0]?.message.includes("status: null"),
      `Expected definite null status, got: ${nullDiags[0]?.message}`,
    );
  });

  test("converges mutually recursive functions across separate .c files", () => {
    const evenC = `
int is_even_val(int n) {
  if (n <= 0) {
    return 0;
  }
  return is_odd_val(n - 1);
}
`;
    const oddC = `
int is_odd_val(int n) {
  if (n <= 0) {
    return 1;
  }
  return is_even_val(n - 1);
}
`;
    const consumerC = `
int use_parity(int n) {
  int denom = is_even_val(n);
  return 100 / denom;
}
`;

    const res = verifyCWorkspace([
      { uri: "consumer.c", source: consumerC },
      { uri: "even.c", source: evenC },
      { uri: "odd.c", source: oddC },
    ]);

    assert.equal(res.converged, true);
    const cycleScc = res.sccOrder.find((scc) => scc.includes("is_even_val") && scc.includes("is_odd_val"));
    assert.ok(cycleScc, `Expected mutual recursion SCC, got: ${JSON.stringify(res.sccOrder)}`);

    const evenSummary = res.summaries.get("is_even_val");
    assert.ok(evenSummary?.returnInterval);
    assert.equal(evenSummary.returnInterval.low, 0);
    assert.equal(evenSummary.returnInterval.high, 1);

    const consumerDiags = res.diagnosticsByFile.get("consumer.c") ?? [];
    assert.ok(
      consumerDiags.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO"),
      `Expected C_VERIFY_DIV_BY_ZERO because is_even_val returns [0, 1], got: ${JSON.stringify(consumerDiags)}`,
    );
  });
});
