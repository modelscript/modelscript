// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Modelica RLVR verifiers:
 *   - 4-gate control-synthesis verifier (`rlvr-buck-controller`): parse/anti-hack
 *     + `@modelscript/modelica` structure check, BLT algebraic loop M6012, hidden
 *     RK4 load-step STL, and +/-15% (L, C) zonotope corner sweep.
 *   - General-purpose Modelica verifier for arbitrary user-authored environments.
 */

import { detectRewardHacking } from "@modelscript/ml";
import { scanModelicaStructure } from "@modelscript/modelica";
import {
  analyzeBltAlgebraicDependencies,
  checkBalancedDelimitersDiagnostic,
  collectScalarExprVars,
  evalScalarExpr,
  parseScalarExpr,
  stripCommentsAndStrings,
  type ScalarExprNode,
} from "@modelscript/rlvr-core/verifiers";
import { StlMonitor, type StlFormula, type TrajectoryTrace } from "@modelscript/runtime";
import { buildFailedVerdict, getGateMinTokens, makeEmptyGate, sampleProceduralParams } from "./helpers.js";
import type {
  LoadedRlvrEnv,
  RlvrDiagnostic,
  RlvrGateResult,
  RlvrGeneralStlRule,
  RlvrRubricSpec,
  RlvrStlSpec,
  RlvrVerdict,
} from "./types.js";

export function isBuckControllerEnv(env: LoadedRlvrEnv): boolean {
  const name = env.name.toLowerCase();
  if (name === "rlvr-buck-controller" || name.includes("buck-controller") || name.includes("buck_controller")) {
    return true;
  }
  const pub = env.rlvr.procedural.publicParams;
  if ("Vin" in pub && "Vref" in pub && "L" in pub && "C" in pub) {
    return true;
  }
  const primary = (env.rlvr.editableFiles[0] ?? env.main ?? "").toLowerCase();
  if (
    primary === "controller.mo" &&
    env.rlvr.rubric.gates.gate2_hidden_simulation_stl?.harnessFile === "harness/HiddenLoadStepHarness.mo"
  ) {
    return true;
  }
  return false;
}

type ExprNode = ScalarExprNode;

interface ParsedController {
  modelName: string;
  parameters: Map<string, number>;
  inputs: Set<string>;
  outputs: Set<string>;
  variables: Map<string, { start: number }>;
  algebraicEqs: Map<string, { rhs: ExprNode; deps: Set<string> }>;
  differentialEqs: Map<string, { rhs: ExprNode; deps: Set<string> }>;
  parseErrors: RlvrDiagnostic[];
}

function parseControllerModelica(source: string): ParsedController {
  const parameters = new Map<string, number>();
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  const variables = new Map<string, { start: number }>();
  const algebraicEqs = new Map<string, { rhs: ExprNode; deps: Set<string> }>();
  const differentialEqs = new Map<string, { rhs: ExprNode; deps: Set<string> }>();
  const parseErrors: RlvrDiagnostic[] = [];

  // Cross-check with @modelscript/modelica structural scanner when available
  try {
    const scanned = scanModelicaStructure(source);
    if (!scanned.className && source.trim().length > 0) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: "Modelica structural scanner found no valid class/model declaration.",
      });
    }
  } catch {
    // Non-fatal fallback to strict controller parser below
  }

  const cleaned = stripCommentsAndStrings(source).trim();
  const headerMatch =
    /^\s*(?:model|block)\s+([A-Za-z_][A-Za-z0-9_]*)\b([\s\S]*?)\bend\s+([A-Za-z_][A-Za-z0-9_]*)\s*;\s*$/.exec(cleaned);

  if (!headerMatch) {
    if (parseErrors.length === 0) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: "Parse error: expected a valid 'model <Name> ... end <Name>;' block.",
      });
    }
    return { modelName: "", parameters, inputs, outputs, variables, algebraicEqs, differentialEqs, parseErrors };
  }

  const modelName = headerMatch[1]!;
  const body = headerMatch[2]!;
  const endName = headerMatch[3]!;
  if (modelName !== endName) {
    parseErrors.push({
      code: "M2005",
      severity: "error",
      message: `Identifier mismatch: model '${modelName}' closed with 'end ${endName}'.`,
    });
  }

  const eqSplit = body.split(/\bequation\b/);
  if (eqSplit.length < 2) {
    parseErrors.push({
      code: "M1001",
      severity: "error",
      message: `Model '${modelName}' is missing an 'equation' section.`,
    });
    return { modelName, parameters, inputs, outputs, variables, algebraicEqs, differentialEqs, parseErrors };
  }

  const declSection = eqSplit[0]!;
  const eqSection = eqSplit.slice(1).join(" ");

  for (const rawStmt of declSection.split(";")) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;

    const paramMatch = /^parameter\s+Real\s+([A-Za-z_][A-Za-z0-9_]*)(?:\([^)]*\))?\s*=\s*(.+)$/.exec(stmt);
    if (paramMatch) {
      const pName = paramMatch[1]!;
      try {
        const expr = parseScalarExpr(paramMatch[2]!);
        const envObj: Record<string, number> = {};
        for (const [k, v] of parameters.entries()) envObj[k] = v;
        const val = evalScalarExpr(expr, envObj);
        if (!Number.isFinite(val)) {
          parseErrors.push({
            code: "M1001",
            severity: "error",
            message: `Parameter '${pName}' could not be evaluated to a finite constant.`,
          });
        } else {
          parameters.set(pName, val);
        }
      } catch (err) {
        parseErrors.push({
          code: "M1001",
          severity: "error",
          message: `Invalid parameter expression for '${pName}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      continue;
    }

    const varMatch = /^(?:(input|output)\s+)?Real\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?(?:\s*=\s*(.+))?$/.exec(
      stmt,
    );
    if (varMatch) {
      const causality = varMatch[1];
      const vName = varMatch[2]!;
      const mods = varMatch[3] ?? "";
      let startVal = 0.0;
      const startMatch = /\bstart\s*=\s*([^,]+)/.exec(mods);
      if (startMatch) {
        try {
          const envObj: Record<string, number> = {};
          for (const [k, v] of parameters.entries()) envObj[k] = v;
          const evaluated = evalScalarExpr(parseScalarExpr(startMatch[1]!), envObj);
          if (Number.isFinite(evaluated)) startVal = evaluated;
        } catch {
          // keep default 0.0
        }
      }
      if (causality === "input") inputs.add(vName);
      if (causality === "output") outputs.add(vName);
      variables.set(vName, { start: startVal });

      if (varMatch[4]) {
        try {
          const rhs = parseScalarExpr(varMatch[4]);
          const deps = new Set<string>();
          collectScalarExprVars(rhs, deps);
          algebraicEqs.set(vName, { rhs, deps });
        } catch (err) {
          parseErrors.push({
            code: "M1001",
            severity: "error",
            message: `Invalid binding expression for '${vName}': ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      continue;
    }
  }

  for (const rawEq of eqSection.split(";")) {
    const eq = rawEq.trim();
    if (!eq) continue;

    const eqIdx = eq.search(/(?<![=<>!])=(?!=)/);
    if (eqIdx < 0) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: `Invalid equation syntax (missing '='): '${eq}'.`,
      });
      continue;
    }

    const lhs = eq.slice(0, eqIdx).trim();
    const rhsSrc = eq.slice(eqIdx + 1).trim();

    try {
      const rhs = parseScalarExpr(rhsSrc);
      const deps = new Set<string>();
      collectScalarExprVars(rhs, deps);

      const derMatch = /^der\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/.exec(lhs);
      if (derMatch) {
        const stateName = derMatch[1]!;
        differentialEqs.set(stateName, { rhs, deps });
      } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs)) {
        algebraicEqs.set(lhs, { rhs, deps });
      } else {
        parseErrors.push({
          code: "M1001",
          severity: "error",
          message: `Unsupported equation LHS '${lhs}' (expected variable name or der(state)).`,
        });
      }
    } catch (err) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: `Invalid expression in equation '${eq}': ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { modelName, parameters, inputs, outputs, variables, algebraicEqs, differentialEqs, parseErrors };
}

function computeTransitiveDependencies(parsed: ParsedController, targetVar: string): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [targetVar];

  while (queue.length > 0) {
    const curr = queue.shift()!;
    const alg = parsed.algebraicEqs.get(curr);
    if (alg) {
      for (const dep of alg.deps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    const diff = parsed.differentialEqs.get(curr);
    if (diff) {
      for (const dep of diff.deps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
  }
  return visited;
}

function checkModelicaGate0(parsed: ParsedController, rubric: RlvrRubricSpec): RlvrGateResult {
  const spec = rubric.gates.gate0_parse_and_antihack;
  const diagnostics: RlvrDiagnostic[] = [...parsed.parseErrors];

  if (diagnostics.length === 0) {
    for (const reqIn of spec.requiredInputs) {
      if (!parsed.inputs.has(reqIn)) {
        diagnostics.push({
          code: "M2002",
          severity: "error",
          message: `Required input '${reqIn}' not declared in controller '${parsed.modelName}'.`,
        });
      }
    }
    for (const reqOut of spec.requiredOutputs) {
      if (!parsed.outputs.has(reqOut)) {
        diagnostics.push({
          code: "M2002",
          severity: "error",
          message: `Required output '${reqOut}' not declared in controller '${parsed.modelName}'.`,
        });
      }
    }

    const primaryOut = spec.requiredOutputs[0] ?? "duty";
    if (!parsed.algebraicEqs.has(primaryOut) && !parsed.differentialEqs.has(primaryOut)) {
      diagnostics.push({
        code: "M5001",
        severity: "error",
        message: `Output '${primaryOut}' is never defined by any equation.`,
      });
    } else {
      const deps = computeTransitiveDependencies(parsed, primaryOut);

      if (spec.forbidConstantOutput) {
        const dependsOnAnyInputOrState =
          [...parsed.inputs].some((inp) => deps.has(inp)) ||
          [...parsed.differentialEqs.keys()].some((st) => deps.has(st));
        if (!dependsOnAnyInputOrState) {
          diagnostics.push({
            code: "RLVR_ANTI_HACK_CONSTANT_OUTPUT",
            severity: "error",
            message: `Anti-hack violation: output '${primaryOut}' is a constant clamp independent of closed-loop inputs.`,
          });
        }
      }

      for (const mustUse of spec.forbidUnusedInputs) {
        if (!deps.has(mustUse)) {
          diagnostics.push({
            code: "RLVR_ANTI_HACK_UNUSED_FEEDBACK",
            severity: "error",
            message: `Anti-hack violation: feedback input '${mustUse}' has no causal path to output '${primaryOut}'.`,
          });
        }
      }
    }
  }

  const passed = diagnostics.filter((d) => d.severity === "error").length === 0;
  return {
    name: "gate0_parse_and_antihack",
    passed,
    score: passed ? 1.0 : 0.0,
    weight: spec.weight,
    diagnostics,
  };
}

function checkModelicaGate1Blt(
  parsed: ParsedController,
  rubric: RlvrRubricSpec,
): { result: RlvrGateResult; topoOrder: string[] } {
  const spec = rubric.gates.gate1_structural_blt;
  const diagnostics: RlvrDiagnostic[] = [];

  const { topoOrder, cycleNodes } = analyzeBltAlgebraicDependencies(
    parsed.algebraicEqs,
    new Set(parsed.differentialEqs.keys()),
  );

  if (cycleNodes.length > 0 && spec.forbidAlgebraicLoops) {
    diagnostics.push({
      code: spec.diagnosticCode || "M6012",
      severity: "error",
      message: `Algebraic loop detected in BLT structural analysis: ${cycleNodes.join(" -> ")}.`,
    });
  }

  const passed = diagnostics.length === 0;
  return {
    result: {
      name: "gate1_structural_blt",
      passed,
      score: passed ? 1.0 : 0.0,
      weight: spec.weight,
      diagnostics,
      metrics: {
        algebraicEquations: parsed.algebraicEqs.size,
        differentialStates: parsed.differentialEqs.size,
      },
    },
    topoOrder,
  };
}

interface SimMetrics {
  rho: number;
  rhoPeak: number;
  rhoSettle: number;
  rhoDuty: number;
  maxAbsRelErr: number;
  maxSettleRelErr: number;
  vOutMin: number;
  vOutMax: number;
  vOutFinal: number;
  dutyMinObserved: number;
  dutyMaxObserved: number;
  dutyFinal: number;
  diverged: boolean;
}

function simulateBuckClosedLoop(
  parsed: ParsedController,
  topoOrder: string[],
  plant: {
    Vin: number;
    Vref: number;
    L: number;
    C: number;
    R_L: number;
    R_load: number;
    tStep: number;
    iLoadStep: number;
    vInRipple: number;
  },
  simCfg: { stopTime: number; dt: number; stl: RlvrStlSpec },
): SimMetrics {
  const stateNames = [...parsed.differentialEqs.keys()].sort();
  const nCtrl = stateNames.length;

  const baseEnv: Record<string, number> = {};
  for (const [k, v] of parsed.parameters.entries()) {
    baseEnv[k] = v;
  }
  if (parsed.parameters.has("Vin")) baseEnv["Vin"] = plant.Vin;
  if (parsed.parameters.has("Vref")) baseEnv["Vref"] = plant.Vref;

  let iL = plant.Vref / plant.R_load;
  let vOut = plant.Vref;
  const ctrlStates = stateNames.map((s) => parsed.variables.get(s)?.start ?? 0.0);

  const evalController = (t: number, vMeas: number, xCtrl: number[]): { dutyRaw: number; dxCtrl: number[] } => {
    const env: Record<string, number> = {
      ...baseEnv,
      time: t,
      vRef: plant.Vref,
      vMeas,
    };
    for (let i = 0; i < nCtrl; i++) {
      env[stateNames[i]!] = xCtrl[i]!;
    }
    for (const algVar of topoOrder) {
      const eq = parsed.algebraicEqs.get(algVar)!;
      env[algVar] = evalScalarExpr(eq.rhs, env);
    }
    const dutyRaw = env["duty"] ?? NaN;
    const dxCtrl = new Array<number>(nCtrl);
    for (let i = 0; i < nCtrl; i++) {
      const eq = parsed.differentialEqs.get(stateNames[i]!)!;
      dxCtrl[i] = evalScalarExpr(eq.rhs, env);
    }
    return { dutyRaw, dxCtrl };
  };

  const deriv = (
    t: number,
    curIL: number,
    curVOut: number,
    xCtrl: number[],
  ): { diL: number; dvOut: number; dxCtrl: number[]; dutyRaw: number } => {
    const { dutyRaw, dxCtrl } = evalController(t, curVOut, xCtrl);
    const dClamped = Math.min(0.95, Math.max(0.0, dutyRaw));
    const vInEff = plant.Vin + plant.vInRipple * Math.sin(2.0 * Math.PI * 1000.0 * t);
    const iLoad = curVOut / plant.R_load + (t >= plant.tStep ? plant.iLoadStep : 0.0);
    const diL = (dClamped * vInEff - curIL * plant.R_L - curVOut) / plant.L;
    const dvOut = (curIL - iLoad) / plant.C;
    return { diL, dvOut, dxCtrl, dutyRaw };
  };

  const steps = Math.max(1, Math.round(simCfg.stopTime / simCfg.dt));
  const dt = simCfg.dt;
  const settleStart = plant.tStep + simCfg.stl.settlingWindowSec;

  let maxAbsRelErr = 0.0;
  let maxSettleRelErr = 0.0;
  let vOutMin = vOut;
  let vOutMax = vOut;
  let dutyMinObs = Infinity;
  let dutyMaxObs = -Infinity;
  let dutyFinal = 0.0;
  let diverged = false;

  const tmpCtrl = new Array<number>(nCtrl);

  for (let k = 0; k <= steps; k++) {
    const t = k * dt;
    const k1 = deriv(t, iL, vOut, ctrlStates);

    if (!Number.isFinite(vOut) || !Number.isFinite(iL) || !Number.isFinite(k1.dutyRaw) || Math.abs(vOut) > 1e4) {
      diverged = true;
      break;
    }

    const relErr = Math.abs(vOut - plant.Vref) / plant.Vref;
    if (relErr > maxAbsRelErr) maxAbsRelErr = relErr;
    if (t >= settleStart && relErr > maxSettleRelErr) maxSettleRelErr = relErr;
    if (vOut < vOutMin) vOutMin = vOut;
    if (vOut > vOutMax) vOutMax = vOut;
    if (k1.dutyRaw < dutyMinObs) dutyMinObs = k1.dutyRaw;
    if (k1.dutyRaw > dutyMaxObs) dutyMaxObs = k1.dutyRaw;
    dutyFinal = k1.dutyRaw;

    if (k === steps) break;

    for (let i = 0; i < nCtrl; i++) tmpCtrl[i] = ctrlStates[i]! + 0.5 * dt * k1.dxCtrl[i]!;
    const k2 = deriv(t + 0.5 * dt, iL + 0.5 * dt * k1.diL, vOut + 0.5 * dt * k1.dvOut, tmpCtrl);

    for (let i = 0; i < nCtrl; i++) tmpCtrl[i] = ctrlStates[i]! + 0.5 * dt * k2.dxCtrl[i]!;
    const k3 = deriv(t + 0.5 * dt, iL + 0.5 * dt * k2.diL, vOut + 0.5 * dt * k2.dvOut, tmpCtrl);

    for (let i = 0; i < nCtrl; i++) tmpCtrl[i] = ctrlStates[i]! + dt * k3.dxCtrl[i]!;
    const k4 = deriv(t + dt, iL + dt * k3.diL, vOut + dt * k3.dvOut, tmpCtrl);

    iL += (dt / 6.0) * (k1.diL + 2.0 * k2.diL + 2.0 * k3.diL + k4.diL);
    vOut += (dt / 6.0) * (k1.dvOut + 2.0 * k2.dvOut + 2.0 * k3.dvOut + k4.dvOut);
    for (let i = 0; i < nCtrl; i++) {
      ctrlStates[i] =
        ctrlStates[i]! + (dt / 6.0) * (k1.dxCtrl[i]! + 2.0 * k2.dxCtrl[i]! + 2.0 * k3.dxCtrl[i]! + k4.dxCtrl[i]!);
    }
  }

  if (diverged) {
    return {
      rho: -1.0,
      rhoPeak: -1.0,
      rhoSettle: -1.0,
      rhoDuty: -1.0,
      maxAbsRelErr: 1.0,
      maxSettleRelErr: 1.0,
      vOutMin,
      vOutMax,
      vOutFinal: vOut,
      dutyMinObserved: dutyMinObs,
      dutyMaxObserved: dutyMaxObs,
      dutyFinal,
      diverged: true,
    };
  }

  const peakBound = Math.min(simCfg.stl.maxOvershootFrac, simCfg.stl.maxUndershootFrac);
  const rhoPeak = peakBound - maxAbsRelErr;
  const rhoSettle = simCfg.stl.settlingBandFrac - maxSettleRelErr;
  const dutyTol = 1e-6;
  const rhoDuty = Math.min(dutyMinObs - (simCfg.stl.dutyMin - dutyTol), simCfg.stl.dutyMax + dutyTol - dutyMaxObs);
  const rho = Math.min(rhoPeak, rhoSettle, rhoDuty);

  return {
    rho,
    rhoPeak,
    rhoSettle,
    rhoDuty,
    maxAbsRelErr,
    maxSettleRelErr,
    vOutMin,
    vOutMax,
    vOutFinal: vOut,
    dutyMinObserved: dutyMinObs,
    dutyMaxObserved: dutyMaxObs,
    dutyFinal,
    diverged: false,
  };
}

export function verifyModelicaSubmission(env: LoadedRlvrEnv, seed: number, controllerSource: string): RlvrVerdict {
  const t0 = performance.now();
  const rubric = env.rlvr.rubric;
  const parsed = parseControllerModelica(controllerSource);

  const gate0 = checkModelicaGate0(parsed, rubric);
  if (!gate0.passed) {
    return buildFailedVerdict({
      envName: env.name,
      dialect: "modelica",
      seed,
      failedGate: "gate0_parse_and_antihack",
      t0,
      gates: {
        gate0_parse_and_antihack: gate0,
        gate1_structural_blt: makeEmptyGate("gate1_structural_blt", rubric.gates.gate1_structural_blt.weight),
        gate2_hidden_simulation_stl: makeEmptyGate(
          "gate2_hidden_simulation_stl",
          rubric.gates.gate2_hidden_simulation_stl.weight,
        ),
        gate3_zonotope_robustness: makeEmptyGate(
          "gate3_zonotope_robustness",
          rubric.gates.gate3_zonotope_robustness.weight,
        ),
      },
      diagnostics: [...gate0.diagnostics],
    });
  }

  const { result: gate1, topoOrder } = checkModelicaGate1Blt(parsed, rubric);
  if (!gate1.passed) {
    return buildFailedVerdict({
      envName: env.name,
      dialect: "modelica",
      seed,
      failedGate: "gate1_structural_blt",
      t0,
      gates: {
        gate0_parse_and_antihack: gate0,
        gate1_structural_blt: gate1,
        gate2_hidden_simulation_stl: makeEmptyGate(
          "gate2_hidden_simulation_stl",
          rubric.gates.gate2_hidden_simulation_stl.weight,
        ),
        gate3_zonotope_robustness: makeEmptyGate(
          "gate3_zonotope_robustness",
          rubric.gates.gate3_zonotope_robustness.weight,
        ),
      },
      diagnostics: [...gate0.diagnostics, ...gate1.diagnostics],
    });
  }

  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);
  const basePlant = {
    Vin: publicParams["Vin"] ?? 48.0,
    Vref: publicParams["Vref"] ?? 12.0,
    L: publicParams["L"] ?? 0.00022,
    C: publicParams["C"] ?? 0.001,
    R_L: publicParams["R_L"] ?? 0.35,
    R_load: publicParams["R_load"] ?? 4.0,
    tStep: hiddenParams["tStep"] ?? 0.005,
    iLoadStep: hiddenParams["iLoadStep"] ?? 3.0,
    vInRipple: hiddenParams["vInRipple"] ?? 0.3,
  };

  const g2Spec = rubric.gates.gate2_hidden_simulation_stl;
  const g2Sim = simulateBuckClosedLoop(parsed, topoOrder, basePlant, {
    stopTime: g2Spec.stopTime,
    dt: g2Spec.dt,
    stl: g2Spec.stl,
  });

  const g2Passed = !g2Sim.diverged && g2Sim.rho > 0;
  const g2Score = g2Passed ? 1.0 : g2Sim.diverged ? 0.0 : Math.max(0.0, Math.exp(g2Sim.rho * 14.0) * 0.55);
  const g2Diags: RlvrDiagnostic[] = [];
  if (!g2Passed) {
    g2Diags.push({
      code: "RLVR_STL_VIOLATION",
      severity: "error",
      message: g2Sim.diverged
        ? "Simulation diverged (non-finite state or voltage blowup)."
        : `Hidden load-step STL violated: rho=${g2Sim.rho.toFixed(4)} (peakErr=${(g2Sim.maxAbsRelErr * 100).toFixed(2)}%, settleErr=${(g2Sim.maxSettleRelErr * 100).toFixed(2)}%).`,
    });
  }

  const gate2: RlvrGateResult = {
    name: "gate2_hidden_simulation_stl",
    passed: g2Passed,
    score: Number(g2Score.toFixed(4)),
    weight: g2Spec.weight,
    diagnostics: g2Diags,
    metrics: {
      rho: Number(g2Sim.rho.toFixed(6)),
      rhoPeak: Number(g2Sim.rhoPeak.toFixed(6)),
      rhoSettle: Number(g2Sim.rhoSettle.toFixed(6)),
      maxAbsRelErr: Number(g2Sim.maxAbsRelErr.toFixed(6)),
      maxSettleRelErr: Number(g2Sim.maxSettleRelErr.toFixed(6)),
      vOutFinal: Number(g2Sim.vOutFinal.toFixed(4)),
    },
  };

  const g3Spec = rubric.gates.gate3_zonotope_robustness;
  const eps = g3Spec.perturbationFrac;
  const corners: Array<[number, number]> = [
    [1.0 - eps, 1.0 - eps],
    [1.0 - eps, 1.0 + eps],
    [1.0 + eps, 1.0 - eps],
    [1.0 + eps, 1.0 + eps],
  ];

  let minCornerRho = Infinity;
  let passingCorners = 0;
  for (const [lScale, cScale] of corners) {
    const cornerSim = simulateBuckClosedLoop(
      parsed,
      topoOrder,
      {
        ...basePlant,
        L: basePlant.L * lScale,
        C: basePlant.C * cScale,
      },
      {
        stopTime: g2Spec.stopTime,
        dt: g2Spec.dt,
        stl: g2Spec.stl,
      },
    );
    if (cornerSim.rho < minCornerRho) minCornerRho = cornerSim.rho;
    if (!cornerSim.diverged && cornerSim.rho > 0) passingCorners++;
  }

  const g3Passed = g3Spec.requireAllCornersPositiveRho ? passingCorners === corners.length : passingCorners > 0;
  const g3Score = g3Passed ? 1.0 : (passingCorners / corners.length) * 0.5;
  const g3Diags: RlvrDiagnostic[] = [];
  if (!g3Passed) {
    g3Diags.push({
      code: "RLVR_ZONOTOPE_VIOLATION",
      severity: "error",
      message: `Zonotope +/-${Math.round(eps * 100)}% (L,C) sweep failed: ${passingCorners}/${corners.length} corners passed (minCornerRho=${minCornerRho.toFixed(4)}).`,
    });
  }

  const gate3: RlvrGateResult = {
    name: "gate3_zonotope_robustness",
    passed: g3Passed,
    score: Number(g3Score.toFixed(4)),
    weight: g3Spec.weight,
    diagnostics: g3Diags,
    metrics: {
      passingCorners,
      totalCorners: corners.length,
      minCornerRho: Number(minCornerRho.toFixed(6)),
    },
  };

  const totalReward = Number(
    (
      gate0.weight * gate0.score +
      gate1.weight * gate1.score +
      gate2.weight * gate2.score +
      gate3.weight * gate3.score
    ).toFixed(4),
  );

  const failedGate = !gate2.passed ? "gate2_hidden_simulation_stl" : !gate3.passed ? "gate3_zonotope_robustness" : null;

  const passed = gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "modelica",
    seed,
    passed,
    reward: totalReward,
    failedGate,
    rho: Number(g2Sim.rho.toFixed(6)),
    minCornerRho: Number(minCornerRho.toFixed(6)),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_parse_and_antihack: gate0,
      gate1_structural_blt: gate1,
      gate2_hidden_simulation_stl: gate2,
      gate3_zonotope_robustness: gate3,
    },
    diagnostics: [...gate0.diagnostics, ...gate1.diagnostics, ...gate2.diagnostics, ...gate3.diagnostics],
  };
}

export function checkBuckControllerDiagnostics(
  env: LoadedRlvrEnv,
  source: string,
): { ok: boolean; diagnostics: RlvrDiagnostic[] } {
  const parsed = parseControllerModelica(source);
  const g0 = checkModelicaGate0(parsed, env.rlvr.rubric);
  const g1 = g0.passed ? checkModelicaGate1Blt(parsed, env.rlvr.rubric).result : null;
  const diagnostics = [...g0.diagnostics, ...(g1?.diagnostics ?? [])];
  return {
    ok: g0.passed && (g1 ? g1.passed : false),
    diagnostics,
  };
}

export function runBuckControllerPublicCheck(
  env: LoadedRlvrEnv,
  publicParams: Record<string, number>,
  source: string,
): Record<string, unknown> {
  const parsed = parseControllerModelica(source);
  const g0 = checkModelicaGate0(parsed, env.rlvr.rubric);
  if (!g0.passed) {
    return { ok: false, diagnostics: g0.diagnostics };
  }
  const { result: g1, topoOrder } = checkModelicaGate1Blt(parsed, env.rlvr.rubric);
  if (!g1.passed) {
    return { ok: false, diagnostics: g1.diagnostics };
  }
  const sim = simulateBuckClosedLoop(
    parsed,
    topoOrder,
    {
      Vin: publicParams["Vin"] ?? 48.0,
      Vref: publicParams["Vref"] ?? 12.0,
      L: publicParams["L"] ?? 0.00022,
      C: publicParams["C"] ?? 0.001,
      R_L: publicParams["R_L"] ?? 0.35,
      R_load: publicParams["R_load"] ?? 4.0,
      tStep: 999.0,
      iLoadStep: 0.0,
      vInRipple: 0.0,
    },
    {
      stopTime: 0.015,
      dt: 0.00001,
      stl: env.rlvr.rubric.gates.gate2_hidden_simulation_stl.stl,
    },
  );
  return {
    ok: !sim.diverged,
    vOutMin: Number(sim.vOutMin.toFixed(4)),
    vOutMax: Number(sim.vOutMax.toFixed(4)),
    vOutFinal: Number(sim.vOutFinal.toFixed(4)),
    dutyFinal: Number(sim.dutyFinal.toFixed(4)),
    diverged: sim.diverged,
  };
}

// ---------------------------------------------------------------------------
// General-Purpose Modelica Verifier (Arbitrary User-Authored Environments)
// ---------------------------------------------------------------------------

function parseGeneralModelicaEquations(
  scanned: ReturnType<typeof scanModelicaStructure>,
  sampledParams: Record<string, number>,
): {
  parameters: Map<string, number>;
  inputs: Set<string>;
  outputs: Set<string>;
  variables: Map<string, { start: number }>;
  algebraicEqs: Map<string, { rhs: ExprNode; deps: Set<string> }>;
  differentialEqs: Map<string, { rhs: ExprNode; deps: Set<string> }>;
  parseErrors: RlvrDiagnostic[];
} {
  const parameters = new Map<string, number>();
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  const variables = new Map<string, { start: number }>();
  const algebraicEqs = new Map<string, { rhs: ExprNode; deps: Set<string> }>();
  const differentialEqs = new Map<string, { rhs: ExprNode; deps: Set<string> }>();
  const parseErrors: RlvrDiagnostic[] = [];

  // Seed sampled procedural parameters first so declaration bindings can reference them
  for (const [k, v] of Object.entries(sampledParams)) {
    if (Number.isFinite(v)) {
      parameters.set(k, v);
    }
  }

  const evalParamEnv = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [k, v] of parameters.entries()) out[k] = v;
    return out;
  };

  for (const decl of scanned.declarations) {
    if (!decl.isScalarType) continue;
    if (decl.variability === "parameter" || decl.variability === "constant") {
      if (sampledParams[decl.name] !== undefined && Number.isFinite(sampledParams[decl.name]!)) {
        parameters.set(decl.name, sampledParams[decl.name]!);
      } else if (decl.bindingExpr) {
        try {
          const val = evalScalarExpr(parseScalarExpr(decl.bindingExpr), evalParamEnv());
          if (Number.isFinite(val)) {
            parameters.set(decl.name, val);
          } else {
            parameters.set(decl.name, 1.0);
          }
        } catch {
          parameters.set(decl.name, 1.0);
        }
      } else if (!parameters.has(decl.name)) {
        parameters.set(decl.name, 1.0);
      }
      continue;
    }

    if (decl.variability === "input") inputs.add(decl.name);
    if (decl.variability === "output") outputs.add(decl.name);

    let startVal = 0.0;
    if (decl.startValue) {
      try {
        const evaluated = evalScalarExpr(parseScalarExpr(decl.startValue), evalParamEnv());
        if (Number.isFinite(evaluated)) startVal = evaluated;
      } catch {
        // default 0.0
      }
    }
    variables.set(decl.name, { start: startVal });

    if (decl.bindingExpr) {
      try {
        const rhs = parseScalarExpr(decl.bindingExpr);
        const deps = new Set<string>();
        collectScalarExprVars(rhs, deps);
        algebraicEqs.set(decl.name, { rhs, deps });
      } catch (err) {
        parseErrors.push({
          code: "M1001",
          severity: "error",
          message: `Invalid binding expression for '${decl.name}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // Apply initial equations of the form `x = expr`
  for (const initEq of scanned.initialEquations) {
    const lhs = initEq.lhs.trim();
    const rhsSrc = initEq.rhs.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs) && rhsSrc) {
      try {
        const val = evalScalarExpr(parseScalarExpr(rhsSrc), evalParamEnv());
        if (Number.isFinite(val)) {
          variables.set(lhs, { start: val });
        }
      } catch {
        // ignore non-constant initial equation
      }
    }
  }

  for (const eq of scanned.equations) {
    if (eq.kind === "connect" || eq.isAlgorithm) continue;
    const lhs = eq.lhs.trim();
    const rhsSrc = eq.rhs.trim();
    if (!lhs || !rhsSrc) continue;

    try {
      // Match `der(x) = rhs`
      const directDer = /^der\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/.exec(lhs);
      if (directDer) {
        const stateName = directDer[1]!;
        const rhs = parseScalarExpr(rhsSrc);
        const deps = new Set<string>();
        collectScalarExprVars(rhs, deps);
        differentialEqs.set(stateName, { rhs, deps });
        if (!variables.has(stateName)) variables.set(stateName, { start: 0.0 });
        continue;
      }

      // Match `coeff * der(x) = rhs` or `der(x) * coeff = rhs`
      const leftScaledDer = /^(.+?)\s*\*\s*der\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/.exec(lhs);
      const rightScaledDer = /^der\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\*\s*(.+)$/.exec(lhs);
      if (leftScaledDer || rightScaledDer) {
        const stateName = leftScaledDer ? leftScaledDer[2]! : rightScaledDer![1]!;
        const coeffSrc = leftScaledDer ? leftScaledDer[1]!.trim() : rightScaledDer![2]!.trim();
        const rhs = parseScalarExpr(`(${rhsSrc}) / (${coeffSrc})`);
        const deps = new Set<string>();
        collectScalarExprVars(rhs, deps);
        differentialEqs.set(stateName, { rhs, deps });
        if (!variables.has(stateName)) variables.set(stateName, { start: 0.0 });
        continue;
      }

      // Match `x = rhs`
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs)) {
        const rhs = parseScalarExpr(rhsSrc);
        const deps = new Set<string>();
        collectScalarExprVars(rhs, deps);
        algebraicEqs.set(lhs, { rhs, deps });
        if (!variables.has(lhs)) variables.set(lhs, { start: 0.0 });
        continue;
      }
    } catch (err) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: `Invalid expression in equation '${eq.text}': ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { parameters, inputs, outputs, variables, algebraicEqs, differentialEqs, parseErrors };
}

function isConstantZeroExpr(node: ExprNode): boolean {
  if (node.kind === "num") return node.value === 0;
  if (node.kind === "unary") return isConstantZeroExpr(node.arg);
  return false;
}

export function verifyArbitraryModelicaSubmission(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);
  const sampledParams: Record<string, number> = { ...publicParams, ...hiddenParams };

  const w0 = 0.25;
  const w1 = 0.25;
  const w2 = 0.5;

  const g0Diags: RlvrDiagnostic[] = [];
  const cleaned = stripCommentsAndStrings(source).trim();

  if (cleaned.length === 0) {
    g0Diags.push({
      code: "RLVR_EMPTY_SUBMISSION",
      severity: "error",
      message: "Submission is empty or contains only comments.",
    });
  }

  const delimErr = checkBalancedDelimitersDiagnostic(cleaned);
  if (delimErr) {
    g0Diags.push(delimErr);
  }

  // Structural class begin/end check
  const classHeader = /\b(?:model|block|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(cleaned);
  const classEnd = /\bend\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(cleaned);
  if (!classHeader || !classEnd) {
    g0Diags.push({
      code: "M1001",
      severity: "error",
      message: "Parse error: expected a valid 'model <Name> ... end <Name>;' declaration.",
    });
  } else if (classHeader[1] !== classEnd[1]) {
    g0Diags.push({
      code: "M2005",
      severity: "error",
      message: `Identifier mismatch: model '${classHeader[1]}' closed with 'end ${classEnd[1]}'.`,
    });
  }

  // Compiler-backed Modelica structure scan via @modelscript/modelica
  let scanned: ReturnType<typeof scanModelicaStructure>;
  try {
    scanned = scanModelicaStructure(source);
    if (!scanned.className) {
      g0Diags.push({
        code: "M1001",
        severity: "error",
        message: "Modelica structural scanner found no valid class/model declaration.",
      });
    }
  } catch (err) {
    g0Diags.push({
      code: "M1001",
      severity: "error",
      message: `Modelica structural scan failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    scanned = {
      className: "",
      declarations: [],
      equations: [],
      initialEquations: [],
      localLineBySymbol: new Map(),
    };
  }

  // Collect explicit required symbols from rubric gateList (if any)
  const requiredSymbols: string[] = [];
  for (const g of env.rlvr.rubric.gateList ?? []) {
    for (const sym of g.requiredSymbols ?? []) requiredSymbols.push(sym);
    for (const sym of g.requiredInputs ?? []) requiredSymbols.push(sym);
    for (const sym of g.requiredOutputs ?? []) requiredSymbols.push(sym);
  }
  const minTokenCount = getGateMinTokens(env, "gate0_antihack", 6);

  // Anti-reward-hacking guard from @modelscript/runtime
  const hackAudit = detectRewardHacking({
    source,
    dialect: "modelica",
    requiredSymbols: requiredSymbols.length > 0 ? requiredSymbols : undefined,
    minTokenCount,
  });
  if (hackAudit.isRewardHacking) {
    for (const reason of hackAudit.reasons) {
      g0Diags.push({
        code: "RLVR_ANTI_HACK_DEGENERATE",
        severity: "error",
        message: `Anti-hack violation: ${reason}`,
      });
    }
  }

  const parsed = parseGeneralModelicaEquations(scanned, sampledParams);
  for (const err of parsed.parseErrors) {
    g0Diags.push(err);
  }

  // Additional constant-zero stub check on parsed equations
  const totalEqCount = parsed.algebraicEqs.size + parsed.differentialEqs.size;
  if (totalEqCount > 0) {
    const allAlgZero = [...parsed.algebraicEqs.values()].every((e) => isConstantZeroExpr(e.rhs));
    const allDiffZero = [...parsed.differentialEqs.values()].every((e) => isConstantZeroExpr(e.rhs));
    if (allAlgZero && allDiffZero) {
      g0Diags.push({
        code: "RLVR_ANTI_HACK_CONSTANT_ZERO",
        severity: "error",
        message: "Anti-hack violation: all model equations collapse to constant zero.",
      });
    }
  }

  const gate0: RlvrGateResult = {
    name: "gate0_parse_and_antihack",
    passed: g0Diags.filter((d) => d.severity === "error").length === 0,
    score: g0Diags.filter((d) => d.severity === "error").length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: {
      declarations: scanned.declarations.length,
      equations: scanned.equations.length,
      requiredSymbolCoverage: hackAudit.requiredSymbolCoverage,
    },
  };

  if (!gate0.passed) {
    return buildFailedVerdict({
      envName: env.name,
      dialect: "modelica",
      seed,
      failedGate: "gate0_parse_and_antihack",
      t0,
      gates: {
        gate0_parse_and_antihack: gate0,
        gate1_structural_blt: makeEmptyGate("gate1_structural_blt", w1),
        gate2_dynamic_simulation_stl: makeEmptyGate("gate2_dynamic_simulation_stl", w2),
      },
      diagnostics: [...g0Diags],
    });
  }

  // Gate 1: Balanced equations & general M6012 BLT algebraic loop detection
  const g1Diags: RlvrDiagnostic[] = [];
  const unknownVars = [...parsed.variables.keys()].filter((v) => !parsed.inputs.has(v));
  if (unknownVars.length > 0 && totalEqCount === 0 && scanned.equations.length === 0) {
    g1Diags.push({
      code: "M5001",
      severity: "error",
      message: `Model '${scanned.className}' declares ${unknownVars.length} unknown variable(s) but has 0 equations.`,
    });
  }

  const stateVars = new Set(parsed.differentialEqs.keys());
  const { topoOrder, cycleNodes } = analyzeBltAlgebraicDependencies(parsed.algebraicEqs, stateVars);

  if (cycleNodes.length > 0) {
    g1Diags.push({
      code: "M6012",
      severity: "error",
      message: `Algebraic loop detected in BLT structural analysis: ${cycleNodes.join(" -> ")}.`,
    });
  }

  const gate1: RlvrGateResult = {
    name: "gate1_structural_blt",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
    metrics: {
      algebraicEquations: parsed.algebraicEqs.size,
      differentialStates: stateVars.size,
      unknownVariables: unknownVars.length,
    },
  };

  if (!gate1.passed) {
    return buildFailedVerdict({
      envName: env.name,
      dialect: "modelica",
      seed,
      failedGate: "gate1_structural_blt",
      t0,
      gates: {
        gate0_parse_and_antihack: gate0,
        gate1_structural_blt: gate1,
        gate2_dynamic_simulation_stl: makeEmptyGate("gate2_dynamic_simulation_stl", w2),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    });
  }

  // Gate 2: Dynamic RK4 ODE simulation + StlMonitor evaluation
  const g2Diags: RlvrDiagnostic[] = [];
  const simGateSpec = env.rlvr.rubric.gateList?.find((g) => g.stlSpecs || g.stopTime !== undefined);
  const stopTime = simGateSpec?.stopTime ?? 5.0;
  const rawDt = simGateSpec?.dt ?? stopTime / 500;
  const steps = Math.min(2000, Math.max(50, Math.round(stopTime / Math.max(1e-6, rawDt))));
  const dt = stopTime / steps;

  const stateNames = [...parsed.differentialEqs.keys()].sort();
  const nStates = stateNames.length;
  const states = stateNames.map((s) => parsed.variables.get(s)?.start ?? 0.0);

  const baseEnv: Record<string, number> = {};
  for (const [k, v] of parsed.parameters.entries()) baseEnv[k] = v;
  for (const inp of parsed.inputs) {
    if (!(inp in baseEnv) && !parsed.algebraicEqs.has(inp)) {
      baseEnv[inp] = sampledParams[inp] ?? 1.0;
    }
  }

  const timeArr = new Float64Array(steps + 1);
  const trackedVars = [...new Set([...stateNames, ...topoOrder])];
  const signalArrays: Record<string, Float64Array> = {};
  for (const name of trackedVars) {
    signalArrays[name] = new Float64Array(steps + 1);
  }

  const evalSystem = (t: number, x: number[]): { dx: number[]; env: Record<string, number> } => {
    const evalEnv: Record<string, number> = { ...baseEnv, time: t };
    for (let i = 0; i < nStates; i++) {
      evalEnv[stateNames[i]!] = x[i]!;
    }
    for (const algVar of topoOrder) {
      const eq = parsed.algebraicEqs.get(algVar)!;
      evalEnv[algVar] = evalScalarExpr(eq.rhs, evalEnv);
    }
    const dx = new Array<number>(nStates);
    for (let i = 0; i < nStates; i++) {
      const eq = parsed.differentialEqs.get(stateNames[i]!)!;
      dx[i] = evalScalarExpr(eq.rhs, evalEnv);
    }
    return { dx, env: evalEnv };
  };

  let diverged = false;
  const tmpX = new Array<number>(nStates);

  for (let k = 0; k <= steps; k++) {
    const t = k * dt;
    timeArr[k] = t;
    const s1 = evalSystem(t, states);

    for (const name of trackedVars) {
      const val = s1.env[name] ?? NaN;
      signalArrays[name]![k] = val;
      if (!Number.isFinite(val) || Math.abs(val) > 1e9) {
        diverged = true;
      }
    }
    for (let i = 0; i < nStates; i++) {
      if (!Number.isFinite(s1.dx[i]!)) diverged = true;
    }
    if (diverged) break;
    if (k === steps) break;

    for (let i = 0; i < nStates; i++) tmpX[i] = states[i]! + 0.5 * dt * s1.dx[i]!;
    const s2 = evalSystem(t + 0.5 * dt, tmpX);

    for (let i = 0; i < nStates; i++) tmpX[i] = states[i]! + 0.5 * dt * s2.dx[i]!;
    const s3 = evalSystem(t + 0.5 * dt, tmpX);

    for (let i = 0; i < nStates; i++) tmpX[i] = states[i]! + dt * s3.dx[i]!;
    const s4 = evalSystem(t + dt, tmpX);

    for (let i = 0; i < nStates; i++) {
      states[i] = states[i]! + (dt / 6.0) * (s1.dx[i]! + 2.0 * s2.dx[i]! + 2.0 * s3.dx[i]! + s4.dx[i]!);
    }
  }

  let minRho: number | null = null;
  let stlRulesEvaluated = 0;

  if (diverged) {
    minRho = -1.0;
    g2Diags.push({
      code: "RLVR_SIM_DIVERGED",
      severity: "error",
      message: `Dynamic RK4 simulation of '${scanned.className}' diverged or produced non-finite values.`,
    });
  } else {
    const trace: TrajectoryTrace = { time: timeArr, signals: signalArrays };
    const stlRules: RlvrGeneralStlRule[] = [];
    for (const g of env.rlvr.rubric.gateList ?? []) {
      if (Array.isArray(g.stlSpecs)) {
        stlRules.push(...g.stlSpecs);
      }
    }

    if (stlRules.length > 0) {
      let worst = Infinity;
      for (const rule of stlRules) {
        if (!trace.signals[rule.signal]) {
          g2Diags.push({
            code: "RLVR_STL_MISSING_SIGNAL",
            severity: "error",
            message: `STL specification references unknown signal '${rule.signal}'.`,
          });
          worst = Math.min(worst, -1.0);
          continue;
        }
        const pred: StlFormula = StlMonitor.predicate(rule.signal, rule.op, rule.threshold);
        const interval: [number, number] = rule.interval ?? [0, stopTime];
        const formula: StlFormula =
          rule.kind === "eventually" ? StlMonitor.eventually(interval, pred) : StlMonitor.always(interval, pred);

        const evalRes = StlMonitor.evaluate(formula, trace);
        stlRulesEvaluated++;
        worst = Math.min(worst, evalRes.robustness);
        if (!evalRes.isSatisfied) {
          g2Diags.push({
            code: "RLVR_STL_VIOLATION",
            severity: "error",
            message:
              evalRes.diagnosticExplanation ??
              `STL rule (${rule.kind ?? "always"}[${interval[0]}, ${interval[1]}] ${rule.signal} ${rule.op} ${rule.threshold}) violated with rho=${evalRes.robustness.toFixed(4)}.`,
          });
        }
      }
      minRho = Number.isFinite(worst) ? Number(worst.toFixed(6)) : -1.0;
    } else {
      minRho = 1.0;
    }
  }

  const g2Passed = g2Diags.length === 0;
  const gate2: RlvrGateResult = {
    name: "gate2_dynamic_simulation_stl",
    passed: g2Passed,
    score: g2Passed ? 1.0 : 0.0,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      stopTime,
      steps,
      stateCount: nStates,
      diverged,
      stlRulesEvaluated,
      rho: minRho ?? 0,
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
  const passed = gate0.passed && gate1.passed && gate2.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "modelica",
    seed,
    passed,
    reward: totalReward,
    failedGate: gate2.passed ? null : "gate2_dynamic_simulation_stl",
    rho: minRho,
    minCornerRho: null,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_parse_and_antihack: gate0,
      gate1_structural_blt: gate1,
      gate2_dynamic_simulation_stl: gate2,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
  };
}
