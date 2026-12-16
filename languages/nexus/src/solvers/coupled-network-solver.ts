// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Coupled 3D TPFA Subsurface Reservoir & Newton-Raphson Surface Network Solver.
 *
 * Solves a 3D finite-volume Two-Point Flux Approximation (TPFA) reservoir grid coupled with
 * Peaceman well inflow performance (`P_res -> P_wf`), tubing vertical lift (`P_wf -> P_wh`),
 * and an iterative damped Newton-Raphson nodal pressure solver for the surface gathering network
 * (`P_wh -> P_manifold -> P_sep`) handling nonlinear Darcy-Forchheimer / choke pressure drops
 * and nodal mass balance (`sum(q_in) - sum(q_out) = 0`) to convergence (`tol = 1e-4`).
 */

import type { NexusConnection, NexusDeck, NexusWellSpec } from "../types.js";

export interface NexusSolverOptions {
  totalDays?: number | undefined;
  stepDays?: number | undefined;
  totalCompressibility?: number | undefined;
  newtonTol?: number | undefined;
  maxNewtonIterations?: number | undefined;
}

export interface NexusWellResult {
  wellName: string;
  wellheadNode?: string | undefined;
  oilRate: number;
  waterRate: number;
  bhp: number;
  wellheadPressure: number;
  productivityIndex: number;
}

export interface NexusStepRecord {
  timeDays: number;
  reservoirPressure: number;
  waterSaturation: number;
  cumulativeOil: number;
  totalOilRate: number;
  nodePressures: Record<string, number>;
  connectionFlows: Record<string, number>;
  wells: NexusWellResult[];
  cellPressures: number[];
  cellWaterSaturations: number[];
  newtonIterations: number;
  maxNodalResidual: number;
}

export interface NexusSimulationResult {
  title: string;
  units: string;
  poreVolume: number;
  stoiip: number;
  initialPressure: number;
  finalPressure: number;
  recoveryFactor: number;
  cumulativeOilProduced: number;
  stepsCount: number;
  trajectory: NexusStepRecord[];
  finalNodePressures: Record<string, number>;
  finalConnectionFlows: Record<string, number>;
  cellPressures: number[];
  cellWaterSaturations: number[];
  avgNewtonIterations: number;
  maxNodalResidual: number;
}

export function computeWellProductivityIndex(deck: NexusDeck, well: NexusWellSpec): number {
  const isEnglish = deck.units === "ENGLISH";
  const factor = isEnglish ? 0.00708 : 0.00852;
  const g = deck.grid;
  const dx = Math.max(1e-3, g.dx);
  const dy = Math.max(1e-3, g.dy);
  const dz = Math.max(1e-3, g.dz);
  const kAvg = Math.sqrt(Math.max(1e-6, g.permX) * Math.max(1e-6, g.permY));
  const ro = 0.28 * Math.sqrt(dx * dx + dy * dy) * 0.5;

  let totalWi = 0.0;
  for (const c of well.completions) {
    if (c.wi !== undefined && c.wi > 0) {
      totalWi += c.wi;
    } else {
      const rw = Math.max(1e-3, c.radius ?? 0.25);
      const skin = c.skin ?? 0.0;
      const denom = Math.max(0.1, Math.log(Math.max(1.1, ro / rw)) + skin);
      totalWi += (factor * kAvg * dz) / denom;
    }
  }
  if (totalWi <= 0) {
    totalWi = (factor * kAvg * dz) / Math.log(Math.max(1.1, ro / 0.25));
  }
  return totalWi;
}

export function computeConnectionBaseResistance(deck: NexusDeck, conn: NexusConnection): number {
  const isEnglish = deck.units === "ENGLISH";
  if (isEnglish) {
    const dFt = conn.diameter > 1.5 ? conn.diameter / 12.0 : Math.max(0.05, conn.diameter);
    const lFt = Math.max(1.0, conn.length);
    const roughFactor = 1.0 + 100.0 * (conn.roughness ?? 0.00015);
    const pipeR = 2.0e-7 * roughFactor * (lFt / Math.pow(dFt, 5));
    let chokeR = 0.0;
    if (conn.chokeDiameter !== undefined && conn.chokeDiameter > 0) {
      const dChokeFt = conn.chokeDiameter > 1.5 ? conn.chokeDiameter / 12.0 : Math.max(0.02, conn.chokeDiameter);
      chokeR = 5.0e-6 / Math.pow(dChokeFt, 4);
    }
    return Math.max(1e-5, pipeR + chokeR);
  }

  const dM = conn.diameter > 2.0 ? conn.diameter / 1000.0 : Math.max(0.02, conn.diameter);
  const lM = Math.max(1.0, conn.length);
  const roughFactor = 1.0 + 100.0 * (conn.roughness ?? 0.00015);
  const pipeR = 1.5e-6 * roughFactor * (lM / Math.pow(dM, 5));
  let chokeR = 0.0;
  if (conn.chokeDiameter !== undefined && conn.chokeDiameter > 0) {
    const dChokeM = conn.chokeDiameter > 2.0 ? conn.chokeDiameter / 1000.0 : Math.max(0.005, conn.chokeDiameter);
    chokeR = 1.0e-5 / Math.pow(dChokeM, 4);
  }
  return Math.max(1e-5, pipeR + chokeR);
}

function solveLinearSystem(n: number, a: Float64Array[], b: Float64Array): Float64Array {
  const x = new Float64Array(n);
  if (n === 0) return x;

  const mat: Float64Array[] = [];
  const rhs = new Float64Array(b);
  for (let i = 0; i < n; i++) {
    mat.push(new Float64Array(a[i]!));
  }

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(mat[col]![col] ?? 0);
    for (let row = col + 1; row < n; row++) {
      const valAbs = Math.abs(mat[row]![col] ?? 0);
      if (valAbs > pivotAbs) {
        pivotAbs = valAbs;
        pivotRow = row;
      }
    }
    if (pivotRow !== col) {
      const tmpRow = mat[col]!;
      mat[col] = mat[pivotRow]!;
      mat[pivotRow] = tmpRow;
      const tmpRhs = rhs[col]!;
      rhs[col] = rhs[pivotRow]!;
      rhs[pivotRow] = tmpRhs;
    }

    const diag = mat[col]![col] ?? 0;
    if (Math.abs(diag) < 1e-14) continue;

    for (let row = col + 1; row < n; row++) {
      const factor = (mat[row]![col] ?? 0) / diag;
      if (factor === 0) continue;
      for (let k = col; k < n; k++) {
        mat[row]![k] = (mat[row]![k] ?? 0) - factor * (mat[col]![k] ?? 0);
      }
      rhs[row] = (rhs[row] ?? 0) - factor * (rhs[col] ?? 0);
    }
  }

  for (let i = n - 1; i >= 0; i--) {
    let sum = rhs[i] ?? 0;
    for (let j = i + 1; j < n; j++) {
      sum -= (mat[i]![j] ?? 0) * (x[j] ?? 0);
    }
    const diag = mat[i]![i] ?? 0;
    x[i] = Math.abs(diag) > 1e-14 ? sum / diag : 0.0;
  }

  return x;
}

/**
 * Smooth quadratic Darcy-Forchheimer / choke flow law:
 *   R_base * (1 + alpha * |q|) * q = dP
 * Returns exact flow rate `q` and analytical derivative `dq / d(dP)`.
 */
function evalNonlinearConnectionFlow(dP: number, rBase: number, alphaTurb: number): { q: number; dqDdP: number } {
  const absDp = Math.abs(dP);
  const r = Math.max(1e-9, rBase);
  const disc = r * r + 4.0 * alphaTurb * r * absDp;
  const sqrtDisc = Math.sqrt(Math.max(1e-24, disc));
  const absQ = absDp > 0.0 ? (2.0 * absDp) / Math.max(1e-12, r + sqrtDisc) : 0.0;
  return {
    q: dP >= 0.0 ? absQ : -absQ,
    dqDdP: 1.0 / Math.max(1e-12, sqrtDisc),
  };
}

export function solveCoupledNexus(deck: NexusDeck, options?: NexusSolverOptions): NexusSimulationResult {
  const isEnglish = deck.units === "ENGLISH";
  const bblPerFt3 = 1.0 / 5.614583;
  const g = deck.grid;

  const nx = Math.max(1, Math.trunc(g.nx));
  const ny = Math.max(1, Math.trunc(g.ny));
  const nz = Math.max(1, Math.trunc(g.nz));
  const totalCells = nx * ny * nz;

  const dx = Math.max(1e-3, g.dx);
  const dy = Math.max(1e-3, g.dy);
  const dz = Math.max(1e-3, g.dz);
  const poro = Math.max(1e-4, Math.min(0.99, g.poro));
  const vBulkCell = dx * dy * dz;
  const vPoreCell = isEnglish ? vBulkCell * poro * bblPerFt3 : vBulkCell * poro;
  const vPore = vPoreCell * totalCells;

  const swInit = Math.max(0.05, Math.min(0.85, deck.initialSwat));
  const maxSw = 0.85;
  const bo = 1.25;
  const bw = 1.02;
  const muO = 1.2;
  const muW = 0.5;
  const ct = options?.totalCompressibility ?? (isEnglish ? 1.2e-5 : 1.7e-4);
  const newtonTol = options?.newtonTol ?? 1e-4;
  const maxNewtonIter = options?.maxNewtonIterations ?? 40;
  const stoiip = (vPore * (1.0 - swInit)) / bo;

  const initP = deck.initialPressure;
  let pRes = initP;
  let sw = swInit;
  let cumOil = 0.0;

  // 3D Finite-Volume TPFA cell state & face geometric transmissibilities
  const cellP = new Float64Array(totalCells);
  const cellSw = new Float64Array(totalCells);
  cellP.fill(initP);
  cellSw.fill(swInit);

  const cDarcy = isEnglish ? 0.001127 : 0.008527;
  const kx = Math.max(1e-4, g.permX);
  const ky = Math.max(1e-4, g.permY);
  const kz = Math.max(1e-4, g.permZ);
  const geomTx = (cDarcy * kx * dy * dz) / dx;
  const geomTy = (cDarcy * ky * dx * dz) / dy;
  const geomTz = (cDarcy * kz * dx * dy) / dz;

  const faceCellA: number[] = [];
  const faceCellB: number[] = [];
  const faceGeomT: number[] = [];
  const cellIndex = (i: number, j: number, k: number): number => i + j * nx + k * nx * ny;

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const cA = cellIndex(i, j, k);
        if (i + 1 < nx) {
          faceCellA.push(cA);
          faceCellB.push(cellIndex(i + 1, j, k));
          faceGeomT.push(geomTx);
        }
        if (j + 1 < ny) {
          faceCellA.push(cA);
          faceCellB.push(cellIndex(i, j + 1, k));
          faceGeomT.push(geomTy);
        }
        if (k + 1 < nz) {
          faceCellA.push(cA);
          faceCellB.push(cellIndex(i, j, k + 1));
          faceGeomT.push(geomTz);
        }
      }
    }
  }
  const nFaces = faceCellA.length;

  // Constraints by target
  const maxRateByTarget = new Map<string, number>();
  const minPByTarget = new Map<string, number>();
  for (const con of deck.network.constraints) {
    if (con.maxRate !== undefined && con.maxRate >= 0) {
      maxRateByTarget.set(con.target, con.maxRate);
    }
    if (con.minPressure !== undefined && con.minPressure >= 0) {
      minPByTarget.set(con.target, con.minPressure);
    }
  }

  // Well productivity indices & 3D cell completion mapping
  const wellList = Array.from(deck.wells.values());
  const wellWiMap = new Map<string, number>();
  const wellPerfCells = new Map<string, Array<{ cellIdx: number; wi: number }>>();
  const peacemanFactor = isEnglish ? 0.00708 : 0.00852;
  const kAvg = Math.sqrt(kx * ky);
  const ro = 0.28 * Math.sqrt(dx * dx + dy * dy) * 0.5;

  for (const w of wellList) {
    const totalWi = computeWellProductivityIndex(deck, w);
    wellWiMap.set(w.name, totalWi);

    const perfs: Array<{ cellIdx: number; wi: number }> = [];
    for (const c of w.completions) {
      const ci = Math.max(0, Math.min(nx - 1, Math.trunc(c.i) - 1));
      const cj = Math.max(0, Math.min(ny - 1, Math.trunc(c.j) - 1));
      const ck = Math.max(0, Math.min(nz - 1, Math.trunc(c.k) - 1));
      let wiComp = c.wi;
      if (wiComp === undefined || wiComp <= 0) {
        const rw = Math.max(1e-3, c.radius ?? 0.25);
        const skin = c.skin ?? 0.0;
        const denom = Math.max(0.1, Math.log(Math.max(1.1, ro / rw)) + skin);
        wiComp = (peacemanFactor * kAvg * dz) / denom;
      }
      perfs.push({ cellIdx: cellIndex(ci, cj, ck), wi: wiComp });
    }
    if (perfs.length === 0) {
      perfs.push({ cellIdx: cellIndex(0, 0, 0), wi: totalWi });
    }
    wellPerfCells.set(w.name, perfs);
  }

  // Surface network setup
  const nodeList = Array.from(deck.network.nodes.values());
  const nodeIndex = new Map<string, number>();
  for (let i = 0; i < nodeList.length; i++) {
    nodeIndex.set(nodeList[i]!.name, i);
  }

  const defaultSinkP = isEnglish ? 250.0 : 20.0;
  let minSinkP = defaultSinkP;
  let hasSink = false;
  for (const node of nodeList) {
    if ((node.type === "SEPARATOR" || node.type === "SINK") && node.fixedPressure !== undefined) {
      if (!hasSink || node.fixedPressure < minSinkP) {
        minSinkP = node.fixedPressure;
        hasSink = true;
      }
    }
  }

  const baseResistances = deck.network.connections.map((c) => computeConnectionBaseResistance(deck, c));
  const edgeAlphaTurb = deck.network.connections.map((c) =>
    c.chokeDiameter !== undefined && c.chokeDiameter > 0 ? 0.002 : 0.0015,
  );

  // Time steps
  let timeSteps: number[] = [];
  if (options?.totalDays !== undefined && options.totalDays > 0) {
    const dt = options.stepDays && options.stepDays > 0 ? options.stepDays : 30.0;
    for (let t = dt; t <= options.totalDays; t += dt) {
      timeSteps.push(t);
    }
    if (timeSteps.length === 0 || timeSteps[timeSteps.length - 1]! < options.totalDays) {
      timeSteps.push(options.totalDays);
    }
  } else if (deck.timeSteps.length > 0) {
    timeSteps = [...deck.timeSteps];
  } else {
    timeSteps = [30, 60, 90, 180, 365];
  }

  const trajectory: NexusStepRecord[] = [];
  let prevDay = 0.0;
  let finalNodePressures: Record<string, number> = {};
  let finalConnectionFlows: Record<string, number> = {};
  let totalNewtonItersAllSteps = 0;
  let globalMaxNodalResidual = 0.0;

  const evalWellInflow = (
    w: NexusWellSpec,
    pWh: number,
    pDrain: number,
    piEff: number,
    whDepth: number,
    rTubing: number,
    whNodeName: string | undefined,
  ): { qOil: number; dqDpWh: number; pWf: number } => {
    const dPStatic = Math.min(0.18 * Math.max(0, pDrain - minSinkP), Math.max(0, whDepth * 0.02));
    const pEq = Math.max(minSinkP, pDrain - dPStatic);
    const rTotal = 1.0 / Math.max(1e-6, piEff) + rTubing;
    const gWell = 1.0 / rTotal;

    const maxRate = maxRateByTarget.get(w.name) ?? (whNodeName ? maxRateByTarget.get(whNodeName) : undefined);
    const minPConstraint =
      minPByTarget.get(w.name) ?? (whNodeName ? minPByTarget.get(whNodeName) : undefined) ?? minSinkP;

    let qOil = 0.0;
    let dqDpWh = 0.0;
    if (pWh < pEq) {
      qOil = gWell * (pEq - pWh);
      dqDpWh = -gWell;
    }

    if (maxRate !== undefined && qOil > maxRate) {
      qOil = maxRate;
      dqDpWh = 0.0;
    }

    let pWf = pDrain - qOil / Math.max(1e-6, piEff);
    if (pWf < minPConstraint) {
      pWf = Math.min(pDrain, minPConstraint);
      const qCap = Math.max(0.0, piEff * (pDrain - pWf));
      if (qOil > qCap) {
        qOil = qCap;
        dqDpWh = 0.0;
      }
      pWf = pDrain - qOil / Math.max(1e-6, piEff);
    }

    return { qOil, dqDpWh, pWf };
  };

  const solveNodalStep = (curPRes: number, curSw: number) => {
    const swNorm = Math.max(0.0, Math.min(1.0, (curSw - 0.15) / 0.7));
    const kro = Math.max(0.05, Math.pow(1.0 - swNorm, 2));
    const krw = Math.pow(swNorm, 2);
    const waterCut = krw / Math.max(1e-6, krw + kro);

    const nNodes = nodeList.length;
    const nodeP = new Float64Array(nNodes);
    const isFixed = new Uint8Array(nNodes);
    for (let i = 0; i < nNodes; i++) {
      const node = nodeList[i]!;
      if ((node.type === "SEPARATOR" || node.type === "SINK") && node.fixedPressure !== undefined) {
        isFixed[i] = 1;
        nodeP[i] = node.fixedPressure;
      } else {
        nodeP[i] = Math.max(minSinkP, 0.5 * (curPRes + minSinkP));
      }
    }

    const rTubing = isEnglish ? 0.04 : 0.008;

    // Precompute well drainage pressure & effective PI from 3D TPFA cell field
    const wellStates = wellList.map((w) => {
      const perfs = wellPerfCells.get(w.name) ?? [];
      let sumWi = 0.0;
      let sumWiP = 0.0;
      let sumWiSw = 0.0;
      for (const p of perfs) {
        sumWi += p.wi;
        sumWiP += p.wi * (cellP[p.cellIdx] ?? curPRes);
        sumWiSw += p.wi * (cellSw[p.cellIdx] ?? curSw);
      }
      const pCellAvg = sumWi > 0 ? sumWiP / sumWi : curPRes;
      const swCellAvg = sumWi > 0 ? sumWiSw / sumWi : curSw;
      const pDrain = Math.max(minSinkP, Math.min(curPRes, pCellAvg));

      const swCellNorm = Math.max(0.0, Math.min(1.0, (swCellAvg - 0.15) / 0.7));
      const kroLocal = Math.max(0.05, Math.pow(1.0 - swCellNorm, 2));
      const krwLocal = Math.pow(swCellNorm, 2);
      const wcLocal = krwLocal / Math.max(1e-6, krwLocal + kroLocal);

      const wi = wellWiMap.get(w.name) ?? 5.0;
      const piEff = (wi * Math.min(kro, kroLocal)) / Math.max(0.1, muO * bo);
      const whNodeName = deck.network.wellheads.get(w.name);
      const whIdx = whNodeName ? nodeIndex.get(whNodeName) : undefined;
      const whDepth = whIdx !== undefined ? (nodeList[whIdx]?.depth ?? 0.0) : 0.0;

      return {
        well: w,
        perfs,
        totalWi: sumWi > 0 ? sumWi : wi,
        pDrain,
        piEff,
        waterCut: Math.max(waterCut, wcLocal),
        whNodeName,
        whIdx,
        whDepth,
      };
    });

    const assembleResidualAndJacobian = (pVec: Float64Array, computeJac: boolean) => {
      const res = new Float64Array(nNodes);
      const jac: Float64Array[] | null = computeJac
        ? Array.from({ length: nNodes }, () => new Float64Array(nNodes))
        : null;

      for (let i = 0; i < nNodes; i++) {
        if (isFixed[i]) {
          res[i] = (pVec[i] ?? 0.0) - nodeList[i]!.fixedPressure!;
          if (jac) jac[i]![i] = 1.0;
        }
      }

      for (let eIdx = 0; eIdx < deck.network.connections.length; eIdx++) {
        const conn = deck.network.connections[eIdx]!;
        const u = nodeIndex.get(conn.fromNode);
        const v = nodeIndex.get(conn.toNode);
        if (u === undefined || v === undefined) continue;

        const dP = (pVec[u] ?? 0.0) - (pVec[v] ?? 0.0);
        const { q, dqDdP } = evalNonlinearConnectionFlow(
          dP,
          baseResistances[eIdx] ?? 1e-3,
          edgeAlphaTurb[eIdx] ?? 0.0015,
        );

        if (!isFixed[u]) {
          res[u] = (res[u] ?? 0.0) - q;
          if (jac) {
            jac[u]![u] = (jac[u]![u] ?? 0.0) - dqDdP;
            jac[u]![v] = (jac[u]![v] ?? 0.0) + dqDdP;
          }
        }
        if (!isFixed[v]) {
          res[v] = (res[v] ?? 0.0) + q;
          if (jac) {
            jac[v]![v] = (jac[v]![v] ?? 0.0) - dqDdP;
            jac[v]![u] = (jac[v]![u] ?? 0.0) + dqDdP;
          }
        }
      }

      for (const ws of wellStates) {
        if (ws.whIdx === undefined || isFixed[ws.whIdx]) continue;
        const pWh = pVec[ws.whIdx] ?? minSinkP;
        const { qOil, dqDpWh } = evalWellInflow(ws.well, pWh, ws.pDrain, ws.piEff, ws.whDepth, rTubing, ws.whNodeName);
        res[ws.whIdx] = (res[ws.whIdx] ?? 0.0) + qOil;
        if (jac) {
          jac[ws.whIdx]![ws.whIdx] = (jac[ws.whIdx]![ws.whIdx] ?? 0.0) + dqDpWh;
        }
      }

      let maxAbs = 0.0;
      let l2Sq = 0.0;
      for (let i = 0; i < nNodes; i++) {
        const r = res[i] ?? 0.0;
        const absR = Math.abs(r);
        if (absR > maxAbs) maxAbs = absR;
        l2Sq += r * r;
        if (jac && !isFixed[i] && Math.abs(jac[i]![i] ?? 0.0) < 1e-12) {
          jac[i]![i] = -1e-9;
        }
      }

      return { res, jac, maxAbs, l2Norm: Math.sqrt(l2Sq) };
    };

    let newtonIterations = 0;
    let maxNodalResidual = 0.0;

    if (nNodes > 0) {
      for (let iter = 0; iter < maxNewtonIter; iter++) {
        const { res, jac, maxAbs, l2Norm } = assembleResidualAndJacobian(nodeP, true);
        maxNodalResidual = maxAbs;
        if (maxAbs <= newtonTol) {
          break;
        }

        const negRes = new Float64Array(nNodes);
        for (let i = 0; i < nNodes; i++) {
          negRes[i] = -(res[i] ?? 0.0);
        }

        const deltaP = solveLinearSystem(nNodes, jac!, negRes);
        newtonIterations++;

        // Backtracking damped Newton step
        let accepted = false;
        let damp = 1.0;
        const candP = new Float64Array(nNodes);
        let bestDamp = 1.0;
        let bestL2 = Infinity;
        let bestMax = Infinity;

        for (let ls = 0; ls < 10; ls++) {
          for (let i = 0; i < nNodes; i++) {
            if (isFixed[i]) {
              candP[i] = nodeList[i]!.fixedPressure!;
            } else {
              const nextP = (nodeP[i] ?? minSinkP) + damp * (deltaP[i] ?? 0.0);
              candP[i] = Math.max(minSinkP, Math.min(curPRes, nextP));
            }
          }
          const evalCand = assembleResidualAndJacobian(candP, false);
          if (evalCand.l2Norm < bestL2) {
            bestL2 = evalCand.l2Norm;
            bestMax = evalCand.maxAbs;
            bestDamp = damp;
          }
          if (evalCand.l2Norm <= l2Norm * (1.0 - 1e-4 * damp) || evalCand.maxAbs <= newtonTol) {
            for (let i = 0; i < nNodes; i++) nodeP[i] = candP[i]!;
            maxNodalResidual = evalCand.maxAbs;
            accepted = true;
            break;
          }
          damp *= 0.5;
        }

        if (!accepted) {
          for (let i = 0; i < nNodes; i++) {
            if (isFixed[i]) {
              nodeP[i] = nodeList[i]!.fixedPressure!;
            } else {
              const nextP = (nodeP[i] ?? minSinkP) + bestDamp * (deltaP[i] ?? 0.0);
              nodeP[i] = Math.max(minSinkP, Math.min(curPRes, nextP));
            }
          }
          maxNodalResidual = bestMax;
        }

        if (maxNodalResidual <= newtonTol) {
          break;
        }
      }
    }

    const connFlows = new Float64Array(deck.network.connections.length);
    for (let eIdx = 0; eIdx < deck.network.connections.length; eIdx++) {
      const conn = deck.network.connections[eIdx]!;
      const u = nodeIndex.get(conn.fromNode);
      const v = nodeIndex.get(conn.toNode);
      if (u === undefined || v === undefined) continue;
      const dP = (nodeP[u] ?? 0.0) - (nodeP[v] ?? 0.0);
      connFlows[eIdx] = evalNonlinearConnectionFlow(dP, baseResistances[eIdx] ?? 1e-3, edgeAlphaTurb[eIdx] ?? 0.0015).q;
    }

    const wellResults: NexusWellResult[] = [];
    let totalOilRate = 0.0;
    const cellWellResSource = new Float64Array(totalCells);
    const cellWaterSource = new Float64Array(totalCells);

    for (const ws of wellStates) {
      const pWh = ws.whIdx !== undefined ? (nodeP[ws.whIdx] ?? minSinkP) : minSinkP;
      const { qOil, pWf } = evalWellInflow(ws.well, pWh, ws.pDrain, ws.piEff, ws.whDepth, rTubing, ws.whNodeName);
      const qWater = ws.waterCut > 0.001 ? (qOil * ws.waterCut) / Math.max(1e-3, 1.0 - ws.waterCut) : 0.0;
      totalOilRate += qOil;

      const qResTotalRate = bo * qOil + bw * qWater;
      for (const perf of ws.perfs) {
        const wFrac = ws.totalWi > 0 ? perf.wi / ws.totalWi : 1.0 / ws.perfs.length;
        cellWellResSource[perf.cellIdx] = (cellWellResSource[perf.cellIdx] ?? 0.0) - qResTotalRate * wFrac;
        cellWaterSource[perf.cellIdx] = (cellWaterSource[perf.cellIdx] ?? 0.0) - qWater * wFrac;
      }

      wellResults.push({
        wellName: ws.well.name,
        ...(ws.whNodeName ? { wellheadNode: ws.whNodeName } : {}),
        oilRate: qOil,
        waterRate: qWater,
        bhp: pWf,
        wellheadPressure: pWh,
        productivityIndex: ws.piEff,
      });
    }

    const nodePressuresRec: Record<string, number> = {};
    for (let i = 0; i < nNodes; i++) {
      nodePressuresRec[nodeList[i]!.name] = nodeP[i]!;
    }
    const connFlowsRec: Record<string, number> = {};
    for (let eIdx = 0; eIdx < deck.network.connections.length; eIdx++) {
      connFlowsRec[deck.network.connections[eIdx]!.name] = connFlows[eIdx] ?? 0.0;
    }

    return {
      totalOilRate,
      wellResults,
      nodePressuresRec,
      connFlowsRec,
      cellWellResSource,
      cellWaterSource,
      newtonIterations,
      maxNodalResidual,
    };
  };

  const advanceTpfa3DGrid = (
    subDt: number,
    targetMeanP: number,
    deltaSwEncroach: number,
    cellWellResSource: Float64Array,
    cellWaterSource: Float64Array,
  ) => {
    if (totalCells <= 0) return;

    if (nFaces > 0) {
      const faceTotalT = new Float64Array(nFaces);
      const faceWaterT = new Float64Array(nFaces);

      for (let f = 0; f < nFaces; f++) {
        const cA = faceCellA[f] ?? 0;
        const cB = faceCellB[f] ?? 0;
        const geomT = faceGeomT[f] ?? 0.0;
        const upCell = (cellP[cA] ?? 0.0) >= (cellP[cB] ?? 0.0) ? cA : cB;
        const swUp = cellSw[upCell] ?? swInit;
        const swNormUp = Math.max(0.0, Math.min(1.0, (swUp - 0.15) / 0.7));
        const kroUp = Math.max(0.05, Math.pow(1.0 - swNormUp, 2));
        const krwUp = Math.pow(swNormUp, 2);

        const tOil = geomT * (kroUp / Math.max(1e-4, muO * bo));
        const tWat = geomT * (krwUp / Math.max(1e-4, muW * bw));
        faceWaterT[f] = tWat;
        faceTotalT[f] = bo * tOil + bw * tWat;
      }

      const diag = new Float64Array(totalCells);
      const rhs = new Float64Array(totalCells);
      const accumCoeff = (vPoreCell * ct) / Math.max(1e-4, subDt);

      for (let i = 0; i < totalCells; i++) {
        diag[i] = accumCoeff;
        rhs[i] = accumCoeff * (cellP[i] ?? targetMeanP) + (cellWellResSource[i] ?? 0.0);
      }
      for (let f = 0; f < nFaces; f++) {
        const cA = faceCellA[f] ?? 0;
        const cB = faceCellB[f] ?? 0;
        const tTot = faceTotalT[f] ?? 0.0;
        diag[cA] = (diag[cA] ?? 0.0) + tTot;
        diag[cB] = (diag[cB] ?? 0.0) + tTot;
      }

      // Gauss-Seidel / SOR implicit 3D TPFA pressure iterations
      for (let iter = 0; iter < 16; iter++) {
        const offDiagSum = new Float64Array(totalCells);
        for (let f = 0; f < nFaces; f++) {
          const cA = faceCellA[f] ?? 0;
          const cB = faceCellB[f] ?? 0;
          const tTot = faceTotalT[f] ?? 0.0;
          offDiagSum[cA] = (offDiagSum[cA] ?? 0.0) + tTot * (cellP[cB] ?? targetMeanP);
          offDiagSum[cB] = (offDiagSum[cB] ?? 0.0) + tTot * (cellP[cA] ?? targetMeanP);
        }
        for (let i = 0; i < totalCells; i++) {
          const pNew = ((rhs[i] ?? 0.0) + (offDiagSum[i] ?? 0.0)) / Math.max(1e-9, diag[i] ?? 1.0);
          cellP[i] = Math.max(minSinkP, 0.25 * (cellP[i] ?? targetMeanP) + 0.75 * pNew);
        }
      }

      // Anchor spatial mean to global material balance pressure while preserving 3D TPFA gradients
      let sumP = 0.0;
      for (let i = 0; i < totalCells; i++) sumP += cellP[i] ?? targetMeanP;
      const shiftP = targetMeanP - sumP / totalCells;
      for (let i = 0; i < totalCells; i++) {
        cellP[i] = Math.max(minSinkP, (cellP[i] ?? targetMeanP) + shiftP);
      }

      // Explicit upwind IMPES water saturation update
      const netWaterFlux = new Float64Array(totalCells);
      for (let f = 0; f < nFaces; f++) {
        const cA = faceCellA[f] ?? 0;
        const cB = faceCellB[f] ?? 0;
        const qWatAB = (faceWaterT[f] ?? 0.0) * ((cellP[cA] ?? 0.0) - (cellP[cB] ?? 0.0));
        netWaterFlux[cA] = (netWaterFlux[cA] ?? 0.0) - qWatAB;
        netWaterFlux[cB] = (netWaterFlux[cB] ?? 0.0) + qWatAB;
      }

      for (let i = 0; i < totalCells; i++) {
        const dSwFlux =
          (((netWaterFlux[i] ?? 0.0) + (cellWaterSource[i] ?? 0.0)) * bw * subDt) / Math.max(1e-3, vPoreCell);
        cellSw[i] = Math.max(swInit, Math.min(maxSw, (cellSw[i] ?? swInit) + dSwFlux + deltaSwEncroach));
      }
    } else {
      cellP[0] = targetMeanP;
      cellSw[0] = Math.max(swInit, Math.min(maxSw, (cellSw[0] ?? swInit) + deltaSwEncroach));
    }
  };

  for (const targetDay of timeSteps) {
    const dt = Math.max(0.0, targetDay - prevDay);
    prevDay = targetDay;

    const nSub = Math.max(1, Math.ceil(dt / 2.0));
    const subDt = dt / nSub;
    for (let sub = 0; sub < nSub; sub++) {
      const subSolve = solveNodalStep(pRes, sw);
      const stepOil = subSolve.totalOilRate * subDt;
      cumOil += stepOil;
      const dPRes = (stepOil * bo) / Math.max(1e-6, vPore * ct);
      pRes = Math.max(minSinkP, pRes - dPRes);
      const recFrac = stoiip > 0 ? Math.min(1.0, cumOil / stoiip) : 0.0;
      const nextSw = Math.min(maxSw, swInit + (maxSw - swInit) * Math.min(1.0, recFrac * 1.25));
      const dSwEncroach = nextSw - sw;
      sw = nextSw;
      advanceTpfa3DGrid(subDt, pRes, dSwEncroach, subSolve.cellWellResSource, subSolve.cellWaterSource);
    }

    const snapshot = solveNodalStep(pRes, sw);
    finalNodePressures = snapshot.nodePressuresRec;
    finalConnectionFlows = snapshot.connFlowsRec;
    totalNewtonItersAllSteps += snapshot.newtonIterations;
    if (snapshot.maxNodalResidual > globalMaxNodalResidual) {
      globalMaxNodalResidual = snapshot.maxNodalResidual;
    }

    trajectory.push({
      timeDays: targetDay,
      reservoirPressure: pRes,
      waterSaturation: sw,
      cumulativeOil: cumOil,
      totalOilRate: snapshot.totalOilRate,
      nodePressures: snapshot.nodePressuresRec,
      connectionFlows: snapshot.connFlowsRec,
      wells: snapshot.wellResults,
      cellPressures: Array.from(cellP),
      cellWaterSaturations: Array.from(cellSw),
      newtonIterations: snapshot.newtonIterations,
      maxNodalResidual: snapshot.maxNodalResidual,
    });
  }

  const avgNewtonIterations = trajectory.length > 0 ? totalNewtonItersAllSteps / trajectory.length : 0.0;

  return {
    title: deck.title,
    units: deck.units,
    poreVolume: vPore,
    stoiip,
    initialPressure: initP,
    finalPressure: pRes,
    recoveryFactor: stoiip > 0 ? cumOil / stoiip : 0.0,
    cumulativeOilProduced: cumOil,
    stepsCount: trajectory.length,
    trajectory,
    finalNodePressures,
    finalConnectionFlows,
    cellPressures: Array.from(cellP),
    cellWaterSaturations: Array.from(cellSw),
    avgNewtonIterations,
    maxNodalResidual: globalMaxNodalResidual,
  };
}
