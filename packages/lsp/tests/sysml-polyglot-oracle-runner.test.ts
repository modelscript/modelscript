// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import { NumericalInterval, type QueryDB, type SymbolEntry } from "@modelscript/runtime";
import { runPolyglotCegarVerification, type PolyglotOracle } from "@modelscript/sysml2";
import {
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  loadEmbeddedKerMLStdlib,
} from "@modelscript/sysml2/factory";
import { FIELD_NAMES as sysml2FieldNames, SYNTAX_NAMES as sysml2SyntaxNames } from "@modelscript/sysml2/parser";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import {
  inferPolyglotSourceDomain,
  SysmlPolyglotOracleRunner,
  type DaeVerificationEntryOracleLike,
  type OracleRunnerValidationServiceLike,
  type OracleRunnerWorkspaceManagerLike,
} from "../src/services/index.js";

const require = createRequire(import.meta.url);

let cachedSysmlParserPromise: Promise<Awaited<ReturnType<typeof createWasmParser>>["parser"]> | null = null;

async function getSysmlParser() {
  if (!cachedSysmlParserPromise) {
    const sysmlWasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
    cachedSysmlParserPromise = createWasmParser(sysmlWasmPath, {
      syntaxNames: sysml2SyntaxNames,
      fieldNames: sysml2FieldNames,
    }).then((res) => res.parser);
  }
  return cachedSysmlParserPromise;
}

async function createSysmlQueryDb(
  source: string,
  docUri = "file:///workspace/System.sysml",
  extraDocs: Array<{ uri: string; source: string }> = [],
): Promise<QueryDB> {
  const parser = await getSysmlParser();
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);

  const sourceByUri = new Map<string, string>([[docUri, source]]);
  ws.register(
    docUri,
    () => {
      const tree = parser.parse(source);
      return tree
        ? (tree.rootNode as unknown as Parameters<Parameters<typeof ws.register>[1]>[0] extends never ? never : any)
        : null;
    },
    source,
  );

  for (const extra of extraDocs) {
    sourceByUri.set(extra.uri, extra.source);
    ws.register(
      extra.uri,
      () => {
        const tree = parser.parse(extra.source);
        return tree ? (tree.rootNode as any) : null;
      },
      extra.source,
    );
  }

  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, {
    getText: (start, end, entry) => {
      const src = entry?.resourceId ? sourceByUri.get(entry.resourceId) : undefined;
      return src ? src.slice(start, end) : null;
    },
    getNode: () => null,
  });
  return qe.toQueryDB();
}

function withExternalSymbols(
  baseDb: QueryDB,
  externalSymbols: SymbolEntry[],
  bindingsBySysmlId: Map<number, number[]>,
): QueryDB {
  const extById = new Map(externalSymbols.map((s) => [s.id, s]));
  return {
    ...baseDb,
    symbol(id) {
      return extById.get(id) ?? baseDb.symbol(id);
    },
    allEntries() {
      return [...baseDb.allEntries(), ...externalSymbols];
    },
    crossDomainBinding(symbolId) {
      const extra = bindingsBySysmlId.get(symbolId) ?? [];
      const base = baseDb.crossDomainBinding?.(symbolId) ?? [];
      return Array.from(new Set([...extra, ...base]));
    },
  };
}

describe("SysmlPolyglotOracleRunner (Live Background Tier 3 PolyglotOracle)", () => {
  it("infers sourceDomain from resource extensions and language ids", () => {
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/Actuator.mo"), "modelica");
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/bracket.scad"), "cad");
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/housing.step"), "cad");
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/driver.sp"), "ecad");
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/board.kicad_sch"), "ecad");
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/controller.sv"), "verilog");
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/bus.v"), "verilog");
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/alu.vhd"), "vhdl");
    assert.strictEqual(inferPolyglotSourceDomain("file:///a/data.json"), "custom");
  });

  it("extracts Modelica/CAD @twin metadata bounds via crossDomainBinding and resolves mass <= 50 [kg] to satisfied or violated", async () => {
    const docUri = "file:///workspace/BracketCheck.sysml";
    const otherDocUri = "file:///workspace/Other.sysml";
    const src = `
      package TwinMassModel {
        private import ISQ::*;
        private import SI::*;
        attribute mass : MassValue[1];
        constraint massLimit { mass <= 50 [kg] }
      }
    `;
    const otherSrc = `
      package OtherPkg {
        private import ISQ::*;
        attribute otherMass : MassValue[1];
      }
    `;

    const baseDb = await createSysmlQueryDb(src, docUri, [{ uri: otherDocUri, source: otherSrc }]);

    // Baseline without external bindings: massLimit is undecided
    const baselineRunner = new SysmlPolyglotOracleRunner();
    const baselineReport = await baselineRunner.verifyDocument(docUri, baseDb);
    const baselineMass = baselineReport.constraints.find((c) => c.name === "massLimit");
    assert.ok(baselineMass);
    assert.strictEqual(baselineMass.verdict, "undecided");

    const massSym = baseDb
      .allEntries()
      .find((s) => s.resourceId === docUri && s.name === "mass" && s.ruleName.endsWith("Usage"));
    const otherMassSym = baseDb.allEntries().find((s) => s.resourceId === otherDocUri && s.name === "otherMass");
    assert.ok(massSym);
    assert.ok(otherMassSym);

    // 1. Modelica/CAD @twin within limit (35000 g == 35 kg <= 50 kg) -> satisfied
    const cadMassId = 900_001;
    const otherTwinId = 900_002;
    const satExternalSymbols: SymbolEntry[] = [
      {
        id: cadMassId,
        name: "bracket_mass",
        kind: "Component",
        ruleName: "cad_attribute",
        parentId: null,
        startOffset: 0,
        endOffset: 10,
        resourceId: "file:///workspace/bracket.step",
        metadata: { defaultValue: 35000, unit: "g" },
      },
      {
        id: otherTwinId,
        name: "other_mass",
        kind: "Variable",
        ruleName: "component",
        parentId: null,
        startOffset: 0,
        endOffset: 10,
        resourceId: "file:///workspace/OtherActuator.mo",
        metadata: { value: 99, unit: "kg" },
      },
    ];
    const satDb = withExternalSymbols(
      baseDb,
      satExternalSymbols,
      new Map([
        [massSym.id, [cadMassId]],
        [otherMassSym.id, [otherTwinId]],
      ]),
    );

    const runner = new SysmlPolyglotOracleRunner();
    const extracted = runner.extractWorkspaceBindings(satDb, docUri);
    assert.strictEqual(extracted.length, 1);
    assert.strictEqual(extracted[0]!.variable, "TwinMassModel::mass");
    assert.strictEqual(extracted[0]!.value, 35000);
    assert.strictEqual(extracted[0]!.unit, "g");
    assert.strictEqual(extracted[0]!.sourceDomain, "cad");

    const satReport = await runner.verifyDocument(docUri, satDb);
    const satConstraint = satReport.constraints.find((c) => c.name === "massLimit");
    assert.ok(satConstraint);
    assert.strictEqual(satConstraint.verdict, "satisfied");
    assert.strictEqual(satReport.satisfiedCount, 1);
    assert.strictEqual(satReport.violatedCount, 0);
    assert.strictEqual(satReport.undecidedCount, 0);

    // 2. Modelica @twin exceeding limit (62.5 kg > 50 kg) -> violated
    const moMassId = 900_003;
    const vioDb = withExternalSymbols(
      baseDb,
      [
        {
          id: moMassId,
          name: "m_chassis",
          kind: "Variable",
          ruleName: "component",
          parentId: null,
          startOffset: 0,
          endOffset: 10,
          resourceId: "file:///workspace/Chassis.mo",
          metadata: { value: "62.5", unit: "kg" },
        },
      ],
      new Map([[massSym.id, [moMassId]]]),
    );

    const vioExtracted = runner.extractWorkspaceBindings(vioDb, docUri);
    assert.strictEqual(vioExtracted.length, 1);
    assert.strictEqual(vioExtracted[0]!.sourceDomain, "modelica");

    const vioReport = await runner.verifyDocument(docUri, vioDb);
    const vioConstraint = vioReport.constraints.find((c) => c.name === "massLimit");
    assert.ok(vioConstraint);
    assert.strictEqual(vioConstraint.verdict, "violated");
    assert.strictEqual(vioReport.violatedCount, 1);
  });

  it("extracts twin metadata via TGG correspondence indexer when crossDomainBinding is absent", async () => {
    const docUri = "file:///workspace/TggTwin.sysml";
    const src = `
      package TggTwinModel {
        private import ISQ::*;
        private import SI::*;
        attribute mass : MassValue[1];
        assert constraint maxMass { mass <= 50 [kg] }
      }
    `;
    const baseDb = await createSysmlQueryDb(src, docUri);
    const massSym = baseDb
      .allEntries()
      .find((s) => s.resourceId === docUri && s.name === "mass" && s.ruleName.endsWith("Usage"));
    assert.ok(massSym);

    const scadMassId = 910_001;
    const scadSym: SymbolEntry = {
      id: scadMassId,
      name: "frame_mass",
      kind: "Variable",
      ruleName: "scad_assignment",
      parentId: null,
      startOffset: 0,
      endOffset: 5,
      resourceId: "file:///workspace/frame.scad",
      metadata: { value: 42, unit: "kg" },
    };

    const dbWithExt = withExternalSymbols(baseDb, [scadSym], new Map());
    const workspaceManager: OracleRunnerWorkspaceManagerLike = {
      unifiedWorkspace: {
        tggCorrespondenceIndexer: {
          getSlotsForSymbol: (id) => (id === massSym.id ? new Set([7]) : new Set()),
          hypergraph: {
            getRecord: (slot) =>
              slot === 7
                ? {
                    isRemoved: false,
                    domainNodes: { sysml2: massSym.id, scad: scadMassId },
                  }
                : undefined,
          },
        },
      },
    };

    const runner = new SysmlPolyglotOracleRunner({ workspaceManager });
    const bindings = runner.extractWorkspaceBindings(dbWithExt, docUri);
    assert.strictEqual(bindings.length, 1);
    assert.strictEqual(bindings[0]!.sourceDomain, "cad");
    assert.strictEqual(bindings[0]!.value, 42);

    const report = await runner.verifyDocument(docUri, dbWithExt);
    assert.strictEqual(report.constraints.find((c) => c.name === "maxMass")?.verdict, "satisfied");
  });

  it("runs built-in daeReachabilityBoundsOracle, workspaceTwinMetadataOracle, and custom Tier 3 oracle to CEGAR convergence", async () => {
    const docUri = "file:///workspace/Reachability.sysml";
    const src = `
      package ReachCegar {
        private import ScalarValues::*;
        attribute temp : Real[1];
        attribute x : Real[1];
        attribute y : Real[1];
        attribute stress : Real[1];

        constraint thermalWindow { temp >= 15.0 and temp <= 85.0 }
        assert constraint circleEnvelope { x^2 + y^2 <= 25.0 }
        constraint stressLimit { stress <= 120.0 }
      }
    `;
    const baseDb = await createSysmlQueryDb(src, docUri);

    const stressSym = baseDb
      .allEntries()
      .find((s) => s.resourceId === docUri && s.name === "stress" && s.ruleName.endsWith("Usage"));
    assert.ok(stressSym);

    const feaStressId = 920_001;
    const feaStressSym: SymbolEntry = {
      id: feaStressId,
      name: "von_mises",
      kind: "Variable",
      ruleName: "fea_result",
      parentId: null,
      startOffset: 0,
      endOffset: 5,
      resourceId: "file:///workspace/bracket.inp",
      language: "fea",
      metadata: { min: 10.0, max: 95.0 },
    };
    const db = withExternalSymbols(baseDb, [feaStressSym], new Map([[stressSym.id, [feaStressId]]]));

    const daeMap = new Map<string, DaeVerificationEntryOracleLike>([
      [
        "ThermalActuator",
        {
          variableBounds: new Map([
            ["temp", new NumericalInterval(20, 75)],
            ["x", new NumericalInterval(1, 3)],
            ["unboundedVar", NumericalInterval.TOP],
          ]),
        },
      ],
    ]);

    const validationService: OracleRunnerValidationServiceLike = {
      daeVerificationResultsByUri: new Map([["file:///workspace/ThermalActuator.mo", daeMap]]),
      modelicaDaeVerificationResultsByUri: new Map([["file:///workspace/ThermalActuator.mo", daeMap]]),
    };

    const symbolsMap = new Map(db.allEntries().map((s) => [s.id, s]));
    const workspaceManager: OracleRunnerWorkspaceManagerLike = {
      unifiedWorkspace: {
        getIndex: () => ({
          symbols: symbolsMap,
          byName: new Map(),
          childrenOf: new Map(),
        }),
        tggCorrespondenceIndexer: {
          getSlotsForSymbol: (id) => (id === stressSym.id ? new Set([42]) : new Set()),
          hypergraph: {
            getRecord: (slot) =>
              slot === 42
                ? {
                    isRemoved: false,
                    domainNodes: { sysml2: stressSym.id, fea: feaStressId },
                  }
                : undefined,
          },
        },
      },
    };

    let customCalls = 0;
    const customFeaOracle: PolyglotOracle = {
      name: "CustomNonlinearEnclosureOracle",
      domain: "fea",
      verify: ({ undecidedConstraints }) => {
        customCalls++;
        if (undecidedConstraints.some((c) => c.name === "circleEnvelope")) {
          return {
            learnedBindings: [{ variable: "y", lo: 1, hi: 4, sourceDomain: "fea", sourceElement: "FEA.y" }],
          };
        }
        return {};
      },
    };

    const runner = new SysmlPolyglotOracleRunner({
      workspaceManager,
      validationService,
      customOracles: [customFeaOracle],
    });

    // 1. Test built-in oracles + custom oracle directly inside runPolyglotCegarVerification without pre-seeding!
    const directReport = await runPolyglotCegarVerification(db, {
      oracles: [runner.workspaceTwinMetadataOracle, runner.daeReachabilityBoundsOracle, customFeaOracle],
      maxIterations: 4,
    });

    assert.strictEqual(directReport.iterations, 2);
    assert.strictEqual(customCalls, 1);
    assert.strictEqual(directReport.satisfiedCount, 3);
    assert.strictEqual(directReport.violatedCount, 0);
    assert.strictEqual(directReport.undecidedCount, 0);
    assert.ok(
      directReport.tierTrace.some(
        (t) =>
          t.iteration === 1 &&
          t.tier === 3 &&
          (t.learnedBindingsCount ?? 0) >= 4 &&
          t.engine.includes("daeReachabilityBoundsOracle") &&
          t.engine.includes("workspaceTwinMetadataOracle"),
      ),
    );

    // 2. Test registerOracle / unregisterOracle + runner.verifyDocument
    let extraCalls = 0;
    const transientOracle: PolyglotOracle = {
      name: "TransientOracle",
      domain: "custom",
      verify: () => {
        extraCalls++;
        return {};
      },
    };
    runner.registerOracle(transientOracle);
    assert.strictEqual(runner.getCustomOracles().length, 2);
    assert.strictEqual(runner.unregisterOracle("TransientOracle"), true);
    assert.strictEqual(runner.unregisterOracle("DoesNotExist"), false);
    assert.strictEqual(runner.getCustomOracles().length, 1);

    const docReport = await runner.verifyDocument(docUri, db);
    assert.strictEqual(extraCalls, 0);
    assert.strictEqual(docReport.satisfiedCount, 3);
    assert.strictEqual(docReport.undecidedCount, 0);
  });

  it("caches reports by normalized URI and invalidates on .sysml or linked cross-domain edits", async () => {
    const sysmlUriRaw = "file:/workspace/MainSystem.sysml";
    const sysmlUriNorm = "file:///workspace/MainSystem.sysml";
    const otherUri = "file:///workspace/Secondary.sysml";
    const linkedMoUri = "file:///workspace/Motor.mo";

    const mainSrc = `
      package CacheMain {
        private import ISQ::*;
        private import SI::*;
        attribute mass : MassValue[1];
        assert constraint limit { mass <= 50 [kg] }
      }
    `;
    const otherSrc = `
      package CacheOther {
        private import ScalarValues::*;
        attribute flag : Boolean[1] = true;
        assert constraint flagOk { flag }
      }
    `;

    const baseDb = await createSysmlQueryDb(mainSrc, sysmlUriNorm, [{ uri: otherUri, source: otherSrc }]);
    const massSym = baseDb
      .allEntries()
      .find((s) => s.resourceId === sysmlUriNorm && s.name === "mass" && s.ruleName.endsWith("Usage"));
    assert.ok(massSym);

    const moSymId = 930_001;
    const db = withExternalSymbols(
      baseDb,
      [
        {
          id: moSymId,
          name: "m_rotor",
          kind: "Variable",
          ruleName: "component",
          parentId: null,
          startOffset: 0,
          endOffset: 5,
          resourceId: linkedMoUri,
          metadata: { value: 25, unit: "kg" },
        },
      ],
      new Map([[massSym.id, [moSymId]]]),
    );

    const runner = new SysmlPolyglotOracleRunner();
    assert.strictEqual(runner.getCachedReport(sysmlUriRaw), undefined);

    const mainReport = await runner.verifyDocument(sysmlUriRaw, db);
    const otherReport = await runner.verifyDocument(otherUri, db);

    assert.strictEqual(runner.getCachedReport(sysmlUriRaw), mainReport);
    assert.strictEqual(runner.getCachedReport(sysmlUriNorm), mainReport);
    assert.strictEqual(runner.getCachedReport(otherUri), otherReport);

    // Linked Modelica file edit invalidates MainSystem.sysml cache, leaving Secondary.sysml intact
    runner.invalidateUri("file:/workspace/Motor.mo");
    assert.strictEqual(runner.getCachedReport(sysmlUriNorm), undefined);
    assert.strictEqual(runner.getCachedReport(otherUri), otherReport);

    // Re-populate MainSystem.sysml, then invalidate direct .sysml URI
    await runner.verifyDocument(sysmlUriNorm, db);
    assert.ok(runner.getCachedReport(sysmlUriNorm));
    runner.invalidateUri(sysmlUriRaw);
    assert.strictEqual(runner.getCachedReport(sysmlUriNorm), undefined);
    assert.strictEqual(runner.getCachedReport(otherUri), otherReport);

    // Re-populate MainSystem.sysml, then invalidateAll clears everything
    await runner.verifyDocument(sysmlUriNorm, db);
    assert.ok(runner.getCachedReport(sysmlUriNorm));
    assert.ok(runner.getCachedReport(otherUri));
    runner.invalidateAll();
    assert.strictEqual(runner.getCachedReport(sysmlUriNorm), undefined);
    assert.strictEqual(runner.getCachedReport(otherUri), undefined);
  });
});
