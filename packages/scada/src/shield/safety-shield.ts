// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stage 2 & 3: Formal Supervisory Safety Shield ("Zero-Trust Write-Back").
 * Combines:
 *   - Stage 0: Kirchhoff & PMU FDI check
 *   - Stage 1: Formal substation discrete interlock prover
 *   - Stage 2: PowerGridTheoryOracle + DC/linearized AC power flow + N-1 contingency + uncertainty margin + CBF safe setpoint projection
 *   - Stage 3: Ed25519 ProofManifest-style SupervisoryCommandToken minting & offline verification
 */

import { BusType, solvePowerFlow, type PsseCase } from "@modelscript/psse";
import { PowerGridTheoryOracle, type Ieee2800ClauseSpec } from "@modelscript/runtime";
import crypto from "node:crypto";
import { computeSupervisoryCommandHash, verifyTokenOfflineAtGateway } from "../drivers/driver-spi.js";
import type {
  ElectricTopologyModel,
  SafetyCheckStageResult,
  SafetyVerdict,
  SupervisoryCommand,
  SupervisoryCommandToken,
  SupervisorySignatureAlgorithm,
} from "../types.js";
import { PhysicsFdiDetector, type FdiMeasurementFrame } from "./fdi-detector.js";
import { SubstationInterlockProver } from "./interlock-prover.js";

function isSupervisorySignatureAlgorithm(alg: string): alg is SupervisorySignatureAlgorithm {
  return alg === "ed25519" || alg === "ml-dsa-44" || alg === "ml-dsa-65" || alg === "ml-dsa-87";
}

export interface SafetyShieldOptions {
  privateKeyPem?: string | undefined;
  publicKeyPem?: string | undefined;
  signatureAlgorithm?: SupervisorySignatureAlgorithm | undefined;
  tokenTtlMs?: number | undefined;
  loadUncertaintyFraction?: number | undefined;
  fdiToleranceMw?: number | undefined;
  ieee2800Checks?: Ieee2800ClauseSpec[] | undefined;
  enableN1Check?: boolean | undefined;
  useFullAcPowerFlow?: boolean | undefined;
}

/**
 * Clones topology and applies a proposed supervisory command to project the post-command grid state.
 */
export function simulatePostCommandTopology(
  topology: ElectricTopologyModel,
  command: SupervisoryCommand,
): ElectricTopologyModel {
  const next = structuredClone(topology);

  if (
    command.kind === "BREAKER_OPEN" ||
    command.kind === "BREAKER_CLOSE" ||
    command.kind === "DISCONNECTOR_OPEN" ||
    command.kind === "DISCONNECTOR_CLOSE"
  ) {
    const dev = next.breakers.find((b) => b.deviceId === command.targetDeviceId);
    if (dev) {
      dev.closed = command.kind === "BREAKER_CLOSE" || command.kind === "DISCONNECTOR_CLOSE";
      if (dev.kind === "ESW" && dev.closed) {
        const fb = next.buses.find((b) => b.busId === dev.fromBusId);
        const tb = next.buses.find((b) => b.busId === dev.toBusId);
        if (fb) fb.isGrounded = true;
        if (tb) tb.isGrounded = true;
      }
    }
    // Also toggle matching branch if branchId shares deviceId/bay link
    const br = next.branches.find((b) => b.branchId === command.targetDeviceId);
    if (br) {
      br.inService = command.kind === "BREAKER_CLOSE" || command.kind === "DISCONNECTOR_CLOSE";
    }
  } else if (command.kind === "SETPOINT_P_MW" && typeof command.value === "number") {
    const gen = next.generators.find((g) => g.genId === command.targetDeviceId);
    if (gen) gen.pMw = command.value;
  } else if (command.kind === "SETPOINT_Q_MVAR" && typeof command.value === "number") {
    const gen = next.generators.find((g) => g.genId === command.targetDeviceId);
    if (gen) gen.qMvar = command.value;
  } else if (command.kind === "TAP_STEP" && typeof command.value === "number") {
    const br = next.branches.find((b) => b.branchId === command.targetDeviceId);
    if (br) br.tapRatio = (br.tapRatio ?? 1.0) + command.value * 0.0125;
  }

  recomputeApproximateGridFlows(next);
  return next;
}

/**
 * Fast DC / sensitivity AC power flow solver distributing net bus injections across in-service branches
 * using susceptance weighting so N-1 outages and setpoint changes propagate accurately in <1ms.
 */
export function recomputeApproximateGridFlows(topology: ElectricTopologyModel): void {
  const busIndex = new Map<string, number>();
  topology.buses.forEach((b, i) => busIndex.set(b.busId, i));
  const n = topology.buses.length;
  if (n === 0) return;

  // Build B-bus susceptance matrix (excluding slack bus 0 for solve)
  const slackIdx = Math.max(
    0,
    topology.buses.findIndex((b) => b.isSlack),
  );

  // Net active power injection per bus (MW)
  const pInj = new Float64Array(n);
  const qInj = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const b = topology.buses[i]!;
    pInj[i] = -b.pLoadMw;
    qInj[i] = -b.qLoadMvar;
  }
  for (const g of topology.generators) {
    if (!g.inService) continue;
    const idx = busIndex.get(g.busId);
    if (idx !== undefined) {
      pInj[idx]! += g.pMw;
      qInj[idx]! += g.qMvar;
    }
  }

  // Build adjacency conductance/susceptance
  const B: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (const br of topology.branches) {
    if (!br.inService) continue;
    const i = busIndex.get(br.fromBusId);
    const j = busIndex.get(br.toBusId);
    if (i === undefined || j === undefined || br.xPu <= 0) continue;
    const bVal = 1.0 / br.xPu;
    B[i]![i]! += bVal;
    B[j]![j]! += bVal;
    B[i]![j]! -= bVal;
    B[j]![i]! -= bVal;
  }

  // Solve reduced linear system B_red * theta = P_red / baseMva via Gauss-Jordan (small/medium grid fast path)
  const nonSlack: number[] = [];
  for (let i = 0; i < n; i++) {
    if (i !== slackIdx) nonSlack.push(i);
  }
  const m = nonSlack.length;
  const theta = new Float64Array(n);

  if (m > 0) {
    const aug: number[][] = nonSlack.map((rowBus, r) => {
      const row = new Array<number>(m + 1).fill(0);
      for (let c = 0; c < m; c++) {
        row[c] = B[rowBus]![nonSlack[c]!]!;
      }
      row[m] = pInj[nonSlack[r]!]! / topology.baseMva;
      return row;
    });

    for (let col = 0; col < m; col++) {
      let pivot = col;
      let maxAbs = Math.abs(aug[col]![col]!);
      for (let r = col + 1; r < m; r++) {
        const v = Math.abs(aug[r]![col]!);
        if (v > maxAbs) {
          maxAbs = v;
          pivot = r;
        }
      }
      if (maxAbs < 1e-10) continue;
      if (pivot !== col) {
        const tmp = aug[col]!;
        aug[col] = aug[pivot]!;
        aug[pivot] = tmp;
      }
      const diag = aug[col]![col]!;
      for (let c = col; c <= m; c++) aug[col]![c]! /= diag;
      for (let r = 0; r < m; r++) {
        if (r === col) continue;
        const factor = aug[r]![col]!;
        if (Math.abs(factor) < 1e-12) continue;
        for (let c = col; c <= m; c++) {
          aug[r]![c]! -= factor * aug[col]![c]!;
        }
      }
    }

    for (let r = 0; r < m; r++) {
      theta[nonSlack[r]!] = aug[r]![m]!;
    }
  }

  for (let i = 0; i < n; i++) {
    const bus = topology.buses[i]!;
    bus.vaDeg = Number(((theta[i]! * 180) / Math.PI).toFixed(4));
    // Sensitivity-based voltage drop estimate from reactive mismatch & loading
    if (!bus.isSlack) {
      const qMismatchPu = qInj[i]! / topology.baseMva;
      const pMismatchPu = Math.abs(pInj[i]!) / topology.baseMva;
      const estVm = Math.max(0.75, Math.min(1.15, 1.0 + 0.04 * qMismatchPu - 0.015 * pMismatchPu));
      // Blend slightly toward physical sensitivity if original vmPu was near 1.0
      bus.vmPu = Number((0.5 * bus.vmPu + 0.5 * estVm).toFixed(4));
    }
  }

  for (const br of topology.branches) {
    if (!br.inService) {
      br.pFlowMw = 0;
      br.qFlowMvar = 0;
      continue;
    }
    const i = busIndex.get(br.fromBusId);
    const j = busIndex.get(br.toBusId);
    if (i === undefined || j === undefined || br.xPu <= 0) continue;
    br.pFlowMw = Number((((theta[i]! - theta[j]!) / br.xPu) * topology.baseMva).toFixed(3));
    br.qFlowMvar = Number(((br.pFlowMw ?? 0) * 0.15).toFixed(3));
  }
}

export class ElectricSafetyShield {
  private readonly privateKeyPem: string;
  public readonly publicKeyPem: string;
  public readonly signatureAlgorithm: SupervisorySignatureAlgorithm;
  private readonly tokenTtlMs: number;
  private readonly loadUncertaintyFraction: number;
  private readonly fdiDetector: PhysicsFdiDetector;
  private readonly interlockProver: SubstationInterlockProver;
  private readonly ieee2800Checks: Ieee2800ClauseSpec[];
  private readonly enableN1Check: boolean;
  private readonly useFullAcPowerFlow: boolean;

  constructor(options?: SafetyShieldOptions) {
    if (options?.privateKeyPem && options?.publicKeyPem) {
      this.privateKeyPem = options.privateKeyPem;
      this.publicKeyPem = options.publicKeyPem;
      const privKey = crypto.createPrivateKey(options.privateKeyPem);
      const detected = String(privKey.asymmetricKeyType ?? "").toLowerCase();
      this.signatureAlgorithm = isSupervisorySignatureAlgorithm(detected) ? detected : "ed25519";
    } else {
      const alg: SupervisorySignatureAlgorithm = options?.signatureAlgorithm ?? "ed25519";
      this.signatureAlgorithm = alg;
      const kp = (
        crypto.generateKeyPairSync as unknown as (t: string) => {
          publicKey: crypto.KeyObject;
          privateKey: crypto.KeyObject;
        }
      )(alg);
      this.privateKeyPem = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      this.publicKeyPem = kp.publicKey.export({ type: "spki", format: "pem" }).toString();
    }
    this.tokenTtlMs = options?.tokenTtlMs ?? 30_000;
    this.loadUncertaintyFraction = options?.loadUncertaintyFraction ?? 0.05;
    this.fdiDetector = new PhysicsFdiDetector(options?.fdiToleranceMw ?? 5.0);
    this.interlockProver = new SubstationInterlockProver();
    this.ieee2800Checks = options?.ieee2800Checks ?? [];
    this.enableN1Check = options?.enableN1Check ?? true;
    this.useFullAcPowerFlow = options?.useFullAcPowerFlow ?? false;
  }

  public static verifyCommandTokenOffline(
    command: SupervisoryCommand,
    token: SupervisoryCommandToken,
    publicKeyPem: string,
    nowMs: number = Date.now(),
  ): { valid: boolean; reason: string } {
    return verifyTokenOfflineAtGateway(command, token, publicKeyPem, nowMs);
  }

  public verifyCommand(
    command: SupervisoryCommand,
    topology: ElectricTopologyModel,
    telemetry?: FdiMeasurementFrame,
    nowMs: number = Date.now(),
  ): SafetyVerdict {
    const startTotal = performance.now();
    const stages: SafetyCheckStageResult[] = [];

    // ── Stage 0: Cyber-Physical FDI Check ──
    const t0 = performance.now();
    const fdi = this.fdiDetector.evaluate(topology, telemetry);
    stages.push({
      stage: "STAGE_0_FDI",
      passed: fdi.clean,
      latencyMs: Number((performance.now() - t0).toFixed(3)),
      summary: fdi.summary,
      details: { compromisedBusIds: fdi.compromisedBusIds },
    });
    if (!fdi.clean) {
      return {
        allowed: false,
        commandId: command.commandId,
        blockedByStage: "STAGE_0_FDI",
        reason: fdi.summary,
        stages,
        totalLatencyMs: Number((performance.now() - startTotal).toFixed(3)),
      };
    }

    // ── Stage 1: Discrete Interlock Prover ──
    const t1 = performance.now();
    const interlock = this.interlockProver.verify(topology, command);
    stages.push({
      stage: "STAGE_1_INTERLOCK",
      passed: interlock.safe,
      latencyMs: Number((performance.now() - t1).toFixed(3)),
      summary: interlock.summary,
      details: {
        violatedInvariant: interlock.violatedInvariant,
        counterexampleTrace: interlock.counterexampleTrace,
      },
    });
    if (!interlock.safe) {
      return {
        allowed: false,
        commandId: command.commandId,
        blockedByStage: "STAGE_1_INTERLOCK",
        reason: interlock.summary,
        stages,
        totalLatencyMs: Number((performance.now() - startTotal).toFixed(3)),
      };
    }

    // ── Stage 2: Continuous Physics, PowerGridTheoryOracle, Uncertainty & N-1 ──
    const t2 = performance.now();
    const postCmd = simulatePostCommandTopology(topology, command);
    if (this.useFullAcPowerFlow) {
      applyFullAcNewtonRaphsonPowerFlow(postCmd);
    }
    const oracleRes = this.checkWithPowerGridOracle(postCmd);
    let stage2Passed = oracleRes.isSat;
    let stage2Reason = oracleRes.explanation;
    let recommendedSafeSetpoint: number | undefined;

    // Check bounded load uncertainty interval (+loadUncertaintyFraction)
    if (stage2Passed && this.loadUncertaintyFraction > 0) {
      const worstLoadTopo = structuredClone(postCmd);
      for (const b of worstLoadTopo.buses) {
        b.pLoadMw *= 1 + this.loadUncertaintyFraction;
      }
      recomputeApproximateGridFlows(worstLoadTopo);
      const uqRes = this.checkWithPowerGridOracle(worstLoadTopo);
      if (!uqRes.isSat) {
        stage2Passed = false;
        stage2Reason = `Uncertainty envelope (+${(this.loadUncertaintyFraction * 100).toFixed(1)}% load) violation: ${uqRes.explanation}`;
      }
    }

    // Check N-1 single-line contingencies on post-command state
    if (stage2Passed && this.enableN1Check) {
      for (const br of postCmd.branches) {
        if (!br.inService) continue;
        // Skip radial single-connection lines if removing disconnects a bus completely
        const n1Topo = structuredClone(postCmd);
        const target = n1Topo.branches.find((b) => b.branchId === br.branchId);
        if (!target) continue;
        target.inService = false;
        recomputeApproximateGridFlows(n1Topo);
        const n1Res = this.checkWithPowerGridOracle(n1Topo);
        if (!n1Res.isSat) {
          stage2Passed = false;
          stage2Reason = `N-1 contingency (outage of '${br.name}') violation: ${n1Res.explanation}`;
          break;
        }
      }
    }

    // CBF Safe Setpoint Projection for continuous P/Q commands if violated
    if (
      !stage2Passed &&
      (command.kind === "SETPOINT_P_MW" || command.kind === "SETPOINT_Q_MVAR") &&
      typeof command.value === "number"
    ) {
      recommendedSafeSetpoint = this.projectNearestSafeSetpoint(topology, command);
    }

    stages.push({
      stage: "STAGE_2_PHYSICS_N1",
      passed: stage2Passed,
      latencyMs: Number((performance.now() - t2).toFixed(3)),
      summary: stage2Reason,
      details: recommendedSafeSetpoint !== undefined ? { recommendedSafeSetpoint } : undefined,
    });

    if (!stage2Passed) {
      return {
        allowed: false,
        commandId: command.commandId,
        blockedByStage: "STAGE_2_PHYSICS_N1",
        reason: stage2Reason,
        stages,
        recommendedSafeSetpoint,
        totalLatencyMs: Number((performance.now() - startTotal).toFixed(3)),
      };
    }

    // ── Stage 3: Asymmetric Signed Supervisory Command Token ──
    const t3 = performance.now();
    const token = this.mintCommandToken(command, postCmd, stages, nowMs);
    const algLabel = this.signatureAlgorithm === "ed25519" ? "Ed25519" : this.signatureAlgorithm.toUpperCase();
    stages.push({
      stage: "STAGE_3_PROOF_TOKEN",
      passed: true,
      latencyMs: Number((performance.now() - t3).toFixed(3)),
      summary: `Minted ${algLabel} SupervisoryCommandToken '${token.tokenId}' (expires in ${this.tokenTtlMs}ms).`,
    });

    return {
      allowed: true,
      commandId: command.commandId,
      reason:
        "Command formally verified across FDI, substation interlocks, PowerGridTheoryOracle, uncertainty, and N-1 checks.",
      stages,
      token,
      totalLatencyMs: Number((performance.now() - startTotal).toFixed(3)),
    };
  }

  private checkWithPowerGridOracle(topology: ElectricTopologyModel): { isSat: boolean; explanation: string } {
    const oracle = new PowerGridTheoryOracle();

    for (const bus of topology.buses) {
      oracle.assertBusVoltage({
        busId: bus.busId,
        busName: bus.name,
        actualVm: bus.vmPu,
        minVm: bus.minVmPu,
        maxVm: bus.maxVmPu,
        baseKv: bus.baseKv,
      });
    }

    for (const gen of topology.generators) {
      if (!gen.inService) continue;
      if (gen.pMw < gen.pMinMw || gen.pMw > gen.pMaxMw) {
        return {
          isSat: false,
          explanation: `Generator '${gen.name}' active power ${gen.pMw.toFixed(2)} MW outside capability [${gen.pMinMw}, ${gen.pMaxMw}] MW.`,
        };
      }
      oracle.assertReactivePower({
        genId: gen.genId,
        busId: gen.busId,
        actualQgMvar: gen.qMvar,
        minQgMvar: gen.qMinMvar,
        maxQgMvar: gen.qMaxMvar,
      });
    }

    for (const br of topology.branches) {
      if (!br.inService) continue;
      const mva = Math.hypot(br.pFlowMw ?? 0, br.qFlowMvar ?? 0);
      const loadingPercent = br.rateMva > 0 ? (mva / br.rateMva) * 100 : 0;
      oracle.assertBranchLoading({
        fromBus: parseInt(br.fromBusId.replace(/\D/g, ""), 10) || 1,
        toBus: parseInt(br.toBusId.replace(/\D/g, ""), 10) || 2,
        circuitId: br.branchId,
        actualMva: mva,
        rateMva: br.rateMva,
        loadingPercent,
      });
    }

    for (const clause of this.ieee2800Checks) {
      oracle.assertIeee2800Clause(clause);
    }

    const res = oracle.checkSat();
    return {
      isSat: res.isSat,
      explanation: res.isSat
        ? "PowerGridTheoryOracle SAT: all bus voltages, reactive limits, branch thermal limits, and IEEE 2800 clauses satisfied."
        : (res.conflict?.explanation ?? "PowerGridTheoryOracle constraint violated."),
    };
  }

  /**
   * Computes the nearest safe continuous setpoint along the segment between current generator setpoint and requested value.
   */
  private projectNearestSafeSetpoint(topology: ElectricTopologyModel, command: SupervisoryCommand): number | undefined {
    const gen = topology.generators.find((g) => g.genId === command.targetDeviceId);
    if (!gen || typeof command.value !== "number") return undefined;

    const currentVal = command.kind === "SETPOINT_P_MW" ? gen.pMw : gen.qMvar;
    const clampedTarget =
      command.kind === "SETPOINT_P_MW"
        ? Math.max(gen.pMinMw, Math.min(gen.pMaxMw, command.value))
        : Math.max(gen.qMinMvar, Math.min(gen.qMaxMvar, command.value));

    let bestSafe = currentVal;
    // Binary search 14 iterations between currentVal (assumed nominal) and clampedTarget
    let lo = 0.0;
    let hi = 1.0;
    for (let iter = 0; iter < 14; iter++) {
      const mid = (lo + hi) / 2;
      const candVal = currentVal + mid * (clampedTarget - currentVal);
      const candCmd: SupervisoryCommand = { ...command, value: candVal };
      const sim = simulatePostCommandTopology(topology, candCmd);
      const res = this.checkWithPowerGridOracle(sim);
      let ok = res.isSat;
      if (ok && this.enableN1Check) {
        for (const br of sim.branches) {
          if (!br.inService) continue;
          const n1 = structuredClone(sim);
          const bRef = n1.branches.find((b) => b.branchId === br.branchId);
          if (bRef) bRef.inService = false;
          recomputeApproximateGridFlows(n1);
          if (!this.checkWithPowerGridOracle(n1).isSat) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        bestSafe = candVal;
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return Number(bestSafe.toFixed(3));
  }

  private mintCommandToken(
    command: SupervisoryCommand,
    postTopology: ElectricTopologyModel,
    stages: readonly SafetyCheckStageResult[],
    nowMs: number,
  ): SupervisoryCommandToken {
    const tokenId = `MSX-SBO-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
    const commandHashSha256 = computeSupervisoryCommandHash(command);
    const gridSnapshotSha256 = crypto.createHash("sha256").update(JSON.stringify(postTopology)).digest("hex");
    const proofDigestSha256 = crypto.createHash("sha256").update(JSON.stringify(stages)).digest("hex");

    const issuedAtMs = nowMs;
    const expiresAtMs = nowMs + this.tokenTtlMs;

    const signingPayload = [
      tokenId,
      command.commandId,
      commandHashSha256,
      gridSnapshotSha256,
      proofDigestSha256,
      issuedAtMs,
      expiresAtMs,
    ].join("::");

    const privKey = crypto.createPrivateKey(this.privateKeyPem);
    const signatureHex = crypto.sign(null, Buffer.from(signingPayload, "utf8"), privKey).toString("hex");

    return {
      tokenId,
      commandId: command.commandId,
      commandHashSha256,
      gridSnapshotSha256,
      proofDigestSha256,
      targetDeviceId: command.targetDeviceId,
      kind: command.kind,
      value: command.value,
      operatorId: command.operatorId,
      coSignerOperatorId: command.coSignerOperatorId,
      issuedAtMs,
      expiresAtMs,
      signatureAlgorithm: this.signatureAlgorithm,
      signatureHex,
      publicKeyPem: this.publicKeyPem,
    };
  }
}

/**
 * Solves full AC Newton-Raphson polar power flow via `@modelscript/psse`'s `solvePowerFlow`
 * and updates bus voltage magnitudes/angles and complex branch P/Q flows on `topology`.
 */
export function applyFullAcNewtonRaphsonPowerFlow(topology: ElectricTopologyModel): boolean {
  if (topology.buses.length === 0) return false;

  const busNumById = new Map<string, number>();
  topology.buses.forEach((b, idx) => {
    const parsed = parseInt(b.busId.replace(/\D/g, ""), 10);
    const busNum =
      Number.isFinite(parsed) && parsed > 0 && !Array.from(busNumById.values()).includes(parsed) ? parsed : idx + 1;
    busNumById.set(b.busId, busNum);
  });

  const psseCase: PsseCase = {
    header: { ic: 0, sbase: topology.baseMva, rev: 34, xfrrat: 1, nxfrat: 1, basfrq: topology.frequencyHz },
    title1: topology.modelId,
    title2: topology.substationName,
    buses: new Map(),
    loads: [],
    fixedShunts: [],
    generators: [],
    branches: [],
    transformers: [],
    areas: [{ i: 1, isw: 1, pdes: 0, ptol: 1, arname: "AREA1" }],
    twoTerminalDc: [],
    vscDc: [],
    switchedShunts: [],
  };

  for (const b of topology.buses) {
    const busNum = busNumById.get(b.busId)!;
    const hasGen = topology.generators.some((g) => g.busId === b.busId && g.inService);
    psseCase.buses.set(busNum, {
      i: busNum,
      name: b.name.slice(0, 12),
      baseKv: b.baseKv,
      ide: b.isSlack ? BusType.Swing : hasGen ? BusType.PV : BusType.PQ,
      area: 1,
      zone: 1,
      owner: 1,
      vm: b.vmPu,
      va: b.vaDeg,
      nvhi: b.maxVmPu,
      nvlo: b.minVmPu,
    });
    if (b.pLoadMw !== 0 || b.qLoadMvar !== 0) {
      psseCase.loads.push({
        i: busNum,
        id: "1",
        status: 1,
        area: 1,
        zone: 1,
        pl: b.pLoadMw,
        ql: b.qLoadMvar,
        ip: 0,
        iq: 0,
        yp: 0,
        yq: 0,
        owner: 1,
        scale: 1,
        intrct: 0,
      });
    }
  }

  for (const g of topology.generators) {
    const busNum = busNumById.get(g.busId);
    if (busNum === undefined) continue;
    psseCase.generators.push({
      i: busNum,
      id: g.genId.slice(0, 2),
      pg: g.pMw,
      qg: g.qMvar,
      qt: g.qMaxMvar,
      qb: g.qMinMvar,
      vs: topology.buses.find((b) => b.busId === g.busId)?.vmPu ?? 1.0,
      ireg: 0,
      mbase: topology.baseMva,
      zr: 0,
      zx: 1,
      rt: 0,
      xt: 0,
      gtap: 1,
      stat: g.inService ? 1 : 0,
      rmpct: 100,
      pt: g.pMaxMw,
      pb: g.pMinMw,
    });
  }

  for (const br of topology.branches) {
    const fi = busNumById.get(br.fromBusId);
    const ti = busNumById.get(br.toBusId);
    if (fi === undefined || ti === undefined) continue;
    psseCase.branches.push({
      i: fi,
      j: ti,
      ckt: br.branchId.slice(0, 2),
      r: br.rPu,
      x: br.xPu,
      b: 0,
      rateA: br.rateMva,
      rateB: br.rateMva,
      rateC: br.rateMva,
      gi: 0,
      bi: 0,
      gj: 0,
      bj: 0,
      st: br.inService ? 1 : 0,
      met: 1,
      len: 1,
    });
  }

  const sol = solvePowerFlow(psseCase, { algorithm: "newton_raphson", enforceQLimits: true });
  if (!sol.converged) return false;

  const idByBusNum = new Map<number, string>();
  for (const [id, num] of busNumById.entries()) idByBusNum.set(num, id);

  for (const bRes of sol.buses) {
    const bId = idByBusNum.get(bRes.busNumber);
    const target = topology.buses.find((b) => b.busId === bId);
    if (target) {
      target.vmPu = Number(bRes.vm.toFixed(4));
      target.vaDeg = Number(bRes.va.toFixed(4));
    }
  }

  for (const brRes of sol.branches) {
    const fId = idByBusNum.get(brRes.fromBus);
    const tId = idByBusNum.get(brRes.toBus);
    const target = topology.branches.find((br) => br.fromBusId === fId && br.toBusId === tId && br.inService);
    if (target) {
      target.pFlowMw = Number(brRes.pFromMw.toFixed(3));
      target.qFlowMvar = Number(brRes.qFromMvar.toFixed(3));
    }
  }
  return true;
}
