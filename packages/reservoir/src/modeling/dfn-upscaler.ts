// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  DfnFracture,
  DfnGridSpec,
  ShapeFactorFormulation,
  UpscaledCellProperties,
  UpscaledDualPorosityGrid,
} from "../types.js";

/** 1 m^2 = 1.01325e15 mD (1 Darcy = 9.869232667e-13 m^2). */
const M2_TO_MD = 1.01325e15;
const FT_TO_M = 0.3048;
const DEG_TO_RAD = Math.PI / 180;

interface CellAccumulator {
  fractureCount: number;
  fractureVolumeM3: number;
  permFxMd: number;
  permFyMd: number;
  permFzMd: number;
  projAreaX: number;
  projAreaY: number;
  projAreaZ: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function computeFractureNormal(strikeDeg: number, dipDeg: number): [number, number, number] {
  const strikeRad = strikeDeg * DEG_TO_RAD;
  const dipRad = clamp(dipDeg, 0, 90) * DEG_TO_RAD;
  // Strike clockwise from North (+Y): s = (sin(strike), cos(strike), 0)
  // Dip direction perpendicular to strike: d = (cos(strike)*cos(dip), -sin(strike)*cos(dip), sin(dip))
  // Unit normal n = s x d
  const nx = Math.cos(strikeRad) * Math.sin(dipRad);
  const ny = -Math.sin(strikeRad) * Math.sin(dipRad);
  const nz = Math.cos(dipRad);
  return [nx, ny, nz];
}

function computeShapeFactor(
  lx: number,
  ly: number,
  lz: number,
  formulation: ShapeFactorFormulation,
  hasFractureX: boolean,
  hasFractureY: boolean,
  hasFractureZ: boolean,
): number {
  const invLx2 = hasFractureX && lx > 1e-9 ? 1.0 / (lx * lx) : 0.0;
  const invLy2 = hasFractureY && ly > 1e-9 ? 1.0 / (ly * ly) : 0.0;
  const invLz2 = hasFractureZ && lz > 1e-9 ? 1.0 / (lz * lz) : 0.0;
  const sumInvL2 = invLx2 + invLy2 + invLz2;

  switch (formulation) {
    case "coats":
      // Coats (1989) pseudo-steady-state shape factor: 8 * (1/Lx^2 + 1/Ly^2 + 1/Lz^2)
      return 8.0 * sumInvL2;
    case "gilman-kazemi":
      // Gilman & Kazemi (1983) 3D dual-porosity shape factor
      return 4.0 * sumInvL2;
    case "kazemi":
    default:
      // Kazemi et al. (1976) 3D finite-difference shape factor: 4 * (1/Lx^2 + 1/Ly^2 + 1/Lz^2)
      return 4.0 * sumInvL2;
  }
}

function computeCellOverlaps(
  center: number,
  halfSpan: number,
  cellSize: number,
  nCells: number,
): Array<{ idx: number; frac: number }> {
  const minPos = center - halfSpan;
  const maxPos = center + halfSpan;
  const domainLen = nCells * cellSize;

  // If completely outside domain or zero-span, assign smoothly to nearest clamped cell
  if (halfSpan <= 1e-9 || maxPos <= 0 || minPos >= domainLen) {
    const ic = clamp(Math.floor(center / cellSize), 0, nCells - 1);
    return [{ idx: ic, frac: 1.0 }];
  }

  const iMin = clamp(Math.floor(minPos / cellSize), 0, nCells - 1);
  const iMax = clamp(Math.floor((maxPos - 1e-9) / cellSize), 0, nCells - 1);

  const raw: Array<{ idx: number; len: number }> = [];
  let totalLen = 0;
  for (let i = iMin; i <= iMax; i++) {
    const lo = Math.max(i * cellSize, minPos);
    const hi = Math.min((i + 1) * cellSize, maxPos);
    const len = Math.max(1e-6, hi - lo);
    raw.push({ idx: i, len });
    totalLen += len;
  }

  if (raw.length === 0 || totalLen <= 0) {
    const ic = clamp(Math.floor(center / cellSize), 0, nCells - 1);
    return [{ idx: ic, frac: 1.0 }];
  }

  return raw.map((r) => ({ idx: r.idx, frac: r.len / totalLen }));
}

function formatEclipseArray(keyword: string, values: number[], decimals = 6): string {
  const tokens: string[] = [];
  for (let i = 0; i < values.length;) {
    const val = values[i] ?? 0;
    let count = 1;
    while (i + count < values.length && Math.abs((values[i + count] ?? 0) - val) < 1e-12) {
      count++;
    }
    const formatted = val.toFixed(decimals);
    tokens.push(count > 1 ? `${count}*${formatted}` : formatted);
    i += count;
  }
  const lines: string[] = [keyword];
  let line = " ";
  for (const tok of tokens) {
    if (line.length + tok.length + 1 > 78) {
      lines.push(line);
      line = " ";
    }
    line += ` ${tok}`;
  }
  if (line.trim().length > 0) {
    lines.push(`${line} /`);
  } else {
    lines.push("  /");
  }
  return lines.join("\n");
}

function formatCmgProperty(keyword: string, values: number[], decimals = 6): string {
  if (values.length === 0) return `${keyword} *CON 0.0`;
  const first = values[0] ?? 0;
  const isUniform = values.every((v) => Math.abs(v - first) < 1e-12);
  if (isUniform) {
    return `${keyword} *CON ${first.toFixed(decimals)}`;
  }
  const rows: string[] = [`${keyword} *ALL`];
  for (let i = 0; i < values.length; i += 8) {
    const slice = values.slice(i, i + 8).map((v) => v.toFixed(decimals));
    rows.push(`  ${slice.join(" ")}`);
  }
  return rows.join("\n");
}

/**
 * Upscales a Discrete Fracture Network (DFN) onto a 3D dual-porosity Cartesian grid
 * using Oda's crack-tensor formulation, cubic-law aperture permeability, and
 * Kazemi / Gilman-Kazemi / Coats matrix-fracture transfer shape factors.
 */
export function upscaleDfnToDualPorosity(fractures: DfnFracture[], grid: DfnGridSpec): UpscaledDualPorosityGrid {
  const nx = Math.max(1, Math.floor(grid.nx));
  const ny = Math.max(1, Math.floor(grid.ny));
  const nz = Math.max(1, Math.floor(grid.nz));
  const dx = Math.max(1e-6, grid.dx);
  const dy = Math.max(1e-6, grid.dy);
  const dz = Math.max(1e-6, grid.dz);
  const units = grid.units ?? "FIELD";
  const toMeters = units === "FIELD" ? FT_TO_M : 1.0;
  const formulation: ShapeFactorFormulation = grid.formulation ?? "kazemi";

  const vCellGrid = dx * dy * dz;
  const vCellM3 = vCellGrid * toMeters * toMeters * toMeters;

  const totalCells = nx * ny * nz;
  const accums: CellAccumulator[] = Array.from({ length: totalCells }, () => ({
    fractureCount: 0,
    fractureVolumeM3: 0,
    permFxMd: 0,
    permFyMd: 0,
    permFzMd: 0,
    projAreaX: 0,
    projAreaY: 0,
    projAreaZ: 0,
  }));

  const cellIdx = (i: number, j: number, k: number): number => i + j * nx + k * nx * ny;

  let strikeSinSum = 0;
  let strikeCosSum = 0;
  let totalStrikeWeight = 0;

  for (const frac of fractures) {
    const strikeRad = frac.strikeDeg * DEG_TO_RAD;
    const dipRad = clamp(frac.dipDeg, 0, 90) * DEG_TO_RAD;
    const length = Math.max(1e-6, frac.length);
    const height = Math.max(1e-6, frac.height);
    const apertureM = Math.max(1e-6, frac.apertureMm * 1e-3);

    // Length-weighted circular mean for dominant strike
    strikeSinSum += length * Math.sin(strikeRad);
    strikeCosSum += length * Math.cos(strikeRad);
    totalStrikeWeight += length;

    const [nX, nY, nZ] = computeFractureNormal(frac.strikeDeg, frac.dipDeg);

    // Axis-aligned half-extents of the fracture rectangle in grid coordinates
    const uStrikeX = Math.sin(strikeRad);
    const uStrikeY = Math.cos(strikeRad);
    const uDipX = Math.cos(strikeRad) * Math.cos(dipRad);
    const uDipY = -Math.sin(strikeRad) * Math.cos(dipRad);
    const uDipZ = Math.sin(dipRad);

    const halfSpanX = 0.5 * (Math.abs(uStrikeX) * length + Math.abs(uDipX) * height);
    const halfSpanY = 0.5 * (Math.abs(uStrikeY) * length + Math.abs(uDipY) * height);
    const halfSpanZ = 0.5 * Math.abs(uDipZ) * height;

    const xOverlaps = computeCellOverlaps(frac.x, halfSpanX, dx, nx);
    const yOverlaps = computeCellOverlaps(frac.y, halfSpanY, dy, ny);
    const zOverlaps = computeCellOverlaps(frac.z, halfSpanZ, dz, nz);

    const totalAreaGrid = length * height;
    const kIntrinsicMd =
      frac.permeabilityMd !== undefined
        ? Math.max(0, frac.permeabilityMd)
        : ((apertureM * apertureM) / 12.0) * M2_TO_MD;

    for (const ox of xOverlaps) {
      for (const oy of yOverlaps) {
        for (const oz of zOverlaps) {
          const w = ox.frac * oy.frac * oz.frac;
          if (w <= 0) continue;

          const cell = accums[cellIdx(ox.idx, oy.idx, oz.idx)];
          if (!cell) continue;

          const areaCellGrid = w * totalAreaGrid;
          const areaCellM2 = areaCellGrid * toMeters * toMeters;
          const volFracM3 = areaCellM2 * apertureM;
          const phiCell = volFracM3 / vCellM3;

          // Oda crack tensor directional permeability: k_ii = phi_f * k_int * (1 - n_i^2)
          // Equivalent to b^3 / (12 * L_eff) * (1 - n_i^2) when k_int = b^2 / 12 and phi_f = b / L_eff
          const kEffMd = phiCell * kIntrinsicMd;
          cell.fractureCount += 1;
          cell.fractureVolumeM3 += volFracM3;
          cell.permFxMd += kEffMd * Math.max(0, 1.0 - nX * nX);
          cell.permFyMd += kEffMd * Math.max(0, 1.0 - nY * nY);
          cell.permFzMd += kEffMd * Math.max(0, 1.0 - nZ * nZ);

          // Projected area normal to each coordinate direction for spacing L_d = V_cell / sum(A * |n_d|)
          cell.projAreaX += areaCellGrid * Math.abs(nX);
          cell.projAreaY += areaCellGrid * Math.abs(nY);
          cell.projAreaZ += areaCellGrid * Math.abs(nZ);
        }
      }
    }
  }

  let dominantStrikeDeg = 0;
  if (totalStrikeWeight > 0) {
    const rawDeg = Math.atan2(strikeSinSum, strikeCosSum) / DEG_TO_RAD;
    dominantStrikeDeg = ((rawDeg % 360) + 360) % 360;
  }

  const minFloorPerm = grid.matrixPermMd !== undefined ? Math.max(0, grid.matrixPermMd * 0.0) : 0.0;
  const cells: UpscaledCellProperties[] = [];

  let sumPoro = 0;
  let sumPermX = 0;
  let sumPermY = 0;
  let sumPermZ = 0;
  let sumSigma = 0;

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const a = accums[cellIdx(i, j, k)]!;
        const fracturePoro = clamp(a.fractureVolumeM3 / vCellM3, 0, 1);

        const hasX = a.projAreaX > 1e-9;
        const hasY = a.projAreaY > 1e-9;
        const hasZ = a.projAreaZ > 1e-9;

        const spacingX = hasX ? vCellGrid / a.projAreaX : dx;
        const spacingY = hasY ? vCellGrid / a.projAreaY : dy;
        const spacingZ = hasZ ? vCellGrid / a.projAreaZ : dz;

        const sigma =
          a.fractureCount > 0 ? computeShapeFactor(spacingX, spacingY, spacingZ, formulation, hasX, hasY, hasZ) : 0.0;

        const permFxMd = Math.max(minFloorPerm, a.permFxMd);
        const permFyMd = Math.max(minFloorPerm, a.permFyMd);
        const permFzMd = Math.max(minFloorPerm, a.permFzMd);

        cells.push({
          i: i + 1,
          j: j + 1,
          k: k + 1,
          fractureCount: a.fractureCount,
          fracturePoro,
          permFxMd,
          permFyMd,
          permFzMd,
          sigma,
          spacingX,
          spacingY,
          spacingZ,
        });

        sumPoro += fracturePoro;
        sumPermX += permFxMd;
        sumPermY += permFyMd;
        sumPermZ += permFzMd;
        sumSigma += sigma;
      }
    }
  }

  const avgFracturePoro = sumPoro / totalCells;
  const avgPermFxMd = sumPermX / totalCells;
  const avgPermFyMd = sumPermY / totalCells;
  const avgPermFzMd = sumPermZ / totalCells;
  const avgSigma = sumSigma / totalCells;

  const avgSpacingX = cells.reduce((acc, c) => acc + c.spacingX, 0) / Math.max(1, cells.length);
  const avgSpacingY = cells.reduce((acc, c) => acc + c.spacingY, 0) / Math.max(1, cells.length);
  const avgSpacingZ = cells.reduce((acc, c) => acc + c.spacingZ, 0) / Math.max(1, cells.length);

  const poroVals = cells.map((c) => c.fracturePoro);
  const permXVals = cells.map((c) => c.permFxMd);
  const permYVals = cells.map((c) => c.permFyMd);
  const permZVals = cells.map((c) => c.permFzMd);

  const eclipseSnippet = [
    "DUALPORO",
    "",
    "SIGMA",
    `  ${avgSigma.toFixed(6)} /`,
    "",
    formatEclipseArray("PORO", poroVals, 6),
    "",
    formatEclipseArray("PERMX", permXVals, 3),
    "",
    formatEclipseArray("PERMY", permYVals, 3),
    "",
    formatEclipseArray("PERMZ", permZVals, 3),
  ].join("\n");

  const cmgSnippet = [
    "*DUALPOR",
    `*DIFRAC *CON ${avgSpacingX.toFixed(3)} ${avgSpacingY.toFixed(3)} ${avgSpacingZ.toFixed(3)}`,
    formatCmgProperty("*POR *FRACTURE", poroVals, 6),
    formatCmgProperty("*PERMI", permXVals, 3),
    formatCmgProperty("*PERMJ", permYVals, 3),
    formatCmgProperty("*PERMK", permZVals, 3),
  ].join("\n");

  return {
    nx,
    ny,
    nz,
    formulation,
    avgFracturePoro,
    avgPermFxMd,
    avgPermFyMd,
    avgPermFzMd,
    avgSigma,
    dominantStrikeDeg,
    cells,
    eclipseSnippet,
    cmgSnippet,
  };
}
