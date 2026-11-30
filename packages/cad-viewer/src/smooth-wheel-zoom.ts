// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Smooth, delta-proportional, frame-rate-independent mouse-wheel zoom helpers
 * for `CadViewer` (`OrbitControls` in `three-stdlib` applies a fixed un-damped
 * 5% step per wheel event regardless of `deltaY`, which feels choppy and slow
 * with discrete mouse wheels, especially on large PCB / CAD assemblies).
 */

/** Default log-distance sensitivity per normalized CSS pixel of wheel delta (~21% per 100px notch). */
export const DEFAULT_WHEEL_ZOOM_SENSITIVITY = 0.0024;

/** Maximum queued log-distance delta to prevent runaway zoom on rapid flicks. */
export const DEFAULT_MAX_PENDING_ZOOM_LOG = 3.5;

/** Exponential damping rate (s^-1); ~16 reaches 90% of target in ~140ms at 60Hz. */
export const DEFAULT_ZOOM_DAMPING_RATE = 16;

/** Convergence threshold below which remaining zoom delta snaps cleanly to zero. */
export const DEFAULT_ZOOM_EPSILON = 1e-4;

/**
 * Normalizes a browser `WheelEvent.deltaY` across `deltaMode` units (pixel,
 * line, page) and trackpad pinch (`ctrlKey`), clamping extreme single-event
 * spikes to avoid jarring teleports.
 */
export function normalizeWheelDeltaY(deltaY: number, deltaMode: number, ctrlKey = false): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  const modeScale = deltaMode === 1 ? 32 : deltaMode === 2 ? 400 : 1;
  let dy = deltaY * modeScale;
  if (ctrlKey) {
    dy *= 2.5;
  }
  return Math.max(-300, Math.min(300, dy));
}

/**
 * Accumulates a normalized wheel delta into the pending log-distance zoom
 * target, clamped to `[-maxPendingLog, maxPendingLog]`.
 */
export function accumulateWheelZoomLog(
  currentPendingLog: number,
  normalizedDeltaY: number,
  sensitivity = DEFAULT_WHEEL_ZOOM_SENSITIVITY,
  maxPendingLog = DEFAULT_MAX_PENDING_ZOOM_LOG,
): number {
  if (!Number.isFinite(normalizedDeltaY) || normalizedDeltaY === 0) {
    return currentPendingLog;
  }
  const next = currentPendingLog + normalizedDeltaY * sensitivity;
  return Math.max(-maxPendingLog, Math.min(maxPendingLog, next));
}

/**
 * Advances the damped zoom state by one render frame (`deltaSec` seconds)
 * using frame-rate-independent exponential decay.
 */
export function stepSmoothZoomLog(
  pendingLog: number,
  deltaSec: number,
  dampingRate = DEFAULT_ZOOM_DAMPING_RATE,
  epsilon = DEFAULT_ZOOM_EPSILON,
): { stepLog: number; remainingLog: number } {
  if (!Number.isFinite(pendingLog) || Math.abs(pendingLog) <= epsilon) {
    return { stepLog: 0, remainingLog: 0 };
  }
  const dt = Math.min(Math.max(Number.isFinite(deltaSec) ? deltaSec : 1 / 60, 1 / 240), 0.05);
  const alpha = 1 - Math.exp(-dampingRate * dt);
  let stepLog = pendingLog * alpha;
  let remainingLog = pendingLog - stepLog;
  if (Math.abs(remainingLog) <= epsilon) {
    stepLog = pendingLog;
    remainingLog = 0;
  }
  return { stepLog, remainingLog };
}

/**
 * Computes the next camera distance from the orbit target after applying a
 * log-distance zoom step, clamped to `[minDist, maxDist]`.
 */
export function computeZoomedDistance(currentDist: number, stepLog: number, minDist: number, maxDist: number): number {
  const safeMin = Math.max(1e-4, minDist);
  const safeMax = Math.max(safeMin, maxDist);
  const nextDist = currentDist * Math.exp(stepLog);
  return Math.max(safeMin, Math.min(safeMax, nextDist));
}
