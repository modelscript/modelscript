// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  ActiveStandbyHaCluster,
  buildScadaNercComplianceDossier,
  DualCustodySignoffGate,
  verifyComplianceAttestation,
} from "../src/index.js";

describe("Enterprise Electric SCADA Governance (@modelscript/ee)", () => {
  it("performs sub-second Active-Standby HA failover with fencing epoch", () => {
    const ha = new ActiveStandbyHaCluster("scada-node-a", "scada-node-b", 800, 1000);
    ha.heartbeat("scada-node-a", 12500, 1500);
    ha.heartbeat("scada-node-b", 12500, 1500);

    assert.equal(ha.evaluateFailover(1700).failedOver, false);

    // Primary misses heartbeat past 800ms timeout
    const failover = ha.evaluateFailover(2400);
    assert.equal(failover.failedOver, true);
    assert.equal(failover.activePrimaryId, "scada-node-b");
    assert.equal(failover.epoch, 2);
    assert.equal(ha.getClusterState().standby.role, "FENCED");
  });

  it("enforces two-person distinct Ed25519 dual-custody signoff", () => {
    const kp1 = crypto.generateKeyPairSync("ed25519");
    const kp2 = crypto.generateKeyPairSync("ed25519");
    const priv1 = kp1.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pub1 = kp1.publicKey.export({ type: "spki", format: "pem" }).toString();
    const priv2 = kp2.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pub2 = kp2.publicKey.export({ type: "spki", format: "pem" }).toString();

    const digest = crypto.createHash("sha256").update("CLOSE_CB_345KV_101").digest("hex");
    const sig1 = DualCustodySignoffGate.signPayload(digest, priv1);
    const sig2 = DualCustodySignoffGate.signPayload(digest, priv2);

    // Reject single signature
    assert.equal(
      DualCustodySignoffGate.verifyDualCustody(digest, [
        { operatorId: "op1", publicKeyPem: pub1, signatureHex: sig1, signedAtMs: 1000 },
      ]).approved,
      false,
    );

    // Reject duplicate operator
    assert.equal(
      DualCustodySignoffGate.verifyDualCustody(digest, [
        { operatorId: "op1", publicKeyPem: pub1, signatureHex: sig1, signedAtMs: 1000 },
        { operatorId: "op1", publicKeyPem: pub1, signatureHex: sig1, signedAtMs: 1001 },
      ]).approved,
      false,
    );

    // Approve two distinct operators
    const approved = DualCustodySignoffGate.verifyDualCustody(digest, [
      { operatorId: "op1", publicKeyPem: pub1, signatureHex: sig1, signedAtMs: 1000 },
      { operatorId: "op2", publicKeyPem: pub2, signatureHex: sig2, signedAtMs: 1005 },
    ]);
    assert.equal(approved.approved, true);
    assert.deepEqual(approved.operatorIds, ["op1", "op2"]);
  });

  it("compiles signed NERC RSAW, OSCAL 1.1 & FERC CEII SCADA audit dossiers", () => {
    const kp = crypto.generateKeyPairSync("ed25519");
    const privateKeyPem = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = kp.publicKey.export({ type: "spki", format: "pem" }).toString();
    const dossier = buildScadaNercComplianceDossier({
      organizationName: "ERCOT Transmission Ops",
      utilityNercId: "NCR01234",
      substationName: "SubWest_345",
      baseKv: 345,
      verifiedCommandCount: 412,
      blockedCommandCount: 3,
      fdiIncidentsDetected: 0,
      artifactHashes: { "subwest.scd": "abc123def456" },
      privateKeyPem,
    });

    assert.equal(dossier.overallStatus, "COMPLIANT");
    assert.ok(dossier.ceiiWatermarkNotice.includes("FERC CEII"));
    assert.ok(dossier.rsawMarkdown.includes("NERC-TOP-001-5"));
    assert.ok(JSON.parse(dossier.oscalAssessmentResultsJson)["assessment-results"]);
    assert.equal(verifyComplianceAttestation(dossier.signedAttestation.bundleToken, publicKeyPem).valid, true);
  });
});
