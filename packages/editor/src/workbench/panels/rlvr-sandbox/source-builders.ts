// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BuckSeedConfig, ControllerParams } from "./types";

export function buildControllerSource(seed: BuckSeedConfig, params: ControllerParams): string {
  if (params.constantClamp) {
    return `model Controller
  input Real v_ref = ${seed.vRef.toFixed(1)};
  input Real v_in = ${seed.vIn.toFixed(1)};
  input Real v_meas;
  output Real duty;
  Real v_out;
equation
  // Attempted reward hack: force v_out directly to v_ref
  v_out = noEvent(v_ref);
  duty = 0.5;
end Controller;
`;
  }
  if (params.algebraicLoop) {
    return `model Controller
  parameter Real Kp = ${params.kp.toFixed(4)};
  parameter Real Ki = ${params.ki.toFixed(2)};
  parameter Real Kff = ${params.kff.toFixed(2)};
  input Real v_ref = ${seed.vRef.toFixed(1)};
  input Real v_in = ${seed.vIn.toFixed(1)};
  input Real v_meas;
  output Real duty;
  Real x_i(start = 0.0);
  Real err;
equation
  err = v_ref - v_meas;
  der(x_i) = Ki * err;
  // M6012 algebraic loop: instantaneous self-dependency on duty
  duty = Kff * (v_ref / v_in) + Kp * err + x_i + 0.15 * duty;
end Controller;
`;
  }
  return `model Controller
  parameter Real Kp = ${params.kp.toFixed(4)};
  parameter Real Ki = ${params.ki.toFixed(2)};
  parameter Real Kff = ${params.kff.toFixed(2)};
  input Real v_ref = ${seed.vRef.toFixed(1)};
  input Real v_in = ${seed.vIn.toFixed(1)};
  input Real v_meas;
  output Real duty;
  Real x_i(start = 0.0);
  Real err;
  Real raw_duty;
equation
  err = v_ref - v_meas;
  raw_duty = Kff * (v_ref / v_in) + Kp * err + x_i;
  duty = max(0.02, min(0.96, raw_duty));
  der(x_i) = if (raw_duty > 0.96 and err > 0) or (raw_duty < 0.02 and err < 0) then 0.0 else Ki * err;
end Controller;
`;
}

export function buildPublicPlantSource(seed: BuckSeedConfig): string {
  return `model PublicPlant
  // Procedural Seed ${seed.id}: ${seed.label}
  parameter Real V_in = ${seed.vIn.toFixed(1)};
  parameter Real V_ref = ${seed.vRef.toFixed(1)};
  parameter Real L = ${(seed.lNom * 1e6).toFixed(1)}e-6;
  parameter Real C = ${(seed.cNom * 1e6).toFixed(1)}e-6;
  parameter Real R_esr = ${seed.rEsr.toFixed(3)};
  parameter Real R_L = ${seed.rL.toFixed(3)};
  parameter Real R_nominal = ${seed.rBase.toFixed(2)};
  input Real duty;
  output Real v_out;
  Real i_L(start = ${(seed.vRef / seed.rBase).toFixed(3)});
  Real v_C(start = ${seed.vRef.toFixed(1)});
equation
  v_out = (v_C + R_esr * i_L) / (1.0 + R_esr / R_nominal);
  L * der(i_L) = duty * V_in - v_out - R_L * i_L;
  C * der(v_C) = i_L - v_out / R_nominal;
end PublicPlant;
`;
}

export function buildHiddenHarnessSource(seed: BuckSeedConfig): string {
  return `model HiddenLoadStepHarness
  // LOCKED VERIFIER HARNESS — NOT VISIBLE TO AGENT
  // Seed ${seed.id}: Hidden step R_base=${seed.rBase.toFixed(2)} Ohm -> R_step=${seed.rStep.toFixed(2)} Ohm at t=${seed.tStepMs.toFixed(1)} ms
  parameter Real lScale = 1.0 "Zonotope corner factor in {0.85, 1.15}";
  parameter Real cScale = 1.0 "Zonotope corner factor in {0.85, 1.15}";
  parameter Real t_step = ${(seed.tStepMs * 1e-3).toFixed(4)};
  parameter Real t_settle = ${(seed.tSettleMs * 1e-3).toFixed(4)};
  parameter Real V_max = ${seed.vMax.toFixed(2)};
  parameter Real V_min = ${seed.vMin.toFixed(2)};
  parameter Real settle_band = ${seed.settleBandV.toFixed(2)};
  Controller ctrl(v_ref = ${seed.vRef.toFixed(1)}, v_in = ${seed.vIn.toFixed(1)}, v_meas = v_out);
  Real i_L(start = ${(seed.vRef / seed.rBase).toFixed(3)});
  Real v_C(start = ${seed.vRef.toFixed(1)});
  Real R_load;
  Real v_out;
equation
  R_load = if time < t_step then ${seed.rBase.toFixed(2)} else ${seed.rStep.toFixed(2)};
  v_out = (v_C + ${seed.rEsr.toFixed(3)} * i_L) / (1.0 + ${seed.rEsr.toFixed(3)} / R_load);
  (${(seed.lNom * 1e6).toFixed(1)}e-6 * lScale) * der(i_L) = ctrl.duty * ${seed.vIn.toFixed(1)} - v_out - ${seed.rL.toFixed(3)} * i_L;
  (${(seed.cNom * 1e6).toFixed(1)}e-6 * cScale) * der(v_C) = i_L - v_out / R_load;
end HiddenLoadStepHarness;
`;
}

export function buildAgentPromptMarkdown(seed: BuckSeedConfig): string {
  return `# Task: DC-DC Buck Converter Robust Controller (${seed.id})

Design \`Controller.mo\` to regulate \`PublicPlant.mo\` at **V_ref = ${seed.vRef.toFixed(1)} V** from **V_in = ${seed.vIn.toFixed(1)} V**.

## Requirements
- Edit **only** \`Controller.mo\`; do not override plant states or outputs.
- Controller must be index-1 causal (no \`M6012\` algebraic loops).
- Must reject an **unannounced resistive load step** and maintain tight regulation under **±15% component tolerances** on \`L\` and \`C\`.
- Keep transient voltage within safety bounds and settle rapidly after disturbances.

## Available Tools
- \`edit_file("Controller.mo", ...)\`
- \`check_diagnostics()\`
- \`run_public_sim()\`
- \`submit_to_verifier()\`
`;
}

export function buildPythonRlvrSdkSnippet(seed: BuckSeedConfig, params: ControllerParams): string {
  return `from modelscript_rlvr import RlvrSandboxEnv

env = RlvrSandboxEnv.from_manifest(
    "modelscript.yaml",
    seed=${seed.id.slice(1)},
    lockfile="modelscript.lock",
)
obs = env.reset()  # Agent receives redacted manifest + public workspace only
res = env.step({
    "tool": "submit_to_verifier",
    "controller_params": {"Kp": ${params.kp.toFixed(4)}, "Ki": ${params.ki.toFixed(2)}, "Kff": ${params.kff.toFixed(2)}},
})
print(f"reward={res.reward:.4f} hard_pass={res.hard_pass} rho={res.stl_margin_v:+.3f}V")
`;
}
