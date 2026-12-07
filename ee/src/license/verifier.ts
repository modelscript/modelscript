// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  detectPrivateKeyAlgorithm,
  detectPublicKeyAlgorithm,
  generateHybridSigningKeyPair,
  generateSigningKeyPair,
  isQuantumSafeAlgorithm,
  signBytes,
  signHybridBytes,
  verifyBytes,
  type HybridSigningAlgorithm,
  type HybridSigningKeyPairPem,
  type SigningAlgorithm,
  type SingleSigningAlgorithm,
} from "../crypto/pqc-signing.js";

export type EnterpriseTier = "appliance" | "commercial-sdk" | "cloud-enterprise";

export type EnterpriseFeature =
  | "airgap_compliance"
  | "saml_oidc_sso"
  | "slurm_hpc"
  | "digital_twins"
  | "sysml2_omg_api"
  | "mcp_sse_gateway"
  | "dhf_attestation"
  | "digital_thread_governance"
  | "hil_codegen"
  | "plm_connectors";

export const ALL_ENTERPRISE_FEATURES: readonly EnterpriseFeature[] = [
  "airgap_compliance",
  "saml_oidc_sso",
  "slurm_hpc",
  "digital_twins",
  "sysml2_omg_api",
  "mcp_sse_gateway",
  "dhf_attestation",
  "digital_thread_governance",
  "hil_codegen",
  "plm_connectors",
] as const;

export interface EnterpriseLicenseClaims {
  /** License token format version (1 = Ed25519 legacy, 2 = crypto-agile / PQC / hybrid) */
  v: 1 | 2;
  /** Signing algorithm identifier for v2 tokens */
  alg?: SigningAlgorithm | undefined;
  /** Unique license identifier */
  jti: string;
  /** Customer organization slug or ID */
  sub: string;
  /** Customer organization display name */
  org: string;
  /** Commercial tier */
  tier: EnterpriseTier;
  /** Maximum licensed seats (0 = unlimited site license) */
  seats: number;
  /** Enabled enterprise feature flags */
  features: EnterpriseFeature[];
  /** Issued-at Unix timestamp (seconds) */
  iat: number;
  /** Expiration Unix timestamp (seconds) */
  exp: number;
}

export interface LicenseVerificationResult {
  valid: boolean;
  mode: "licensed" | "dev-evaluation" | "unlicensed" | "expired" | "invalid";
  claims?: EnterpriseLicenseClaims | undefined;
  algorithm?: SigningAlgorithm | undefined;
  quantumSafe?: boolean | undefined;
  reason?: string | undefined;
}

export interface Ed25519KeyPairPem {
  publicKeyPem: string;
  privateKeyPem: string;
}

/**
 * Deterministic development/evaluation Ed25519 keypair derived from a fixed seed
 * so unit tests and offline evaluation environments can verify tokens deterministically
 * when no custom public key override is provided.
 */
const DEFAULT_DEV_SEED = crypto.createHash("sha256").update("modelscript-ee-ed25519-root-seed-v1").digest();

function createKeyPairFromSeed(seed32: Buffer): Ed25519KeyPairPem {
  // PKCS#8 Ed25519 prefix (RFC 8410) + 32-byte seed
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const pkcs8Der = Buffer.concat([pkcs8Prefix, seed32.subarray(0, 32)]);
  const privateKeyObj = crypto.createPrivateKey({
    key: pkcs8Der,
    format: "der",
    type: "pkcs8",
  });
  const publicKeyObj = crypto.createPublicKey(privateKeyObj);
  return {
    publicKeyPem: publicKeyObj.export({ format: "pem", type: "spki" }).toString(),
    privateKeyPem: privateKeyObj.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

const DEFAULT_KEYPAIR = createKeyPairFromSeed(DEFAULT_DEV_SEED);

/**
 * Production Ed25519 public key for verifying customer `msx_lic_...` tokens.
 * The corresponding private key is stored offline in `.keys/msx-license-private.pem` (gitignored).
 */
export const PRODUCTION_ENTERPRISE_PUBLIC_KEY_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEAeCDZqQq9HX9y6PDvxW9d6DdJuqT+pzvo8Sz3d7mPrSc=",
  "-----END PUBLIC KEY-----",
  "",
].join("\n");

export const DEFAULT_ENTERPRISE_PUBLIC_KEY_PEM = PRODUCTION_ENTERPRISE_PUBLIC_KEY_PEM;

/**
 * License JTIs that have been explicitly revoked (e.g., previously committed example tokens).
 */
export const REVOKED_LICENSE_JTIS: ReadonlySet<string> = new Set(["lic_c78c809d5618433c"]);

interface CachedCrlEntry {
  mtimeMs: number;
  size: number;
  jtis: ReadonlySet<string>;
}

const externalCrlCache = new Map<string, CachedCrlEntry>();

function parseCrlJson(raw: string, crlPath: string): ReadonlySet<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid license CRL JSON at '${crlPath}': ${msg}`, { cause: err });
  }

  let entries: unknown;
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (typeof parsed === "object" && parsed !== null && "revokedJtis" in parsed) {
    entries = (parsed as { revokedJtis?: unknown }).revokedJtis;
  } else {
    throw new Error(`Invalid license CRL format at '${crlPath}': expected string[] or { revokedJtis: string[] }.`);
  }

  if (!Array.isArray(entries) || !entries.every((item) => typeof item === "string")) {
    throw new Error(`Invalid license CRL entries at '${crlPath}': expected string[].`);
  }

  const jtis = new Set<string>();
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (trimmed !== "") {
      jtis.add(trimmed);
    }
  }
  return jtis;
}

/**
 * Loads revoked license JTIs from an external JSON file (cached by mtime + size).
 * Supports `{ "revokedJtis": ["lic_..."] }` or a plain string array `["lic_..."]`.
 */
function loadExternalRevokedJtis(crlPath: string): ReadonlySet<string> {
  const resolvedPath = path.resolve(crlPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to stat license CRL file '${resolvedPath}': ${msg}`, { cause: err });
  }

  const cached = externalCrlCache.get(resolvedPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.jtis;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(resolvedPath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read license CRL file '${resolvedPath}': ${msg}`, { cause: err });
  }

  const jtis = parseCrlJson(raw, resolvedPath);
  externalCrlCache.set(resolvedPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    jtis,
  });
  return jtis;
}

function isLicenseJtiRevoked(
  jti: string,
  options?: {
    crlPath?: string | undefined;
    revokedJtis?: readonly string[] | ReadonlySet<string> | undefined;
  },
): boolean {
  if (REVOKED_LICENSE_JTIS.has(jti)) {
    return true;
  }
  if (options?.revokedJtis) {
    if (Array.isArray(options.revokedJtis)) {
      if (options.revokedJtis.includes(jti)) {
        return true;
      }
    } else if ((options.revokedJtis as ReadonlySet<string>).has(jti)) {
      return true;
    }
  }
  const crlPath = (options?.crlPath ?? process.env["MSX_LICENSE_CRL_PATH"])?.trim();
  if (crlPath) {
    const externalRevoked = loadExternalRevokedJtis(crlPath);
    if (externalRevoked.has(jti)) {
      return true;
    }
  }
  return false;
}

/**
 * Generates a fresh random keypair in PEM format for signing enterprise license tokens.
 * Defaults to Ed25519 for backward compatibility; pass `"ml-dsa-65"` or `"ml-dsa-87"` for post-quantum keys.
 */
export function generateLicenseKeyPair(algorithm: SingleSigningAlgorithm = "ed25519"): Ed25519KeyPairPem {
  const { publicKeyPem, privateKeyPem } = generateSigningKeyPair(algorithm);
  return { publicKeyPem, privateKeyPem };
}

/**
 * Generates a paired Ed25519 + ML-DSA hybrid keypair for post-quantum enterprise license signing.
 */
export function generateHybridLicenseKeyPair(
  algorithm: HybridSigningAlgorithm = "ed25519+ml-dsa-65",
): HybridSigningKeyPairPem {
  return generateHybridSigningKeyPair(algorithm);
}

/**
 * Signs an EnterpriseLicenseClaims payload using Ed25519, ML-DSA, or a hybrid Ed25519+ML-DSA pair,
 * producing an offline-verifiable `msx_lic_<payloadB64Url>.<sigB64Url>[.<pqcSigB64Url>]` token.
 */
export function signEnterpriseLicense(
  claims: Omit<EnterpriseLicenseClaims, "v" | "alg" | "jti" | "iat"> & {
    jti?: string | undefined;
    iat?: number | undefined;
  },
  privateKeyPem?: string,
  options?: {
    pqcPrivateKeyPem?: string | undefined;
  },
): string {
  const isTestEnv = process.env["NODE_ENV"] === "test";
  const resolvedPrivateKey = privateKeyPem || process.env["MSX_LICENSE_PRIVATE_KEY"];
  if (!resolvedPrivateKey && !isTestEnv) {
    throw new Error("Explicit privateKeyPem or MSX_LICENSE_PRIVATE_KEY is required when NODE_ENV is not 'test'.");
  }
  const signingKeyPem = resolvedPrivateKey || DEFAULT_KEYPAIR.privateKeyPem;
  const pqcPrivateKeyPem = options?.pqcPrivateKeyPem || process.env["MSX_LICENSE_PQC_PRIVATE_KEY"];

  const nowSec = Math.floor(Date.now() / 1000);
  const baseClaims = {
    jti: claims.jti ?? `lic_${crypto.randomBytes(8).toString("hex")}`,
    sub: claims.sub,
    org: claims.org,
    tier: claims.tier,
    seats: claims.seats,
    features: [...claims.features],
    iat: claims.iat ?? nowSec,
    exp: claims.exp,
  };

  if (pqcPrivateKeyPem) {
    const classicalAlg = detectPrivateKeyAlgorithm(signingKeyPem);
    if (classicalAlg !== "ed25519") {
      throw new Error(`Hybrid license signing requires an Ed25519 classical key, got '${classicalAlg}'.`);
    }
    const pqcAlg = detectPrivateKeyAlgorithm(pqcPrivateKeyPem);
    if (pqcAlg !== "ml-dsa-65" && pqcAlg !== "ml-dsa-87") {
      throw new Error(`Hybrid license signing requires an ml-dsa-65 or ml-dsa-87 PQC key, got '${pqcAlg}'.`);
    }
    const hybridAlg: HybridSigningAlgorithm = pqcAlg === "ml-dsa-87" ? "ed25519+ml-dsa-87" : "ed25519+ml-dsa-65";
    const fullClaims: EnterpriseLicenseClaims = {
      v: 2,
      alg: hybridAlg,
      ...baseClaims,
    };
    const payloadB64 = Buffer.from(JSON.stringify(fullClaims), "utf-8").toString("base64url");
    const { classicalSignature, pqcSignature } = signHybridBytes(Buffer.from(payloadB64, "utf-8"), {
      classicalPrivateKeyPem: signingKeyPem,
      pqcPrivateKeyPem,
    });
    return `msx_lic_${payloadB64}.${classicalSignature.toString("base64url")}.${pqcSignature.toString("base64url")}`;
  }

  const detectedAlg = detectPrivateKeyAlgorithm(signingKeyPem);
  if (detectedAlg === "ml-dsa-44" || detectedAlg === "ml-dsa-65" || detectedAlg === "ml-dsa-87") {
    const fullClaims: EnterpriseLicenseClaims = {
      v: 2,
      alg: detectedAlg,
      ...baseClaims,
    };
    const payloadB64 = Buffer.from(JSON.stringify(fullClaims), "utf-8").toString("base64url");
    const sigBytes = signBytes(Buffer.from(payloadB64, "utf-8"), signingKeyPem);
    return `msx_lic_${payloadB64}.${sigBytes.toString("base64url")}`;
  }

  const fullClaims: EnterpriseLicenseClaims = {
    v: 1,
    ...baseClaims,
  };
  const payloadBytes = Buffer.from(JSON.stringify(fullClaims), "utf-8");
  const payloadB64 = payloadBytes.toString("base64url");
  const signatureBytes = crypto.sign(null, Buffer.from(payloadB64, "utf-8"), signingKeyPem);
  const sigB64 = signatureBytes.toString("base64url");

  return `msx_lic_${payloadB64}.${sigB64}`;
}

/**
 * Verifies an offline `msx_lic_<payload>.<sig>[.<pqcSig>]` token against Ed25519 and/or ML-DSA public keys.
 * Zero network calls are performed, making this suitable for NERC CIP / FERC CEII air-gapped deployments.
 */
export function verifyEnterpriseLicense(
  token: string,
  options?: {
    publicKeyPem?: string | undefined;
    pqcPublicKeyPem?: string | undefined;
    requireQuantumSafe?: boolean | undefined;
    nowSeconds?: number | undefined;
    lastKnownTimestampSeconds?: number | undefined;
    crlPath?: string | undefined;
    revokedJtis?: readonly string[] | ReadonlySet<string> | undefined;
  },
): LicenseVerificationResult {
  const trimmed = token.trim();
  if (!trimmed.startsWith("msx_lic_")) {
    return {
      valid: false,
      mode: "invalid",
      reason: "License token must start with 'msx_lic_'.",
    };
  }

  const body = trimmed.slice("msx_lic_".length);
  const parts = body.split(".");
  const [payloadB64, sigOrClassicalB64, pqcSigB64] = parts;
  if (
    (parts.length !== 2 && parts.length !== 3) ||
    !payloadB64 ||
    !sigOrClassicalB64 ||
    (parts.length === 3 && !pqcSigB64)
  ) {
    return {
      valid: false,
      mode: "invalid",
      reason: "Malformed license token structure.",
    };
  }

  const explicitKey = options?.publicKeyPem || process.env["MSX_LICENSE_PUBLIC_KEY"];
  const explicitPqcKey = options?.pqcPublicKeyPem || process.env["MSX_LICENSE_PQC_PUBLIC_KEY"];

  const candidatePublicKeys = explicitKey
    ? [explicitKey]
    : process.env["NODE_ENV"] === "test"
      ? [PRODUCTION_ENTERPRISE_PUBLIC_KEY_PEM, DEFAULT_KEYPAIR.publicKeyPem]
      : [PRODUCTION_ENTERPRISE_PUBLIC_KEY_PEM];

  try {
    const payloadBuffer = Buffer.from(payloadB64, "utf-8");
    const decodedJson = Buffer.from(payloadB64, "base64url").toString("utf-8");
    const parsed = JSON.parse(decodedJson) as Partial<EnterpriseLicenseClaims>;

    if (
      (parsed.v !== 1 && parsed.v !== 2) ||
      typeof parsed.sub !== "string" ||
      typeof parsed.org !== "string" ||
      typeof parsed.tier !== "string" ||
      typeof parsed.seats !== "number" ||
      !Array.isArray(parsed.features) ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number"
    ) {
      return {
        valid: false,
        mode: "invalid",
        reason: "License claims payload is missing required fields.",
      };
    }

    let effectiveAlg: SigningAlgorithm;

    if (parts.length === 2) {
      const sigBytes = Buffer.from(sigOrClassicalB64, "base64url");
      let matchedAlg: SingleSigningAlgorithm | null = null;
      for (const pubKey of candidatePublicKeys) {
        if (verifyBytes(payloadBuffer, pubKey, sigBytes)) {
          const detected = detectPublicKeyAlgorithm(pubKey);
          if (detected !== "unknown") {
            matchedAlg = detected;
            break;
          }
        }
      }
      if (!matchedAlg) {
        return {
          valid: false,
          mode: "invalid",
          reason:
            parsed.v === 1
              ? "Cryptographic Ed25519 signature verification failed."
              : "Cryptographic signature verification failed.",
        };
      }
      if (parsed.v === 1) {
        if (matchedAlg !== "ed25519" || (parsed.alg !== undefined && parsed.alg !== "ed25519")) {
          return {
            valid: false,
            mode: "invalid",
            reason: "License v1 tokens require an Ed25519 key and algorithm.",
          };
        }
      } else if (parsed.alg !== undefined && parsed.alg !== matchedAlg) {
        return {
          valid: false,
          mode: "invalid",
          reason: `License algorithm mismatch: payload declares '${parsed.alg}' but verified with '${matchedAlg}'.`,
        };
      }
      effectiveAlg = parsed.alg ?? matchedAlg;
    } else {
      if (parsed.v !== 2 || (parsed.alg !== "ed25519+ml-dsa-65" && parsed.alg !== "ed25519+ml-dsa-87")) {
        return {
          valid: false,
          mode: "invalid",
          reason: "Hybrid license tokens must declare v=2 and a valid hybrid algorithm.",
        };
      }
      if (!explicitPqcKey) {
        return {
          valid: false,
          mode: "invalid",
          reason:
            "Hybrid license verification requires a PQC public key (pqcPublicKeyPem or MSX_LICENSE_PQC_PUBLIC_KEY).",
        };
      }
      const expectedPqcAlg: SingleSigningAlgorithm = parsed.alg === "ed25519+ml-dsa-87" ? "ml-dsa-87" : "ml-dsa-65";
      const detectedPqcAlg = detectPublicKeyAlgorithm(explicitPqcKey);
      if (detectedPqcAlg !== expectedPqcAlg) {
        return {
          valid: false,
          mode: "invalid",
          reason: `Hybrid PQC key algorithm mismatch: expected '${expectedPqcAlg}', got '${detectedPqcAlg}'.`,
        };
      }

      const classicalSigBytes = Buffer.from(sigOrClassicalB64, "base64url");
      const pqcSigBytes = Buffer.from(pqcSigB64 ?? "", "base64url");

      const classicalOk = candidatePublicKeys.some(
        (pubKey) =>
          detectPublicKeyAlgorithm(pubKey) === "ed25519" && verifyBytes(payloadBuffer, pubKey, classicalSigBytes),
      );
      if (!classicalOk) {
        return {
          valid: false,
          mode: "invalid",
          reason: "Hybrid license classical Ed25519 signature verification failed.",
        };
      }
      const pqcOk = verifyBytes(payloadBuffer, explicitPqcKey, pqcSigBytes);
      if (!pqcOk) {
        return {
          valid: false,
          mode: "invalid",
          reason: `Hybrid license post-quantum ${expectedPqcAlg} signature verification failed.`,
        };
      }
      effectiveAlg = parsed.alg;
    }

    const quantumSafe = isQuantumSafeAlgorithm(effectiveAlg);
    const claims: EnterpriseLicenseClaims = {
      v: parsed.v,
      ...(parsed.alg !== undefined ? { alg: parsed.alg } : {}),
      jti: typeof parsed.jti === "string" ? parsed.jti : "lic_unknown",
      sub: parsed.sub,
      org: parsed.org,
      tier: parsed.tier,
      seats: parsed.seats,
      features: parsed.features,
      iat: parsed.iat,
      exp: parsed.exp,
    };

    if (options?.requireQuantumSafe && !quantumSafe) {
      return {
        valid: false,
        mode: "invalid",
        claims,
        algorithm: effectiveAlg,
        quantumSafe: false,
        reason: "Post-quantum signature algorithm is required.",
      };
    }

    if (isLicenseJtiRevoked(claims.jti, options)) {
      return {
        valid: false,
        mode: "invalid",
        claims,
        algorithm: effectiveAlg,
        quantumSafe,
        reason: `Enterprise license '${claims.jti}' has been revoked.`,
      };
    }

    const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);

    // Monotonic clock tampering protection: ensure system time has not rolled back
    if (claims.iat && nowSec < claims.iat - 300) {
      return {
        valid: false,
        mode: "invalid",
        claims,
        algorithm: effectiveAlg,
        quantumSafe,
        reason: `System clock tampering detected: current time (${new Date(nowSec * 1000).toISOString()}) is earlier than license issuance time (${new Date(claims.iat * 1000).toISOString()}).`,
      };
    }

    if (options?.lastKnownTimestampSeconds && nowSec < options.lastKnownTimestampSeconds) {
      return {
        valid: false,
        mode: "invalid",
        claims,
        algorithm: effectiveAlg,
        quantumSafe,
        reason: `System clock rollback detected: current time (${new Date(nowSec * 1000).toISOString()}) is earlier than recorded system operations (${new Date(options.lastKnownTimestampSeconds * 1000).toISOString()}).`,
      };
    }

    if (claims.exp <= nowSec) {
      return {
        valid: false,
        mode: "expired",
        claims,
        algorithm: effectiveAlg,
        quantumSafe,
        reason: `Enterprise license expired at ${new Date(claims.exp * 1000).toISOString()}.`,
      };
    }

    return {
      valid: true,
      mode: "licensed",
      claims,
      algorithm: effectiveAlg,
      quantumSafe,
    };
  } catch (err) {
    return {
      valid: false,
      mode: "invalid",
      reason: err instanceof Error ? err.message : "Failed to parse license token.",
    };
  }
}

let cachedLicenseCacheKey: string | null = null;
let cachedLicenseResult: LicenseVerificationResult | null = null;
let cachedLicenseAtMs = 0;
const LICENSE_CACHE_TTL_MS = 5_000;

/**
 * Resolves the active Enterprise License from `MSX_LICENSE_KEY` or `MSX_LICENSE_FILE`.
 * In `NODE_ENV=production`, license enforcement is always enabled and cannot be disabled via `MSX_LICENSE_ENFORCE=false`.
 * In local development/test mode, returns a permissive `dev-evaluation` result when `MSX_LICENSE_ENFORCE=true`
 * is not set and no invalid/expired key was supplied.
 */
export function resolveActiveEnterpriseLicense(): LicenseVerificationResult {
  const envKey = process.env["MSX_LICENSE_KEY"]?.trim() ?? "";
  const licenseFile = process.env["MSX_LICENSE_FILE"]?.trim() ?? "";
  const crlPathEnv = process.env["MSX_LICENSE_CRL_PATH"]?.trim() ?? "";
  const enforceEnv = process.env["MSX_LICENSE_ENFORCE"] ?? "";
  const nodeEnv = process.env["NODE_ENV"] ?? "";
  const pubKeyEnv = process.env["MSX_LICENSE_PUBLIC_KEY"] ?? "";

  let fileMtime = 0;
  if (!envKey && licenseFile && fs.existsSync(licenseFile)) {
    try {
      fileMtime = fs.statSync(licenseFile).mtimeMs;
    } catch {
      fileMtime = -1;
    }
  }

  let crlMtime = 0;
  if (crlPathEnv && fs.existsSync(crlPathEnv)) {
    try {
      crlMtime = fs.statSync(crlPathEnv).mtimeMs;
    } catch {
      crlMtime = -1;
    }
  }

  const cacheKey = `${nodeEnv}|${enforceEnv}|${pubKeyEnv}|${envKey}|${licenseFile}:${fileMtime}|${crlPathEnv}:${crlMtime}`;
  const nowMs = Date.now();
  if (cachedLicenseResult && cachedLicenseCacheKey === cacheKey && nowMs - cachedLicenseAtMs < LICENSE_CACHE_TTL_MS) {
    return cachedLicenseResult;
  }

  let rawToken = envKey;
  if (!rawToken && licenseFile && fileMtime > 0) {
    try {
      rawToken = fs.readFileSync(licenseFile, "utf-8").trim();
    } catch {
      // Handled below
    }
  }

  if (rawToken) {
    const result = verifyEnterpriseLicense(rawToken);
    cachedLicenseCacheKey = cacheKey;
    cachedLicenseResult = result;
    cachedLicenseAtMs = nowMs;
    return result;
  }

  const strictEnforce = enforceEnv === "true" || nodeEnv === "production";
  if (strictEnforce) {
    const result: LicenseVerificationResult = {
      valid: false,
      mode: "unlicensed",
      reason:
        "Missing Enterprise Edition license key (set MSX_LICENSE_KEY or MSX_LICENSE_FILE). Visit https://modelscript.org/pricing.",
    };
    cachedLicenseCacheKey = cacheKey;
    cachedLicenseResult = result;
    cachedLicenseAtMs = nowMs;
    return result;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const evalResult: LicenseVerificationResult = {
    valid: true,
    mode: "dev-evaluation",
    claims: {
      v: 1,
      jti: "lic_dev_eval",
      sub: "dev-workspace",
      org: "ModelScript Evaluation / Development Mode",
      tier: "appliance",
      seats: 0,
      features: [...ALL_ENTERPRISE_FEATURES],
      iat: nowSec,
      exp: nowSec + 86400 * 365,
    },
  };
  cachedLicenseCacheKey = cacheKey;
  cachedLicenseResult = evalResult;
  cachedLicenseAtMs = nowMs;
  return evalResult;
}
