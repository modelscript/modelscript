// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";
process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";

test("Digital Thread Hypergraph Explorer REST Endpoints", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-route-test-"));
  const db = new LibraryDatabase(tmpDir);
  const app = createApp({ database: db });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  await t.test("GET /api/v1/threads/graph returns multi-domain thread topology", async () => {
    const res = await request(app).get("/api/v1/threads/graph").expect(200);

    assert.ok(res.body.threads);
    assert.ok(Array.isArray(res.body.threads));
    assert.ok(res.body.threads.length >= 3, "Should include 3 seeded threads");
    assert.ok(res.body.domains);
    assert.ok(res.body.summary);
    assert.strictEqual(res.body.summary.totalThreads, res.body.threads.length);

    // Verify thread 101 has nodes in requirements, sysml2, modelica, cad, fea, bom
    const t101 = res.body.threads.find((th: any) => th.threadId === 101);
    assert.ok(t101);
    assert.strictEqual(t101.status, "synced");
    assert.strictEqual(t101.nodes.length, 6);

    const domains = t101.nodes.map((n: any) => n.domain);
    assert.ok(domains.includes("requirements"));
    assert.ok(domains.includes("sysml2"));
    assert.ok(domains.includes("modelica"));
    assert.ok(domains.includes("cad"));
    assert.ok(domains.includes("fea"));
    assert.ok(domains.includes("bom"));
  });

  await t.test("GET /api/v1/threads/blast-radius computes affected downstream nodes", async () => {
    const res = await request(app).get("/api/v1/threads/blast-radius?domain=sysml2&nodeId=2001").expect(200);

    assert.ok(res.body.root);
    assert.ok(Array.isArray(res.body.impactedNodes));
    assert.ok(Array.isArray(res.body.impactedThreads));
    assert.ok(res.body.domainNames);
  });

  await t.test("POST /api/v1/threads/conflicts/diagnose inspects conflict slot with physics-simplex", async () => {
    const res = await request(app)
      .post("/api/v1/threads/conflicts/diagnose")
      .send({ conflictId: "conflict_bus_voltage" })
      .expect(200);

    assert.strictEqual(res.body.conflictId, "conflict_bus_voltage");
    assert.strictEqual(res.body.status, "conflicted");
    assert.strictEqual(res.body.strategy, "physics-simplex");
    assert.strictEqual(res.body.sourceProposal.value, 24.0);
    assert.strictEqual(res.body.targetProposal.value, 12.0);
    assert.strictEqual(res.body.simplexConsensus, 18.0);
    assert.deepStrictEqual(res.body.physicsEnvelope, { min: 10.0, max: 48.0 });
  });

  await t.test("POST /api/v1/threads/conflicts/reconcile resolves conflict and updates hypergraph", async () => {
    const res = await request(app)
      .post("/api/v1/threads/conflicts/reconcile")
      .send({ conflictId: "conflict_bus_voltage", strategy: "physics-simplex" })
      .expect(200);

    assert.strictEqual(res.body.conflictId, "conflict_bus_voltage");
    assert.strictEqual(res.body.status, "resolved");
    assert.strictEqual(res.body.resolvedValue, 18.0);
    assert.strictEqual(res.body.isSynchronized, true);

    // Verify conflict diagnosed is now cleared
    const diagRes = await request(app)
      .post("/api/v1/threads/conflicts/diagnose")
      .send({ conflictId: "conflict_bus_voltage" })
      .expect(200);

    assert.strictEqual(diagRes.body.status, "synced");
  });

  await t.test("POST /api/v1/threads/trade-study evaluates non-dominated Pareto frontier", async () => {
    const res = await request(app)
      .post("/api/v1/threads/trade-study")
      .send({
        studyName: "DronePowertrainTrade",
        objectives: [
          { name: "mass", sense: "minimize", unit: "kg" },
          { name: "efficiency", sense: "maximize", unit: "%" },
        ],
        candidates: [
          {
            id: "c1",
            name: "High Torque Direct Drive",
            parameters: { vBus: 48 },
            objectives: { mass: 14.5, efficiency: 91.2 },
          },
          {
            id: "c2",
            name: "Lightweight High Speed",
            parameters: { vBus: 24 },
            objectives: { mass: 9.8, efficiency: 86.4 },
          },
          {
            id: "c3",
            name: "Balanced Hybrid Geared",
            parameters: { vBus: 36 },
            objectives: { mass: 11.2, efficiency: 89.8 },
          },
        ],
      })
      .expect(200);

    assert.strictEqual(res.body.studyName, "DronePowertrainTrade");
    assert.strictEqual(res.body.totalCandidates, 3);
    assert.ok(Array.isArray(res.body.paretoFront));
    assert.ok(res.body.paretoFront.length > 0);
    assert.ok(res.body.kneePoint);
    assert.ok(typeof res.body.hypervolumeEstimate === "number");
  });

  await t.test("POST /api/v1/threads/seed-demo populates sample threads", async () => {
    const res = await request(app).post("/api/v1/threads/seed-demo").expect(200);
    assert.strictEqual(res.body.success, true);
    assert.ok(res.body.threadCount >= 3);
  });

  await t.test(
    "POST /api/v1/threads/correspondence/evaluate indexes E/E workspace files and persists PagedStorageEngine graph",
    async () => {
      const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
      const exDir = path.join(repoRoot, "packages/examples/ev-bms-ee-thread");
      const files = fs
        .readdirSync(exDir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(?:dbc|arxml|c|kicad_sch|wireviz\.yml|a2l|json)$/i.test(e.name))
        .map((e) => ({
          path: e.name,
          content: fs.readFileSync(path.join(exDir, e.name), "utf-8"),
        }));

      const res = await request(app)
        .post("/api/v1/threads/correspondence/evaluate")
        .send({ files, query: "BMS_CellTemp", impact: "J1", persistPaged: true })
        .expect(200);

      const codes = new Set<string>(res.body.report.diagnostics.map((d: { code: string }) => d.code));
      for (const expected of ["EE001", "EE002", "EE003", "EE004", "EE005", "EE006"]) {
        assert.ok(codes.has(expected), `Expected ${expected} in API correspondence diagnostics`);
      }
      assert.ok(Array.isArray(res.body.chains) && res.body.chains.length > 0);
      assert.ok(typeof res.body.mermaid === "string" && res.body.mermaid.includes("flowchart LR"));
      assert.ok(res.body.impact.impactedLanguages.includes("kicad"));
      assert.ok(res.body.impact.impactedLanguages.includes("wireviz"));
      assert.ok(res.body.pagedStats.triplesInserted > 0);
    },
  );
});
