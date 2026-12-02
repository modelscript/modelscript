// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import test, { describe } from "node:test";
import { compileCStep, simulateCRoutine } from "../src/index.js";

describe("@modelscript/c WebAssembly Linear-Memory C11 VM", () => {
  test("1. Supports real pointer arithmetic, pointer subtraction, and prefix/postfix updates", async () => {
    const src = `
int step(void) {
  int arr[5] = {10, 20, 30, 40, 50};
  int *p = arr;
  *(p + 2) = 99;
  p++;
  int second = *p++;
  int third = *p;
  int diff = (int)(&arr[4] - arr);
  return second + third + diff + arr[2];
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    const idx = res.states.indexOf("step");
    // p++ -> arr[1]=20; second=20 (p now &arr[2]); third=*p=99; diff=4; arr[2]=99 => 20+99+4+99 = 222
    assert.equal(res.y[0]![idx], 222);
  });

  test("2. Supports struct ABI layout, nested/arrow member access, sizeof, and struct copy-by-value", async () => {
    const src = `
typedef struct {
  int id;
  double val;
} Sample;

struct Box {
  int count;
  Sample head;
};

double step(void) {
  struct Box a = {3, 0};
  a.head.id = 7;
  a.head.val = 12.5;
  struct Box b;
  b = a;
  struct Box *pb = &b;
  pb->head.val += 2.5;
  return (double)(pb->count + b.head.id) + b.head.val + (double)sizeof(Sample);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    const idx = res.states.indexOf("step");
    // sizeof(Sample): int(4) + pad(4) + double(8) = 16
    // 3 + 7 + 15.0 + 16 = 41.0
    assert.equal(res.y[0]![idx], 41.0);
  });

  test("3. Supports union aliasing and IEEE-754 byte-level memcpy bit-punning", async () => {
    const src = `
#include <stdint.h>
#include <string.h>

union FloatBits {
  float f;
  uint32_t u;
};

double step(void) {
  union FloatBits ub;
  ub.f = 1.0f;
  uint32_t viaUnion = ub.u;

  float fv = 2.0f;
  uint32_t viaMemcpy = 0u;
  memcpy(&viaMemcpy, &fv, sizeof(uint32_t));

  int matchUnion = (viaUnion == 0x3f800000u) ? 1 : 0;
  int matchMemcpy = (viaMemcpy == 0x40000000u) ? 1 : 0;
  return (double)(matchUnion * 10 + matchMemcpy);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    const idx = res.states.indexOf("step");
    assert.equal(res.y[0]![idx], 11);
  });

  test("4. Executes exact 64-bit int64_t/uint64_t arithmetic beyond 53-bit IEEE-754 precision", async () => {
    const src = `
#include <stdint.h>

int step(void) {
  uint64_t bigA = ((uint64_t)1u << 55) + (uint64_t)17u;
  uint64_t bigB = ((uint64_t)1u << 55) + (uint64_t)5u;
  uint64_t diff = bigA - bigB;
  int64_t signedVal = (int64_t)(-42);
  int64_t shifted = ((int64_t)3 << 40) >> 40;
  return (int)diff + (int)signedVal + (int)shifted;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    const idx = res.states.indexOf("step");
    // diff(12) + (-42) + 3 = -27
    assert.equal(res.y[0]![idx], -27);
  });

  test("5. Executes malloc/calloc/realloc/free and in-WASM memset/memcpy/memcmp/string intrinsics", async () => {
    const src = `
#include <stdlib.h>
#include <string.h>

int step(void) {
  int *buf = (int *)calloc(4, sizeof(int));
  buf[0] = 10;
  buf[3] = 40;
  buf = (int *)realloc(buf, 6 * sizeof(int));
  buf[4] = 50;

  char *msg = (char *)malloc(32);
  memset(msg, 0, 32);
  strcpy(msg, "hi");
  strcat(msg, "-c11");
  int len = (int)strlen(msg);
  int cmp = memcmp(msg, "hi-c11", 6);

  int total = buf[0] + buf[1] + buf[3] + buf[4] + len + (cmp == 0 ? 1 : 0);
  free(msg);
  free(buf);
  return total;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    const idx = res.states.indexOf("step");
    // 10 + 0 + 40 + 50 + 6 + 1 = 107
    assert.equal(res.y[0]![idx], 107);
  });

  test("6. Executes goto/labels, do-while with continue, short-circuit &&/||, and recursion", async () => {
    const src = `
int fact(int n) {
  if (n <= 1) return 1;
  return n * fact(n - 1);
}

int step(void) {
  int k = 0;
  int acc = 0;
  do {
    k++;
    if (k == 2) continue;
    acc += k;
  } while (k < 4);

  int denom = 0;
  int safe = (denom != 0 && (100 / denom) > 1) ? 1 : 0;

  if (acc == 8) goto skip;
  acc = 999;
skip:
  return acc + safe + fact(5);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    const idx = res.states.indexOf("step");
    // k=1 -> acc=1, k=2 -> continue, k=3 -> acc=4, k=4 -> acc=8; safe=0; fact(5)=120 => 128
    assert.equal(res.y[0]![idx], 128);
  });

  test("7. Supports function pointers and standard C pointer-key bsearch", async () => {
    const src = `
#include <stdlib.h>

int add_i(int a, int b) { return a + b; }
int mul_i(int a, int b) { return a * b; }

int cmp_dbl(const void *a, const void *b) {
  double va = *(const double *)a;
  double vb = *(const double *)b;
  if (va < vb) return -1;
  if (va > vb) return 1;
  return 0;
}

double step(void) {
  int (*op)(int, int) = add_i;
  int r1 = op(3, 4);
  op = mul_i;
  int r2 = (*op)(3, 4);

  double arr[4] = {9.0, 2.0, 7.0, 4.0};
  qsort(arr, 4, sizeof(double), cmp_dbl);
  double key = 7.0;
  double *found = (double *)bsearch(&key, arr, 4, sizeof(double), cmp_dbl);
  return (double)(r1 + r2) + (found != NULL ? *found : -1.0);
}
`;
    const compiled = compileCStep(src);
    const out = new Map<string, number>();
    compiled.step({
      time: 0,
      dt: 0.01,
      firstStep: true,
      inputs: () => 0,
      setOutput: (p, v) => out.set(p, v),
      statesReal: new Float64Array(1),
      statesInt: new Int32Array(1),
    });
    // 7 + 12 + 7.0 = 26.0
    assert.equal(out.get("step"), 26.0);
  });

  test("8. Removes the JavaScript AST interpreter from step-compiler.ts", () => {
    const stepCompilerPath = new URL("../src/codegen/step-compiler.ts", import.meta.url);
    const code = fs.readFileSync(stepCompilerPath, "utf-8");
    assert.equal(code.includes("function runFrame"), false, "runFrame JS interpreter must be removed");
    assert.equal(code.includes("function evalExpr"), false, "evalExpr JS interpreter must be removed");
    assert.equal(code.includes("function execStmt"), false, "execStmt JS interpreter must be removed");
    assert.equal(code.includes("createWasmCStepFunction"), true, "step-compiler must delegate to WASM C VM");
  });
});
