// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { verifyCRoutine, verifyCRoutineCFG } from "../src/formal/verifier.js";
import { validateC } from "../src/lsp.js";

describe("@modelscript/c Formal Memory & Pointer Verification (MemoryStoreDomain)", () => {
  test("catches NULL dereference in linked-list double-pointer traversal (p = &(*p)->next)", () => {
    const src = `
void remove_node(struct list *l, struct node *target) {
  struct node **p = &l->head;
  while (*p != target)
    p = &(*p)->next;
  *p = target->next;
}
`;
    const res = verifyCRoutine(src);
    assert.equal(res.verified, false, "Should fail verification due to NULL dereference of *p");
    const nullDeref = res.diagnostics.find((d) => d.code === "C_VERIFY_NULL_DEREF" && d.message.includes("'*p'"));
    assert.ok(nullDeref, `Expected C_VERIFY_NULL_DEREF on '*p', got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(nullDeref.line, 5, "Should pinpoint the exact crash line `p = &(*p)->next;`");
  });

  test("catches NULL dereference even on a bare snippet without function wrapper", () => {
    const src = `
struct node **p = &l->head;
while (*p != target)
  p = &(*p)->next;
*p = target->next;
`;
    const res = verifyCRoutine(src);
    assert.equal(res.verified, false);
    const nullDeref = res.diagnostics.find((d) => d.code === "C_VERIFY_NULL_DEREF" && d.message.includes("'*p'"));
    assert.ok(nullDeref, `Expected C_VERIFY_NULL_DEREF on '*p', got: ${JSON.stringify(res.diagnostics)}`);
  });

  test("catches unchecked malloc dereference and allows null-checked malloc", () => {
    const unsafeSrc = `
void f() {
  int *x = malloc(4);
  *x = 42;
}
`;
    const unsafeRes = verifyCRoutine(unsafeSrc);
    assert.equal(unsafeRes.verified, false);
    assert.ok(
      unsafeRes.diagnostics.some((d) => d.code === "C_VERIFY_NULL_DEREF"),
      "Unchecked malloc dereference should trigger C_VERIFY_NULL_DEREF",
    );

    const safeSrc = `
void f() {
  int *x = malloc(4);
  if (x != NULL) {
    *x = 42;
  }
}
`;
    const safeRes = verifyCRoutine(safeSrc);
    assert.equal(
      safeRes.verified,
      true,
      `Null-checked malloc should verify cleanly, got: ${JSON.stringify(safeRes.diagnostics)}`,
    );
  });

  test("catches use-after-free and double-free", () => {
    const uafSrc = `
void f() {
  int *x = malloc(4);
  if (x != NULL) {
    free(x);
    *x = 1;
  }
}
`;
    const uafRes = verifyCRoutine(uafSrc);
    assert.equal(uafRes.verified, false);
    assert.ok(
      uafRes.diagnostics.some((d) => d.code === "C_VERIFY_USE_AFTER_FREE"),
      `Expected C_VERIFY_USE_AFTER_FREE, got: ${JSON.stringify(uafRes.diagnostics)}`,
    );

    const dfSrc = `
void g() {
  int *x = malloc(4);
  if (x != NULL) {
    free(x);
    free(x);
  }
}
`;
    const dfRes = verifyCRoutine(dfSrc);
    assert.equal(dfRes.verified, false);
    assert.ok(
      dfRes.diagnostics.some((d) => d.code === "C_VERIFY_DOUBLE_FREE"),
      `Expected C_VERIFY_DOUBLE_FREE, got: ${JSON.stringify(dfRes.diagnostics)}`,
    );
  });

  test("catches returning address of local stack variable", () => {
    const src = `
int *bad() {
  int local = 5;
  return &local;
}
`;
    const res = verifyCRoutine(src);
    assert.equal(res.verified, false);
    assert.ok(
      res.diagnostics.some((d) => d.code === "C_VERIFY_STACK_ESCAPE" && d.message.includes("'local'")),
      `Expected C_VERIFY_STACK_ESCAPE on 'local', got: ${JSON.stringify(res.diagnostics)}`,
    );
  });

  test("catches integer overflow, shift UB, pointer arithmetic OOB, and surfaces diagnostics in LSP", () => {
    const src = `
void checks() {
  int8_t small = 200;
  int shifted = 1 << 32;
  int arr[4];
  int *p = arr;
  int *q = p + 6;
}
`;
    const res = verifyCRoutine(src);
    assert.ok(res.diagnostics.some((d) => d.code === "C_VERIFY_INT_OVERFLOW"));
    assert.ok(res.diagnostics.some((d) => d.code === "C_VERIFY_SHIFT_UB"));
    assert.ok(res.diagnostics.some((d) => d.code === "C_VERIFY_PTR_OOB"));

    // CFG-backed wrapper returns structured FixpointSolver VerificationSummary
    const cfgRes = verifyCRoutineCFG(src);
    assert.ok(cfgRes.summary.checks.length >= 3);

    // LSP validateC surfaces formal memory diagnostics live
    const linkedListSrc = `
void remove_node(struct list *l, struct node *target) {
  struct node **p = &l->head;
  while (*p != target)
    p = &(*p)->next;
  *p = target->next;
}
`;
    const lspDiags = validateC(linkedListSrc);
    assert.ok(
      lspDiags.some((d) => d.code === "C_VERIFY_NULL_DEREF" && d.source === "c-verifier"),
      `Expected LSP C_VERIFY_NULL_DEREF diagnostic, got: ${JSON.stringify(lspDiags)}`,
    );
  });

  test("propagates interprocedural function summaries across C functions", () => {
    const src = `
int get_zero() {
  return 0;
}
void caller() {
  int d = get_zero();
  int y = 10 / d;
}
`;
    const res = verifyCRoutine(src);
    assert.ok(res.summaries.has("get_zero"));
    assert.ok(
      res.diagnostics.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO"),
      `Expected C_VERIFY_DIV_BY_ZERO via interprocedural summary, got: ${JSON.stringify(res.diagnostics)}`,
    );
  });

  test("attaches CHC counterexample trace and witness summary to linked-list NULL dereference", () => {
    const src = `
struct node **p = &l->head;
while (*p != target)
  p = &(*p)->next;
*p = target->next;
`;
    const res = verifyCRoutine(src);
    assert.equal(res.verified, false);
    const nullDeref = res.diagnostics.find((d) => d.code === "C_VERIFY_NULL_DEREF" && d.message.includes("'*p'"));
    assert.ok(nullDeref, `Expected C_VERIFY_NULL_DEREF on '*p', got: ${JSON.stringify(res.diagnostics)}`);
    assert.ok(
      Array.isArray(nullDeref.counterexample) && nullDeref.counterexample.length > 0,
      `Expected non-empty CHC counterexample array, got: ${JSON.stringify(nullDeref.counterexample)}`,
    );
    assert.ok(
      nullDeref.message.includes("[CHC witness:"),
      `Expected '[CHC witness:' in diagnostic message, got: ${nullDeref.message}`,
    );
  });
});
