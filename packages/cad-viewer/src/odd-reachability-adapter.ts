// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ReachabilityTubeSegment } from "@modelscript/cad";

/**
 * Structural subset of `@modelscript/openscenario`'s `ReachabilityTubeStep`
 * used to project longitudinal/lateral ODD verification envelopes into 3D
 * `ReachabilityTubeOverlay` segments without introducing a cross-package cycle.
 */
export interface OddReachabilityTubeStepLike {
  time: number;
  egoX: [number, number];
  leadX: [number, number];
  egoSpeed: [number, number];
  gap: [number, number];
  rssMargin: [number, number];
  latFrictionMargin: [number, number];
}

export interface OddReachabilityAdapterOptions {
  lateralCenter?: number | undefined;
  laneHalfWidth?: number | undefined;
  height?: number | undefined;
  scale?: number | undefined;
}

/**
 * Converts ODD reachability tube intervals (`ReachabilityTubeStep[]`) into
 * 3D `ReachabilityTubeSegment[]` suitable for `ReachabilityTubeOverlay`.
 */
export function oddTubeToReachabilitySegments(
  tube: readonly OddReachabilityTubeStepLike[],
  options?: OddReachabilityAdapterOptions,
): ReachabilityTubeSegment[] {
  const lateralCenter = options?.lateralCenter ?? 0;
  const laneHalfWidth = options?.laneHalfWidth ?? 1.75;
  const height = options?.height ?? 0.5;
  const scale = options?.scale ?? 1;

  return tube.map((step) => ({
    time: step.time,
    center: [0.5 * (step.egoX[0] + step.egoX[1]) * scale, lateralCenter * scale, height * scale],
    radii: [
      Math.max(0.25, 0.5 * (step.egoX[1] - step.egoX[0]) * scale),
      laneHalfWidth * scale,
      Math.max(0.25, 0.25 * (step.egoSpeed[1] - step.egoSpeed[0]) * scale),
    ],
    robustness: Math.min(step.rssMargin[0], step.latFrictionMargin[0], step.gap[0]),
  }));
}
