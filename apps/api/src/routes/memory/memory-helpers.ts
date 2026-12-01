// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared helpers, Ed25519 signing/verification utilities, governance/tenant helpers,
 * and router context types for `/api/v1/memory`.
 */

import type { Request } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../../database.js";
import type { DiskAnnMemoryService } from "../../services/diskann-memory.js";
import {
  FederatedDiskAnnCoordinator,
  getDefaultDatasetSigningKeyPair,
  type DatasetManifestProof,
} from "../../services/federated-diskann.js";
import { decodeMultibase, encodeMultibase } from "../../services/git-sync/base58.js";
import { canonicalizeJson } from "../../services/git-sync/jcs.js";

export interface MemoryRouterContext {
  database: LibraryDatabase;
  storageDir: string;
  mlStorageDir: string;
  diskann: DiskAnnMemoryService;
  federated: FederatedDiskAnnCoordinator;
}

export interface SignGenericPayloadOptions {
  privateKeyPem?: string | undefined;
  verificationMethod?: string | undefined;
  created?: string | undefined;
}

export interface VerifyGenericPayloadOptions {
  expectedPublicKeyPem?: string | undefined;
  expectedPublicKeyMultibase?: string | undefined;
  trustedPublicKeys?: string[] | undefined;
}

export interface VerifyGenericPayloadResult {
  valid: boolean;
  error?: string;
  payloadSha256?: string;
  publicKeyMultibase?: string;
  verificationMethod?: string;
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_MULTICODEC_PREFIX = Buffer.from([0xed, 0x01]);

export function extractEd25519PublicKeyMultibase(pubKeyObj: crypto.KeyObject): string {
  const spkiDer = pubKeyObj.export({ type: "spki", format: "der" });
  const rawPub32 = spkiDer.subarray(ED25519_SPKI_PREFIX.length);
  return encodeMultibase(Buffer.concat([ED25519_MULTICODEC_PREFIX, rawPub32]));
}

export function ed25519PublicKeyFromMultibase(publicKeyMultibase: string): crypto.KeyObject {
  const decoded = decodeMultibase(publicKeyMultibase);
  const rawPub32 = decoded.length === 34 && decoded[0] === 0xed && decoded[1] === 0x01 ? decoded.subarray(2) : decoded;
  if (rawPub32.length !== 32) {
    throw new Error("Invalid Ed25519 multibase public key length");
  }
  const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(rawPub32)]);
  return crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
}

export function signGenericPayloadEd25519(
  payload: Record<string, unknown>,
  options?: SignGenericPayloadOptions,
): { payload: Record<string, unknown>; proof: DatasetManifestProof } {
  const privKeyObj = options?.privateKeyPem
    ? crypto.createPrivateKey(options.privateKeyPem)
    : crypto.createPrivateKey(getDefaultDatasetSigningKeyPair().privateKeyPem);
  if (privKeyObj.asymmetricKeyType !== "ed25519") {
    throw new Error(`Unsupported signing key type '${String(privKeyObj.asymmetricKeyType)}'; expected 'ed25519'.`);
  }
  const pubKeyObj = crypto.createPublicKey(privKeyObj);
  const publicKeyMultibase = extractEd25519PublicKeyMultibase(pubKeyObj);
  const publicKeyPem = pubKeyObj.export({ type: "spki", format: "pem" }).toString();

  const cleanPayload = { ...payload };
  delete cleanPayload["proof"];
  const canonicalPayload = canonicalizeJson(cleanPayload);
  const docHash = crypto.createHash("sha256").update(canonicalPayload, "utf8").digest();

  const created = options?.created ?? new Date().toISOString();
  const verificationMethod =
    options?.verificationMethod?.trim() || `did:key:${publicKeyMultibase}#${publicKeyMultibase}`;
  const proofConfig = {
    type: "DataIntegrityProof" as const,
    cryptosuite: "eddsa-jcs-2022" as const,
    created,
    verificationMethod,
    proofPurpose: "assertionMethod" as const,
  };
  const configHash = crypto.createHash("sha256").update(canonicalizeJson(proofConfig), "utf8").digest();
  const signingData = Buffer.concat([configHash, docHash]);
  const signatureBytes = crypto.sign(null, signingData, privKeyObj);

  return {
    payload: cleanPayload,
    proof: {
      ...proofConfig,
      publicKeyMultibase,
      publicKeyPem,
      payloadSha256: docHash.toString("hex"),
      proofValue: encodeMultibase(signatureBytes),
    },
  };
}

export function verifyGenericPayloadEd25519(
  payload: Record<string, unknown>,
  proof: Partial<DatasetManifestProof>,
  options?: VerifyGenericPayloadOptions,
): VerifyGenericPayloadResult {
  if (proof.type !== "DataIntegrityProof" || proof.cryptosuite !== "eddsa-jcs-2022") {
    return { valid: false, error: "Unsupported proof type or cryptosuite (expected eddsa-jcs-2022)." };
  }
  if (!proof.proofValue || !proof.created || !proof.verificationMethod) {
    return { valid: false, error: "Missing required proof fields (created, verificationMethod, proofValue)." };
  }

  let pubKeyObj: crypto.KeyObject;
  try {
    if (options?.expectedPublicKeyPem) {
      pubKeyObj = crypto.createPublicKey(options.expectedPublicKeyPem);
    } else if (options?.expectedPublicKeyMultibase) {
      pubKeyObj = ed25519PublicKeyFromMultibase(options.expectedPublicKeyMultibase);
    } else if (proof.publicKeyMultibase) {
      pubKeyObj = ed25519PublicKeyFromMultibase(proof.publicKeyMultibase);
    } else if (proof.publicKeyPem) {
      pubKeyObj = crypto.createPublicKey(proof.publicKeyPem);
    } else {
      return { valid: false, error: "No public key available to verify Ed25519 proof." };
    }
  } catch (err) {
    return { valid: false, error: `Invalid public key: ${err instanceof Error ? err.message : String(err)}` };
  }

  const resolvedMultibase = extractEd25519PublicKeyMultibase(pubKeyObj);
  if (options?.trustedPublicKeys && options.trustedPublicKeys.length > 0) {
    if (!options.trustedPublicKeys.includes(resolvedMultibase)) {
      return { valid: false, error: `Signer public key '${resolvedMultibase}' is not in trustedPublicKeys.` };
    }
  }

  const cleanPayload = { ...payload };
  delete cleanPayload["proof"];
  const docHash = crypto.createHash("sha256").update(canonicalizeJson(cleanPayload), "utf8").digest();
  const payloadSha256 = docHash.toString("hex");
  if (proof.payloadSha256 && proof.payloadSha256 !== payloadSha256) {
    return { valid: false, error: "Payload SHA-256 mismatch." };
  }

  const proofConfig = {
    type: proof.type,
    cryptosuite: proof.cryptosuite,
    created: proof.created,
    verificationMethod: proof.verificationMethod,
    proofPurpose: proof.proofPurpose ?? "assertionMethod",
  };
  const configHash = crypto.createHash("sha256").update(canonicalizeJson(proofConfig), "utf8").digest();
  const signingData = Buffer.concat([configHash, docHash]);

  try {
    const signatureBytes = decodeMultibase(proof.proofValue);
    const verified = crypto.verify(null, signingData, pubKeyObj, signatureBytes);
    if (!verified) {
      return { valid: false, error: "Ed25519 signature verification failed." };
    }
    return {
      valid: true,
      payloadSha256,
      publicKeyMultibase: resolvedMultibase,
      verificationMethod: proof.verificationMethod,
    };
  } catch (err) {
    return { valid: false, error: `Malformed signature: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function resolveCallerOrgId(req: Request): number | null {
  const rawHeader = req.headers["x-modelscript-org-id"];
  if (typeof rawHeader === "string" && /^\d+$/.test(rawHeader)) {
    return Number(rawHeader);
  }
  return null;
}

export function canAccessPrivateScope(database: LibraryDatabase, req: Request): boolean {
  const callerOrgId = resolveCallerOrgId(req);
  return Boolean(
    req.user &&
    (req.user.role === "admin" ||
      req.user.accountType === "admin" ||
      req.user.account_type === "admin" ||
      (callerOrgId !== null && Boolean(database.getOrgMemberRole(callerOrgId, req.user.id)))),
  );
}

/**
 * Parses a parameter scale label (e.g. "0.5B", "1.5B", "500M", "0.5B-1.5B", "7B") into billions.
 */
export function parseParameterScaleBillions(raw: string): number | null {
  const s = raw.trim().toUpperCase();
  if (!s) return null;
  // Handle ranges like "0.5B-1.5B" by taking the upper bound
  const parts = s
    .split("-")
    .map((p) => p.trim())
    .filter(Boolean);
  const target = parts[parts.length - 1] ?? s;
  const match = target.match(/^(\d+(?:\.\d+)?)\s*([BMK]?)$/);
  if (!match) return null;
  const val = Number(match[1]);
  if (!Number.isFinite(val)) return null;
  const unit = match[2];
  if (unit === "M") return val / 1000;
  if (unit === "K") return val / 1_000_000;
  return val;
}

export function matchesParameterScaleTier(entryScale: string, filterRaw: string): boolean {
  const filter = filterRaw.trim();
  if (!filter || filter.toLowerCase() === "all") return true;
  const opMatch = filter.match(/^(<=|>=|<|>)\s*(.+)$/);
  if (opMatch) {
    const op = opMatch[1]!;
    const thresholdB = parseParameterScaleBillions(opMatch[2]!);
    const entryB = parseParameterScaleBillions(entryScale);
    if (thresholdB === null || entryB === null) return false;
    if (op === "<") return entryB < thresholdB;
    if (op === "<=") return entryB <= thresholdB;
    if (op === ">") return entryB > thresholdB;
    if (op === ">=") return entryB >= thresholdB;
  }
  if (entryScale.trim().toLowerCase() === filter.toLowerCase()) return true;
  const filterB = parseParameterScaleBillions(filter);
  const entryB = parseParameterScaleBillions(entryScale);
  return filterB !== null && entryB !== null && Math.abs(entryB - filterB) < 1e-6;
}
