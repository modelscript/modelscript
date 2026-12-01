// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR certificate canonicalization, Ed25519 key management, signing,
 * and offline/online verification helpers.
 */

import type { RlvrGateResult } from "@modelscript/runtime";
import crypto from "node:crypto";
import {
  RlvrCertificateSigner,
  canonicalizeCertificatePayload,
  type RlvrCertificatePayloadData,
  type RlvrStoredCertificate,
  type RlvrVerificationCertificate,
} from "../../services/rlvr-store.js";

export { canonicalizeCertificatePayload };
export type { RlvrCertificatePayloadData, RlvrStoredCertificate, RlvrVerificationCertificate };

export interface RlvrSignedCertificate extends RlvrVerificationCertificate, RlvrCertificatePayloadData {
  /** Base64-encoded Ed25519 signature over the canonical JSON certificate payload. */
  signature: string;
  /** SPKI PEM-encoded Ed25519 public key for independent offline verification. */
  publicKeyPem: string;
}

export interface RlvrSigningKeyPair {
  publicKey: crypto.KeyObject | string;
  privateKey: crypto.KeyObject | string;
}

export function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function sortJsonKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeysDeep);
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) {
        sorted[key] = sortJsonKeysDeep(v);
      }
    }
    return sorted;
  }
  return value;
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Creates an Ed25519 certificate signer from an optional keypair or persistent storage dir.
 */
export function createRlvrSigner(
  hubStorageDir: string | undefined,
  signingKeyPair?: RlvrSigningKeyPair,
): RlvrCertificateSigner {
  let signingKeyPem: string | undefined;
  if (signingKeyPair?.privateKey) {
    signingKeyPem =
      typeof signingKeyPair.privateKey === "string"
        ? signingKeyPair.privateKey
        : signingKeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  }
  return new RlvrCertificateSigner({
    storageDir: hubStorageDir,
    ...(signingKeyPem !== undefined ? { signingKeyPem } : {}),
  });
}

export function parseCertificatePayload(
  raw: Record<string, unknown>,
  fallback?: RlvrCertificatePayloadData,
): RlvrCertificatePayloadData | null {
  const certificateId = typeof raw["certificateId"] === "string" ? raw["certificateId"] : fallback?.certificateId;
  const verdictSha256 = typeof raw["verdictSha256"] === "string" ? raw["verdictSha256"] : fallback?.verdictSha256;
  const manifestSha256 = typeof raw["manifestSha256"] === "string" ? raw["manifestSha256"] : fallback?.manifestSha256;
  const envId = typeof raw["envId"] === "string" ? raw["envId"] : fallback?.envId;
  const modelId = typeof raw["modelId"] === "string" ? raw["modelId"] : fallback?.modelId;
  const seed = typeof raw["seed"] === "number" && Number.isFinite(raw["seed"]) ? raw["seed"] : fallback?.seed;
  const reward = typeof raw["reward"] === "number" && Number.isFinite(raw["reward"]) ? raw["reward"] : fallback?.reward;
  const hardPass = typeof raw["hardPass"] === "boolean" ? raw["hardPass"] : fallback?.hardPass;
  const timestampMs =
    typeof raw["timestampMs"] === "number" && Number.isFinite(raw["timestampMs"])
      ? raw["timestampMs"]
      : fallback?.timestampMs;

  if (
    certificateId === undefined ||
    verdictSha256 === undefined ||
    manifestSha256 === undefined ||
    envId === undefined ||
    modelId === undefined ||
    seed === undefined ||
    reward === undefined ||
    hardPass === undefined ||
    timestampMs === undefined
  ) {
    return null;
  }

  return {
    certificateId,
    verdictSha256,
    manifestSha256,
    envId,
    modelId,
    seed,
    reward,
    hardPass,
    timestampMs,
  };
}

export function buildSignedCertificate(
  signer: RlvrCertificateSigner,
  params: {
    envId: string;
    modelId: string;
    seed: number;
    manifestSha256: string;
    submissionFiles: Record<string, string>;
    hardPass: boolean;
    reward: number;
    gateResults: RlvrGateResult[];
  },
): RlvrStoredCertificate {
  const submissionSha256 = sha256Hex(JSON.stringify(sortJsonKeysDeep(params.submissionFiles)));
  const verdictCanonical = JSON.stringify(
    sortJsonKeysDeep({
      envId: params.envId,
      modelId: params.modelId,
      seed: params.seed,
      manifestSha256: params.manifestSha256,
      submissionSha256,
      hardPass: params.hardPass,
      reward: params.reward,
      gates: params.gateResults.map((g) => ({
        gateId: g.gateId,
        passed: g.passed,
        score: g.score,
      })),
    }),
  );
  const verdictSha256 = sha256Hex(verdictCanonical);
  const timestampMs = Date.now();
  const certificateId = `cert_${sha256Hex(`${verdictSha256}:${timestampMs}`).slice(0, 24)}`;

  const payload: RlvrCertificatePayloadData = {
    certificateId,
    verdictSha256,
    manifestSha256: params.manifestSha256,
    envId: params.envId,
    modelId: params.modelId,
    seed: params.seed,
    reward: params.reward,
    hardPass: params.hardPass,
    timestampMs,
  };
  const sig = signer.signCertificate(payload);
  const certificate: RlvrSignedCertificate = {
    certificateId,
    verdictSha256,
    manifestSha256: params.manifestSha256,
    envId: params.envId,
    modelId: params.modelId,
    seed: params.seed,
    reward: params.reward,
    hardPass: params.hardPass,
    timestampMs,
    keyId: sig.keyId,
    algorithm: sig.algorithm,
    signatureBase64: sig.signatureBase64,
    signature: sig.signatureBase64,
    publicKeyPem: sig.publicKeyPem,
  };

  return {
    certificate,
    payload,
    publicKeyPem: sig.publicKeyPem,
  };
}

/**
 * Independently verifies an RLVR verification certificate's Ed25519 signature
 * against its canonical JSON payload and SPKI PEM public key.
 */
export function verifyRlvrCertificateSignature(cert: unknown, publicKeyPemOverride?: string): boolean {
  if (!isRecord(cert)) return false;

  const algorithm = typeof cert["algorithm"] === "string" ? cert["algorithm"].trim().toLowerCase() : "";
  if (algorithm !== "ed25519") return false;

  const signature =
    typeof cert["signature"] === "string" && cert["signature"].trim().length > 0
      ? cert["signature"].trim()
      : typeof cert["signatureBase64"] === "string" && cert["signatureBase64"].trim().length > 0
        ? cert["signatureBase64"].trim()
        : "";
  if (!signature) return false;

  const publicKeyPem =
    typeof publicKeyPemOverride === "string" && publicKeyPemOverride.trim().length > 0
      ? publicKeyPemOverride.trim()
      : typeof cert["publicKeyPem"] === "string" && cert["publicKeyPem"].trim().length > 0
        ? cert["publicKeyPem"].trim()
        : "";
  if (!publicKeyPem) return false;

  const payload = parseCertificatePayload(cert);
  if (!payload) return false;

  try {
    const canonicalPayload = canonicalizeCertificatePayload(payload);
    const sigBytes = Buffer.from(signature, "base64");
    if (sigBytes.length !== 64) return false;
    return crypto.verify(null, canonicalPayload, publicKeyPem, sigBytes);
  } catch {
    return false;
  }
}
