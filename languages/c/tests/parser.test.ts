// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import { parseCScript } from "../src/ast.js";
import { lintCSource } from "../src/lints/rules.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const _tablesPath = path.join(__dirname, "../dist/parser.tables.bin");
const wasmPath = fs.existsSync(_tablesPath) ? _tablesPath : path.join(__dirname, "../dist/parser.wasm");

describe("@modelscript/c WASM GLR Parser Suite", () => {
  test("WASM parser parses C99 functions, structs, loops, and expressions", async () => {
    assert.ok(fs.existsSync(wasmPath), "parser.tables.bin or parser.wasm should exist");
    const wasmBytes = fs.readFileSync(wasmPath);
    const { parser } = await createWasmParser(wasmBytes);

    const cSample = `
typedef struct {
  double kp;
  double ki;
  double kd;
} PidParams;

double compute_pid(double error, double dt, PidParams* p) {
  double output = 0.0;
  output = error * p->kp;
  if (output > 100.0) {
    output = 100.0;
  } else if (output < -100.0) {
    output = -100.0;
  }
  for (int i = 0; i < 5; i++) {
    output += 0.1;
  }
  return output;
}
`;

    const tree = parser.parse(cSample);
    assert.ok(tree, "Parser should return syntax tree");
    const root = tree.rootNode;
    assert.equal(root.type, "SourceFile");
    assert.ok(root.childCount > 0);

    const errors: string[] = [];
    function checkErrors(node: any) {
      if (node.hasError && node.hasError()) {
        errors.push(`Error at [${node.startPosition.row}:${node.startPosition.column}]: ${node.text}`);
      }
      for (let i = 0; i < node.childCount; i++) {
        checkErrors(node.child(i));
      }
    }
    checkErrors(root);
    assert.deepEqual(errors, [], `Parser found errors:\n${errors.join("\n")}`);
  });

  test("WASM parser supports chained postfix expressions (arr[i].field, p->next->val, matrix[i][j])", async () => {
    const wasmBytes = fs.readFileSync(wasmPath);
    const { parser } = await createWasmParser(wasmBytes);

    const chainedSample = `
double eval_chained(Node* p, int i, int j) {
  double a = arr[i].field;
  double b = p->next->val;
  double c = matrix[i][j];
  p->items[i].count++;
  return a + b + c;
}
`;
    const tree = parser.parse(chainedSample);
    assert.ok(tree, "Parser should return syntax tree");
    const errors: string[] = [];
    function checkErrors(node: any) {
      if (node.hasError && node.hasError()) {
        errors.push(`Error at [${node.startPosition.row}:${node.startPosition.column}]: ${node.text}`);
      }
      for (let i = 0; i < node.childCount; i++) {
        checkErrors(node.child(i));
      }
    }
    checkErrors(tree.rootNode);
    assert.deepEqual(errors, [], `Parser found errors on chained postfix:\n${errors.join("\n")}`);
  });

  test("WASM parser supports full C99/C11 constructs and top-level statements", async () => {
    const wasmBytes = fs.readFileSync(wasmPath);
    const { parser } = await createWasmParser(wasmBytes);

    const c11Sample = `
typedef int (*binop_t)(int, int);
struct Point { int x; int y; };
struct Flags {
  unsigned int ready : 1;
  unsigned int mode : 3;
  unsigned int : 4;
  int (*callback)(int);
};

static inline int add_i(int a, int b) { return a + b; }
int log_fmt(const char * restrict fmt, ...);

int test_c11(const volatile int * restrict ptr, int (*cb)(int), int k) {
  _Atomic int counter = 0x10u;
  int oct = 0755;
  int bin = 0b1010UL;
  float f = 3.14f;
  long double ld = .5L;
  int arr[4] = { [0] = 1, [2] = 3 };
  struct Point p = { .x = 10, .y = 20 };
  struct Point q = (struct Point){ .x = 1, .y = 2 };
  int sz = (int)sizeof(const unsigned int *);
  int (*local_op)(int, int) = add_i;
  int res = (k > 0) ? local_op(oct, bin) : cb(sz);

  switch (k) {
    case 1:
      res += (int)f;
      break;
    case 2:
      goto done;
    default:
      res += (int)ld + arr[0] + p.x + q.y + counter + *ptr;
      break;
  }

done:
  return res;
}

x = y + 1.0;
if (x == 1) { y = 2; }
`;
    const tree = parser.parse(c11Sample);
    assert.ok(tree, "Parser should return syntax tree");
    const errors: string[] = [];
    function checkErrors(node: any) {
      const hasErr = typeof node.hasError === "function" ? node.hasError() : Boolean(node.hasError);
      if (hasErr && (node.type === "ERROR" || node.isMissing || node.childCount === 0)) {
        errors.push(`Error at [${node.startPosition.row}:${node.startPosition.column}] (${node.type}): ${node.text}`);
      }
      for (let i = 0; i < node.childCount; i++) {
        checkErrors(node.child(i));
      }
    }
    checkErrors(tree.rootNode);
    assert.deepEqual(errors, [], `Parser found errors on C11 sample:\n${errors.join("\n")}`);
  });

  test("parseCScript lowers C99/C11 constructs via WASM GLR CST and matches lintCSource line numbers", () => {
    const src = [
      "#include <stdint.h>", // line 1
      "#define MY_SCALE(v) \\", // line 2
      "  ((v) * 2)", // line 3
      "typedef struct { int x; int y; } Point;", // line 4
      "__attribute__((interrupt)) void SysTick_Handler(void) {", // line 5
      "  _Atomic(uint64_t) ticks = 0x10u;", // line 6
      "  ticks += 1;", // line 7
      "}", // line 8
      "ISR(TIMER1_COMPA_vect) {", // line 9
      "  int count = 0;", // line 10
      "  count %= 4;", // line 11
      "}", // line 12
      "int compute_c11(const volatile int * restrict ptr, int (*cb)(int), int k) {", // line 13
      "  int arr[4] = { [0] = 1, [2] = 3 };", // line 14
      "  Point pt = { .x = 10, .y = 20 };", // line 15
      "  int sz = (int)sizeof(const unsigned int *);", // line 16
      "  int diff = (k) - sz * 2;", // line 17
      "  int res = (k > 0) ? cb(arr[0]) : -pt.x;", // line 18
      "  int bad;", // line 19
      "  int zero_div = bad / (1 - 1);", // line 20
      "  do { res += 1; } while (res < 2);", // line 21
      "  switch (k) {", // line 22
      "    case 1:", // line 23
      "    case 2:", // line 24
      "      res += *ptr;", // line 25
      "      break;", // line 26
      "    default:", // line 27
      "      goto done;", // line 28
      "  }", // line 29
      "done:", // line 30
      "  return res + zero_div + diff;", // line 31
      "}", // line 32
    ].join("\n");

    const stmts = parseCScript(src);
    assert.equal(stmts.length, 3, `Expected 3 functions (typedef skipped), got ${stmts.length}`);

    const systick = stmts[0]!;
    assert.equal(systick.kind, "func");
    assert.equal(systick.name, "SysTick_Handler");
    assert.equal(systick.line, 5);
    assert.equal(systick.body[0]?.kind, "decl");
    assert.equal(systick.body[0]?.varType, "uint64_t");
    assert.equal(systick.body[0]?.line, 6);
    assert.equal(systick.body[0]?.init?.kind, "number");
    assert.equal(systick.body[0]?.init?.value, 16);

    const isr = stmts[1]!;
    assert.equal(isr.kind, "func");
    assert.equal(isr.name, "ISR(TIMER1_COMPA_vect)");
    assert.equal(isr.line, 9);
    assert.equal(isr.body[1]?.kind, "assign");
    assert.equal(isr.body[1]?.op, "=");
    assert.equal(isr.body[1]?.expr.kind, "binary");
    assert.equal(isr.body[1]?.expr.op, "%");

    const fn = stmts[2]!;
    assert.equal(fn.kind, "func");
    assert.equal(fn.name, "compute_c11");
    assert.equal(fn.line, 13);
    assert.equal(fn.params.length, 3);
    assert.equal(fn.params[0]?.name, "ptr");
    assert.equal(fn.params[0]?.isPointer, true);
    assert.equal(fn.params[1]?.name, "cb");
    assert.equal(fn.params[1]?.isPointer, true);
    assert.equal(fn.params[2]?.name, "k");

    // Verify designated initializers, sizeof, fake-cast precedence disambiguation, ternary, do-while, switch
    const arrDecl = fn.body.find((s) => s.kind === "decl" && s.name === "arr");
    assert.ok(arrDecl && arrDecl.kind === "decl");
    assert.equal(arrDecl.arraySize, 4);
    assert.equal(arrDecl.initElements?.length, 2);

    const szDecl = fn.body.find((s) => s.kind === "decl" && s.name === "sz");
    assert.ok(szDecl && szDecl.kind === "decl" && szDecl.init?.kind === "cast");
    assert.equal(szDecl.init.expr.kind, "number");
    assert.equal(szDecl.init.expr.value, 8);

    const diffDecl = fn.body.find((s) => s.kind === "decl" && s.name === "diff");
    assert.ok(diffDecl && diffDecl.kind === "decl" && diffDecl.init?.kind === "binary");
    assert.equal(diffDecl.init.op, "-", "Expected (k) - sz * 2 to lower with '-' at top");
    assert.equal(diffDecl.init.right.kind, "binary");
    assert.equal(diffDecl.init.right.op, "*");

    const sw = fn.body.find((s) => s.kind === "switch");
    assert.ok(sw && sw.kind === "switch");
    assert.equal(sw.cases.length, 2);
    assert.equal(sw.cases[0]?.values.length, 2);
    assert.equal(sw.cases[0]?.hasBreak, true);
    assert.equal(sw.cases[1]?.isDefault, true);

    // Line-number parity with lintCSource after multi-line #define and #include
    const lintDiags = lintCSource(src);
    const uninitDiag = lintDiags.find((d) => d.code === 8401 && d.message.includes("'bad'"));
    const divZeroDiag = lintDiags.find((d) => d.code === 8402);
    assert.ok(uninitDiag, `Expected M8401 for 'bad', got: ${JSON.stringify(lintDiags)}`);
    assert.ok(divZeroDiag, `Expected M8402 for / (1 - 1), got: ${JSON.stringify(lintDiags)}`);

    const badDecl = fn.body.find((s) => s.kind === "decl" && s.name === "bad");
    const zeroDivDecl = fn.body.find((s) => s.kind === "decl" && s.name === "zero_div");
    assert.equal(badDecl?.line, 19);
    assert.ok(zeroDivDecl && zeroDivDecl.kind === "decl" && zeroDivDecl.init?.kind === "binary");
    assert.equal(
      zeroDivDecl.init.left.line,
      uninitDiag.line,
      "parseCScript read line must match lintCSource M8401 line",
    );
    assert.equal(zeroDivDecl.line, divZeroDiag.line, "parseCScript line must match lintCSource M8402 line");
  });
});
