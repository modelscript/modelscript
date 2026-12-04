// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildFmuArchive, generateFmuWrapperModelica, parseModelDescription } from "@modelscript/exchange/fmu";
import { Context } from "@modelscript/modelica";
import { createWasmParser } from "@modelscript/modelica/parser";
import { BinOp, Causality, DAEBuilder, EqKind, initBltWasm, Variability, VarType } from "@modelscript/runtime";
import { readZipTextEntry } from "@modelscript/runtime/wasm_container.js";
import { simulateArenaAsync } from "@modelscript/simulate";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as path from "node:path";
import { buildFmuRegistryForArena } from "../src/handlers/simulation/fmu-registry-builder.js";
import type { LspContext } from "../src/lsp-context.js";

const require = createRequire(import.meta.url);

async function runTests() {
  console.log("=== Testing End-to-End Modelica + Imported FMU Simulation ===");

  const wasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
  const { parser } = await createWasmParser(wasmPath);
  Context.registerParser(".mo", parser);
  await initBltWasm();

  // 1. Build a real .fmu archive for a dynamic gain + integrator block:
  //    y = k * u
  //    der(x) = u
  const fmuDae = new DAEBuilder();
  fmuDae.addVariable("u", VarType.Real, Variability.Continuous, Causality.Input, 0.0);
  fmuDae.addVariable("y", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
  const vX = fmuDae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
  fmuDae.setVarStartValue(vX, 0.0);
  const vK = fmuDae.addVariable("k", VarType.Real, Variability.Parameter, Causality.Local, 2.0);
  fmuDae.setVarExpression(vK, fmuDae.addRealLiteral(2.0));

  fmuDae.addEquation(
    EqKind.Simple,
    fmuDae.addNameExpr("y"),
    fmuDae.addBinaryExpr(BinOp.Mul, fmuDae.addNameExpr("k"), fmuDae.addNameExpr("u")),
  );
  fmuDae.addEquation(EqKind.Simple, fmuDae.addDerExpr(fmuDae.addNameExpr("x")), fmuDae.addNameExpr("u"));

  const built = buildFmuArchive(
    fmuDae,
    {
      modelIdentifier: "GainIntegratorFmu",
      modelName: "GainIntegratorFmu",
      target: "js",
      fmiVersion: "2",
    },
    new Set(["x"]),
  );

  const xml = readZipTextEntry(built.archive, "modelDescription.xml");
  assert.ok(xml, "Built FMU must contain modelDescription.xml");
  const desc = parseModelDescription(xml);
  const wrapperMo = generateFmuWrapperModelica(desc, "GainIntegratorFmu.fmu");

  // 2. Build an enclosing Modelica model instantiating GainIntegratorFmu with parameter override k = 3.5
  const systemMo = `
model SystemWithFmu
  GainIntegratorFmu fmu1(k = 3.5);
  Real outY;
  Real outX;
equation
  fmu1.u = 2.0;
  outY = fmu1.y;
  outX = fmu1.x;
end SystemWithFmu;
`;

  const memFiles = new Map<string, string>([
    ["/GainIntegratorFmu.mo", wrapperMo],
    ["/SystemWithFmu.mo", systemMo],
  ]);
  const ctx = Context.createBatch({
    basename: (p: string) => path.basename(p),
    extname: (p: string) => path.extname(p),
    join: (...ps: string[]) => path.join(...ps),
    resolve: (...ps: string[]) => path.resolve(...ps),
    sep: "/",
    read: (p: string) => memFiles.get(p) ?? "",
    readBinary: (p: string) => new TextEncoder().encode(memFiles.get(p) ?? ""),
    readdir: () => [],
    stat: (p: string) =>
      memFiles.has(p) ? { isFile: () => true, isDirectory: () => false, size: memFiles.get(p)!.length } : null,
  } as Parameters<typeof Context.createBatch>[0]);
  await ctx.addLibrary("/GainIntegratorFmu.mo");
  await ctx.addLibrary("/SystemWithFmu.mo");

  const arena = ctx.flattenArena("SystemWithFmu");
  assert.ok(arena, "Expected SystemWithFmu to flatten successfully");
  const fmuInstances = arena.extensionMetadata?.["fmuInstances"] as unknown[] | undefined;
  assert.ok(Array.isArray(fmuInstances) && fmuInstances.length === 1, "Expected 1 fmuInstance in DAE metadata");

  // 3. Mock LspContext holding the imported FMU archive bytes
  const mockContext = {
    connection: {
      console: {
        info: () => {},
        warn: () => {},
        error: () => {},
      },
    },
    state: {
      fmuArchives: new Map<string, Uint8Array>([["GainIntegratorFmu.fmu", built.archive]]),
    },
  } as unknown as LspContext;

  const { fmuRegistry, fmuLoader } = await buildFmuRegistryForArena(mockContext, arena);
  assert.ok(fmuRegistry, "Expected fmuRegistry to be constructed");

  const result = await simulateArenaAsync(arena, {
    startTime: 0.0,
    stopTime: 1.0,
    step: 0.05,
    solver: "euler",
    fmuRegistry,
    fmuLoader,
  });

  const lastIdx = result.t.length - 1;
  assert.ok(lastIdx > 0, "Expected multiple simulation steps");

  const yIdx = result.states.indexOf("outY");
  const xIdx = result.states.indexOf("outX");
  assert.ok(yIdx >= 0, "Expected outY in simulation states");
  assert.ok(xIdx >= 0, "Expected outX in simulation states");

  const finalY = result.y[lastIdx]![yIdx]!;
  const finalX = result.y[lastIdx]![xIdx]!;
  // k=3.5, u=2.0 -> outY = 7.0; integral of u=2.0 from 0 to 1 -> outX = 2.0
  assert.ok(Math.abs(finalY - 7.0) < 1e-4, `Expected final outY ≈ 7.0, got ${finalY}`);
  assert.ok(Math.abs(finalX - 2.0) < 1e-2, `Expected final outX ≈ 2.0, got ${finalX}`);
  console.log(`  ✔ End-to-end Modelica + FMU simulation passed (outY=${finalY.toFixed(4)}, outX=${finalX.toFixed(4)})`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
