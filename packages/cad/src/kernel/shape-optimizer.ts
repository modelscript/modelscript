// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Differentiable Shape & Clearance Optimization.
 *
 * Uses exact reverse-mode autodiff sensitivities `∇θ f` from `sdf_kernel.wasm`
 * to jointly optimize CAD parameters against surface fitting targets (`f(p) = 0`)
 * and keepout clearance constraints (`f(p) >= minClearance`) within parameter bounds,
 * then patches the source script losslessly.
 */

import { ParameterInversionEngine } from "../parameter-inversion.js";
import type { BidirectionalCadSession } from "./bidirectional-sync.js";
import type { Point3Tuple } from "./sdf-tape.js";

export interface SurfaceTargetConstraint {
  readonly point: Point3Tuple;
  readonly weight?: number | undefined;
}

export interface KeepoutClearanceConstraint {
  readonly point: Point3Tuple;
  readonly minClearance: number;
  readonly weight?: number | undefined;
}

export interface ShapeOptimizationSpec {
  readonly unlockedParams?: readonly string[] | undefined;
  readonly surfaceTargets?: readonly SurfaceTargetConstraint[] | undefined;
  readonly keepoutPoints?: readonly KeepoutClearanceConstraint[] | undefined;
  readonly parameterBounds?:
    Record<string, { readonly min?: number | undefined; readonly max?: number | undefined }> | undefined;
  readonly learningRate?: number | undefined;
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
}

export interface ShapeOptimizationResult {
  readonly converged: boolean;
  readonly iterations: number;
  readonly initialLoss: number;
  readonly finalLoss: number;
  readonly clearanceSatisfied: boolean;
  readonly initialParams: Record<string, number>;
  readonly optimizedParams: Record<string, number>;
  readonly updatedSource: string;
}

function clampBound(
  value: number,
  bounds?: { readonly min?: number | undefined; readonly max?: number | undefined },
): number {
  let out = value;
  if (bounds?.min !== undefined && out < bounds.min) out = bounds.min;
  if (bounds?.max !== undefined && out > bounds.max) out = bounds.max;
  return out;
}

function roundClean(v: number): number {
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Optimizes CAD parameters in a {@link BidirectionalCadSession} using exact SDF
 * parameter autodiff (`∇θ f`) and patches the source script losslessly.
 */
export function optimizeCadShape(
  session: BidirectionalCadSession,
  spec: ShapeOptimizationSpec,
): ShapeOptimizationResult {
  const { builder } = session;
  const root = session.getRootNode();
  const initialParams = session.getParams();
  const unlocked =
    spec.unlockedParams !== undefined
      ? spec.unlockedParams.filter((k) => k in initialParams)
      : Object.keys(initialParams);

  const surfaceTargets = spec.surfaceTargets ?? [];
  const keepoutPoints = spec.keepoutPoints ?? [];
  const maxIterations = spec.maxIterations ?? 80;
  const tolerance = spec.tolerance ?? 1e-12;
  const baseLr = spec.learningRate ?? 1.0;

  const evalLossAndGrad = (): { loss: number; grads: Record<string, number>; clearanceOk: boolean } => {
    let loss = 0;
    let clearanceOk = true;
    const grads: Record<string, number> = {};
    for (const k of unlocked) grads[k] = 0;

    for (const st of surfaceTargets) {
      const w = st.weight ?? 1.0;
      const ev = builder.evalGrad(root, st.point);
      loss += 0.5 * w * ev.distance * ev.distance;
      for (const k of unlocked) {
        grads[k] = (grads[k] ?? 0) + w * ev.distance * (ev.paramGrads[k] ?? 0);
      }
    }

    for (const kp of keepoutPoints) {
      const w = kp.weight ?? 2.0;
      const ev = builder.evalGrad(root, kp.point);
      const violation = kp.minClearance - ev.distance;
      if (violation > 1e-6) {
        clearanceOk = false;
      }
      if (violation > 0) {
        loss += 0.5 * w * violation * violation;
        for (const k of unlocked) {
          grads[k] = (grads[k] ?? 0) - w * violation * (ev.paramGrads[k] ?? 0);
        }
      }
    }

    return { loss, grads, clearanceOk };
  };

  const evalLossOnly = (): { loss: number; clearanceOk: boolean } => {
    let loss = 0;
    let clearanceOk = true;
    for (const st of surfaceTargets) {
      const w = st.weight ?? 1.0;
      const d = builder.eval(root, st.point);
      loss += 0.5 * w * d * d;
    }
    for (const kp of keepoutPoints) {
      const w = kp.weight ?? 2.0;
      const d = builder.eval(root, kp.point);
      const violation = kp.minClearance - d;
      if (violation > 1e-6) clearanceOk = false;
      if (violation > 0) loss += 0.5 * w * violation * violation;
    }
    return { loss, clearanceOk };
  };

  let state = evalLossAndGrad();
  const initialLoss = state.loss;
  let iterations = 0;

  while (iterations < maxIterations && state.loss > tolerance) {
    let gradSq = 0;
    for (const k of unlocked) {
      const g = state.grads[k] ?? 0;
      gradSq += g * g;
    }
    if (gradSq < 1e-18) break;

    const currentVals: Record<string, number> = {};
    for (const k of unlocked) currentVals[k] = builder.getParam(k);

    let stepScale = baseLr * Math.min(10.0, (2.0 * state.loss) / (gradSq + 1e-12));
    let accepted = false;

    for (let ls = 0; ls < 12; ls++) {
      let moved = false;
      for (const k of unlocked) {
        const nextVal = clampBound(
          (currentVals[k] ?? 0) - stepScale * (state.grads[k] ?? 0),
          spec.parameterBounds?.[k],
        );
        if (Math.abs(nextVal - (currentVals[k] ?? 0)) > 1e-12) moved = true;
        builder.setParam(k, nextVal);
      }
      if (!moved) break;
      const trial = evalLossOnly();
      if (trial.loss < state.loss || trial.loss <= tolerance) {
        accepted = true;
        break;
      }
      stepScale *= 0.5;
    }

    if (!accepted) {
      for (const k of unlocked) builder.setParam(k, currentVals[k] ?? 0);
      break;
    }

    iterations++;
    state = evalLossAndGrad();
  }

  const updates: Record<string, number> = {};
  for (const k of unlocked) {
    const clean = roundClean(builder.getParam(k));
    if (Math.abs(clean - (initialParams[k] ?? 0)) > 1e-9) {
      updates[k] = clean;
    }
  }

  if (Object.keys(updates).length > 0) {
    const patched = ParameterInversionEngine.patchMcadSource(session.getSource(), updates);
    session.loadSource(patched.updatedSource, true);
  }

  return {
    converged: state.loss <= tolerance && state.clearanceOk,
    iterations,
    initialLoss,
    finalLoss: state.loss,
    clearanceSatisfied: state.clearanceOk,
    initialParams,
    optimizedParams: session.getParams(),
    updatedSource: session.getSource(),
  };
}
