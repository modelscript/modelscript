// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import { isWeakSecret } from "../middleware/auth-middleware.js";
import { getSharedRedisClient, type MinimalRedisClient } from "../middleware/redis-store.js";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ENCRYPTED_TOTP_PREFIX = "enc:v1:";
const BACKUP_CODE_HMAC_PREFIX = "hmac-v1:";

export function resolveSecretKeyMaterial(): string {
  const dedicatedKey = (process.env["TOTP_ENCRYPTION_KEY"] || process.env["BOT_SECRET_ENCRYPTION_KEY"] || "").trim();
  const jwtFallback = (process.env["JWT_SECRET"] || "").trim();
  const nodeEnv = process.env["NODE_ENV"];
  const isTestEnv = nodeEnv === "test";
  const isExplicitLocalDev =
    nodeEnv === "development" &&
    (process.env["ALLOW_DEV_SEEDING"] === "true" || process.env["ALLOW_INSECURE_DEV_SECRETS"] === "true");

  if (!isTestEnv && !isExplicitLocalDev) {
    if (isWeakSecret(dedicatedKey, 32)) {
      throw new Error(
        "FATAL: TOTP_ENCRYPTION_KEY (or BOT_SECRET_ENCRYPTION_KEY) must be explicitly configured with a strong key (>= 32 chars, non-placeholder) outside test/local-dev mode.",
      );
    }
    return dedicatedKey;
  }

  const configuredMaterial = dedicatedKey || jwtFallback;
  return configuredMaterial || "modelscript-dev-totp-fallback-key";
}

if (
  process.env["NODE_ENV"] !== "test" &&
  !(
    process.env["NODE_ENV"] === "development" &&
    (process.env["ALLOW_DEV_SEEDING"] === "true" || process.env["ALLOW_INSECURE_DEV_SECRETS"] === "true")
  )
) {
  resolveSecretKeyMaterial();
}

function deriveTotpEncryptionKey(): Buffer {
  const rawMaterial = resolveSecretKeyMaterial();
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(rawMaterial, "utf8"),
      Buffer.from("modelscript-totp-salt-v1", "utf8"),
      Buffer.from("totp-secret-aes256gcm", "utf8"),
      32,
    ),
  );
}

function deriveBackupCodeHmacKey(): Buffer {
  const rawMaterial = resolveSecretKeyMaterial();
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(rawMaterial, "utf8"),
      Buffer.from("modelscript-backup-code-salt-v1", "utf8"),
      Buffer.from("backup-code-hmac-sha256", "utf8"),
      32,
    ),
  );
}

/**
 * Encrypts a Base32 TOTP secret at rest using AES-256-GCM (`enc:v1:<iv>:<tag>:<ciphertext>`).
 * Idempotent if the value is already encrypted.
 */
export function encryptTotpSecret(plainSecret: string): string {
  if (!plainSecret || plainSecret.startsWith(ENCRYPTED_TOTP_PREFIX)) {
    return plainSecret;
  }
  const key = deriveTotpEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plainSecret, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENCRYPTED_TOTP_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypts an `enc:v1:...` TOTP secret back to Base32, or returns legacy plaintext secrets unchanged.
 */
export function decryptTotpSecret(storedSecret: string): string {
  if (!storedSecret || !storedSecret.startsWith(ENCRYPTED_TOTP_PREFIX)) {
    return storedSecret;
  }
  const payload = storedSecret.slice(ENCRYPTED_TOTP_PREFIX.length);
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted TOTP secret");
  }
  const [ivHex, tagHex, cipherHex] = parts as [string, string, string];
  const key = deriveTotpEncryptionKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(cipherHex, "hex")), decipher.final()]);
  return decrypted.toString("utf8");
}

export const encryptSecretAtRest = encryptTotpSecret;
export const decryptSecretAtRest = decryptTotpSecret;

export function maskSecretPreview(secret: string | undefined | null): string {
  if (!secret) return "";
  try {
    const plain = decryptSecretAtRest(secret);
    if (!plain) return "";
    if (plain.length <= 6) return "••••••••";
    return `${plain.slice(0, 3)}••••••${plain.slice(-3)}`;
  } catch {
    return "••••••••";
  }
}

/**
 * Encodes a Buffer to an RFC 4648 Base32 string (without padding).
 */
export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";

  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | buffer[i]!;
    bits += 8;

    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

/**
 * Decodes an RFC 4648 Base32 string to a Buffer.
 * Ignores spaces, hyphens, and '=' padding.
 */
export function base32Decode(encoded: string): Buffer {
  const clean = encoded.toUpperCase().replace(/[\s-=_]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < clean.length; i++) {
    const char = clean[i]!;
    const val = BASE32_ALPHABET.indexOf(char);
    if (val === -1) {
      continue;
    }

    value = (value << 5) | val;
    bits += 5;

    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/**
 * Generates a random Base32 TOTP secret key (default 20 bytes = 160 bits).
 */
export function generateTotpSecret(numBytes: number = 20): string {
  const bytes = crypto.randomBytes(numBytes);
  return base32Encode(bytes);
}

/**
 * Generates an otpauth://totp/... URI suitable for scanning in standard authenticator apps.
 */
export function generateTotpUri(options: { accountName: string; issuer?: string | undefined; secret: string }): string {
  const issuer = options.issuer || "ModelScript Network";
  const account = options.accountName;
  const secret = decryptTotpSecret(options.secret);

  const label = encodeURIComponent(issuer) + ":" + encodeURIComponent(account);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });

  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * Computes the 6-digit TOTP code for a given secret and timestamp (RFC 6238).
 */
export function generateTotpCode(secret: string, timestampMs: number = Date.now()): string {
  const plainSecret = decryptTotpSecret(secret);
  const key = base32Decode(plainSecret);
  const timeStep = Math.floor(timestampMs / 1000 / 30);

  // 8-byte big-endian counter
  const timeBuffer = Buffer.alloc(8);
  timeBuffer.writeBigUInt64BE(BigInt(timeStep), 0);

  const hmac = crypto.createHmac("sha1", key).update(timeBuffer).digest();

  // Dynamic truncation
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const otp = binary % 1_000_000;
  return otp.toString().padStart(6, "0");
}

const MAX_REPLAY_ENTRIES = 10_000;
const consumedTotpSteps = new Map<string, number>();

const TOTP_REPLAY_LUA =
  "local prev = tonumber(redis.call('GET', KEYS[1])); if prev and tonumber(ARGV[1]) <= prev then return 0 end; redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]); return 1";

export function clearTotpReplayCache(): void {
  consumedTotpSteps.clear();
}

export interface VerifyTotpOptions {
  windowSteps?: number | undefined;
  timestampMs?: number | undefined;
  preventReplay?: boolean | undefined;
  redisClient?: MinimalRedisClient | undefined;
}

function recordConsumedTotpStep(secretKey: string, matchedStep: number): void {
  if (consumedTotpSteps.size >= MAX_REPLAY_ENTRIES) {
    const oldestKey = consumedTotpSteps.keys().next().value;
    if (oldestKey !== undefined) {
      consumedTotpSteps.delete(oldestKey);
    }
  }
  consumedTotpSteps.set(secretKey, matchedStep);
}

function findMatchedTotpStep(
  secret: string,
  inputCode: string,
  windowSteps: number,
  effectiveTimestampMs: number,
): { matchedStep: number; secretKey: string } | null {
  if (!secret || !inputCode) return null;
  let plainSecret: string;
  try {
    plainSecret = decryptTotpSecret(secret);
  } catch {
    return null;
  }
  const cleanCode = inputCode.replace(/\s+/g, "").trim();
  if (cleanCode.length !== 6 || !/^\d{6}$/.test(cleanCode)) {
    return null;
  }

  const inputBuf = Buffer.from(cleanCode, "utf8");
  for (let step = -windowSteps; step <= windowSteps; step++) {
    const candidateTime = effectiveTimestampMs + step * 30_000;
    const expected = generateTotpCode(plainSecret, candidateTime);
    const expectedBuf = Buffer.from(expected, "utf8");

    if (expectedBuf.length === inputBuf.length && crypto.timingSafeEqual(expectedBuf, inputBuf)) {
      const matchedStep = Math.floor(candidateTime / 1000 / 30);
      const secretKey = crypto.createHash("sha256").update(plainSecret).digest("hex");
      return { matchedStep, secretKey };
    }
  }

  return null;
}

/**
 * Verifies a 6-digit TOTP code against a secret with clock drift tolerance.
 * Window = 1 means checking [current - 30s, current, current + 30s].
 */
export function verifyTotpCode(
  secret: string,
  inputCode: string,
  windowStepsOrOptions: number | VerifyTotpOptions = 1,
  timestampMs: number = Date.now(),
  options?: { preventReplay?: boolean | undefined },
): boolean {
  const windowSteps =
    typeof windowStepsOrOptions === "number" ? windowStepsOrOptions : (windowStepsOrOptions.windowSteps ?? 1);
  const effectiveTimestampMs =
    typeof windowStepsOrOptions === "object" && windowStepsOrOptions.timestampMs !== undefined
      ? windowStepsOrOptions.timestampMs
      : timestampMs;
  const preventReplay =
    typeof windowStepsOrOptions === "object"
      ? Boolean(windowStepsOrOptions.preventReplay)
      : Boolean(options?.preventReplay);

  const match = findMatchedTotpStep(secret, inputCode, windowSteps, effectiveTimestampMs);
  if (!match) return false;

  if (preventReplay) {
    const lastStep = consumedTotpSteps.get(match.secretKey);
    if (lastStep !== undefined && match.matchedStep <= lastStep) {
      return false;
    }
  }
  recordConsumedTotpStep(match.secretKey, match.matchedStep);
  return true;
}

/**
 * Async TOTP verification that shares consumed time-steps across API replicas via Redis
 * when `REDIS_URL` (or an explicit `redisClient`) is configured, falling back gracefully
 * to the local bounded `consumedTotpSteps` Map if Redis is unavailable.
 */
export async function verifyTotpCodeAsync(
  secret: string,
  inputCode: string,
  windowStepsOrOptions: number | VerifyTotpOptions = 1,
  timestampMs: number = Date.now(),
  options?: { preventReplay?: boolean | undefined; redisClient?: MinimalRedisClient | undefined },
): Promise<boolean> {
  const windowSteps =
    typeof windowStepsOrOptions === "number" ? windowStepsOrOptions : (windowStepsOrOptions.windowSteps ?? 1);
  const effectiveTimestampMs =
    typeof windowStepsOrOptions === "object" && windowStepsOrOptions.timestampMs !== undefined
      ? windowStepsOrOptions.timestampMs
      : timestampMs;
  const preventReplay =
    typeof windowStepsOrOptions === "object"
      ? Boolean(windowStepsOrOptions.preventReplay)
      : Boolean(options?.preventReplay);
  const explicitRedisClient =
    typeof windowStepsOrOptions === "object" ? windowStepsOrOptions.redisClient : options?.redisClient;

  const match = findMatchedTotpStep(secret, inputCode, windowSteps, effectiveTimestampMs);
  if (!match) return false;

  if (preventReplay) {
    const lastStep = consumedTotpSteps.get(match.secretKey);
    if (lastStep !== undefined && match.matchedStep <= lastStep) {
      return false;
    }

    const redisClient = explicitRedisClient ?? getSharedRedisClient();
    if (redisClient) {
      try {
        const ttlMs = Math.max(60_000, (windowSteps + 2) * 30_000);
        const res = await redisClient.sendCommand([
          "EVAL",
          TOTP_REPLAY_LUA,
          "1",
          `totp:replay:${match.secretKey}`,
          String(match.matchedStep),
          String(ttlMs),
        ]);
        if (Number(res) === 0) {
          recordConsumedTotpStep(match.secretKey, match.matchedStep);
          return false;
        }
      } catch {
        // Fall back to local process replay cache if Redis is unavailable
      }
    }
  }

  recordConsumedTotpStep(match.secretKey, match.matchedStep);
  return true;
}

/**
 * Computes the keyed HMAC-SHA256 digest of a backup recovery code for secure database storage.
 */
export function hashBackupCode(code: string): string {
  const normalized = code.replace(/[\s-]/g, "").toUpperCase();
  const key = deriveBackupCodeHmacKey();
  const digest = crypto.createHmac("sha256", key).update(normalized).digest("hex");
  return `${BACKUP_CODE_HMAC_PREFIX}${digest}`;
}

/**
 * Generates an array of single-use emergency backup recovery codes (10 codes formatted as XXXX-XXXX-XXXX-XXXX, 64 bits entropy).
 */
export function generateBackupCodes(count: number = 10): {
  plainCodes: string[];
  hashedCodes: string[];
} {
  const plainCodes: string[] = [];
  const hashedCodes: string[] = [];

  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(8).toString("hex").toUpperCase(); // 16 characters = 8 bytes (64 bits)
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
    plainCodes.push(formatted);
    hashedCodes.push(hashBackupCode(formatted));
  }

  return { plainCodes, hashedCodes };
}

/**
 * Validates a backup recovery code against a stored list of hashed codes (HMAC-SHA256, with legacy SHA-256 fallback).
 * If valid, returns the matched hash and remaining code hashes so the consumed code can be removed.
 */
export function verifyAndConsumeBackupCode(
  inputCode: string,
  storedHashedCodes: string[],
): { valid: boolean; matchedHash?: string | undefined; remainingHashes: string[] } {
  if (!inputCode || !Array.isArray(storedHashedCodes) || storedHashedCodes.length === 0) {
    return { valid: false, remainingHashes: storedHashedCodes || [] };
  }

  const normalized = inputCode.replace(/[\s-]/g, "").toUpperCase();
  const hmacHashBuf = Buffer.from(hashBackupCode(normalized), "utf8");
  const legacyHashBuf = Buffer.from(crypto.createHash("sha256").update(normalized).digest("hex"), "utf8");

  let matchIndex = -1;
  for (let i = 0; i < storedHashedCodes.length; i++) {
    const candidate = storedHashedCodes[i]!;
    const expectedBuf = candidate.startsWith(BACKUP_CODE_HMAC_PREFIX) ? hmacHashBuf : legacyHashBuf;
    const candidateBuf = Buffer.from(candidate, "utf8");
    if (candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      matchIndex = i;
      break;
    }
  }

  if (matchIndex === -1) {
    return { valid: false, remainingHashes: storedHashedCodes };
  }

  const matchedHash = storedHashedCodes[matchIndex]!;
  const remainingHashes = storedHashedCodes.filter((_, idx) => idx !== matchIndex);
  return { valid: true, matchedHash, remainingHashes };
}
