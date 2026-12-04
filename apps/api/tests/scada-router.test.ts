// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { scadaRouter } from "../src/routes/scada.js";

process.env["NODE_ENV"] = "test";

describe("SCADA REST Router (/api/v1/scada)", () => {
  it("compiles substation, verifies SBO commands, evaluates what-if, collapses alarms, and enforces authz & tenant isolation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "scada-router-test-"));
    const db = new LibraryDatabase(tmpDir);
    setAuthDatabase(db);

    const operatorUser = db.createUser("scada_op", "op@modelscript.test", "hash_pw", "Grid Operator");
    db.db.prepare(`UPDATE users SET account_type = 'operator' WHERE id = ?`).run(operatorUser.id);
    const regularUser = db.createUser("scada_viewer", "viewer@modelscript.test", "hash_pw", "Grid Viewer");
    const otherOperator = db.createUser("scada_op2", "op2@modelscript.test", "hash_pw", "Other Operator");
    db.db.prepare(`UPDATE users SET account_type = 'operator' WHERE id = ?`).run(otherOperator.id);

    const operatorToken = jwt.sign(
      {
        id: operatorUser.id,
        username: operatorUser.username,
        email: operatorUser.email,
        role: "operator",
        accountType: "operator",
      },
      JWT_SECRET,
      { expiresIn: "1h" },
    );
    const viewerToken = jwt.sign(
      {
        id: regularUser.id,
        username: regularUser.username,
        email: regularUser.email,
        role: "user",
        accountType: "user",
      },
      JWT_SECRET,
      { expiresIn: "1h" },
    );
    const otherOpToken = jwt.sign(
      {
        id: otherOperator.id,
        username: otherOperator.username,
        email: otherOperator.email,
        role: "operator",
        accountType: "operator",
      },
      JWT_SECRET,
      { expiresIn: "1h" },
    );

    const app = express();
    app.locals["database"] = db;
    app.use(express.json());
    app.use("/api/v1/scada", scadaRouter());

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}/api/v1/scada`;

    const gridModel = {
      modelId: "SubAPI",
      substationName: "SubAPI",
      baseMva: 100,
      frequencyHz: 60,
      buses: [
        {
          busId: "Bus1",
          name: "Slack",
          baseKv: 138,
          vmPu: 1.0,
          vaDeg: 0,
          minVmPu: 0.95,
          maxVmPu: 1.05,
          pLoadMw: 0,
          qLoadMvar: 0,
          isSlack: true,
          isEnergized: true,
        },
        {
          busId: "Bus2",
          name: "LoadBus",
          baseKv: 138,
          vmPu: 0.99,
          vaDeg: -1,
          minVmPu: 0.95,
          maxVmPu: 1.05,
          pLoadMw: 20,
          qLoadMvar: 3,
          isEnergized: true,
        },
      ],
      branches: [
        {
          branchId: "L12_A",
          name: "Line A",
          fromBusId: "Bus1",
          toBusId: "Bus2",
          kind: "LINE",
          rPu: 0.01,
          xPu: 0.05,
          rateMva: 60,
          inService: true,
        },
        {
          branchId: "L12_B",
          name: "Line B",
          fromBusId: "Bus1",
          toBusId: "Bus2",
          kind: "LINE",
          rPu: 0.01,
          xPu: 0.05,
          rateMva: 60,
          inService: true,
        },
      ],
      breakers: [],
      generators: [
        {
          genId: "G1",
          name: "Tie",
          busId: "Bus1",
          kind: "SYNC_GEN",
          pMw: 15,
          qMvar: 2,
          pMinMw: 0,
          pMaxMw: 100,
          qMinMvar: -40,
          qMaxMvar: 40,
          inService: true,
        },
        {
          genId: "BESS1",
          name: "BESS",
          busId: "Bus2",
          kind: "BESS",
          pMw: 5,
          qMvar: 1,
          pMinMw: -10,
          pMaxMw: 20,
          qMinMvar: -10,
          qMaxMvar: 10,
          inService: true,
        },
      ],
    };

    try {
      // Unauthenticated requests must be rejected with 401
      const unauthState = await fetch(`${base}/state`);
      assert.equal(unauthState.status, 401);
      const unauthCompile = await fetch(`${base}/compile`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ substationName: "SubAPI", gridModel }),
      });
      assert.equal(unauthCompile.status, 401);

      // Non-operator regular user cannot invoke mutating compile/alarm/shield-apply endpoints (403)
      const viewerCompile = await fetch(`${base}/compile`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${viewerToken}` },
        body: JSON.stringify({ substationName: "SubAPI", gridModel }),
      });
      assert.equal(viewerCompile.status, 403);

      const viewerShieldApply = await fetch(`${base}/shield/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${viewerToken}` },
        body: JSON.stringify({
          applyIfAllowed: true,
          topology: gridModel,
          command: {
            commandId: "API-CMD-VIEWER",
            kind: "SETPOINT_P_MW",
            targetDeviceId: "BESS1",
            value: 8,
            operatorId: "spoofed-op",
            requestedAtMs: Date.now(),
            source: "HMI",
          },
        }),
      });
      assert.equal(viewerShieldApply.status, 403);

      const viewerAlarmRaise = await fetch(`${base}/alarms/raise`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${viewerToken}` },
        body: JSON.stringify({ alarmId: "A1", tagId: "SubAPI.Bus1.VM_PU", message: "High voltage" }),
      });
      assert.equal(viewerAlarmRaise.status, 403);

      // Operator compiles substation
      const compileResp = await fetch(`${base}/compile`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify({ substationName: "SubAPI", gridModel }),
      });
      assert.equal(compileResp.status, 200);
      const compiled = (await compileResp.json()) as { tagCount: number; sld: { svg: string } };
      assert.ok(compiled.tagCount >= 3);
      assert.ok(compiled.sld.svg.includes("SubAPI"));

      // Tenant isolation: another operator sees uninitialized state for their own session
      const otherStateResp = await fetch(`${base}/state`, {
        headers: { Authorization: `Bearer ${otherOpToken}` },
      });
      assert.equal(otherStateResp.status, 200);
      const otherState = (await otherStateResp.json()) as { initialized: boolean; substationName: string | null };
      assert.equal(otherState.initialized, false);
      assert.equal(otherState.substationName, null);

      // Cross-org spoofing must be rejected with 403
      const spoofOrgResp = await fetch(`${base}/state`, {
        headers: { Authorization: `Bearer ${otherOpToken}`, "x-modelscript-org-id": "99999" },
      });
      assert.equal(spoofOrgResp.status, 403);

      // Safety shield verification overrides spoofed client operatorId with req.user-derived operatorId
      const verifyResp = await fetch(`${base}/shield/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify({
          applyIfAllowed: true,
          command: {
            commandId: "API-CMD-1",
            kind: "SETPOINT_P_MW",
            targetDeviceId: "BESS1",
            value: 8,
            operatorId: "spoofed-client-id",
            requestedAtMs: Date.now(),
            source: "HMI",
          },
        }),
      });
      assert.equal(verifyResp.status, 200);
      const verified = (await verifyResp.json()) as {
        verdict: { allowed: boolean; token?: { tokenId: string; operatorId: string } };
      };
      assert.equal(verified.verdict.allowed, true);
      assert.ok(verified.verdict.token?.tokenId);
      assert.equal(verified.verdict.token?.operatorId, `${operatorUser.username}#${operatorUser.id}`);

      // Alarm raise & ack derives operatorId from req.user
      const raiseResp = await fetch(`${base}/alarms/raise`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify({ alarmId: "ALM-1", tagId: "SubAPI.Bus1.VM_PU", message: "Voltage excursion" }),
      });
      assert.equal(raiseResp.status, 200);

      const ackResp = await fetch(`${base}/alarms/ALM-1/ack`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify({ operatorId: "forged-dispatcher" }),
      });
      assert.equal(ackResp.status, 200);
      const ackData = (await ackResp.json()) as { alarm?: { ackedBy?: string } };
      assert.equal(ackData.alarm?.ackedBy, `${operatorUser.username}#${operatorUser.id}`);

      const whatIfResp = await fetch(`${base}/what-if`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify({ genId: "BESS1", deltaPMw: 4 }),
      });
      assert.equal(whatIfResp.status, 200);

      const copilotResp = await fetch(`${base}/copilot/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify({ prompt: "Transformer fault and N-1 voltage check", category: "fault" }),
      });
      assert.equal(copilotResp.status, 200);
      const copilotData = (await copilotResp.json()) as { computeDialM: number; triggeredKnowledgeRetrieval: boolean };
      assert.equal(copilotData.computeDialM, 32);
      assert.equal(copilotData.triggeredKnowledgeRetrieval, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        db.db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });
});
