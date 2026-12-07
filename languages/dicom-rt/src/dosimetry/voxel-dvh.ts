// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dicom-rt — 3D Voxelized RTDOSE × RTSTRUCT DVH Engine.
 *
 * Rasterizes closed planar RTSTRUCT ROI contour slices onto 3D RTDOSE voxel grids
 * in patient LPS coordinates, performs trilinear dose sampling, and computes exact
 * cumulative Dose-Volume Histograms (DVHs) and clinical metrics.
 */

import type { DicomRtDocument, RtDoseBin, RtDoseGrid, RtRoiDvh, RtRoiStructure } from "../types.js";

/**
 * Sample a 3D {@link RtDoseGrid} at a patient LPS point `[x, y, z]` (mm) using
 * trilinear interpolation. Returns `null` if the point lies outside the dose grid.
 */
export function sampleDoseGridAtLps(grid: RtDoseGrid, pointLpsMm: readonly [number, number, number]): number | null {
  const [px, py, pz] = pointLpsMm;
  const [ox, oy, oz] = grid.imagePositionPatientMm;
  const dx = px - ox;
  const dy = py - oy;
  const dz = pz - oz;

  const [rx, ry, rz, cx, cy, cz] = grid.imageOrientationPatient;
  // Row direction corresponds to column index progression (IOP[0..2]), column direction to row index progression (IOP[3..5])
  const uDot = dx * rx + dy * ry + dz * rz;
  const vDot = dx * cx + dy * cy + dz * cz;
  const colF = uDot / (grid.pixelSpacingMm[1] || 1);
  const rowF = vDot / (grid.pixelSpacingMm[0] || 1);

  if (colF < -0.5 || colF > grid.columns - 0.5 || rowF < -0.5 || rowF > grid.rows - 0.5) {
    return null;
  }

  // Slice normal n = r x c
  const nx = ry * cz - rz * cy;
  const ny = rz * cx - rx * cz;
  const nz = rx * cy - ry * cx;
  const zOffset = dx * nx + dy * ny + dz * nz;

  const offsets = grid.gridFrameOffsetVectorMm;
  let frameF = 0;
  if (grid.numberOfFrames > 1 && offsets.length >= 2) {
    const first = offsets[0]!;
    const last = offsets[grid.numberOfFrames - 1]!;
    const ascending = last >= first;
    if (
      (ascending && (zOffset < first - 1e-3 || zOffset > last + 1e-3)) ||
      (!ascending && (zOffset > first + 1e-3 || zOffset < last - 1e-3))
    ) {
      return null;
    }
    let found = false;
    for (let f = 0; f < grid.numberOfFrames - 1; f++) {
      const z0 = offsets[f]!;
      const z1 = offsets[f + 1]!;
      if (
        (ascending && zOffset >= z0 - 1e-6 && zOffset <= z1 + 1e-6) ||
        (!ascending && zOffset <= z0 + 1e-6 && zOffset >= z1 - 1e-6)
      ) {
        const span = z1 - z0;
        frameF = Math.abs(span) > 1e-9 ? f + (zOffset - z0) / span : f;
        found = true;
        break;
      }
    }
    if (!found) return null;
  } else if (Math.abs(zOffset - (offsets[0] ?? 0)) > 1.5) {
    return null;
  }

  const c0 = Math.max(0, Math.min(grid.columns - 1, Math.floor(colF)));
  const r0 = Math.max(0, Math.min(grid.rows - 1, Math.floor(rowF)));
  const f0 = Math.max(0, Math.min(grid.numberOfFrames - 1, Math.floor(frameF)));
  const c1 = Math.min(grid.columns - 1, c0 + 1);
  const r1 = Math.min(grid.rows - 1, r0 + 1);
  const f1 = Math.min(grid.numberOfFrames - 1, f0 + 1);

  const tc = Math.max(0, Math.min(1, colF - c0));
  const tr = Math.max(0, Math.min(1, rowF - r0));
  const tf = Math.max(0, Math.min(1, frameF - f0));

  const at = (f: number, r: number, c: number) =>
    grid.valuesGy[f * grid.rows * grid.columns + r * grid.columns + c] ?? 0;

  const v000 = at(f0, r0, c0);
  const v100 = at(f0, r0, c1);
  const v010 = at(f0, r1, c0);
  const v110 = at(f0, r1, c1);
  const v001 = at(f1, r0, c0);
  const v101 = at(f1, r0, c1);
  const v011 = at(f1, r1, c0);
  const v111 = at(f1, r1, c1);

  const v00 = v000 * (1 - tc) + v100 * tc;
  const v10 = v010 * (1 - tc) + v110 * tc;
  const v01 = v001 * (1 - tc) + v101 * tc;
  const v11 = v011 * (1 - tc) + v111 * tc;

  const v0 = v00 * (1 - tr) + v10 * tr;
  const v1 = v01 * (1 - tr) + v11 * tr;
  return v0 * (1 - tf) + v1 * tf;
}

/** Ray-casting 2D point-in-polygon check in the slice `(x, y)` plane. */
export function pointInPolygon2D(px: number, py: number, polygon: readonly [number, number, number][]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i]![0];
    const yi = polygon[i]![1];
    const xj = polygon[j]![0];
    const yj = polygon[j]![1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

/**
 * Compute an exact cumulative DVH for `roi` by rasterizing its closed planar contours
 * against the 3D `RTDOSE` grid in patient LPS coordinates.
 */
export function computeVoxelizedDvhForRoi(
  roi: RtRoiStructure,
  grid: RtDoseGrid,
  options?: { readonly numBins?: number | undefined; readonly maxDoseGy?: number | undefined },
): RtRoiDvh {
  const closedSlices = roi.contours.filter((c) => c.geometricType === "CLOSED_PLANAR" && c.points.length >= 3);
  if (closedSlices.length === 0) {
    return {
      roiNumber: roi.roiNumber,
      roiName: roi.name,
      d98Gy: 0,
      d95Gy: 0,
      d50Gy: 0,
      d2Gy: 0,
      meanDoseGy: 0,
      maxDoseGy: 0,
      minDoseGy: 0,
      v20GyPercent: 0,
      bins: [],
    };
  }

  const zs = Array.from(new Set(closedSlices.map((s) => s.z))).sort((a, b) => a - b);
  let halfSliceTolMm = 2.5;
  if (zs.length >= 2) {
    let totalDz = 0;
    for (let i = 1; i < zs.length; i++) totalDz += Math.abs(zs[i]! - zs[i - 1]!);
    halfSliceTolMm = Math.max(0.5, totalDz / (zs.length - 1) / 2);
  }

  const [ox, oy, oz] = grid.imagePositionPatientMm;
  const [rx, ry, rz, cx, cy, cz] = grid.imageOrientationPatient;
  const nx = ry * cz - rz * cy;
  const ny = rz * cx - rx * cz;
  const nz = rx * cy - ry * cx;
  const rowSp = grid.pixelSpacingMm[0] || 1;
  const colSp = grid.pixelSpacingMm[1] || 1;

  const sampledDoses: number[] = [];

  for (let f = 0; f < grid.numberOfFrames; f++) {
    const zOff = grid.gridFrameOffsetVectorMm[f] ?? 0;
    const frameOriginZ = oz + zOff * nz;
    // Gather contour slices matching this dose plane
    const matchingSlices = closedSlices.filter((s) => Math.abs(s.z - frameOriginZ) <= halfSliceTolMm);
    if (matchingSlices.length === 0) continue;

    for (let r = 0; r < grid.rows; r++) {
      for (let c = 0; c < grid.columns; c++) {
        const vx = ox + c * colSp * rx + r * rowSp * cx + zOff * nx;
        const vy = oy + c * colSp * ry + r * rowSp * cy + zOff * ny;
        // Odd-even rule across multiple contour loops on same slice
        let inside = false;
        for (const sl of matchingSlices) {
          if (pointInPolygon2D(vx, vy, sl.points)) {
            inside = !inside;
          }
        }
        if (inside) {
          const dose = grid.valuesGy[f * grid.rows * grid.columns + r * grid.columns + c] ?? 0;
          sampledDoses.push(dose);
        }
      }
    }
  }

  if (sampledDoses.length === 0) {
    return {
      roiNumber: roi.roiNumber,
      roiName: roi.name,
      d98Gy: 0,
      d95Gy: 0,
      d50Gy: 0,
      d2Gy: 0,
      meanDoseGy: 0,
      maxDoseGy: 0,
      minDoseGy: 0,
      v20GyPercent: 0,
      bins: [],
    };
  }

  sampledDoses.sort((a, b) => a - b);
  const n = sampledDoses.length;
  const minDoseGy = round4(sampledDoses[0]!);
  const maxDoseGy = round4(sampledDoses[n - 1]!);
  let sum = 0;
  let countGe20 = 0;
  for (const d of sampledDoses) {
    sum += d;
    if (d >= 20.0) countGe20++;
  }
  const meanDoseGy = round4(sum / n);
  const v20GyPercent = round4((countGe20 / n) * 100);

  // Cumulative DVH bins
  const numBins = Math.max(10, options?.numBins ?? 50);
  const ceiling = Math.max(maxDoseGy, options?.maxDoseGy ?? maxDoseGy, 1e-3);
  const bins: RtDoseBin[] = [];
  for (let b = 0; b <= numBins; b++) {
    const threshold = (b / numBins) * ceiling;
    let countGe = 0;
    for (const d of sampledDoses) {
      if (d + 1e-9 >= threshold) countGe++;
    }
    bins.push({
      doseGy: round4(threshold),
      volumePercent: round4((countGe / n) * 100),
    });
  }

  const quantileAtVolume = (volPct: number): number => {
    const rank = Math.max(0, Math.min(n - 1, Math.floor(((100 - volPct) / 100) * (n - 1))));
    return round4(sampledDoses[rank]!);
  };

  return {
    roiNumber: roi.roiNumber,
    roiName: roi.name,
    d98Gy: quantileAtVolume(98),
    d95Gy: quantileAtVolume(95),
    d50Gy: quantileAtVolume(50),
    d2Gy: quantileAtVolume(2),
    meanDoseGy,
    maxDoseGy,
    minDoseGy,
    v20GyPercent,
    bins,
  };
}

/**
 * Compute voxelized cumulative DVHs for all {@link RtRoiStructure} entries in `doc`
 * using `doc.doseGrid`. Returns `[]` if `doc.doseGrid` is absent.
 */
export function computeAllVoxelizedDvhs(
  doc: DicomRtDocument,
  options?: { readonly numBins?: number | undefined },
): RtRoiDvh[] {
  if (!doc.doseGrid) return [];
  return doc.structures.map((roi) => computeVoxelizedDvhForRoi(roi, doc.doseGrid!, options));
}
