// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AquiferBalanceSummary, CellBudget, ModflowModel } from "../types.js";

interface RiverSpec {
  stage: number;
  cond: number;
  rbot: number;
}

interface SparseSevenPointSystem {
  n: number;
  diag: Float64Array;
  xm: Float64Array;
  xp: Float64Array;
  ym: Float64Array;
  yp: Float64Array;
  zm: Float64Array;
  zp: Float64Array;
  rhs: Float64Array;
}

function solveSevenPointPcg(
  sys: SparseSevenPointSystem,
  x: Float64Array,
  nlay: number,
  nrow: number,
  ncol: number,
  tol = 1e-13,
  maxIter = 2000,
): void {
  const { n, diag, xm, xp, ym, yp, zm, zp, rhs } = sys;
  const strideL = nrow * ncol;
  const strideR = ncol;

  const r = new Float64Array(n);
  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const ap = new Float64Array(n);

  const matvec = (vec: Float64Array, out: Float64Array) => {
    for (let l = 0; l < nlay; l++) {
      for (let row = 0; row < nrow; row++) {
        for (let col = 0; col < ncol; col++) {
          const i = l * strideL + row * strideR + col;
          let sum = diag[i]! * vec[i]!;
          if (col > 0) sum += xm[i]! * vec[i - 1]!;
          if (col + 1 < ncol) sum += xp[i]! * vec[i + 1]!;
          if (row > 0) sum += ym[i]! * vec[i - strideR]!;
          if (row + 1 < nrow) sum += yp[i]! * vec[i + strideR]!;
          if (l > 0) sum += zm[i]! * vec[i - strideL]!;
          if (l + 1 < nlay) sum += zp[i]! * vec[i + strideL]!;
          out[i] = sum;
        }
      }
    }
  };

  matvec(x, ap);
  let rz = 0;
  let maxRhs = 1.0;
  for (let i = 0; i < n; i++) {
    const absRhs = Math.abs(rhs[i]!);
    if (absRhs > maxRhs) maxRhs = absRhs;
    r[i] = rhs[i]! - ap[i]!;
    const invD = diag[i]! > 0 ? 1.0 / diag[i]! : 1.0;
    z[i] = r[i]! * invD;
    p[i] = z[i]!;
    rz += r[i]! * z[i]!;
  }

  const absTol = tol * maxRhs;
  for (let iter = 0; iter < maxIter; iter++) {
    let maxR = 0;
    for (let i = 0; i < n; i++) {
      const ar = Math.abs(r[i]!);
      if (ar > maxR) maxR = ar;
    }
    if (maxR <= absTol || rz === 0) break;

    matvec(p, ap);
    let pAp = 0;
    for (let i = 0; i < n; i++) {
      pAp += p[i]! * ap[i]!;
    }
    if (pAp <= 0) break;

    const alpha = rz / pAp;
    let rzNew = 0;
    for (let i = 0; i < n; i++) {
      x[i] = x[i]! + alpha * p[i]!;
      r[i] = r[i]! - alpha * ap[i]!;
      const invD = diag[i]! > 0 ? 1.0 / diag[i]! : 1.0;
      z[i] = r[i]! * invD;
      rzNew += r[i]! * z[i]!;
    }

    const beta = rzNew / rz;
    for (let i = 0; i < n; i++) {
      p[i] = z[i]! + beta * p[i]!;
    }
    rz = rzNew;
  }
}

function harmonicConductance(t1: number, t2: number, len1: number, len2: number, faceWidth: number): number {
  if (t1 <= 0 || t2 <= 0) return 0;
  const denom = t1 * len2 + t2 * len1;
  if (denom <= 0) return 0;
  return (2.0 * t1 * t2 * faceWidth) / denom;
}

/**
 * Solves steady-state 3D finite-difference Darcy groundwater flow (confined and convertible/unconfined
 * with MODFLOW 6 harmonic-mean transmissivity) and computes cell-by-cell and global water budgets.
 */
export function solveGroundwaterFlow(model: ModflowModel): AquiferBalanceSummary {
  const { dis, npf, wells, rivers, chds, initialHeads } = model;
  const { nlay, nrow, ncol, delr, delc, top, botm } = dis;
  const totalCells = nlay * nrow * ncol;
  const strideL = nrow * ncol;
  const strideR = ncol;

  const cellIdx = (l: number, r: number, c: number) => l * strideL + r * strideR + c;
  const getDelr = (c: number) => delr[c] ?? delr[0] ?? 100.0;
  const getDelc = (r: number) => delc[r] ?? delc[0] ?? 100.0;
  const getZTop = (l: number) => (l === 0 ? top : (botm[l - 1] ?? top));
  const getZBot = (l: number) => botm[l] ?? getZTop(l) - 10.0;
  const getDz = (l: number) => Math.max(1e-6, getZTop(l) - getZBot(l));
  const getK = (l: number) => npf.kLayers?.[l] ?? npf.k;
  const getK33 = (l: number) => npf.k33Layers?.[l] ?? npf.k33;
  const getIcelltype = (l: number) => npf.icelltypeLayers?.[l] ?? npf.icelltype ?? 0;

  const wellArr = new Float64Array(totalCells);
  let totalPumping = 0;
  let totalInjection = 0;
  for (const w of wells) {
    const l = w.cell.layer - 1;
    const r = w.cell.row - 1;
    const c = w.cell.col - 1;
    if (l >= 0 && l < nlay && r >= 0 && r < nrow && c >= 0 && c < ncol) {
      wellArr[cellIdx(l, r, c)]! += w.q;
    }
    if (w.q < 0) totalPumping += Math.abs(w.q);
    else if (w.q > 0) totalInjection += w.q;
  }

  const riverMap = new Map<number, RiverSpec>();
  for (const riv of rivers) {
    const l = riv.cell.layer - 1;
    const r = riv.cell.row - 1;
    const c = riv.cell.col - 1;
    if (l >= 0 && l < nlay && r >= 0 && r < nrow && c >= 0 && c < ncol) {
      riverMap.set(cellIdx(l, r, c), { stage: riv.stage, cond: riv.cond, rbot: riv.rbot });
    }
  }

  const chdMap = new Map<number, number>();
  for (const chd of chds) {
    const l = chd.cell.layer - 1;
    const r = chd.cell.row - 1;
    const c = chd.cell.col - 1;
    if (l >= 0 && l < nlay && r >= 0 && r < nrow && c >= 0 && c < ncol) {
      chdMap.set(cellIdx(l, r, c), chd.head);
    }
  }

  // Reference head for initialization
  let fallbackHead = top;
  if (chds.length > 0) {
    fallbackHead = chds.reduce((acc, chd) => acc + chd.head, 0) / chds.length;
  } else if (rivers.length > 0) {
    fallbackHead = rivers.reduce((acc, riv) => acc + riv.stage, 0) / rivers.length;
  }

  const h = new Float64Array(totalCells);
  for (let l = 0; l < nlay; l++) {
    for (let r = 0; r < nrow; r++) {
      for (let c = 0; c < ncol; c++) {
        const i = cellIdx(l, r, c);
        if (chdMap.has(i)) {
          h[i] = chdMap.get(i)!;
        } else {
          const icHead = initialHeads?.[l]?.[r]?.[c];
          h[i] = icHead !== undefined && Number.isFinite(icHead) ? icHead : fallbackHead;
        }
      }
    }
  }

  const hasDirichletOrRobin = chdMap.size > 0 || riverMap.size > 0;
  let hasConvertible = false;
  for (let l = 0; l < nlay; l++) {
    if (getIcelltype(l) !== 0) {
      hasConvertible = true;
      break;
    }
  }

  const diag = new Float64Array(totalCells);
  const xm = new Float64Array(totalCells);
  const xp = new Float64Array(totalCells);
  const ym = new Float64Array(totalCells);
  const yp = new Float64Array(totalCells);
  const zm = new Float64Array(totalCells);
  const zp = new Float64Array(totalCells);
  const rhs = new Float64Array(totalCells);
  const trans = new Float64Array(totalCells);
  const hPrev = new Float64Array(totalCells);

  const computeConductances = (heads: Float64Array) => {
    for (let l = 0; l < nlay; l++) {
      const zBot = getZBot(l);
      const dz = getDz(l);
      const k = Math.max(1e-12, getK(l));
      const itype = getIcelltype(l);
      for (let r = 0; r < nrow; r++) {
        for (let c = 0; c < ncol; c++) {
          const i = cellIdx(l, r, c);
          const b = itype === 0 ? dz : Math.max(1e-6 * dz, Math.min(dz, heads[i]! - zBot));
          trans[i] = k * b;
        }
      }
    }
  };

  let iterations = 0;
  let converged = true;

  if (hasDirichletOrRobin && totalCells > 0) {
    const maxOuter = hasConvertible || riverMap.size > 0 ? 200 : 1;
    const hSolve = new Float64Array(h);

    for (let outer = 0; outer < maxOuter; outer++) {
      iterations = outer + 1;
      hPrev.set(h);
      computeConductances(h);

      diag.fill(0);
      xm.fill(0);
      xp.fill(0);
      ym.fill(0);
      yp.fill(0);
      zm.fill(0);
      zp.fill(0);
      rhs.fill(0);

      for (let l = 0; l < nlay; l++) {
        const dz1 = getDz(l);
        const k33_1 = Math.max(1e-12, getK33(l));
        const resZ1 = dz1 / (2.0 * k33_1);

        for (let r = 0; r < nrow; r++) {
          const dy = getDelc(r);
          for (let c = 0; c < ncol; c++) {
            const dx = getDelr(c);
            const i = cellIdx(l, r, c);

            if (chdMap.has(i)) {
              diag[i] = 1.0;
              rhs[i] = chdMap.get(i)!;
              continue;
            }

            let d = 0;
            let b = wellArr[i]!;

            const addNeighbor = (ni: number, cond: number, offArr: Float64Array) => {
              if (cond <= 0) return;
              d += cond;
              if (chdMap.has(ni)) {
                b += cond * chdMap.get(ni)!;
              } else {
                offArr[i] = -cond;
              }
            };

            if (c > 0) {
              const ni = i - 1;
              const cond = harmonicConductance(trans[i]!, trans[ni]!, dx, getDelr(c - 1), dy);
              addNeighbor(ni, cond, xm);
            }
            if (c + 1 < ncol) {
              const ni = i + 1;
              const cond = harmonicConductance(trans[i]!, trans[ni]!, dx, getDelr(c + 1), dy);
              addNeighbor(ni, cond, xp);
            }
            if (r > 0) {
              const ni = i - strideR;
              const cond = harmonicConductance(trans[i]!, trans[ni]!, dy, getDelc(r - 1), dx);
              addNeighbor(ni, cond, ym);
            }
            if (r + 1 < nrow) {
              const ni = i + strideR;
              const cond = harmonicConductance(trans[i]!, trans[ni]!, dy, getDelc(r + 1), dx);
              addNeighbor(ni, cond, yp);
            }
            if (l > 0) {
              const ni = i - strideL;
              const dz0 = getDz(l - 1);
              const k33_0 = Math.max(1e-12, getK33(l - 1));
              const cond = (dx * dy) / (resZ1 + dz0 / (2.0 * k33_0));
              addNeighbor(ni, cond, zm);
            }
            if (l + 1 < nlay) {
              const ni = i + strideL;
              const dz2 = getDz(l + 1);
              const k33_2 = Math.max(1e-12, getK33(l + 1));
              const cond = (dx * dy) / (resZ1 + dz2 / (2.0 * k33_2));
              addNeighbor(ni, cond, zp);
            }

            const riv = riverMap.get(i);
            if (riv) {
              if (h[i]! > riv.rbot) {
                d += riv.cond;
                b += riv.cond * riv.stage;
              } else {
                b += riv.cond * (riv.stage - riv.rbot);
              }
            }

            diag[i] = d > 0 ? d : 1.0;
            rhs[i] = d > 0 ? b : h[i]!;
          }
        }
      }

      hSolve.set(h);
      solveSevenPointPcg(
        { n: totalCells, diag, xm, xp, ym, yp, zm, zp, rhs },
        hSolve,
        nlay,
        nrow,
        ncol,
        1e-13,
        Math.max(400, totalCells * 4),
      );
      h.set(hSolve);

      let maxDiff = 0;
      for (let i = 0; i < totalCells; i++) {
        const diff = Math.abs(h[i]! - hPrev[i]!);
        if (diff > maxDiff) maxDiff = diff;
      }
      if (maxDiff < 1e-12) {
        converged = true;
        break;
      }
      if (outer === maxOuter - 1) {
        converged = maxDiff < 1e-5;
      }
    }
  }

  // Recompute conductances at converged heads for exact cell budgets
  computeConductances(h);

  const cellBudgets: CellBudget[] = [];
  const heads3d: number[][][] = [];
  let totalRiverLeakage = 0;
  let totalChdExchange = 0;
  let totalIn = 0;
  let totalOut = 0;
  let maxResidual = 0;
  let headSum = 0;
  let maxDrawdown = 0;

  for (let l = 0; l < nlay; l++) {
    const dz1 = getDz(l);
    const k33_1 = Math.max(1e-12, getK33(l));
    const resZ1 = dz1 / (2.0 * k33_1);
    const T = Math.max(getK(l) * dz1, 0.01);
    const layerHeads: number[][] = [];

    for (let r = 0; r < nrow; r++) {
      const dy = getDelc(r);
      const rowHeads: number[] = [];

      for (let c = 0; c < ncol; c++) {
        const dx = getDelr(c);
        const i = cellIdx(l, r, c);
        const hi = h[i]!;
        rowHeads.push(hi);
        headSum += hi;

        let netLateral = 0;
        if (hasDirichletOrRobin) {
          if (c > 0) {
            const ni = i - 1;
            netLateral += harmonicConductance(trans[i]!, trans[ni]!, dx, getDelr(c - 1), dy) * (h[ni]! - hi);
          }
          if (c + 1 < ncol) {
            const ni = i + 1;
            netLateral += harmonicConductance(trans[i]!, trans[ni]!, dx, getDelr(c + 1), dy) * (h[ni]! - hi);
          }
          if (r > 0) {
            const ni = i - strideR;
            netLateral += harmonicConductance(trans[i]!, trans[ni]!, dy, getDelc(r - 1), dx) * (h[ni]! - hi);
          }
          if (r + 1 < nrow) {
            const ni = i + strideR;
            netLateral += harmonicConductance(trans[i]!, trans[ni]!, dy, getDelc(r + 1), dx) * (h[ni]! - hi);
          }
          if (l > 0) {
            const ni = i - strideL;
            const condZ = (dx * dy) / (resZ1 + getDz(l - 1) / (2.0 * Math.max(1e-12, getK33(l - 1))));
            netLateral += condZ * (h[ni]! - hi);
          }
          if (l + 1 < nlay) {
            const ni = i + strideL;
            const condZ = (dx * dy) / (resZ1 + getDz(l + 1) / (2.0 * Math.max(1e-12, getK33(l + 1))));
            netLateral += condZ * (h[ni]! - hi);
          }
        }

        const qWell = wellArr[i]!;
        if (qWell < 0) {
          const localDrawdown = Math.abs(qWell) / (2 * Math.PI * T);
          if (localDrawdown > maxDrawdown) maxDrawdown = localDrawdown;
          totalOut += Math.abs(qWell);
        } else if (qWell > 0) {
          totalIn += qWell;
        }

        let qRiv = 0;
        const riv = riverMap.get(i);
        if (riv) {
          qRiv = hi > riv.rbot ? riv.cond * (riv.stage - hi) : riv.cond * (riv.stage - riv.rbot);
          totalRiverLeakage += qRiv;
          if (qRiv >= 0) totalIn += qRiv;
          else totalOut += Math.abs(qRiv);
        }

        let qChd = 0;
        if (chdMap.has(i)) {
          qChd = -(qWell + qRiv + netLateral);
          totalChdExchange += qChd;
          if (qChd >= 0) totalIn += qChd;
          else totalOut += Math.abs(qChd);
        }

        const residual = qWell + qRiv + qChd + netLateral;
        if (Math.abs(residual) > maxResidual) maxResidual = Math.abs(residual);

        cellBudgets.push({
          cell: { layer: l + 1, row: r + 1, col: c + 1 },
          head: hi,
          storageFlux: 0.0,
          wellFlux: qWell,
          riverFlux: qRiv,
          chdFlux: qChd,
          netLateralFlux: netLateral,
          residual,
        });
      }
      layerHeads.push(rowHeads);
    }
    heads3d.push(layerHeads);
  }

  const meanHead = totalCells > 0 ? headSum / totalCells : top;

  return {
    totalPumpingRate: totalPumping,
    totalInjectionRate: totalInjection,
    totalRiverLeakage,
    totalChdExchange,
    meanAquiferHead: meanHead,
    maxDrawdown,
    cellBudgets,
    heads: heads3d,
    totalIn,
    totalOut,
    maxResidual,
    converged,
    iterations,
  };
}

/**
 * Solves aquifer cell conductances, boundary water fluxes, and mass balances.
 */
export function solveAquiferBalance(model: ModflowModel): AquiferBalanceSummary {
  return solveGroundwaterFlow(model);
}
