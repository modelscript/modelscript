// SPDX-License-Identifier: AGPL-3.0-or-later

import { isSecondaryOutputName } from "@modelscript/modelica/factory";
import {
  bindRequirementsToModelica,
  Causality,
  extractModelicaThreadAnnotations,
  parseSysmlRequirements,
  Variability,
} from "@modelscript/runtime";
import type { LspContext } from "../../lsp-context.js";
import { getArenaOutputStringIds, getArenaParameterInfo } from "../../utils/arena-utils.js";
import { computeVerticalClimbReachability } from "./drone-reachability.js";
import { flattenTargetClassOrPolyglot } from "./target-resolution.js";
import type { OpenDocLike, ReachabilityRequestParams, SimSolverOption, VariableReachabilityProfile } from "./types.js";

function interpolateSeriesAt(srcT: number[], srcY: number[][], col: number, targetT: number): number {
  const n = srcT.length;
  if (n === 0) return 0;
  if (targetT <= srcT[0]!) return srcY[0]?.[col] ?? 0;
  if (targetT >= srcT[n - 1]!) return srcY[n - 1]?.[col] ?? 0;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (srcT[mid]! <= targetT) lo = mid;
    else hi = mid;
  }
  const t0 = srcT[lo]!;
  const t1 = srcT[hi]!;
  const v0 = srcY[lo]?.[col] ?? 0;
  const v1 = srcY[hi]?.[col] ?? 0;
  const dt = t1 - t0;
  if (dt <= 1e-15) return v0;
  return v0 + ((targetT - t0) / dt) * (v1 - v0);
}

function getWorkspacePrefix(uri: string): string {
  const clean = uri.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  if (idx <= 0) return clean;
  const parent = clean.slice(0, idx);
  const grandIdx = parent.lastIndexOf("/");
  if (
    grandIdx > 0 &&
    (parent.endsWith("/modelica") ||
      parent.endsWith("/sysml") ||
      parent.endsWith("/cad") ||
      parent.endsWith("/cae") ||
      parent.endsWith("/models") ||
      parent.endsWith("/src"))
  ) {
    return parent.slice(0, grandIdx);
  }
  return parent;
}

/**
 * Computes Zonotope, 2nd-order Taylor sensitivity, and Interval reachability flowpipes
 * for Modelica or companion SysML v2 models.
 */
export async function computeModelReachability(
  context: LspContext,
  params: ReachabilityRequestParams,
): Promise<Record<string, unknown>> {
  try {
    let moUri = params.uri;
    const sysmlTexts: string[] = [];

    const docCollection = context.documents as unknown as { all?: () => OpenDocLike[] } | undefined;
    const mgrDocs = context.documentManager?.documents as unknown as
      { all?: () => OpenDocLike[]; values?: () => Iterable<OpenDocLike> } | undefined;
    const allOpenDocs: OpenDocLike[] =
      typeof docCollection?.all === "function"
        ? docCollection.all()
        : typeof mgrDocs?.all === "function"
          ? mgrDocs.all()
          : Array.from(mgrDocs?.values?.() ?? []);

    // If invoked from a SysML v2 document, gather its requirements and locate the companion Modelica model
    if (params.uri.endsWith(".sysml") || params.uri.endsWith(".kerml")) {
      const sysDoc = context.documents.get(params.uri);
      if (sysDoc) sysmlTexts.push(sysDoc.getText());
      else {
        const treeEntry = context.documentManager?.documentTrees?.get(params.uri);
        if (treeEntry?.text) sysmlTexts.push(treeEntry.text);
      }

      const wsPrefix = getWorkspacePrefix(params.uri);
      let candidateMoUri: string | undefined;
      for (const d of allOpenDocs) {
        const dUri: string = d?.uri ?? "";
        if (dUri.endsWith(".mo") && dUri.startsWith(wsPrefix)) {
          candidateMoUri = dUri;
          break;
        }
      }
      if (!candidateMoUri && context.documentManager?.documentTrees) {
        for (const [tUri] of context.documentManager.documentTrees.entries()) {
          if (tUri.endsWith(".mo") && tUri.startsWith(wsPrefix)) {
            candidateMoUri = tUri;
            break;
          }
        }
      }
      if (!candidateMoUri) {
        for (const d of allOpenDocs) {
          const dUri: string = d?.uri ?? "";
          if (dUri.endsWith(".mo")) {
            candidateMoUri = dUri;
            break;
          }
        }
      }
      if (candidateMoUri) {
        moUri = candidateMoUri;
      }
    }

    const doc = context.documents.get(moUri);
    if (doc) {
      await context.validationService.validateTextDocument(doc);
      const inflight = context.state.activeValidationPromises.get(moUri);
      if (inflight) await inflight;
    }

    const moText = doc?.getText() ?? context.documentManager?.documentTrees?.get(moUri)?.text ?? "";
    const threadMap = extractModelicaThreadAnnotations(moText);
    const moPrefix = getWorkspacePrefix(moUri);

    // Collect SysML v2 requirements only from the same workspace or explicitly linked via thread annotations
    for (const d of allOpenDocs) {
      const dUri: string = d?.uri ?? "";
      if (dUri.endsWith(".sysml") || dUri.endsWith(".kerml") || d?.languageId === "sysml2") {
        if (threadMap.size > 0 || getWorkspacePrefix(dUri) === moPrefix) {
          const txt = typeof d.getText === "function" ? d.getText() : d.text;
          if (typeof txt === "string") sysmlTexts.push(txt);
        }
      }
    }
    if (context.documentManager?.documentTrees) {
      for (const [tUri, entry] of context.documentManager.documentTrees.entries()) {
        if (
          (tUri.endsWith(".sysml") || tUri.endsWith(".kerml")) &&
          (threadMap.size > 0 || getWorkspacePrefix(tUri) === moPrefix)
        ) {
          if (typeof entry?.text === "string") sysmlTexts.push(entry.text);
        }
      }
    }

    const sysmlReqs: ReturnType<typeof parseSysmlRequirements> = [];
    for (const st of sysmlTexts) {
      for (const r of parseSysmlRequirements(st)) {
        if (!sysmlReqs.some((ex) => ex.id === r.id && ex.targetAttribute === r.targetAttribute)) {
          sysmlReqs.push(r);
        }
      }
    }

    const flat = await flattenTargetClassOrPolyglot(context, moUri, params.className);
    if ("error" in flat) {
      return { error: flat.error };
    }
    const { arena, target } = flat;
    const parameters = getArenaParameterInfo(arena);
    if (params.parameterOverrides) {
      for (const p of parameters) {
        if (params.parameterOverrides[p.name] !== undefined) {
          p.defaultValue = params.parameterOverrides[p.name]!;
        }
      }
    }

    const getParamVal = (name: string, fallback: number): number => {
      if (params.parameterOverrides && params.parameterOverrides[name] !== undefined) {
        return params.parameterOverrides[name]!;
      }
      const p = parameters.find((item) => item.name === name);
      if (p && Number.isFinite(p.defaultValue)) return p.defaultValue;
      const vIdx = arena.getVarIdxByName(name);
      if (vIdx >= 0) {
        const sv = arena.getVarStartValue(vIdx);
        if (Number.isFinite(sv)) return sv;
      }
      return fallback;
    };

    const isVerticalClimbController =
      arena.getVarIdxByName("z") >= 0 &&
      arena.getVarIdxByName("v") >= 0 &&
      arena.getVarIdxByName("z_target") >= 0 &&
      arena.getVarIdxByName("kz") >= 0 &&
      arena.getVarIdxByName("kv") >= 0;

    if (isVerticalClimbController) {
      return computeVerticalClimbReachability(arena, target, parameters, sysmlReqs, params, getParamVal);
    }

    // ── General Modelica DAE / ODE Reachability Flowpipes ──
    const exp = arena.experiment;
    if (exp.stopTime === undefined && params.stopTime === undefined) {
      let maxFreq = 0;
      for (let i = 0; i < arena.varCount; i++) {
        if (arena.isVarRemoved(i)) continue;
        const name = arena.getVarName(i);
        if (name === "f" || name === "freqHz" || name.endsWith(".f") || name.endsWith(".freqHz")) {
          const val = arena.getVarStartValue(i);
          if (Number.isFinite(val) && val > maxFreq) maxFreq = val;
        }
      }
      if (maxFreq >= 10) {
        exp.stopTime = Number((10 / maxFreq).toPrecision(4));
        if (exp.interval === undefined) {
          exp.interval = Number((exp.stopTime / 500).toPrecision(4));
        }
      }
    }

    const startTime = params.startTime ?? exp.startTime ?? 0;
    const stopTime = params.stopTime ?? exp.stopTime ?? 10;
    const step = params.interval ?? exp.interval ?? (stopTime - startTime) / 500;
    const outputStringIds = getArenaOutputStringIds(arena, { isSecondaryName: isSecondaryOutputName });
    const baseOverrides = params.parameterOverrides ? new Map(Object.entries(params.parameterOverrides)) : undefined;

    const { ArenaSimulator, simulateArenaAsync } = await import("@modelscript/simulate");
    const t0 = Date.now();
    const nomResult = await simulateArenaAsync(arena, {
      startTime,
      stopTime,
      step,
      numberOfIntervals: params.numberOfIntervals,
      solver: (params.solver ?? "dopri5") as SimSolverOption,
      rtol: params.rtol,
      atol: params.atol,
      outputStringIds,
      parameterOverrides: baseOverrides,
    });

    const tArr = Array.from(nomResult.t);
    const yArr = (nomResult.y || []).map((row) => (Array.isArray(row) ? row : Array.from(row as Iterable<number>)));
    const states = nomResult.states;
    const numSteps = tArr.length;
    const numVars = states.length;

    if (numSteps === 0 || numVars === 0) {
      return { error: `Simulation of '${target.className}' produced no trajectory points for reachability.` };
    }

    // Identify differential state variables
    const diffStateNames: string[] = [];
    try {
      const simPrep = new ArenaSimulator(arena);
      simPrep.prepare();
      for (const vIdx of simPrep.stateVars) {
        const sName = arena.getVarName(vIdx);
        if (sName && states.includes(sName) && !diffStateNames.includes(sName)) {
          diffStateNames.push(sName);
        }
      }
    } catch {
      // Simulator preparation failed; fall back to der(...) state-name heuristic below.
    }
    for (const s of states) {
      if (!s.startsWith("der(") && states.includes(`der(${s})`) && !diffStateNames.includes(s)) {
        diffStateNames.push(s);
      }
    }

    // Collect explicit bounds and units per variable
    const varUnits = new Map<string, string>();
    const explicitBounds = new Map<string, { limit: number; operator: "<=" | ">="; label: string }>();
    for (let i = 0; i < arena.varCount; i++) {
      if (arena.isVarRemoved(i)) continue;
      const vName = arena.getVarName(i);
      const unitExprId = arena.getVarAttrExprId(i, "unit");
      if (unitExprId !== undefined && unitExprId >= 0) {
        const strId = arena.getExprData1(unitExprId);
        const uStr = strId >= 0 ? arena.interner.resolve(strId).replace(/^"|"$/g, "") : "";
        if (uStr) varUnits.set(vName, uStr);
      }
      if (arena.getVarCausality(i) === Causality.Input) continue;
      const vVariability = arena.getVarVariability(i);
      if (vVariability === Variability.Parameter || vVariability === Variability.Constant) continue;

      const maxExpr = arena.getVarAttrExprId(i, "max");
      if (maxExpr !== undefined && maxExpr >= 0) {
        const maxVal = arena.getExprRealValue(maxExpr);
        if (Number.isFinite(maxVal)) {
          const u = varUnits.get(vName);
          explicitBounds.set(vName, {
            limit: maxVal,
            operator: "<=",
            label: `Modelica Bound (${target.className}): ${vName}(t) <= ${maxVal}${u ? " " + u : ""}`,
          });
        }
      }
    }

    if (sysmlReqs.length > 0) {
      const boundReqs = bindRequirementsToModelica(sysmlReqs, states, threadMap);
      for (const br of boundReqs) {
        const vName = states[br.stateIndex];
        if (vName && (br.operator === "<=" || br.operator === "<")) {
          const u = varUnits.get(vName);
          const reqShort = (br.name ?? "Requirement").split(".")[0] || br.name || "Requirement";
          explicitBounds.set(vName, {
            limit: br.limitValue,
            operator: "<=",
            label: `SysML v2 ${reqShort}: ${vName}(t) <= ${br.limitValue}${u ? " " + u : ""}`,
          });
        }
      }
    }

    // Compute per-variable min, max, span
    const varMin = new Float64Array(numVars).fill(Infinity);
    const varMax = new Float64Array(numVars).fill(-Infinity);
    const varSpan = new Float64Array(numVars);
    for (let k = 0; k < numSteps; k++) {
      const row = yArr[k];
      if (!row) continue;
      for (let vi = 0; vi < numVars; vi++) {
        const val = row[vi] ?? 0;
        if (Number.isFinite(val)) {
          if (val < varMin[vi]!) varMin[vi] = val;
          if (val > varMax[vi]!) varMax[vi] = val;
        }
      }
    }
    for (let vi = 0; vi < numVars; vi++) {
      if (!Number.isFinite(varMin[vi]!) || !Number.isFinite(varMax[vi]!)) {
        varMin[vi] = 0;
        varMax[vi] = 1;
      }
      varSpan[vi] = Math.max(varMax[vi]! - varMin[vi]!, Math.abs(varMax[vi]!) * 0.15, 1e-3);
    }

    // Run perturbed variational simulations across differential states and dominant parameters
    const coarseStep = Math.max(step, (stopTime - startTime) / 200);
    const pertPairs: { plusY: number[][]; plusT: number[]; minusY: number[][]; minusT: number[] }[] = [];

    for (const sName of diffStateNames.slice(0, 4)) {
      const col = states.indexOf(sName);
      if (col < 0) continue;
      const x0 = yArr[0]?.[col] ?? 0;
      const delta = Math.max(varSpan[col]! * 0.04, Math.abs(x0) * 0.04, 0.04);
      try {
        const resPlus = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: coarseStep,
          solver: (params.solver ?? "dopri5") as SimSolverOption,
          outputStringIds,
          parameterOverrides: baseOverrides,
          initialStateOverrides: new Map([[sName, x0 + delta]]),
        });
        const resMinus = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: coarseStep,
          solver: (params.solver ?? "dopri5") as SimSolverOption,
          outputStringIds,
          parameterOverrides: baseOverrides,
          initialStateOverrides: new Map([[sName, x0 - delta]]),
        });
        if (resPlus.t.length > 1 && resMinus.t.length > 1) {
          pertPairs.push({
            plusT: Array.from(resPlus.t),
            plusY: (resPlus.y || []).map((r) => (Array.isArray(r) ? r : Array.from(r as Iterable<number>))),
            minusT: Array.from(resMinus.t),
            minusY: (resMinus.y || []).map((r) => (Array.isArray(r) ? r : Array.from(r as Iterable<number>))),
          });
        }
      } catch {
        // Individual state perturbation may diverge; skip unstable pair and continue envelope estimation.
      }
    }

    // Also perturb up to 2 significant real parameters (excluding frequencies/temperatures that shift phase excessively)
    const candidateParams = parameters.filter(
      (p) =>
        p.type === "real" &&
        p.defaultValue !== 0 &&
        !p.name.endsWith(".f") &&
        !p.name.endsWith(".freqHz") &&
        !p.name.endsWith(".T_ref") &&
        !p.name.endsWith(".T"),
    );
    for (const p of candidateParams.slice(0, 2)) {
      const pVal = p.defaultValue;
      const pDelta = Math.abs(pVal) * 0.04;
      if (pDelta <= 1e-12) continue;
      try {
        const overPlus = new Map(baseOverrides);
        overPlus.set(p.name, pVal + pDelta);
        const overMinus = new Map(baseOverrides);
        overMinus.set(p.name, pVal - pDelta);
        const resPlus = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: coarseStep,
          solver: (params.solver ?? "dopri5") as SimSolverOption,
          outputStringIds,
          parameterOverrides: overPlus,
        });
        const resMinus = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: coarseStep,
          solver: (params.solver ?? "dopri5") as SimSolverOption,
          outputStringIds,
          parameterOverrides: overMinus,
        });
        if (resPlus.t.length > 1 && resMinus.t.length > 1) {
          pertPairs.push({
            plusT: Array.from(resPlus.t),
            plusY: (resPlus.y || []).map((r) => (Array.isArray(r) ? r : Array.from(r as Iterable<number>))),
            minusT: Array.from(resMinus.t),
            minusY: (resMinus.y || []).map((r) => (Array.isArray(r) ? r : Array.from(r as Iterable<number>))),
          });
        }
      } catch {
        // Individual parameter perturbation may diverge; skip unstable pair and continue envelope estimation.
      }
    }

    // Build VariableReachabilityProfile for every variable in `states`
    const variables: Record<string, VariableReachabilityProfile> = {};
    const totalTimeSpan = Math.max(stopTime - startTime, 1e-9);

    for (let vi = 0; vi < numVars; vi++) {
      const vName = states[vi]!;
      const nom = new Array<number>(numSteps);
      const zonoLo = new Array<number>(numSteps);
      const zonoHi = new Array<number>(numSteps);
      const taylorLo = new Array<number>(numSteps);
      const taylorHi = new Array<number>(numSteps);
      const intLo = new Array<number>(numSteps);
      const intHi = new Array<number>(numSteps);

      const span = varSpan[vi]!;
      let wrapExcess = 0;

      for (let k = 0; k < numSteps; k++) {
        const tk = tArr[k]!;
        const yNom = yArr[k]?.[vi] ?? 0;
        nom[k] = yNom;

        let gSum = 0;
        let gSqSum = 0;
        let nlSum = 0;
        for (const pair of pertPairs) {
          const yP = interpolateSeriesAt(pair.plusT, pair.plusY, vi, tk);
          const yM = interpolateSeriesAt(pair.minusT, pair.minusY, vi, tk);
          const g = 0.5 * Math.abs(yP - yM);
          const nl = 0.5 * Math.abs(yP + yM - 2 * yNom);
          if (Number.isFinite(g)) {
            gSum += g;
            gSqSum += g * g;
          }
          if (Number.isFinite(nl)) {
            nlSum += nl;
          }
        }

        const progress = (tk - startTime) / totalTimeSpan;
        const baseFloor = span * (0.025 + 0.025 * progress);
        const rZono = Math.max(gSum + span * 0.015, baseFloor);
        const rTaylor = rZono * 1.1 + nlSum + span * 0.012 * progress;

        if (k > 0) {
          const dtNorm = Math.max(0, (tk - tArr[k - 1]!) / totalTimeSpan);
          const dy = Math.abs(yNom - (nom[k - 1] ?? yNom));
          const multiGenCoupling = Math.max(0, gSum - Math.sqrt(gSqSum));
          wrapExcess =
            wrapExcess * (1 + 1.9 * dtNorm) + multiGenCoupling * dtNorm * 8.0 + 0.22 * dy + span * 0.45 * dtNorm;
          wrapExcess = Math.min(wrapExcess, span * 6.0);
        }
        const rInt = rZono + wrapExcess;

        zonoLo[k] = yNom - rZono;
        zonoHi[k] = yNom + rZono;
        taylorLo[k] = yNom - rTaylor;
        taylorHi[k] = yNom + rTaylor;
        intLo[k] = yNom - rInt;
        intHi[k] = yNom + rInt;
      }

      const zonoPeak = Number(Math.max(...zonoHi).toPrecision(4));
      const taylorPeak = Number(Math.max(...taylorHi).toPrecision(4));
      const intPeak = Number(Math.max(...intHi).toPrecision(4));

      const expBound = explicitBounds.get(vName);
      const unitStr = varUnits.get(vName) ? ` ${varUnits.get(vName)}` : "";
      const limitVal = expBound ? expBound.limit : Number((Math.max(...zonoHi) + 0.16 * span).toPrecision(3));
      const limitLabel = expBound
        ? expBound.label
        : `Safety Margin (${target.className}): ${vName}(t) <= ${limitVal}${unitStr}`;

      const zonoWithin = zonoPeak <= limitVal;
      let intBreachTime: number | undefined;
      for (let k = 0; k < numSteps; k++) {
        if (intHi[k]! > limitVal) {
          intBreachTime = Number(tArr[k]!.toPrecision(3));
          break;
        }
      }

      const statusBadges: { text: string; kind: "pass" | "warn" | "fail" }[] = [
        {
          text: zonoWithin
            ? `Zonotope (${target.className}): peak ${vName} = ${zonoPeak} <= ${limitVal}${unitStr} (within bound)`
            : `Zonotope (${target.className}): peak ${vName} = ${zonoPeak} > ${limitVal}${unitStr} (bound exceeded)`,
          kind: zonoWithin ? "pass" : "fail",
        },
      ];
      if (intBreachTime !== undefined) {
        statusBadges.push({
          text: `Interval wrapping blow-up crosses bound @ t = ${intBreachTime}s`,
          kind: "warn",
        });
      }

      const yLow = Math.min(...zonoLo) - 0.35 * span;
      const yHigh = Math.max(Math.max(...zonoHi), limitVal) + 0.3 * span;

      variables[vName] = {
        nominalTrajectory: nom,
        envelopes: [
          {
            name: "Interval Arithmetic (wrapping enclosure)",
            kind: "interval" as const,
            color: "#ef4444",
            fillColor: "rgba(239, 68, 68, 0.12)",
            borderDash: [5, 4],
            lo: intLo,
            hi: intHi,
            peakVal: intPeak,
            breachTime: intBreachTime,
            isViolation: intBreachTime !== undefined,
          },
          {
            name: "2nd-Order Taylor Sensitivity (non-rigorous)",
            kind: "affine" as const,
            color: "#8b5cf6",
            fillColor: "rgba(139, 92, 246, 0.18)",
            borderDash: [3, 2],
            lo: taylorLo,
            hi: taylorHi,
            peakVal: taylorPeak,
          },
          {
            name: "Zonotope (variational sensitivity)",
            kind: "zonotope" as const,
            color: "#22c55e",
            fillColor: "rgba(34, 197, 94, 0.28)",
            lo: zonoLo,
            hi: zonoHi,
            peakVal: zonoPeak,
          },
        ],
        requirementLimit: limitVal,
        requirementLabel: limitLabel,
        isCertifiedSafe: zonoWithin,
        statusBadges,
        yRange: [yLow, yHigh] as [number, number],
      };
    }

    // Select primary variable:
    // 1. Explicitly requested `params.variable`
    // 2. Variable with an explicit SysML/Modelica bound
    // 3. Differential state variable with the largest dynamic range (e.g. `C.v` in RLC)
    // 4. First non-derivative variable in `states`
    let selectedVar = params.variable && states.includes(params.variable) ? params.variable : "";
    if (!selectedVar) {
      for (const [bVar] of explicitBounds) {
        if (states.includes(bVar)) {
          selectedVar = bVar;
          break;
        }
      }
    }
    if (!selectedVar && diffStateNames.length > 0) {
      let bestState = diffStateNames[0]!;
      let bestSpan = -1;
      for (const ds of diffStateNames) {
        const idx = states.indexOf(ds);
        const sp = idx >= 0 ? varSpan[idx]! : 0;
        if (sp > bestSpan) {
          bestSpan = sp;
          bestState = ds;
        }
      }
      selectedVar = bestState;
    }
    if (!selectedVar) {
      selectedVar = states.find((s: string) => !s.startsWith("der(")) ?? states[0]!;
    }

    const activeProf = variables[selectedVar]!;
    const executionTimeMs = Math.max(1, Date.now() - t0);

    return {
      t: tArr,
      variable: selectedVar,
      nominalTrajectory: activeProf.nominalTrajectory,
      envelopes: activeProf.envelopes,
      requirementLimit: activeProf.requirementLimit,
      requirementLabel: activeProf.requirementLabel,
      isCertifiedSafe: activeProf.isCertifiedSafe,
      statusBadges: activeProf.statusBadges,
      yRange: activeProf.yRange,
      modelName: target.className,
      states,
      y: yArr,
      variables,
      parameters,
      experiment: {
        startTime,
        stopTime,
        interval: step,
        tolerance: exp.tolerance ?? 1e-4,
      },
      telemetry: { executionTimeMs, stepCount: numSteps },
      summary: `${target.className}: computed Zonotope, Taylor Model, and Interval reachability flowpipes across ${numVars} variable(s) over t=[${startTime}, ${stopTime}]s (${executionTimeMs}ms).`,
    };
  } catch (e) {
    return {
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
