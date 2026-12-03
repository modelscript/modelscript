// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import { isStdlibOrBuiltinSymbol } from "../src/type-checker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

describe("OMG SysML v2 & KerML Normative Standard Library Conformance", () => {
  it("hydrates the full OMG + curated standard library snapshot in < 50ms", () => {
    const ws = createSysML2WorkspaceIndex();
    const start = performance.now();
    const uri = loadEmbeddedKerMLStdlib(ws);
    const elapsed = performance.now() - start;

    assert.strictEqual(uri, "sysml2://stdlib/KerML.sysml");
    assert.ok(elapsed < 50, `Snapshot hydration took ${elapsed.toFixed(2)}ms (expected < 50ms)`);

    const unified = ws.getIndex({ eager: true });
    assert.ok(unified.symbols.size >= 10000, `Expected >= 10000 OMG stdlib symbols, got ${unified.symbols.size}`);
  });

  it("indexes all normative OMG KerML, SysML v2, and Domain Library packages", () => {
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws);
    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const normativePackages = [
      // Kernel Semantic & Data Type & Function Libraries
      "Base",
      "Links",
      "Occurrences",
      "Performances",
      "Objects",
      "ScalarValues",
      "ScalarFunctions",
      "SequenceFunctions",
      "VectorFunctions",
      "Collections",
      // Domain Libraries: Quantities, Units & Trade Studies
      "Quantities",
      "MeasurementReferences",
      "ISQ",
      "ISQBase",
      "ISQSpaceTime",
      "ISQMechanics",
      "ISQThermodynamics",
      "ISQElectromagnetism",
      "ISQAcoustics",
      "ISQOptics",
      "ISQChemistryMolecular",
      "ISQAtomicNuclear",
      "ISQInformation",
      "SI",
      "SIPrefixes",
      "USCustomaryUnits",
      "TradeStudies",
      // Systems Library
      "Parts",
      "Items",
      "Ports",
      "Connections",
      "Interfaces",
      "Allocations",
      "Actions",
      "States",
      "Calculations",
      "Constraints",
      "Requirements",
      "Cases",
      "AnalysisCases",
      "VerificationCases",
      "UseCases",
      "Views",
      "Metadata",
    ];

    for (const pkg of normativePackages) {
      const matches = db.byName(pkg).filter((e) => e.kind === "Package");
      assert.ok(matches.length > 0, `Normative OMG package '${pkg}' must be indexed`);
    }
  });

  it("resolves cross-package imports and qualified members across OMG libraries without S2002/S2005 errors", async () => {
    assert.strictEqual(isStdlibOrBuiltinSymbol("SI::kg"), true);
    assert.strictEqual(isStdlibOrBuiltinSymbol("ISQ::MassValue"), true);
    assert.strictEqual(isStdlibOrBuiltinSymbol("NumericalFunctions::abs"), true);
    assert.strictEqual(isStdlibOrBuiltinSymbol("RealFunctions::abs"), true);
    assert.strictEqual(isStdlibOrBuiltinSymbol("SIPrefixes::kilo"), true);
    assert.strictEqual(isStdlibOrBuiltinSymbol("TradeStudies::TradeStudy"), true);
    assert.strictEqual(isStdlibOrBuiltinSymbol("ISQChemistryMolecular::MolarMassValue"), true);
    assert.strictEqual(isStdlibOrBuiltinSymbol("ISQAtomicNuclear::HartreeEnergyValue"), true);
    assert.strictEqual(isStdlibOrBuiltinSymbol("ISQInformation::StorageCapacityValue"), true);

    const { parser } = await createWasmParser(sysmlWasm);
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);

    const source = `
      package OmgCrossPackageImports {
        import SI::*;
        import ISQ::*;
        import ScalarFunctions::*;
        import SIPrefixes::*;
        import TradeStudies::*;

        part def PropulsionStage {
          attribute dryMass : MassValue;
          attribute thrust : ForceValue;
          attribute molarMass : ISQChemistryMolecular::MolarMassValue;
        }

        analysis def PropulsionTrade :> TradeStudy {
          attribute massKg : Real;
        }
      }
    `;

    const docUri = "file:///workspace/OmgCrossPackageImports.sysml";
    const tree = parser.parse(source);
    assert.ok(tree?.rootNode, "Source should parse cleanly");
    const hasErr =
      typeof tree.rootNode.hasError === "function" ? tree.rootNode.hasError() : Boolean(tree.rootNode.hasError);
    assert.strictEqual(hasErr, false, "Cross-package OMG model must parse with zero syntax errors");

    ws.register(
      docUri,
      () => tree.rootNode as unknown as NonNullable<ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>>,
    );
    ws.ensureIndexed(docUri);

    const engine = createSysML2QueryEngine(ws.getIndex({ eager: true }), {
      getText: (s: number, e: number) => source.slice(s, e),
      getNode: (s: number, e: number) => tree.rootNode.descendantForIndex(s, Math.max(s, e)),
    });

    const diags = await engine.runAllLintsAsync(docUri);
    const resolutionErrors = diags.filter((d) => d.code === 2002 || d.code === 2005);
    assert.deepStrictEqual(
      resolutionErrors,
      [],
      `Expected zero S2002/S2005 resolution diagnostics, got: ${JSON.stringify(resolutionErrors)}`,
    );
  });
});
