// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import crypto from "node:crypto";

export type SingleSigningAlgorithm = "ed25519" | "ml-dsa-44" | "ml-dsa-65" | "ml-dsa-87";

export type HybridSigningAlgorithm = "ed25519+ml-dsa-65" | "ed25519+ml-dsa-87";

export type SigningAlgorithm = SingleSigningAlgorithm | HybridSigningAlgorithm;

export type PqcHashAlgorithm = "sha256" | "sha384" | "sha512";

export interface SigningKeyPairPem {
  algorithm: SingleSigningAlgorithm;
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface HybridSigningKeyPairPem {
  algorithm: HybridSigningAlgorithm;
  classical: SigningKeyPairPem;
  pqc: SigningKeyPairPem;
}

const SINGLE_SIGNING_ALGORITHMS: ReadonlySet<string> = new Set<SingleSigningAlgorithm>([
  "ed25519",
  "ml-dsa-44",
  "ml-dsa-65",
  "ml-dsa-87",
]);

const QUANTUM_SAFE_ALGORITHMS: ReadonlySet<string> = new Set<SigningAlgorithm>([
  "ml-dsa-44",
  "ml-dsa-65",
  "ml-dsa-87",
  "ed25519+ml-dsa-65",
  "ed25519+ml-dsa-87",
]);

let cachedPqcSupported: boolean | null = null;

/**
 * Checks whether the current Node.js / OpenSSL runtime natively supports FIPS 204 ML-DSA.
 */
export function isPqcSupported(): boolean {
  if (cachedPqcSupported !== null) {
    return cachedPqcSupported;
  }
  try {
    const gen = crypto.generateKeyPairSync as unknown as (type: string) => {
      publicKey: crypto.KeyObject;
      privateKey: crypto.KeyObject;
    };
    const kp = gen("ml-dsa-65");
    cachedPqcSupported = String(kp.publicKey.asymmetricKeyType ?? "") === "ml-dsa-65";
  } catch {
    cachedPqcSupported = false;
  }
  return cachedPqcSupported;
}

/**
 * Returns true if the given algorithm identifier provides post-quantum signature security.
 */
export function isQuantumSafeAlgorithm(alg: string | undefined): boolean {
  if (!alg) return false;
  return QUANTUM_SAFE_ALGORITHMS.has(alg.toLowerCase());
}

/**
 * Inspects a PEM-encoded SPKI public key and returns its signing algorithm.
 */
export function detectPublicKeyAlgorithm(publicKeyPem: string): SingleSigningAlgorithm | "unknown" {
  try {
    const keyObj = crypto.createPublicKey(publicKeyPem);
    const keyType = String(keyObj.asymmetricKeyType ?? "").toLowerCase();
    if (SINGLE_SIGNING_ALGORITHMS.has(keyType)) {
      return keyType as SingleSigningAlgorithm;
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Inspects a PEM-encoded PKCS#8 private key and returns its signing algorithm.
 */
export function detectPrivateKeyAlgorithm(privateKeyPem: string): SingleSigningAlgorithm | "unknown" {
  try {
    const keyObj = crypto.createPrivateKey(privateKeyPem);
    const keyType = String(keyObj.asymmetricKeyType ?? "").toLowerCase();
    if (SINGLE_SIGNING_ALGORITHMS.has(keyType)) {
      return keyType as SingleSigningAlgorithm;
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Generates a PEM-encoded SPKI/PKCS#8 signing keypair for Ed25519 or FIPS 204 ML-DSA.
 */
export function generateSigningKeyPair(algorithm: SingleSigningAlgorithm = "ml-dsa-65"): SigningKeyPairPem {
  const gen = crypto.generateKeyPairSync as unknown as (type: string) => {
    publicKey: crypto.KeyObject;
    privateKey: crypto.KeyObject;
  };
  const { publicKey, privateKey } = gen(algorithm);
  return {
    algorithm,
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

/**
 * Generates a paired classical (Ed25519) + post-quantum (ML-DSA) hybrid signing keypair.
 */
export function generateHybridSigningKeyPair(
  algorithm: HybridSigningAlgorithm = "ed25519+ml-dsa-65",
): HybridSigningKeyPairPem {
  const pqcAlg: SingleSigningAlgorithm = algorithm === "ed25519+ml-dsa-87" ? "ml-dsa-87" : "ml-dsa-65";
  return {
    algorithm,
    classical: generateSigningKeyPair("ed25519"),
    pqc: generateSigningKeyPair(pqcAlg),
  };
}

/**
 * Signs raw payload bytes using an Ed25519 or ML-DSA private key in PEM format.
 */
export function signBytes(payload: Buffer, privateKeyPem: string): Buffer {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  return crypto.sign(null, payload, privKey);
}

/**
 * Verifies a signature over raw payload bytes using an Ed25519 or ML-DSA public key in PEM format.
 */
export function verifyBytes(payload: Buffer, publicKeyPem: string, signature: Buffer): boolean {
  try {
    if (signature.length === 0) return false;
    const pubKey = crypto.createPublicKey(publicKeyPem);
    return crypto.verify(null, payload, pubKey, signature);
  } catch {
    return false;
  }
}

/**
 * Produces both classical (Ed25519) and post-quantum (ML-DSA) signatures over the same payload.
 */
export function signHybridBytes(
  payload: Buffer,
  keys: { classicalPrivateKeyPem: string; pqcPrivateKeyPem: string },
): { classicalSignature: Buffer; pqcSignature: Buffer } {
  return {
    classicalSignature: signBytes(payload, keys.classicalPrivateKeyPem),
    pqcSignature: signBytes(payload, keys.pqcPrivateKeyPem),
  };
}

/**
 * Verifies a hybrid signature pair, requiring both classical and post-quantum signatures to succeed.
 */
export function verifyHybridBytes(
  payload: Buffer,
  keys: { classicalPublicKeyPem: string; pqcPublicKeyPem: string },
  sigs: { classicalSignature: Buffer; pqcSignature: Buffer },
): boolean {
  const classicalOk = verifyBytes(payload, keys.classicalPublicKeyPem, sigs.classicalSignature);
  if (!classicalOk) return false;
  return verifyBytes(payload, keys.pqcPublicKeyPem, sigs.pqcSignature);
}
