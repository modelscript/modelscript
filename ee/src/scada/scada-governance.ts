// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

/**
 * ModelScript Enterprise Edition — Electric SCADA Governance, High-Availability Failover,
 * Dual-Custody Operator E-Signatures, and Automated NERC RSAW / FERC CEII Compliance Dossiers.
 */

import type { Express, RequestHandler, Router } from "express";
import crypto from "node:crypto";
import {
  buildRegulatoryDossier,
  type CompiledRegulatoryDossier,
  type RegulatoryDossierFinding,
} from "../compliance/regulatory-dossier.js";
import { requireEnterpriseFeature } from "../license/middleware.js";

export type HaNodeRole = "PRIMARY" | "STANDBY" | "FENCED";

export interface HaClusterNodeState {
  nodeId: string;
  role: HaNodeRole;
  epoch: number;
  lastHeartbeatMs: number;
  replicatedTagCount: number;
}

/**
 * Deterministic Active-Standby High-Availability (HA) Cluster Coordinator with fencing epoch
 * to guarantee sub-second failover and prevent split-brain OT writes.
 */
export class ActiveStandbyHaCluster {
  private primary: HaClusterNodeState;
  private standby: HaClusterNodeState;
  private readonly failoverTimeoutMs: number;

  constructor(primaryId: string, standbyId: string, failoverTimeoutMs = 800, nowMs = Date.now()) {
    this.failoverTimeoutMs = failoverTimeoutMs;
    this.primary = {
      nodeId: primaryId,
      role: "PRIMARY",
      epoch: 1,
      lastHeartbeatMs: nowMs,
      replicatedTagCount: 0,
    };
    this.standby = {
      nodeId: standbyId,
      role: "STANDBY",
      epoch: 1,
      lastHeartbeatMs: nowMs,
      replicatedTagCount: 0,
    };
  }

  public heartbeat(nodeId: string, replicatedTagCount: number, nowMs = Date.now()): void {
    if (nodeId === this.primary.nodeId && this.primary.role !== "FENCED") {
      this.primary.lastHeartbeatMs = nowMs;
      this.primary.replicatedTagCount = replicatedTagCount;
    } else if (nodeId === this.standby.nodeId && this.standby.role !== "FENCED") {
      this.standby.lastHeartbeatMs = nowMs;
      this.standby.replicatedTagCount = replicatedTagCount;
    }
  }

  /**
   * Evaluates cluster health and promotes standby with incremented fencing epoch if primary misses heartbeat.
   */
  public evaluateFailover(nowMs = Date.now()): { failedOver: boolean; activePrimaryId: string; epoch: number } {
    if (
      this.primary.role === "PRIMARY" &&
      nowMs - this.primary.lastHeartbeatMs > this.failoverTimeoutMs &&
      this.standby.role === "STANDBY"
    ) {
      const nextEpoch = Math.max(this.primary.epoch, this.standby.epoch) + 1;
      this.primary.role = "FENCED";
      this.standby.role = "PRIMARY";
      this.standby.epoch = nextEpoch;
      const oldPrimary = this.primary;
      this.primary = this.standby;
      this.standby = oldPrimary;
      return {
        failedOver: true,
        activePrimaryId: this.primary.nodeId,
        epoch: this.primary.epoch,
      };
    }
    return {
      failedOver: false,
      activePrimaryId: this.primary.nodeId,
      epoch: this.primary.epoch,
    };
  }

  public getClusterState(): { primary: HaClusterNodeState; standby: HaClusterNodeState } {
    return {
      primary: { ...this.primary },
      standby: { ...this.standby },
    };
  }
}

export interface OperatorSignatureRecord {
  operatorId: string;
  publicKeyPem: string;
  signatureHex: string;
  signedAtMs: number;
}

export interface DualCustodyVerificationResult {
  approved: boolean;
  reason: string;
  operatorIds: string[];
}

/**
 * Dual-Custody Two-Person E-Signature Gate for high-consequence switching (>= 69 kV or protection bypass).
 */
export class DualCustodySignoffGate {
  public static signPayload(commandDigestHex: string, privateKeyPem: string): string {
    const priv = crypto.createPrivateKey(privateKeyPem);
    return crypto.sign(null, Buffer.from(commandDigestHex, "utf8"), priv).toString("hex");
  }

  public static verifyDualCustody(
    commandDigestHex: string,
    signatures: readonly OperatorSignatureRecord[],
  ): DualCustodyVerificationResult {
    if (signatures.length < 2) {
      return {
        approved: false,
        reason: "Dual-custody policy requires 2 distinct authorized operator Ed25519 signatures.",
        operatorIds: signatures.map((s) => s.operatorId),
      };
    }

    const distinctOps = new Set<string>();
    for (const sig of signatures) {
      if (distinctOps.has(sig.operatorId)) {
        return {
          approved: false,
          reason: `Duplicate signature from operator '${sig.operatorId}'; two distinct operators are required.`,
          operatorIds: Array.from(distinctOps),
        };
      }
      try {
        const pub = crypto.createPublicKey(sig.publicKeyPem);
        const ok = crypto.verify(
          null,
          Buffer.from(commandDigestHex, "utf8"),
          pub,
          Buffer.from(sig.signatureHex, "hex"),
        );
        if (!ok) {
          return {
            approved: false,
            reason: `Invalid Ed25519 operator signature for '${sig.operatorId}'.`,
            operatorIds: Array.from(distinctOps),
          };
        }
        distinctOps.add(sig.operatorId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          approved: false,
          reason: `Signature verification error for '${sig.operatorId}': ${msg}`,
          operatorIds: Array.from(distinctOps),
        };
      }
    }

    return {
      approved: true,
      reason: "Dual-custody two-person Ed25519 authorization verified.",
      operatorIds: Array.from(distinctOps),
    };
  }
}

export interface ScadaDossierInput {
  organizationName: string;
  utilityNercId?: string | undefined;
  substationName: string;
  baseKv: number;
  verifiedCommandCount: number;
  blockedCommandCount: number;
  fdiIncidentsDetected: number;
  artifactHashes: Record<string, string>;
  privateKeyPem?: string | undefined;
}

/**
 * Compiles operational Safety Shield proof manifests & FDI audit logs into a NERC RSAW / OSCAL / CEII dossier.
 */
export function buildScadaNercComplianceDossier(input: ScadaDossierInput): CompiledRegulatoryDossier {
  const findings: RegulatoryDossierFinding[] = [
    {
      standard: "NERC-TOP-001-5",
      element: input.substationName,
      rule: "Formal-Safety-Shield-SOL-Guard",
      severity: "pass",
      description: `Verified ${input.verifiedCommandCount} supervisory commands; blocked ${input.blockedCommandCount} unsafe switching/setpoint commands prior to OT execution.`,
      observedValue: input.verifiedCommandCount,
      verificationMethod: "PowerGridTheoryOracle + SubstationInterlockProver + Ed25519 SBO Token",
    },
    {
      standard: "NERC-CIP-007-6",
      element: input.substationName,
      rule: "Cyber-Physical-FDI-Monitor",
      severity: input.fdiIncidentsDetected > 0 ? "warning" : "pass",
      description:
        input.fdiIncidentsDetected > 0
          ? `Detected and quarantined ${input.fdiIncidentsDetected} cyber-physical telemetry FDI anomalies via Kirchhoff nodal balance.`
          : "Zero cyber-physical FDI anomalies detected across live PMU/RTU telemetry.",
      observedValue: input.fdiIncidentsDetected,
      verificationMethod: "PhysicsFdiDetector (KCL + PMU angle consistency)",
    },
  ];

  return buildRegulatoryDossier(
    {
      organizationName: input.organizationName,
      utilityNercId: input.utilityNercId,
      plantName: input.substationName,
      standardProfile: "NERC-CIP-002-014",
      baseKv: input.baseKv,
      overallStatus: input.fdiIncidentsDetected > 0 ? "CONDITIONAL" : "COMPLIANT",
      findings,
      simulationArtifactHashes: input.artifactHashes,
      isCeiiRestricted: true,
    },
    input.privateKeyPem,
  );
}

export interface EnterpriseScadaRouters {
  optionalAuthMiddleware: RequestHandler;
  scadaFeatureGuard?: RequestHandler | undefined;
  scadaRouter: Router;
}

/**
 * Mounts Enterprise Electric SCADA routes (`/api/v1/scada`) gated by `digital_twins`.
 */
export function mountEnterpriseScadaRoutes(app: Express, routers: EnterpriseScadaRouters): void {
  const middlewares: RequestHandler[] = [requireEnterpriseFeature("digital_twins"), routers.optionalAuthMiddleware];
  if (routers.scadaFeatureGuard) {
    middlewares.push(routers.scadaFeatureGuard);
  }
  middlewares.push(routers.scadaRouter);
  app.use("/api/v1/scada", ...middlewares);
}
