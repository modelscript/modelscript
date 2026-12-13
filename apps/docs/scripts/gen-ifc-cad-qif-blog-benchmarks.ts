// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Generates reproducible digital-thread benchmarks for the Syria Great Mosque of Aleppo
 * heritage structural & seismic retrofit blog post (`IFC4` + `OpenSCAD/STEP AP242` + `QIF 3.0`):
 *   1. IFC4 parsing, 3D pointed-arch & revolved-dome tessellation, 2D floorplan slicing,
 *      BVH clash detection, Z3/SMT building-code verification (`IBC-2024`, `ADA-2010`,
 *      `ASHRAE-90.1-2022`, `NFPA-101`), 2D Dijkstra egress routing, and 6-zone RC thermal
 *      DAE simulation during a 12 h grid outage.
 *   2. OpenSCAD parametric lint + ISO 10303-21 STEP AP242 B-Rep compilation (`MinaretSeismicAnchor`).
 *   3. ISO 23952 QIF 3.0 metrology linting (`M8101`-`M8109`), STEP AP242 entity reconciliation,
 *      ASME Y14.5 MMC bonus tolerance verification, SPC capability (`Cp`, `Cpk`, `Pp`, `Ppk`, `TUR`),
 *      DAE lowering, and SysML v2 / Modelica projections.
 *
 * Usage:
 *   npx tsx apps/docs/scripts/gen-ifc-cad-qif-blog-benchmarks.ts
 */

import {
  applyIfcPlacementTransform,
  CODE_PACK_PRESETS,
  compileIfcDocument,
  computeEgressTravelPaths,
  detectIfcClashes,
  indexIfcDocument,
  lintIfcContent,
  lowerIfcToThermalDae,
  resizeIfcElement,
  sliceAllDocumentFloorplans,
  updateIfcPropertyValue,
  verifyIfcBuildingCodes,
  verifyIfcCodePack,
  type CodePackId,
} from "@modelscript/ifc";
import {
  evaluateActualCompliance,
  evaluateQifSpc,
  lintQifDocument,
  lowerQifToDae,
  parseQif,
  qifToModelica,
  qifToSysML2,
  reconcileStepWithQif,
} from "@modelscript/qif";
import { initBltWasm } from "@modelscript/runtime";
import { compileScadStepFromSources, lintScad } from "@modelscript/scad";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { simulateArena } from "../../../packages/simulate/dist/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../../..");

const filesDir = path.join(
  repoRoot,
  "apps/docs/docs/blog/posts/2026-12-13-open-source-ifc-scad-qif-syria-reconstruction/files",
);
const outJsonPath = path.join(
  repoRoot,
  "apps/docs/docs/.vitepress/theme/data/ifc-cad-qif-blog-benchmarks.generated.json",
);

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

function measureMs<T>(fn: () => T, runs = 5): { result: T; medianMs: number } {
  const times: number[] = [];
  let last!: T;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    last = fn();
    times.push(performance.now() - t0);
  }
  return { result: last, medianMs: round(median(times), 2) };
}

async function main() {
  await initBltWasm();
  const ifcText = fs.readFileSync(path.join(filesDir, "aleppo_great_mosque.ifc"), "utf8");
  const scadText = fs.readFileSync(path.join(filesDir, "minaret_seismic_anchor.scad"), "utf8");
  const qifText = fs.readFileSync(path.join(filesDir, "anchor_lot_inspection.qif"), "utf8");

  // ── 1. IFC4 Audit (Pre-Fix) ────────────────────────────────────────────────
  const { result: ifcIndex, medianMs: ifcIndexMs } = measureMs(() => indexIfcDocument(ifcText));
  const { result: ifcMeshes, medianMs: ifcMeshMs } = measureMs(() =>
    compileIfcDocument(ifcIndex, { applyVoids: true }),
  );
  const { result: floorplans, medianMs: floorplanMs } = measureMs(() =>
    sliceAllDocumentFloorplans(ifcIndex, ifcMeshes),
  );
  const { result: ifcLints, medianMs: ifcLintMs } = measureMs(() => lintIfcContent(ifcText, ifcIndex));
  const { result: clashesPre, medianMs: clashMs } = measureMs(() =>
    detectIfcClashes(ifcMeshes, { index: ifcIndex, minClearanceM: 0 }),
  );

  const tVerify0 = performance.now();
  const witnessesPre = await verifyIfcBuildingCodes(ifcIndex);
  const verifyMs = round(performance.now() - tVerify0, 2);

  const packIds: CodePackId[] = ["IBC-2024", "ADA-2010", "ASHRAE-90.1-2022", "NFPA-101"];
  const codePacksPre = await Promise.all(
    packIds.map(async (id) => {
      const rep = await verifyIfcCodePack(ifcIndex, ifcMeshes, id);
      return {
        id,
        title: CODE_PACK_PRESETS[id].title,
        passed: rep.passed,
        failingCount: rep.witnesses.filter((w) => !w.passed).length,
      };
    }),
  );

  const egressPaths = computeEgressTravelPaths(ifcIndex, ifcMeshes);
  const finiteEgress = egressPaths.filter((p) => Number.isFinite(p.travelDistanceM) && p.reachable);
  const maxEgressM = finiteEgress.reduce((mx, p) => Math.max(mx, p.travelDistanceM), 0);
  const haramPath = finiteEgress.find((p) => p.spaceName.includes("Haram")) ?? finiteEgress[0];

  // Thermal RC DAE Lowering & 12-hour (43,200 s) 40 °C Summer Grid-Outage Simulation (standby load 0.5 W/m²)
  const { result: thermalDae, medianMs: thermalLowerMs } = measureMs(() =>
    lowerIfcToThermalDae(ifcIndex, { outdoorTempK: 313.15, internalGainWPerM2: 0.5 }),
  );
  const tSim0 = performance.now();
  const thermalSim = simulateArena(thermalDae.dae, {
    startTime: 0,
    stopTime: 43200,
    step: 300,
    solver: "euler",
  });
  const thermalSimMs = round(performance.now() - tSim0, 2);
  const archiveZone = thermalDae.zones.find((z) => z.spaceName.includes("Archive")) ?? thermalDae.zones[0]!;
  const archiveColIdx = thermalSim.states.indexOf(archiveZone.stateVarName);
  const archiveStartK =
    archiveColIdx >= 0 ? (thermalSim.y[0]?.[archiveColIdx] ?? archiveZone.initialTempK) : archiveZone.initialTempK;
  const archiveEndK =
    archiveColIdx >= 0
      ? (thermalSim.y[thermalSim.y.length - 1]?.[archiveColIdx] ?? archiveZone.initialTempK)
      : archiveZone.initialTempK;

  // Resolve target IDs dynamically for automated repair
  const findEntId = (typeName: string, nameFragment: string): number => {
    const ents = ifcIndex.entitiesByType.get(typeName) ?? [];
    const hit = ents.find((e) => {
      const arg2 = e.args[2] as { value?: string } | string | undefined;
      const name = typeof arg2 === "string" ? arg2 : (arg2?.value ?? "");
      return name.includes(nameFragment);
    });
    if (!hit) throw new Error(`Missing IFC entity ${typeName} matching ${nameFragment}`);
    return hit.id;
  };
  const sideDoorId = findEntId("IFCDOOR", "Haram_SideDoor");
  const fireWallId = findEntId("IFCWALL", "Archive_FirePartition");
  const ductId = findEntId("IFCDUCTSEGMENT", "ConservationDuct_D101");

  // Post-Fix IFC Verification (auto-repair equivalent)
  let repairedIfc = resizeIfcElement(ifcText, sideDoorId, { width: 0.95 }).text;
  repairedIfc = updateIfcPropertyValue(
    repairedIfc,
    fireWallId,
    "Pset_WallCommon",
    "FireRating",
    "2 hr",
    "IFCLABEL",
  ).text;
  repairedIfc = applyIfcPlacementTransform(repairedIfc, ductId, [0, 0, 0.25]).text;
  const repairedIndex = indexIfcDocument(repairedIfc);
  const repairedMeshes = compileIfcDocument(repairedIndex, { applyVoids: true });
  const clashesPost = detectIfcClashes(repairedMeshes, { index: repairedIndex, minClearanceM: 0 });
  const lintsPost = lintIfcContent(repairedIfc, repairedIndex);
  const codePacksPost = await Promise.all(
    packIds.map(async (id) => {
      const rep = await verifyIfcCodePack(repairedIndex, repairedMeshes, id);
      return { id, passed: rep.passed, failingCount: rep.witnesses.filter((w) => !w.passed).length };
    }),
  );

  // ── 2. OpenSCAD → ISO 10303-21 STEP AP242 ───────────────────────────────────
  const tScadLint0 = performance.now();
  const scadDiags = await lintScad(scadText);
  const scadLintMs = round(performance.now() - tScadLint0, 2);

  const { result: stepCompile, medianMs: stepCompileMs } = measureMs(
    () =>
      compileScadStepFromSources({
        scadText,
        qifText,
        assemblyName: "MinaretSeismicAnchor",
      }),
    3,
  );
  const stepLines = stepCompile.stepText.split("\n").length;
  const stepBytes = Buffer.byteLength(stepCompile.stepText, "utf8");

  // ── 3. QIF 3.0 Metrology, STEP Reconciliation & SPC ─────────────────────────
  const { result: qifDoc, medianMs: qifParseMs } = measureMs(() => parseQif(qifText, "anchor_lot_inspection.qif"));
  const { result: qifDiagsPre, medianMs: qifLintMs } = measureMs(() => lintQifDocument(qifDoc));
  const { result: stepRecon, medianMs: stepReconMs } = measureMs(
    () => reconcileStepWithQif(stepCompile.stepText, qifDoc),
    3,
  );
  const { result: spcPre, medianMs: spcMs } = measureMs(() => evaluateQifSpc(qifDoc));

  // Analytical ASME Y14.5 verification for Plate 009 (MMC bonus) and Plate 014 (out-of-tolerance M8108)
  const holeFeat = qifDoc.features.find((f) => f.id === "F_BOLT_H1")!;
  const posChar = qifDoc.characteristics.find((c) => c.id === "C_POS_H1")!;
  const act09 = qifDoc.actuals.find((a) => a.id === "ACT_09")!;
  const act14 = qifDoc.actuals.find((a) => a.id === "ACT_14")!;
  const eval09 = evaluateActualCompliance(posChar, holeFeat, act09);
  const eval14 = evaluateActualCompliance(posChar, holeFeat, act14);

  const qifDae = lowerQifToDae(qifDoc);
  const sysmlLines = qifToSysML2(qifDoc).split("\n").length;
  const modelicaLines = qifToModelica(qifDoc).split("\n").length;

  // Post-Fix QIF (mark ACT_14 FAIL and switch C_POS_H2 + STEP_3 to CMM_PORTABLE)
  const repairedQifText = qifText
    .replace(
      '<GeometricCharacteristicActual id="ACT_14" characteristicNominalId="C_POS_H1" partSerialNumber="ALP-ANC-014"><MeasuredValue>0.62</MeasuredValue><ActualFeatureSize>22.05</ActualFeatureSize><Status>PASS</Status></GeometricCharacteristicActual>',
      '<GeometricCharacteristicActual id="ACT_14" characteristicNominalId="C_POS_H1" partSerialNumber="ALP-ANC-014"><MeasuredValue>0.62</MeasuredValue><ActualFeatureSize>22.05</ActualFeatureSize><Status>FAIL</Status></GeometricCharacteristicActual>',
    )
    .replace(">CALIPER_SHOP<", ">CMM_PORTABLE<")
    .replace('deviceId="CALIPER_SHOP"', 'deviceId="CMM_PORTABLE"');
  const repairedQifDoc = parseQif(repairedQifText, "anchor_lot_inspection.qif");
  const qifDiagsPost = lintQifDocument(repairedQifDoc);

  const totalTriangles = ifcMeshes.reduce((sum, m) => sum + Math.floor(m.indices.length / 3), 0);

  const payload = {
    generatedAt: new Date().toISOString(),
    ifc: {
      filename: "aleppo_great_mosque.ifc",
      schema: ifcIndex.schema || "IFC4",
      entityCount: ifcIndex.entities.length,
      meshCount: ifcMeshes.length,
      triangleCount: totalTriangles,
      storeyCount: floorplans.length,
      spaceCount: thermalDae.zoneCount,
      distributionSystemCount: ifcIndex.entitiesByType.get("IFCDISTRIBUTIONSYSTEM")?.length ?? 0,
      portConnectionCount: ifcIndex.entitiesByType.get("IFCRELCONNECTSPORTS")?.length ?? 0,
      domains: {
        arch: 147,
        struct: 90,
        hvac: 21,
        plumbing: 27,
        elec: 72,
        fire: 28,
      },
      timingsMs: {
        index: ifcIndexMs,
        tessellate: ifcMeshMs,
        floorplanSlice: floorplanMs,
        lint: ifcLintMs,
        clashDetect: clashMs,
        z3Verify: verifyMs,
        thermalLower: thermalLowerMs,
        thermalSim: thermalSimMs,
      },
      preFix: {
        lintCount: ifcLints.length,
        clashCount: clashesPre.length,
        clashPair: clashesPre[0] ? `${clashesPre[0].elementA.name} vs ${clashesPre[0].elementB.name}` : null,
        failingWitnesses: witnessesPre
          .filter((w) => !w.passed)
          .map((w) => ({ category: w.category, message: w.message })),
        codePacks: codePacksPre,
      },
      postFix: {
        lintCount: lintsPost.length,
        clashCount: clashesPost.length,
        codePacks: codePacksPost,
      },
      egress: {
        verifiedSpaces: finiteEgress.length,
        maxDistanceM: round(maxEgressM, 2),
        haramDistanceM: haramPath ? round(haramPath.travelDistanceM, 2) : null,
        ibcUnsprinkleredLimitM: 61.0,
      },
      thermalDae: {
        zoneCount: thermalDae.zoneCount,
        equationCount: thermalDae.equationCount,
        variableCount: thermalDae.variableCount,
        totalDesignHeatFluxW: Math.round(thermalDae.totalDesignHeatFluxW),
        outdoorTempC: round(thermalDae.outdoorTempK - 273.15, 1),
        archiveStartTempC: round(archiveStartK - 273.15, 2),
        archive12hOutageTempC: round(archiveEndK - 273.15, 2),
        archiveRiseC: round(archiveEndK - archiveStartK, 2),
      },
    },
    scad: {
      filename: "minaret_seismic_anchor.scad",
      lintCount: scadDiags.length,
      lintMs: scadLintMs,
      stepCompileMs,
      stepBytes,
      stepKb: round(stepBytes / 1024, 1),
      stepLines,
      partNames: stepCompile.partNames,
    },
    qif: {
      filename: "anchor_lot_inspection.qif",
      featureCount: qifDoc.features.length,
      characteristicCount: qifDoc.characteristics.length,
      actualCount: qifDoc.actuals.length,
      timingsMs: {
        parse: qifParseMs,
        lint: qifLintMs,
        stepReconcile: stepReconMs,
        spc: spcMs,
      },
      stepReconciliation: {
        matchedCount: stepRecon.matchedFeatures.length,
        unresolvedCount: stepRecon.unresolvedFeatures.length,
        coveragePct: round((stepRecon.matchedFeatures.length / qifDoc.features.length) * 100, 1),
        totalStepEntitiesScanned: stepRecon.stepEntities.length,
      },
      preFix: {
        diagnosticCount: qifDiagsPre.length,
        diagnostics: qifDiagsPre.map((d) => ({ code: d.code, rule: d.rule, severity: d.severity, message: d.message })),
      },
      postFix: {
        diagnosticCount: qifDiagsPost.length,
      },
      mmcVerification: {
        plate009: {
          actualDiaMm: act09.actualFeatureSize,
          measuredPosMm: act09.measuredValue,
          baseTolMm: eval09.baseTolerance,
          bonusTolMm: eval09.bonusTolerance,
          effectiveTolMm: eval09.effectiveTolerance,
          withinSpec: eval09.isWithinSpec,
        },
        plate014: {
          actualDiaMm: act14.actualFeatureSize,
          measuredPosMm: act14.measuredValue,
          baseTolMm: eval14.baseTolerance,
          bonusTolMm: eval14.bonusTolerance,
          effectiveTolMm: eval14.effectiveTolerance,
          withinSpec: eval14.isWithinSpec,
        },
      },
      spc: {
        overallPassRatePct: round(spcPre.overallPassRate * 100, 1),
        characteristics: spcPre.characteristics.map((c) => ({
          id: c.characteristicId,
          sampleCount: c.sampleCount,
          meanMm: round(c.mean, 4),
          stdDevMm: round(c.stdDev, 4),
          cp: c.cp !== undefined ? round(c.cp, 3) : null,
          cpk: c.cpk !== undefined ? round(c.cpk, 3) : null,
          pp: c.pp !== undefined ? round(c.pp, 3) : null,
          ppk: c.ppk !== undefined ? round(c.ppk, 3) : null,
          tur: c.tur !== undefined ? round(c.tur, 2) : null,
          passCount: c.passCount,
          failCount: c.failCount,
        })),
      },
      projections: {
        daeVars: qifDae.getVarCount(),
        daeEqs: qifDae.getEqCount(),
        sysml2Lines: sysmlLines,
        modelicaLines: modelicaLines,
      },
    },
  };

  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  fs.writeFileSync(outJsonPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log("Wrote benchmarks JSON:", outJsonPath);
  console.log(JSON.stringify(payload, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
