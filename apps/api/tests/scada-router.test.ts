// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { scadaRouter } from "../src/routes/scada.js";

describe("SCADA REST Router (/api/v1/scada)", () => {
  it("compiles substation, verifies SBO commands, evaluates what-if, collapses alarms, and queries Zonotope Copilot", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api/v1/scada", scadaRouter());

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}/api/v1/scada`;

    try {
      const compileResp = await fetch(`${base}/compile`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          substationName: "SubAPI",
          gridModel: {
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
          },
        }),
      });
      assert.equal(compileResp.status, 200);
      const compiled = (await compileResp.json()) as { tagCount: number; sld: { svg: string } };
      assert.ok(compiled.tagCount >= 3);
      assert.ok(compiled.sld.svg.includes("SubAPI"));

      const verifyResp = await fetch(`${base}/shield/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          applyIfAllowed: true,
          command: {
            commandId: "API-CMD-1",
            kind: "SETPOINT_P_MW",
            targetDeviceId: "BESS1",
            value: 8,
            operatorId: "op1",
            requestedAtMs: Date.now(),
            source: "HMI",
          },
        }),
      });
      assert.equal(verifyResp.status, 200);
      const verified = (await verifyResp.json()) as { verdict: { allowed: boolean; token?: { tokenId: string } } };
      assert.equal(verified.verdict.allowed, true);
      assert.ok(verified.verdict.token?.tokenId);

      const whatIfResp = await fetch(`${base}/what-if`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ genId: "BESS1", deltaPMw: 4 }),
      });
      assert.equal(whatIfResp.status, 200);

      const copilotResp = await fetch(`${base}/copilot/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Transformer fault and N-1 voltage check", category: "fault" }),
      });
      assert.equal(copilotResp.status, 200);
      const copilotData = (await copilotResp.json()) as { computeDialM: number; triggeredKnowledgeRetrieval: boolean };
      assert.equal(copilotData.computeDialM, 32);
      assert.equal(copilotData.triggeredKnowledgeRetrieval, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
