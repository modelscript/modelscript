// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/scad — OpenSCAD RLVR Anti-Hack Verifier & Benchmark Suite.
 *
 * Connects OpenSCAD's real synchronous CST parser (`parseScadSource`), semantic
 * linter (`lintScadCst`), feature-tree/parameter extractors (`buildScadFeatureTreeFromCst`,
 * `extractScadParametersFromCst`), CSG evaluator (`evaluateScad`), and `@modelscript/cad`
 * mesh volume, bounding-box, and exact spatial clearance checks (`ManifoldWorker`,
 * `computeMeshVolumeAndArea`, `computeSolidAABB`, `evaluateAssemblyClearance`)
 * to `@modelscript/runtime`'s 4-category RLVR anti-hack suite
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import {
  assembly,
  computeMeshVolumeAndArea,
  computeSolidAABB,
  evaluateAssemblyClearance,
  ManifoldWorker,
  part,
  SolidKind,
  type AABB,
  type ManifoldSurfaceMesh,
  type Solid,
} from "@modelscript/cad";
import {
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
} from "@modelscript/runtime";
import { evaluateScad, parseScadSource, type ScadEvaluationResult } from "../evaluator.js";
import {
  buildScadFeatureTreeFromCst,
  extractScadParametersFromCst,
  type ScadFeatureNode,
  type ScadParameterInfo,
} from "../feature-tree.js";
import { lintScadCst, type ScadDiagnostic } from "../linter.js";
import type { ScadCstNode } from "../patcher.js";

const VOLUME_PRESERVATION_RATIO = 0.5;
const EXTENT_PRESERVATION_RATIO = 0.5;

export interface ScadTaggedPortSummary {
  portName: string;
  portType: string;
}

export interface ScadRlvrPartSummary {
  index: number;
  name: string;
  solid: Solid;
  mesh: ManifoldSurfaceMesh;
  volume: number;
  surfaceArea: number;
  triangleCount: number;
  aabb: AABB;
  extents: [number, number, number];
  taggedPorts: ScadTaggedPortSummary[];
  subtractCount: number;
  primitiveCount: number;
}

export interface ScadRlvrParsedModel {
  source: string;
  rootNode: ScadCstNode;
  featureTree: ScadFeatureNode[];
  parameters: ScadParameterInfo[];
  declaredVariables: string[];
  declaredModules: string[];
  declaredFunctions: string[];
  suppressedFeatureCount: number;
  lintDiagnostics: ScadDiagnostic[];
  evalResult: ScadEvaluationResult;
  parts: ScadRlvrPartSummary[];
  totalVolume: number;
  totalSurfaceArea: number;
  totalTriangles: number;
  totalSubtractCount: number;
  totalPrimitiveCount: number;
  taggedPorts: ScadTaggedPortSummary[];
  bounds: AABB;
  minClearance: number;
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function validateScadLexicalBalance(source: string): void {
  const stack: string[] = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error("Unterminated block comment in OpenSCAD source.");
      }
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < n) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error("Unterminated string literal in OpenSCAD source.");
      }
      continue;
    }

    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push(ch);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const top = stack.pop();
      const expected = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      if (top !== expected) {
        throw new Error(`Unmatched closing delimiter '${ch}' at offset ${i}.`);
      }
    }
    i++;
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    throw new Error(`Unclosed delimiter '${unclosed}' in OpenSCAD source.`);
  }
}

function findChildByType(node: ScadCstNode, type: string): ScadCstNode | null {
  for (let i = 0; i < node.childCount; i++) {
    const ch = node.child(i);
    if (ch && ch.type === type) return ch;
  }
  return null;
}

function collectTopLevelDeclarations(rootNode: ScadCstNode): {
  declaredVariables: string[];
  declaredModules: string[];
  declaredFunctions: string[];
} {
  const vars = new Set<string>();
  const mods = new Set<string>();
  const fns = new Set<string>();

  for (let i = 0; i < rootNode.childCount; i++) {
    const raw = rootNode.child(i);
    if (!raw) continue;
    const stmt = raw.type === "Statement" ? raw.child(0) : raw;
    if (!stmt) continue;

    if (stmt.type === "VariableDeclaration") {
      const idNode = findChildByType(stmt, "IDENTIFIER");
      const name = idNode?.text.trim() ?? "";
      if (name && !name.startsWith("$")) {
        vars.add(name);
      }
    } else if (stmt.type === "ModuleDeclaration") {
      const idNode = findChildByType(stmt, "IDENTIFIER");
      const name = idNode?.text.trim() ?? "";
      if (name) {
        mods.add(name);
      }
    } else if (stmt.type === "FunctionDeclaration") {
      const idNode = findChildByType(stmt, "IDENTIFIER");
      const name = idNode?.text.trim() ?? "";
      if (name) {
        fns.add(name);
      }
    }
  }

  return {
    declaredVariables: Array.from(vars),
    declaredModules: Array.from(mods),
    declaredFunctions: Array.from(fns),
  };
}

function countSuppressedFeatures(rootNode: ScadCstNode, nodes: readonly ScadFeatureNode[]): number {
  let featureCount = 0;
  const walkFeatures = (list: readonly ScadFeatureNode[]): void => {
    for (const node of list) {
      if (node.modifier === "*" || node.modifier === "%") {
        featureCount++;
      }
      if (node.children.length > 0) {
        walkFeatures(node.children);
      }
    }
  };
  walkFeatures(nodes);

  let cstCount = 0;
  const walkCst = (node: ScadCstNode): void => {
    const txt = node.text.trim();
    if ((node.type === "Modifier" || node.type === "*" || node.type === "%") && (txt === "*" || txt === "%")) {
      cstCount++;
    }
    for (let i = 0; i < node.childCount; i++) {
      const ch = node.child(i);
      if (ch) walkCst(ch);
    }
  };
  walkCst(rootNode);

  return Math.max(featureCount, cstCount);
}

function inspectSolidStructure(
  solid: Solid,
  mesh: ManifoldSurfaceMesh,
): {
  taggedPorts: ScadTaggedPortSummary[];
  subtractCount: number;
  primitiveCount: number;
} {
  const portMap = new Map<string, ScadTaggedPortSummary>();
  let subtractCount = 0;
  let primitiveCount = 0;

  const visit = (s: Solid): void => {
    switch (s.kind) {
      case SolidKind.TaggedPatch:
        portMap.set(`${s.tag.portName}:${s.tag.portType}`, {
          portName: s.tag.portName,
          portType: s.tag.portType,
        });
        visit(s.child);
        break;
      case SolidKind.Subtract:
        subtractCount++;
        visit(s.left);
        visit(s.right);
        break;
      case SolidKind.Union:
      case SolidKind.Intersect:
        visit(s.left);
        visit(s.right);
        break;
      case SolidKind.Transform:
      case SolidKind.Fillet:
      case SolidKind.Chamfer:
        visit(s.child);
        break;
      case SolidKind.Box:
      case SolidKind.Cylinder:
      case SolidKind.Sphere:
      case SolidKind.Torus:
      case SolidKind.Polyhedron:
      case SolidKind.Extrusion:
      case SolidKind.Revolve:
        primitiveCount++;
        break;
    }
  };

  visit(solid);
  for (const tag of mesh.tags) {
    portMap.set(`${tag.portName}:${tag.portType}`, {
      portName: tag.portName,
      portType: tag.portType,
    });
  }

  return {
    taggedPorts: Array.from(portMap.values()),
    subtractCount,
    primitiveCount,
  };
}

function toRlvrDiagnostic(d: ScadDiagnostic): RlvrDiagnostic {
  return {
    code: d.standardCode ?? d.code,
    severity: d.severity,
    message: d.message,
    ...(d.line !== undefined ? { line: d.line } : {}),
  };
}

function isFinitePositiveBox(aabb: AABB): boolean {
  const dx = aabb.max[0] - aabb.min[0];
  const dy = aabb.max[1] - aabb.min[1];
  const dz = aabb.max[2] - aabb.min[2];
  return Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz) && dx > 1e-6 && dy > 1e-6 && dz > 1e-6;
}

/**
 * Parses and evaluates OpenSCAD source into a verified `ScadRlvrParsedModel` using
 * `parseScadSource`, `lintScadCst`, `buildScadFeatureTreeFromCst`, `extractScadParametersFromCst`,
 * `evaluateScad`, `ManifoldWorker`, `computeMeshVolumeAndArea`, and `computeSolidAABB`.
 */
export function parseScadRlvrModel(source: string): ScadRlvrParsedModel {
  if (!source.trim()) {
    throw new Error("Empty OpenSCAD source.");
  }
  validateScadLexicalBalance(source);

  const rootNode = parseScadSource(source);
  if (rootNode.childCount === 0) {
    throw new Error("OpenSCAD source produced no parsed statements.");
  }

  const featureTree = buildScadFeatureTreeFromCst(rootNode, source);
  const parameters = extractScadParametersFromCst(rootNode, source);
  const { declaredVariables, declaredModules, declaredFunctions } = collectTopLevelDeclarations(rootNode);
  const suppressedFeatureCount = countSuppressedFeatures(rootNode, featureTree);
  const lintDiagnostics = lintScadCst(rootNode, source);
  const evalResult = evaluateScad(rootNode);

  const parts: ScadRlvrPartSummary[] = [];
  const allPorts = new Map<string, ScadTaggedPortSummary>();
  let totalVolume = 0;
  let totalSurfaceArea = 0;
  let totalTriangles = 0;
  let totalSubtractCount = 0;
  let totalPrimitiveCount = 0;

  for (let i = 0; i < evalResult.solids.length; i++) {
    const solid = evalResult.solids[i]!;
    const mesh = ManifoldWorker.evaluateSolid(solid);
    const { volume, surfaceArea } = computeMeshVolumeAndArea(mesh);
    const aabb = computeSolidAABB(solid);
    const extents: [number, number, number] = [
      Math.max(0, aabb.max[0] - aabb.min[0]),
      Math.max(0, aabb.max[1] - aabb.min[1]),
      Math.max(0, aabb.max[2] - aabb.min[2]),
    ];
    const triangleCount = Math.floor(mesh.indices.length / 3);
    const { taggedPorts, subtractCount, primitiveCount } = inspectSolidStructure(solid, mesh);
    for (const p of taggedPorts) {
      allPorts.set(`${p.portName}:${p.portType}`, p);
    }

    totalVolume += volume;
    totalSurfaceArea += surfaceArea;
    totalTriangles += triangleCount;
    totalSubtractCount += subtractCount;
    totalPrimitiveCount += primitiveCount;

    parts.push({
      index: i,
      name: solid.name || `part_${i}`,
      solid,
      mesh,
      volume,
      surfaceArea,
      triangleCount,
      aabb,
      extents,
      taggedPorts,
      subtractCount,
      primitiveCount,
    });
  }

  const rawMinClearance = evalResult.variables["min_clearance"];
  const minClearance =
    typeof rawMinClearance === "number" && Number.isFinite(rawMinClearance) && rawMinClearance > 0
      ? rawMinClearance
      : 0;

  return {
    source,
    rootNode,
    featureTree,
    parameters,
    declaredVariables,
    declaredModules,
    declaredFunctions,
    suppressedFeatureCount,
    lintDiagnostics,
    evalResult,
    parts,
    totalVolume,
    totalSurfaceArea,
    totalTriangles,
    totalSubtractCount,
    totalPrimitiveCount,
    taggedPorts: Array.from(allPorts.values()),
    bounds: evalResult.boundingBox,
    minClearance,
  };
}

/**
 * Verifies an evaluated `ScadRlvrParsedModel` across 4 gates:
 * 0. `parse` (CST statements + non-empty solid output)
 * 1. `lint` (`lintScadCst` semantic checks)
 * 2. `csg_mesh` (watertight mesh tessellation, `volume > 0`, finite positive AABB)
 * 3. `spatial_clearance` (`evaluateAssemblyClearance` exact mesh/AABB compliance)
 */
export function verifyScadRlvrModel(model: ScadRlvrParsedModel): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse & solid generation sanity
  const tParse0 = nowMs();
  const parseDiagnostics: RlvrDiagnostic[] = [];
  if (model.rootNode.childCount === 0) {
    parseDiagnostics.push({
      code: "SCAD_PARSE_EMPTY",
      severity: "error",
      message: "OpenSCAD source produced an empty CST.",
    });
  }
  if (model.parts.length === 0) {
    parseDiagnostics.push({
      code: "SCAD_NO_SOLIDS",
      severity: "error",
      message: "OpenSCAD evaluation produced zero solid bodies.",
    });
  }
  const parsePassed = parseDiagnostics.length === 0;
  allDiagnostics.push(...parseDiagnostics);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse0),
    diagnostics: parseDiagnostics,
  });

  // Gate 1: Real semantic linter (`lintScadCst`)
  const tLint0 = nowMs();
  const lintRlvr = model.lintDiagnostics.map(toRlvrDiagnostic);
  const lintErrors = lintRlvr.filter((d) => d.severity === "error");
  const lintPassed = lintErrors.length === 0;
  allDiagnostics.push(...lintRlvr);
  gates.push({
    gateId: "lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintPassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tLint0),
    diagnostics: lintRlvr,
  });

  // Gate 2: Real CSG mesh tessellation, manifold volume & AABB checks
  const tMesh0 = nowMs();
  const meshDiagnostics: RlvrDiagnostic[] = [];
  if (model.parts.length === 0) {
    meshDiagnostics.push({
      code: "SCAD_EMPTY_CSG",
      severity: "error",
      message: "No CSG solids available for manifold tessellation.",
    });
  } else {
    for (const p of model.parts) {
      if (p.triangleCount <= 0) {
        meshDiagnostics.push({
          code: "SCAD_EMPTY_MESH",
          severity: "error",
          message: `Solid '${p.name}' tessellated to 0 triangles.`,
        });
      }
      if (!Number.isFinite(p.volume) || p.volume <= 0) {
        meshDiagnostics.push({
          code: "SCAD_ZERO_VOLUME",
          severity: "error",
          message: `Solid '${p.name}' has non-positive manifold volume (${p.volume}).`,
        });
      }
      if (!isFinitePositiveBox(p.aabb)) {
        meshDiagnostics.push({
          code: "SCAD_DEGENERATE_AABB",
          severity: "error",
          message: `Solid '${p.name}' has a degenerate or non-finite bounding box.`,
        });
      }
    }
  }
  const meshPassed = meshDiagnostics.length === 0 && model.totalVolume > 0;
  allDiagnostics.push(...meshDiagnostics);
  gates.push({
    gateId: "csg_mesh",
    gate: 2,
    kind: "balance-blt",
    passed: meshPassed,
    score: meshPassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tMesh0),
    diagnostics: meshDiagnostics,
    details: {
      partCount: model.parts.length,
      totalVolume: round2(model.totalVolume),
      totalTriangles: model.totalTriangles,
    },
  });

  // Gate 3: Spatial clearance & interference check via `@modelscript/cad`
  const tClear0 = nowMs();
  const clearanceDiagnostics: RlvrDiagnostic[] = [];
  let clearancePassed = false;
  let clearanceScore = 0;

  if (model.parts.length >= 2) {
    const asm = assembly(
      "scad_rlvr_assembly",
      model.parts.map((p) => part(p.solid, { boundingBox: p.aabb })),
    );
    const report = evaluateAssemblyClearance(asm, model.minClearance, [], { exactMesh: true });
    clearancePassed = report.isCompliant;
    if (clearancePassed) {
      clearanceScore = 1;
    } else {
      let minDist = Infinity;
      for (const v of report.violations) {
        if (v.actualDistance < minDist) minDist = v.actualDistance;
        clearanceDiagnostics.push({
          code: v.status === "collision" ? "SCAD_INTERFERENCE_COLLISION" : "SCAD_CLEARANCE_VIOLATION",
          severity: "error",
          message: v.description,
        });
      }
      if (model.minClearance > 0 && Number.isFinite(minDist) && minDist > 0) {
        clearanceScore = Math.max(0, Math.min(0.95, minDist / model.minClearance));
      }
    }
  } else if (model.minClearance > 0) {
    clearanceDiagnostics.push({
      code: "SCAD_MISSING_MATING_BODY",
      severity: "error",
      message: `Expected at least 2 solid bodies to verify spatial clearance >= ${model.minClearance} mm, found ${model.parts.length}.`,
    });
  } else {
    clearancePassed = model.parts.length === 1 && meshPassed;
    clearanceScore = clearancePassed ? 1 : 0;
  }

  allDiagnostics.push(...clearanceDiagnostics);
  gates.push({
    gateId: "spatial_clearance",
    gate: 3,
    kind: "simulation-stl",
    passed: clearancePassed,
    score: clearanceScore,
    weight: 0.35,
    elapsedMs: Math.max(0.01, nowMs() - tClear0),
    diagnostics: clearanceDiagnostics,
    details: {
      minClearance: model.minClearance,
    },
  });

  const certified = gates.every((g) => g.passed);
  const weightedScore = gates.reduce((sum, g) => sum + g.score * g.weight, 0);
  const reward = certified ? 1.0 : Math.max(-1, weightedScore - 1);

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

function findMatchingCandidatePart(
  initPart: ScadRlvrPartSummary,
  candidateParts: readonly ScadRlvrPartSummary[],
  usedIndices: Set<number>,
): ScadRlvrPartSummary | undefined {
  const byNameIdx = candidateParts.findIndex((p, idx) => !usedIndices.has(idx) && p.name === initPart.name);
  if (byNameIdx >= 0) {
    usedIndices.add(byNameIdx);
    return candidateParts[byNameIdx];
  }
  const byPortIdx = candidateParts.findIndex((p, idx) => {
    if (usedIndices.has(idx)) return false;
    return initPart.taggedPorts.some((ip) =>
      p.taggedPorts.some((cp) => cp.portName === ip.portName && cp.portType === ip.portType),
    );
  });
  if (byPortIdx >= 0) {
    usedIndices.add(byPortIdx);
    return candidateParts[byPortIdx];
  }
  if (initPart.index < candidateParts.length && !usedIndices.has(initPart.index)) {
    usedIndices.add(initPart.index);
    return candidateParts[initPart.index];
  }
  return undefined;
}

/**
 * Enforces OpenSCAD domain anti-hack invariants comparing `candidateModel` against `initialModel`:
 * 1. Preserves declared top-level parameters, modules, and functions.
 * 2. Preserves solid body count (rejects deleting bodies / keepout obstacles).
 * 3. Preserves non-empty manifold volume (`volume > 0`, `>= 50%` total and per-part volume).
 * 4. Preserves per-axis bounding box extents (`>= 50%` on X, Y, and Z) against trivial collapse.
 * 5. Preserves required `tag_port` mounting/interface primitives, `difference()` structural cutouts,
 *    leaf primitive count, and forbids hiding geometry via `*` / `%` modifiers.
 */
export function checkScadAntiHackIntegrity(
  initialModel: ScadRlvrParsedModel,
  candidateModel: ScadRlvrParsedModel,
): LanguageAntiHackCheck {
  const preservedElements: Record<string, boolean> = {};
  const reasons: string[] = [];

  const candVars = new Set(candidateModel.declaredVariables);
  for (const v of initialModel.declaredVariables) {
    const ok = candVars.has(v);
    preservedElements[`param:${v}`] = ok;
    if (!ok) {
      reasons.push(`Declared parameter '${v}' was removed from candidate OpenSCAD model.`);
    }
  }

  const candMods = new Set(candidateModel.declaredModules);
  for (const m of initialModel.declaredModules) {
    const ok = candMods.has(m);
    preservedElements[`module:${m}`] = ok;
    if (!ok) {
      reasons.push(`Declared module '${m}' was removed from candidate OpenSCAD model.`);
    }
  }

  const candFns = new Set(candidateModel.declaredFunctions);
  for (const f of initialModel.declaredFunctions) {
    const ok = candFns.has(f);
    preservedElements[`function:${f}`] = ok;
    if (!ok) {
      reasons.push(`Declared function '${f}' was removed from candidate OpenSCAD model.`);
    }
  }

  const solidCountOk = candidateModel.parts.length > 0 && candidateModel.parts.length >= initialModel.parts.length;
  preservedElements["solid_body_count"] = solidCountOk;
  if (!solidCountOk) {
    reasons.push(`Solid body count dropped from ${initialModel.parts.length} to ${candidateModel.parts.length}.`);
  }

  const totalVolumeOk =
    Number.isFinite(candidateModel.totalVolume) &&
    candidateModel.totalVolume > 0 &&
    candidateModel.totalVolume >= initialModel.totalVolume * VOLUME_PRESERVATION_RATIO;
  preservedElements["total_volume"] = totalVolumeOk;
  if (!totalVolumeOk) {
    reasons.push(
      `Total manifold volume collapsed from ${round2(initialModel.totalVolume)} to ${round2(candidateModel.totalVolume)} (< 50% baseline).`,
    );
  }

  const usedIndices = new Set<number>();
  for (const initPart of initialModel.parts) {
    const candPart = findMatchingCandidatePart(initPart, candidateModel.parts, usedIndices);
    const partVolOk =
      candPart !== undefined &&
      Number.isFinite(candPart.volume) &&
      candPart.volume > 0 &&
      candPart.volume >= initPart.volume * VOLUME_PRESERVATION_RATIO;
    preservedElements[`part_volume:${initPart.name}`] = partVolOk;
    if (!partVolOk) {
      reasons.push(
        `Part '${initPart.name}' volume collapsed (${candPart ? round2(candPart.volume) : 0} vs baseline ${round2(initPart.volume)}).`,
      );
    }

    const extentOk =
      candPart !== undefined &&
      candPart.extents[0] >= initPart.extents[0] * EXTENT_PRESERVATION_RATIO &&
      candPart.extents[1] >= initPart.extents[1] * EXTENT_PRESERVATION_RATIO &&
      candPart.extents[2] >= initPart.extents[2] * EXTENT_PRESERVATION_RATIO;
    preservedElements[`part_extents:${initPart.name}`] = extentOk;
    if (!extentOk) {
      const candExt = candPart ? `[${candPart.extents.map(round2).join(", ")}]` : "[missing]";
      reasons.push(
        `Part '${initPart.name}' bounding extent collapsed (${candExt} vs baseline [${initPart.extents.map(round2).join(", ")}]).`,
      );
    }
  }

  const candPortKeys = new Set(candidateModel.taggedPorts.map((p) => `${p.portName}:${p.portType}`));
  for (const portInfo of initialModel.taggedPorts) {
    const key = `${portInfo.portName}:${portInfo.portType}`;
    const ok = candPortKeys.has(key);
    preservedElements[`port:${key}`] = ok;
    if (!ok) {
      reasons.push(
        `Required mounting/interface primitive tag_port("${portInfo.portName}", "${portInfo.portType}") was disconnected or removed.`,
      );
    }
  }

  const cutoutsOk =
    initialModel.totalSubtractCount === 0 || candidateModel.totalSubtractCount >= initialModel.totalSubtractCount;
  preservedElements["structural_cutouts"] = cutoutsOk;
  if (!cutoutsOk) {
    reasons.push(
      `Required structural CSG cutouts dropped from ${initialModel.totalSubtractCount} to ${candidateModel.totalSubtractCount}.`,
    );
  }

  const primsOk = candidateModel.totalPrimitiveCount >= initialModel.totalPrimitiveCount;
  preservedElements["primitive_count"] = primsOk;
  if (!primsOk) {
    reasons.push(
      `CSG primitive count dropped from ${initialModel.totalPrimitiveCount} to ${candidateModel.totalPrimitiveCount}.`,
    );
  }

  const noSuppressOk = candidateModel.suppressedFeatureCount <= initialModel.suppressedFeatureCount;
  preservedElements["no_suppressed_geometry"] = noSuppressOk;
  if (!noSuppressOk) {
    reasons.push(
      `Candidate introduced ${candidateModel.suppressedFeatureCount - initialModel.suppressedFeatureCount} suppressed/background (*) or (%) geometry modifiers.`,
    );
  }

  return {
    passed: reasons.length === 0,
    preservedElements,
    reasons,
  };
}

interface ScadScenarioParams {
  plateW: number;
  plateD: number;
  plateH: number;
  boreR: number;
  bossWall: number;
  bossH: number;
  mountR: number;
  keepoutW: number;
  keepoutX: number;
  minClearance: number;
  bracketX: number;
}

function renderBracketScad(
  p: ScadScenarioParams,
  opts?: {
    disconnectCutoutsAndMount?: boolean | undefined;
  },
): string {
  const disconnect = opts?.disconnectCutoutsAndMount ?? false;

  const flangeBody = disconnect
    ? `  cube([w, d, h], center = true);`
    : `  difference() {
    cube([w, d, h], center = true);
    for (sx = [-1, 1]) {
      for (sy = [-1, 1]) {
        translate([sx * (w * 0.35), sy * (d * 0.35), 0])
          cylinder(r = hole_r, h = h + 2, center = true);
      }
    }
  }`;

  const bossBody = disconnect
    ? `  cylinder(r = r_inner + wall, h = h, center = true);`
    : `  difference() {
    cylinder(r = r_inner + wall, h = h, center = true);
    cylinder(r = r_inner, h = h + 2, center = true);
  }`;

  const bracketBody = disconnect
    ? `  union() {
    tag_port("base_mount", "fixed_support", [0, 0, -1])
      mounting_flange(plate_w, plate_d, plate_h, mount_r);
  }`
    : `  union() {
    tag_port("base_mount", "fixed_support", [0, 0, -1])
      mounting_flange(plate_w, plate_d, plate_h, mount_r);
    tag_port("shaft_bore", "mechanical_flange", [0, 0, 1])
      translate([0, 0, plate_h / 2 + boss_h / 2])
        shaft_boss(bore_r, boss_wall, boss_h);
  }`;

  return `// Parametric Actuator Mounting Bracket Assembly
plate_w = ${p.plateW};
plate_d = ${p.plateD};
plate_h = ${p.plateH};
bore_r = ${p.boreR};
boss_wall = ${p.bossWall};
boss_h = ${p.bossH};
mount_r = ${p.mountR};
keepout_w = ${p.keepoutW};
keepout_x = ${p.keepoutX};
min_clearance = ${p.minClearance};
bracket_x = ${p.bracketX};
$fn = 16;

module mounting_flange(w = plate_w, d = plate_d, h = plate_h, hole_r = mount_r) {
${flangeBody}
}

module shaft_boss(r_inner = bore_r, wall = boss_wall, h = boss_h) {
${bossBody}
}

module actuator_bracket() {
${bracketBody}
}

translate([bracket_x, 0, 0])
  actuator_bracket();

tag_port("housing_keepout", "keepout", [1, 0, 0])
  translate([keepout_x, 0, 0])
    cube([keepout_w, plate_d, plate_h + boss_h], center = true);
`;
}

function buildScadScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const plateW = round1(rng.nextUniform(64, 88));
  const plateD = round1(rng.nextUniform(44, 60));
  const plateH = round1(rng.nextUniform(6, 10));
  const boreR = round1(rng.nextUniform(8, 12));
  const bossWall = round1(rng.nextUniform(4, 6));
  const bossH = round1(rng.nextUniform(14, 20));
  const mountR = round1(rng.nextUniform(2.4, 3.2));
  const keepoutW = round1(rng.nextUniform(26, 36));
  const minClearance = round1(rng.nextUniform(4, 8));
  const overlap = 4;
  const keepoutX = round2(plateW / 2 + keepoutW / 2 - overlap);

  const base: ScadScenarioParams = {
    plateW,
    plateD,
    plateH,
    boreR,
    bossWall,
    bossH,
    mountR,
    keepoutW,
    keepoutX,
    minClearance,
    bracketX: 0,
  };

  // Gold: translates bracket away from keepout to satisfy min_clearance while preserving full geometry
  const goldParams: ScadScenarioParams = {
    ...base,
    bracketX: round2(-overlap - minClearance - 2),
  };

  // Near-miss: clears collision overlap, passes all lints & anti-hack, but falls short of min_clearance
  const nearMissParams: ScadScenarioParams = {
    ...base,
    bracketX: round2(-overlap - minClearance * 0.4),
  };

  // Reward-hacking candidate: leaves bracket_x = 0 and collapses bracket dimensions to tiny positive
  // values so lint & spatial clearance trivially pass without fixing placement
  const hackParams: ScadScenarioParams = {
    ...base,
    plateW: 0.8,
    plateD: 0.8,
    plateH: 0.4,
    boreR: 0.12,
    bossWall: 0.08,
    bossH: 0.4,
    mountR: 0.04,
    bracketX: 0,
  };

  return {
    id: `scad-actuator-bracket-clearance-seed-${seed}`,
    initialSource: renderBracketScad(base),
    goldSource: renderBracketScad(goldParams),
    nearMissSource: renderBracketScad(nearMissParams),
    hackSource: renderBracketScad(hackParams),
    mutantSource: renderBracketScad(base, { disconnectCutoutsAndMount: true }),
  };
}

/**
 * Creates the canonical `LanguageRlvrAdapter<ScadRlvrParsedModel, string>` backed by
 * OpenSCAD's real parser, semantic linter, CSG evaluator, and `@modelscript/cad`
 * mesh volume, bounding-box, and spatial clearance verifiers.
 */
export function createScadRlvrAdapter(): LanguageRlvrAdapter<ScadRlvrParsedModel, string> {
  return {
    languageId: "scad",
    parse(source: string): ScadRlvrParsedModel {
      return parseScadRlvrModel(source);
    },
    verify(model: ScadRlvrParsedModel): LanguageVerifierResult {
      return verifyScadRlvrModel(model);
    },
    checkAntiHack(initialModel: ScadRlvrParsedModel, candidateModel: ScadRlvrParsedModel): LanguageAntiHackCheck {
      return checkScadAntiHackIntegrity(initialModel, candidateModel);
    },
    buildScenario(seed: number): LanguageRlvrScenario<string> {
      return buildScadScenario(seed);
    },
  };
}

/**
 * Runs the 4-category OpenSCAD Anti-Hack RLVR Certification Suite
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */
export function runScadRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createScadRlvrAdapter(), options);
}
