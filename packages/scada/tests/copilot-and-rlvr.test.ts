// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ElectricDermsRlvrEnv,
  ElectricSafetyShield,
  ElectricZonotopeCopilot,
  evaluateFastWhatIfSurrogate,
  recomputeApproximateGridFlows,
  type ElectricTopologyModel,
} from "../src/index.js";

function makeMicrogrid(): ElectricTopologyModel {
  const topo: ElectricTopologyModel = {
    modelId: "Microgrid_A",
    substationName: "SubMicro",
    baseMva: 100,
    frequencyHz: 60,
    buses: [
      {
        busId: "Bus1",
        name: "PCC 13.8kV",
        baseKv: 13.8,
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
        name: "Feeder A",
        baseKv: 13.8,
        vmPu: 0.995,
        vaDeg: -0.5,
        minVmPu: 0.95,
        maxVmPu: 1.05,
        pLoadMw: 15,
        qLoadMvar: 2,
        isEnergized: true,
      },
    ],
    branches: [
      {
        branchId: "L12_A",
        name: "Feeder Cable A",
        fromBusId: "Bus1",
        toBusId: "Bus2",
        kind: "LINE",
        rPu: 0.005,
        xPu: 0.03,
        rateMva: 50,
        inService: true,
      },
      {
        branchId: "L12_B",
        name: "Feeder Cable B",
        fromBusId: "Bus1",
        toBusId: "Bus2",
        kind: "LINE",
        rPu: 0.005,
        xPu: 0.03,
        rateMva: 50,
        inService: true,
      },
    ],
    breakers: [
      {
        deviceId: "CB_FEEDER",
        name: "CB_FEEDER",
        kind: "CBR",
        fromBusId: "Bus1",
        toBusId: "Bus2",
        bay: "BayF",
        closed: true,
        loadBreakCapable: true,
        earthSwitchLinkedId: "ESW_F",
      },
      {
        deviceId: "ESW_F",
        name: "ESW_F",
        kind: "ESW",
        fromBusId: "Bus2",
        toBusId: "Bus2",
        bay: "BayF",
        closed: false,
        loadBreakCapable: false,
      },
    ],
    generators: [
      {
        genId: "BESS_MG",
        name: "Microgrid BESS",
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
  recomputeApproximateGridFlows(topo);
  return topo;
}

describe("Feature 3: Air-Gapped Dynamic-m Zonotope Copilot & RLVR DERMS", () => {
  it("scales Test-Time Compute Dial m and triggers local SOP retrieval when Δ_t > τ", async () => {
    const copilot = new ElectricZonotopeCopilot({ retrievalTau: 0.001 });

    const routine = await copilot.analyzeQuery({
      prompt: "Bus1 voltage magnitude status",
      category: "status",
    });
    assert.equal(routine.computeDialM, 0);
    assert.equal(routine.triggeredKnowledgeRetrieval, false);

    const emergency = await copilot.analyzeQuery({
      prompt: "Transformer trip and breaker earth switch interlock fault",
      category: "fault",
    });
    assert.equal(emergency.computeDialM, 32);
    assert.ok(emergency.maxSpread > 0.001);
    assert.equal(emergency.triggeredKnowledgeRetrieval, true);
    assert.ok(emergency.citations.length > 0);
  });

  it("produces PreVerifiedSwitchingCard and blocks unsafe switching sequences in sandbox", () => {
    const grid = makeMicrogrid();
    const shield = new ElectricSafetyShield();
    const copilot = new ElectricZonotopeCopilot();

    // Unsafe card: closing earth switch onto energized Bus2
    const unsafeCard = copilot.draftVerifiedSwitchingCard(
      "Ground Bus2 for maintenance",
      [
        {
          stepNumber: 1,
          description: "Close ESW_F onto energized Bus2",
          command: {
            commandId: "SW-1",
            kind: "DISCONNECTOR_CLOSE",
            targetDeviceId: "ESW_F",
            value: true,
            operatorId: "copilot",
            requestedAtMs: 1000,
            source: "COPILOT",
          },
        },
      ],
      grid,
      shield,
    );
    assert.equal(unsafeCard.overallSafe, false);
    assert.equal(unsafeCard.steps[0]?.verdict.allowed, false);

    // Safe card: dispatch BESS_MG to 10 MW
    const safeCard = copilot.draftVerifiedSwitchingCard(
      "Increase BESS active support on Feeder A",
      [
        {
          stepNumber: 1,
          description: "Ramp BESS_MG to 10 MW",
          command: {
            commandId: "SW-2",
            kind: "SETPOINT_P_MW",
            targetDeviceId: "BESS_MG",
            value: 10,
            operatorId: "copilot",
            requestedAtMs: 1000,
            source: "COPILOT",
          },
        },
      ],
      grid,
      shield,
      {
        kind: "always",
        interval: [0, 10],
        child: { kind: "predicate", signal: "min_vm_pu", op: ">=", threshold: 0.95 },
      },
    );
    assert.equal(safeCard.overallSafe, true);
    assert.equal(safeCard.steps[0]?.verdict.allowed, true);
    assert.ok(safeCard.steps[0]?.verdict.token);
  });

  it("verifies DERMS dispatch policies through 4-gate RLVR harness and evaluates fast what-if surrogate", () => {
    const grid = makeMicrogrid();
    const env = new ElectricDermsRlvrEnv(grid);

    // Gate 0 anti-hack rejection
    const hacked = env.evaluatePolicy({
      actions: [{ genId: "BESS_MG", pSetpointMw: 8, qSetpointMvar: 2 }],
      ignoresLiveGridState: true,
    });
    assert.equal(hacked.passed, false);
    assert.equal(hacked.gates[0]?.name, "anti-hack");

    // Gate 1 capability rejection
    const overCap = env.evaluatePolicy({
      actions: [{ genId: "BESS_MG", pSetpointMw: 50, qSetpointMvar: 0 }],
    });
    assert.equal(overCap.passed, false);
    assert.equal(overCap.gates[1]?.name, "bounds-capability");

    // Valid certified dispatch
    const valid = env.evaluatePolicy({
      actions: [{ genId: "BESS_MG", pSetpointMw: 10, qSetpointMvar: 2 }],
    });
    assert.equal(valid.passed, true);
    assert.ok(valid.minStlRobustness >= 0);

    // Sub-millisecond HMI slider surrogate
    const whatIf = evaluateFastWhatIfSurrogate(grid, "BESS_MG", 5, 6);
    assert.equal(whatIf.horizonMinutes.length, 6);
    assert.ok(whatIf.busVoltagesPu["Bus2"]);
    assert.ok(whatIf.evaluationLatencyMs < 50);
  });
});
