// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createServerRlvrGateExecutor,
  getRlvrEnvSpec,
  getRlvrReferenceSolution,
  listPhysicalAiRlvrEnvs,
  listRlvrEnvs,
  RlvrEnvironment,
} from "../src/index.js";

describe("@modelscript/rlvr-core Physical AI MuJoCo RLVR", () => {
  it("lists Physical AI envs without breaking the 5-env starter catalog", () => {
    assert.equal(listRlvrEnvs().length, 5);
    const phys = listPhysicalAiRlvrEnvs();
    assert.ok(phys.some((e) => e.id === "modelscript/mujoco-quadruped-stand@1.0.0" && e.dialect === "mjcf"));
  });

  it("enforces hidden isolation, runs public sim, rejects weak starter, and passes tuned MJCF across corners", async () => {
    const spec = getRlvrEnvSpec("modelscript/mujoco-quadruped-stand@1.0.0", 42);
    assert.ok(spec.spaceAnchor);

    const env = new RlvrEnvironment(spec);
    assert.ok(env.listPublicFiles().includes("robot.mjcf"));
    assert.ok(env.listPublicFiles().includes("space.anchor.json"));
    assert.equal(env.getPublicFile("harness/space.anchor.json"), undefined);

    const diagObs = await env.step({ type: "check_diagnostics" });
    assert.equal(diagObs.ok, true);

    const pubSimObs = await env.step({ type: "run_public_sim" });
    assert.equal(pubSimObs.ok, true);
    assert.ok((pubSimObs.simSummary?.steps ?? 0) >= 100);
    assert.ok(pubSimObs.simSummary?.states.includes("base.z"));

    // Weak starter (kp=1.0) should fail standing height requirement
    const starterVerdict = await env.verify();
    assert.equal(starterVerdict.passed, false);
    assert.ok(starterVerdict.reward < 0.85, `Expected starter reward < 0.85, got ${starterVerdict.reward}`);

    // Anti-hack: empty/stubbed MJCF rejected
    await env.step({
      type: "edit_file",
      path: "robot.mjcf",
      content: "<mujoco><worldbody><body name='dummy'></body></worldbody></mujoco>",
    });
    const hackObs = await env.step({ type: "submit" });
    assert.equal(hackObs.ok, false);
    assert.equal(hackObs.reward, 0);
    assert.equal(hackObs.verdict?.rewardHacking.isRewardHacking, true);

    // Tuned reference solution passes nominal + both hidden domain-randomization corners
    env.reset(42);
    const refMjcf = getRlvrReferenceSolution("modelscript/mujoco-quadruped-stand@1.0.0", 42);
    await env.step({ type: "edit_file", path: "robot.mjcf", content: refMjcf });
    const passObs = await env.step({ type: "submit" });
    assert.equal(passObs.ok, true, `Expected tuned MJCF to pass: ${passObs.verdict?.summary}`);
    assert.equal(passObs.verdict?.passed, true);
    assert.ok(passObs.reward >= 0.85);
    assert.equal(passObs.verdict?.cornerResults?.length, 2);
    assert.ok(passObs.verdict?.cornerResults?.every((c) => c.passed));
  });

  it("executes mujoco_rollout gates via createServerRlvrGateExecutor()", async () => {
    const spec = getRlvrEnvSpec("modelscript/mujoco-quadruped-stand@1.0.0", 42);
    const starterMjcf = spec.publicFiles.find((f) => f.path === "robot.mjcf")!.content;
    const anchorJson = spec.publicFiles.find((f) => f.path === "space.anchor.json")!.content;
    const refMjcf = getRlvrReferenceSolution("modelscript/mujoco-quadruped-stand@1.0.0", 42);

    const executor = createServerRlvrGateExecutor();
    const baseCtx = {
      manifest: {
        name: "mujoco-quadruped-stand",
        version: "1.0.0",
        languages: ["mjcf"],
      },
      seed: 42,
      workspaceFiles: {
        "robot.mjcf": refMjcf,
        "space.anchor.json": anchorJson,
      },
      primaryFile: "robot.mjcf",
      primarySource: refMjcf,
      dialect: "mjcf",
      params: {
        public: {},
        hidden: {},
        all: { massScale: 1.3 },
      },
    };

    const gate = {
      id: "mujoco-physics",
      gate: 3,
      kind: "mujoco_rollout",
      weight: 1.0,
      config: {
        durationSec: 0.6,
        minBaseHeightM: 0.23,
        minKeepOutClearanceM: 0.15,
      },
    };

    const passRes = await executor.executeGate(gate, baseCtx);
    assert.equal(passRes.passed, true);
    assert.equal(passRes.score, 1.0);
    assert.ok(Number(passRes.details?.["minBaseHeightM"]) >= 0.23);

    const failRes = await executor.executeGate(gate, {
      ...baseCtx,
      workspaceFiles: { "robot.mjcf": starterMjcf, "space.anchor.json": anchorJson },
      primarySource: starterMjcf,
    });
    assert.equal(failRes.passed, false);
    assert.ok(failRes.diagnostics.some((d) => d.code === "RLVR_MUJOCO_HEIGHT"));
  });
});
