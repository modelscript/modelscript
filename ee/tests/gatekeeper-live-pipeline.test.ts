// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express from "express";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  runGatekeeperScreeningPipeline,
  runGatekeeperScreeningPipelineAsync,
  type GatekeeperLiveEvaluator,
  type GatekeeperLiveMetrics,
  type GatekeeperSubmissionPackage,
} from "../src/admin-devops/gatekeeper-pipeline.js";
import { createGatekeeperRouter } from "../src/admin-devops/gatekeeper-service.js";

function makeBaseSubmission(overrides: Partial<GatekeeperSubmissionPackage> = {}): GatekeeperSubmissionPackage {
  return {
    submissionId: "SUB-LIVE-001",
    developerOrganization: "Horizon Grid Energy LLC",
    plantName: "MESA_BESS_250MW",
    gridInterconnection: "ERCOT",
    ratedMva: 250.0,
    poiKv: 345.0,
    hasRawPowerFlow: false,
    hasDyrDynamics: false,
    hasPscadModel: false,
    hasWasmFirmware: true,
    ...overrides,
  };
}

describe("Live Power Grid Gatekeeper Async Pipeline & Router", () => {
  it("preserves 100% backward compatibility for synchronous runGatekeeperScreeningPipeline", () => {
    const syncApproved = runGatekeeperScreeningPipeline(
      makeBaseSubmission({
        hasRawPowerFlow: true,
        hasDyrDynamics: true,
        hasPscadModel: true,
        staticDiagnosticCount: { errors: 0, warnings: 0 },
        flatStartMaxDriftPercent: 0.01,
        lowestStableScr: 1.2,
        lvrtPass: true,
        hvrtPass: true,
        emtRmsNrmse: 0.02,
      }),
    );
    assert.equal(syncApproved.overallVerdict, "APPROVED");
    assert.equal(syncApproved.compositeScorePercent, 100);
    assert.equal(syncApproved.rejectionReasons.length, 0);

    const syncRejected = runGatekeeperScreeningPipeline(makeBaseSubmission());
    assert.equal(syncRejected.overallVerdict, "REJECTED");
    assert.equal(syncRejected.stages[0]?.verdict, "FAIL");
  });

  it("infers hasRawPowerFlow, hasDyrDynamics, and hasPscadModel from raw content strings", async () => {
    let observedPkg: GatekeeperSubmissionPackage | undefined;
    const evaluator: GatekeeperLiveEvaluator = async (pkg) => {
      observedPkg = pkg;
      return {
        staticDiagnosticCount: { errors: 0, warnings: 0 },
        flatStartMaxDriftPercent: 0.03,
        lowestStableScr: 1.3,
        lvrtPass: true,
        hvrtPass: true,
        emtRmsNrmse: 0.04,
      };
    };

    const scorecard = await runGatekeeperScreeningPipelineAsync(
      makeBaseSubmission({
        hasRawPowerFlow: false,
        hasDyrDynamics: false,
        hasPscadModel: false,
        rawPowerFlowContent: "0, 100.0, 33, 0, 1, 60.0\nQ\n",
        dyrDynamicsContent: "1 'GENROU' 1 6.0 /",
        pscadModelContent: "<project name='Plant'/>",
      }),
      evaluator,
    );

    assert.ok(observedPkg, "liveEvaluator should be invoked when raw content is present");
    assert.equal(observedPkg.hasRawPowerFlow, true);
    assert.equal(observedPkg.hasDyrDynamics, true);
    assert.equal(observedPkg.hasPscadModel, true);
    assert.equal(scorecard.overallVerdict, "APPROVED");
    assert.equal(scorecard.compositeScorePercent, 100);
  });

  it("ignores whitespace-only content when inferring file presence", async () => {
    let called = false;
    const evaluator: GatekeeperLiveEvaluator = async () => {
      called = true;
      return {};
    };

    const scorecard = await runGatekeeperScreeningPipelineAsync(
      makeBaseSubmission({
        rawPowerFlowContent: "   \n\t ",
        dyrDynamicsContent: "",
        pscadModelContent: "  ",
      }),
      evaluator,
    );

    assert.equal(called, false);
    assert.equal(scorecard.overallVerdict, "REJECTED");
    assert.equal(scorecard.stages[0]?.verdict, "FAIL");
  });

  it("produces APPROVED, NEEDS_REVISION, and REJECTED scorecards from live evaluator metrics", async () => {
    const scenarios: Array<{
      label: string;
      metrics: GatekeeperLiveMetrics;
      expectedVerdict: "APPROVED" | "NEEDS_REVISION" | "REJECTED";
    }> = [
      {
        label: "clean interconnection",
        metrics: {
          staticDiagnosticCount: { errors: 0, warnings: 0 },
          flatStartMaxDriftPercent: 0.02,
          lowestStableScr: 1.2,
          lvrtPass: true,
          hvrtPass: true,
          emtRmsNrmse: 0.03,
        },
        expectedVerdict: "APPROVED",
      },
      {
        label: "marginal damping & moderate EMT/RMS divergence",
        metrics: {
          staticDiagnosticCount: { errors: 0, warnings: 2 },
          flatStartMaxDriftPercent: 0.25,
          lowestStableScr: 2.0,
          lvrtPass: true,
          hvrtPass: true,
          emtRmsNrmse: 0.08,
        },
        expectedVerdict: "NEEDS_REVISION",
      },
      {
        label: "weak-grid instability & LVRT cessation",
        metrics: {
          staticDiagnosticCount: { errors: 1, warnings: 0 },
          flatStartMaxDriftPercent: 2.4,
          lowestStableScr: 3.5,
          lvrtPass: false,
          hvrtPass: true,
          emtRmsNrmse: 0.18,
        },
        expectedVerdict: "REJECTED",
      },
    ];

    for (const scenario of scenarios) {
      const scorecard = await runGatekeeperScreeningPipelineAsync(
        makeBaseSubmission({
          rawPowerFlowContent: "1, 'BUS1', 230.0, 3 /",
          dyrDynamicsContent: "1 'REGC_A' 1 /",
          pscadModelContent: "<project name='Test'/>",
        }),
        async () => scenario.metrics,
      );
      assert.equal(
        scorecard.overallVerdict,
        scenario.expectedVerdict,
        `Expected ${scenario.expectedVerdict} for ${scenario.label}`,
      );
    }
  });

  it("respects explicit caller metric overrides over live evaluator results", async () => {
    const evaluator: GatekeeperLiveEvaluator = async () => ({
      staticDiagnosticCount: { errors: 0, warnings: 0 },
      flatStartMaxDriftPercent: 0.01,
      lowestStableScr: 1.2,
      lvrtPass: true,
      hvrtPass: true,
      emtRmsNrmse: 0.02,
    });

    // Caller explicitly overrides lvrtPass=false and flatStartMaxDriftPercent=0.0
    const scorecard = await runGatekeeperScreeningPipelineAsync(
      makeBaseSubmission({
        rawPowerFlowContent: "1, 'BUS1', 230.0, 3 /",
        dyrDynamicsContent: "1 'REGC_A' 1 /",
        pscadModelContent: "<project name='Test'/>",
        lvrtPass: false,
        flatStartMaxDriftPercent: 0.0,
      }),
      evaluator,
    );

    assert.equal(scorecard.overallVerdict, "REJECTED");
    assert.equal(scorecard.stages.find((s) => s.stageNumber === 2)?.verdict, "PASS");
    assert.equal(scorecard.stages.find((s) => s.stageNumber === 4)?.verdict, "FAIL");
  });

  it("skips invoking liveEvaluator when all metrics are already supplied by caller", async () => {
    let called = false;
    const evaluator: GatekeeperLiveEvaluator = async () => {
      called = true;
      return {};
    };

    const scorecard = await runGatekeeperScreeningPipelineAsync(
      makeBaseSubmission({
        rawPowerFlowContent: "1, 'BUS1', 230.0, 3 /",
        dyrDynamicsContent: "1 'REGC_A' 1 /",
        pscadModelContent: "<project name='Test'/>",
        staticDiagnosticCount: { errors: 0, warnings: 0 },
        flatStartMaxDriftPercent: 0.01,
        lowestStableScr: 1.2,
        lvrtPass: true,
        hvrtPass: true,
        emtRmsNrmse: 0.02,
      }),
      evaluator,
    );

    assert.equal(called, false);
    assert.equal(scorecard.overallVerdict, "APPROVED");
  });

  it("wires liveEvaluator through POST /grid-gatekeeper/evaluate and handles errors cleanly", async () => {
    const prevNodeEnv = process.env["NODE_ENV"];
    const prevEnforce = process.env["MSX_LICENSE_ENFORCE"];
    process.env["NODE_ENV"] = "test";
    process.env["MSX_LICENSE_ENFORCE"] = "false";

    const okApp = express();
    okApp.use(
      "/api/v1",
      createGatekeeperRouter({
        liveEvaluator: async (pkg) => {
          assert.ok(pkg.rawPowerFlowContent?.includes("SOLAR_BUS"));
          assert.ok(pkg.dyrDynamicsContent?.includes("REGC_A"));
          assert.ok(pkg.pscadModelContent?.includes("<project"));
          return {
            staticDiagnosticCount: { errors: 0, warnings: 0 },
            flatStartMaxDriftPercent: 0.02,
            lowestStableScr: 1.4,
            lvrtPass: true,
            hvrtPass: true,
            emtRmsNrmse: 0.03,
          };
        },
      }),
    );

    const errApp = express();
    errApp.use(
      "/api/v1",
      createGatekeeperRouter({
        liveEvaluator: async () => {
          throw new Error("Simulated solver crash");
        },
      }),
    );

    const okServer = http.createServer(okApp);
    const errServer = http.createServer(errApp);
    await Promise.all([
      new Promise<void>((resolve) => okServer.listen(0, "127.0.0.1", () => resolve())),
      new Promise<void>((resolve) => errServer.listen(0, "127.0.0.1", () => resolve())),
    ]);

    try {
      const okPort = (okServer.address() as AddressInfo).port;
      const okRes = await fetch(`http://127.0.0.1:${okPort}/api/v1/grid-gatekeeper/evaluate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          plantName: "SOLAR_MESA",
          rawPowerFlowContent: "1, 'SOLAR_BUS', 230.0, 3 /",
          dyrDynamicsContent: "1 'REGC_A' 1 /",
          pscadModelContent: "<project name='SOLAR_MESA'/>",
        }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { overallVerdict: string; compositeScorePercent: number };
      assert.equal(okBody.overallVerdict, "APPROVED");
      assert.equal(okBody.compositeScorePercent, 100);

      const errPort = (errServer.address() as AddressInfo).port;
      const errRes = await fetch(`http://127.0.0.1:${errPort}/api/v1/grid-gatekeeper/evaluate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          plantName: "BROKEN_PLANT",
          rawPowerFlowContent: "1, 'BROKEN', 230.0, 3 /",
        }),
      });
      assert.equal(errRes.status, 500);
      const errBody = (await errRes.json()) as { error: string };
      assert.match(errBody.error, /Simulated solver crash/);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => okServer.close(() => resolve())),
        new Promise<void>((resolve) => errServer.close(() => resolve())),
      ]);
      if (prevNodeEnv === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = prevNodeEnv;
      if (prevEnforce === undefined) delete process.env["MSX_LICENSE_ENFORCE"];
      else process.env["MSX_LICENSE_ENFORCE"] = prevEnforce;
    }
  });
});
