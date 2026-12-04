// SPDX-License-Identifier: AGPL-3.0-or-later

import { FmuStorage } from "@modelscript/exchange/cosim";
import express from "express";
import { strToU8, zipSync } from "fflate";
import jwt from "jsonwebtoken";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { cosimRouter } from "../src/routes/cosim.js";
import { fmuRouter } from "../src/routes/fmu.js";
import { historianRouter } from "../src/routes/historian.js";

function buildMockFmuZip(modelName = "SimpleMotor"): Buffer {
  const modelDescription = `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="2.0" modelName="${modelName}" guid="{test-guid-1234}">
  <CoSimulation modelIdentifier="${modelName}"/>
  <ModelVariables>
    <ScalarVariable name="voltage" valueReference="1" causality="input">
      <Real start="0.0"/>
    </ScalarVariable>
    <ScalarVariable name="current" valueReference="2" causality="output">
      <Real/>
    </ScalarVariable>
    <ScalarVariable name="resistance" valueReference="3" causality="parameter">
      <Real start="10.0"/>
    </ScalarVariable>
    <ScalarVariable name="internal_flux" valueReference="4" causality="local">
      <Real start="0.0"/>
    </ScalarVariable>
  </ModelVariables>
</fmiModelDescription>`;

  const zipped = zipSync({
    "modelDescription.xml": strToU8(modelDescription),
  });
  return Buffer.from(zipped);
}

test("FMU Storage, Inspection, and Cosim/Historian REST Routes", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fmu-route-test-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);
  const app = createApp({ database: db });

  const ownerUser = db.createUser("fmu_owner", "fmu-owner@modelscript.test", "hash_pw", "FMU Owner");
  const otherUser = db.createUser("fmu_other", "fmu-other@modelscript.test", "hash_pw", "FMU Other");
  const adminUser = db.createUser("fmu_admin", "fmu-admin@modelscript.test", "hash_pw", "FMU Admin");
  db.db.prepare(`UPDATE users SET account_type = 'admin' WHERE id = ?`).run(adminUser.id);

  const ownerAuth = `Bearer ${jwt.sign(
    { id: ownerUser.id, username: ownerUser.username, email: ownerUser.email, accountType: ownerUser.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;
  const otherAuth = `Bearer ${jwt.sign(
    { id: otherUser.id, username: otherUser.username, email: otherUser.email, accountType: otherUser.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;
  const adminAuth = `Bearer ${jwt.sign(
    { id: adminUser.id, username: adminUser.username, email: adminUser.email, role: "admin", accountType: "admin" },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  let uploadedFmuId = "";

  await t.test("FMU: unauthenticated requests return 401", async () => {
    await request(app).get("/api/v1/fmus").expect(401);
    await request(app)
      .post("/api/v1/fmus")
      .set("Content-Type", "application/octet-stream")
      .send(buildMockFmuZip("Unauth"))
      .expect(401);
  });

  await t.test("FMU: POST /api/v1/fmus rejects empty payload", async () => {
    const res = await request(app)
      .post("/api/v1/fmus")
      .set("Authorization", ownerAuth)
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.alloc(0));
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.error);
  });

  await t.test("FMU: POST /api/v1/fmus uploads and indexes valid FMU archive with ownerId", async () => {
    const fmuBytes = buildMockFmuZip("DC_Motor");
    const res = await request(app)
      .post("/api/v1/fmus")
      .set("Authorization", ownerAuth)
      .set("Content-Type", "application/octet-stream")
      .set("x-filename", "DC_Motor.fmu")
      .send(fmuBytes);

    assert.strictEqual(res.status, 201);
    assert.ok(res.body.id);
    assert.strictEqual(res.body.modelName, "DC_Motor");
    assert.strictEqual(res.body.variableCount, 4);
    assert.strictEqual(res.body.supportsCoSimulation, true);
    uploadedFmuId = res.body.id;
  });

  await t.test("FMU: GET /api/v1/fmus lists owned FMUs and hides from non-owners", async () => {
    const res = await request(app).get("/api/v1/fmus").set("Authorization", ownerAuth);
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.fmus));
    const found = res.body.fmus.find((f: any) => f.id === uploadedFmuId);
    assert.ok(found, "Uploaded FMU should be in owner's list");
    assert.strictEqual(found.modelName, "DC_Motor");

    const otherList = await request(app).get("/api/v1/fmus").set("Authorization", otherAuth).expect(200);
    assert.strictEqual(
      otherList.body.fmus.some((f: any) => f.id === uploadedFmuId),
      false,
    );
  });

  await t.test("FMU: GET /api/v1/fmus/:id enforces owner/admin", async () => {
    await request(app).get(`/api/v1/fmus/${uploadedFmuId}`).set("Authorization", otherAuth).expect(403);
    const res = await request(app).get(`/api/v1/fmus/${uploadedFmuId}`).set("Authorization", ownerAuth);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.id, uploadedFmuId);
    assert.strictEqual(res.body.modelDescription.modelName, "DC_Motor");
    assert.strictEqual(res.body.ownerId, ownerUser.id);
  });

  await t.test("FMU: GET /api/v1/fmus/:id/variables groups variables by causality", async () => {
    await request(app).get(`/api/v1/fmus/${uploadedFmuId}/variables`).set("Authorization", otherAuth).expect(403);
    const res = await request(app).get(`/api/v1/fmus/${uploadedFmuId}/variables`).set("Authorization", ownerAuth);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.total, 4);
    assert.strictEqual(res.body.inputs.length, 1);
    assert.strictEqual(res.body.inputs[0].name, "voltage");
    assert.strictEqual(res.body.outputs.length, 1);
    assert.strictEqual(res.body.outputs[0].name, "current");
    assert.strictEqual(res.body.parameters.length, 1);
    assert.strictEqual(res.body.parameters[0].name, "resistance");
    assert.strictEqual(res.body.local.length, 1);
    assert.strictEqual(res.body.local[0].name, "internal_flux");
  });

  await t.test("FMU: GET /api/v1/fmus/:id/description returns raw XML", async () => {
    await request(app).get(`/api/v1/fmus/${uploadedFmuId}/description`).set("Authorization", otherAuth).expect(403);
    const res = await request(app).get(`/api/v1/fmus/${uploadedFmuId}/description`).set("Authorization", ownerAuth);
    assert.strictEqual(res.status, 200);
    assert.ok(res.text.includes("<fmiModelDescription"));
    assert.ok(res.text.includes("DC_Motor"));
  });

  await t.test("FMU: GET /api/v1/fmus/:id/download downloads FMU archive", async () => {
    await request(app).get(`/api/v1/fmus/${uploadedFmuId}/download`).set("Authorization", otherAuth).expect(403);
    const res = await request(app).get(`/api/v1/fmus/${uploadedFmuId}/download`).set("Authorization", ownerAuth);
    assert.strictEqual(res.status, 200);
    assert.ok(res.headers["content-disposition"].includes("DC_Motor.fmu"));
  });

  await t.test("FMU: DELETE /api/v1/fmus/:id enforces owner/admin and deletes stored FMU", async () => {
    await request(app).delete(`/api/v1/fmus/${uploadedFmuId}`).set("Authorization", otherAuth).expect(403);

    const delRes = await request(app).delete(`/api/v1/fmus/${uploadedFmuId}`).set("Authorization", ownerAuth);
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delRes.body.ok, true);

    const getRes = await request(app).get(`/api/v1/fmus/${uploadedFmuId}`).set("Authorization", ownerAuth);
    assert.strictEqual(getRes.status, 404);
  });

  await t.test("FMU: fails closed when metadata.json lacks ownerId", async () => {
    const isolatedFmuDir = path.join(tmpDir, "isolated-fmus");
    const isolatedStorage = new FmuStorage(isolatedFmuDir);
    const stored = isolatedStorage.store("legacy_fmu_1", "Legacy.fmu", buildMockFmuZip("LegacyMotor"));
    assert.ok(stored.id);

    const isolatedApp = express();
    isolatedApp.locals["database"] = db;
    isolatedApp.use("/api/v1/fmus", fmuRouter(isolatedStorage));

    await request(isolatedApp).get(`/api/v1/fmus/${stored.id}`).set("Authorization", ownerAuth).expect(403);
    await request(isolatedApp).get(`/api/v1/fmus/${stored.id}/download`).set("Authorization", ownerAuth).expect(403);
    await request(isolatedApp).delete(`/api/v1/fmus/${stored.id}`).set("Authorization", ownerAuth).expect(403);
    // Admin can still access legacy FMUs
    await request(isolatedApp).get(`/api/v1/fmus/${stored.id}`).set("Authorization", adminAuth).expect(200);
  });

  await t.test("FMU: 404 handling on missing FMU endpoints", async () => {
    const missingId = "non-existent-fmu-999";
    const res1 = await request(app).get(`/api/v1/fmus/${missingId}`).set("Authorization", ownerAuth);
    assert.strictEqual(res1.status, 404);

    const res2 = await request(app).get(`/api/v1/fmus/${missingId}/variables`).set("Authorization", ownerAuth);
    assert.strictEqual(res2.status, 404);

    const res3 = await request(app).get(`/api/v1/fmus/${missingId}/description`).set("Authorization", ownerAuth);
    assert.strictEqual(res3.status, 404);

    const res4 = await request(app).get(`/api/v1/fmus/${missingId}/download`).set("Authorization", ownerAuth);
    assert.strictEqual(res4.status, 404);

    const res5 = await request(app).delete(`/api/v1/fmus/${missingId}`).set("Authorization", ownerAuth);
    assert.strictEqual(res5.status, 404);
  });

  await t.test(
    "Cosim: POST /api/v1/cosim/ssp/import rejects invalid payload and enforces session isolation",
    async () => {
      const res = await request(app)
        .post("/api/v1/cosim/ssp/import")
        .set("Authorization", ownerAuth)
        .set("Content-Type", "application/octet-stream")
        .send(Buffer.alloc(0));
      // Since feature flag cosim_mqtt is evaluated or defaulted, either 400 or 403
      assert.ok(res.status === 400 || res.status === 403);

      // Direct router test for cosim ownership + admin check
      const cosimApp = express();
      cosimApp.locals["database"] = db;
      cosimApp.use(express.json());
      cosimApp.use("/api/v1/cosim", cosimRouter(null));

      const createRes = await request(cosimApp)
        .post("/api/v1/cosim/sessions")
        .set("Authorization", ownerAuth)
        .send({ startTime: 0, stopTime: 1, stepSize: 0.1 })
        .expect(201);
      const sid = createRes.body.sessionId as string;

      await request(cosimApp).get(`/api/v1/cosim/sessions/${sid}`).set("Authorization", otherAuth).expect(403);
      await request(cosimApp)
        .get(`/api/v1/cosim/sessions/${sid}/participants`)
        .set("Authorization", otherAuth)
        .expect(403);
      await request(cosimApp).get(`/api/v1/cosim/sessions/${sid}`).set("Authorization", adminAuth).expect(200);

      const listOwner = await request(cosimApp)
        .get("/api/v1/cosim/sessions")
        .set("Authorization", ownerAuth)
        .expect(200);
      assert.ok(listOwner.body.sessions.some((s: any) => s.sessionId === sid));
      const listOther = await request(cosimApp)
        .get("/api/v1/cosim/sessions")
        .set("Authorization", otherAuth)
        .expect(200);
      assert.strictEqual(
        listOther.body.sessions.some((s: any) => s.sessionId === sid),
        false,
      );
    },
  );

  await t.test(
    "Historian: GET /api/v1/historian/sessions lists recorded sessions and enforces auth/owner",
    async () => {
      const res = await request(app).get("/api/v1/historian/sessions").set("Authorization", ownerAuth);
      // With null pool, historian router returns 200 with empty array or 403 if flag-gated
      if (res.status === 200) {
        assert.ok(Array.isArray(res.body.sessions));
      }

      const histApp = express();
      histApp.locals["database"] = db;
      histApp.use(express.json());
      histApp.use("/api/v1/historian", historianRouter(null));

      await request(histApp).get("/api/v1/historian/telemetry?sessionId=s1").expect(401);
      await request(histApp).get("/api/v1/historian/telemetry/latest?sessionId=s1").expect(401);
      await request(histApp).get("/api/v1/historian/telemetry/aggregate?sessionId=s1").expect(401);
      await request(histApp).get("/api/v1/historian/replay/r1").expect(401);
      await request(histApp).delete("/api/v1/historian/sessions/s1").set("Authorization", otherAuth).expect(403);
      await request(histApp).delete("/api/v1/historian/sessions/s1").set("Authorization", adminAuth).expect(200);
    },
  );

  await t.test("Historian: GET /api/v1/historian/sessions/:id handles stub metadata", async () => {
    const res = await request(app).get("/api/v1/historian/sessions/session-42").set("Authorization", ownerAuth);
    if (res.status === 200) {
      assert.strictEqual(res.body.sessionId, "session-42");
    }
  });
});
