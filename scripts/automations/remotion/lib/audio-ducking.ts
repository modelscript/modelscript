// SPDX-License-Identifier: AGPL-3.0-or-later

import { interpolate } from "remotion";
import type { AudioClip, SpeechInterval } from "../types.js";

/**
 * Merges speech intervals separated by short intra-sentence pauses (`< minBreathFrames`)
 * so background music ducks smoothly across phrases and only swells gently during
 * genuine natural pauses (`>= minBreathFrames`).
 */
export function mergeSpeechRegions(intervals: SpeechInterval[], minBreathFrames: number): SpeechInterval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.startFrame - b.startFrame);
  const merged: SpeechInterval[] = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && item.startFrame - last.endFrame < minBreathFrames) {
      last.endFrame = Math.max(last.endFrame, item.endFrame);
    } else {
      merged.push({ startFrame: item.startFrame, endFrame: item.endFrame });
    }
  }
  return merged;
}

/**
 * Computes a click-free raised-cosine sidechain ducking volume at `absFrame`,
 * using a 200ms lookahead attack before speech begins and a 460ms release after speech ends.
 */
export function computeSmoothDuckedVolume(options: {
  localFrame: number;
  clipStartFrame: number;
  clipDurationFrames: number;
  baseVol: number;
  duckVol: number;
  mergedSpeech: SpeechInterval[];
  fps: number;
}): number {
  const { localFrame, clipStartFrame, clipDurationFrames, baseVol, duckVol, mergedSpeech, fps } = options;
  const absFrame = clipStartFrame + localFrame;

  const fadeIn = interpolate(localFrame, [0, Math.round(fps * 0.45)], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const fadeOut = interpolate(
    localFrame,
    [Math.max(0, clipDurationFrames - Math.round(fps * 0.65)), clipDurationFrames],
    [1, 0],
    {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    },
  );

  const attackFrames = Math.max(4, Math.round(fps * 0.2)); // 200ms lookahead attack
  const releaseFrames = Math.max(8, Math.round(fps * 0.46)); // 460ms smooth release

  let duckAmount = 0;
  for (const seg of mergedSpeech) {
    if (absFrame >= seg.startFrame && absFrame <= seg.endFrame) {
      duckAmount = 1;
      break;
    }
    if (absFrame >= seg.startFrame - attackFrames && absFrame < seg.startFrame) {
      const u = (absFrame - (seg.startFrame - attackFrames)) / attackFrames;
      const cosProgress = 0.5 - 0.5 * Math.cos(Math.PI * u);
      duckAmount = Math.max(duckAmount, cosProgress);
    } else if (absFrame > seg.endFrame && absFrame <= seg.endFrame + releaseFrames) {
      const u = (absFrame - seg.endFrame) / releaseFrames;
      const cosRelease = 0.5 + 0.5 * Math.cos(Math.PI * u);
      duckAmount = Math.max(duckAmount, cosRelease);
    }
  }

  const rawVol = baseVol - (baseVol - duckVol) * duckAmount;
  return rawVol * fadeIn * fadeOut;
}

/**
 * Builds merged speech intervals from explicit `speechIntervals` or fallback `a1` VO clips.
 */
export function buildSpeechEnvelopeRegions(
  speechIntervals: SpeechInterval[] | undefined,
  a1Clips: AudioClip[],
  fps: number,
): SpeechInterval[] {
  const source: SpeechInterval[] =
    speechIntervals && speechIntervals.length > 0
      ? speechIntervals
      : a1Clips.map((c) => ({ startFrame: c.startFrame, endFrame: c.endFrame }));
  return mergeSpeechRegions(source, Math.round(fps * 0.48));
}
