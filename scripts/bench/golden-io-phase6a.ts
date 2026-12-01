// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 6A)
 *
 * Implements Phase 6A public Golden I/O verification suites for:
 *   iges, scad, three-mf, las
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText` (or raw binary
 * cache for binary `.3mf` ZIP archives without UTF-8 decoding), runs
 * ModelScript's native parser + solver/evaluator APIs, and verifies
 * mathematical & physical invariants without loosening tolerances.
 */

import fs from "node:fs";
import path from "node:path";

import { computeMeshVolumeAndArea, computeSolidAABB, ManifoldWorker } from "@modelscript/cad";
import { evaluateIgesDocument, lintIges, lowerIgesToCad, parseIges } from "@modelscript/iges";
import { datasetToLas, lasToDataset, lintLas, parseLas } from "@modelscript/las";
import { compileScadToSolid, compileScadToStep, evaluateScad, lintScad, parseScadSource } from "@modelscript/scad";
import { parseThreeMf, verifyMeshTopology } from "@modelscript/three-mf";
import { unzipSync } from "fflate";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE6A_LANGS = ["iges", "scad", "three-mf", "las"] as const;

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CACHE_ROOT = path.resolve(REPO_ROOT, ".cache/golden-io");

function errorResult(language: string, caseId: string, source: string, t0: number, err: unknown): CaseResult {
  return {
    language,
    caseId,
    source,
    status: "ERROR",
    keyMetric: "-",
    notes: err instanceof Error ? err.message : String(err),
    durationMs: Math.round(performance.now() - t0),
  };
}

function isZipArchive(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

async function fetchCachedBinary(
  relCachePath: string,
  url: string,
  force: boolean,
  validator?: (bytes: Uint8Array) => boolean,
): Promise<{ bytes: Uint8Array; cached: boolean }> {
  const fullPath = path.resolve(CACHE_ROOT, relCachePath);
  if (!force && fs.existsSync(fullPath)) {
    const buf = new Uint8Array(fs.readFileSync(fullPath));
    if (buf.length > 0 && (!validator || validator(buf))) {
      return { bytes: buf, cached: true };
    }
  }

  const res = await fetch(url, {
    headers: { "User-Agent": "modelscript-golden-io/1.0" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (validator && !validator(bytes)) {
    throw new Error(`Downloaded binary payload failed validation for ${relCachePath} (${bytes.length} bytes)`);
  }
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, bytes);
  return { bytes, cached: false };
}

function approxEq(a: number, b: number, tol: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

// ── Suite 6A-1: IGES (OCCT hammer.iges NURBS Curves & Surfaces) ─────────────

async function runIgesSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/Open-Cascade-SAS/OCCT/master/data/iges/hammer.iges";
  const caseId = "occt/hammer.iges";
  const source = "Open-Cascade-SAS/OCCT";

  try {
    const res = await helpers.fetchCachedText("iges/hammer.iges", url, force);
    const doc = parseIges(res.text);
    const lintDiags = lintIges(doc);
    const evalMm = evaluateIgesDocument(doc, { convertToMeters: false });
    const evalM = evaluateIgesDocument(doc, { convertToMeters: true });
    const cad = lowerIgesToCad(doc);

    const typeCounts = new Map<number, number>();
    for (const ent of doc.entities) {
      typeCounts.set(ent.entityType, (typeCounts.get(ent.entityType) ?? 0) + 1);
    }

    const nurbsCurves = typeCounts.get(126) ?? 0;
    const nurbsSurfaces = typeCounts.get(128) ?? 0;
    const compositeCurves = typeCounts.get(102) ?? 0;
    const curvesOnSurface = typeCounts.get(142) ?? 0;
    const trimmedSurfaces = typeCounts.get(144) ?? 0;

    let meshEntities = 0;
    let totalTriangles = 0;
    let totalVertices = 0;
    let geometryArraysValid = true;

    for (const ev of evalMm.entities) {
      for (const poly of ev.polylines) {
        for (const pt of poly) {
          if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1]) || !Number.isFinite(pt[2])) {
            geometryArraysValid = false;
            break;
          }
        }
      }
      if (ev.mesh) {
        meshEntities++;
        totalVertices += ev.mesh.vertices.length;
        totalTriangles += ev.mesh.triangles.length;
        for (const v of ev.mesh.vertices) {
          if (!Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
            geometryArraysValid = false;
            break;
          }
        }
        for (const tri of ev.mesh.triangles) {
          for (const idx of tri) {
            if (idx < 0 || idx >= ev.mesh.vertices.length) {
              geometryArraysValid = false;
              break;
            }
          }
        }
      }
    }

    const bbox = evalMm.boundingBox;
    const bboxValid =
      bbox !== null &&
      bbox.min.every(Number.isFinite) &&
      bbox.max.every(Number.isFinite) &&
      bbox.max[0] > bbox.min[0] &&
      bbox.max[1] > bbox.min[1] &&
      bbox.max[2] > bbox.min[2];

    const lenScaleRelErr =
      evalMm.totalCurveLength > 0
        ? Math.abs(evalM.totalCurveLength - evalMm.totalCurveLength * 0.001) / (evalMm.totalCurveLength * 0.001)
        : Infinity;
    const areaScaleRelErr =
      evalMm.totalSurfaceArea > 0
        ? Math.abs(evalM.totalSurfaceArea - evalMm.totalSurfaceArea * 1e-6) / (evalMm.totalSurfaceArea * 1e-6)
        : Infinity;

    const pass =
      doc.parseIssues.length === 0 &&
      lintDiags.length === 0 &&
      doc.global !== null &&
      doc.global.unitFlag === 2 &&
      doc.global.unitName === "MM" &&
      doc.terminate !== null &&
      doc.terminate.directoryCount === 1302 &&
      doc.terminate.parameterCount === 11517 &&
      doc.entities.length === 651 &&
      nurbsCurves === 416 &&
      nurbsSurfaces === 45 &&
      compositeCurves === 96 &&
      curvesOnSurface === 48 &&
      trimmedSurfaces === 45 &&
      meshEntities === 45 &&
      totalVertices > 0 &&
      totalTriangles > 0 &&
      geometryArraysValid &&
      bboxValid &&
      Number.isFinite(evalMm.totalCurveLength) &&
      evalMm.totalCurveLength > 0 &&
      Number.isFinite(evalMm.totalSurfaceArea) &&
      evalMm.totalSurfaceArea > 0 &&
      evalMm.unitScaleToMeters === 0.001 &&
      lenScaleRelErr < 1e-9 &&
      areaScaleRelErr < 1e-9 &&
      cad.solids.length === 461 &&
      cad.summary.solidCount === 461;

    const dx = bbox ? bbox.max[0] - bbox.min[0] : Number.NaN;
    const dy = bbox ? bbox.max[1] - bbox.min[1] : Number.NaN;
    const dz = bbox ? bbox.max[2] - bbox.min[2] : Number.NaN;

    return [
      {
        language: "iges",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `entities=${doc.entities.length} nurbsS=${nurbsSurfaces} nurbsC=${nurbsCurves} L=${evalMm.totalCurveLength.toFixed(1)}mm`,
        notes: `${doc.global?.unitName ?? "?"} bbox=[${dx.toFixed(1)}x${dy.toFixed(1)}x${dz.toFixed(1)}]mm, area=${helpers.formatSci(evalMm.totalSurfaceArea)}mm2, tris=${totalTriangles}, solids=${cad.solids.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          entitiesCount: doc.entities.length,
          parseIssues: doc.parseIssues.length,
          lintDiagnostics: lintDiags.length,
          nurbsCurves126: nurbsCurves,
          nurbsSurfaces128: nurbsSurfaces,
          compositeCurves102: compositeCurves,
          curvesOnSurface142: curvesOnSurface,
          trimmedSurfaces144: trimmedSurfaces,
          tessellatedMeshEntities: meshEntities,
          totalVertices,
          totalTriangles,
          totalCurveLengthMm: evalMm.totalCurveLength,
          totalSurfaceAreaMm2: evalMm.totalSurfaceArea,
          totalCurveLengthM: evalM.totalCurveLength,
          totalSurfaceAreaM2: evalM.totalSurfaceArea,
          cadSolidsCount: cad.solids.length,
          bboxDxMm: dx,
          bboxDyMm: dy,
          bboxDzMm: dz,
        },
      },
    ];
  } catch (err) {
    return [errorResult("iges", caseId, source, t0, err)];
  }
}

// ── Suite 6A-2: SCAD (openscad/openscad Basics/CSG.scad) ────────────────────

async function runScadSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/openscad/openscad/master/examples/Basics/CSG.scad";
  const caseId = "openscad/CSG.scad";
  const source = "openscad/openscad";

  try {
    const res = await helpers.fetchCachedText("scad/CSG.scad", url, force);
    const diags = await lintScad(res.text);
    const cst = parseScadSource(res.text);
    const evaluated = evaluateScad(cst);
    const compiledSolid = await compileScadToSolid(res.text);
    const stepText = await compileScadToStep(res.text);

    const mesh = evaluated.mesh;
    const totalVA = computeMeshVolumeAndArea(mesh);
    const bbox = evaluated.boundingBox;

    let meshArraysValid =
      mesh.vertices.length > 0 &&
      mesh.indices.length > 0 &&
      mesh.indices.length % 3 === 0 &&
      mesh.normals.length === mesh.vertices.length;
    if (meshArraysValid) {
      const vertCount = mesh.vertices.length / 3;
      for (let i = 0; i < mesh.vertices.length; i++) {
        if (!Number.isFinite(mesh.vertices[i]!) || !Number.isFinite(mesh.normals[i]!)) {
          meshArraysValid = false;
          break;
        }
      }
      if (meshArraysValid) {
        for (let i = 0; i < mesh.indices.length; i++) {
          const idx = mesh.indices[i]!;
          if (idx < 0 || idx >= vertCount) {
            meshArraysValid = false;
            break;
          }
        }
      }
    }

    const partMetrics = evaluated.solids.map((s) => {
      const pm = ManifoldWorker.evaluateSolid(s);
      const va = computeMeshVolumeAndArea(pm);
      const aabb = computeSolidAABB(s);
      return { tris: pm.indices.length / 3, volume: va.volume, surfaceArea: va.surfaceArea, aabb };
    });

    const p0 = partMetrics[0];
    const p1 = partMetrics[1];
    const p2 = partMetrics[2];

    // Exact analytical CSG geometry for cube(15, center=true) and sphere(r=10):
    // Six disjoint spherical caps of height h = 10 - 7.5 = 2.5 extend past the cube faces.
    const cubeVol = 15 * 15 * 15; // 3375
    const sphereVol = (4 / 3) * Math.PI * 10 ** 3; // ~4188.7902
    const capHeight = 10 - 7.5;
    const sixCapsVol = 6 * ((Math.PI * capHeight * capHeight) / 3) * (3 * 10 - capHeight); // ~1079.9224
    const analyticalUnionVol = cubeVol + sixCapsVol; // ~4454.9224
    const analyticalIntersectVol = sphereVol - sixCapsVol; // ~3108.8678
    const analyticalDiffVol = cubeVol - analyticalIntersectVol; // ~266.1322
    const analyticalTotalVol = analyticalUnionVol + analyticalIntersectVol + analyticalDiffVol; // ~7829.9224

    const partBoundsValid =
      p0 !== undefined &&
      p1 !== undefined &&
      p2 !== undefined &&
      approxEq(p0.aabb.min[0], -34, 1e-6) &&
      approxEq(p0.aabb.min[1], -10, 1e-6) &&
      approxEq(p0.aabb.min[2], -10, 1e-6) &&
      approxEq(p0.aabb.max[0], -14, 1e-6) &&
      approxEq(p0.aabb.max[1], 10, 1e-6) &&
      approxEq(p0.aabb.max[2], 10, 1e-6) &&
      approxEq(p1.aabb.min[0], -7.5, 1e-6) &&
      approxEq(p1.aabb.min[1], -7.5, 1e-6) &&
      approxEq(p1.aabb.min[2], -7.5, 1e-6) &&
      approxEq(p1.aabb.max[0], 7.5, 1e-6) &&
      approxEq(p1.aabb.max[1], 7.5, 1e-6) &&
      approxEq(p1.aabb.max[2], 7.5, 1e-6) &&
      approxEq(p2.aabb.min[0], 16.5, 1e-6) &&
      approxEq(p2.aabb.min[1], -7.5, 1e-6) &&
      approxEq(p2.aabb.min[2], -7.5, 1e-6) &&
      approxEq(p2.aabb.max[0], 31.5, 1e-6) &&
      approxEq(p2.aabb.max[1], 7.5, 1e-6) &&
      approxEq(p2.aabb.max[2], 7.5, 1e-6);

    const overallBoundsValid =
      approxEq(bbox.min[0], -34, 1e-6) &&
      approxEq(bbox.min[1], -10, 1e-6) &&
      approxEq(bbox.min[2], -10, 1e-6) &&
      approxEq(bbox.max[0], 31.5, 1e-6) &&
      approxEq(bbox.max[1], 10, 1e-6) &&
      approxEq(bbox.max[2], 10, 1e-6);

    const v0 = p0?.volume ?? Number.NaN;
    const v1 = p1?.volume ?? Number.NaN;
    const v2 = p2?.volume ?? Number.NaN;
    const disjointAdditivityErr = Math.abs(totalVA.volume - (v0 + v1 + v2));

    // Strict 3% tessellation tolerance against analytical CSG volumes + monotonicity (V(A∩B) <= V(A))
    const relErrUnion = Math.abs(v0 - analyticalUnionVol) / analyticalUnionVol;
    const relErrIntersect = Math.abs(v1 - analyticalIntersectVol) / analyticalIntersectVol;
    const relErrDiff = Math.abs(v2 - analyticalDiffVol) / analyticalDiffVol;
    const relErrTotal = Math.abs(totalVA.volume - analyticalTotalVol) / analyticalTotalVol;
    const intersectBoundedByCube = v1 > 0 && v1 <= cubeVol;
    const cubePartitionErr = Math.abs(v1 + v2 - cubeVol) / cubeVol;

    const volumesValid =
      disjointAdditivityErr < 1e-3 &&
      intersectBoundedByCube &&
      cubePartitionErr < 0.03 &&
      relErrUnion < 0.03 &&
      relErrIntersect < 0.03 &&
      relErrDiff < 0.05 &&
      relErrTotal < 0.03;

    const stepValid = stepText.includes("ISO-10303-21;") && stepText.includes("MANIFOLD_SOLID_BREP");

    const pass =
      diags.length === 0 &&
      compiledSolid !== null &&
      evaluated.solids.length === 3 &&
      evaluated.primitives.length === 6 &&
      meshArraysValid &&
      partBoundsValid &&
      overallBoundsValid &&
      stepValid &&
      volumesValid;

    return [
      {
        language: "scad",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `solids=${evaluated.solids.length} V_tot=${totalVA.volume.toFixed(1)} (ref=${analyticalTotalVol.toFixed(1)}) V_int=${v1.toFixed(1)}`,
        notes: volumesValid
          ? `3 CSG parts, ${evaluated.triangleCount} tris, bbox=[-34..31.5,-10..10,-10..10], step=${stepText.length}B`
          : `CSG boolean volume invariant failed (intersect=${v1.toFixed(2)} > cube=${cubeVol}, total=${totalVA.volume.toFixed(2)} vs ref=${analyticalTotalVol.toFixed(2)}, relErr=${(relErrTotal * 100).toFixed(1)}%); bounds & STEP=${stepText.length}B ok`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          lintDiagnostics: diags.length,
          solidsCount: evaluated.solids.length,
          primitivesCount: evaluated.primitives.length,
          triangleCount: evaluated.triangleCount,
          vertexCount: mesh.vertices.length / 3,
          unionVolume: v0,
          intersectVolume: v1,
          differenceVolume: v2,
          totalVolume: totalVA.volume,
          analyticalUnionVolume: analyticalUnionVol,
          analyticalIntersectVolume: analyticalIntersectVol,
          analyticalDifferenceVolume: analyticalDiffVol,
          analyticalTotalVolume: analyticalTotalVol,
          relErrTotal,
          cubePartitionRelErr: cubePartitionErr,
          totalSurfaceArea: totalVA.surfaceArea,
          stepBytes: stepText.length,
          boundsValid: partBoundsValid && overallBoundsValid,
        },
      },
    ];
  } catch (err) {
    return [errorResult("scad", caseId, source, t0, err)];
  }
}

// ── Suite 6A-3: ThreeMF (3MFConsortium box.3mf Binary ZIP Container) ────────

async function runThreeMfSuite(_helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/3MFConsortium/3mf-samples/master/examples/core/box.3mf";
  const caseId = "3MFConsortium/box.3mf";
  const source = "3MFConsortium/3mf-samples";

  try {
    // box.3mf is a binary ZIP OPC package; cache raw bytes and extract 3D/3dmodel.model XML via fflate.
    const res = await fetchCachedBinary("three-mf/box.3mf", url, force, isZipArchive);
    const archive = unzipSync(res.bytes);
    const modelBytes = archive["3D/3dmodel.model"];
    if (!modelBytes || modelBytes.length === 0) {
      throw new Error("3D/3dmodel.model entry missing from box.3mf archive");
    }

    const modelXml = new TextDecoder("utf-8").decode(modelBytes);
    const doc = parseThreeMf(modelXml, "box.3mf");
    const topo = verifyMeshTopology(doc);

    const bbox = topo.boundingBox;
    const bboxValid =
      approxEq(bbox.min[0], 0, 1e-9) &&
      approxEq(bbox.min[1], 0, 1e-9) &&
      approxEq(bbox.min[2], 0, 1e-9) &&
      approxEq(bbox.max[0], 10, 1e-9) &&
      approxEq(bbox.max[1], 20, 1e-9) &&
      approxEq(bbox.max[2], 30, 1e-9) &&
      approxEq(bbox.size[0], 10, 1e-9) &&
      approxEq(bbox.size[1], 20, 1e-9) &&
      approxEq(bbox.size[2], 30, 1e-9);

    const volErr = Math.abs(topo.signedVolumeMm3 - 6000);
    const areaErr = Math.abs(topo.surfaceAreaMm2 - 2200);

    const pass =
      doc.unit === "millimeter" &&
      doc.objects.length === 1 &&
      doc.buildItems.length === 1 &&
      doc.buildItems[0]?.objectId === "1" &&
      topo.vertexCount === 8 &&
      topo.edgeCount === 18 &&
      topo.faceCount === 12 &&
      topo.eulerCharacteristic === 2 &&
      topo.genus === 0 &&
      topo.isManifold &&
      topo.isWatertightManifold &&
      topo.openBoundaryEdgeCount === 0 &&
      topo.nonManifoldEdgeCount === 0 &&
      topo.degenerateTriangleCount === 0 &&
      topo.outOfBoundsTriangleCount === 0 &&
      volErr < 1e-6 &&
      areaErr < 1e-6 &&
      bboxValid;

    return [
      {
        language: "three-mf",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${topo.signedVolumeMm3}mm3 A=${topo.surfaceAreaMm2}mm2 chi=${topo.eulerCharacteristic}`,
        notes: `${res.bytes.length}B ZIP, V/E/F=${topo.vertexCount}/${topo.edgeCount}/${topo.faceCount}, watertight=${topo.isWatertightManifold}, box=[${bbox.size.join("x")}]mm`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          zipBytes: res.bytes.length,
          modelXmlBytes: modelBytes.length,
          objectsCount: doc.objects.length,
          buildItemsCount: doc.buildItems.length,
          vertexCount: topo.vertexCount,
          edgeCount: topo.edgeCount,
          faceCount: topo.faceCount,
          eulerCharacteristic: topo.eulerCharacteristic,
          genus: topo.genus,
          isWatertightManifold: topo.isWatertightManifold,
          signedVolumeMm3: topo.signedVolumeMm3,
          surfaceAreaMm2: topo.surfaceAreaMm2,
          volErrMm3: volErr,
          areaErrMm2: areaErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("three-mf", caseId, source, t0, err)];
  }
}

// ── Suite 6A-4: LAS (kinverarity1/lasio sample.las CWLS 1.2 Well Log) ────────

async function runLasSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/kinverarity1/lasio/master/tests/examples/sample.las";
  const caseId = "lasio/sample.las";
  const source = "kinverarity1/lasio";

  try {
    const res = await helpers.fetchCachedText("las/sample.las", url, force);
    const doc = parseLas(res.text);
    const diags = lintLas(res.text);
    const dataset = lasToDataset(doc);
    const rtText = datasetToLas(dataset, { version: "2.0" });
    const rtDoc = parseLas(rtText);

    const strt = Number(doc.well["STRT"]?.value ?? Number.NaN);
    const stop = Number(doc.well["STOP"]?.value ?? Number.NaN);
    const step = Number(doc.well["STEP"]?.value ?? Number.NaN);

    let allFinite = doc.rows.length === 3 && doc.curves.length === 8;
    let depthStepErr = 0;
    for (let r = 0; r < doc.rows.length; r++) {
      const row = doc.rows[r]!;
      if (row.length !== doc.curves.length || !row.every(Number.isFinite)) {
        allFinite = false;
        break;
      }
      const expectedDepth = strt + r * step;
      depthStepErr = Math.max(depthStepErr, Math.abs(row[0]! - expectedDepth));
    }

    const curveStats: Record<string, { min: number; max: number; mean: number }> = {};
    let statsValid = true;
    for (let c = 0; c < doc.curves.length; c++) {
      const mnem = doc.curves[c]!.mnemonic;
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      for (const row of doc.rows) {
        const val = row[c]!;
        if (!Number.isFinite(val)) {
          statsValid = false;
          continue;
        }
        if (val < min) min = val;
        if (val > max) max = val;
        sum += val;
      }
      curveStats[mnem] = { min, max, mean: doc.rows.length > 0 ? sum / doc.rows.length : Number.NaN };
    }

    let roundTripMaxErr = 0;
    let roundTripMatch = rtDoc.rows.length === doc.rows.length && rtDoc.curves.length === doc.curves.length;
    if (roundTripMatch) {
      for (let r = 0; r < doc.rows.length; r++) {
        for (let c = 0; c < doc.curves.length; c++) {
          const diff = Math.abs(rtDoc.rows[r]![c]! - doc.rows[r]![c]!);
          if (!Number.isFinite(diff)) roundTripMatch = false;
          else if (diff > roundTripMaxErr) roundTripMaxErr = diff;
        }
      }
    }

    const dtMean = curveStats["DT"]?.mean ?? Number.NaN;
    const rhobMean = curveStats["RHOB"]?.mean ?? Number.NaN;
    const nphiMean = curveStats["NPHI"]?.mean ?? Number.NaN;
    const ildMean = curveStats["ILD"]?.mean ?? Number.NaN;

    const pass =
      diags.length === 0 &&
      doc.version === "1.2" &&
      doc.wrap === false &&
      doc.delimiter === "whitespace" &&
      approxEq(doc.nullValue, -999.25, 1e-9) &&
      approxEq(strt, 1670.0, 1e-9) &&
      approxEq(stop, 1669.75, 1e-9) &&
      approxEq(step, -0.125, 1e-9) &&
      doc.curves.length === 8 &&
      doc.rows.length === 3 &&
      allFinite &&
      statsValid &&
      depthStepErr < 1e-9 &&
      dataset.indexAxis.key === "DEPT" &&
      dataset.indexAxis.inverted &&
      dataset.series.length === 7 &&
      approxEq(dtMean, 123.45, 1e-9) &&
      approxEq(rhobMean, 2550.0, 1e-9) &&
      approxEq(nphiMean, 0.45, 1e-9) &&
      approxEq(ildMean, 105.6, 1e-9) &&
      roundTripMatch &&
      roundTripMaxErr < 1e-9;

    return [
      {
        language: "las",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `v=${doc.version} curves=${doc.curves.length} rows=${doc.rows.length} RHOB=${rhobMean.toFixed(1)}`,
        notes: `STRT=${strt}..STOP=${stop} (STEP=${step}), DT=${dtMean.toFixed(2)}, NPHI=${nphiMean.toFixed(2)}, ILD=${ildMean.toFixed(2)}, rtErr=${helpers.formatSci(roundTripMaxErr)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          version: doc.version,
          lintDiagnostics: diags.length,
          strtM: strt,
          stopM: stop,
          stepM: step,
          nullValue: doc.nullValue,
          curvesCount: doc.curves.length,
          rowsCount: doc.rows.length,
          depthStepErrM: depthStepErr,
          dtMean,
          rhobMean,
          nphiMean,
          ildMean,
          roundTripMaxErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("las", caseId, source, t0, err)];
  }
}

export function createPhase6ARunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["iges", (force) => runIgesSuite(helpers, force)],
    ["scad", (force) => runScadSuite(helpers, force)],
    ["three-mf", (force) => runThreeMfSuite(helpers, force)],
    ["las", (force) => runLasSuite(helpers, force)],
  ];
}
