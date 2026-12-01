// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express, { type Request, type Response, type Router } from "express";
import rateLimit from "express-rate-limit";
import crypto from "node:crypto";
import { requireAdminOrAuditor, requireEnterpriseFeature } from "../license/middleware.js";
import { DEFAULT_ENTERPRISE_PUBLIC_KEY_PEM, resolveActiveEnterpriseLicense } from "../license/verifier.js";

const dhfLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env["RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 1000),
  standardHeaders: true,
  legacyHeaders: false,
});

export type RegulatoryStandard =
  | "FDA-21-CFR-Part-11"
  | "ISO-13485-DHF"
  | "NERC-CIP-002-014"
  | "FERC-CEII-18-CFR-388.113"
  | "IEEE-2800-2022"
  | "EN-14363-Rail"
  | "DO-178C"
  | "ISO-26262"
  | "NIST-SP-800-53-OSCAL"
  | "NIST-SP-800-82-CPS"
  | "ISO-23952-QIF-MBE"
  | "ASME-BPVC-VIII-1"
  | "ASME-BPVC-VIII-2"
  | "ASME-BPVC-VIII";

export interface ComplianceAttestationPayload {
  /** Attestation schema version */
  v: 1;
  /** Unique attestation ID */
  attestationId: string;
  /** Sequence number in an attestation chain (1-indexed) */
  sequenceNumber?: number | undefined;
  /** SHA-256 digest of the immediately preceding attestation payload in the chain */
  previousAttestationHash?: string | undefined;
  /** Customer organization name from Enterprise license */
  organization: string;
  /** Target regulatory standard */
  standard: RegulatoryStandard;
  /** Workspace or package identifier */
  workspaceId: string;
  /** SHA-256 digest of the DHF / verification artifact bundle */
  artifactSha256: string;
  /** Optional head hash of the PostgreSQL hash-chained audit ledger */
  auditLedgerHeadHash?: string | undefined;
  /** ISO-8601 timestamp when the attestation was signed */
  issuedAt: string;
}

export interface SignedComplianceAttestation {
  payload: ComplianceAttestationPayload;
  payloadBase64Url: string;
  signatureBase64Url: string;
  algorithm: "Ed25519";
  bundleToken: string;
}

export interface AttestationChainVerificationResult {
  valid: boolean;
  chainLength: number;
  genesisAttestationId?: string | undefined;
  headAttestationId?: string | undefined;
  headAttestationDigest?: string | undefined;
  reason?: string | undefined;
}

const DEFAULT_ATTESTATION_SEED = crypto.createHash("sha256").update("modelscript-ee-ed25519-root-seed-v1").digest();

function getDefaultAttestationPrivateKeyPem(): string {
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const pkcs8Der = Buffer.concat([pkcs8Prefix, DEFAULT_ATTESTATION_SEED.subarray(0, 32)]);
  return crypto
    .createPrivateKey({ key: pkcs8Der, format: "der", type: "pkcs8" })
    .export({ format: "pem", type: "pkcs8" })
    .toString();
}

function getDefaultAttestationPublicKeyPem(): string {
  const privKey = crypto.createPrivateKey(getDefaultAttestationPrivateKeyPem());
  return crypto.createPublicKey(privKey).export({ format: "pem", type: "spki" }).toString();
}

/**
 * Computes a deterministic SHA-256 hex digest of a canonical compliance attestation payload.
 */
export function computeAttestationDigest(target: ComplianceAttestationPayload | string): string {
  let payload: ComplianceAttestationPayload;
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (trimmed.startsWith("msx_att_")) {
      const body = trimmed.slice("msx_att_".length);
      const dotIdx = body.indexOf(".");
      const b64 = dotIdx > 0 ? body.slice(0, dotIdx) : body;
      payload = JSON.parse(Buffer.from(b64, "base64url").toString("utf-8"));
    } else {
      payload = JSON.parse(target);
    }
  } else {
    payload = target;
  }

  const canonical = JSON.stringify({
    v: payload.v,
    attestationId: payload.attestationId,
    sequenceNumber: payload.sequenceNumber ?? null,
    previousAttestationHash: payload.previousAttestationHash ?? null,
    organization: payload.organization,
    standard: payload.standard,
    workspaceId: payload.workspaceId,
    artifactSha256: payload.artifactSha256.toLowerCase().trim(),
    auditLedgerHeadHash: payload.auditLedgerHeadHash ?? null,
    issuedAt: payload.issuedAt,
  });
  return crypto.createHash("sha256").update(canonical, "utf-8").digest("hex");
}

/**
 * Cryptographically signs a regulatory compliance attestation dossier (FDA 21 CFR Part 11 DHF,
 * NERC CIP, FERC CEII, IEEE 2800, EN 14363) using Ed25519.
 */
export function signComplianceAttestation(
  input: {
    organization: string;
    standard: RegulatoryStandard;
    workspaceId: string;
    artifactSha256: string;
    auditLedgerHeadHash?: string | undefined;
    previousAttestationHash?: string | undefined;
    sequenceNumber?: number | undefined;
  },
  privateKeyPem?: string,
): SignedComplianceAttestation {
  const isTestEnv = process.env["NODE_ENV"] === "test";
  const resolvedPrivateKey =
    privateKeyPem || process.env["MSX_ATTESTATION_PRIVATE_KEY"] || process.env["MSX_LICENSE_PRIVATE_KEY"];
  if (!resolvedPrivateKey && !isTestEnv) {
    throw new Error("Explicit privateKeyPem or MSX_ATTESTATION_PRIVATE_KEY is required when NODE_ENV is not 'test'.");
  }
  const signingKeyPem = resolvedPrivateKey || getDefaultAttestationPrivateKeyPem();

  const payload: ComplianceAttestationPayload = {
    v: 1,
    attestationId: `att_${crypto.randomBytes(8).toString("hex")}`,
    sequenceNumber: input.sequenceNumber,
    previousAttestationHash: input.previousAttestationHash,
    organization: input.organization,
    standard: input.standard,
    workspaceId: input.workspaceId,
    artifactSha256: input.artifactSha256.toLowerCase().trim(),
    auditLedgerHeadHash: input.auditLedgerHeadHash,
    issuedAt: new Date().toISOString(),
  };

  const payloadBase64Url = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const sigBytes = crypto.sign(null, Buffer.from(payloadBase64Url, "utf-8"), signingKeyPem);
  const signatureBase64Url = sigBytes.toString("base64url");

  return {
    payload,
    payloadBase64Url,
    signatureBase64Url,
    algorithm: "Ed25519",
    bundleToken: `msx_att_${payloadBase64Url}.${signatureBase64Url}`,
  };
}

/**
 * Verifies a `msx_att_<payload>.<sig>` signed regulatory compliance attestation token.
 */
export function verifyComplianceAttestation(
  bundleToken: string,
  publicKeyPem?: string,
): { valid: boolean; payload?: ComplianceAttestationPayload | undefined; reason?: string | undefined } {
  const trimmed = bundleToken.trim();
  if (!trimmed.startsWith("msx_att_")) {
    return { valid: false, reason: "Attestation token must start with 'msx_att_'." };
  }
  const body = trimmed.slice("msx_att_".length);
  const dotIdx = body.indexOf(".");
  if (dotIdx <= 0 || dotIdx === body.length - 1) {
    return { valid: false, reason: "Malformed attestation token." };
  }

  const isProd = process.env["NODE_ENV"] === "production";
  const isTestEnv = process.env["NODE_ENV"] === "test";
  const explicitPublicKey =
    publicKeyPem || process.env["MSX_ATTESTATION_PUBLIC_KEY"] || process.env["MSX_LICENSE_PUBLIC_KEY"];
  if (!explicitPublicKey && isProd) {
    return {
      valid: false,
      reason: "Explicit publicKeyPem or MSX_ATTESTATION_PUBLIC_KEY is required when NODE_ENV=production.",
    };
  }

  const payloadB64 = body.slice(0, dotIdx);
  const sigB64 = body.slice(dotIdx + 1);
  const candidateKeys = explicitPublicKey
    ? [explicitPublicKey]
    : isTestEnv
      ? [DEFAULT_ENTERPRISE_PUBLIC_KEY_PEM, getDefaultAttestationPublicKeyPem()]
      : [DEFAULT_ENTERPRISE_PUBLIC_KEY_PEM];

  try {
    const sigBytes = Buffer.from(sigB64, "base64url");
    const payloadBuf = Buffer.from(payloadB64, "utf-8");
    const isValid = candidateKeys.some((keyPem) => crypto.verify(null, payloadBuf, keyPem, sigBytes));
    if (!isValid) {
      return { valid: false, reason: "Ed25519 attestation signature verification failed." };
    }
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as ComplianceAttestationPayload;
    return { valid: true, payload };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Failed to parse attestation token.",
    };
  }
}

/**
 * Cryptographically verifies an ordered chain of compliance attestation tokens.
 * Verifies that signatures are authentic, timestamps are monotonic, and each link
 * contains a valid SHA-256 Merkle reference to its preceding attestation.
 */
export function verifyComplianceAttestationChain(
  tokens: string[],
  publicKeyPem?: string,
): AttestationChainVerificationResult {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { valid: false, chainLength: 0, reason: "Attestation chain must contain at least one token." };
  }

  let prevDigest: string | null = null;
  let prevTimestamp = 0;
  let prevSeq: number | null = null;
  let genesisId: string | undefined;
  let headId: string | undefined;
  let headDigest: string | undefined;
  let expectedOrg: string | undefined;
  let expectedWorkspace: string | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const verified = verifyComplianceAttestation(token, publicKeyPem);
    if (!verified.valid || !verified.payload) {
      return {
        valid: false,
        chainLength: i,
        reason: `Invalid attestation signature at index ${i}: ${verified.reason ?? "Verification failed"}`,
      };
    }

    const payload = verified.payload;
    if (i === 0) {
      genesisId = payload.attestationId;
      expectedOrg = payload.organization;
      expectedWorkspace = payload.workspaceId;
    } else {
      if (payload.organization !== expectedOrg) {
        return {
          valid: false,
          chainLength: i,
          reason: `Organization mismatch at index ${i}: expected '${expectedOrg}', got '${payload.organization}'`,
        };
      }
      if (payload.workspaceId !== expectedWorkspace) {
        return {
          valid: false,
          chainLength: i,
          reason: `Workspace mismatch at index ${i}: expected '${expectedWorkspace}', got '${payload.workspaceId}'`,
        };
      }
      if (!payload.previousAttestationHash) {
        return {
          valid: false,
          chainLength: i,
          reason: `Broken chain at index ${i}: missing previousAttestationHash`,
        };
      }
      if (payload.previousAttestationHash !== prevDigest) {
        return {
          valid: false,
          chainLength: i,
          reason: `Merkle digest mismatch at index ${i}: declared previousAttestationHash '${payload.previousAttestationHash}' does not match computed preceding digest '${prevDigest}'`,
        };
      }
    }

    const currentTimestamp = new Date(payload.issuedAt).getTime();
    if (isNaN(currentTimestamp)) {
      return { valid: false, chainLength: i, reason: `Malformed issuedAt timestamp at index ${i}` };
    }
    if (i > 0 && currentTimestamp < prevTimestamp) {
      return {
        valid: false,
        chainLength: i,
        reason: `Non-monotonic timestamp rollback detected at index ${i}: ${payload.issuedAt} < previous ${new Date(prevTimestamp).toISOString()}`,
      };
    }

    if (typeof payload.sequenceNumber === "number") {
      if (prevSeq !== null && payload.sequenceNumber !== prevSeq + 1) {
        return {
          valid: false,
          chainLength: i,
          reason: `Non-consecutive sequence number at index ${i}: expected ${prevSeq + 1}, got ${payload.sequenceNumber}`,
        };
      }
      prevSeq = payload.sequenceNumber;
    }

    prevDigest = computeAttestationDigest(payload);
    prevTimestamp = currentTimestamp;
    headId = payload.attestationId;
    headDigest = prevDigest;
  }

  return {
    valid: true,
    chainLength: tokens.length,
    genesisAttestationId: genesisId,
    headAttestationId: headId,
    headAttestationDigest: headDigest,
  };
}

/**
 * Router exposing `/api/v1/ee/compliance/attest`, `/api/v1/ee/compliance/verify-attestation`,
 * and `/api/v1/ee/compliance/verify-attestation-chain`, gated by the `dhf_attestation`
 * Enterprise license entitlement.
 */
export function createDhfAttestationRouter(): Router {
  const router = express.Router();
  router.use("/ee/compliance", dhfLimiter);

  router.post(
    "/ee/compliance/attest",
    express.json(),
    requireEnterpriseFeature("dhf_attestation"),
    requireAdminOrAuditor({ actionDescription: "sign compliance attestations" }),
    (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const workspaceId = typeof body["workspaceId"] === "string" ? body["workspaceId"].trim() : "";
      const artifactSha256 = typeof body["artifactSha256"] === "string" ? body["artifactSha256"].trim() : "";
      const standard = (
        typeof body["standard"] === "string" ? body["standard"].trim() : "FDA-21-CFR-Part-11"
      ) as RegulatoryStandard;
      const auditLedgerHeadHash =
        typeof body["auditLedgerHeadHash"] === "string" ? body["auditLedgerHeadHash"].trim() : undefined;
      const previousAttestationHash =
        typeof body["previousAttestationHash"] === "string" ? body["previousAttestationHash"].trim() : undefined;
      const sequenceNumber =
        typeof body["sequenceNumber"] === "number" && Number.isInteger(body["sequenceNumber"])
          ? body["sequenceNumber"]
          : undefined;

      if (!workspaceId || !/^[a-fA-F0-9]{64}$/.test(artifactSha256)) {
        res.status(400).json({
          error: "workspaceId and a valid 64-character hex artifactSha256 digest are required.",
        });
        return;
      }

      const license = resolveActiveEnterpriseLicense();
      const orgName = license.claims?.org ?? "ModelScript Enterprise";

      const attestation = signComplianceAttestation({
        organization: orgName,
        standard,
        workspaceId,
        artifactSha256,
        auditLedgerHeadHash,
        previousAttestationHash,
        sequenceNumber,
      });

      res.status(201).json(attestation);
    },
  );

  router.post("/ee/compliance/verify-attestation", express.json(), (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const bundleToken = typeof body["bundleToken"] === "string" ? body["bundleToken"] : "";
    const result = verifyComplianceAttestation(bundleToken);
    res.status(result.valid ? 200 : 400).json(result);
  });

  router.post("/ee/compliance/verify-attestation-chain", express.json(), (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const bundleTokens = Array.isArray(body["bundleTokens"]) ? (body["bundleTokens"] as string[]) : [];
    const result = verifyComplianceAttestationChain(bundleTokens);
    res.status(result.valid ? 200 : 400).json(result);
  });

  return router;
}
