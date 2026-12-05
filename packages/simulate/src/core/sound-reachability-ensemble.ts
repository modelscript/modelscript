// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileArenaToDae, DaeIntervalEvaluator } from "@modelscript/formal";
import {
  DaeFlowpipeSolver,
  Interval,
  type DAEBuilder,
  type DaeFlowpipeRequirement,
  type DaeFlowpipeStep,
} from "@modelscript/runtime";
import { createFlowpipeCleanArena } from "../verification/unified-verifier.js";
import type { ArenaSimulationResult } from "./arena-sim-types.js";
import { reduceTrajectoriesToEnsemble } from "./ensemble-reduce.js";
import type {
  Ensemble3DTube,
  EnsembleBreach,
  EnsembleConfig,
  EnsembleResult,
  EnsembleVerificationMethod,
  EnsembleVerificationStatus,
  GhostPoseSample,
  ShadedBand,
} from "./ensemble-types.js";
import { simulateArenaAsync, type ArenaSimulateOptions } from "./simulate-arena.js";

function projectTubeAtTime(
  steps: DaeFlowpipeStep[],
  t: number,
  isState: boolean,
  slot: number,
): [number, number] | null {
  if (steps.length === 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  let found = false;
  for (let i = 0; i < steps.length; i++) {
    const cur = steps[i]!;
    const prevT = i > 0 ? steps[i - 1]!.time : cur.time;
    const nextT = i + 1 < steps.length ? steps[i + 1]!.time : cur.time;
    if (t >= prevT - 1e-9 && t <= Math.max(cur.time, nextT) + 1e-9) {
      const iv = isState ? cur.xTubes[slot] : cur.zTubes[slot];
      if (iv && Number.isFinite(iv.lo) && Number.isFinite(iv.hi)) {
        if (iv.lo < lo) lo = iv.lo;
        if (iv.hi > hi) hi = iv.hi;
        found = true;
      }
      if (i > 0 && t <= cur.time + 1e-9) break;
    }
  }
  if (!found) {
    // Clamp to nearest step endpoint
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < steps.length; i++) {
      const d = Math.abs(steps[i]!.time - t);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const iv = isState ? steps[bestIdx]!.xTubes[slot] : steps[bestIdx]!.zTubes[slot];
    if (!iv || !Number.isFinite(iv.lo) || !Number.isFinite(iv.hi)) return null;
    return [iv.lo, iv.hi];
  }
  return [lo, hi];
}

function buildFalsificationPoints(arena: DAEBuilder, config: EnsembleConfig): Record<string, number>[] {
  const params = config.parameters;
  if (params.length === 0) return [{}];
  const bounds = params.map((p) => {
    const vIdx = arena.getVarIdxByName(p.name);
    const fallback = vIdx >= 0 && Number.isFinite(arena.getVarStartValue(vIdx)) ? arena.getVarStartValue(vIdx) : 0;
    const c = p.center ?? p.nominal ?? p.start ?? fallback;
    const r = Math.abs(
      p.radius ??
        (p.max !== undefined && p.min !== undefined ? 0.5 * (p.max - p.min) : Math.max(1e-3, Math.abs(c) * 0.1)),
    );
    return { name: p.name, c, lo: c - r, hi: c + r };
  });

  const out: Record<string, number>[] = [];
  const seen = new Set<string>();
  const pushUnique = (rec: Record<string, number>) => {
    const key = bounds.map((b) => `${b.name}=${rec[b.name]}`).join("|");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(rec);
  };
  const center: Record<string, number> = {};
  for (const b of bounds) center[b.name] = b.c;
  pushUnique(center);
  for (const b of bounds) {
    pushUnique({ ...center, [b.name]: b.lo });
    pushUnique({ ...center, [b.name]: b.hi });
  }
  if (bounds.length <= 4) {
    const nVerts = 1 << bounds.length;
    for (let mask = 0; mask < nVerts; mask++) {
      const rec: Record<string, number> = {};
      for (let j = 0; j < bounds.length; j++) {
        rec[bounds[j]!.name] = (mask & (1 << j)) !== 0 ? bounds[j]!.hi : bounds[j]!.lo;
      }
      pushUnique(rec);
    }
  }
  return out;
}

/**
 * Sound set-based formal verification runner for `EnsembleConfig.mode === "reachability"`.
 *
 * Uses validated interval/zonotope DAE flowpipe propagation (`compileArenaToDae` with Filippov
 * relaxation for `if` equations, uncertain `parameterBounds`, and optional external FFI contracts)
 * in a single set-valued pass (`numSamples: 1`). Never emits a false `proven` verdict: when the
 * system cannot be certified or the enclosure blows up/crosses a requirement, reports
 * `inconclusive` (or `violated` when boundary falsification finds a concrete counterexample).
 */
export async function runSoundReachabilityEnsemble(
  arena: DAEBuilder,
  config: EnsembleConfig,
  simOpts: ArenaSimulateOptions,
  nominalResult: ArenaSimulationResult,
  nominalFlat: Float64Array,
  startTime: number,
  stopTime: number,
  dt: number,
  tStart: number,
): Promise<EnsembleResult> {
  const times = nominalResult.t;
  const states = nominalResult.states;
  const numSteps = times.length;
  const numStates = states.length;

  const nominal: Record<string, number[]> = {};
  for (let s = 0; s < numStates; s++) {
    const col = new Array<number>(numSteps);
    for (let i = 0; i < numSteps; i++) {
      col[i] = nominalFlat[i * numStates + s] ?? 0;
    }
    nominal[states[s]!] = col;
  }

  // 1. Build parameter bounds map for uncertain parameters/inputs/initial states
  const parameterBounds = new Map<string, Interval>();
  for (const p of config.parameters) {
    const vIdx = arena.getVarIdxByName(p.name);
    const baseOverride = simOpts.parameterOverrides?.get(p.name);
    const rawStart = vIdx >= 0 && Number.isFinite(arena.getVarStartValue(vIdx)) ? arena.getVarStartValue(vIdx) : 0;
    const c = p.center ?? baseOverride ?? p.nominal ?? p.start ?? rawStart;
    const r = Math.abs(
      p.radius ??
        (p.max !== undefined && p.min !== undefined ? 0.5 * (p.max - p.min) : Math.max(1e-3, Math.abs(c) * 0.1)),
    );
    parameterBounds.set(p.name, new Interval(c - r, c + r));
  }
  if (simOpts.parameterOverrides) {
    for (const [k, v] of simOpts.parameterOverrides) {
      if (!parameterBounds.has(k) && Number.isFinite(v)) {
        parameterBounds.set(k, new Interval(v, v));
      }
    }
  }

  // 2. Compile clean arena into validated DAE (scalarizes arrays/for, relaxes if/when via Filippov)
  let compileFailureReason: string | undefined;
  let verificationStatus: EnsembleVerificationStatus | undefined;
  let method: EnsembleVerificationMethod = "zonotope-dae";

  const cleanArena = createFlowpipeCleanArena(arena, { preserveIfEquations: true });
  const compiledRes = compileArenaToDae(cleanArena, {
    isolateImplicitDer: true,
    enablePantelides: true,
    parameterBounds,
    hybridRelaxation: config.setMethod === "interval" ? "filippov" : "guard-split",
    externalCall: simOpts.externalCall,
  });

  const bands: Record<string, ShadedBand[]> = {};
  const breaches: EnsembleBreach[] = [];
  let ghostPoseSamples: GhostPoseSample[] | undefined;
  let tubes3D: Ensemble3DTube[] | undefined;

  let flowpipeSucceeded = false;
  if (!compiledRes.ok && "reason" in compiledRes) {
    compileFailureReason = compiledRes.reason;
  } else if (compiledRes.ok && compiledRes.compiled.stateNames.length === 0) {
    compileFailureReason = "No continuous state derivatives found for flowpipe propagation.";
  } else if (compiledRes.ok) {
    const { dae, stateNames, algebraicNames, hybridRelaxationUsed } = compiledRes.compiled;
    method = hybridRelaxationUsed ? "filippov-dae" : config.setMethod === "interval" ? "interval-dae" : "zonotope-dae";

    const evaluator = new DaeIntervalEvaluator(cleanArena);
    const nomIdxMap = new Map<string, number>();
    for (let s = 0; s < numStates; s++) nomIdxMap.set(states[s]!, s);

    const initialX: Interval[] = [];
    const nominalX: number[] = [];
    for (let s = 0; s < stateNames.length; s++) {
      const sName = stateNames[s]!;
      const explicitIv = parameterBounds.get(sName);
      if (explicitIv) {
        initialX.push(new Interval(explicitIv.lo, explicitIv.hi));
        nominalX.push(0.5 * (explicitIv.lo + explicitIv.hi));
        continue;
      }
      const nomSlot = nomIdxMap.get(sName);
      const nomVal = nomSlot !== undefined ? nominalFlat[nomSlot] : undefined;
      const vIdx = cleanArena.getVarIdxByName(sName);
      const startVal =
        nomVal !== undefined && Number.isFinite(nomVal)
          ? nomVal
          : vIdx >= 0 && Number.isFinite(cleanArena.getVarStartValue(vIdx))
            ? cleanArena.getVarStartValue(vIdx)
            : 0;
      initialX.push(new Interval(startVal, startVal));
      nominalX.push(startVal);
    }

    const initialZ: Interval[] = [];
    const nominalZ: number[] = [];
    for (let a = 0; a < algebraicNames.length; a++) {
      const aName = algebraicNames[a]!;
      const explicitIv = parameterBounds.get(aName);
      if (explicitIv) {
        initialZ.push(new Interval(explicitIv.lo, explicitIv.hi));
        nominalZ.push(0.5 * (explicitIv.lo + explicitIv.hi));
        continue;
      }
      const nomSlot = nomIdxMap.get(aName);
      const nomVal = nomSlot !== undefined ? nominalFlat[nomSlot] : undefined;
      const vIdx = cleanArena.getVarIdxByName(aName);
      const b = vIdx >= 0 ? evaluator.getVarBound(vIdx) : null;
      if (nomVal !== undefined && Number.isFinite(nomVal)) {
        const pad = Math.max(0.25, Math.abs(nomVal) * 0.25);
        initialZ.push(new Interval(nomVal - pad, nomVal + pad));
        nominalZ.push(nomVal);
      } else if (b && !b.isBottom() && !b.isTop() && Number.isFinite(b.low) && Number.isFinite(b.high)) {
        initialZ.push(new Interval(b.low, b.high));
        nominalZ.push(0.5 * (b.low + b.high));
      } else {
        initialZ.push(new Interval(-5, 5));
        nominalZ.push(0);
      }
    }

    const stateSlotMap = new Map(stateNames.map((n, idx) => [n, idx]));
    const algSlotMap = new Map(algebraicNames.map((n, idx) => [n, idx]));
    const reqs: DaeFlowpipeRequirement[] = [];
    for (const req of config.requirements ?? []) {
      const sx = stateSlotMap.get(req.variable);
      if (sx !== undefined) {
        reqs.push({ variable: "x", index: sx, operator: req.direction === "max" ? "<=" : ">=", limitValue: req.limit });
        continue;
      }
      const az = algSlotMap.get(req.variable);
      if (az !== undefined) {
        reqs.push({ variable: "z", index: az, operator: req.direction === "max" ? "<=" : ">=", limitValue: req.limit });
      }
    }

    const flowpipeDt = Math.min(Math.max(1e-4, dt), Math.max(1e-3, (stopTime - startTime) / 40));
    const daeRes = DaeFlowpipeSolver.solve({
      dae,
      initialX,
      initialZ,
      nominalX,
      nominalZ,
      tSpan: [startTime, stopTime],
      dt: flowpipeDt,
      order: 4,
      requirements: reqs,
    });

    const reachedEnd =
      daeRes.steps.length > 0 && daeRes.steps[daeRes.steps.length - 1]!.time >= stopTime - Math.max(1e-6, flowpipeDt);

    if (reachedEnd) {
      flowpipeSucceeded = true;
      const loByVar: Record<string, number[]> = {};
      const hiByVar: Record<string, number[]> = {};
      let allEnclosuresFinite = true;

      for (let s = 0; s < numStates; s++) {
        const varName = states[s]!;
        const xSlot = stateSlotMap.get(varName);
        const zSlot = algSlotMap.get(varName);
        const loArr = new Array<number>(numSteps);
        const hiArr = new Array<number>(numSteps);
        const coreLo = new Array<number>(numSteps);
        const coreHi = new Array<number>(numSteps);
        for (let i = 0; i < numSteps; i++) {
          const nom = nominal[varName]![i]!;
          let pair: [number, number] | null = null;
          if (xSlot !== undefined) {
            pair = projectTubeAtTime(daeRes.steps, times[i]!, true, xSlot);
          } else if (zSlot !== undefined) {
            pair = projectTubeAtTime(daeRes.steps, times[i]!, false, zSlot);
          }
          if (!pair || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1])) {
            if (xSlot !== undefined || zSlot !== undefined) allEnclosuresFinite = false;
            loArr[i] = nom;
            hiArr[i] = nom;
          } else {
            // Ensure nominal stays inside plotted band cleanly
            loArr[i] = Math.min(pair[0], nom);
            hiArr[i] = Math.max(pair[1], nom);
          }
          coreLo[i] = nom + 0.55 * (loArr[i]! - nom);
          coreHi[i] = nom + 0.55 * (hiArr[i]! - nom);
        }
        loByVar[varName] = loArr;
        hiByVar[varName] = hiArr;
        bands[varName] = [
          {
            id: `${varName}:guaranteed-outer`,
            label:
              method === "filippov-dae"
                ? "Filippov Zonotope Flowpipe (Float-Sound)"
                : method === "interval-dae"
                  ? "Interval Flowpipe (Float-Sound)"
                  : "Zonotope Flowpipe (Float-Sound)",
            semantics: allEnclosuresFinite ? "guaranteed" : "envelope",
            lo: loArr,
            hi: hiArr,
            opacity: 0.18,
            strokeStyle: "solid",
            hatch: true,
          },
          {
            id: `${varName}:guaranteed-core`,
            label: "Zonotope Core",
            semantics: allEnclosuresFinite ? "guaranteed" : "envelope",
            lo: coreLo,
            hi: coreHi,
            opacity: 0.24,
            strokeStyle: "dashed",
            hatch: false,
          },
        ];
      }

      // Check requirement crossing against guaranteed enclosure
      for (const req of config.requirements ?? []) {
        const loArr = loByVar[req.variable];
        const hiArr = hiByVar[req.variable];
        if (!loArr || !hiArr) continue;
        let worstMargin = Infinity;
        let worstIdx = -1;
        let worstVal = 0;
        for (let i = 0; i < numSteps; i++) {
          const val = req.direction === "max" ? hiArr[i]! : loArr[i]!;
          const rho = req.direction === "max" ? req.limit - val : val - req.limit;
          if (rho < worstMargin) {
            worstMargin = rho;
            worstIdx = i;
            worstVal = val;
          }
        }
        if (worstMargin < 0 && worstIdx >= 0) {
          breaches.push({
            variable: req.variable,
            time: times[worstIdx]!,
            stepIndex: worstIdx,
            value: worstVal,
            limit: req.limit,
            direction: req.direction,
            worstParams: {},
          });
        }
      }

      // Build 3D zonotope tubes directly from flowpipe bounds
      if (config.trackedFrames3D && config.trackedFrames3D.length > 0) {
        tubes3D = [];
        for (const frame of config.trackedFrames3D) {
          if (!loByVar[frame.xVar] || !loByVar[frame.yVar] || !loByVar[frame.zVar]) continue;
          const centers = new Array<number>(numSteps * 3);
          const radii = new Array<number>(numSteps * 3);
          const innerRadii = new Array<number>(numSteps * 3);
          const robustness = new Array<number>(numSteps).fill(1);
          const breachIndices: number[] = [];

          for (let i = 0; i < numSteps; i++) {
            const lx = loByVar[frame.xVar]![i]!;
            const hx = hiByVar[frame.xVar]![i]!;
            const ly = loByVar[frame.yVar]![i]!;
            const hy = hiByVar[frame.yVar]![i]!;
            const lz = loByVar[frame.zVar]![i]!;
            const hz = hiByVar[frame.zVar]![i]!;
            centers[i * 3] = 0.5 * (lx + hx);
            centers[i * 3 + 1] = 0.5 * (ly + hy);
            centers[i * 3 + 2] = 0.5 * (lz + hz);
            const rx = Math.max(1e-4, 0.5 * (hx - lx));
            const ry = Math.max(1e-4, 0.5 * (hy - ly));
            const rz = Math.max(1e-4, 0.5 * (hz - lz));
            radii[i * 3] = rx;
            radii[i * 3 + 1] = ry;
            radii[i * 3 + 2] = rz;
            innerRadii[i * 3] = Math.max(1e-4, 0.55 * rx);
            innerRadii[i * 3 + 1] = Math.max(1e-4, 0.55 * ry);
            innerRadii[i * 3 + 2] = Math.max(1e-4, 0.55 * rz);

            let stepRho = 1;
            if (config.requirements && config.requirements.length > 0) {
              stepRho = Infinity;
              for (const req of config.requirements) {
                const loA = loByVar[req.variable];
                const hiA = hiByVar[req.variable];
                if (!loA || !hiA) continue;
                const rho = req.direction === "max" ? req.limit - hiA[i]! : loA[i]! - req.limit;
                if (rho < stepRho) stepRho = rho;
              }
              if (!Number.isFinite(stepRho)) stepRho = 1;
            }
            robustness[i] = stepRho;
            if (stepRho < 0) breachIndices.push(i);
          }

          tubes3D.push({
            frameId: frame.id,
            bodyName: frame.bodyName,
            mode: "zonotope-tube",
            times: [...times],
            centers,
            radii,
            innerRadii,
            robustness,
            ...(breachIndices.length > 0 ? { breachIndices } : {}),
          });
        }
      }

      if (daeRes.verdict.kind === "proven" && allEnclosuresFinite && breaches.length === 0) {
        verificationStatus = {
          verdict: "proven",
          method,
          certified: true,
        };
      } else {
        verificationStatus = {
          verdict: "inconclusive",
          method,
          certified: false,
          reason:
            (daeRes.verdict.kind === "unknown" ? (daeRes.verdict.detail ?? daeRes.verdict.reason) : undefined) ??
            (breaches.length > 0
              ? `Guaranteed flowpipe outer enclosure crossed ${breaches[0]!.variable} safety limit; checking counterexamples.`
              : "Validated enclosure became non-finite or incomplete."),
        };
      }
    } else {
      compileFailureReason =
        daeRes.verdict.kind === "unknown" ? (daeRes.verdict.detail ?? daeRes.verdict.reason) : daeRes.summary;
    }
  }

  // 3. Fail-closed falsification pass when flowpipe did not prove safety (either uncompilable or crossing limit)
  if (!verificationStatus || verificationStatus.verdict !== "proven") {
    const probes = buildFalsificationPoints(arena, config);
    const stepStride = numSteps * numStates;
    const probeTraj = new Float64Array(probes.length * stepStride);

    for (let b = 0; b < probes.length; b++) {
      const overrides = new Map<string, number>(simOpts.parameterOverrides ?? []);
      for (const [k, v] of Object.entries(probes[b]!)) overrides.set(k, v);
      const res = await simulateArenaAsync(arena, {
        ...simOpts,
        startTime,
        stopTime,
        step: dt,
        parameterOverrides: overrides,
      });
      const copySteps = Math.min(numSteps, res.y.length);
      for (let i = 0; i < copySteps; i++) {
        const row = res.y[i]!;
        for (let s = 0; s < numStates; s++) probeTraj[b * stepStride + i * numStates + s] = row[s] ?? 0;
      }
      for (let i = copySteps; i < numSteps; i++) {
        const prev = res.y[Math.max(0, copySteps - 1)] ?? [];
        for (let s = 0; s < numStates; s++) probeTraj[b * stepStride + i * numStates + s] = prev[s] ?? 0;
      }
    }

    const probeReduced = reduceTrajectoriesToEnsemble({
      times,
      states,
      trajectories: probeTraj,
      numSamples: probes.length,
      paramSamples: probes,
      config: { ...config, mode: "deterministic" },
      backend: "cpu",
      elapsedMs: performance.now() - tStart,
      nominalTrajectory: nominalFlat,
    });

    const concreteBreaches = probeReduced.breaches ?? [];
    if (concreteBreaches.length > 0) {
      verificationStatus = {
        verdict: "violated",
        method: flowpipeSucceeded ? method : "falsification",
        certified: false,
        reason: `Concrete counterexample breached '${concreteBreaches[0]!.variable}' at t=${concreteBreaches[0]!.time.toFixed(3)}s.`,
      };
      ghostPoseSamples = probeReduced.ghostPoseSamples;
      if (!flowpipeSucceeded) {
        return {
          ...probeReduced,
          mode: "reachability",
          verificationStatus,
        };
      }
      return {
        mode: "reachability",
        backend: "cpu",
        elapsedMs: performance.now() - tStart,
        numSamples: 1,
        t: [...times],
        states: [...states],
        nominal,
        bands,
        breaches: concreteBreaches,
        ...(tubes3D ? { tubes3D } : {}),
        ...(ghostPoseSamples ? { ghostPoseSamples } : {}),
        verificationStatus,
      };
    }

    if (!flowpipeSucceeded) {
      // Never emit "guaranteed" bands if flowpipe compilation/solve failed: downgrade bands to "envelope"
      for (const varName of states) {
        const envBands = probeReduced.bands[varName] ?? [];
        for (const b of envBands) {
          b.label = "Observed Boundary Envelope (Unverified)";
          b.semantics = "envelope";
        }
      }
      return {
        ...probeReduced,
        mode: "reachability",
        verificationStatus: {
          verdict: "inconclusive",
          method: "falsification",
          certified: false,
          reason: compileFailureReason ?? "Continuous flowpipe compilation failed; cannot issue a formal proof.",
        },
      };
    }
  }

  return {
    mode: "reachability",
    backend: "cpu",
    elapsedMs: performance.now() - tStart,
    numSamples: 1,
    t: [...times],
    states: [...states],
    nominal,
    bands,
    ...(breaches.length > 0 ? { breaches } : {}),
    ...(tubes3D ? { tubes3D } : {}),
    verificationStatus,
  };
}
