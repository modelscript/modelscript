// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Self-contained browser-local harness-native demo presets & pairwise RLHF/DPO helper
 * for the 5-stage WebGPU SLM Studio.
 */

import type { QaTrainingExample } from "@modelscript/webgpu-slm";

export type HarnessDemoPresetId = "modelica-pid" | "spice-buck" | "scad-bracket" | "active-editor";

export interface HarnessRlhfCandidate {
  id: "A" | "B";
  label: string;
  summary: string;
  toolCalls: string[];
  code: string;
  passedGates: number;
  reward: number;
}

export interface HarnessSftExample {
  prompt: string;
  completion: string;
  dialect: string;
}

export interface HarnessRlvrPromptSpec {
  envId: string;
  dialect: string;
  prompt: string;
  publicFiles: Record<string, string>;
  hiddenFiles: Record<string, string>;
  requiredSymbols: string[];
}

export interface HarnessRlhfPairSeed {
  prompt: string;
  candidateA: HarnessRlhfCandidate;
  candidateB: HarnessRlhfCandidate;
}

export interface HarnessDemoPreset {
  id: HarnessDemoPresetId;
  label: string;
  dialect: string;
  faultedSource: string;
  pretrainHarnessCorpus: string[];
  sftHarnessExamples: HarnessSftExample[];
  rlvrHarnessPrompt: HarnessRlvrPromptSpec;
  rlhfPairSeed: HarnessRlhfPairSeed;
  liveTestPrompt: string;
}

export interface HarnessRlhfPreferenceUpdate {
  chosenQa: QaTrainingExample[];
  preferenceMargin: number;
  summary: string;
  chosenId: "A" | "B";
  rejectedId: "A" | "B";
}

const MODELICA_PID_FAULTED = [
  "model PidController",
  '  parameter Real kp(unit = "") = 2.4;',
  "  parameter Real ki = 0.8;",
  "  Real r = 1.0;",
  "  Real y(start = 0.0);",
  "  Real u;",
  "equation",
  "  u = kp * (r - y;",
  "  der(y) = u - 0.5 * y;",
  "end PidController;",
].join("\n");

const MODELICA_PID_REPAIRED = [
  "model PidController",
  '  parameter Real kp(unit = "1", min = 0.0) = 2.4;',
  '  parameter Real ki(unit = "1/s", min = 0.0) = 0.8;',
  '  parameter Real kd(unit = "s", min = 0.0) = 0.15;',
  '  Real r(unit = "1") = 1.0;',
  '  Real y(start = 0.0, unit = "1");',
  '  Real i_err(start = 0.0, unit = "s");',
  '  Real u(unit = "1");',
  "equation",
  "  der(i_err) = r - y;",
  "  u = kp * (r - y) + ki * i_err + kd * der(r - y);",
  "  der(y) = 0.8 * u - 0.5 * y;",
  "end PidController;",
].join("\n");

const MODELICA_PID_SUBOPTIMAL = [
  "model PidController",
  '  parameter Real kp(unit = "1", min = 0.0) = 1.2;',
  '  parameter Real ki(unit = "1/s", min = 0.0) = 0.0;',
  '  Real r(unit = "1") = 1.0;',
  '  Real y(start = 0.0, unit = "1");',
  '  Real u(unit = "1");',
  "equation",
  "  u = kp * (r - y);",
  "  der(y) = u - 0.5 * y;",
  "end PidController;",
].join("\n");

const SPICE_BUCK_FAULTED = [
  "* 48V to 12V Synchronous Buck Converter (Faulted)",
  ".param Vin=48.0 D=0.25",
  "V_in in 0 DC {Vin}",
  "S_hs in sw ctrl 0 SWMOD",
  ".tran 10u 5m",
  "* Missing LC output filter (L1, C1) and load Rload",
  ".end",
].join("\n");

const SPICE_BUCK_REPAIRED = [
  "* 48V to 12V Synchronous Buck Converter (Verified)",
  ".param Vin=48.0 D=0.25 Fsw=100k",
  "V_in in 0 DC {Vin}",
  "V_ctrl ctrl 0 PULSE(0 5 0 10n 10n {D/Fsw} {1/Fsw})",
  "S_hs in sw ctrl 0 SWMOD",
  "D_ls 0 sw DMOD",
  "L1 sw Vout 47u",
  "C1 Vout 0 100u IC=12.0",
  "Rload Vout 0 6.0",
  ".model SWMOD SW(Ron=0.02 Roff=1e6 Vt=2.5)",
  ".model DMOD D(Ron=0.03 Vf=0.4)",
  ".tran 10u 5m UIC",
  ".end",
].join("\n");

const SPICE_BUCK_SUBOPTIMAL = [
  "* 48V to 12V Buck Converter (Unfiltered Stub)",
  ".param Vin=48.0 D=0.25",
  "V_in in 0 DC {Vin}",
  "S_hs in sw ctrl 0 SWMOD",
  "L1 sw out 47u",
  "R1 out 0 6.0",
  ".model SWMOD SW(Ron=0.05 Roff=1e6 Vt=2.5)",
  ".tran 10u 5m",
  ".end",
].join("\n");

const SCAD_BRACKET_FAULTED = [
  "// Parametric L-Bracket (Faulted zero-volume degenerate primitive)",
  "bracket_w = 40;",
  "thickness = 4;",
  "cube([0, 0, 0]);",
].join("\n");

const SCAD_BRACKET_REPAIRED = [
  "// Parametric L-Bracket with M6 Clearance Bore",
  "bracket_w = 40;",
  "bracket_h = 32;",
  "thickness = 4;",
  "bolt_d = 6.4;",
  "difference() {",
  "  union() {",
  "    cube([bracket_w, bracket_w, thickness]);",
  "    cube([bracket_w, thickness, bracket_h]);",
  "  }",
  "  translate([bracket_w / 2, bracket_w * 0.65, -1])",
  "    cylinder(h = thickness + 2, d = bolt_d, $fn = 32);",
  "}",
].join("\n");

const SCAD_BRACKET_SUBOPTIMAL = [
  "// Parametric Plate (Missing upright flange & bolt bore)",
  "bracket_w = 40;",
  "thickness = 4;",
  "cube([bracket_w, bracket_w, thickness]);",
].join("\n");

function inferDialectFromText(text: string): string {
  const lower = text.toLowerCase();
  if (/\b(?:cube|cylinder|sphere|difference|translate)\s*\(/.test(lower) || /\bscad\b/.test(lower)) {
    return "scad";
  }
  if (/\.tran\b|\.param\b|\.subckt\b|\bspice\b/.test(lower)) {
    return "spice";
  }
  return "modelica";
}

function fileNameForDialect(dialect: string): string {
  const d = dialect.trim().toLowerCase();
  if (d === "spice") return "active_circuit.sp";
  if (d === "scad" || d === "openscad") return "active_part.scad";
  if (d === "sysml2") return "active_system.sysml";
  return "active_model.mo";
}

function buildActiveEditorCandidates(
  dialect: string,
  source: string,
): {
  faultedSource: string;
  repairedSource: string;
  suboptimalSource: string;
  requiredSymbols: string[];
} {
  const trimmed = source.trim();
  const d = dialect.trim().toLowerCase();

  if (d === "spice") {
    const faultedSource = trimmed.length > 0 ? trimmed : SPICE_BUCK_FAULTED;
    return {
      faultedSource,
      repairedSource: SPICE_BUCK_REPAIRED,
      suboptimalSource: SPICE_BUCK_SUBOPTIMAL,
      requiredSymbols: ["L1", "C1", "Rload", "Vout"],
    };
  }

  if (d === "scad" || d === "openscad") {
    const faultedSource = trimmed.length > 0 ? trimmed : SCAD_BRACKET_FAULTED;
    return {
      faultedSource,
      repairedSource: SCAD_BRACKET_REPAIRED,
      suboptimalSource: SCAD_BRACKET_SUBOPTIMAL,
      requiredSymbols: ["difference", "cube", "cylinder", "bracket_w"],
    };
  }

  const faultedSource =
    trimmed.length > 0
      ? trimmed
      : [
          "model ActivePlant",
          '  parameter Real tau(unit = "") = 0.5;',
          "  Real x(start = 1.0);",
          "equation",
          "  tau * der(x = -x;",
          "end ActivePlant;",
        ].join("\n");

  const repairedSource =
    trimmed.length > 0 && /\bkp\b|\bPid/i.test(trimmed)
      ? MODELICA_PID_REPAIRED
      : [
          "model VerifiedActivePlant",
          '  parameter Real R(unit = "Ohm", min = 1e-6) = 100.0;',
          '  parameter Real C(unit = "F", min = 1e-9) = 0.01;',
          '  Real v(start = 5.0, unit = "V");',
          '  Real i(unit = "A");',
          "equation",
          "  i = v / R;",
          "  R * C * der(v) + v = 0.0;",
          "end VerifiedActivePlant;",
        ].join("\n");

  const suboptimalSource = [
    "model ActivePlantStub",
    '  parameter Real R(unit = "Ohm") = 100.0;',
    '  Real v(start = 5.0, unit = "V");',
    "equation",
    "  R * der(v) + v = 0.0;",
    "end ActivePlantStub;",
  ].join("\n");

  return {
    faultedSource,
    repairedSource,
    suboptimalSource,
    requiredSymbols: /\bkp\b|\bPid/i.test(repairedSource) ? ["kp", "ki", "kd", "der"] : ["R", "C", "der", "v"],
  };
}

export function getHarnessDemoPreset(
  id: HarnessDemoPresetId,
  activeDialect: string,
  activeSource: string,
): HarnessDemoPreset {
  if (id === "modelica-pid") {
    return {
      id: "modelica-pid",
      label: "Modelica PID",
      dialect: "modelica",
      faultedSource: MODELICA_PID_FAULTED,
      pretrainHarnessCorpus: [
        [
          "User: Repair PidController.mo so all 4 formal gates pass.",
          '<tool_call>{"tool":"check_diagnostics","args":{"path":"PidController.mo"}}</tool_call>',
          '<tool_result>{"ok":false,"errors":["Gate 1: unbalanced delimiter at u = kp * (r - y;","Gate 2: empty unit string on kp"]}</tool_result>',
          '<tool_call>{"tool":"apply_patch","args":{"path":"PidController.mo","content":' +
            JSON.stringify(MODELICA_PID_REPAIRED) +
            "}}</tool_call>",
          '<tool_result>{"ok":true,"applied":true}</tool_result>',
          '<tool_call>{"tool":"run_public_sim","args":{"stopTime":5.0}}</tool_call>',
          '<tool_result>{"ok":true,"settlingTimeSec":1.42,"overshootPct":3.1}</tool_result>',
          '<tool_call>{"tool":"submit","args":{}}</tool_call>',
          '<tool_result>{"passedGates":4,"reward":1.0}</tool_result>',
        ].join("\n"),
        [
          "model ThermalRC_CleanRoom",
          '  parameter Real R(unit = "Ohm", min = 1e-6) = 100.0;',
          '  parameter Real C(unit = "F", min = 1e-9) = 0.01;',
          '  Real v(start = 5.0, unit = "V");',
          "equation",
          "  R * C * der(v) + v = 0.0;",
          "end ThermalRC_CleanRoom;",
        ].join("\n"),
      ],
      sftHarnessExamples: [
        {
          dialect: "modelica",
          prompt: "Fix syntax, QUDV units, and derivative damping in PidController.mo using harness tools.",
          completion: [
            '<tool_call>{"tool":"check_diagnostics","args":{"path":"PidController.mo"}}</tool_call>',
            '<tool_result>{"ok":false,"diagnostics":["Unbalanced parenthesis","Empty unit=\\"\\"","Missing kd derivative term"]}</tool_result>',
            '<tool_call>{"tool":"apply_patch","args":{"path":"PidController.mo","patch":"add units + der(i_err) + kd*der(r-y)"}}</tool_call>',
            '<tool_result>{"ok":true}</tool_result>',
            '<tool_call>{"tool":"run_public_sim","args":{"stopTime":5.0}}</tool_call>',
            '<tool_result>{"ok":true,"overshootPct":3.1,"steadyStateError":0.0}</tool_result>',
            '<tool_call>{"tool":"submit","args":{}}</tool_call>',
            MODELICA_PID_REPAIRED,
          ].join("\n"),
        },
        {
          dialect: "modelica",
          prompt: "Verify closed-loop DAE balance and physical units for a Modelica PID controller.",
          completion: [
            '<tool_call>{"tool":"check_diagnostics","args":{"path":"PidController.mo"}}</tool_call>',
            '<tool_result>{"ok":true,"passedGates":4}</tool_result>',
            '<tool_call>{"tool":"submit","args":{}}</tool_call>',
            MODELICA_PID_REPAIRED,
          ].join("\n"),
        },
      ],
      rlvrHarnessPrompt: {
        envId: "modelscript/modelica-pid-control",
        dialect: "modelica",
        prompt:
          "Repair PidController.mo: enforce QUDV units, balanced syntax, and kp/ki/kd integral-derivative feedback.",
        publicFiles: { "PidController.mo": MODELICA_PID_FAULTED },
        hiddenFiles: {
          "CornerCheck.mo": "model CornerCheck\n  PidController ctrl(kp=2.4, ki=0.8, kd=0.15);\nend CornerCheck;\n",
        },
        requiredSymbols: ["kp", "ki", "kd", "der"],
      },
      rlhfPairSeed: {
        prompt:
          "Repair PidController.mo for zero steady-state error, bounded overshoot, and 4/4 formal gate compliance.",
        candidateA: {
          id: "A",
          label: "Full PID + QUDV Units",
          summary: "Repairs unbalanced parenthesis, adds SI units, integral state i_err, and derivative gain kd.",
          toolCalls: ["check_diagnostics", "apply_patch", "run_public_sim", "submit"],
          code: MODELICA_PID_REPAIRED,
          passedGates: 4,
          reward: 1.0,
        },
        candidateB: {
          id: "B",
          label: "P-Only Proportional Stub",
          summary: "Fixes syntax only; omits derivative gain kd and leaves steady-state offset.",
          toolCalls: ["check_diagnostics", "apply_patch", "submit"],
          code: MODELICA_PID_SUBOPTIMAL,
          passedGates: 4,
          reward: 0.875,
        },
      },
      liveTestPrompt: "Repair PidController.mo so kp, ki, kd, units, and der(y) satisfy all 4 formal gates.",
    };
  }

  if (id === "spice-buck") {
    return {
      id: "spice-buck",
      label: "SPICE Buck",
      dialect: "spice",
      faultedSource: SPICE_BUCK_FAULTED,
      pretrainHarnessCorpus: [
        [
          "User: Repair buck_converter.sp for 48V->12V regulation.",
          '<tool_call>{"tool":"check_diagnostics","args":{"path":"buck_converter.sp"}}</tool_call>',
          '<tool_result>{"ok":false,"errors":["Missing LC output filter L1/C1 and load Rload"]}</tool_result>',
          '<tool_call>{"tool":"apply_patch","args":{"path":"buck_converter.sp","content":' +
            JSON.stringify(SPICE_BUCK_REPAIRED) +
            "}}</tool_call>",
          '<tool_result>{"ok":true,"applied":true}</tool_result>',
          '<tool_call>{"tool":"run_public_sim","args":{"analysis":"tran"}}</tool_call>',
          '<tool_result>{"ok":true,"voutSteadyV":12.01,"rippleMv":18.4}</tool_result>',
          '<tool_call>{"tool":"submit","args":{}}</tool_call>',
          '<tool_result>{"passedGates":4,"reward":1.0}</tool_result>',
        ].join("\n"),
        SPICE_BUCK_REPAIRED,
      ],
      sftHarnessExamples: [
        {
          dialect: "spice",
          prompt: "Repair buck_converter.sp by adding LC filter L1, C1, freewheeling diode D_ls, and load Rload.",
          completion: [
            '<tool_call>{"tool":"check_diagnostics","args":{"path":"buck_converter.sp"}}</tool_call>',
            '<tool_result>{"ok":false,"diagnostics":["Missing L1/C1 output filter","Missing Rload termination"]}</tool_result>',
            '<tool_call>{"tool":"apply_patch","args":{"path":"buck_converter.sp","patch":"insert L1, C1, Rload, SWMOD, DMOD"}}</tool_call>',
            '<tool_result>{"ok":true}</tool_result>',
            '<tool_call>{"tool":"run_public_sim","args":{"analysis":"tran"}}</tool_call>',
            '<tool_result>{"ok":true,"voutSteadyV":12.01,"rippleMv":18.4}</tool_result>',
            '<tool_call>{"tool":"submit","args":{}}</tool_call>',
            SPICE_BUCK_REPAIRED,
          ].join("\n"),
        },
      ],
      rlvrHarnessPrompt: {
        envId: "modelscript/spice-buck-converter",
        dialect: "spice",
        prompt: "Repair buck_converter.sp with L1, C1, Rload, Vout, and valid .tran simulation.",
        publicFiles: { "buck_converter.sp": SPICE_BUCK_FAULTED },
        hiddenFiles: {
          "load_step_corner.sp": "* Hidden load step corner\nRstep Vout 0 3.0\n",
        },
        requiredSymbols: ["L1", "C1", "Rload", "Vout"],
      },
      rlhfPairSeed: {
        prompt: "Design verified 48V->12V buck converter netlist with low ripple at Vout.",
        candidateA: {
          id: "A",
          label: "Complete LC Buck + Models",
          summary: "Includes L1=47uH, C1=100uF, Rload=6 Ohm, freewheeling diode, and switch/diode .model cards.",
          toolCalls: ["check_diagnostics", "apply_patch", "run_public_sim", "submit"],
          code: SPICE_BUCK_REPAIRED,
          passedGates: 4,
          reward: 1.0,
        },
        candidateB: {
          id: "B",
          label: "Unfiltered RL Stub",
          summary: "Omits output capacitor C1 and Vout node, causing excessive switching ripple.",
          toolCalls: ["check_diagnostics", "apply_patch", "submit"],
          code: SPICE_BUCK_SUBOPTIMAL,
          passedGates: 4,
          reward: 0.625,
        },
      },
      liveTestPrompt: "Repair buck_converter.sp with L1, C1, Rload, Vout, and .tran 10u 5m UIC.",
    };
  }

  if (id === "scad-bracket") {
    return {
      id: "scad-bracket",
      label: "OpenSCAD Bracket",
      dialect: "scad",
      faultedSource: SCAD_BRACKET_FAULTED,
      pretrainHarnessCorpus: [
        [
          "User: Repair bracket.scad to eliminate zero-volume cube([0,0,0]) and add M6 bolt bore.",
          '<tool_call>{"tool":"check_diagnostics","args":{"path":"bracket.scad"}}</tool_call>',
          '<tool_result>{"ok":false,"errors":["Anti-reward-hacking: degenerate cube([0, 0, 0]) detected"]}</tool_result>',
          '<tool_call>{"tool":"apply_patch","args":{"path":"bracket.scad","content":' +
            JSON.stringify(SCAD_BRACKET_REPAIRED) +
            "}}</tool_call>",
          '<tool_result>{"ok":true,"applied":true}</tool_result>',
          '<tool_call>{"tool":"run_public_sim","args":{"check":"gdt-clearance"}}</tool_call>',
          '<tool_result>{"ok":true,"gdtFeasible":true,"minWallMm":4.0}</tool_result>',
          '<tool_call>{"tool":"submit","args":{}}</tool_call>',
          '<tool_result>{"passedGates":4,"reward":1.0}</tool_result>',
        ].join("\n"),
        SCAD_BRACKET_REPAIRED,
      ],
      sftHarnessExamples: [
        {
          dialect: "scad",
          prompt: "Fix degenerate zero-volume primitive in bracket.scad and drill an M6 mounting hole.",
          completion: [
            '<tool_call>{"tool":"check_diagnostics","args":{"path":"bracket.scad"}}</tool_call>',
            '<tool_result>{"ok":false,"diagnostics":["Degenerate zero-volume cube([0,0,0]) detected"]}</tool_result>',
            '<tool_call>{"tool":"apply_patch","args":{"path":"bracket.scad","patch":"union L-bracket + difference M6 cylinder bore"}}</tool_call>',
            '<tool_result>{"ok":true}</tool_result>',
            '<tool_call>{"tool":"run_public_sim","args":{"check":"gdt-clearance"}}</tool_call>',
            '<tool_result>{"ok":true,"gdtFeasible":true,"volumeRetention":1.0}</tool_result>',
            '<tool_call>{"tool":"submit","args":{}}</tool_call>',
            SCAD_BRACKET_REPAIRED,
          ].join("\n"),
        },
      ],
      rlvrHarnessPrompt: {
        envId: "modelscript/cad-bracket-clearance",
        dialect: "scad",
        prompt:
          "Repair bracket.scad: build non-zero L-bracket geometry with difference(), cube(), and cylinder() bolt bore.",
        publicFiles: { "bracket.scad": SCAD_BRACKET_FAULTED },
        hiddenFiles: {
          "clearance_check.scad": "// GD&T clearance check: bracket_w >= 25, bolt_d >= 6.0\n",
        },
        requiredSymbols: ["difference", "cube", "cylinder", "bracket_w"],
      },
      rlhfPairSeed: {
        prompt: "Generate verified parametric L-bracket OpenSCAD geometry with M6 clearance hole.",
        candidateA: {
          id: "A",
          label: "Parametric L-Bracket + Bore",
          summary: "Uses difference() over union of base/flange cubes with centered M6 cylinder clearance bore.",
          toolCalls: ["check_diagnostics", "apply_patch", "run_public_sim", "submit"],
          code: SCAD_BRACKET_REPAIRED,
          passedGates: 4,
          reward: 1.0,
        },
        candidateB: {
          id: "B",
          label: "Flat Base Plate Only",
          summary: "Non-zero volume but omits upright flange and M6 mounting bore.",
          toolCalls: ["check_diagnostics", "apply_patch", "submit"],
          code: SCAD_BRACKET_SUBOPTIMAL,
          passedGates: 4,
          reward: 0.75,
        },
      },
      liveTestPrompt: "Repair bracket.scad with non-zero parametric L-bracket and M6 cylinder clearance bore.",
    };
  }

  // "active-editor"
  const normalizedDialect = activeDialect.trim() || "modelica";
  const fileName = fileNameForDialect(normalizedDialect);
  const active = buildActiveEditorCandidates(normalizedDialect, activeSource);

  return {
    id: "active-editor",
    label: "Active Editor File",
    dialect: normalizedDialect,
    faultedSource: active.faultedSource,
    pretrainHarnessCorpus: [
      [
        `User: Inspect and certify ${fileName} (${normalizedDialect}).`,
        `<tool_call>{"tool":"check_diagnostics","args":{"path":${JSON.stringify(fileName)}}}</tool_call>`,
        `<tool_result>{"ok":false,"file":${JSON.stringify(fileName)},"dialect":${JSON.stringify(normalizedDialect)}}</tool_result>`,
        `<tool_call>{"tool":"apply_patch","args":{"path":${JSON.stringify(fileName)},"content":${JSON.stringify(active.repairedSource)}}}</tool_call>`,
        '<tool_result>{"ok":true,"applied":true}</tool_result>',
        '<tool_call>{"tool":"run_public_sim","args":{}}</tool_call>',
        '<tool_result>{"ok":true,"passedGates":4}</tool_result>',
        '<tool_call>{"tool":"submit","args":{}}</tool_call>',
        '<tool_result>{"passedGates":4,"reward":1.0}</tool_result>',
      ].join("\n"),
      active.repairedSource,
    ],
    sftHarnessExamples: [
      {
        dialect: normalizedDialect,
        prompt: `Diagnose and repair ${fileName} (${normalizedDialect}) to satisfy all 4 formal gates.`,
        completion: [
          `<tool_call>{"tool":"check_diagnostics","args":{"path":${JSON.stringify(fileName)}}}</tool_call>`,
          '<tool_result>{"ok":false,"diagnostics":["Pending formal gate verification"]}</tool_result>',
          `<tool_call>{"tool":"apply_patch","args":{"path":${JSON.stringify(fileName)},"patch":"repair syntax, units & required symbols"}}</tool_call>`,
          '<tool_result>{"ok":true}</tool_result>',
          '<tool_call>{"tool":"run_public_sim","args":{}}</tool_call>',
          '<tool_result>{"ok":true,"passedGates":4}</tool_result>',
          '<tool_call>{"tool":"submit","args":{}}</tool_call>',
          active.repairedSource,
        ].join("\n"),
      },
    ],
    rlvrHarnessPrompt: {
      envId: `modelscript/active-${normalizedDialect}-4gate`,
      dialect: normalizedDialect,
      prompt: `Verify and repair ${fileName} (${normalizedDialect}) so all 4 formal gates pass.`,
      publicFiles: { [fileName]: active.faultedSource },
      hiddenFiles: {},
      requiredSymbols: active.requiredSymbols,
    },
    rlhfPairSeed: {
      prompt: `Compare two local harness repairs for ${fileName} (${normalizedDialect}).`,
      candidateA: {
        id: "A",
        label: `Verified ${normalizedDialect} Repair`,
        summary: "Passes all 4 formal gates with complete symbols, units, and balanced equations/geometry.",
        toolCalls: ["check_diagnostics", "apply_patch", "run_public_sim", "submit"],
        code: active.repairedSource,
        passedGates: 4,
        reward: 1.0,
      },
      candidateB: {
        id: "B",
        label: `Partial ${normalizedDialect} Stub`,
        summary: "Syntactically valid but omits required specification symbols.",
        toolCalls: ["check_diagnostics", "apply_patch", "submit"],
        code: active.suboptimalSource,
        passedGates: 4,
        reward: 0.75,
      },
    },
    liveTestPrompt: `Verify and repair ${fileName} (${normalizedDialect}) across all 4 formal gates.`,
  };
}

export function buildHarnessRlhfPreferenceUpdate(pair: {
  prompt: string;
  chosen: HarnessRlhfCandidate;
  rejected: HarnessRlhfCandidate;
}): HarnessRlhfPreferenceUpdate {
  const dialect = inferDialectFromText(`${pair.prompt}\n${pair.chosen.code}`);
  const preferenceMargin = Number((pair.chosen.reward - pair.rejected.reward).toFixed(4));
  const stamp = Date.now();
  const toolTrace =
    pair.chosen.toolCalls.length > 0 ? pair.chosen.toolCalls.join(" -> ") : "check_diagnostics -> submit";

  const formattedTrajectory = [
    ...pair.chosen.toolCalls.map((tool) => `<tool_call>{"tool":${JSON.stringify(tool)},"args":{}}</tool_call>`),
    pair.chosen.code.trim(),
  ].join("\n");

  const chosenQa: QaTrainingExample[] = [
    {
      id: `rlhf-chosen-${pair.chosen.id}-${stamp}`,
      question: `${pair.prompt.trim()}\n[RLHF Preferred Candidate ${pair.chosen.id} (${pair.chosen.label}) | trace: ${toolTrace}]`,
      answer: formattedTrajectory,
      dialect,
      compilerVerified: true,
      upvotes: Math.max(10, Math.round(pair.chosen.reward * 20)),
    },
    {
      id: `rlhf-dpo-margin-${pair.chosen.id}-${stamp}`,
      question: `Avoid rejected pattern (${pair.rejected.label}, reward=${pair.rejected.reward.toFixed(2)}) and emit verified ${dialect} solution for: ${pair.prompt.trim()}`,
      answer: pair.chosen.code.trim(),
      dialect,
      compilerVerified: true,
      upvotes: Math.max(8, Math.round((pair.chosen.reward + Math.max(0, preferenceMargin)) * 12)),
    },
  ];

  const sign = preferenceMargin >= 0 ? "+" : "";
  const summary = `Preferred Candidate ${pair.chosen.id} (${pair.chosen.passedGates}/4 gates, reward ${pair.chosen.reward.toFixed(2)}) over Candidate ${pair.rejected.id} (${pair.rejected.passedGates}/4 gates, reward ${pair.rejected.reward.toFixed(2)}) · margin ${sign}${preferenceMargin.toFixed(2)}`;

  return {
    chosenQa,
    preferenceMargin,
    summary,
    chosenId: pair.chosen.id,
    rejectedId: pair.rejected.id,
  };
}
