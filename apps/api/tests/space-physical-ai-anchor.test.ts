// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import type { SpaceAnchorManifest } from "@modelscript/simulate";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { verifyRlvrCertificateSignature } from "../src/routes/rlvr/rlvr-certificates.js";
import { discoverSpaceGitEnvironments, type SpaceScopedCardMetadata } from "../src/routes/rlvr/verifiers/discovery.js";
import { spacesRouter } from "../src/routes/spaces.js";
import { computeEcoSimulationVerificationWithDae } from "../src/services/spaces/eco-simulation-gate-service.js";
import { commitFilesToBareGitVault } from "../src/services/spaces/space-git-vault.js";

const TEST_ANCHOR: SpaceAnchorManifest = {
  schemaVersion: "1.0.0",
  spaceId: "robotics-lab-cell-01",
  visualScene: {
    kind: "splat",
    url: "vault://scenes/warehouse.spz",
    position: [0, 0, 0],
    scale: 1,
  },
  physicsProxy: {
    floorZ: 0.0,
    gravity: [0, 0, -9.81],
  },
  anchors: {
    robotSpawn: { pos: [0.2, 0.0, 0.0] },
    goalZone: { id: "stand", pos: [0.2, 0.0, 0.34], radius: 0.4 },
    keepOutZones: [
      {
        id: "aisle_barrier",
        label: "Aisle Barrier",
        box: [
          [1.5, -1.0, 0.0],
          [2.5, 1.0, 1.8],
        ],
        minClearanceM: 0.15,
      },
    ],
  },
  requirementBindings: [
    { requirementId: "REQ-LOCO-01", gateKind: "min_base_height", threshold: 0.23 },
    { requirementId: "REQ-SAFE-01", gateKind: "min_keepout_clearance", threshold: 0.15 },
  ],
};

const TEST_MJCF = `
<mujoco model="space_quadruped">
  <compiler angle="radian"/>
  <option timestep="0.005" gravity="0 0 -9.81"/>
  <worldbody>
    <body name="trunk" pos="0 0 0.31">
      <freejoint name="root"/>
      <inertial pos="0 0 0" mass="3.2" diaginertia="0.05 0.08 0.10"/>
      <geom name="trunk_geom" type="box" size="0.16 0.08 0.05"/>
      <body name="fl_thigh" pos="0.12 0.11 -0.04">
        <joint name="fl_hip" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
        <inertial pos="-0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
        <geom name="fl_thigh_geom" type="capsule" fromto="0 0 0 -0.10 0 -0.12" size="0.015" contype="0" conaffinity="0"/>
        <body name="fl_shin" pos="-0.10 0 -0.12">
          <joint name="fl_knee" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
          <inertial pos="0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
          <geom name="fl_foot" type="sphere" pos="0.10 0 -0.12" size="0.025" friction="0.6 0.005 0.0001"/>
        </body>
      </body>
      <body name="fr_thigh" pos="0.12 -0.11 -0.04">
        <joint name="fr_hip" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
        <inertial pos="-0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
        <geom name="fr_thigh_geom" type="capsule" fromto="0 0 0 -0.10 0 -0.12" size="0.015" contype="0" conaffinity="0"/>
        <body name="fr_shin" pos="-0.10 0 -0.12">
          <joint name="fr_knee" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
          <inertial pos="0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
          <geom name="fr_foot" type="sphere" pos="0.10 0 -0.12" size="0.025" friction="0.6 0.005 0.0001"/>
        </body>
      </body>
      <body name="rl_thigh" pos="-0.12 0.11 -0.04">
        <joint name="rl_hip" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
        <inertial pos="-0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
        <geom name="rl_thigh_geom" type="capsule" fromto="0 0 0 -0.10 0 -0.12" size="0.015" contype="0" conaffinity="0"/>
        <body name="rl_shin" pos="-0.10 0 -0.12">
          <joint name="rl_knee" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
          <inertial pos="0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
          <geom name="rl_foot" type="sphere" pos="0.10 0 -0.12" size="0.025" friction="0.6 0.005 0.0001"/>
        </body>
      </body>
      <body name="rr_thigh" pos="-0.12 -0.11 -0.04">
        <joint name="rr_hip" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
        <inertial pos="-0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
        <geom name="rr_thigh_geom" type="capsule" fromto="0 0 0 -0.10 0 -0.12" size="0.015" contype="0" conaffinity="0"/>
        <body name="rr_shin" pos="-0.10 0 -0.12">
          <joint name="rr_knee" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
          <inertial pos="0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
          <geom name="rr_foot" type="sphere" pos="0.10 0 -0.12" size="0.025" friction="0.6 0.005 0.0001"/>
        </body>
      </body>
    </body>
  </worldbody>
  <actuator>
    <position name="act_fl_hip" joint="fl_hip" kp="30" kv="3.0" gear="1"/>
    <position name="act_fl_knee" joint="fl_knee" kp="30" kv="3.0" gear="1"/>
    <position name="act_fr_hip" joint="fr_hip" kp="30" kv="3.0" gear="1"/>
    <position name="act_fr_knee" joint="fr_knee" kp="30" kv="3.0" gear="1"/>
    <position name="act_rl_hip" joint="rl_hip" kp="30" kv="3.0" gear="1"/>
    <position name="act_rl_knee" joint="rl_knee" kp="30" kv="3.0" gear="1"/>
    <position name="act_rr_hip" joint="rr_hip" kp="30" kv="3.0" gear="1"/>
    <position name="act_rr_knee" joint="rr_knee" kp="30" kv="3.0" gear="1"/>
  </actuator>
</mujoco>`;

test("Space Physical AI Anchor PUT/GET round-trip & MuJoCo verification certificate", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-space-anchor-test-"));
  const prevGitDir = process.env["GIT_REPOS_DIR"];
  process.env["GIT_REPOS_DIR"] = path.join(tmpDir, "git-repos");

  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  setAuthDatabase(db);

  const owner = db.createUser("robo_lead", "robo_lead@modelscript.test", "pw_hash", "Robotics Lead");
  const authHeader = `Bearer ${jwt.sign(
    { id: owner.id, username: owner.username, email: owner.email, accountType: owner.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  const space = db.createSpace({
    slug: "physical-ai-cell",
    name: "Physical AI Cell",
    tagline: "Space-anchored MuJoCo RLVR",
    description: "Verifies space.anchor.json persistence and MuJoCo rollout verification",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });

  const app = express();
  app.use(express.json());
  app.use("/api/v1/spaces", spacesRouter(db));

  t.after(() => {
    if (prevGitDir === undefined) delete process.env["GIT_REPOS_DIR"];
    else process.env["GIT_REPOS_DIR"] = prevGitDir;
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  // 1. Initially 404 before space.anchor.json is committed
  await request(app).get(`/api/v1/spaces/${owner.username}/${space.slug}/physical-ai/anchor`).expect(404);

  // 2. Reject invalid anchor manifest
  await request(app)
    .put(`/api/v1/spaces/${owner.username}/${space.slug}/physical-ai/anchor`)
    .set("Authorization", authHeader)
    .send({ schemaVersion: "0.1", spaceId: "" })
    .expect(400);

  // 3. PUT valid anchor manifest and GET it back from Space Git vault
  const putRes = await request(app)
    .put(`/api/v1/spaces/${owner.username}/${space.slug}/physical-ai/anchor`)
    .set("Authorization", authHeader)
    .send(TEST_ANCHOR)
    .expect(200);
  assert.equal(putRes.body.ok, true);
  assert.ok(putRes.body.commitSha);

  const getRes = await request(app)
    .get(`/api/v1/spaces/${owner.username}/${space.slug}/physical-ai/anchor`)
    .expect(200);
  assert.equal(getRes.body.anchor.spaceId, TEST_ANCHOR.spaceId);
  assert.equal(getRes.body.anchor.visualScene.url, "vault://scenes/warehouse.spz");

  // 4. POST /physical-ai/verify runs MuJoCo rollout across nominal + perturbed corner and signs Ed25519 certificate
  const verifyRes = await request(app)
    .post(`/api/v1/spaces/${owner.username}/${space.slug}/physical-ai/verify`)
    .set("Authorization", authHeader)
    .send({
      mjcfXml: TEST_MJCF,
      durationSec: 0.4,
      corners: [{ id: "heavy-payload", paramOverrides: { massScale: 1.4 } }],
    })
    .expect(200);

  assert.equal(verifyRes.body.passed, true);
  assert.equal(verifyRes.body.reward, 1);
  assert.equal(verifyRes.body.anchorSpaceId, TEST_ANCHOR.spaceId);
  assert.equal(verifyRes.body.cornerResults.length, 2);
  assert.equal(verifyRes.body.requirementVerdicts.length, 2);
  assert.ok(verifyRes.body.requirementVerdicts.every((v: { passed: boolean }) => v.passed));
  assert.ok(verifyRes.body.certificate?.signature);
  assert.ok(verifyRes.body.certificate?.publicKeyPem);
  assert.equal(verifyRlvrCertificateSignature(verifyRes.body.certificate), true);
  assert.ok(verifyRes.body.sysml2ProjectId);
  assert.ok(verifyRes.body.sysml2CommitId);

  // 5. Space ECO simulation gate integration on Space Git vault (.mjcf + space.anchor.json)
  const refreshedSpace = db.getSpaceByNamespaceAndSlug(owner.username, space.slug)!;
  const repoPath = refreshedSpace.git_repo_path!;
  commitFilesToBareGitVault({
    repoPath,
    branch: refreshedSpace.default_branch,
    message: "feat: add robot.mjcf to Space vault",
    authorName: owner.username,
    authorEmail: owner.email,
    files: { "robot.mjcf": TEST_MJCF },
  });

  commitFilesToBareGitVault({
    repoPath,
    branch: "eco/tuned-gains",
    message: "feat: tuned MJCF branch",
    authorName: owner.username,
    authorEmail: owner.email,
    files: { "robot.mjcf": TEST_MJCF },
  });

  const ecoPass = await computeEcoSimulationVerificationWithDae({
    repoPath,
    baseRef: refreshedSpace.default_branch,
    targetRef: "eco/tuned-gains",
    impactedModels: ["robot.mjcf"],
  });
  assert.equal(ecoPass.gateStatus, "passed");
  assert.equal(ecoPass.solver, "ModelScript MuJoCo-WASM Physical AI Verifier");
  assert.equal(ecoPass.isSyntheticFallback, false);
  assert.ok(ecoPass.trajectories.length > 5);

  const weakMjcf = TEST_MJCF.replaceAll('kp="30"', 'kp="1.0"').replaceAll('kv="3.0"', 'kv="0.1"');
  commitFilesToBareGitVault({
    repoPath,
    branch: "eco/weak-gains",
    message: "chore: weak MJCF gains",
    authorName: owner.username,
    authorEmail: owner.email,
    files: { "robot.mjcf": weakMjcf },
  });

  const ecoFail = await computeEcoSimulationVerificationWithDae({
    repoPath,
    baseRef: refreshedSpace.default_branch,
    targetRef: "eco/weak-gains",
    impactedModels: ["robot.mjcf"],
  });
  assert.equal(ecoFail.gateStatus, "failed");
  assert.equal(ecoFail.solver, "ModelScript MuJoCo-WASM Physical AI Verifier");

  // 6. RLVR Space Git discovery surfaces space-anchored Physical AI environment
  const discovered = discoverSpaceGitEnvironments(db.db);
  const physEnv = discovered.find((e) => e.envId === `${owner.username}/${space.slug}-physical-ai`) as
    (ReturnType<typeof discoverSpaceGitEnvironments>[number] & SpaceScopedCardMetadata) | undefined;
  assert.ok(physEnv, "Expected Space-anchored Physical AI env to be discovered");
  assert.deepEqual(physEnv.cardBase.languages, ["mjcf"]);
  assert.equal(physEnv.spaceId, space.id);
  assert.ok(physEnv.workspaceFiles?.["space.anchor.json"]);
  assert.ok(physEnv.workspaceFiles?.["robot.mjcf"]);
});
