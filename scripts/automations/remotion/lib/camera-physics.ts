// SPDX-License-Identifier: AGPL-3.0-or-later

import { spring } from "remotion";
import type { CameraKeyframe } from "../types.js";

export interface CameraTransform {
  scale: number;
  tx: number;
  ty: number;
}

/**
 * Clamps a 2D zoom/pan transform so the scaled video always covers `(vpWidth x vpHeight)`
 * without exposing empty borders.
 */
export function clampViewportTransform(
  scale: number,
  focusXNorm: number,
  focusYNorm: number,
  vpWidth: number,
  vpHeight: number,
): CameraTransform {
  const safeScale = Math.max(1, scale);
  const targetX = focusXNorm * vpWidth;
  const targetY = focusYNorm * vpHeight;
  const idealTx = vpWidth / 2 - targetX * safeScale;
  const idealTy = vpHeight / 2 - targetY * safeScale;
  const tx = Math.min(0, Math.max(vpWidth * (1 - safeScale), idealTx));
  const ty = Math.min(0, Math.max(vpHeight * (1 - safeScale), idealTy));
  return { scale: safeScale, tx, ty };
}

/**
 * Evaluates a smooth, velocity-preserving, critically-damped `spring()` 2D camera
 * trajectory across `(scale, focusX, focusY)` keyframes.
 */
export function evaluateSpringCamera(options: {
  keyframes: CameraKeyframe[];
  localFrame: number;
  fps: number;
  vpWidth: number;
  vpHeight: number;
  sourceWidth?: number;
  sourceHeight?: number;
}): CameraTransform {
  const { keyframes, localFrame, fps, vpWidth, vpHeight, sourceWidth = 1920, sourceHeight = 1080 } = options;
  const first = keyframes[0];
  if (!first) {
    return { scale: 1, tx: 0, ty: 0 };
  }

  let scale = first.scale;
  let focusX = first.focusX;
  let focusY = first.focusY;

  for (let i = 1; i < keyframes.length; i++) {
    const prev = keyframes[i - 1];
    const curr = keyframes[i];
    if (!prev || !curr || localFrame < curr.frame) {
      continue;
    }
    const progress = spring({
      frame: Math.max(0, localFrame - curr.frame),
      fps,
      config: {
        damping: 28,
        stiffness: 112,
        mass: 0.94,
      },
    });
    scale += (curr.scale - prev.scale) * progress;
    focusX += (curr.focusX - prev.focusX) * progress;
    focusY += (curr.focusY - prev.focusY) * progress;
  }

  const focusXNorm = Math.max(0, Math.min(1, focusX / Math.max(1, sourceWidth)));
  const focusYNorm = Math.max(0, Math.min(1, focusY / Math.max(1, sourceHeight)));
  return clampViewportTransform(scale, focusXNorm, focusYNorm, vpWidth, vpHeight);
}
