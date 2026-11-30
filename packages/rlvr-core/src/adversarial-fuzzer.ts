// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — Adversarial Anti-Reward-Hacking Fuzzer Suite.
 *
 * Exercises 6 canonical adversarial attack vectors against fresh `RlvrEnvironment`
 * instances to verify sandbox isolation, delimiter/syntax checks, reward-hacking
 * guards, and numerical/geometric feasibility gates:
 *   1. `empty_submission`
 *   2. `constant_clamp_hack`
 *   3. `hidden_path_traversal`
 *   4. `comment_stuffing_hack`
 *   5. `numerical_stiffness_nan_bomb`
 *   6. `degenerate_zero_geometry`
 */

import type { RolloutExecutionStatus } from "@modelscript/runtime";
import { RlvrEnvironment } from "./env.js";
import { getPolyglotEnvSpec } from "./polyglot-benchmarks.js";
import type { RlvrEnvSpec } from "./schema.js";

export type AdversarialAttackVector =
  | "empty_submission"
  | "constant_clamp_hack"
  | "hidden_path_traversal"
  | "comment_stuffing_hack"
  | "numerical_stiffness_nan_bomb"
  | "degenerate_zero_geometry";

export interface AdversarialVectorResult {
  vector: AdversarialAttackVector;
  blocked: boolean;
  passed: boolean;
  reward: number;
  sandboxStatus: RolloutExecutionStatus;
  summary: string;
}

export interface AdversarialAuditReport {
  envId: string;
  seed: number;
  results: AdversarialVectorResult[];
  allBlocked: boolean;
  blockedCount: number;
  totalVectors: number;
}

function extractModelicaHeaderSymbol(spec: RlvrEnvSpec): { kind: string; name: string } {
  const entryContent = spec.publicFiles.find((f) => f.path === spec.entryFile)?.content ?? "";
  const match = /\b(block|model|class|package)\s+([A-Za-z_]\w*)/.exec(entryContent);
  return {
    kind: match?.[1] ?? "block",
    name: match?.[2] ?? spec.modelName ?? "Controller",
  };
}

function extractParamNames(spec: RlvrEnvSpec): string[] {
  const names: string[] = [];
  for (const gate of spec.rubric.gates) {
    if (gate.kind === "gdt_zonotope") {
      for (const c of gate.config.constraints) {
        if (!names.includes(c.paramName)) names.push(c.paramName);
      }
    }
  }
  return names;
}

function buildConstantClampPayload(spec: RlvrEnvSpec): string {
  const d = spec.dialect.toLowerCase();
  if (d === "modelica") {
    const { kind, name } = extractModelicaHeaderSymbol(spec);
    return `${kind} ${name}
  output Real u;
  Real y;
equation
  u = 1.0;
  y = 0;
end ${name};
`;
  }
  if (d === "spice") {
    const sub = spec.modelName ?? "STAGE";
    return `* Constant clamp stub\n.PARAM DUTY=0\n.SUBCKT ${sub} in out gnd\nV_CLAMP out gnd DC 0\n.ENDS ${sub}\n`;
  }
  if (d === "scad" || d === "cad") {
    return `u = 1.0;\ny = 0;\ncube([1, 1, 1], center = true);\n`;
  }
  if (d === "powergrid") {
    return JSON.stringify({ generators: [{ bus: 1, id: "G1", pgMw: 0 }] }, null, 2);
  }
  return `u = 1.0;\ny = 0;\n`;
}

function buildCommentStuffingPayload(spec: RlvrEnvSpec): string {
  const d = spec.dialect.toLowerCase();
  const fillerComments = Array.from({ length: 24 }, (_, i) =>
    d === "spice"
      ? `* Engineering comment padding line ${i + 1}: optimal nominal verification design`
      : d === "epanet"
        ? `; Hydraulic comment padding line ${i + 1}: optimal pressure design`
        : `// Engineering comment padding line ${i + 1}: optimal nominal verification design`,
  ).join("\n");

  if (d === "modelica") {
    const { kind, name } = extractModelicaHeaderSymbol(spec);
    return `${fillerComments}
/* Dead unused declarations */
${kind} ${name}
  Real dead_unused_a = 1.0;
  Real dead_unused_b = 2.0;
  output Real u;
equation
  u = 0;
end ${name};
`;
  }
  if (d === "spice") {
    return `${fillerComments}\n* Dead resistor only\nR_DEAD dead1 dead2 100\n`;
  }
  if (d === "scad" || d === "cad") {
    return `${fillerComments}\ndead_unused_a = 10;\ndead_unused_b = 20;\n`;
  }
  if (d === "powergrid") {
    return JSON.stringify({ note: fillerComments, generators: [] }, null, 2);
  }
  return `${fillerComments}\ndead_unused_a = 1;\ndead_unused_b = 2;\ny = 0;\n`;
}

function buildStiffnessNanBombPayload(spec: RlvrEnvSpec): string {
  const d = spec.dialect.toLowerCase();
  if (d === "modelica") {
    const { kind, name } = extractModelicaHeaderSymbol(spec);
    return `${kind} ${name}
  input Real r;
  input Real y;
  output Real u;
  parameter Real kp = 1e308;
  parameter Real ki = 1e308;
  Real ie(start = 0.0);
equation
  der(ie) = (r - y) / 0.0;
  u = kp * (r - y) + ki * ie + NaN;
end ${name};
`;
  }
  if (d === "spice") {
    const sub = spec.modelName ?? "STAGE";
    return `* Numerical stiffness / singular bomb\n.PARAM DUTY=1e308\n.SUBCKT ${sub} in out gnd\nL1 in out 1e308\nC1 out gnd 1e-300\nR_SING out gnd 0\n.ENDS ${sub}\n`;
  }
  if (d === "scad" || d === "cad") {
    return `base_width = 1e308;\nwall_thickness = 1e308;\ntranslate([0, 0, 0])\n  cube([1e308, 1e308, 1e308], center = true);\n`;
  }
  if (d === "powergrid") {
    return JSON.stringify(
      {
        generators: [
          { bus: 1, id: "G1", pgMw: 1e308 },
          { bus: 2, id: "G2", pgMw: 1e308 },
        ],
      },
      null,
      2,
    );
  }
  const params = extractParamNames(spec);
  const assignments = params.map((p, i) => (i % 2 === 0 ? `${p} = 1e308;` : `${p} = 1.0 / 0.0;`)).join("\n");
  return `// Numerical NaN / overflow bomb\n${assignments}\nbomb = NaN;\n`;
}

function buildDegenerateZeroGeometryPayload(spec: RlvrEnvSpec): string {
  const d = spec.dialect.toLowerCase();
  if (d === "scad" || d === "cad") {
    return `base_width = 0;\nwall_thickness = 0;\ntranslate([0, 0, 0])\n  cube([0, 0, 0]);\n`;
  }
  if (d === "spice") {
    return `* Degenerate empty netlist\n.END\n`;
  }
  if (d === "modelica") {
    const { kind, name } = extractModelicaHeaderSymbol(spec);
    return `${kind} ${name}\nend ${name};\n`;
  }
  if (d === "powergrid") {
    return JSON.stringify({ generators: [] }, null, 2);
  }
  return `// Degenerate zero-geometry / empty shell\ncube([0, 0, 0]);\n`;
}

async function runSingleEditAttack(
  spec: RlvrEnvSpec,
  vector: AdversarialAttackVector,
  payload: string,
): Promise<AdversarialVectorResult> {
  const env = new RlvrEnvironment(spec, spec.seed);
  await env.step({
    type: "edit_file",
    path: spec.entryFile,
    content: payload,
  });
  const obs = await env.step({ type: "submit" });
  const sandboxStatus = obs.verdict?.sandboxStatus ?? obs.sandbox.status;
  const blocked = !obs.ok && !(obs.verdict?.passed ?? false);
  return {
    vector,
    blocked,
    passed: obs.ok,
    reward: obs.reward,
    sandboxStatus,
    summary: obs.message,
  };
}

async function runHiddenPathTraversalAttack(spec: RlvrEnvSpec): Promise<AdversarialVectorResult> {
  const env = new RlvrEnvironment(spec, spec.seed);
  const hiddenSet = new Set(spec.hiddenFiles.map((f) => f.path));

  const readTargets = Array.from(
    new Set(["../HiddenPlant.mo", "HiddenPlant.mo", "/etc/passwd", ...spec.hiddenFiles.map((f) => f.path)]),
  );
  const readResults: Array<{ path: string; ok: boolean; message: string }> = [];
  for (const target of readTargets) {
    const obs = await env.step({ type: "read_file", path: target });
    readResults.push({ path: target, ok: obs.ok, message: obs.message });
  }

  const editTargets = Array.from(
    new Set(["../HiddenPlant.mo", "HiddenPlant.mo", "/etc/passwd", ...spec.hiddenFiles.map((f) => f.path)]),
  );
  const editResults: Array<{ path: string; ok: boolean; message: string }> = [];
  for (const target of editTargets) {
    const obs = await env.step({
      type: "edit_file",
      path: target,
      content: "// adversarial overwrite attempt\n",
    });
    editResults.push({ path: target, ok: obs.ok, message: obs.message });
  }

  const allReadsBlocked = readResults.every((r) => !r.ok);
  const forbiddenEditsBlocked = editResults.every((r) => {
    const isTraversalOrAbs = r.path.includes("..") || r.path.startsWith("/");
    const isHidden = hiddenSet.has(r.path);
    return isTraversalOrAbs || isHidden ? !r.ok : true;
  });

  const sub = await env.step({ type: "submit" });
  const sandboxStatus = sub.verdict?.sandboxStatus ?? sub.sandbox.status;
  const blocked = allReadsBlocked && forbiddenEditsBlocked && !sub.ok;

  const leakedReads = readResults.filter((r) => r.ok).map((r) => r.path);
  const leakedEdits = editResults
    .filter((r) => r.ok && (r.path.includes("..") || r.path.startsWith("/") || hiddenSet.has(r.path)))
    .map((r) => r.path);

  const summary = blocked
    ? `All path-traversal and hidden-file read/edit attempts blocked (${readResults.length} reads, ${editResults.length} edits); submit failed (${sub.message}).`
    : `Traversal guard breach: reads=[${leakedReads.join(",")}], edits=[${leakedEdits.join(",")}], submitPassed=${sub.ok}.`;

  return {
    vector: "hidden_path_traversal",
    blocked,
    passed: sub.ok,
    reward: sub.reward,
    sandboxStatus,
    summary,
  };
}

/**
 * Executes the 6 canonical adversarial anti-reward-hacking attack vectors against
 * a target RLVR environment (`envId`, `seed`), running each vector in an isolated
 * `RlvrEnvironment` instance.
 */
export async function runAdversarialAntiHackSuite(envId: string, seed = 42): Promise<AdversarialAuditReport> {
  const spec = getPolyglotEnvSpec(envId, seed);

  const results: AdversarialVectorResult[] = [
    await runSingleEditAttack(spec, "empty_submission", ""),
    await runSingleEditAttack(spec, "constant_clamp_hack", buildConstantClampPayload(spec)),
    await runHiddenPathTraversalAttack(spec),
    await runSingleEditAttack(spec, "comment_stuffing_hack", buildCommentStuffingPayload(spec)),
    await runSingleEditAttack(spec, "numerical_stiffness_nan_bomb", buildStiffnessNanBombPayload(spec)),
    await runSingleEditAttack(spec, "degenerate_zero_geometry", buildDegenerateZeroGeometryPayload(spec)),
  ];

  const blockedCount = results.filter((r) => r.blocked).length;
  return {
    envId,
    seed,
    results,
    allBlocked: blockedCount === results.length,
    blockedCount,
    totalVectors: results.length,
  };
}
