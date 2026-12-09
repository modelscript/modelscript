// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cryptographic provenance & FDA 21 CFR Part 11 electronic sign-off helpers for CAE runs.
 *
 * Browser-safe and zero-dependency on Node-only Enterprise server modules: uses Web Crypto
 * (`crypto.subtle`) natively in browsers and modern Node.js, with an optional Ed25519 signing /
 * verification hook compatible with `@modelscript/ee` (`signBytes` / `verifyBytes`).
 */

import type { CaeProvenanceManifest } from "./CaeSimulationTree";

export type CaeSignatureMeaning = "authorship" | "review" | "approval" | "responsibility" | (string & {});

export interface CaeEd25519SignaturePayload {
  signatureHex: string;
  publicKeyHex?: string | undefined;
  publicKeyPem?: string | undefined;
  algorithm?: "ed25519" | (string & {}) | undefined;
}

export type CaeEd25519SignFn = (
  digestHex: string,
  canonicalPayload: string,
) => Promise<CaeEd25519SignaturePayload | string | Uint8Array> | CaeEd25519SignaturePayload | string | Uint8Array;

export type CaeEd25519VerifyFn = (input: {
  digestHex: string;
  canonicalPayload: string;
  signatureHex: string;
  publicKeyHex?: string | undefined;
  publicKeyPem?: string | undefined;
}) => Promise<boolean> | boolean;

export interface CaeSignerIdentity {
  signerId: string;
  signerName?: string | undefined;
  signerRole: string;
  meaning: CaeSignatureMeaning;
  organization?: string | undefined;
  ed25519Signer?: CaeEd25519SignFn | undefined;
}

export interface CaeSignProvenanceOptions {
  timestampIso?: string | undefined;
  previousSignatureSha256?: string | undefined;
  ed25519Signer?: CaeEd25519SignFn | undefined;
  publicKeyHex?: string | undefined;
  publicKeyPem?: string | undefined;
  regulation?: "21 CFR Part 11" | (string & {}) | undefined;
}

export interface CaeElectronicSignature {
  regulation: "21 CFR Part 11" | (string & {});
  signerId: string;
  signerName?: string | undefined;
  signerRole: string;
  meaning: CaeSignatureMeaning;
  organization?: string | undefined;
  timestampIso: string;
  manifestSha256: string;
  signatureSha256: string;
  previousSignatureSha256?: string | undefined;
  algorithm: "sha256" | "ed25519+sha256";
  ed25519SignatureHex?: string | undefined;
  publicKeyHex?: string | undefined;
  publicKeyPem?: string | undefined;
}

export interface CaeSignatureVerificationResult {
  valid: boolean;
  manifestMatch: boolean;
  signatureChainValid: boolean;
  ed25519Valid?: boolean | undefined;
  computedManifestSha256: string;
  computedSignatureSha256: string;
  reason?: string | undefined;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

/**
 * Pure-TypeScript synchronous FIPS 180-4 SHA-256 hex digest.
 * Used when a synchronous export API (such as `exportCaeToCgnsJson`) needs a deterministic hash.
 */
export function sha256HexSync(data: string | Uint8Array): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;

  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return bytesToHex(out);
}

/**
 * Computes a lowercase hex SHA-256 digest using Web Crypto (`crypto.subtle`) when available,
 * falling back to Node `crypto` in environments without Web Crypto.
 */
export async function sha256HexAsync(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    const standalone = new Uint8Array(bytes.byteLength);
    standalone.set(bytes);
    const digest = await subtle.digest("SHA-256", standalone);
    return bytesToHex(new Uint8Array(digest));
  }

  const nodeCryptoSpec = ["node", "crypto"].join(":");
  try {
    const nodeCrypto = (await import(/* @vite-ignore */ nodeCryptoSpec)) as {
      createHash: (alg: string) => {
        update: (buf: Uint8Array) => { digest: (enc: "hex") => string };
      };
    };
    return nodeCrypto.createHash("sha256").update(bytes).digest("hex");
  } catch {
    return sha256HexSync(bytes);
  }
}

/**
 * Hashes a deterministic sequence of typed-array buffers and/or string descriptors into a SHA-256 hex digest.
 */
export async function hashProvenanceChunksAsync(chunks: readonly (ArrayBufferView | string)[]): Promise<string> {
  const encoder = new TextEncoder();
  const byteParts: Uint8Array[] = [];
  let totalBytes = 0;

  for (const chunk of chunks) {
    if (typeof chunk === "string") {
      const encoded = encoder.encode(chunk);
      byteParts.push(encoded);
      totalBytes += encoded.byteLength;
    } else {
      const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      byteParts.push(view);
      totalBytes += view.byteLength;
    }
    // Null byte separator between chunks prevents boundary ambiguity
    totalBytes += 1;
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of byteParts) {
    combined.set(part, offset);
    offset += part.byteLength;
    combined[offset] = 0;
    offset += 1;
  }
  return sha256HexAsync(combined);
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    for (const key of keys) {
      const prop = record[key];
      if (prop !== undefined) {
        out[key] = sortJsonValue(prop);
      }
    }
    return out;
  }
  if (typeof value === "number" && Object.is(value, -0)) {
    return 0;
  }
  return value;
}

/**
 * Produces a deterministic sorted-key canonical JSON string for a `CaeProvenanceManifest`,
 * strictly excluding any attached `signature` field.
 */
export function canonicalizeManifestPayload(manifest: CaeProvenanceManifest): string {
  const { signature: _ignored, ...unsignedManifest } = manifest;
  return JSON.stringify(sortJsonValue(unsignedManifest));
}

function buildSignatureCore(sig: Omit<CaeElectronicSignature, "signatureSha256">): Record<string, unknown> {
  return {
    regulation: sig.regulation,
    signerId: sig.signerId,
    ...(sig.signerName !== undefined ? { signerName: sig.signerName } : {}),
    signerRole: sig.signerRole,
    meaning: sig.meaning,
    ...(sig.organization !== undefined ? { organization: sig.organization } : {}),
    timestampIso: sig.timestampIso,
    manifestSha256: sig.manifestSha256,
    ...(sig.previousSignatureSha256 !== undefined ? { previousSignatureSha256: sig.previousSignatureSha256 } : {}),
    algorithm: sig.algorithm,
    ...(sig.ed25519SignatureHex !== undefined ? { ed25519SignatureHex: sig.ed25519SignatureHex } : {}),
    ...(sig.publicKeyHex !== undefined ? { publicKeyHex: sig.publicKeyHex } : {}),
    ...(sig.publicKeyPem !== undefined ? { publicKeyPem: sig.publicKeyPem } : {}),
  };
}

/**
 * Signs a `CaeProvenanceManifest` using a 21 CFR Part 11-style SHA-256 hash chain and
 * optional Ed25519 signing callback (compatible with `@modelscript/ee`).
 */
export async function signCaeProvenanceManifest(
  manifest: CaeProvenanceManifest,
  signer: CaeSignerIdentity,
  options?: CaeSignProvenanceOptions,
): Promise<CaeElectronicSignature> {
  const signerId = signer.signerId.trim();
  const signerRole = signer.signerRole.trim();
  const meaning = signer.meaning.trim();
  if (!signerId) {
    throw new Error("21 CFR Part 11 sign-off requires a non-empty 'signerId'.");
  }
  if (!signerRole) {
    throw new Error("21 CFR Part 11 sign-off requires a non-empty 'signerRole'.");
  }
  if (!meaning) {
    throw new Error("21 CFR Part 11 sign-off requires a non-empty 'meaning'.");
  }

  const canonicalPayload = canonicalizeManifestPayload(manifest);
  const manifestSha256 = await sha256HexAsync(canonicalPayload);
  const timestampIso = options?.timestampIso ?? new Date().toISOString();
  const regulation = options?.regulation ?? "21 CFR Part 11";

  let ed25519SignatureHex: string | undefined;
  let publicKeyHex = options?.publicKeyHex;
  let publicKeyPem = options?.publicKeyPem;

  const edSigner = options?.ed25519Signer ?? signer.ed25519Signer;
  if (edSigner) {
    const rawSig = await edSigner(manifestSha256, canonicalPayload);
    if (typeof rawSig === "string") {
      ed25519SignatureHex = rawSig.trim().toLowerCase();
    } else if (rawSig instanceof Uint8Array) {
      ed25519SignatureHex = bytesToHex(rawSig);
    } else {
      ed25519SignatureHex = rawSig.signatureHex.trim().toLowerCase();
      if (rawSig.publicKeyHex !== undefined) publicKeyHex = rawSig.publicKeyHex;
      if (rawSig.publicKeyPem !== undefined) publicKeyPem = rawSig.publicKeyPem;
    }
    if (!ed25519SignatureHex) {
      throw new Error("Ed25519 signer returned an empty signature.");
    }
  }

  const core: Omit<CaeElectronicSignature, "signatureSha256"> = {
    regulation,
    signerId,
    ...(signer.signerName !== undefined ? { signerName: signer.signerName } : {}),
    signerRole,
    meaning,
    ...(signer.organization !== undefined ? { organization: signer.organization } : {}),
    timestampIso,
    manifestSha256,
    ...(options?.previousSignatureSha256 !== undefined
      ? { previousSignatureSha256: options.previousSignatureSha256 }
      : {}),
    algorithm: ed25519SignatureHex ? "ed25519+sha256" : "sha256",
    ...(ed25519SignatureHex !== undefined ? { ed25519SignatureHex } : {}),
    ...(publicKeyHex !== undefined ? { publicKeyHex } : {}),
    ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
  };

  const signatureSha256 = await sha256HexAsync(JSON.stringify(sortJsonValue(buildSignatureCore(core))));
  return {
    ...core,
    signatureSha256,
  };
}

/**
 * Verifies a `CaeProvenanceManifest` against a `CaeElectronicSignature` (defaulting to `manifest.signature`),
 * checking both the canonical manifest SHA-256 digest and the Part 11 signature hash chain,
 * plus an optional Ed25519 signature verifier.
 */
export async function verifyCaeProvenanceSignature(
  manifest: CaeProvenanceManifest,
  signature?: CaeElectronicSignature | null,
  ed25519Verifier?: CaeEd25519VerifyFn,
): Promise<CaeSignatureVerificationResult> {
  const canonicalPayload = canonicalizeManifestPayload(manifest);
  const computedManifestSha256 = await sha256HexAsync(canonicalPayload);
  const sig = signature ?? manifest.signature;

  if (!sig) {
    return {
      valid: false,
      manifestMatch: false,
      signatureChainValid: false,
      computedManifestSha256,
      computedSignatureSha256: "",
      reason: "Missing electronic signature.",
    };
  }

  const hasRequiredFields =
    typeof sig.signerId === "string" &&
    sig.signerId.trim().length > 0 &&
    typeof sig.signerRole === "string" &&
    sig.signerRole.trim().length > 0 &&
    typeof sig.meaning === "string" &&
    sig.meaning.trim().length > 0 &&
    typeof sig.timestampIso === "string" &&
    sig.timestampIso.trim().length > 0;

  const manifestMatch = computedManifestSha256 === sig.manifestSha256;

  const core: Omit<CaeElectronicSignature, "signatureSha256"> = {
    regulation: sig.regulation,
    signerId: sig.signerId,
    signerName: sig.signerName,
    signerRole: sig.signerRole,
    meaning: sig.meaning,
    organization: sig.organization,
    timestampIso: sig.timestampIso,
    manifestSha256: sig.manifestSha256,
    previousSignatureSha256: sig.previousSignatureSha256,
    algorithm: sig.algorithm,
    ed25519SignatureHex: sig.ed25519SignatureHex,
    publicKeyHex: sig.publicKeyHex,
    publicKeyPem: sig.publicKeyPem,
  };
  const computedSignatureSha256 = await sha256HexAsync(JSON.stringify(sortJsonValue(buildSignatureCore(core))));
  const signatureChainValid = hasRequiredFields && computedSignatureSha256 === sig.signatureSha256;

  let ed25519Valid: boolean | undefined;
  if (ed25519Verifier) {
    if (!sig.ed25519SignatureHex) {
      ed25519Valid = false;
    } else {
      try {
        ed25519Valid = Boolean(
          await ed25519Verifier({
            digestHex: computedManifestSha256,
            canonicalPayload,
            signatureHex: sig.ed25519SignatureHex,
            publicKeyHex: sig.publicKeyHex,
            publicKeyPem: sig.publicKeyPem,
          }),
        );
      } catch {
        ed25519Valid = false;
      }
    }
  }

  const valid = manifestMatch && signatureChainValid && (ed25519Valid === undefined || ed25519Valid);
  let reason: string | undefined;
  if (!valid) {
    if (!hasRequiredFields) {
      reason = "21 CFR Part 11 signature is missing required metadata (signerId, signerRole, meaning, timestampIso).";
    } else if (!signatureChainValid) {
      reason = "Signature hash-chain mismatch (signature record tampered).";
    } else if (!manifestMatch) {
      reason = `Manifest SHA-256 mismatch (expected ${sig.manifestSha256}, computed ${computedManifestSha256}).`;
    } else if (ed25519Valid === false) {
      reason = sig.ed25519SignatureHex
        ? "Ed25519 cryptographic signature verification failed."
        : "Expected Ed25519 signature but none is attached.";
    }
  }

  return {
    valid,
    manifestMatch,
    signatureChainValid,
    ...(ed25519Valid !== undefined ? { ed25519Valid } : {}),
    computedManifestSha256,
    computedSignatureSha256,
    ...(reason !== undefined ? { reason } : {}),
  };
}
