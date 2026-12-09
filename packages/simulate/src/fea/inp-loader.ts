// SPDX-License-Identifier: AGPL-3.0-or-later

import { getFeaDialect, type ParameterLookup } from "@modelscript/fea";
import { FeaSolver } from "./fea-solver.js";
import type { FeaBoundaryConditions, MaterialProperties, Tet4Mesh } from "./tet4-types.js";

export interface LoadInpOptions {
  evaluator?: ParameterLookup | Record<string, number | string> | undefined;
  defaultYoungsModulus?: number | undefined;
  defaultPoissonsRatio?: number | undefined;
  defaultDensity?: number | undefined;
  dialect?: string | undefined;
}

export interface InpFeaSetup {
  mesh: Tet4Mesh;
  material: MaterialProperties;
  bcs: FeaBoundaryConditions;
  solver: FeaSolver;
  /** Unsupported FEA deck keywords/features encountered during parsing (empty when fully supported). */
  unsupportedCards: string[];
}

/**
 * Loads a structural FEA deck (.inp / .bdf) directly into an in-WASM FeaSolver.
 */
export function loadInpToFea(deckContent: string, options: LoadInpOptions = {}): InpFeaSetup {
  const dialect = getFeaDialect(options.dialect || "inp");
  let text = deckContent;
  if (text.includes("{{")) {
    text = dialect.materialize(text, { evaluator: options.evaluator });
  }

  const parsed = dialect.parse(text);
  const unsupportedSet = new Set<string>();

  // Detect unsupported keywords directly from deck lines (excluding ** comments)
  const rawLines = text.split(/\r?\n/);
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("**") || !trimmed.startsWith("*")) continue;
    const kw = trimmed.substring(1).split(",")[0]!.trim().toUpperCase();
    if (kw === "PLASTIC") unsupportedSet.add("*PLASTIC");
    else if (kw === "CONTACT PAIR" || kw === "CONTACT") unsupportedSet.add("*CONTACT PAIR");
    else if (kw === "FREQUENCY") unsupportedSet.add("*FREQUENCY");
    else if (kw === "HEAT TRANSFER") unsupportedSet.add("*HEAT TRANSFER");
    else if (kw === "HYPERELASTIC") unsupportedSet.add("*HYPERELASTIC");
  }
  if (parsed.steps) {
    for (const s of parsed.steps) {
      const at = s.analysisType.toUpperCase();
      if (at === "FREQUENCY") unsupportedSet.add("*FREQUENCY");
      else if (at === "HEAT TRANSFER") unsupportedSet.add("*HEAT TRANSFER");
    }
  }
  if (parsed.materials.size > 1) {
    unsupportedSet.add("*MATERIAL (multiple)");
  }

  // Map 1-based or arbitrary node IDs to continuous 0-based indices (preserving Float64 coordinates)
  const idToIdx = new Map<number, number>();
  const numNodes = parsed.nodes.size;
  const nodeCoords64 = new Float64Array(numNodes * 3);

  let idx = 0;
  for (const [id, node] of parsed.nodes) {
    idToIdx.set(id, idx);
    nodeCoords64[idx * 3] = node.x;
    nodeCoords64[idx * 3 + 1] = node.y;
    nodeCoords64[idx * 3 + 2] = node.z;
    idx++;
  }

  // Helper to ensure positive orientation (n1 - n0) x (n2 - n0) . (n3 - n0) > 0
  const orientTet = (n0: number, n1: number, n2: number, n3: number): [number, number, number, number] => {
    const x0 = nodeCoords64[n0 * 3]!,
      y0 = nodeCoords64[n0 * 3 + 1]!,
      z0 = nodeCoords64[n0 * 3 + 2]!;
    const v1x = nodeCoords64[n1 * 3]! - x0,
      v1y = nodeCoords64[n1 * 3 + 1]! - y0,
      v1z = nodeCoords64[n1 * 3 + 2]! - z0;
    const v2x = nodeCoords64[n2 * 3]! - x0,
      v2y = nodeCoords64[n2 * 3 + 1]! - y0,
      v2z = nodeCoords64[n2 * 3 + 2]! - z0;
    const v3x = nodeCoords64[n3 * 3]! - x0,
      v3y = nodeCoords64[n3 * 3 + 1]! - y0,
      v3z = nodeCoords64[n3 * 3 + 2]! - z0;
    const det = v1x * (v2y * v3z - v2z * v3y) - v1y * (v2x * v3z - v2z * v3x) + v1z * (v2x * v3y - v2y * v3x);
    return det >= 0 ? [n0, n1, n2, n3] : [n0, n1, n3, n2];
  };

  const tet4Elements: number[] = [];
  const tet10Elements: number[] = [];
  const directTetElemById = new Map<number, { isQuad: boolean; index: number }>();

  for (const [elemId, elem] of parsed.elements) {
    if (
      elem.family === "shell" ||
      elem.family === "beam" ||
      elem.family === "truss" ||
      elem.type === "CQUAD4" ||
      elem.type === "CTRIA3"
    ) {
      unsupportedSet.add(`*ELEMENT (${elem.family ?? elem.type})`);
      continue;
    }

    const mapped = elem.nodes.map((nid) => idToIdx.get(nid));
    if (mapped.some((m) => m === undefined)) continue;
    const ns = mapped as number[];

    const family = elem.family as string | undefined;
    if (ns.length === 10 && (family === "tet" || elem.type.includes("C3D10") || elem.type === "CTETRA")) {
      directTetElemById.set(elemId, { isQuad: true, index: tet10Elements.length / 10 });
      tet10Elements.push(...ns);
    } else if (
      (ns.length === 8 || ns.length === 20) &&
      (family === "hex" || elem.type.startsWith("C3D8") || elem.type.startsWith("C3D20") || elem.type === "CHEXA")
    ) {
      // Subdivide 8-node or 20-node hexahedron into 6 linear tetrahedra (Kuhn subdivision)
      const [v0, v1, v2, v3, v4, v5, v6, v7] = ns;
      tet4Elements.push(...orientTet(v0!, v1!, v2!, v6!));
      tet4Elements.push(...orientTet(v0!, v2!, v3!, v6!));
      tet4Elements.push(...orientTet(v0!, v3!, v7!, v6!));
      tet4Elements.push(...orientTet(v0!, v7!, v4!, v6!));
      tet4Elements.push(...orientTet(v0!, v4!, v5!, v6!));
      tet4Elements.push(...orientTet(v0!, v5!, v1!, v6!));
    } else if (
      (ns.length === 6 || ns.length === 15) &&
      (family === "wedge" || elem.type.startsWith("C3D6") || elem.type.startsWith("C3D15") || elem.type === "CPENTA")
    ) {
      // Subdivide 6-node or 15-node wedge/pentahedron into 3 linear tetrahedra
      const [v0, v1, v2, v3, v4, v5] = ns;
      tet4Elements.push(...orientTet(v0!, v1!, v2!, v3!));
      tet4Elements.push(...orientTet(v1!, v2!, v3!, v4!));
      tet4Elements.push(...orientTet(v2!, v3!, v4!, v5!));
    } else if (
      (ns.length === 5 || ns.length === 13) &&
      (family === "pyramid" || elem.type.startsWith("C3D5") || elem.type.startsWith("C3D13") || elem.type === "CPYRAM")
    ) {
      // Subdivide 5-node or 13-node pyramid into 2 linear tetrahedra
      const [v0, v1, v2, v3, v4] = ns;
      tet4Elements.push(...orientTet(v0!, v1!, v2!, v4!));
      tet4Elements.push(...orientTet(v0!, v2!, v3!, v4!));
    } else if (ns.length >= 4) {
      directTetElemById.set(elemId, { isQuad: false, index: tet4Elements.length / 4 });
      tet4Elements.push(...orientTet(ns[0]!, ns[1]!, ns[2]!, ns[3]!));
    }
  }

  let finalNodeCoords64 = nodeCoords64;
  let finalNumNodes = numNodes;

  // If mesh mixes Tet10 and Tet4 elements, promote Tet4 elements to Tet10 by inserting mid-edge nodes
  if (tet10Elements.length > 0 && tet4Elements.length > 0) {
    const extraCoords: number[] = [];
    const edgeMidpoint = new Map<string, number>();
    const getCoord = (n: number, c: number): number => {
      if (n < numNodes) return nodeCoords64[n * 3 + c]!;
      return extraCoords[(n - numNodes) * 3 + c]!;
    };
    const getMidNode = (a: number, b: number): number => {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const key = `${lo}_${hi}`;
      const existing = edgeMidpoint.get(key);
      if (existing !== undefined) return existing;
      const newIdx = finalNumNodes++;
      extraCoords.push(
        0.5 * (getCoord(a, 0) + getCoord(b, 0)),
        0.5 * (getCoord(a, 1) + getCoord(b, 1)),
        0.5 * (getCoord(a, 2) + getCoord(b, 2)),
      );
      edgeMidpoint.set(key, newIdx);
      return newIdx;
    };

    const tet4ToTet10Idx = new Map<number, number>();
    for (let i = 0; i < tet4Elements.length; i += 4) {
      const n0 = tet4Elements[i]!;
      const n1 = tet4Elements[i + 1]!;
      const n2 = tet4Elements[i + 2]!;
      const n3 = tet4Elements[i + 3]!;
      const n4 = getMidNode(n0, n1);
      const n5 = getMidNode(n1, n2);
      const n6 = getMidNode(n2, n0);
      const n7 = getMidNode(n0, n3);
      const n8 = getMidNode(n1, n3);
      const n9 = getMidNode(n2, n3);
      tet4ToTet10Idx.set(i / 4, tet10Elements.length / 10);
      tet10Elements.push(n0, n1, n2, n3, n4, n5, n6, n7, n8, n9);
    }
    for (const [eid, info] of directTetElemById) {
      if (!info.isQuad) {
        const promotedIdx = tet4ToTet10Idx.get(info.index);
        if (promotedIdx !== undefined) {
          directTetElemById.set(eid, { isQuad: true, index: promotedIdx });
        }
      }
    }
    tet4Elements.length = 0;

    if (extraCoords.length > 0) {
      finalNodeCoords64 = new Float64Array(finalNumNodes * 3);
      finalNodeCoords64.set(nodeCoords64, 0);
      finalNodeCoords64.set(extraCoords, numNodes * 3);
    }
  }

  const useQuadratic = tet10Elements.length > 0;
  const nodesPerElement = useQuadratic ? 10 : 4;
  const flatElements = useQuadratic ? tet10Elements : tet4Elements;
  const numElements = Math.floor(flatElements.length / nodesPerElement);
  const elements = new Uint32Array(flatElements);

  // Build boundary nodes map from node sets
  const boundaryNodes = new Map<string, number[]>();
  for (const [setName, setNodes] of parsed.nodeSets) {
    const indices: number[] = [];
    for (const nid of setNodes) {
      const i = idToIdx.get(nid);
      if (i !== undefined) indices.push(i);
    }
    boundaryNodes.set(setName, indices);
  }

  const mesh: Tet4Mesh = {
    nodeCoords: new Float32Array(finalNodeCoords64),
    nodeCoords64: finalNodeCoords64,
    elements,
    numNodes: finalNumNodes,
    numElements,
    elementOrder: useQuadratic ? "quadratic" : "linear",
    nodesPerElement,
    boundaryNodes,
  };

  // Extract first material or fallback defaults
  let E = options.defaultYoungsModulus ?? 70e9;
  let nu = options.defaultPoissonsRatio ?? 0.33;
  let rho = options.defaultDensity ?? 2700;
  let yieldStrength: number | undefined;

  for (const [, mat] of parsed.materials) {
    if (mat.E !== undefined) E = mat.E;
    if (mat.nu !== undefined) nu = mat.nu;
    if (mat.rho !== undefined) rho = mat.rho;
    if (mat.yieldStrength !== undefined) yieldStrength = mat.yieldStrength;
    break;
  }

  const material: MaterialProperties = {
    E,
    nu,
    rho,
    yieldStrength,
  };

  // Convert per-DOF boundary constraints to 0-based indices without collapsing single-DOF
  // constraints into full-node fixedNodes.
  const fixedNodes = new Set<number>();
  const fixedDofs = new Set<number>();
  if (parsed.fixedDofs && parsed.fixedDofs.size > 0) {
    for (const [nid, dofSet] of parsed.fixedDofs) {
      const nodeIdx = idToIdx.get(nid);
      if (nodeIdx === undefined) continue;
      for (const d of dofSet) {
        if (d >= 1 && d <= 3) {
          fixedDofs.add(nodeIdx * 3 + (d - 1));
        }
      }
      if (dofSet.has(1) && dofSet.has(2) && dofSet.has(3)) {
        fixedNodes.add(nodeIdx);
      }
    }
  } else {
    for (const nid of parsed.fixedNodes) {
      const nodeIdx = idToIdx.get(nid);
      if (nodeIdx !== undefined) {
        fixedNodes.add(nodeIdx);
        fixedDofs.add(nodeIdx * 3 + 0);
        fixedDofs.add(nodeIdx * 3 + 1);
        fixedDofs.add(nodeIdx * 3 + 2);
      }
    }
  }

  // Convert prescribed non-zero displacements if any
  let prescribedDisplacements: Map<number, number> | undefined;
  if (parsed.prescribedDisplacements && parsed.prescribedDisplacements.size > 0) {
    prescribedDisplacements = new Map<number, number>();
    for (const [nid, dofMap] of parsed.prescribedDisplacements) {
      const nodeIdx = idToIdx.get(nid);
      if (nodeIdx === undefined) continue;
      for (const [d, val] of dofMap) {
        if (d >= 1 && d <= 3) {
          prescribedDisplacements.set(nodeIdx * 3 + (d - 1), val);
        }
      }
    }
  }

  // Convert nodal loads to 0-based indices
  const nodalLoads = new Map<number, [number, number, number]>();
  const addNodalForce = (nodeIdx: number, fx: number, fy: number, fz: number) => {
    const existing = nodalLoads.get(nodeIdx);
    if (existing) {
      existing[0] += fx;
      existing[1] += fy;
      existing[2] += fz;
    } else {
      nodalLoads.set(nodeIdx, [fx, fy, fz]);
    }
  };
  for (const [nid, loadVec] of parsed.nodalLoads) {
    const i = idToIdx.get(nid);
    if (i !== undefined) addNodalForce(i, loadVec[0], loadVec[1], loadVec[2]);
  }

  // Parse and apply *DLOAD pressure (P1..P4 on Tet4/Tet10) & gravity (GRAV) distributed loads
  let inDload = false;
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("**")) continue;
    if (trimmed.startsWith("*")) {
      const kw = trimmed.substring(1).split(",")[0]!.trim().toUpperCase();
      inDload = kw === "DLOAD";
      continue;
    }
    if (!inDload) continue;
    const tokens = trimmed.split(",").map((s) => s.trim());
    if (tokens.length < 3) continue;
    const targetRaw = tokens[0]!;
    const loadType = tokens[1]!.toUpperCase();
    const mag = parseFloat(tokens[2]!);
    if (!Number.isFinite(mag)) continue;

    // Resolve target element IDs (single element ID or ELSET)
    const targetElemIds: number[] = [];
    const numericId = parseInt(targetRaw, 10);
    if (!isNaN(numericId) && String(numericId) === targetRaw) {
      targetElemIds.push(numericId);
    } else {
      const elset = parsed.elementSets.get(targetRaw.toUpperCase());
      if (elset) {
        for (const eid of elset) targetElemIds.push(eid);
      } else if (targetRaw.toUpperCase() === "EALL") {
        for (const eid of parsed.elements.keys()) targetElemIds.push(eid);
      }
    }

    if (targetElemIds.length === 0) {
      unsupportedSet.add(`*DLOAD (${loadType})`);
      continue;
    }

    if (loadType === "GRAV" && tokens.length >= 6) {
      const gx = parseFloat(tokens[3]!);
      const gy = parseFloat(tokens[4]!);
      const gz = parseFloat(tokens[5]!);
      const gNorm = Math.hypot(gx, gy, gz);
      if (!Number.isFinite(gNorm) || gNorm <= 0) {
        unsupportedSet.add(`*DLOAD (${loadType})`);
        continue;
      }
      const dx = gx / gNorm,
        dy = gy / gNorm,
        dz = gz / gNorm;

      let appliedAny = false;
      for (const eid of targetElemIds) {
        const info = directTetElemById.get(eid);
        if (!info) continue;
        const base = info.isQuad ? info.index * 10 : info.index * 4;
        const src = info.isQuad ? tet10Elements : tet4Elements;
        const n0 = src[base + 0]!,
          n1 = src[base + 1]!,
          n2 = src[base + 2]!,
          n3 = src[base + 3]!;
        const x0 = finalNodeCoords64[n0 * 3]!,
          y0 = finalNodeCoords64[n0 * 3 + 1]!,
          z0 = finalNodeCoords64[n0 * 3 + 2]!;
        const v1x = finalNodeCoords64[n1 * 3]! - x0,
          v1y = finalNodeCoords64[n1 * 3 + 1]! - y0,
          v1z = finalNodeCoords64[n1 * 3 + 2]! - z0;
        const v2x = finalNodeCoords64[n2 * 3]! - x0,
          v2y = finalNodeCoords64[n2 * 3 + 1]! - y0,
          v2z = finalNodeCoords64[n2 * 3 + 2]! - z0;
        const v3x = finalNodeCoords64[n3 * 3]! - x0,
          v3y = finalNodeCoords64[n3 * 3 + 1]! - y0,
          v3z = finalNodeCoords64[n3 * 3 + 2]! - z0;
        const vol =
          Math.abs(v1x * (v2y * v3z - v2z * v3y) - v1y * (v2x * v3z - v2z * v3x) + v1z * (v2x * v3y - v2y * v3x)) / 6.0;
        const totalForce = rho * vol * mag;
        if (info.isQuad) {
          const wCorner = -totalForce / 20.0;
          const wMid = totalForce / 5.0;
          for (let k = 0; k < 4; k++) {
            addNodalForce(src[base + k]!, wCorner * dx, wCorner * dy, wCorner * dz);
          }
          for (let k = 4; k < 10; k++) {
            addNodalForce(src[base + k]!, wMid * dx, wMid * dy, wMid * dz);
          }
        } else {
          const w = totalForce / 4.0;
          for (let k = 0; k < 4; k++) {
            addNodalForce(src[base + k]!, w * dx, w * dy, w * dz);
          }
        }
        appliedAny = true;
      }
      if (!appliedAny) unsupportedSet.add(`*DLOAD (${loadType})`);
    } else if (/^P[1-4]$/.test(loadType)) {
      const faceIdx = parseInt(loadType.substring(1), 10);
      let appliedAny = false;
      for (const eid of targetElemIds) {
        const info = directTetElemById.get(eid);
        if (!info || (useQuadratic && !info.isQuad)) {
          unsupportedSet.add(`*DLOAD (${loadType})`);
          continue;
        }
        const base = info.isQuad ? info.index * 10 : info.index * 4;
        const src = info.isQuad ? tet10Elements : tet4Elements;
        const n0 = src[base + 0]!,
          n1 = src[base + 1]!,
          n2 = src[base + 2]!,
          n3 = src[base + 3]!;
        let fa: number, fb: number, fc: number, opp: number;
        let mids: [number, number, number] | undefined;
        if (faceIdx === 1) {
          fa = n0;
          fb = n1;
          fc = n2;
          opp = n3;
          if (info.isQuad) mids = [src[base + 4]!, src[base + 5]!, src[base + 6]!];
        } else if (faceIdx === 2) {
          fa = n0;
          fb = n1;
          fc = n3;
          opp = n2;
          if (info.isQuad) mids = [src[base + 4]!, src[base + 8]!, src[base + 7]!];
        } else if (faceIdx === 3) {
          fa = n1;
          fb = n2;
          fc = n3;
          opp = n0;
          if (info.isQuad) mids = [src[base + 5]!, src[base + 9]!, src[base + 8]!];
        } else {
          fa = n0;
          fb = n2;
          fc = n3;
          opp = n1;
          if (info.isQuad) mids = [src[base + 6]!, src[base + 9]!, src[base + 7]!];
        }

        const ax = finalNodeCoords64[fa * 3]!,
          ay = finalNodeCoords64[fa * 3 + 1]!,
          az = finalNodeCoords64[fa * 3 + 2]!;
        const abx = finalNodeCoords64[fb * 3]! - ax,
          aby = finalNodeCoords64[fb * 3 + 1]! - ay,
          abz = finalNodeCoords64[fb * 3 + 2]! - az;
        const acx = finalNodeCoords64[fc * 3]! - ax,
          acy = finalNodeCoords64[fc * 3 + 1]! - ay,
          acz = finalNodeCoords64[fc * 3 + 2]! - az;
        let nx = 0.5 * (aby * acz - abz * acy);
        let ny = 0.5 * (abz * acx - abx * acz);
        let nz = 0.5 * (abx * acy - aby * acx);

        // Positive pressure acts inward (toward the opposite tetrahedron vertex `opp`)
        const ox = finalNodeCoords64[opp * 3]! - ax;
        const oy = finalNodeCoords64[opp * 3 + 1]! - ay;
        const oz = finalNodeCoords64[opp * 3 + 2]! - az;
        if (nx * ox + ny * oy + nz * oz < 0) {
          nx = -nx;
          ny = -ny;
          nz = -nz;
        }
        const fx = mag * nx;
        const fy = mag * ny;
        const fz = mag * nz;
        if (mids) {
          addNodalForce(mids[0], fx / 3.0, fy / 3.0, fz / 3.0);
          addNodalForce(mids[1], fx / 3.0, fy / 3.0, fz / 3.0);
          addNodalForce(mids[2], fx / 3.0, fy / 3.0, fz / 3.0);
        } else {
          addNodalForce(fa, fx / 3.0, fy / 3.0, fz / 3.0);
          addNodalForce(fb, fx / 3.0, fy / 3.0, fz / 3.0);
          addNodalForce(fc, fx / 3.0, fy / 3.0, fz / 3.0);
        }
        appliedAny = true;
      }
      if (!appliedAny) unsupportedSet.add(`*DLOAD (${loadType})`);
    } else {
      unsupportedSet.add(`*DLOAD (${loadType})`);
    }
  }

  const hasNlgeom = parsed.steps?.some((s) => s.nlgeom === true) ?? false;

  const bcs: FeaBoundaryConditions = {
    fixedNodes,
    fixedDofs: fixedDofs.size > 0 ? fixedDofs : undefined,
    prescribedDisplacements,
    nodalLoads,
    corotational: hasNlgeom,
  };

  const solver = new FeaSolver(mesh, material);

  return {
    mesh,
    material,
    bcs,
    solver,
    unsupportedCards: Array.from(unsupportedSet),
  };
}
