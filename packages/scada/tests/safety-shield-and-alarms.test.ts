// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  collapseAlarmFlood,
  Dnp3MasterDriver,
  ElectricSafetyShield,
  Isa182AlarmEngine,
  recomputeApproximateGridFlows,
  verifyTokenOfflineAtGateway,
  type ElectricTopologyModel,
  type SupervisoryCommand,
  type SupervisoryCommandToken,
} from "../src/index.js";

function buildRingGrid(): ElectricTopologyModel {
  const topo: ElectricTopologyModel = {
    modelId: "IEEE_3Bus_Ring",
    substationName: "SubEast",
    baseMva: 100,
    frequencyHz: 60,
    buses: [
      {
        busId: "Bus1",
        name: "Slack 138kV",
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
        name: "North 138kV",
        baseKv: 138,
        vmPu: 0.99,
        vaDeg: -1,
        minVmPu: 0.95,
        maxVmPu: 1.05,
        pLoadMw: 30,
        qLoadMvar: 5,
        isEnergized: true,
      },
      {
        busId: "Bus3",
        name: "South 138kV",
        baseKv: 138,
        vmPu: 0.99,
        vaDeg: -1.5,
        minVmPu: 0.95,
        maxVmPu: 1.05,
        pLoadMw: 20,
        qLoadMvar: 4,
        isEnergized: true,
      },
    ],
    branches: [
      {
        branchId: "L12",
        name: "Line 1-2",
        fromBusId: "Bus1",
        toBusId: "Bus2",
        kind: "LINE",
        rPu: 0.01,
        xPu: 0.05,
        rateMva: 80,
        inService: true,
      },
      {
        branchId: "L23",
        name: "Line 2-3",
        fromBusId: "Bus2",
        toBusId: "Bus3",
        kind: "LINE",
        rPu: 0.01,
        xPu: 0.05,
        rateMva: 80,
        inService: true,
      },
      {
        branchId: "L13",
        name: "Line 1-3",
        fromBusId: "Bus1",
        toBusId: "Bus3",
        kind: "LINE",
        rPu: 0.01,
        xPu: 0.05,
        rateMva: 80,
        inService: true,
      },
    ],
    breakers: [
      {
        deviceId: "CB_2",
        name: "CB_2",
        kind: "CBR",
        fromBusId: "Bus1",
        toBusId: "Bus2",
        bay: "Bay2",
        closed: false,
        loadBreakCapable: true,
        earthSwitchLinkedId: "ESW_2",
      },
      {
        deviceId: "ESW_2",
        name: "ESW_2",
        kind: "ESW",
        fromBusId: "Bus2",
        toBusId: "Bus2",
        bay: "Bay2",
        closed: false,
        loadBreakCapable: false,
      },
      {
        deviceId: "DIS_12",
        name: "DIS_12",
        kind: "DIS",
        fromBusId: "Bus1",
        toBusId: "Bus2",
        bay: "Bay12",
        closed: true,
        loadBreakCapable: false,
      },
    ],
    generators: [
      {
        genId: "G1",
        name: "Slack Gen",
        busId: "Bus1",
        kind: "SYNC_GEN",
        pMw: 45,
        qMvar: 5,
        pMinMw: 0,
        pMaxMw: 150,
        qMinMvar: -50,
        qMaxMvar: 50,
        inService: true,
      },
      {
        genId: "BESS_2",
        name: "BESS 2",
        busId: "Bus2",
        kind: "BESS",
        pMw: 5,
        qMvar: 4,
        pMinMw: -20,
        pMaxMw: 40,
        qMinMvar: -20,
        qMaxMvar: 20,
        inService: true,
      },
    ],
  };
  recomputeApproximateGridFlows(topo);
  return topo;
}

describe("Feature 2: Formal Supervisory Safety Shield & Fail-Closed SBO Driver", () => {
  it("blocks cyber-physical False Data Injection (Stage 0) when PMU/RTU measurements violate KCL", () => {
    const grid = buildRingGrid();
    const shield = new ElectricSafetyShield();
    const cmd: SupervisoryCommand = {
      commandId: "CMD-1",
      kind: "SETPOINT_P_MW",
      targetDeviceId: "BESS_2",
      value: 10,
      operatorId: "op1",
      requestedAtMs: 1000,
      source: "HMI",
    };

    const verdict = shield.verifyCommand(cmd, grid, {
      busNetPowerMw: { Bus2: 95.0 }, // Spoofed injection contradicts physical branch outflow
    });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.blockedByStage, "STAGE_0_FDI");
  });

  it("blocks closing a breaker onto a grounded bus and opening a disconnector under load (Stage 1)", () => {
    const grid = buildRingGrid();
    grid.breakers.find((b) => b.deviceId === "ESW_2")!.closed = true;
    const shield = new ElectricSafetyShield();

    const closeOnGround: SupervisoryCommand = {
      commandId: "CMD-2",
      kind: "BREAKER_CLOSE",
      targetDeviceId: "CB_2",
      value: true,
      operatorId: "op1",
      requestedAtMs: 1000,
      source: "HMI",
    };
    const v1 = shield.verifyCommand(closeOnGround, grid);
    assert.equal(v1.allowed, false);
    assert.equal(v1.blockedByStage, "STAGE_1_INTERLOCK");

    grid.breakers.find((b) => b.deviceId === "ESW_2")!.closed = false;
    const openDiscUnderLoad: SupervisoryCommand = {
      commandId: "CMD-3",
      kind: "DISCONNECTOR_OPEN",
      targetDeviceId: "DIS_12",
      value: false,
      operatorId: "op1",
      requestedAtMs: 1000,
      source: "HMI",
    };
    const v2 = shield.verifyCommand(openDiscUnderLoad, grid);
    assert.equal(v2.allowed, false);
    assert.equal(v2.blockedByStage, "STAGE_1_INTERLOCK");
  });

  it("blocks N-1 thermal overloads and computes a safe CBF-projected setpoint (Stage 2)", () => {
    const grid = buildRingGrid();
    // Increase loads so pushing BESS_2 negative (charging at -20MW) causes N-1 line overload
    grid.buses[1]!.pLoadMw = 55;
    grid.buses[2]!.pLoadMw = 45;
    recomputeApproximateGridFlows(grid);

    const shield = new ElectricSafetyShield();
    const riskyCmd: SupervisoryCommand = {
      commandId: "CMD-4",
      kind: "SETPOINT_P_MW",
      targetDeviceId: "BESS_2",
      value: -20,
      operatorId: "derms_ai",
      requestedAtMs: 1000,
      source: "DERMS_AI",
    };

    const verdict = shield.verifyCommand(riskyCmd, grid);
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.blockedByStage, "STAGE_2_PHYSICS_N1");
    assert.ok(verdict.recommendedSafeSetpoint !== undefined);
  });

  it("mints Ed25519 ProofManifest token, verifies offline at DNP3 driver, and blocks tampered/expired tokens", async () => {
    const grid = buildRingGrid();
    const shield = new ElectricSafetyShield({ tokenTtlMs: 5000 });
    const driver = new Dnp3MasterDriver();
    await driver.connect();

    const safeCmd: SupervisoryCommand = {
      commandId: "CMD-5",
      kind: "SETPOINT_P_MW",
      targetDeviceId: "BESS_2",
      value: 12,
      operatorId: "op_alice",
      requestedAtMs: 1000,
      source: "HMI",
    };

    const verdict = shield.verifyCommand(safeCmd, grid, undefined, 1000);
    assert.equal(verdict.allowed, true);
    assert.ok(verdict.token);

    // Valid execution at t=2000 (< 6000 expiry)
    const ackOk = await driver.executeSboCommand(safeCmd, verdict.token, shield.publicKeyPem, 2000);
    assert.equal(ackOk.accepted, true);

    // Tampered command value rejected offline
    const tamperedCmd: SupervisoryCommand = { ...safeCmd, value: 99 };
    const ackTampered = await driver.executeSboCommand(tamperedCmd, verdict.token, shield.publicKeyPem, 2000);
    assert.equal(ackTampered.accepted, false);

    // Expired token rejected offline
    const ackExpired = await driver.executeSboCommand(safeCmd, verdict.token, shield.publicKeyPem, 9000);
    assert.equal(ackExpired.accepted, false);
    assert.equal(driver.health().blockedUnauthorizedWrites, 2);
  });

  it("mints PQC ML-DSA-65 SupervisoryCommandToken, verifies offline at gateway, and rejects tampered/mismatched tokens", async () => {
    const grid = buildRingGrid();
    const shield = new ElectricSafetyShield({
      signatureAlgorithm: "ml-dsa-65",
      tokenTtlMs: 5000,
    });
    const driver = new Dnp3MasterDriver();
    await driver.connect();

    const safeCmd: SupervisoryCommand = {
      commandId: "CMD-PQC-1",
      kind: "SETPOINT_P_MW",
      targetDeviceId: "BESS_2",
      value: 12,
      operatorId: "op_alice",
      requestedAtMs: 1000,
      source: "HMI",
    };

    const verdict = shield.verifyCommand(safeCmd, grid, undefined, 1000);
    assert.equal(verdict.allowed, true);
    assert.ok(verdict.token);
    assert.equal(verdict.token.signatureAlgorithm, "ml-dsa-65");
    assert.ok(verdict.token.signatureHex.length > 256);

    // Direct offline gateway verification & driver SBO execution succeed
    const directCheck = verifyTokenOfflineAtGateway(safeCmd, verdict.token, shield.publicKeyPem, 2000);
    assert.equal(directCheck.valid, true);
    const ackOk = await driver.executeSboCommand(safeCmd, verdict.token, shield.publicKeyPem, 2000);
    assert.equal(ackOk.accepted, true);

    // Tampered signature rejected
    const tamperedSigToken: SupervisoryCommandToken = {
      ...verdict.token,
      signatureHex: "00".repeat(verdict.token.signatureHex.length / 2),
    };
    const ackTamperedSig = await driver.executeSboCommand(safeCmd, tamperedSigToken, shield.publicKeyPem, 2000);
    assert.equal(ackTamperedSig.accepted, false);
    assert.ok(ackTamperedSig.reason.includes("ML-DSA-65"));

    // Algorithm mismatch rejected (Ed25519 key or mismatched token.signatureAlgorithm)
    const edKeyPem = crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    const wrongKeyCheck = verifyTokenOfflineAtGateway(safeCmd, verdict.token, edKeyPem, 2000);
    assert.equal(wrongKeyCheck.valid, false);
    assert.ok(wrongKeyCheck.reason.includes("does not match"));

    const mismatchAlgToken: SupervisoryCommandToken = { ...verdict.token, signatureAlgorithm: "ed25519" };
    const mismatchAlgCheck = verifyTokenOfflineAtGateway(safeCmd, mismatchAlgToken, shield.publicKeyPem, 2000);
    assert.equal(mismatchAlgCheck.valid, false);
    assert.ok(mismatchAlgCheck.reason.includes("does not match"));

    // Constructor with explicit ML-DSA-65 PEM pair auto-detects signatureAlgorithm
    const kp = (
      crypto.generateKeyPairSync as unknown as (t: string) => {
        publicKey: crypto.KeyObject;
        privateKey: crypto.KeyObject;
      }
    )("ml-dsa-65");
    const explicitShield = new ElectricSafetyShield({
      privateKeyPem: kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyPem: kp.publicKey.export({ type: "spki", format: "pem" }).toString(),
      tokenTtlMs: 5000,
    });
    const explicitVerdict = explicitShield.verifyCommand(safeCmd, grid, undefined, 1000);
    assert.equal(explicitVerdict.allowed, true);
    assert.equal(explicitVerdict.token?.signatureAlgorithm, "ml-dsa-65");
    if (explicitVerdict.token) {
      const explicitCheck = verifyTokenOfflineAtGateway(
        safeCmd,
        explicitVerdict.token,
        explicitShield.publicKeyPem,
        2000,
      );
      assert.equal(explicitCheck.valid, true);
    }
  });
});

describe("ISA-18.2 Alarm Lifecycle, STL Predictive Alarms & Causal Flood Collapse", () => {
  it("handles ISA-18.2 ack/shelve/chattering and STL predictive robustness margins", () => {
    const engine = new Isa182AlarmEngine();
    // On-delay chattering filter
    assert.equal(
      engine.raiseAlarm({
        alarmId: "ALM-1",
        tagId: "Bus2.VM",
        priority: "HIGH",
        message: "Low V",
        timestampMs: 1000,
        onDelayMs: 500,
      }),
      null,
    );
    const raised = engine.raiseAlarm({
      alarmId: "ALM-1",
      tagId: "Bus2.VM",
      priority: "HIGH",
      message: "Low V",
      timestampMs: 1600,
      onDelayMs: 500,
    });
    assert.ok(raised);
    assert.equal(raised.state, "UNACK_ACTIVE");

    engine.acknowledge("ALM-1", "op_alice", 1700);
    assert.equal(engine.getAlarm("ALM-1")?.state, "ACK_ACTIVE");

    engine.shelve("ALM-1", "Relay calibration in progress", 10_000, 1800);
    assert.equal(engine.getAlarm("ALM-1")?.state, "SHELVED");
    engine.tickShelvedExpirations(12_000);
    assert.equal(engine.getAlarm("ALM-1")?.state, "UNACK_ACTIVE");

    // STL Predictive alarm
    const stlRes = engine.evaluatePredictiveStlAlarm(
      "ALM-STL-V",
      "Bus3.VM",
      { kind: "always", interval: [0, 60], child: { kind: "predicate", signal: "vm_pu", op: ">=", threshold: 0.95 } },
      { time: new Float64Array([0, 20, 40, 60]), signals: { vm_pu: new Float64Array([0.97, 0.96, 0.94, 0.92]) } },
      { busId: "Bus3" },
    );
    assert.ok(stlRes.robustness < 0);
    assert.ok(stlRes.alarm);
    assert.equal(stlRes.alarm.predictedViolationSec, 40);
  });

  it("collapses cascading downstream alarms into a single root-cause cluster", () => {
    const grid = buildRingGrid();
    const engine = new Isa182AlarmEngine();
    const root = engine.raiseAlarm({
      alarmId: "ROOT-BUS1",
      tagId: "Bus1.TRIP",
      busId: "Bus1",
      priority: "CRITICAL",
      message: "Slack transformer trip",
      timestampMs: 100,
    })!;
    const child1 = engine.raiseAlarm({
      alarmId: "SYM-BUS2",
      tagId: "Bus2.UV",
      busId: "Bus2",
      priority: "HIGH",
      message: "Bus 2 Undervoltage",
      timestampMs: 105,
    })!;
    const child2 = engine.raiseAlarm({
      alarmId: "SYM-BUS3",
      tagId: "Bus3.UV",
      busId: "Bus3",
      priority: "HIGH",
      message: "Bus 3 Undervoltage",
      timestampMs: 110,
    })!;

    const clusters = collapseAlarmFlood([root, child1, child2], grid);
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0]?.rootCauseAlarmId, "ROOT-BUS1");
    assert.equal(clusters[0]?.totalCollapsedCount, 3);
    assert.equal(child1.state, "SUPPRESSED");
    assert.equal(child2.state, "SUPPRESSED");
  });
});
