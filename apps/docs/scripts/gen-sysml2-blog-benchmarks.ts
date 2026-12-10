// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Generates reproducible SysML v2 formal verification benchmarks for:
 *   apps/docs/docs/blog/posts/2026-12-09-sysml2-exact-formal-verification/
 *
 * Exercises ModelScript's real `@modelscript/sysml2` engines on `Apollo11MissionSubset.sysml`:
 *   1. Native WASM GLR parse check (zero syntax errors) + constraint extraction
 *   2. Nominal SAT verification (`verifyModelConstraints` + `solveSysmlDisjunctiveCdclT` + `extractMinimalUnsatCore`)
 *   3. 1-line tightened edit (`46000 [kg]` -> `43500 [kg]`) -> QuickXplain & Deletion Minimal UNSAT Core (MUS)
 *   4. Exact-rational OMT minimization (`optimizeSysmlObjective`) with verified rational witness
 *   5. Exact SI unit rescaling & dimensional conflict detection (`propagatePolyglotIntervals`)
 *   6. Cryptographic `DigitalThreadProofManifest` generation & tamper detection
 *
 * Usage:
 *   npx tsx apps/docs/scripts/gen-sysml2-blog-benchmarks.ts
 */

import { createWasmParser } from "@modelscript/dsl";
import { ProofManifestGenerator, type QueryDB, type SymbolEntry } from "@modelscript/runtime";
import {
  convertUnitValue,
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  extractBodyResultExpressionText,
  extractMinimalUnsatCore,
  formatSysML2Value,
  generatePolyglotVerificationCertificate,
  loadEmbeddedKerMLStdlib,
  optimizeSysmlObjective,
  parseKermlExpression,
  parseSysmlSource,
  propagatePolyglotIntervals,
  registerSysmlWasmParser,
  runNormativeValidationChecks,
  solveFeasibleSysmlConfigurations,
  solveSysmlDisjunctiveCdclT,
  verifyModelConstraints,
  verifyPolyglotCertificate,
  type UnsatCoreConstraintInput,
} from "@modelscript/sysml2";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../../..");

const postDir = path.join(repoRoot, "apps/docs/docs/blog/posts/2026-12-09-sysml2-exact-formal-verification");
const sysmlPath = path.join(postDir, "files/Apollo11MissionSubset.sysml");
const parserTablesPath = path.join(repoRoot, "languages/sysml2/dist/parser.tables.bin");
const parserWasmPath = path.join(repoRoot, "languages/sysml2/dist/parser.wasm");
const parserPath = fs.existsSync(parserTablesPath) ? parserTablesPath : parserWasmPath;

const outJsonPath = path.join(repoRoot, "apps/docs/docs/.vitepress/theme/data/sysml2-blog-benchmarks.generated.json");

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

function countCstErrors(node: any): number {
  if (!node) return 1;
  let errors = 0;
  const stack = [node];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    const t = cur.type ?? "";
    if (t === "ERROR" || t === "MISSING" || cur.isMissing) {
      errors++;
    }
    const children = cur.children ?? [];
    for (let i = 0; i < children.length; i++) {
      stack.push(children[i]);
    }
  }
  return errors;
}

async function buildModelDb(
  parser: any,
  source: string,
  uri = "file:///workspace/Apollo11MissionSubset.sysml",
): Promise<QueryDB> {
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  ws.register(
    uri,
    () => {
      const tree = parser.parse(source);
      return tree ? (tree.rootNode as any) : null;
    },
    source,
  );
  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, {
    getText: (s, e, entry) => (entry?.resourceId === uri ? source.slice(s, e) : null),
    getNode: () => null,
  });
  return qe.toQueryDB();
}

function collectAssertedConstraints(db: QueryDB): { scopeSym: SymbolEntry; constraints: UnsatCoreConstraintInput[] } {
  const scopeSym = db
    .byName("Apollo11MissionBudget")
    .find((s) => !s.resourceId?.startsWith("sysml2://stdlib/") && s.ruleName === "PartDefinition");
  assert.ok(scopeSym, "Expected Apollo11MissionBudget PartDefinition in QueryDB");

  const constraints: UnsatCoreConstraintInput[] = [];
  for (const sym of db.allEntries()) {
    if (sym.resourceId?.startsWith("sysml2://stdlib/")) continue;
    if (sym.ruleName !== "AssertConstraintUsage") continue;
    const expr = extractBodyResultExpressionText(db, sym);
    assert.ok(expr, `Expected constraint expression for ${sym.name}`);
    const id = sym.name && sym.name !== "<anonymous>" ? sym.name : `c_${sym.id}`;
    constraints.push({ id, name: id, expr, scopeSym: sym });
  }
  return { scopeSym, constraints };
}

async function main() {
  const source = fs.readFileSync(sysmlPath, "utf-8");
  const { parser } = await createWasmParser(parserPath);
  registerSysmlWasmParser(parser as any);

  // 1. Parse check (WASM GLR, after 1 warmup parse matching all solver loops below)
  const parseTimes: number[] = [];
  let rootNode: any = parser.parse(source)?.rootNode ?? null;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const tree = parser.parse(source);
    parseTimes.push(performance.now() - t0);
    rootNode = tree?.rootNode ?? null;
  }
  const parseErrors = countCstErrors(rootNode);
  const directParseRoot = parseSysmlSource(source);
  const directParseErrors = countCstErrors(directParseRoot);
  assert.strictEqual(parseErrors, 0, `Expected 0 GLR parse errors, got ${parseErrors}`);
  assert.strictEqual(directParseErrors, 0, `Expected 0 parseSysmlSource errors, got ${directParseErrors}`);

  // 2. Build QueryDB and verify nominal model (SAT) + normative lint check
  const dbNominal = await buildModelDb(parser, source);
  const normativeDiagnostics = runNormativeValidationChecks(dbNominal);
  const normativeErrors = normativeDiagnostics.filter((d) => d.severity === "error");
  assert.strictEqual(
    normativeErrors.length,
    0,
    `Expected 0 normative validation errors, got: ${JSON.stringify(normativeErrors)}`,
  );
  const { scopeSym: nominalScope, constraints: nominalConstraints } = collectAssertedConstraints(dbNominal);
  assert.ok(nominalConstraints.length >= 15, `Expected >= 15 constraints, got ${nominalConstraints.length}`);

  const verifyNominalTimes: number[] = [];
  let nominalVerify = await verifyModelConstraints(dbNominal, { ranges: true, solve: true, unsatCore: true });
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    nominalVerify = await verifyModelConstraints(dbNominal, { ranges: true, solve: true, unsatCore: true });
    verifyNominalTimes.push(performance.now() - t0);
  }
  assert.strictEqual(nominalVerify.violatedCount, 0, "Nominal model should have 0 violated constraints");
  assert.strictEqual(nominalVerify.unsatCore?.isUnsat, false, "Nominal model should be SAT");

  const nominalFullExpr = nominalConstraints.map((c) => `(${c.expr})`).join(" and ");
  const cdclSatTimes: number[] = [];
  let cdclSat = solveSysmlDisjunctiveCdclT(dbNominal, parseKermlExpression(nominalFullExpr), nominalScope);
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    cdclSat = solveSysmlDisjunctiveCdclT(dbNominal, parseKermlExpression(nominalFullExpr), nominalScope);
    cdclSatTimes.push(performance.now() - t0);
  }
  assert.strictEqual(cdclSat.status, "satisfiable", "Nominal full conjunction must be SAT under CDCL(T)");

  // 3. Tightened 1-line edit -> QuickXplain & Deletion MUS
  const tightenedSource = source.replace(
    /(assert\s+constraint\s+maxTliPayloadMass\s*\{\s*tliPayloadMass\s*<=\s*)46000(\s*\[kg\])/,
    "$143500$2",
  );
  assert.notStrictEqual(tightenedSource, source, "Expected 1-line replacement to change source");
  const dbTight = await buildModelDb(parser, tightenedSource, "file:///workspace/Apollo11MissionSubset_Tight.sysml");
  const { constraints: tightConstraints } = collectAssertedConstraints(dbTight);

  const qxTimes: number[] = [];
  let qxMus = extractMinimalUnsatCore(dbTight, tightConstraints, undefined, { algorithm: "quickxplain" });
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    qxMus = extractMinimalUnsatCore(dbTight, tightConstraints, undefined, { algorithm: "quickxplain" });
    qxTimes.push(performance.now() - t0);
  }
  assert.strictEqual(qxMus.isUnsat, true, "Tightened model must be UNSAT");
  assert.deepStrictEqual(
    qxMus.coreIds,
    ["spacecraftMassFloors", "tliPayloadRollup", "maxTliPayloadMass"],
    `Expected exact 3-element MUS, got ${JSON.stringify(qxMus.coreIds)}`,
  );

  const delTimes: number[] = [];
  let delMus = extractMinimalUnsatCore(dbTight, tightConstraints, undefined, { algorithm: "deletion" });
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    delMus = extractMinimalUnsatCore(dbTight, tightConstraints, undefined, { algorithm: "deletion" });
    delTimes.push(performance.now() - t0);
  }
  assert.strictEqual(delMus.isUnsat, true);
  assert.deepStrictEqual(delMus.coreIds, ["spacecraftMassFloors", "tliPayloadRollup", "maxTliPayloadMass"]);

  // Verify true irreducibility: dropping each single constraint in MUS restores SAT
  const irreducibilityChecks: Array<{ dropped: string; isUnsat: boolean }> = [];
  for (const dropId of qxMus.coreIds) {
    const sub = tightConstraints.filter((c) => c.id !== dropId);
    const subRes = extractMinimalUnsatCore(dbTight, sub, undefined, { algorithm: "quickxplain" });
    assert.strictEqual(subRes.isUnsat, false, `Dropping ${dropId} must restore SAT`);
    irreducibilityChecks.push({ dropped: dropId, isUnsat: subRes.isUnsat });
  }

  // 4. Exact-Rational OMT minimization over full coupled Apollo 11 model
  // Calls optimizeSysmlObjective with zero manual filtering and no explicit scopeSym,
  // matching the live browser workbench LSP call (miscEndpoints.ts) 1:1.
  const omtTimes: number[] = [];
  let omtRes = optimizeSysmlObjective(dbNominal, {
    objectiveExpr: "tliPayloadMass",
    direction: "minimize",
  });
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    omtRes = optimizeSysmlObjective(dbNominal, {
      objectiveExpr: "tliPayloadMass",
      direction: "minimize",
    });
    omtTimes.push(performance.now() - t0);
  }
  assert.strictEqual(omtRes.status, "optimal", `Expected optimal OMT status, got ${omtRes.status} (${omtRes.reason})`);
  assert.ok(omtRes.objectiveValue, "Expected OMT objectiveValue");
  assert.strictEqual(formatSysML2Value(omtRes.objectiveValue), "45380");

  // 5. Unit rescaling & dimensional conflict check (`propagatePolyglotIntervals`)
  const sampleScaleConv = convertUnitValue(20000, "g", "kg", dbNominal);
  assert.ok(sampleScaleConv);
  assert.strictEqual(sampleScaleConv.value.format("exact"), "20");
  const powerScaleConv = convertUnitValue(3, "kW", "W", dbNominal);
  assert.ok(powerScaleConv);
  assert.strictEqual(powerScaleConv.value.format("exact"), "3000");

  const polyglotRes = propagatePolyglotIntervals(
    dbNominal,
    [
      {
        variable: "lunarSampleMass",
        lo: 20000,
        hi: 25000,
        unit: "g",
        sourceDomain: "cad",
        sourceElement: "ALSRC.SampleBox",
      },
      { variable: "csmMass", lo: 30440, hi: 31000, unit: "kg", sourceDomain: "modelica", sourceElement: "CSM107.Mass" },
      {
        variable: "csmPowerGenerated",
        value: 3,
        unit: "kW",
        sourceDomain: "modelica",
        sourceElement: "FuelCells.Power",
      },
      // Intentional dimensional conflict to showcase 7D SI check (10 [kW] assigned to MassValue `tliPayloadMass`)
      { variable: "tliPayloadMass", value: 10, unit: "kW", sourceDomain: "fea", sourceElement: "Thermal.HeatLoad" },
    ],
    { valueUnits: "si" },
  );
  assert.strictEqual(polyglotRes.dimensionConflicts.length, 1);

  // 6. Feasible Discrete Configuration Pruning
  const configSolve = await solveFeasibleSysmlConfigurations(dbNominal);

  // 7. Cryptographic ProofManifest directly on `Apollo11MissionSubset.sysml` (`apollo11FlightStack`)
  const certT0 = performance.now();
  const cert = await generatePolyglotVerificationCertificate(dbNominal, {
    modelName: "Apollo11MissionThread",
    scopeFilter: "apollo11FlightStack",
    evaluatedTargets: ["Apollo11MissionSubset::apollo11FlightStack::injectedCsmLmMass"],
    artifacts: [{ domain: "sysml", pathOrUri: "file:///workspace/Apollo11MissionSubset.sysml", content: source }],
    signWithHmacSecret: "apollo11-blog-demo-hmac-2026",
  });
  const certMs = round(performance.now() - certT0, 2);
  const validBeforeTamper = verifyPolyglotCertificate(
    cert.manifest,
    { "file:///workspace/Apollo11MissionSubset.sysml": source },
    "apollo11-blog-demo-hmac-2026",
  );
  assert.strictEqual(validBeforeTamper.valid, true);
  assert.strictEqual(ProofManifestGenerator.verifyManifest(cert.manifest).isValid, true);

  const tamperedCheck = verifyPolyglotCertificate(
    cert.manifest,
    { "file:///workspace/Apollo11MissionSubset.sysml": source.replace("45380 [kg]", "43500 [kg]") },
    "apollo11-blog-demo-hmac-2026",
  );
  assert.strictEqual(tamperedCheck.valid, false);

  const formattedWitness: Record<string, string> = {};
  if (cdclSat.status === "satisfiable") {
    for (const [k, v] of Object.entries(cdclSat.witness)) {
      formattedWitness[k] = formatSysML2Value(v);
    }
  }
  const omtWitnessFormatted: Record<string, string> = {};
  if (omtRes.witness) {
    for (const [k, v] of Object.entries(omtRes.witness)) {
      omtWitnessFormatted[k] = formatSysML2Value(v);
    }
  }

  const output = {
    measuredAt: new Date().toISOString(),
    model: {
      file: "Apollo11MissionSubset.sysml",
      lineCount: source.split("\n").length,
      parseErrors,
      normativeErrors: normativeErrors.length,
      constraintCount: nominalConstraints.length,
    },
    timingsMs: {
      wasmGlrParseMedianMs: round(median(parseTimes), 2),
      verifyModelConstraintsMedianMs: round(median(verifyNominalTimes), 2),
      cdclTSatMedianMs: round(median(cdclSatTimes), 2),
      quickXplainMusMedianMs: round(median(qxTimes), 2),
      deletionMusMedianMs: round(median(delTimes), 2),
      omtMinimizationMedianMs: round(median(omtTimes), 2),
      proofManifestMs: certMs,
    },
    nominalSat: {
      status: cdclSat.status,
      cdclIterations: cdclSat.iterations,
      violatedCount: nominalVerify.violatedCount,
      satisfiedCount: nominalVerify.satisfiedCount,
      undecidedCount: nominalVerify.undecidedCount,
      witness: formattedWitness,
    },
    tightenedMus: {
      edit: "tliPayloadMass <= 46000 [kg] -> tliPayloadMass <= 43500 [kg]",
      isUnsat: qxMus.isUnsat,
      coreIds: qxMus.coreIds,
      quickXplainIterations: qxMus.iterations,
      deletionIterations: delMus.iterations,
      irreducibilityChecks,
    },
    omtMinimization: {
      objective: "tliPayloadMass",
      status: omtRes.status,
      objectiveValue: formatSysML2Value(omtRes.objectiveValue!),
      iterations: omtRes.iterations,
      witness: omtWitnessFormatted,
    },
    unitRescaling: {
      lunarSample20000gInKg: sampleScaleConv.value.format("exact"),
      csmPower3kWInW: powerScaleConv.value.format("exact"),
      dimensionConflictsDetected: polyglotRes.dimensionConflicts.length,
      dimensionConflictMessage: polyglotRes.dimensionConflicts[0]?.message ?? "",
    },
    discretePruning: {
      totalCombinationsChecked: configSolve.totalCombinationsChecked,
      feasibleCount: configSolve.feasibleConfigs.length,
      prunedCount: configSolve.prunedCount,
    },
    proofManifest: {
      digestSha256: cert.digest,
      isCertifiedCompliant: cert.manifest.isCertifiedCompliant,
      validBeforeTamper: validBeforeTamper.valid,
      validAfterTamper: tamperedCheck.valid,
      tamperReason: tamperedCheck.reason ?? "",
    },
  };

  fs.writeFileSync(outJsonPath, `${JSON.stringify(output, null, 2)}\n`, "utf-8");
  console.log("✓ Wrote", outJsonPath);
  console.log(JSON.stringify(output, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
