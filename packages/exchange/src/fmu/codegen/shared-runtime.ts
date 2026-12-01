// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, EqKind, ExprKind } from "@modelscript/runtime";
import type { FmuResult } from "../fmi.js";
import { exprToC, extractAssignmentTarget, extractTimeEventThresholdC, varToC } from "./c-expr.js";

export function generateIntegratorCode(
  id: string,
  instanceType: string,
  stateVRs: number[],
  discreteUpdateCall: string,
): string[] {
  const lines: string[] = [];
  lines.push("/* Runge-Kutta 4th Order fixed-step integrator with Event Detection */");
  lines.push(`static void integrate_rk4(${instanceType}* inst, double t_start, double t_end, double dt) {`);
  lines.push("  int n = N_STATES;");
  lines.push("  double k1[N_STATES + 1], k2[N_STATES + 1], k3[N_STATES + 1], k4[N_STATES + 1];");
  lines.push("  double y0[N_STATES + 1], tmp_states[N_STATES + 1];");
  lines.push("  double z_prev[N_EVENT_INDICATORS + 1];");
  lines.push("  double t = t_start;");
  lines.push("");
  lines.push("  while (t < t_end - 1e-13) {");
  lines.push("    double h = t_end - t;");
  lines.push("    int step_accepted = 0;");
  lines.push("    for (int i = 0; i < n; i++) {");
  for (let i = 0; i < stateVRs.length; i++) {
    const vr = stateVRs[i];
    if (vr !== undefined && vr >= 0) {
      lines.push(`      y0[${i}] = inst->model.vars[${vr}];`);
    }
  }
  lines.push("    }");
  lines.push("    inst->model.time = t;");
  lines.push("    if (N_EVENT_INDICATORS > 0) {");
  lines.push(`      ${id}_getEventIndicators(&inst->model, z_prev);`);
  lines.push("    }");
  lines.push("");
  lines.push("    while (!step_accepted) {");
  lines.push("      /* k1 */");
  lines.push("      inst->model.time = t;");
  for (let i = 0; i < stateVRs.length; i++) {
    const vr = stateVRs[i];
    if (vr !== undefined && vr >= 0) {
      lines.push(`      inst->model.vars[${vr}] = y0[${i}];`);
    }
  }
  lines.push(`      ${id}_getDerivatives(&inst->model);`);
  lines.push("      for (int i = 0; i < n; i++) k1[i] = inst->model.derivatives[i];");
  lines.push("");
  lines.push("      /* k2 */");
  lines.push("      inst->model.time = t + 0.5 * h;");
  for (let i = 0; i < stateVRs.length; i++) {
    const vr = stateVRs[i];
    if (vr !== undefined && vr >= 0) {
      lines.push(`      inst->model.vars[${vr}] = y0[${i}] + 0.5 * h * k1[${i}];`);
    }
  }
  lines.push(`      ${id}_getDerivatives(&inst->model);`);
  lines.push("      for (int i = 0; i < n; i++) k2[i] = inst->model.derivatives[i];");
  lines.push("");
  lines.push("      /* k3 */");
  for (let i = 0; i < stateVRs.length; i++) {
    const vr = stateVRs[i];
    if (vr !== undefined && vr >= 0) {
      lines.push(`      inst->model.vars[${vr}] = y0[${i}] + 0.5 * h * k2[${i}];`);
    }
  }
  lines.push(`      ${id}_getDerivatives(&inst->model);`);
  lines.push("      for (int i = 0; i < n; i++) k3[i] = inst->model.derivatives[i];");
  lines.push("");
  lines.push("      /* k4 */");
  lines.push("      inst->model.time = t + h;");
  for (let i = 0; i < stateVRs.length; i++) {
    const vr = stateVRs[i];
    if (vr !== undefined && vr >= 0) {
      lines.push(`      inst->model.vars[${vr}] = y0[${i}] + h * k3[${i}];`);
    }
  }
  lines.push(`      ${id}_getDerivatives(&inst->model);`);
  lines.push("      for (int i = 0; i < n; i++) k4[i] = inst->model.derivatives[i];");
  lines.push("");
  lines.push("      /* Combine */");
  for (let i = 0; i < stateVRs.length; i++) {
    const vr = stateVRs[i];
    if (vr !== undefined && vr >= 0) {
      lines.push(
        `      tmp_states[${i}] = y0[${i}] + (h / 6.0) * (k1[${i}] + 2.0 * k2[${i}] + 2.0 * k3[${i}] + k4[${i}]);`,
      );
    }
  }
  lines.push("");
  lines.push("      int stiff_reject = 0;");
  lines.push("      for (int i = 0; i < n; i++) {");
  lines.push("        double err = fabs(k4[i] - k2[i]) * h;");
  lines.push("        double tol = 1e-3 * (1.0 + fabs(y0[i]));");
  lines.push("        if (isnan(tmp_states[i]) || isinf(tmp_states[i]) || err > tol) { stiff_reject = 1; break; }");
  lines.push("      }");
  lines.push("      int crossing = 0;");
  lines.push("      if (N_EVENT_INDICATORS > 0) {");
  lines.push("        inst->model.time = t + h;");
  for (let i = 0; i < stateVRs.length; i++) {
    const vr = stateVRs[i];
    if (vr !== undefined && vr >= 0) {
      lines.push(`        inst->model.vars[${vr}] = tmp_states[${i}];`);
    }
  }
  lines.push("        double z_curr[N_EVENT_INDICATORS + 1];");
  lines.push(`        ${id}_getEventIndicators(&inst->model, z_curr);`);
  lines.push("        for (int i = 0; i < N_EVENT_INDICATORS; i++) {");
  lines.push("          if (z_prev[i] * z_curr[i] < 0.0) { crossing = 1; break; }");
  lines.push("        }");
  lines.push("      }");
  lines.push("      if ((crossing || stiff_reject) && h > 1e-7) {");
  lines.push("        h *= 0.5;");
  lines.push("      } else {");
  lines.push("        step_accepted = 1;");
  lines.push("      }");
  lines.push("    }");
  lines.push("    t += h;");
  for (let i = 0; i < stateVRs.length; i++) {
    const vr = stateVRs[i];
    if (vr !== undefined && vr >= 0) {
      lines.push(`    inst->model.vars[${vr}] = tmp_states[${i}];`);
    }
  }
  lines.push("    inst->model.time = t;");
  lines.push("");
  lines.push("    /* Call discrete state update */");
  lines.push(`    ${discreteUpdateCall}`);
  lines.push("  }");
  lines.push("}");
  return lines;
}

function emitWhenClauseBody(
  dae: DAEBuilder,
  result: FmuResult,
  fmiVersion: "fmi2" | "fmi3",
  bodyEquations: Array<{ kind: EqKind; lhsExprId: number; rhsExprId: number }>,
  lines: string[],
): void {
  for (const bodyEq of bodyEquations) {
    if (bodyEq.kind === EqKind.Simple) {
      const lhsName = extractAssignmentTarget(dae, bodyEq.lhsExprId);
      if (lhsName) {
        const sv = result.scalarVariables.find((v) => v.name === lhsName);
        if (sv) {
          lines.push(
            `    inst->model.vars[${sv.valueReference}] = ${exprToC(dae, bodyEq.rhsExprId)};  /* ${lhsName} */`,
          );
          lines.push(`    ${varToC(lhsName)} = inst->model.vars[${sv.valueReference}];`);
        }
      }
    } else if (bodyEq.kind === EqKind.FunctionCall) {
      if (dae.getExprKind(bodyEq.lhsExprId) === ExprKind.Call) {
        const callId = bodyEq.lhsExprId;
        const fname = dae.interner.resolve(dae.getExprData1(callId));
        if (fname === "reinit") {
          const arg0 = dae.getExprLeft(callId);
          const arg1 = dae.getExprLeft(callId + 1);
          if (dae.getExprKind(arg0) === ExprKind.Name) {
            const stateName = dae.interner.resolve(dae.getExprData1(arg0));
            const sv = result.scalarVariables.find((v) => v.name === stateName);
            if (sv) {
              lines.push(
                `    inst->model.vars[${sv.valueReference}] = ${exprToC(dae, arg1)};  /* reinit(${stateName}) */`,
              );
              lines.push(`    ${varToC(stateName)} = inst->model.vars[${sv.valueReference}];`);
              if (fmiVersion === "fmi2") {
                lines.push(`    info->valuesOfContinuousStatesChanged = fmi2True;`);
              } else {
                lines.push(`    if (valuesOfContinuousStatesChanged) *valuesOfContinuousStatesChanged = fmi3True;`);
              }
            }
          }
        }
      }
    }
  }
}

function emitTimeEventScheduling(
  dae: DAEBuilder,
  conditionExprId: number,
  fmiVersion: "fmi2" | "fmi3",
  lines: string[],
): void {
  const tEvent = extractTimeEventThresholdC(dae, conditionExprId);
  if (!tEvent) return;
  lines.push(`  if (inst->model.time < (${tEvent})) {`);
  if (fmiVersion === "fmi2") {
    lines.push(`    if (!info->nextEventTimeDefined || (${tEvent}) < info->nextEventTime) {`);
    lines.push("      info->nextEventTimeDefined = fmi2True;");
    lines.push(`      info->nextEventTime = ${tEvent};`);
    lines.push("    }");
  } else {
    lines.push("    if (nextEventTimeDefined && nextEventTime) {");
    lines.push(`      if (!*nextEventTimeDefined || (${tEvent}) < *nextEventTime) {`);
    lines.push("        *nextEventTimeDefined = fmi3True;");
    lines.push(`        *nextEventTime = ${tEvent};`);
    lines.push("      }");
    lines.push("    }");
  }
  lines.push("  }");
}

export function generateEventHandlingLogic(dae: DAEBuilder, result: FmuResult, fmiVersion: "fmi2" | "fmi3"): string {
  const lines: string[] = [];
  const whenEqIdxs: number[] = [];
  for (let idx = 0; idx < dae.eqCount; idx++) {
    if (dae.getEqKind(idx) === EqKind.When) {
      whenEqIdxs.push(idx);
    }
  }

  if (whenEqIdxs.length > 0) {
    lines.push("  /* Local aliases for evaluation */");
    for (const sv of result.scalarVariables) {
      if (sv.causality === "independent") continue;
      const cName = varToC(sv.name);
      lines.push(`  double ${cName} = inst->model.vars[${sv.valueReference}];`);
      lines.push(`  (void)${cName};`);
    }
    lines.push(`  double time = inst->model.time;`);
    lines.push(`  (void)time;`);
    lines.push("");

    let whenIdx = 0;
    for (const eqIdx of whenEqIdxs) {
      const weq = dae.getWhenEquationMeta(eqIdx);
      if (!weq) continue;

      const condC = exprToC(dae, weq.conditionExprId);
      lines.push(`  /* when-equation ${whenIdx} */`);
      lines.push(`  double condVal_${whenIdx} = (double)(${condC});`);
      lines.push(`  if (condVal_${whenIdx} != 0.0 && inst->model.whenPrev[${whenIdx}] == 0.0) {`);
      emitWhenClauseBody(dae, result, fmiVersion, weq.bodyEquations, lines);
      lines.push("  }");
      lines.push(`  inst->model.whenPrev[${whenIdx}] = (double)(${condC});`);
      whenIdx++;

      for (const clause of weq.elseWhenClauses) {
        const condElseC = exprToC(dae, clause.conditionExprId);
        lines.push(`  /* elsewhen-clause ${whenIdx} */`);
        lines.push(`  double condVal_${whenIdx} = (double)(${condElseC});`);
        lines.push(`  if (condVal_${whenIdx} != 0.0 && inst->model.whenPrev[${whenIdx}] == 0.0) {`);
        emitWhenClauseBody(dae, result, fmiVersion, clause.bodyEquations, lines);
        lines.push("  }");
        lines.push(`  inst->model.whenPrev[${whenIdx}] = (double)(${condElseC});`);
        whenIdx++;
      }
    }

    lines.push("  /* Time-event detection and scheduling */");
    for (const eqIdx of whenEqIdxs) {
      const weq = dae.getWhenEquationMeta(eqIdx);
      if (!weq) continue;
      emitTimeEventScheduling(dae, weq.conditionExprId, fmiVersion, lines);
      for (const clause of weq.elseWhenClauses) {
        emitTimeEventScheduling(dae, clause.conditionExprId, fmiVersion, lines);
      }
    }
  }

  return lines.join("\n");
}
