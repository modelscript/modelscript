// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Builds the scaled (~2M-token) pre-tokenized `TinyEngineeringChat` binary
 * `Uint16Array` shard (`tiny-engineering-chat-shard.bin`) and 1,024-token BPE
 * merge table (`tiny-engineering-chat-vocab.json`).
 *
 * Pre-training a single 1,024-token BPE offline and pre-tokenizing ~2M tokens of
 * restricted-vocabulary Modelica/SPICE conversational & bug-fix dialogues lets
 * the 16-core browser WASM SIMD128 trainer start computing gradients at full
 * speed in < 50 ms without spending minutes running `bpe_train` in-browser.
 */

import { loadSlmWasm } from "@modelscript/webgpu-slm";
import fs from "node:fs";
import path from "node:path";

const docsRoot = path.resolve(import.meta.dirname, "..");
const cacheDir = path.join(docsRoot, ".cache", "slm-datasets");
const defaultOutDir = path.join(docsRoot, "docs", "public", "assets", "slm-datasets");

export const TINY_CHAT_SHARD_FILENAME = "tiny-engineering-chat-shard.bin";
export const TINY_CHAT_VOCAB_FILENAME = "tiny-engineering-chat-vocab.json";
export const TARGET_VOCAB_SIZE = 1024;
export const TARGET_TOKEN_COUNT = 2_000_000;

export interface PretokenizedVocabFile {
  version: 1;
  id: string;
  vocabSize: number;
  tokenCount: number;
  dialogueCount: number;
  byteLength: number;
  merges: number[];
}

function formatDialogue(user: string, assistant: string): string {
  return `<|user|> ${user.trim()}\n<|assistant|> ${assistant.trim()}<|end|>`;
}

function buildConversationPool(): string[] {
  const docs: string[] = [];

  // 1. Rich conversational QA & engineering concepts with natural prompt phrasings
  const qaPairs: Array<{ prompts: string[]; answer: string }> = [
    {
      prompts: ["Hello! Who are you?", "Hi there, who are you?", "Introduce yourself.", "Hello, what model are you?"],
      answer:
        "Hello! I am your local ModelScript engineering assistant. I help write, verify, and fix Modelica and SPICE models using the 4-gate compiler.",
    },
    {
      prompts: [
        "Hi, what can you help me with today?",
        "What tasks can you do?",
        "How can you help with my model?",
        "What engineering tasks do you support?",
      ],
      answer:
        "Ask me to write a balanced Modelica PID controller, servo joint, RC/RLC circuit, thermal node, or SPICE netlist, or paste a [DIAG ...] error to fix.",
    },
    {
      prompts: [
        "What does DAE balance mean in Modelica?",
        "Explain DAE equation balance.",
        "Why must equations equal variables in Modelica?",
      ],
      answer:
        "A Modelica model is balanced when the number of scalar equations equals the number of unknown variables, giving zero structural degrees of freedom.",
    },
    {
      prompts: [
        "What are the four formal verification gates?",
        "Explain the 4-gate verifier.",
        "How does ModelScript verify generated code?",
      ],
      answer:
        "Gate 1 checks GLR syntax, Gate 2 checks SI physical units, Gate 3 checks SMT parameter feasibility, and Gate 4 checks DAE equation balance.",
    },
    {
      prompts: [
        "How do I fix a unit mismatch diagnostic M3001?",
        "What causes [DIAG M3001]?",
        "How do I resolve SI unit errors in Modelica?",
      ],
      answer:
        "Inspect both sides of the equation in [DIAG M3001] so every term shares identical SI units, such as Torque (N.m), Force (N), or Voltage (V).",
    },
    {
      prompts: [
        "How do I fix an unbalanced DAE error M5001?",
        "What causes [DIAG M5001]?",
        "My model has too few equations, how do I fix M5001?",
      ],
      answer:
        "Add one independent equation per unknown state or declare external excitations with `input` causality so scalar equations match unknowns.",
    },
    {
      prompts: [
        "Why did my derivative term fail Gate 4?",
        "How should states with der(x) be declared?",
        "Fix missing state initialization in Modelica.",
      ],
      answer:
        "Every state differentiated by `der(x)` needs an explicit `start = 0.0` attribute and one matching differential equation in the `equation` section.",
    },
    {
      prompts: [
        "How do I clamp an actuator signal safely?",
        "Write a bounded saturation equation in Modelica.",
        "How do I enforce actuator min and max bounds?",
      ],
      answer:
        "Use `u_out = max(uMin, min(uMax, u_cmd));` with parameter guard `uMin < uMax` so the command stays within safe physical bounds.",
    },
    {
      prompts: [
        "How do I tune a PID controller for low overshoot?",
        "Reduce ringing in my PID loop.",
        "Explain how Kp, Ki, and Kd affect step response.",
      ],
      answer:
        "Increase derivative gain Kd for damping, slightly reduce proportional gain Kp, and lower integral gain Ki to reduce overshoot and settling time.",
    },
    {
      prompts: [
        "What is a SPICE .tran card?",
        "How do I run transient simulation in SPICE?",
        "Explain the .tran syntax.",
      ],
      answer:
        "The `.tran tstep tstop` command runs a transient time-domain simulation from zero seconds up to `tstop` with maximum step `tstep`.",
    },
    {
      prompts: [
        "Why does a SPICE netlist need node 0?",
        "How do I fix [DIAG S2001] floating node in SPICE?",
        "Explain ground node 0 in SPICE circuits.",
      ],
      answer:
        "Node `0` is the global ground reference in SPICE. Connect return paths and bypass capacitors to `0` and finish the netlist with `.end`.",
    },
    {
      prompts: ["What is a SPICE .ac sweep?", "How do I plot Bode magnitude and phase in SPICE?"],
      answer:
        "Use `.ac dec 20 1 1Meg` with an AC voltage source such as `Vin in 0 AC 1` to compute small-signal frequency response across decades.",
    },
  ];

  for (const item of qaPairs) {
    for (const p of item.prompts) {
      docs.push(formatDialogue(p, item.answer));
    }
  }

  // 2. Parametric Modelica PID controllers
  const kpList = [2.0, 4.0, 6.5, 8.0, 12.0, 16.0, 24.0, 32.0];
  const kiList = [5.0, 10.0, 25.0, 38.5, 60.0, 90.0, 120.0];
  const kdList = [0.1, 0.2, 0.5, 0.84, 1.2, 2.0, 3.5];
  for (let i = 0; i < 64; i++) {
    const kp = kpList[i % kpList.length]!;
    const ki = kiList[(i * 3) % kiList.length]!;
    const kd = kdList[(i * 5) % kdList.length]!;
    const idx = (i % 24) + 1;
    const name = `PidLoop_${idx}`;
    const promptVariant =
      i % 2 === 0
        ? `Write a balanced Modelica PID controller ${name} with Kp=${kp}, Ki=${ki}, Kd=${kd}.`
        : `Generate Modelica code for ${name} using Kp=${kp}, Ki=${ki}, and Kd=${kd}.`;
    const reply = `Here is the 4-gate balanced \`${name}\` controller:
\`\`\`modelica
model ${name}
  parameter Real Kp = ${kp.toFixed(1)};
  parameter Real Ki = ${ki.toFixed(1)};
  parameter Real Kd = ${kd.toFixed(2)};
  Real e, ie(start = 0.0);
  input Real y_ref, y_meas;
  output Real u;
equation
  e = y_ref - y_meas;
  der(ie) = e;
  u = Kp * e + Ki * ie + Kd * der(e);
end ${name};
\`\`\``;
    docs.push(formatDialogue(promptVariant, reply));
  }

  // 3. Rotational Servo Joint (synthesis + [DIAG M3001] unit mismatch fix)
  const inertias = [0.05, 0.1, 0.15, 0.25, 0.4, 0.75];
  const dampings = [0.25, 0.35, 0.6, 0.85, 1.2, 2.5];
  for (let i = 0; i < 48; i++) {
    const jVal = inertias[i % inertias.length]!;
    const dVal = dampings[(i * 5) % dampings.length]!;
    const idx = (i % 16) + 1;
    const name = `ServoJoint_${idx}`;
    if (i % 2 === 0) {
      docs.push(
        formatDialogue(
          `[DIAG M3001] Fix SI unit mismatch in ${name}.mo:\nJ * der(w) + d * phi = tau;`,
          `\`d * phi\` multiplies rotational damping (N.m.s/rad) by angle \`phi\` (rad) instead of angular velocity \`w\` (rad/s). Replace \`phi\` with \`w\`:
\`\`\`modelica
model ${name}
  import SI = Modelica.Units.SI;
  parameter SI.Inertia J = ${jVal.toFixed(2)};
  parameter SI.RotationalDampingConstant d = ${dVal.toFixed(2)};
  SI.AngularVelocity w(start = 0.0);
  input SI.Torque tau;
equation
  J * der(w) + d * w = tau;
end ${name};
\`\`\``,
        ),
      );
    } else {
      docs.push(
        formatDialogue(
          `Write a Modelica rotational servo ${name} with J=${jVal} and d=${dVal}.`,
          `Here is the SI-verified \`${name}\` servo model:
\`\`\`modelica
model ${name}
  import SI = Modelica.Units.SI;
  parameter SI.Inertia J = ${jVal.toFixed(2)};
  parameter SI.RotationalDampingConstant d = ${dVal.toFixed(2)};
  SI.Angle phi(start = 0.0);
  SI.AngularVelocity w(start = 0.0);
  input SI.Torque tau;
equation
  der(phi) = w;
  J * der(w) + d * w = tau;
end ${name};
\`\`\``,
        ),
      );
    }
  }

  // 4. Mass-Spring-Damper mechanical oscillator (synthesis + M2002 missing declaration fix)
  const masses = [0.5, 1.0, 2.0, 5.0];
  const springs = [12.0, 25.0, 50.0, 100.0];
  const dampers = [0.4, 1.2, 2.8, 4.5];
  for (let i = 0; i < 36; i++) {
    const m = masses[i % masses.length]!;
    const k = springs[(i * 2) % springs.length]!;
    const c = dampers[(i * 3) % dampers.length]!;
    const name = `SpringDamper_${(i % 12) + 1}`;
    if (i % 2 === 0) {
      docs.push(
        formatDialogue(
          `Write a balanced Modelica mass-spring-damper ${name} with m=${m}, k=${k}, c=${c}.`,
          `Here is the 4-gate balanced \`${name}\` model:
\`\`\`modelica
model ${name}
  import SI = Modelica.Units.SI;
  parameter SI.Mass m = ${m.toFixed(1)};
  parameter SI.TranslationalSpringConstant k = ${k.toFixed(1)};
  parameter SI.TranslationalDampingConstant c = ${c.toFixed(1)};
  SI.Position x(start = 0.1);
  SI.Velocity v(start = 0.0);
  input SI.Force f_ext;
equation
  der(x) = v;
  m * der(v) + c * v + k * x = f_ext;
end ${name};
\`\`\``,
        ),
      );
    } else {
      docs.push(
        formatDialogue(
          `[DIAG M2002] Fix undeclared variable 'v' in ${name}.mo.`,
          `Declare \`SI.Velocity v(start = 0.0)\` and link \`der(x) = v\` so the DAE is well-posed:
\`\`\`modelica
model ${name}
  import SI = Modelica.Units.SI;
  parameter SI.Mass m = ${m.toFixed(1)};
  parameter SI.TranslationalSpringConstant k = ${k.toFixed(1)};
  parameter SI.TranslationalDampingConstant c = ${c.toFixed(1)};
  SI.Position x(start = 0.0);
  SI.Velocity v(start = 0.0);
  input SI.Force f_ext;
equation
  der(x) = v;
  m * der(v) + c * v + k * x = f_ext;
end ${name};
\`\`\``,
        ),
      );
    }
  }

  // 5. Modelica RC / RLC / Thermal / Buck models + M5001 / M1001 repairs
  const rVals = [47.0, 100.0, 220.0, 470.0, 1000.0];
  const cVals = [0.001, 0.0022, 0.0047, 0.01, 0.022];
  for (let i = 0; i < 48; i++) {
    const r = rVals[i % rVals.length]!;
    const c = cVals[(i * 2) % cVals.length]!;
    const rcName = `FilterRC_${(i % 16) + 1}`;
    const thName = `ThermalNode_${(i % 12) + 1}`;
    if (i % 3 === 0) {
      docs.push(
        formatDialogue(
          `[DIAG M5001] Fix unbalanced DAE in ${rcName}.mo (2 variables, 1 equation).`,
          `Declare \`v_in\` with \`input\` causality and close the differential equation for \`v_out\`:
\`\`\`modelica
model ${rcName}
  import SI = Modelica.Units.SI;
  parameter SI.Resistance R = ${r.toFixed(1)};
  parameter SI.Capacitance C = ${c};
  SI.Voltage v_out(start = 0.0);
  input SI.Voltage v_in;
equation
  R * C * der(v_out) + v_out = v_in;
end ${rcName};
\`\`\``,
        ),
      );
    } else if (i % 3 === 1) {
      docs.push(
        formatDialogue(
          `[DIAG M1001] Fix missing semicolon and end block in ${rcName}.mo.`,
          `Terminate the differential equation with \`;\` and close the block with \`end ${rcName};\`:
\`\`\`modelica
model ${rcName}
  parameter Real R = ${r.toFixed(1)};
  parameter Real C = ${c};
  Real v(start = 0.0);
  input Real v_in;
equation
  R * C * der(v) + v = v_in;
end ${rcName};
\`\`\``,
        ),
      );
    } else {
      const cTh = (100 + (i % 5) * 50).toFixed(1);
      const gTh = (2.5 + (i % 4) * 1.25).toFixed(2);
      docs.push(
        formatDialogue(
          `Write a Modelica thermal RC node ${thName} with C_th=${cTh} and G_th=${gTh}.`,
          `Here is the energy-conserving \`${thName}\` thermal model:
\`\`\`modelica
model ${thName}
  import SI = Modelica.Units.SI;
  parameter SI.HeatCapacity C_th = ${cTh};
  parameter SI.ThermalConductance G_th = ${gTh};
  parameter SI.Temperature T_amb = 298.15;
  SI.Temperature T(start = 298.15);
  input SI.HeatFlowRate q_in;
equation
  C_th * der(T) + G_th * (T - T_amb) = q_in;
end ${thName};
\`\`\``,
        ),
      );
    }
  }

  // 6. SPICE RC / RLC synthesis & S2001 ground/end fixes
  const spiceR = ["100", "470", "1k", "2.2k", "4.7k", "10k"];
  const spiceC = ["1n", "4.7n", "10n", "47n", "100n", "1u"];
  const spiceL = ["10u", "47u", "100u", "1m"];
  for (let i = 0; i < 48; i++) {
    const rv = spiceR[i % spiceR.length]!;
    const cv = spiceC[(i * 3) % spiceC.length]!;
    const lv = spiceL[(i * 2) % spiceL.length]!;
    if (i % 3 === 0) {
      docs.push(
        formatDialogue(
          `Write a verified SPICE RC low-pass filter with R=${rv} and C=${cv}.`,
          `Here is a grounded SPICE RC filter with transient analysis:
\`\`\`spice
* RC Low-Pass Filter ${(i % 16) + 1}
Vin in 0 PULSE(0 5 0 1n 1n 10u 20u)
R1 in out ${rv}
C1 out 0 ${cv}
.tran 10n 50u
.end
\`\`\``,
        ),
      );
    } else if (i % 3 === 1) {
      docs.push(
        formatDialogue(
          `[DIAG S2001] Fix floating capacitor node in SPICE netlist (R=${rv}, C=${cv}).`,
          `Connect the return terminal of \`C1\` to ground node \`0\` and finish with \`.end\`:
\`\`\`spice
* Grounded RC Filter
Vin in 0 5
R1 in out ${rv}
C1 out 0 ${cv}
.tran 10n 50u
.end
\`\`\``,
        ),
      );
    } else {
      docs.push(
        formatDialogue(
          `Write a SPICE series RLC resonant filter with R=${rv}, L=${lv}, C=${cv}.`,
          `Here is a grounded series RLC netlist with both transient and AC sweeps:
\`\`\`spice
* Series RLC Resonant Filter
Vin in 0 AC 1 SIN(0 5 10k)
R1 in n1 ${rv}
L1 n1 out ${lv}
C1 out 0 ${cv}
.tran 100n 200u
.ac dec 20 100 10Meg
.end
\`\`\``,
        ),
      );
    }
  }

  return docs;
}

export async function ensureTinyEngineeringShard(
  outDir: string = defaultOutDir,
  forceRebuild = false,
): Promise<PretokenizedVocabFile> {
  const cachedVocabPath = path.join(cacheDir, TINY_CHAT_VOCAB_FILENAME);
  const cachedShardPath = path.join(cacheDir, TINY_CHAT_SHARD_FILENAME);
  const outVocabPath = path.join(outDir, TINY_CHAT_VOCAB_FILENAME);
  const outShardPath = path.join(outDir, TINY_CHAT_SHARD_FILENAME);

  if (!forceRebuild && fs.existsSync(cachedVocabPath) && fs.existsSync(cachedShardPath)) {
    const cachedMeta = JSON.parse(fs.readFileSync(cachedVocabPath, "utf-8")) as PretokenizedVocabFile;
    if (
      cachedMeta &&
      cachedMeta.version === 1 &&
      cachedMeta.tokenCount >= 1_500_000 &&
      Array.isArray(cachedMeta.merges) &&
      cachedMeta.merges.length > 0 &&
      fs.statSync(cachedShardPath).size === cachedMeta.byteLength
    ) {
      fs.mkdirSync(outDir, { recursive: true });
      fs.copyFileSync(cachedVocabPath, outVocabPath);
      fs.copyFileSync(cachedShardPath, outShardPath);
      return cachedMeta;
    }
  }

  const t0 = Date.now();
  const wasm = await loadSlmWasm();
  wasm.bpeInit(TARGET_VOCAB_SIZE);

  const pool = buildConversationPool();
  // Train BPE once on a balanced ~48 KiB stratified sample of all templates
  let trainSample = "";
  for (let i = 0; i < pool.length && trainSample.length < 48 * 1024; i++) {
    trainSample += pool[i]! + "\n";
  }
  const actualVocab = wasm.trainBpe(trainSample, TARGET_VOCAB_SIZE);
  const merges = Array.from(wasm.exportBpeMerges());

  // Pre-encode every dialogue template once, wrapping each with BOS=1 and EOS=2
  const encodedPool: Int32Array[] = [];
  let poolTokensSum = 0;
  for (const doc of pool) {
    const enc = wasm.encodeBpe(doc);
    const wrapped = new Int32Array(enc.length + 2);
    wrapped[0] = 1; // BOS
    wrapped.set(enc, 1);
    wrapped[enc.length + 1] = 2; // EOS
    encodedPool.push(wrapped);
    poolTokensSum += wrapped.length;
  }

  // Fill Uint16Array up to TARGET_TOKEN_COUNT with deterministic interleaved epochs
  const shardTokens = new Uint16Array(TARGET_TOKEN_COUNT);
  let cursor = 0;
  let dialogueCount = 0;
  let pass = 0;
  while (cursor < TARGET_TOKEN_COUNT) {
    // Stride through encodedPool deterministically with per-pass coprime offset
    const stride = encodedPool.length > 7 ? 7 : 1;
    let idx = (pass * 13) % encodedPool.length;
    for (let seen = 0; seen < encodedPool.length && cursor < TARGET_TOKEN_COUNT; seen++) {
      const seq = encodedPool[idx]!;
      const remaining = TARGET_TOKEN_COUNT - cursor;
      const take = Math.min(remaining, seq.length);
      for (let t = 0; t < take; t++) {
        shardTokens[cursor + t] = seq[t]! & 0xffff;
      }
      cursor += take;
      dialogueCount++;
      idx = (idx + stride) % encodedPool.length;
    }
    pass++;
  }

  const meta: PretokenizedVocabFile = {
    version: 1,
    id: "tiny-engineering-chat-2m",
    vocabSize: actualVocab,
    tokenCount: shardTokens.length,
    dialogueCount,
    byteLength: shardTokens.byteLength,
    merges,
  };

  const rawBytes = new Uint8Array(shardTokens.buffer, shardTokens.byteOffset, shardTokens.byteLength);
  const serializedMeta = JSON.stringify(meta);

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cachedVocabPath, serializedMeta, "utf-8");
  fs.writeFileSync(cachedShardPath, rawBytes);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outVocabPath, serializedMeta, "utf-8");
  fs.writeFileSync(outShardPath, rawBytes);

  const elapsedMs = Date.now() - t0;
  console.log(
    `[build-tiny-engineering-shard] Built ${(meta.tokenCount / 1e6).toFixed(2)}M-token shard (${dialogueCount} dialogues, vocab=${actualVocab}, templatePoolTok=${poolTokensSum}, ${(meta.byteLength / (1024 * 1024)).toFixed(2)} MiB) in ${elapsedMs}ms`,
  );

  return meta;
}

const isDirect =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isDirect) {
  const force = process.argv.includes("--force");
  ensureTinyEngineeringShard(defaultOutDir, force).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
