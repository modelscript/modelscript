// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import { deriveInstanceEd25519Keypair } from "./public-db-mode.js";

export interface Ed25519PublicJwk {
  kty: "OKP";
  crv: "Ed25519";
  use: "sig";
  alg: "EdDSA";
  kid: string;
  x: string;
}

export interface JwksDocument {
  keys: Ed25519PublicJwk[];
}

export interface SignedSnapshotManifest {
  version: 1;
  alg: "EdDSA";
  kid: string;
  fileName: string;
  sha256: string;
  createdAt: string;
  signature: string;
}

export interface OutboundWebhookSignatureHeaders {
  "X-ModelScript-Signature-Ed25519": string;
  "X-ModelScript-Signature-Timestamp": string;
  "X-ModelScript-Key-Id": string;
}

export interface WorkflowOidcClaimsInput {
  issuer: string;
  audience: string;
  subject: string;
  ref: string;
  repo?: string | undefined;
  space?: string | undefined;
  commitSha?: string | undefined;
  workflow?: string | undefined;
  runId?: string | undefined;
  ttlSeconds?: number | undefined;
}

export interface WorkflowOidcTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
  ref: string;
  repo?: string;
  space?: string;
  commitSha?: string;
  workflow?: string;
  runId?: string;
}

function computeRfc7638Ed25519Thumbprint(x: string): string {
  const canonical = JSON.stringify({ crv: "Ed25519", kty: "OKP", x });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("base64url");
}

function resolvePublicKeyObject(publicKeyPem?: string): crypto.KeyObject {
  const pem = publicKeyPem ?? deriveInstanceEd25519Keypair().publicKey;
  return crypto.createPublicKey(pem);
}

/**
 * Exports the instance's Ed25519 public key as an RFC 8037 OKP JWK for
 * signature and OIDC workload token verification (integrity & authentication only).
 */
export function getInstanceEd25519PublicJwk(publicKeyPem?: string): Ed25519PublicJwk {
  const keyObj = resolvePublicKeyObject(publicKeyPem);
  const exported = keyObj.export({ format: "jwk" }) as { kty?: string; crv?: string; x?: string };
  if (exported.kty !== "OKP" || exported.crv !== "Ed25519" || typeof exported.x !== "string") {
    throw new Error("Instance key is not a valid Ed25519 public key.");
  }
  const kid = computeRfc7638Ed25519Thumbprint(exported.x);
  return {
    kty: "OKP",
    crv: "Ed25519",
    use: "sig",
    alg: "EdDSA",
    kid,
    x: exported.x,
  };
}

export function getInstanceJwksDocument(): JwksDocument {
  return {
    keys: [getInstanceEd25519PublicJwk()],
  };
}

function buildSnapshotManifestPayload(fileName: string, sha256: string, createdAt: string): Buffer {
  return Buffer.from(`modelscript-snapshot-v1\n${fileName}\n${sha256}\n${createdAt}\n`, "utf8");
}

/**
 * Creates a detached Ed25519 signature over a public DB snapshot's canonical manifest.
 */
export function signSnapshotManifest(fileName: string, sha256: string, createdAt: string): SignedSnapshotManifest {
  const { publicKey, privateKey } = deriveInstanceEd25519Keypair();
  const jwk = getInstanceEd25519PublicJwk(publicKey);
  const payload = buildSnapshotManifestPayload(fileName, sha256, createdAt);
  const signature = crypto.sign(null, payload, privateKey).toString("base64");
  return {
    version: 1,
    alg: "EdDSA",
    kid: jwk.kid,
    fileName,
    sha256,
    createdAt,
    signature,
  };
}

/**
 * Verifies a detached Ed25519 snapshot manifest signature against a PEM public key
 * (defaults to the local instance's derived Ed25519 public key).
 */
export function verifySnapshotManifest(manifest: SignedSnapshotManifest, publicKeyPem?: string): boolean {
  if (
    !manifest ||
    manifest.version !== 1 ||
    manifest.alg !== "EdDSA" ||
    typeof manifest.fileName !== "string" ||
    typeof manifest.sha256 !== "string" ||
    typeof manifest.createdAt !== "string" ||
    typeof manifest.signature !== "string"
  ) {
    return false;
  }
  try {
    const keyObj = resolvePublicKeyObject(publicKeyPem);
    const payload = buildSnapshotManifestPayload(manifest.fileName, manifest.sha256, manifest.createdAt);
    const sigBytes = Buffer.from(manifest.signature, "base64");
    return crypto.verify(null, payload, keyObj, sigBytes);
  } catch {
    return false;
  }
}

/**
 * Signs an outbound webhook payload with the instance's Ed25519 key (no shared secrets).
 */
export function signOutboundWebhookEd25519(
  rawBody: string | Buffer,
  timestampSec: number = Math.floor(Date.now() / 1000),
): OutboundWebhookSignatureHeaders {
  const { publicKey, privateKey } = deriveInstanceEd25519Keypair();
  const jwk = getInstanceEd25519PublicJwk(publicKey);
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const signedMessage = Buffer.from(`${timestampSec}.${bodyStr}`, "utf8");
  const signature = crypto.sign(null, signedMessage, privateKey).toString("base64");
  return {
    "X-ModelScript-Signature-Ed25519": signature,
    "X-ModelScript-Signature-Timestamp": String(timestampSec),
    "X-ModelScript-Key-Id": jwk.kid,
  };
}

export function verifyOutboundWebhookEd25519(
  rawBody: string | Buffer,
  signatureBase64: string,
  timestampSec: number | string,
  publicKeyPem?: string,
): boolean {
  if (!signatureBase64 || timestampSec === undefined || timestampSec === null) {
    return false;
  }
  const ts = typeof timestampSec === "number" ? timestampSec : Number(String(timestampSec).trim());
  if (!Number.isFinite(ts)) return false;
  try {
    const keyObj = resolvePublicKeyObject(publicKeyPem);
    const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
    const signedMessage = Buffer.from(`${ts}.${bodyStr}`, "utf8");
    const sigBytes = Buffer.from(signatureBase64, "base64");
    return crypto.verify(null, signedMessage, keyObj, sigBytes);
  } catch {
    return false;
  }
}

/**
 * Mints a short-lived EdDSA (Ed25519) OIDC workload identity JWT for workflow jobs
 * so external registries/cloud providers can authenticate runs via `/.well-known/jwks.json`
 * without storing any static secrets in ModelScript.
 */
export function mintWorkflowOidcToken(claims: WorkflowOidcClaimsInput): string {
  const { publicKey, privateKey } = deriveInstanceEd25519Keypair();
  const jwk = getInstanceEd25519PublicJwk(publicKey);
  const nowSec = Math.floor(Date.now() / 1000);
  const rawTtl = typeof claims.ttlSeconds === "number" && Number.isFinite(claims.ttlSeconds) ? claims.ttlSeconds : 300;
  const ttlSeconds = Math.max(30, Math.min(900, Math.floor(rawTtl)));

  const header = {
    alg: "EdDSA",
    typ: "JWT",
    kid: jwk.kid,
  };

  const payload: WorkflowOidcTokenClaims = {
    iss: claims.issuer,
    aud: claims.audience,
    sub: claims.subject,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + ttlSeconds,
    jti: crypto.randomUUID(),
    ref: claims.ref,
    ...(claims.repo ? { repo: claims.repo } : {}),
    ...(claims.space ? { space: claims.space } : {}),
    ...(claims.commitSha ? { commitSha: claims.commitSha } : {}),
    ...(claims.workflow ? { workflow: claims.workflow } : {}),
    ...(claims.runId ? { runId: claims.runId } : {}),
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.sign(null, Buffer.from(signingInput, "utf8"), privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

export function verifyWorkflowOidcToken(
  token: string,
  expectedAudience?: string,
  publicKeyPem?: string,
): WorkflowOidcTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedPayload, encodedSig] = parts as [string, string, string];
  try {
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as {
      alg?: string;
      typ?: string;
    };
    if (header.alg !== "EdDSA") return null;

    const keyObj = resolvePublicKeyObject(publicKeyPem);
    const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "utf8");
    const sigBytes = Buffer.from(encodedSig, "base64url");
    if (!crypto.verify(null, signingInput, keyObj, sigBytes)) {
      return null;
    }

    const claims = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as WorkflowOidcTokenClaims;
    const nowSec = Math.floor(Date.now() / 1000);
    const clockSkew = 30;
    if (typeof claims.exp !== "number" || claims.exp <= nowSec - clockSkew) {
      return null;
    }
    if (typeof claims.nbf === "number" && claims.nbf > nowSec + clockSkew) {
      return null;
    }
    if (expectedAudience !== undefined && claims.aud !== expectedAudience) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}
