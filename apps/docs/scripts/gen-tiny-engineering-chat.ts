// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Generates a deterministic, restricted-vocabulary (~450 words + Modelica/SPICE)
 * `TinyEngineeringChat` dataset of ~180 2-turn conversational and diagnostic
 * bug-fix dialogues (`<|user|> ... <|assistant|> ... <|end|>`) for fast
 * multi-core WASM SIMD128 from-scratch Nano-SLM training.
 */

import fs from "node:fs";
import path from "node:path";

const docsRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(docsRoot, "../..");
const outPath = path.join(repoRoot, "packages", "examples", "slm-datasets", "tiny-engineering-chat", "corpus.jsonl");

interface DialogueRecord {
  id: string;
  topic: string;
  gates: number;
  text: string;
}

function makeRecord(id: string, topic: string, user: string, assistant: string): DialogueRecord {
  return {
    id,
    topic,
    gates: 4,
    text: `<|user|> ${user.trim()}\n<|assistant|> ${assistant.trim()}<|end|>`,
  };
}

export function generateTinyEngineeringChatRecords(): DialogueRecord[] {
  const rows: DialogueRecord[] = [];
  let seq = 1;
  const nextId = () => `tec-${String(seq++).padStart(3, "0")}`;

  // 1. Core conversational greetings & engineering principles (30 dialogues)
  const coreQa: Array<[string, string, string]> = [
    [
      "chat-greeting",
      "Hello! Who are you?",
      "Hello! I am your local ModelScript engineering assistant. I help write and fix Modelica and SPICE models using the 4-gate compiler.",
    ],
    [
      "chat-greeting",
      "Hi, what can you help me with today?",
      "Hi! Ask me to build a PID controller, fix SI unit errors, balance a DAE system, or check a SPICE circuit.",
    ],
    [
      "chat-concepts",
      "What does DAE balance mean in Modelica?",
      "A Modelica model is balanced when the number of equations equals the number of unknown variables.",
    ],
    [
      "chat-concepts",
      "How do I fix a unit mismatch diagnostic M3001?",
      "Check both sides of the equation so they share identical SI units, such as Torque (N.m) or Voltage (V).",
    ],
    [
      "chat-concepts",
      "What are the four formal verification gates?",
      "Gate 1 checks GLR syntax, Gate 2 checks SI units, Gate 3 checks SMT feasibility, and Gate 4 checks DAE balance.",
    ],
    [
      "chat-concepts",
      "Why did my derivative term fail Gate 4?",
      "Make sure every state with der(x) has an initial start value and one matching differential equation.",
    ],
    [
      "chat-concepts",
      "How do I clamp an actuator signal safely?",
      "Use u_out = max(uMin, min(uMax, u_cmd)); with uMin < uMax so the command stays within safe limits.",
    ],
    [
      "chat-concepts",
      "How do I tune a PID controller for low overshoot?",
      "Increase derivative gain Kd or damping, and reduce proportional gain Kp or integral gain Ki.",
    ],
    [
      "chat-concepts",
      "What is a SPICE .tran card?",
      "The .tran step tstop command runs transient time-domain circuit simulation from zero to tstop.",
    ],
    [
      "chat-concepts",
      "Why does a SPICE netlist need node 0?",
      "Node 0 is the global ground reference. Every circuit needs a DC path to ground so the matrix is solvable.",
    ],
  ];
  for (const [topic, u, a] of coreQa) {
    rows.push(makeRecord(nextId(), topic, u, a));
  }

  // 2. Parametric PID & control loop synthesis dialogues (50 dialogues)
  const kpList = [4.0, 8.0, 12.0, 16.0, 24.0];
  const kiList = [10.0, 25.0, 38.5, 60.0, 120.0];
  const kdList = [0.2, 0.5, 0.84, 1.2, 2.0];
  for (let i = 0; i < 50; i++) {
    const kp = kpList[i % kpList.length]!;
    const ki = kiList[(i * 2) % kiList.length]!;
    const kd = kdList[(i * 3) % kdList.length]!;
    const name = `PidLoop_${i + 1}`;
    rows.push(
      makeRecord(
        nextId(),
        "modelica-pid",
        `Write a balanced Modelica PID controller ${name} with Kp=${kp}, Ki=${ki}, Kd=${kd}.`,
        `Here is the balanced ${name} model:\n\`\`\`modelica\nmodel ${name}\n  parameter Real Kp = ${kp.toFixed(1)};\n  parameter Real Ki = ${ki.toFixed(1)};\n  parameter Real Kd = ${kd.toFixed(2)};\n  Real e, ie(start = 0.0);\n  input Real y_ref, y_meas;\n  output Real u;\nequation\n  e = y_ref - y_meas;\n  der(ie) = e;\n  u = Kp * e + Ki * ie + Kd * der(e);\nend ${name};\n\`\`\``,
      ),
    );
  }

  // 3. Parametric SI Unit Mismatch [DIAG M3001] bug-fix dialogues (40 dialogues)
  const inertias = [0.05, 0.15, 0.25, 0.4];
  const dampings = [0.35, 0.85, 1.2, 2.5];
  for (let i = 0; i < 40; i++) {
    const jVal = inertias[i % inertias.length]!;
    const dVal = dampings[(i * 3) % dampings.length]!;
    const name = `ServoJoint_${i + 1}`;
    rows.push(
      makeRecord(
        nextId(),
        "fix-m3001-units",
        `[DIAG M3001] Fix SI unit mismatch in ${name}.mo:\nJ * der(w) + d * phi = tau;`,
        `\`d * phi\` multiplies damping by angle (rad) instead of angular velocity (rad/s). Replace \`phi\` with \`w\`:\n\`\`\`modelica\nmodel ${name}\n  import SI = Modelica.Units.SI;\n  parameter SI.Inertia J = ${jVal.toFixed(2)};\n  parameter SI.RotationalDampingConstant d = ${dVal.toFixed(2)};\n  SI.AngularVelocity w(start = 0.0);\n  input SI.Torque tau;\nequation\n  J * der(w) + d * w = tau;\nend ${name};\n\`\`\``,
      ),
    );
  }

  // 4. Parametric DAE Balance [DIAG M5001] & Syntax [DIAG M1001] bug-fix dialogues (40 dialogues)
  const rVals = [100.0, 220.0, 470.0, 1000.0];
  const cVals = [0.001, 0.0047, 0.01, 0.022];
  for (let i = 0; i < 40; i++) {
    const r = rVals[i % rVals.length]!;
    const c = cVals[(i * 2) % cVals.length]!;
    const name = `FilterRC_${i + 1}`;
    if (i % 2 === 0) {
      rows.push(
        makeRecord(
          nextId(),
          "fix-m5001-dae",
          `[DIAG M5001] Fix unbalanced DAE in ${name}.mo (2 variables, 1 equation).`,
          `Add the missing voltage equation for state \`v_out\` so variables and equations match:\n\`\`\`modelica\nmodel ${name}\n  import SI = Modelica.Units.SI;\n  parameter SI.Resistance R = ${r.toFixed(1)};\n  parameter SI.Capacitance C = ${c};\n  SI.Voltage v_out(start = 0.0);\n  input SI.Voltage v_in;\nequation\n  R * C * der(v_out) + v_out = v_in;\nend ${name};\n\`\`\``,
        ),
      );
    } else {
      rows.push(
        makeRecord(
          nextId(),
          "fix-m1001-syntax",
          `[DIAG M1001] Fix missing semicolon and end block in ${name}.mo.`,
          `Close the equation with \`;\` and terminate the block with \`end ${name};\`:\n\`\`\`modelica\nmodel ${name}\n  parameter Real R = ${r.toFixed(1)};\n  parameter Real C = ${c};\n  Real v(start = 0.0);\n  input Real v_in;\nequation\n  R * C * der(v) + v = v_in;\nend ${name};\n\`\`\``,
        ),
      );
    }
  }

  // 5. SPICE netlist synthesis & ground-reference bug-fix dialogues (40 dialogues)
  const spiceR = ["1k", "2.2k", "4.7k", "10k"];
  const spiceC = ["1n", "10n", "47n", "100u"];
  for (let i = 0; i < 40; i++) {
    const rv = spiceR[i % spiceR.length]!;
    const cv = spiceC[(i * 3) % spiceC.length]!;
    if (i % 2 === 0) {
      rows.push(
        makeRecord(
          nextId(),
          "spice-rc",
          `Write a verified SPICE RC low-pass filter with R=${rv} and C=${cv}.`,
          `Here is a grounded SPICE RC filter with transient analysis:\n\`\`\`spice\n* RC Low-Pass Filter ${i + 1}\nVin in 0 PULSE(0 5 0 1n 1n 10u 20u)\nR1 in out ${rv}\nC1 out 0 ${cv}\n.tran 10n 50u\n.end\n\`\`\``,
        ),
      );
    } else {
      rows.push(
        makeRecord(
          nextId(),
          "fix-spice-gnd",
          `[DIAG S2001] Fix floating capacitor node in SPICE netlist (R=${rv}, C=${cv}).`,
          `Connect the return terminal of \`C1\` to ground node \`0\` and end with \`.end\`:\n\`\`\`spice\n* Grounded RC Filter\nVin in 0 5\nR1 in out ${rv}\nC1 out 0 ${cv}\n.tran 10n 50u\n.end\n\`\`\``,
        ),
      );
    }
  }

  return rows;
}

function main(): void {
  const records = generateTinyEngineeringChatRecords();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const content = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  fs.writeFileSync(outPath, content, "utf-8");
  console.log(
    `[gen-tiny-engineering-chat] Generated ${records.length} dialogues to ${path.relative(repoRoot, outPath)}`,
  );
}

const isDirect =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isDirect) {
  main();
}
