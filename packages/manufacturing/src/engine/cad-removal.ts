// SPDX-License-Identifier: AGPL-3.0-or-later

/** Axis-aligned keepout volume representing a clamp, vise jaw, or fixture body. */
export interface FixtureKeepoutBox {
  id: string;
  minMm: [number, number, number];
  maxMm: [number, number, number];
}

/** Input specification for analytical swept-volume material removal and fixture clearance checking. */
export interface SweptRemovalInput {
  stockBoundingBoxMm: [number, number, number];
  toolDiameterMm: number;
  axialDepthMm: number;
  radialDepthMm: number;
  pathLengthMm: number;
  toolPathBoundsMm?: { minMm: [number, number, number]; maxMm: [number, number, number] } | undefined;
  fixtures?: readonly FixtureKeepoutBox[] | undefined;
}

/** Output of swept-volume removal and AABB fixture collision analysis. */
export interface SweptRemovalResult {
  removedVolumeMm3: number;
  remainingBoundingBoxMm: [number, number, number];
  collisions: readonly string[];
}

function aabbOverlaps(
  aMin: readonly [number, number, number],
  aMax: readonly [number, number, number],
  bMin: readonly [number, number, number],
  bMax: readonly [number, number, number],
): boolean {
  return (
    aMin[0] < bMax[0] &&
    aMax[0] > bMin[0] &&
    aMin[1] < bMax[1] &&
    aMax[1] > bMin[1] &&
    aMin[2] < bMax[2] &&
    aMax[2] > bMin[2]
  );
}

/**
 * Simulates swept-volume material removal over a stock bounding box and checks
 * the tool-radius-expanded swept path AABB against fixture keepout boxes.
 */
export function simulateSweptVolumeRemoval(input: SweptRemovalInput): SweptRemovalResult {
  const sx = Math.max(0, input.stockBoundingBoxMm[0]);
  const sy = Math.max(0, input.stockBoundingBoxMm[1]);
  const sz = Math.max(0, input.stockBoundingBoxMm[2]);
  const stockVolumeMm3 = sx * sy * sz;

  const axial = Math.max(0, input.axialDepthMm);
  const radial = Math.max(0, input.radialDepthMm);
  const pathLen = Math.max(0, input.pathLengthMm);
  const rawSweptMm3 = axial * radial * pathLen;
  const removedVolumeMm3 = Number(Math.min(stockVolumeMm3, rawSweptMm3).toFixed(4));

  const remainingVolumeMm3 = Math.max(0, stockVolumeMm3 - removedVolumeMm3);
  const remainingZ = stockVolumeMm3 > 0 ? Number((sz * (remainingVolumeMm3 / stockVolumeMm3)).toFixed(4)) : 0;
  const remainingBoundingBoxMm: [number, number, number] = [sx, sy, remainingZ];

  const toolRadiusMm = Math.max(0, input.toolDiameterMm) / 2;
  const baseBounds = input.toolPathBoundsMm ?? {
    minMm: [sx * 0.25, sy * 0.25, Math.max(0, sz - axial)] as [number, number, number],
    maxMm: [sx * 0.75, sy * 0.75, sz] as [number, number, number],
  };

  const sweptMin: [number, number, number] = [
    baseBounds.minMm[0] - toolRadiusMm,
    baseBounds.minMm[1] - toolRadiusMm,
    baseBounds.minMm[2],
  ];
  const sweptMax: [number, number, number] = [
    baseBounds.maxMm[0] + toolRadiusMm,
    baseBounds.maxMm[1] + toolRadiusMm,
    baseBounds.maxMm[2],
  ];

  const collisions: string[] = [];
  for (const fixture of input.fixtures ?? []) {
    if (aabbOverlaps(sweptMin, sweptMax, fixture.minMm, fixture.maxMm)) {
      collisions.push(`Fixture '${fixture.id}' interference`);
    }
  }

  return {
    removedVolumeMm3,
    remainingBoundingBoxMm,
    collisions,
  };
}
