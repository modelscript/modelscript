// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express from "express";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  createGatekeeperRouter,
  generateLicenseKeyPair,
  runGatekeeperScreeningPipeline,
  signEnterpriseLicense,
  type GatekeeperSubmissionPackage,
} from "../src/index.js";

describe("Grid Code Gatekeeper CI/CD for ISOs & Transmission Planners (@modelscript/ee)", () => {
  it("approves fully compliant generator interconnection submission package", () => {
    const pkg: GatekeeperSubmissionPackage = {
      submissionId: "SUB-ERCOT-2026-0042",
      developerOrganization: "Apex Clean Energy LLC",
      plantName: "SOLAR_HORIZON_200MW",
      gridInterconnection: "ERCOT",
      ratedMva: 200.0,
      poiKv: 345.0,
      hasRawPowerFlow: true,
      hasDyrDynamics: true,
      hasPscadModel: true,
      hasWasmFirmware: true,
      staticDiagnosticCount: { errors: 0, warnings: 0 },
      flatStartMaxDriftPercent: 0.02,
      lowestStableScr: 1.2,
      lvrtPass: true,
      hvrtPass: true,
      emtRmsNrmse: 0.035,
    };

    const scorecard = runGatekeeperScreeningPipeline(pkg);

    assert.equal(scorecard.overallVerdict, "APPROVED");
    assert.equal(scorecard.compositeScorePercent, 100);
    assert.equal(scorecard.stages.length, 5);
    assert.equal(scorecard.rejectionReasons.length, 0);

    for (const st of scorecard.stages) {
      assert.equal(st.verdict, "PASS", `Stage ${st.stageNumber} should pass`);
    }

    assert.ok(scorecard.summaryMarkdown.includes("Automated Interconnection Screening Scorecard"));
    assert.ok(scorecard.summaryMarkdown.includes("APPROVED"));
  });

  it("rejects non-compliant package and outputs actionable remediation diagnostics", () => {
    const deficientPkg: GatekeeperSubmissionPackage = {
      submissionId: "SUB-PJM-2026-0811",
      developerOrganization: "Speculative Power Corp",
      plantName: "WIND_RIDGELINE_150MW",
      gridInterconnection: "PJM",
      ratedMva: 150.0,
      poiKv: 230.0,
      hasRawPowerFlow: true,
      hasDyrDynamics: false, // Deficient
      hasPscadModel: true,
      hasWasmFirmware: false,
      staticDiagnosticCount: { errors: 2, warnings: 1 },
      flatStartMaxDriftPercent: 3.5, // Drifting
      lowestStableScr: 3.0, // Control instability
      lvrtPass: false, // Momentary cessation
      hvrtPass: true,
      emtRmsNrmse: 0.16, // High divergence
    };

    const scorecard = runGatekeeperScreeningPipeline(deficientPkg);

    assert.equal(scorecard.overallVerdict, "REJECTED");
    assert.ok(scorecard.compositeScorePercent < 50);
    assert.ok(scorecard.rejectionReasons.length >= 4);

    const s1 = scorecard.stages.find((s) => s.stageNumber === 1);
    assert.equal(s1?.verdict, "FAIL");
    assert.ok(s1?.criticalIssues.some((iss) => iss.includes("Missing PSS/E .dyr")));

    const s2 = scorecard.stages.find((s) => s.stageNumber === 2);
    assert.equal(s2?.verdict, "FAIL");
    assert.ok(s2?.criticalIssues.some((iss) => iss.includes("drift")));

    const s3 = scorecard.stages.find((s) => s.stageNumber === 3);
    assert.equal(s3?.verdict, "FAIL");
    assert.ok(s3?.criticalIssues.some((iss) => iss.includes("weak grid")));

    const s4 = scorecard.stages.find((s) => s.stageNumber === 4);
    assert.equal(s4?.verdict, "FAIL");
    assert.ok(s4?.criticalIssues.some((iss) => iss.includes("momentary cessation")));

    const s5 = scorecard.stages.find((s) => s.stageNumber === 5);
    assert.equal(s5?.verdict, "FAIL");
    assert.ok(s5?.criticalIssues.some((iss) => iss.includes("NRMSE")));

    assert.ok(scorecard.summaryMarkdown.includes("Primary Grounds for Model Rejection"));
    assert.ok(scorecard.summaryMarkdown.includes("Action Required:"));
  });

  it("mounts Grid Code Gatekeeper Express router", () => {
    const router = createGatekeeperRouter();
    assert.ok(router);
    assert.equal(typeof router, "function");
  });

  it("fails closed when dynamic verification telemetry is omitted", () => {
    const unverifiedPkg: GatekeeperSubmissionPackage = {
      submissionId: "SUB-UNVERIFIED-001",
      developerOrganization: "Example Energy LLC",
      plantName: "UNVERIFIED_PLANT",
      gridInterconnection: "Western",
      ratedMva: 100.0,
      poiKv: 230.0,
      hasRawPowerFlow: true,
      hasDyrDynamics: true,
      hasPscadModel: true,
      hasWasmFirmware: true,
    };

    const scorecard = runGatekeeperScreeningPipeline(unverifiedPkg);
    assert.equal(scorecard.overallVerdict, "REJECTED");
    assert.equal(scorecard.stages[0]?.verdict, "PASS");
    for (const stageNumber of [2, 3, 4, 5]) {
      const stage = scorecard.stages.find((s) => s.stageNumber === stageNumber);
      assert.equal(stage?.verdict, "FAIL", `Stage ${stageNumber} should fail when telemetry is omitted`);
    }
    assert.ok(scorecard.rejectionReasons.length >= 4);
  });

  it("H4: gates POST /grid-gatekeeper/evaluate with plm_connectors and requires admin/auditor in production", async () => {
    const prevNodeEnv = process.env["NODE_ENV"];
    const prevEnforce = process.env["MSX_LICENSE_ENFORCE"];
    const prevKey = process.env["MSX_LICENSE_KEY"];
    const prevPubKey = process.env["MSX_LICENSE_PUBLIC_KEY"];

    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const nowSec = Math.floor(Date.now() / 1000);
    const licensedToken = signEnterpriseLicense(
      {
        sub: "iso-planner",
        org: "ISO Planner",
        tier: "appliance",
        seats: 10,
        features: ["plm_connectors"],
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
      privateKeyPem,
    );
    const missingFeatureToken = signEnterpriseLicense(
      {
        sub: "iso-planner",
        org: "ISO Planner",
        tier: "appliance",
        seats: 10,
        features: ["airgap_compliance"],
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
      privateKeyPem,
    );

    const app = express();
    app.use((req, _res, next) => {
      const rawUser = req.headers["x-test-user"];
      if (typeof rawUser === "string") {
        (req as express.Request & { user?: unknown }).user = JSON.parse(rawUser);
      }
      next();
    });
    app.use("/api/v1", createGatekeeperRouter());

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      process.env["NODE_ENV"] = "production";
      process.env["MSX_LICENSE_ENFORCE"] = "true";
      process.env["MSX_LICENSE_PUBLIC_KEY"] = publicKeyPem;

      // Without plm_connectors entitlement -> 403
      process.env["MSX_LICENSE_KEY"] = missingFeatureToken;
      const missingFeatureRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
        },
        body: JSON.stringify({ plantName: "SOLAR_1" }),
      });
      assert.equal(missingFeatureRes.status, 403);

      // With plm_connectors entitlement, unauthenticated in prod -> 401
      process.env["MSX_LICENSE_KEY"] = licensedToken;
      const unauthRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plantName: "SOLAR_1" }),
      });
      assert.equal(unauthRes.status, 401);

      // Non-admin/non-auditor in prod -> 403
      const userRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user": JSON.stringify({ id: 2, role: "user", accountType: "user" }),
        },
        body: JSON.stringify({ plantName: "SOLAR_1" }),
      });
      assert.equal(userRes.status, 403);

      // Auditor in prod -> 200
      const auditorRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user": JSON.stringify({ id: 3, accountType: "auditor" }),
        },
        body: JSON.stringify({ plantName: "SOLAR_1" }),
      });
      assert.equal(auditorRes.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevNodeEnv === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = prevNodeEnv;
      if (prevEnforce === undefined) delete process.env["MSX_LICENSE_ENFORCE"];
      else process.env["MSX_LICENSE_ENFORCE"] = prevEnforce;
      if (prevKey === undefined) delete process.env["MSX_LICENSE_KEY"];
      else process.env["MSX_LICENSE_KEY"] = prevKey;
      if (prevPubKey === undefined) delete process.env["MSX_LICENSE_PUBLIC_KEY"];
      else process.env["MSX_LICENSE_PUBLIC_KEY"] = prevPubKey;
    }
  });
});
