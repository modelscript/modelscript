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

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { spacesRouter } from "../src/routes/spaces.js";
import { computeEcoSimulationVerification } from "../src/services/spaces/eco-simulation-gate-service.js";
import { commitFilesToBareGitVault, readSpaceGitFileAtRef } from "../src/services/spaces/space-git-vault.js";

test("Real ECO RK4 Simulation Gate & Parameter Conflict Git Writeback", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-eco-rk4-test-"));
  const gitDir = path.join(tmpDir, "git-repos");
  process.env["GIT_REPOS_DIR"] = gitDir;

  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, email, password_hash, display_name, account_type)
       VALUES (1, 'engineer', 'engineer@modelscript.org', 'hash', 'Lead Engineer', 'admin'),
              (2, 'outsider', 'outsider@modelscript.org', 'hash', 'External Viewer', 'user')`,
    )
    .run();

  const engineerToken = jwt.sign(
    {
      id: 1,
      username: "engineer",
      email: "engineer@modelscript.org",
      role: "admin",
      accountType: "admin",
    },
    JWT_SECRET,
  );

  const outsiderToken = jwt.sign(
    {
      id: 2,
      username: "outsider",
      email: "outsider@modelscript.org",
      role: "user",
      accountType: "user",
    },
    JWT_SECRET,
  );

  const app = express();
  app.use(express.json());
  app.use("/api/v1/spaces", spacesRouter(db));

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  });

  const baselineMo = `model ActuatorDamper
  parameter Real k = 4.0 "Spring stiffness";
  parameter Real c = 1.6 "Damping coefficient";
  Real x(start = 1.0) "Displacement";
  Real v(start = 0.0) "Velocity";
equation
  der(x) = v;
  der(v) = -k * x - c * v;
end ActuatorDamper;
`;

  const branchMo = `model ActuatorDamper
  parameter Real k = 9.0 "Spring stiffness";
  parameter Real c = 2.4 "Damping coefficient";
  Real x(start = 1.0) "Displacement";
  Real v(start = 0.0) "Velocity";
equation
  der(x) = v;
  der(v) = -k * x - c * v;
end ActuatorDamper;
`;

  let spaceRepoPath = "";
  let ecoId = "";

  await t.test("1. Provision Space, commit Modelica ODE on main and modified parameter on ECO branch", async () => {
    const createSpaceRes = await request(app)
      .post("/api/v1/spaces")
      .set("Authorization", `Bearer ${engineerToken}`)
      .send({
        ownerType: "user",
        slug: "actuator-lab",
        name: "Actuator Control Lab",
        domainPreset: "systems_general",
        visibility: "public",
      })
      .expect(201);

    spaceRepoPath = createSpaceRes.body.space.git_repo_path;
    assert.ok(spaceRepoPath && fs.existsSync(spaceRepoPath), "Bare Git vault should exist on disk");

    const mainSha = commitFilesToBareGitVault({
      repoPath: spaceRepoPath,
      branch: "main",
      message: "feat: add ActuatorDamper baseline ODE model",
      files: [{ path: "models/ActuatorDamper.mo", content: baselineMo }],
    });
    assert.ok(mainSha, "Baseline commit should succeed");

    const createEcoRes = await request(app)
      .post("/api/v1/spaces/engineer/actuator-lab/ecos")
      .set("Authorization", `Bearer ${engineerToken}`)
      .send({
        title: "Increase ActuatorDamper stiffness k=9.0 and damping c=2.4",
        description: "Tunes response time for faster step recovery",
        severity: "standard",
        sourceBranch: "eco/tune-damper",
        targetBranch: "main",
        impactedModels: ["models/ActuatorDamper.mo"],
      })
      .expect(201);

    ecoId = createEcoRes.body.eco.id;
    assert.ok(ecoId);

    const branchSha = commitFilesToBareGitVault({
      repoPath: spaceRepoPath,
      branch: "eco/tune-damper",
      message: "tune: update k=9.0 and c=2.4 in ActuatorDamper",
      files: [{ path: "models/ActuatorDamper.mo", content: branchMo }],
    });
    assert.ok(branchSha, "Branch commit should succeed");
  });

  await t.test(
    "2. POST .../simulate runs real ModelScript DAE + SUNDIALS/BDF Verifier on baseline vs branch",
    async () => {
      const simRes = await request(app)
        .post(`/api/v1/spaces/engineer/actuator-lab/ecos/${ecoId}/simulate`)
        .set("Authorization", `Bearer ${engineerToken}`)
        .expect(200);

      const sim = simRes.body.simulation;
      assert.equal(sim.isSyntheticFallback, false);
      assert.equal(sim.solver, "ModelScript DAE + SUNDIALS/BDF");
      assert.equal(sim.trajectories.length, 41);
      assert.equal(sim.trajectories[0].time, 0);
      assert.equal(sim.trajectories[40].time, 10);
      assert.equal(sim.variablesCount, 2);
      assert.equal(sim.equationsCount, 2);
      assert.ok(sim.maxRelError > 0.01, `Expected non-zero maxRelError from k=4->9 change, got ${sim.maxRelError}`);
      assert.ok(
        sim.trajectories.some((pt: { baseline: number; branch: number }) => Math.abs(pt.baseline - pt.branch) > 1e-3),
        "Expected baseline and branch RK4 trajectories to diverge due to parameter change",
      );
      assert.ok(sim.checks.some((c: { name: string }) => c.name.includes("Finiteness")));
      assert.ok(sim.checks.some((c: { name: string }) => c.name.includes("Overshoot")));
      assert.ok(sim.checks.some((c: { name: string }) => c.name.includes("Settling")));
    },
  );

  await t.test(
    "3. POST .../resolve-conflict validates inputs and commits reconciled file to eco.source_branch",
    async () => {
      // Reject unauthorized user
      await request(app)
        .post(`/api/v1/spaces/engineer/actuator-lab/ecos/${ecoId}/resolve-conflict`)
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({
          filePath: "models/ActuatorDamper.mo",
          content: baselineMo,
        })
        .expect(403);

      // Reject path traversal
      await request(app)
        .post(`/api/v1/spaces/engineer/actuator-lab/ecos/${ecoId}/resolve-conflict`)
        .set("Authorization", `Bearer ${engineerToken}`)
        .send({
          filePath: "../etc/passwd",
          content: "invalid",
        })
        .expect(400);

      // Reject empty content
      await request(app)
        .post(`/api/v1/spaces/engineer/actuator-lab/ecos/${ecoId}/resolve-conflict`)
        .set("Authorization", `Bearer ${engineerToken}`)
        .send({
          filePath: "models/ActuatorDamper.mo",
          content: "",
        })
        .expect(400);

      // Reject missing ECO
      await request(app)
        .post("/api/v1/spaces/engineer/actuator-lab/ecos/nonexistent-eco/resolve-conflict")
        .set("Authorization", `Bearer ${engineerToken}`)
        .send({
          filePath: "models/ActuatorDamper.mo",
          content: baselineMo,
        })
        .expect(404);

      // Reconcile branch back to baseline parameters (k=4.0, c=1.6)
      const resolveRes = await request(app)
        .post(`/api/v1/spaces/engineer/actuator-lab/ecos/${ecoId}/resolve-conflict`)
        .set("Authorization", `Bearer ${engineerToken}`)
        .send({
          filePath: "models/ActuatorDamper.mo",
          content: baselineMo,
          paramName: "k",
          value: 4.0,
          strategy: "use-target",
        })
        .expect(200);

      assert.equal(resolveRes.body.filePath, "models/ActuatorDamper.mo");
      assert.equal(resolveRes.body.branch, "eco/tune-damper");
      assert.match(resolveRes.body.commitSha, /^[a-f0-9]{40}$/);

      const stored = readSpaceGitFileAtRef({
        repoPath: spaceRepoPath,
        ref: "eco/tune-damper",
        filePath: "models/ActuatorDamper.mo",
      });
      assert.equal(stored, baselineMo);

      // Re-running simulation after reconciliation to baseline should yield zero maxRelError and pass gate
      const reSimRes = await request(app)
        .post(`/api/v1/spaces/engineer/actuator-lab/ecos/${ecoId}/simulate`)
        .set("Authorization", `Bearer ${engineerToken}`)
        .expect(200);
      assert.equal(reSimRes.body.simulation.isSyntheticFallback, false);
      assert.equal(reSimRes.body.simulation.maxRelError, 0);
      assert.equal(reSimRes.body.simulation.gateStatus, "passed");
    },
  );

  await t.test("4. Fallback synthetic preview is preserved when no simulatable Modelica ODE exists", () => {
    const emptyRepoDir = fs.mkdtempSync(path.join(tmpDir, "no-ode-repo-"));
    const fallbackRes = computeEcoSimulationVerification({
      repoPath: emptyRepoDir,
      baseRef: "main",
      targetRef: "eco/docs-only",
      impactedModels: ["docs/overview.md"],
      severity: "standard",
    });
    assert.equal(fallbackRes.isSyntheticFallback, true);
    assert.equal(fallbackRes.solver, "SUNDIALS CVODE (BDF stiff acausal)");
    assert.equal(fallbackRes.trajectories.length, 41);
  });

  await t.test("5. POST .../simulate runs full DAE + SUNDIALS/BDF on acausal connected Modelica circuit", async () => {
    const makeAcausalRcCircuit = (resistanceOhm: number, capacitanceF: number): string => `connector Pin
  Real v;
  flow Real i;
end Pin;

partial model TwoPin
  Pin p;
  Pin n;
  Real v;
  Real i;
equation
  v = p.v - n.v;
  0 = p.i + n.i;
  i = p.i;
end TwoPin;

model Resistor
  extends TwoPin;
  parameter Real R = 10.0;
equation
  v = i * R;
end Resistor;

model Capacitor
  extends TwoPin;
  parameter Real C = 0.25;
  Real vc(start = 0.0, fixed = true);
equation
  vc = v;
  i = C * der(vc);
end Capacitor;

model ConstantVoltage
  extends TwoPin;
  parameter Real V = 12.0;
equation
  v = V;
end ConstantVoltage;

model Ground
  Pin p;
equation
  p.v = 0.0;
end Ground;

model AcausalRcCircuit
  ConstantVoltage src(V = 12.0);
  Resistor r1(R = ${resistanceOhm});
  Capacitor c1(C = ${capacitanceF});
  Ground gnd;
equation
  connect(src.p, r1.p);
  connect(r1.n, c1.p);
  connect(c1.n, src.n);
  connect(src.n, gnd.p);
end AcausalRcCircuit;
`;

    const circuitSpaceRes = await request(app)
      .post("/api/v1/spaces")
      .set("Authorization", `Bearer ${engineerToken}`)
      .send({
        ownerType: "user",
        slug: "rc-circuit-lab",
        name: "Acausal RC Circuit Lab",
        domainPreset: "systems_general",
        visibility: "public",
      })
      .expect(201);

    const circuitRepoPath = circuitSpaceRes.body.space.git_repo_path as string;
    assert.ok(circuitRepoPath && fs.existsSync(circuitRepoPath));

    commitFilesToBareGitVault({
      repoPath: circuitRepoPath,
      branch: "main",
      message: "feat: add baseline acausal RC circuit",
      files: [{ path: "models/AcausalRcCircuit.mo", content: makeAcausalRcCircuit(10.0, 0.25) }],
    });

    const ecoRes = await request(app)
      .post("/api/v1/spaces/engineer/rc-circuit-lab/ecos")
      .set("Authorization", `Bearer ${engineerToken}`)
      .send({
        title: "Reduce RC circuit resistance from 10 Ohm to 4 Ohm",
        description: "Acausal connected circuit DAE verification",
        severity: "standard",
        sourceBranch: "eco/reduce-rc-r",
        targetBranch: "main",
        impactedModels: ["models/AcausalRcCircuit.mo"],
      })
      .expect(201);

    const circuitEcoId = ecoRes.body.eco.id as string;
    commitFilesToBareGitVault({
      repoPath: circuitRepoPath,
      branch: "eco/reduce-rc-r",
      message: "tune: reduce R1 from 10 to 4 Ohm",
      files: [{ path: "models/AcausalRcCircuit.mo", content: makeAcausalRcCircuit(4.0, 0.25) }],
    });

    const simRes = await request(app)
      .post(`/api/v1/spaces/engineer/rc-circuit-lab/ecos/${circuitEcoId}/simulate`)
      .set("Authorization", `Bearer ${engineerToken}`)
      .expect(200);

    const sim = simRes.body.simulation;
    assert.equal(sim.isSyntheticFallback, false);
    assert.equal(sim.solver, "ModelScript DAE + SUNDIALS/BDF");
    assert.ok(sim.maxRelError > 0.05, `Expected non-zero maxRelError, got ${sim.maxRelError}`);
    assert.ok(sim.variablesCount >= 10, `Expected flattened variablesCount >= 10, got ${sim.variablesCount}`);
    assert.ok(sim.equationsCount >= 10, `Expected flattened equationsCount >= 10, got ${sim.equationsCount}`);
    assert.equal(sim.trajectories.length, 41);
    assert.ok(
      sim.trajectories.some((pt: { baseline: number; branch: number }) => Math.abs(pt.branch - pt.baseline) > 1e-3),
      "Expected DAE trajectories to diverge between baseline and modified ECO branch",
    );
    assert.equal(simRes.body.eco.simulation_gate_status, sim.gateStatus);
    assert.equal(simRes.body.eco.simulation_summary.solver, "ModelScript DAE + SUNDIALS/BDF");
    assert.equal(simRes.body.eco.simulation_summary.isSyntheticFallback, false);
  });
});
