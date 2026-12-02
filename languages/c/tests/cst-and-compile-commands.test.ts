// SPDX-License-Identifier: AGPL-3.0-or-later

import { CFGEdgeKind } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  extractCompilerFlags,
  parseCompileCommands,
  resolveCompileCommandsTargets,
} from "../src/formal/compile-commands.js";
import { lowerCCstToCfg, verifyMisraPreprocessor } from "../src/formal/cst-to-cfg-lowerer.js";

describe("@modelscript/c Track 4: WASM C11 CST Lowering, MISRA Preprocessor & compile_commands.json", () => {
  test("lowers C11 goto/labels, switch, loops, union, bitfields, typedef, and function pointers from WASM CST", async () => {
    const src = `
#include <stdint.h>
#define LIMIT 10

typedef unsigned int u32;
typedef int (*binop_t)(int, int);

typedef union RegisterValue {
  u32 raw;
  float f32;
} RegisterValue;

struct StatusBits {
  unsigned int ready : 1;
  unsigned int mode : 3;
  unsigned int : 4;
};

int add_vals(int a, int b) {
  return a + b;
}

int dispatch(binop_t op, int k, int limit) {
  int acc = 0;
  RegisterValue rv;
  rv.raw = 0;

  int (*local_op)(int, int) = add_vals;
  acc = (*local_op)(acc, 1);
  acc = op(acc, k);

  if (k < 0) {
    goto on_error;
  }

  switch (k) {
    case 1:
      acc += 10;
      break;
    case 2:
      acc += 20;
      goto done;
    default:
      acc += 1;
  }

  for (int i = 0; i < limit; i++) {
    acc += i;
    if (acc > 50) {
      goto done;
    }
  }

  while (acc > 100) {
    acc--;
  }

on_error:
  acc = -1;
done:
  return acc;
}
`;

    const res = await lowerCCstToCfg(src);

    assert.ok(res.rootNode !== null, "Expected non-null WASM CST rootNode");
    assert.ok(res.functions.includes("add_vals"));
    assert.ok(res.functions.includes("dispatch"));

    // Typedefs
    const typedefAliases = new Set(res.typedefs.map((t) => t.alias));
    assert.ok(typedefAliases.has("u32"), `Expected u32 typedef, got ${[...typedefAliases]}`);
    assert.ok(typedefAliases.has("binop_t"), `Expected binop_t typedef, got ${[...typedefAliases]}`);
    assert.ok(typedefAliases.has("RegisterValue"), `Expected RegisterValue typedef, got ${[...typedefAliases]}`);
    const fnPtrTypedef = res.typedefs.find((t) => t.alias === "binop_t");
    assert.equal(fnPtrTypedef?.isFunctionPointer, true);
    const unionTypedef = res.typedefs.find((t) => t.alias === "RegisterValue");
    assert.equal(unionTypedef?.isUnion, true);

    // Unions
    assert.equal(res.unions.length, 1);
    assert.equal(res.unions[0]?.name, "RegisterValue");
    assert.equal(res.unions[0]?.isTypedef, true);
    assert.deepEqual(
      res.unions[0]?.fields.map((f) => f.name),
      ["raw", "f32"],
    );

    // Bitfields
    assert.equal(res.bitfields.length, 3);
    assert.deepEqual(
      res.bitfields.map((b) => ({ owner: b.structOrUnionName, field: b.fieldName, width: b.width })),
      [
        { owner: "StatusBits", field: "ready", width: 1 },
        { owner: "StatusBits", field: "mode", width: 3 },
        { owner: "StatusBits", field: "(anonymous)", width: 4 },
      ],
    );

    // Function pointer calls (both `(*local_op)(...)` and typedef'd `op(...)`)
    assert.ok(
      res.functionPointerCalls.some((c) => c.callee === "local_op" && c.isDereferenced),
      `Expected dereferenced local_op call, got ${JSON.stringify(res.functionPointerCalls)}`,
    );
    assert.ok(
      res.functionPointerCalls.some((c) => c.callee === "op" && c.declaredType === "binop_t"),
      `Expected binop_t op call, got ${JSON.stringify(res.functionPointerCalls)}`,
    );

    // Goto / labels
    const labelNames = new Set(res.gotoLabels.filter((g) => g.kind === "label").map((g) => g.name));
    assert.ok(labelNames.has("on_error"), "Expected on_error label");
    assert.ok(labelNames.has("done"), "Expected done label");

    const gotos = res.gotoLabels.filter((g) => g.kind === "goto");
    assert.equal(gotos.length, 3);
    assert.ok(gotos.every((g) => g.resolved && g.targetBlockId !== undefined));

    // GenericCFG structure: TrueBranch, FalseBranch, Return edges, natural loops, and RPO
    const trueEdges = res.cfg.edges.filter((e) => e.kind === CFGEdgeKind.TrueBranch);
    const falseEdges = res.cfg.edges.filter((e) => e.kind === CFGEdgeKind.FalseBranch);
    const returnEdges = res.cfg.edges.filter((e) => e.kind === CFGEdgeKind.Return);
    assert.ok(trueEdges.length >= 5, `Expected >= 5 TrueBranch edges, got ${trueEdges.length}`);
    assert.ok(falseEdges.length >= 4, `Expected >= 4 FalseBranch edges, got ${falseEdges.length}`);
    assert.ok(returnEdges.length >= 2, `Expected >= 2 Return edges, got ${returnEdges.length}`);

    const loops = res.cfg.detectNaturalLoops();
    const loopHeaders = new Set(loops.map((l) => res.cfg.getBlock(l.headerBlockId)?.label));
    assert.ok(loopHeaders.has("for_header"), `Expected for_header loop, got ${[...loopHeaders]}`);
    assert.ok(loopHeaders.has("while_header"), `Expected while_header loop, got ${[...loopHeaders]}`);

    const rpo = res.cfg.computeRPO();
    assert.equal(rpo[0], res.cfg.entryBlockId);
    assert.equal(rpo.length, res.cfg.blocks.size);
  });

  test("recovers raw function-pointer parameters in WASM CST lowering", async () => {
    const src = `
int apply_twice(int (*cb)(int), int v) {
  int a = (*cb)(v);
  int b = cb(a);
  return b;
}
`;
    const res = await lowerCCstToCfg(src);
    assert.ok(res.functions.includes("apply_twice"));
    assert.equal(res.functionPointerCalls.length, 2);
    assert.ok(res.functionPointerCalls.some((c) => c.callee === "cb" && c.isDereferenced));
    assert.ok(res.functionPointerCalls.some((c) => c.callee === "cb" && !c.isDereferenced));
  });

  test("verifies MISRA C:2012 preprocessor rules (Dir 4.9, 20.5, 20.7, 20.10) and allows clean constant #define", () => {
    const cleanSource = `
#define MAX_ITEMS 64
#define PI_APPROX (3.14159)
#define BIT_MASK (0xFFU)
/* #define IGNORED(x) x + 1 */
// #undef IGNORED
int main(void) { return MAX_ITEMS; }
`;
    const cleanDiags = verifyMisraPreprocessor(cleanSource);
    assert.deepEqual(
      cleanDiags,
      [],
      `Clean constant #define should have zero diagnostics, got: ${JSON.stringify(cleanDiags)}`,
    );

    const badSource = `
#define GOOD_PARENS(x) ((x) + 1)
#define SQR(x) x * x
#define SUM(a, b) (a + b)
#define STR(s) #s
#define PASTE(p, q) p##q
#undef SQR
`;
    const diags = verifyMisraPreprocessor(badSource);

    // Dir 4.9: all 5 function-like macros flagged
    const dir49 = diags.filter((d) => d.rule === "MISRA-C:2012-Dir-4.9");
    assert.equal(dir49.length, 5, `Expected 5 Dir 4.9 diagnostics, got ${JSON.stringify(dir49)}`);

    // Rule 20.5: #undef SQR
    const rule205 = diags.filter((d) => d.rule === "MISRA-C:2012-Rule-20.5");
    assert.equal(rule205.length, 1);
    assert.equal(rule205[0]?.macroName, "SQR");

    // Rule 20.7: SQR(x) and SUM(a, b), NOT GOOD_PARENS(x), NOT STR(s), NOT PASTE(p, q)
    const rule207 = diags.filter((d) => d.rule === "MISRA-C:2012-Rule-20.7");
    assert.deepEqual(
      rule207.map((d) => `${d.macroName}:${d.parameterName}`),
      ["SQR:x", "SUM:a", "SUM:b"],
      `Unexpected Rule 20.7 diagnostics: ${JSON.stringify(rule207)}`,
    );

    // Rule 20.10: STR (#) and PASTE (##)
    const rule2010 = diags.filter((d) => d.rule === "MISRA-C:2012-Rule-20.10");
    assert.equal(rule2010.length, 2);
    assert.deepEqual(
      rule2010.map((d) => d.macroName),
      ["STR", "PASTE"],
    );
  });

  test("parses compile_commands.json (arguments array & quoted command string) and extracts flags and workspace targets", () => {
    const dbJson = JSON.stringify([
      {
        directory: "/repo/build",
        file: "../src/controller.c",
        arguments: [
          "/usr/bin/clang",
          "-std=c11",
          "-DMAX_GAIN=100",
          "-D",
          "ENABLE_FILTER",
          "-DREMOVED=1",
          "-UREMOVED",
          "-UOLD_MACRO",
          "-I../include",
          "-isystem",
          "/opt/sysroot/include",
          "-c",
          "../src/controller.c",
        ],
      },
      {
        directory: "/repo/build",
        file: "/repo/src/sensor.c",
        command:
          '/usr/bin/gcc -std=gnu99 -DDEVICE_NAME="Sensor Alpha" -DESCAPED=\\"ok\\" -UNDEBUG -I"/repo/third party/inc" -I../include -c /repo/src/sensor.c',
      },
    ]);

    const entries = parseCompileCommands(dbJson);
    assert.equal(entries.length, 2);

    const flags0 = extractCompilerFlags(entries[0] as (typeof entries)[number]);
    assert.equal(flags0.standard, "c11");
    assert.deepEqual(flags0.defines, {
      MAX_GAIN: "100",
      ENABLE_FILTER: "1",
    });
    assert.deepEqual(flags0.undefines, ["REMOVED", "OLD_MACRO"]);
    assert.deepEqual(flags0.includePaths, ["../include", "/opt/sysroot/include"]);

    const flags1 = extractCompilerFlags(entries[1] as (typeof entries)[number]);
    assert.equal(flags1.standard, "gnu99");
    assert.deepEqual(flags1.defines, {
      DEVICE_NAME: "Sensor Alpha",
      ESCAPED: '"ok"',
    });
    assert.deepEqual(flags1.undefines, ["NDEBUG"]);
    assert.deepEqual(flags1.includePaths, ["/repo/third party/inc", "../include"]);

    const targets = resolveCompileCommandsTargets(entries, { workspaceRoot: "/repo" });
    assert.equal(targets.length, 2);
    assert.deepEqual(targets[0], {
      uri: "src/controller.c",
      directory: "/repo/build",
      defines: { MAX_GAIN: "100", ENABLE_FILTER: "1" },
      undefines: ["REMOVED", "OLD_MACRO"],
      includePaths: ["/repo/include", "/opt/sysroot/include"],
      standard: "c11",
    });
    assert.deepEqual(targets[1], {
      uri: "src/sensor.c",
      directory: "/repo/build",
      defines: { DEVICE_NAME: "Sensor Alpha", ESCAPED: '"ok"' },
      undefines: ["NDEBUG"],
      includePaths: ["/repo/third party/inc", "/repo/include"],
      standard: "gnu99",
    });
  });
});
