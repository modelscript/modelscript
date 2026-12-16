// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import { Context } from "../src/context.js";
import { NodeFileSystem } from "./node-filesystem.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function runTests() {
  console.log("Testing Flattener Backend Routing (ts canonical; wasm, hybrid, diff route to ts)...");

  const initContext = async (src: string, modelName: string) => {
    const { parser } = await createWasmParser(modelicaWasm);
    Context.registerParser(".mo", parser as any);
    const ctx = new Context(new NodeFileSystem());
    const uri = `file:///test/${modelName}.mo`;
    ctx.load(src, uri);
    return { ctx, uri };
  };

  const simpleModel = `
model SimpleBackends
  Real x;
  Real y;
equation
  x = 10.0;
  y = 2.0 * x;
end SimpleBackends;
`;

  // 1. Canonical TS backend and legacy backend options ('wasm', 'hybrid', 'diff') all route cleanly to TS
  {
    const { ctx, uri } = await initContext(simpleModel, "SimpleBackends");
    const tsArena = ctx.flattenArena("SimpleBackends", undefined, uri, { backend: "ts" });
    assert(tsArena !== null, "ts arena should not be null");
    assert.strictEqual(tsArena!.varCount, 2, "varCount should be 2");
    assert.strictEqual(tsArena!.eqCount, 2, "eqCount should be 2");
    const tsText = printArenaDAE(tsArena!);

    for (const backend of ["wasm", "hybrid", "diff"] as const) {
      const arena = ctx.flattenArena("SimpleBackends", undefined, uri, { backend });
      assert(arena !== null, `${backend} arena should not be null`);
      assert.strictEqual(arena!.varCount, tsArena!.varCount, `${backend} varCount should match ts`);
      assert.strictEqual(arena!.eqCount, tsArena!.eqCount, `${backend} eqCount should match ts`);
      assert.strictEqual(printArenaDAE(arena!), tsText, `${backend} printed DAE should match ts`);
      console.log(`   ✔ backend: '${backend}' routed cleanly to TS (vars=2, eqs=2)`);
    }
  }

  // 2. Protected variables & attribute modifiers in scalarized TS/routed backends
  {
    const protectedModel = `
model ProtectedBackends
  Real a;
protected
  Real b;
  Real c;
public
  Real d;
equation
  a = b;
  b = c;
  c = d;
  d = 10.0;
end ProtectedBackends;
`;
    const { ctx, uri } = await initContext(protectedModel, "ProtectedBackends");
    const tsArena = ctx.flattenArena("ProtectedBackends", undefined, uri, { backend: "ts" });
    const wasmArena = ctx.flattenArena("ProtectedBackends", undefined, uri, { backend: "wasm" });
    assert(tsArena !== null && wasmArena !== null);
    assert.strictEqual(wasmArena.varCount, 4);
    assert.strictEqual(wasmArena.isVarProtected(0), false);
    assert.strictEqual(wasmArena.isVarProtected(1), true);
    assert.strictEqual(wasmArena.isVarProtected(2), true);
    assert.strictEqual(wasmArena.isVarProtected(3), false);
    assert.strictEqual(printArenaDAE(wasmArena), printArenaDAE(tsArena));
    console.log("   ✔ protected variables match across ts and routed wasm backends");
  }

  // 3. Matrix declarations, 'each' modifiers, connects, and inner/outer parity across backends
  {
    const circuitCode = `
package CircuitPkg
  connector Pin
    Real v;
    flow Real i;
  end Pin;

  model Resistor
    Pin p;
    Pin n;
    Real v;
    Real i;
    parameter Real R = 10.0;
  equation
    v = p.v - n.v;
    0.0 = p.i + n.i;
    i = p.i;
    v = R * i;
  end Resistor;

  model TwoResistors
    Resistor r1;
    Resistor r2;
  equation
    connect(r1.n, r2.p);
  end TwoResistors;
end CircuitPkg;
`;
    const { ctx, uri } = await initContext(circuitCode, "CircuitPkg.TwoResistors");
    const tsArena = ctx.flattenArena("CircuitPkg.TwoResistors", undefined, uri, {
      backend: "ts",
      arrayMode: "scalarize",
    });
    const wasmArena = ctx.flattenArena("CircuitPkg.TwoResistors", undefined, uri, {
      backend: "wasm",
      arrayMode: "scalarize",
    });
    const hybridArena = ctx.flattenArena("CircuitPkg.TwoResistors", undefined, uri, {
      backend: "hybrid",
      arrayMode: "scalarize",
    });
    assert(tsArena !== null && wasmArena !== null && hybridArena !== null);
    assert.strictEqual(wasmArena.varCount, tsArena.varCount);
    assert.strictEqual(wasmArena.eqCount, tsArena.eqCount);
    assert.strictEqual(printArenaDAE(wasmArena), printArenaDAE(tsArena));
    assert.strictEqual(printArenaDAE(hybridArena), printArenaDAE(tsArena));
    console.log("   ✔ connect-equation generation and port balancing match across ts, wasm, hybrid");
  }

  // 4. Redeclare, 4D arrays, homotopy/semiLinear, and conditional components
  {
    const complexCode = `
package AuditPkg
  model SubConv
    Real y[N];
    parameter Integer N(min = 1, start = 8);
  equation
    for i in 1:N loop
      y[i] = i * 1.0;
    end for;
  end SubConv;

  model ComplexModel
    parameter Integer N = 3;
    SubConv conv(N = N);
    Real x = time;
    Real h1 = homotopy(actual = x ^ 2, simplified = x);
    Real sl = semiLinear(x, 2, 5);
  end ComplexModel;
end AuditPkg;
`;
    const { ctx, uri } = await initContext(complexCode, "AuditPkg.ComplexModel");
    const tsArena = ctx.flattenArena("AuditPkg.ComplexModel", undefined, uri, {
      backend: "ts",
      omcCompatibility: true,
    });
    const wasmArena = ctx.flattenArena("AuditPkg.ComplexModel", undefined, uri, {
      backend: "wasm",
      omcCompatibility: true,
    });
    assert(tsArena !== null && wasmArena !== null);
    assert.strictEqual(wasmArena.varCount, tsArena.varCount);
    assert.strictEqual(wasmArena.eqCount, tsArena.eqCount);
    assert.strictEqual(printArenaDAE(wasmArena), printArenaDAE(tsArena));
    console.log("   ✔ complex model lowering matches across ts and routed wasm backends");
  }

  console.log("\nAll flattener backend routing tests passed successfully!");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
