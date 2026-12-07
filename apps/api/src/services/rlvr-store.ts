// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Durable Hub RLVR persistence store & Ed25519 certificate signer.
 *
 * - `RlvrCertificateSigner`: Signs and verifies RLVR evaluation verdict
 *   certificates using Node's native `node:crypto` Ed25519 primitives.
 *   Loads keypairs from `MODELSCRIPT_RLVR_SIGNING_KEY`, `<storageDir>/signing-key.pem`,
 *   or falls back to an ephemeral in-memory keypair.
 * - `RlvrHubStore`: Atomic JSON persistence under `<storageDir>/rlvr-hub/` for
 *   certified leaderboard entries, signed certificates, and async evaluation jobs.
 */

import type { RlvrDiagnostic } from "@modelscript/ml";
import type { RlvrIsolationTier } from "@modelscript/rlvr-core";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type RlvrSigningAlgorithm = "ed25519" | "ml-dsa-65" | "ml-dsa-87";

export interface RlvrVerificationCertificate {
  certificateId: string;
  verdictSha256: string;
  manifestSha256: string;
  timestampMs: number;
  keyId: string;
  algorithm: "Ed25519";
  signatureBase64: string;
  isolationTierRequested?: RlvrIsolationTier | undefined;
  isolationTierExecuted?: RlvrIsolationTier | undefined;
}

export interface RlvrCertificatePayloadData {
  certificateId: string;
  verdictSha256: string;
  manifestSha256: string;
  envId: string;
  modelId: string;
  seed: number;
  reward: number;
  hardPass: boolean;
  timestampMs: number;
}

export interface RlvrCertificateSignature {
  keyId: string;
  algorithm: "Ed25519";
  signatureBase64: string;
  publicKeyPem: string;
}

export interface RlvrVerifyResult {
  valid: boolean;
  reason?: string | undefined;
}

export interface RlvrLeaderboardEntry {
  envId: string;
  modelId: string;
  seed: number;
  turns: number;
  reward: number;
  hardPass: boolean;
  certified: boolean;
  certificate: RlvrVerificationCertificate;
  timestampMs: number;
}

export interface RlvrStoredCertificate {
  certificate: RlvrVerificationCertificate;
  payload: RlvrCertificatePayloadData;
  publicKeyPem: string;
}

export type RlvrEvalJobStatus = "queued" | "running" | "completed" | "failed";

export type RlvrEvalJobRecord = RlvrEvalJob;

export interface RlvrEvalJobGateSummary {
  gateId: string;
  gate: number;
  kind: string;
  passed: boolean;
  score: number;
  weight: number;
  elapsedMs: number;
  diagnostics: RlvrDiagnostic[];
}

export interface RlvrEvalJobResult {
  passed: boolean;
  hardPass: boolean;
  reward: number;
  failedGate: string | null;
  stlMargin: number | null;
  gates: RlvrEvalJobGateSummary[];
  certificate: RlvrVerificationCertificate;
  isolationTierRequested?: RlvrIsolationTier | undefined;
  isolationTierExecuted?: RlvrIsolationTier | undefined;
}

export interface RlvrEvalJob {
  jobId: string;
  envId: string;
  modelId: string;
  seed: number;
  turns: number;
  status: RlvrEvalJobStatus;
  createdAtMs: number;
  updatedAtMs: number;
  spaceId?: string | null | undefined;
  ownerUserId?: number | null | undefined;
  isolationTier?: RlvrIsolationTier | undefined;
  isolationTierRequested?: RlvrIsolationTier | undefined;
  isolationTierExecuted?: RlvrIsolationTier | undefined;
  startedAtMs?: number | undefined;
  completedAtMs?: number | undefined;
  result?: RlvrEvalJobResult | undefined;
  certificate?: RlvrVerificationCertificate | undefined;
  error?: string | undefined;
}

export interface RlvrCertificateSignerOptions {
  storageDir?: string | undefined;
  signingKeyPem?: string | undefined;
}

export interface RlvrSqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface RlvrSqliteDatabaseLike {
  prepare(sql: string): RlvrSqliteStatementLike;
}

export interface RlvrHubStoreOptions {
  storageDir?: string | undefined;
  database?: RlvrSqliteDatabaseLike | undefined;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function resolveRlvrSigningAlgorithm(): RlvrSigningAlgorithm {
  const raw = (process.env["MSX_RLVR_SIGNING_ALGORITHM"] ?? "").trim().toLowerCase();
  if (raw === "ml-dsa-65" || raw === "ml-dsa-87") {
    return raw;
  }
  return "ed25519";
}

function toSigningAlgorithm(keyType: string | undefined): RlvrSigningAlgorithm | null {
  if (keyType === "ed25519" || keyType === "ml-dsa-65" || keyType === "ml-dsa-87") {
    return keyType;
  }
  return null;
}

function generateRlvrKeyPair(algorithm: RlvrSigningAlgorithm): {
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
} {
  if (algorithm === "ml-dsa-65" || algorithm === "ml-dsa-87") {
    return crypto.generateKeyPairSync(algorithm);
  }
  return crypto.generateKeyPairSync("ed25519");
}

function computeKeyId(publicKeyPem: string, algorithm: RlvrSigningAlgorithm = "ed25519"): string {
  const hash = crypto.createHash("sha256").update(publicKeyPem.trim(), "utf8").digest("hex");
  return `rlvr_${algorithm}_${hash.slice(0, 16)}`;
}

function writeTextAtomic(filePath: string, content: string, mode?: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf-8", ...(mode !== undefined ? { mode } : {}) });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Builds the deterministic canonical JSON payload for signing and verifying
 * RLVR verification certificates.
 */
export function canonicalizeCertificatePayload(data: RlvrCertificatePayloadData): Buffer {
  const canonical = JSON.stringify({
    certificateId: data.certificateId,
    envId: data.envId,
    hardPass: data.hardPass,
    manifestSha256: data.manifestSha256,
    modelId: data.modelId,
    reward: data.reward,
    seed: data.seed,
    timestampMs: data.timestampMs,
    verdictSha256: data.verdictSha256,
  });
  return Buffer.from(canonical, "utf8");
}

/**
 * Ed25519 / ML-DSA certificate signer and verifier for RLVR evaluation verdicts.
 */
export class RlvrCertificateSigner {
  readonly #privateKey: crypto.KeyObject;
  readonly #publicKey: crypto.KeyObject;
  readonly signingAlgorithm: RlvrSigningAlgorithm;
  readonly publicKeyPem: string;
  readonly keyId: string;

  constructor(options: RlvrCertificateSignerOptions = {}) {
    const envPem = (options.signingKeyPem ?? process.env["MODELSCRIPT_RLVR_SIGNING_KEY"] ?? "").trim();
    const signingAlgorithm = resolveRlvrSigningAlgorithm();

    if (envPem.length > 0) {
      const normalizedPem = envPem.replace(/\\n/g, "\n");
      const priv = crypto.createPrivateKey(normalizedPem);
      const alg = toSigningAlgorithm(priv.asymmetricKeyType);
      if (!alg) {
        throw new Error(
          `MODELSCRIPT_RLVR_SIGNING_KEY must be an Ed25519 or ML-DSA key (got '${priv.asymmetricKeyType ?? "unknown"}').`,
        );
      }
      const pub = crypto.createPublicKey(priv);
      this.#privateKey = priv;
      this.#publicKey = pub;
      this.signingAlgorithm = alg;
      this.publicKeyPem = pub.export({ type: "spki", format: "pem" }).toString();
      this.keyId = computeKeyId(this.publicKeyPem, alg);
      return;
    }

    if (options.storageDir) {
      const storageDir = path.resolve(options.storageDir);
      const privPath = path.join(storageDir, "signing-key.pem");
      const pubPath = path.join(storageDir, "signing-pub.pem");
      fs.mkdirSync(storageDir, { recursive: true });

      if (fs.existsSync(privPath)) {
        const pem = fs.readFileSync(privPath, "utf-8");
        const priv = crypto.createPrivateKey(pem);
        const alg = toSigningAlgorithm(priv.asymmetricKeyType);
        if (!alg) {
          throw new Error(`Persisted signing key at '${privPath}' is not Ed25519 or ML-DSA.`);
        }
        const pub = crypto.createPublicKey(priv);
        this.#privateKey = priv;
        this.#publicKey = pub;
        this.signingAlgorithm = alg;
        this.publicKeyPem = pub.export({ type: "spki", format: "pem" }).toString();
        this.keyId = computeKeyId(this.publicKeyPem, alg);
        if (!fs.existsSync(pubPath)) {
          writeTextAtomic(pubPath, this.publicKeyPem);
        }
        return;
      }

      const { privateKey, publicKey } = generateRlvrKeyPair(signingAlgorithm);
      const alg = toSigningAlgorithm(privateKey.asymmetricKeyType) ?? "ed25519";
      const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
      writeTextAtomic(privPath, privPem, 0o600);
      writeTextAtomic(pubPath, pubPem);
      this.#privateKey = privateKey;
      this.#publicKey = publicKey;
      this.signingAlgorithm = alg;
      this.publicKeyPem = pubPem;
      this.keyId = computeKeyId(pubPem, alg);
      return;
    }

    const { privateKey, publicKey } = generateRlvrKeyPair(signingAlgorithm);
    const alg = toSigningAlgorithm(privateKey.asymmetricKeyType) ?? "ed25519";
    this.#privateKey = privateKey;
    this.#publicKey = publicKey;
    this.signingAlgorithm = alg;
    this.publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    this.keyId = computeKeyId(this.publicKeyPem, alg);
  }

  /**
   * Signs canonical verdict metadata with the configured signing key.
   */
  signCertificate(payloadData: RlvrCertificatePayloadData): RlvrCertificateSignature {
    const payload = canonicalizeCertificatePayload(payloadData);
    const sig = crypto.sign(null, payload, this.#privateKey);
    return {
      keyId: this.keyId,
      algorithm: "Ed25519",
      signatureBase64: sig.toString("base64"),
      publicKeyPem: this.publicKeyPem,
    };
  }

  /**
   * Verifies a certificate signature against the supplied payload data.
   */
  verifyCertificateSignature(
    cert: Partial<RlvrVerificationCertificate>,
    payloadData: RlvrCertificatePayloadData,
    publicKeyPem?: string,
  ): RlvrVerifyResult {
    if (!cert || typeof cert !== "object") {
      return { valid: false, reason: "Missing certificate object." };
    }
    if (cert.algorithm !== undefined && cert.algorithm !== "Ed25519") {
      return { valid: false, reason: `Unsupported signature algorithm '${String(cert.algorithm)}'.` };
    }
    if (typeof cert.signatureBase64 !== "string" || cert.signatureBase64.trim().length === 0) {
      return { valid: false, reason: "Missing 'signatureBase64'." };
    }
    if (cert.certificateId !== undefined && cert.certificateId !== payloadData.certificateId) {
      return { valid: false, reason: "Certificate 'certificateId' does not match payload." };
    }
    if (cert.verdictSha256 !== undefined && cert.verdictSha256 !== payloadData.verdictSha256) {
      return { valid: false, reason: "Certificate 'verdictSha256' does not match payload." };
    }
    if (cert.manifestSha256 !== undefined && cert.manifestSha256 !== payloadData.manifestSha256) {
      return { valid: false, reason: "Certificate 'manifestSha256' does not match payload." };
    }
    if (cert.timestampMs !== undefined && cert.timestampMs !== payloadData.timestampMs) {
      return { valid: false, reason: "Certificate 'timestampMs' does not match payload." };
    }

    let verifyKey: crypto.KeyObject;
    let keyAlg: RlvrSigningAlgorithm;
    if (typeof publicKeyPem === "string" && publicKeyPem.trim().length > 0) {
      try {
        verifyKey = crypto.createPublicKey(publicKeyPem);
      } catch {
        return { valid: false, reason: "Invalid publicKeyPem." };
      }
      const detectedAlg = toSigningAlgorithm(verifyKey.asymmetricKeyType);
      if (!detectedAlg) {
        return { valid: false, reason: "Public key is not an Ed25519 or ML-DSA key." };
      }
      keyAlg = detectedAlg;
      const normalizedPem = verifyKey.export({ type: "spki", format: "pem" }).toString();
      const expectedKeyId = computeKeyId(normalizedPem, keyAlg);
      if (cert.keyId !== undefined && cert.keyId !== expectedKeyId) {
        return { valid: false, reason: "Certificate 'keyId' does not match provided publicKeyPem." };
      }
    } else {
      if (cert.keyId !== undefined && cert.keyId !== this.keyId) {
        return { valid: false, reason: "Certificate 'keyId' does not match hub signing key." };
      }
      verifyKey = this.#publicKey;
      keyAlg = this.signingAlgorithm;
    }

    let sigBytes: Buffer;
    try {
      sigBytes = Buffer.from(cert.signatureBase64, "base64");
    } catch {
      return { valid: false, reason: "Malformed base64 signature." };
    }
    if (keyAlg === "ed25519" && sigBytes.length !== 64) {
      return { valid: false, reason: "Invalid Ed25519 signature length." };
    }
    if (sigBytes.length === 0) {
      return { valid: false, reason: `Invalid ${keyAlg} signature length.` };
    }

    try {
      const payload = canonicalizeCertificatePayload(payloadData);
      const ok = crypto.verify(null, payload, verifyKey, sigBytes);
      return ok ? { valid: true } : { valid: false, reason: `${keyAlg} signature verification failed.` };
    } catch {
      return { valid: false, reason: `${keyAlg} signature verification error.` };
    }
  }
}

function makeLeaderboardEntryKey(entry: RlvrLeaderboardEntry): string {
  return `${entry.envId}:${entry.certificate.certificateId}:${entry.timestampMs}`;
}

function sortLeaderboardEntriesLocal(entries: RlvrLeaderboardEntry[]): RlvrLeaderboardEntry[] {
  return [...entries].sort((a, b) => {
    if (a.hardPass !== b.hardPass) return a.hardPass ? -1 : 1;
    if (b.reward !== a.reward) return b.reward - a.reward;
    if (a.turns !== b.turns) return a.turns - b.turns;
    return a.timestampMs - b.timestampMs;
  });
}

function hasRlvrSqliteTables(db: RlvrSqliteDatabaseLike): boolean {
  try {
    const rows = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('rlvr_leaderboard_entries', 'rlvr_certificates', 'rlvr_eval_jobs')`,
      )
      .all() as Array<{ name?: unknown }>;
    const names = new Set(rows.map((r) => String(r?.name ?? "")));
    return names.has("rlvr_leaderboard_entries") && names.has("rlvr_certificates") && names.has("rlvr_eval_jobs");
  } catch {
    return false;
  }
}

function hasExtendedEvalJobColumns(db: RlvrSqliteDatabaseLike): boolean {
  try {
    const cols = db.prepare(`PRAGMA table_info(rlvr_eval_jobs)`).all() as Array<{ name?: unknown }>;
    const names = new Set(cols.map((c) => String(c?.name ?? "")));
    return (
      names.has("space_id") &&
      names.has("owner_user_id") &&
      names.has("isolation_tier") &&
      names.has("certificate_json")
    );
  } catch {
    return false;
  }
}

function normalizeIsolationTier(raw: unknown): RlvrIsolationTier | undefined {
  if (raw === "worker_thread" || raw === "wasi_fuel" || raw === "container_gvisor") {
    return raw;
  }
  return undefined;
}

/**
 * Durable store for RLVR Hub leaderboards, signed certificates, and async evaluation jobs.
 * Persists to SQLite when `database` is provided (with `rlvr_*` tables present), and
 * maintains atomic JSON persistence under `<storageDir>/rlvr-hub/` as fallback/mirror.
 */
export class RlvrHubStore {
  readonly #hubDir: string | null;
  readonly #leaderboardPath: string | null;
  readonly #certificatesPath: string | null;
  readonly #evalJobsPath: string | null;

  readonly #db: RlvrSqliteDatabaseLike | null;
  readonly #hasExtendedEvalJobCols: boolean;
  readonly #stmtInsertCert: RlvrSqliteStatementLike | null;
  readonly #stmtGetCert: RlvrSqliteStatementLike | null;
  readonly #stmtInsertLeaderboard: RlvrSqliteStatementLike | null;
  readonly #stmtGetLeaderboardByEnv: RlvrSqliteStatementLike | null;
  readonly #stmtGetAllLeaderboard: RlvrSqliteStatementLike | null;
  readonly #stmtInsertEvalJob: RlvrSqliteStatementLike | null;
  readonly #stmtUpdateEvalJob: RlvrSqliteStatementLike | null;
  readonly #stmtGetEvalJob: RlvrSqliteStatementLike | null;
  readonly #stmtListEvalJobs: RlvrSqliteStatementLike | null;
  readonly #stmtCountActiveJobsForOwner: RlvrSqliteStatementLike | null;
  readonly #stmtReclaimStaleRunningJobs: RlvrSqliteStatementLike | null;
  readonly #stmtListPendingQueuedJobs: RlvrSqliteStatementLike | null;

  readonly #leaderboard = new Map<string, RlvrLeaderboardEntry[]>();
  readonly #certificates = new Map<string, RlvrStoredCertificate>();
  readonly #evalJobs = new Map<string, RlvrEvalJob>();

  constructor(options: RlvrHubStoreOptions = {}) {
    if (options.database && hasRlvrSqliteTables(options.database)) {
      const db = options.database;
      this.#db = db;
      this.#hasExtendedEvalJobCols = hasExtendedEvalJobColumns(db);
      this.#stmtInsertCert = db.prepare(`
        INSERT INTO rlvr_certificates (
          certificate_id, env_id, model_id, seed, reward, hard_pass,
          certificate_json, payload_json, timestamp_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(certificate_id) DO UPDATE SET
          env_id = excluded.env_id,
          model_id = excluded.model_id,
          seed = excluded.seed,
          reward = excluded.reward,
          hard_pass = excluded.hard_pass,
          certificate_json = excluded.certificate_json,
          payload_json = excluded.payload_json,
          timestamp_ms = excluded.timestamp_ms
      `);
      this.#stmtGetCert = db.prepare(`
        SELECT certificate_json, payload_json
        FROM rlvr_certificates
        WHERE certificate_id = ?
      `);
      this.#stmtInsertLeaderboard = db.prepare(`
        INSERT OR IGNORE INTO rlvr_leaderboard_entries (
          entry_key, env_id, model_id, seed, turns, reward, hard_pass,
          certified, certificate_id, certificate_json, timestamp_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.#stmtGetLeaderboardByEnv = db.prepare(`
        SELECT env_id, model_id, seed, turns, reward, hard_pass, certified, certificate_json, timestamp_ms
        FROM rlvr_leaderboard_entries
        WHERE env_id = ?
        ORDER BY hard_pass DESC, reward DESC, turns ASC, timestamp_ms ASC
      `);
      this.#stmtGetAllLeaderboard = db.prepare(`
        SELECT env_id, model_id, seed, turns, reward, hard_pass, certified, certificate_json, timestamp_ms
        FROM rlvr_leaderboard_entries
        ORDER BY hard_pass DESC, reward DESC, turns ASC, timestamp_ms ASC
      `);
      if (this.#hasExtendedEvalJobCols) {
        this.#stmtInsertEvalJob = db.prepare(`
          INSERT INTO rlvr_eval_jobs (
            job_id, env_id, model_id, seed, status, created_at_ms, updated_at_ms, result_json, error_message,
            space_id, owner_user_id, isolation_tier, certificate_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(job_id) DO UPDATE SET
            status = excluded.status,
            updated_at_ms = excluded.updated_at_ms,
            result_json = excluded.result_json,
            error_message = excluded.error_message,
            space_id = COALESCE(excluded.space_id, rlvr_eval_jobs.space_id),
            owner_user_id = COALESCE(excluded.owner_user_id, rlvr_eval_jobs.owner_user_id),
            isolation_tier = excluded.isolation_tier,
            certificate_json = COALESCE(excluded.certificate_json, rlvr_eval_jobs.certificate_json)
        `);
        this.#stmtUpdateEvalJob = db.prepare(`
          UPDATE rlvr_eval_jobs
          SET status = ?, updated_at_ms = ?, result_json = ?, error_message = ?,
              isolation_tier = COALESCE(?, isolation_tier),
              certificate_json = COALESCE(?, certificate_json)
          WHERE job_id = ?
        `);
        this.#stmtGetEvalJob = db.prepare(`
          SELECT job_id, env_id, model_id, seed, status, created_at_ms, updated_at_ms, result_json, error_message,
                 space_id, owner_user_id, isolation_tier, certificate_json
          FROM rlvr_eval_jobs
          WHERE job_id = ?
        `);
        this.#stmtListEvalJobs = db.prepare(`
          SELECT job_id, env_id, model_id, seed, status, created_at_ms, updated_at_ms, result_json, error_message,
                 space_id, owner_user_id, isolation_tier, certificate_json
          FROM rlvr_eval_jobs
          ORDER BY created_at_ms DESC
        `);
        this.#stmtCountActiveJobsForOwner = db.prepare(`
          SELECT status, COUNT(*) AS cnt
          FROM rlvr_eval_jobs
          WHERE owner_user_id = ? AND status IN ('queued', 'running')
          GROUP BY status
        `);
        this.#stmtListPendingQueuedJobs = db.prepare(`
          SELECT job_id, env_id, model_id, seed, status, created_at_ms, updated_at_ms, result_json, error_message,
                 space_id, owner_user_id, isolation_tier, certificate_json
          FROM rlvr_eval_jobs
          WHERE status = 'queued'
          ORDER BY created_at_ms ASC
          LIMIT ?
        `);
      } else {
        this.#stmtInsertEvalJob = db.prepare(`
          INSERT INTO rlvr_eval_jobs (
            job_id, env_id, model_id, seed, status, created_at_ms, updated_at_ms, result_json, error_message
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(job_id) DO UPDATE SET
            status = excluded.status,
            updated_at_ms = excluded.updated_at_ms,
            result_json = excluded.result_json,
            error_message = excluded.error_message
        `);
        this.#stmtUpdateEvalJob = db.prepare(`
          UPDATE rlvr_eval_jobs
          SET status = ?, updated_at_ms = ?, result_json = ?, error_message = ?
          WHERE job_id = ?
        `);
        this.#stmtGetEvalJob = db.prepare(`
          SELECT job_id, env_id, model_id, seed, status, created_at_ms, updated_at_ms, result_json, error_message
          FROM rlvr_eval_jobs
          WHERE job_id = ?
        `);
        this.#stmtListEvalJobs = db.prepare(`
          SELECT job_id, env_id, model_id, seed, status, created_at_ms, updated_at_ms, result_json, error_message
          FROM rlvr_eval_jobs
          ORDER BY created_at_ms DESC
        `);
        this.#stmtCountActiveJobsForOwner = null;
        this.#stmtListPendingQueuedJobs = db.prepare(`
          SELECT job_id, env_id, model_id, seed, status, created_at_ms, updated_at_ms, result_json, error_message
          FROM rlvr_eval_jobs
          WHERE status = 'queued'
          ORDER BY created_at_ms ASC
          LIMIT ?
        `);
      }
      this.#stmtReclaimStaleRunningJobs = db.prepare(`
        UPDATE rlvr_eval_jobs
        SET status = 'queued', updated_at_ms = ?
        WHERE status = 'running' AND updated_at_ms <= ?
      `);
    } else {
      this.#db = null;
      this.#hasExtendedEvalJobCols = false;
      this.#stmtInsertCert = null;
      this.#stmtGetCert = null;
      this.#stmtInsertLeaderboard = null;
      this.#stmtGetLeaderboardByEnv = null;
      this.#stmtGetAllLeaderboard = null;
      this.#stmtInsertEvalJob = null;
      this.#stmtUpdateEvalJob = null;
      this.#stmtGetEvalJob = null;
      this.#stmtListEvalJobs = null;
      this.#stmtCountActiveJobsForOwner = null;
      this.#stmtReclaimStaleRunningJobs = null;
      this.#stmtListPendingQueuedJobs = null;
    }

    if (options.storageDir) {
      this.#hubDir = path.join(path.resolve(options.storageDir), "rlvr-hub");
      fs.mkdirSync(this.#hubDir, { recursive: true });
      this.#leaderboardPath = path.join(this.#hubDir, "leaderboard.json");
      this.#certificatesPath = path.join(this.#hubDir, "certificates.json");
      this.#evalJobsPath = path.join(this.#hubDir, "eval-jobs.json");
      this.#loadFromDisk();
    } else {
      this.#hubDir = null;
      this.#leaderboardPath = null;
      this.#certificatesPath = null;
      this.#evalJobsPath = null;
    }
  }

  get hubDir(): string | null {
    return this.#hubDir;
  }

  get hasDatabase(): boolean {
    return this.#db !== null;
  }

  #loadFromDisk(): void {
    if (this.#leaderboardPath && fs.existsSync(this.#leaderboardPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.#leaderboardPath, "utf-8")) as unknown;
        const byEnv = isRecord(parsed) && isRecord(parsed["byEnv"]) ? parsed["byEnv"] : parsed;
        if (isRecord(byEnv)) {
          for (const [envId, entries] of Object.entries(byEnv)) {
            if (Array.isArray(entries)) {
              this.#leaderboard.set(envId, entries as RlvrLeaderboardEntry[]);
            }
          }
        }
      } catch {
        // Ignore corrupt leaderboard file on startup
      }
    }

    if (this.#certificatesPath && fs.existsSync(this.#certificatesPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.#certificatesPath, "utf-8")) as unknown;
        const byId = isRecord(parsed) && isRecord(parsed["byId"]) ? parsed["byId"] : parsed;
        if (isRecord(byId)) {
          for (const [certId, record] of Object.entries(byId)) {
            if (isRecord(record) && isRecord(record["certificate"]) && isRecord(record["payload"])) {
              this.#certificates.set(certId, record as unknown as RlvrStoredCertificate);
            }
          }
        }
      } catch {
        // Ignore corrupt certificates file on startup
      }
    }

    if (this.#evalJobsPath && fs.existsSync(this.#evalJobsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.#evalJobsPath, "utf-8")) as unknown;
        const byId = isRecord(parsed) && isRecord(parsed["byId"]) ? parsed["byId"] : parsed;
        if (isRecord(byId)) {
          for (const [jobId, job] of Object.entries(byId)) {
            if (isRecord(job) && typeof job["jobId"] === "string") {
              this.#evalJobs.set(jobId, job as unknown as RlvrEvalJob);
            }
          }
        }
      } catch {
        // Ignore corrupt eval-jobs file on startup
      }
    }
  }

  #persistLeaderboard(): void {
    if (!this.#leaderboardPath) return;
    const byEnv: Record<string, RlvrLeaderboardEntry[]> = {};
    for (const [envId, entries] of this.#leaderboard.entries()) {
      byEnv[envId] = entries;
    }
    writeTextAtomic(this.#leaderboardPath, JSON.stringify({ version: 1, byEnv }, null, 2) + "\n");
  }

  #persistCertificates(): void {
    if (!this.#certificatesPath) return;
    const byId: Record<string, RlvrStoredCertificate> = {};
    for (const [certId, record] of this.#certificates.entries()) {
      byId[certId] = record;
    }
    writeTextAtomic(this.#certificatesPath, JSON.stringify({ version: 1, byId }, null, 2) + "\n");
  }

  #persistEvalJobs(): void {
    if (!this.#evalJobsPath) return;
    const byId: Record<string, RlvrEvalJob> = {};
    for (const [jobId, job] of this.#evalJobs.entries()) {
      byId[jobId] = job;
    }
    writeTextAtomic(this.#evalJobsPath, JSON.stringify({ version: 1, byId }, null, 2) + "\n");
  }

  #parseLeaderboardRow(raw: unknown): RlvrLeaderboardEntry | null {
    if (!isRecord(raw)) return null;
    try {
      const cert = JSON.parse(String(raw["certificate_json"] ?? "{}")) as unknown;
      if (!isRecord(cert) || typeof cert["certificateId"] !== "string") return null;
      return {
        envId: String(raw["env_id"]),
        modelId: String(raw["model_id"]),
        seed: Number(raw["seed"]),
        turns: Number(raw["turns"]),
        reward: Number(raw["reward"]),
        hardPass: Number(raw["hard_pass"]) !== 0,
        certified: Number(raw["certified"]) !== 0,
        certificate: cert as unknown as RlvrVerificationCertificate,
        timestampMs: Number(raw["timestamp_ms"]),
      };
    } catch {
      return null;
    }
  }

  #parseEvalJobRow(raw: unknown): RlvrEvalJob | null {
    if (!isRecord(raw) || typeof raw["job_id"] !== "string") return null;
    const jobId = String(raw["job_id"]);
    const cached = this.#evalJobs.get(jobId);
    let result: RlvrEvalJobResult | undefined;
    if (typeof raw["result_json"] === "string" && raw["result_json"].length > 0) {
      try {
        result = JSON.parse(raw["result_json"]) as RlvrEvalJobResult;
      } catch {
        result = undefined;
      }
    }
    let certificate: RlvrVerificationCertificate | undefined = cached?.certificate;
    if (typeof raw["certificate_json"] === "string" && raw["certificate_json"].length > 0) {
      try {
        certificate = JSON.parse(raw["certificate_json"]) as RlvrVerificationCertificate;
      } catch {
        // Ignore malformed certificate_json
      }
    }
    const errorMessage =
      typeof raw["error_message"] === "string" && raw["error_message"].length > 0 ? raw["error_message"] : undefined;

    const spaceId =
      typeof raw["space_id"] === "string" && raw["space_id"].length > 0 ? raw["space_id"] : (cached?.spaceId ?? null);
    const ownerUserId =
      typeof raw["owner_user_id"] === "number" && Number.isFinite(raw["owner_user_id"])
        ? raw["owner_user_id"]
        : (cached?.ownerUserId ?? null);
    const isolationTier = normalizeIsolationTier(raw["isolation_tier"]) ?? cached?.isolationTier ?? "worker_thread";
    const isolationTierRequested =
      result?.isolationTierRequested ?? certificate?.isolationTierRequested ?? cached?.isolationTierRequested;
    const isolationTierExecuted =
      result?.isolationTierExecuted ?? certificate?.isolationTierExecuted ?? cached?.isolationTierExecuted;

    return {
      jobId,
      envId: String(raw["env_id"]),
      modelId: String(raw["model_id"]),
      seed: Number(raw["seed"]),
      turns: cached?.turns ?? 1,
      status: String(raw["status"]) as RlvrEvalJobStatus,
      createdAtMs: Number(raw["created_at_ms"]),
      updatedAtMs: Number(raw["updated_at_ms"]),
      spaceId,
      ownerUserId,
      isolationTier,
      ...(isolationTierRequested !== undefined ? { isolationTierRequested } : {}),
      ...(isolationTierExecuted !== undefined ? { isolationTierExecuted } : {}),
      ...(cached?.startedAtMs !== undefined ? { startedAtMs: cached.startedAtMs } : {}),
      ...(cached?.completedAtMs !== undefined ? { completedAtMs: cached.completedAtMs } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(certificate !== undefined ? { certificate } : {}),
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    };
  }

  recordCertificate(record: RlvrStoredCertificate): void {
    this.#certificates.set(record.certificate.certificateId, record);
    this.#persistCertificates();
    if (this.#stmtInsertCert) {
      this.#stmtInsertCert.run(
        record.certificate.certificateId,
        record.payload.envId,
        record.payload.modelId,
        record.payload.seed,
        record.payload.reward,
        record.payload.hardPass ? 1 : 0,
        JSON.stringify(record.certificate),
        JSON.stringify(record.payload),
        record.payload.timestampMs,
      );
    }
  }

  getCertificate(certificateId: string): RlvrStoredCertificate | undefined {
    if (this.#stmtGetCert) {
      const row = this.#stmtGetCert.get(certificateId);
      if (isRecord(row)) {
        try {
          const certificate = JSON.parse(String(row["certificate_json"])) as RlvrVerificationCertificate & {
            publicKeyPem?: unknown;
          };
          const payload = JSON.parse(String(row["payload_json"])) as RlvrCertificatePayloadData;
          const cached = this.#certificates.get(certificateId);
          const publicKeyPem =
            typeof certificate.publicKeyPem === "string" && certificate.publicKeyPem.trim().length > 0
              ? certificate.publicKeyPem
              : (cached?.publicKeyPem ?? "");
          return { certificate, payload, publicKeyPem };
        } catch {
          // Fall through to in-memory/JSON cache
        }
      }
    }
    return this.#certificates.get(certificateId);
  }

  recordLeaderboardEntry(entry: RlvrLeaderboardEntry, certRecord?: RlvrStoredCertificate): void {
    const entryKey = makeLeaderboardEntryKey(entry);
    const existing = this.#leaderboard.get(entry.envId) ?? [];
    if (!existing.some((e) => makeLeaderboardEntryKey(e) === entryKey)) {
      existing.push(entry);
      this.#leaderboard.set(entry.envId, existing);
      this.#persistLeaderboard();
    }

    if (this.#stmtInsertLeaderboard) {
      this.#stmtInsertLeaderboard.run(
        entryKey,
        entry.envId,
        entry.modelId,
        entry.seed,
        entry.turns,
        entry.reward,
        entry.hardPass ? 1 : 0,
        entry.certified ? 1 : 0,
        entry.certificate.certificateId,
        JSON.stringify(entry.certificate),
        entry.timestampMs,
      );
    }

    if (certRecord) {
      this.recordCertificate(certRecord);
    }
  }

  getLeaderboard(envId: string, limit?: number): RlvrLeaderboardEntry[] {
    const byKey = new Map<string, RlvrLeaderboardEntry>();
    for (const entry of this.#leaderboard.get(envId) ?? []) {
      byKey.set(makeLeaderboardEntryKey(entry), entry);
    }
    if (this.#stmtGetLeaderboardByEnv) {
      for (const row of this.#stmtGetLeaderboardByEnv.all(envId)) {
        const parsed = this.#parseLeaderboardRow(row);
        if (parsed) {
          byKey.set(makeLeaderboardEntryKey(parsed), parsed);
        }
      }
    }
    const sorted = sortLeaderboardEntriesLocal(Array.from(byKey.values()));
    if (limit !== undefined && limit >= 0) {
      return sorted.slice(0, limit);
    }
    return sorted;
  }

  listAllLeaderboardEntries(): RlvrLeaderboardEntry[] {
    const byKey = new Map<string, RlvrLeaderboardEntry>();
    for (const entries of this.#leaderboard.values()) {
      for (const entry of entries) {
        byKey.set(makeLeaderboardEntryKey(entry), entry);
      }
    }
    if (this.#stmtGetAllLeaderboard) {
      for (const row of this.#stmtGetAllLeaderboard.all()) {
        const parsed = this.#parseLeaderboardRow(row);
        if (parsed) {
          byKey.set(makeLeaderboardEntryKey(parsed), parsed);
        }
      }
    }
    return sortLeaderboardEntriesLocal(Array.from(byKey.values()));
  }

  getLeaderboardCount(envId: string): number {
    return this.getLeaderboard(envId).length;
  }

  enqueueEvalJob(job: RlvrEvalJob): RlvrEvalJob {
    const stored: RlvrEvalJob = {
      ...job,
      spaceId: job.spaceId ?? null,
      ownerUserId: job.ownerUserId ?? null,
      isolationTier: job.isolationTier ?? job.isolationTierRequested ?? "worker_thread",
    };
    this.#evalJobs.set(stored.jobId, stored);
    this.#persistEvalJobs();
    if (this.#stmtInsertEvalJob) {
      const certPayload = stored.certificate ?? stored.result?.certificate;
      if (this.#hasExtendedEvalJobCols) {
        this.#stmtInsertEvalJob.run(
          stored.jobId,
          stored.envId,
          stored.modelId,
          stored.seed,
          stored.status,
          stored.createdAtMs,
          stored.updatedAtMs,
          stored.result !== undefined ? JSON.stringify(stored.result) : null,
          stored.error ?? null,
          stored.spaceId ?? null,
          stored.ownerUserId ?? null,
          stored.isolationTier ?? "worker_thread",
          certPayload !== undefined ? JSON.stringify(certPayload) : null,
        );
      } else {
        this.#stmtInsertEvalJob.run(
          stored.jobId,
          stored.envId,
          stored.modelId,
          stored.seed,
          stored.status,
          stored.createdAtMs,
          stored.updatedAtMs,
          stored.result !== undefined ? JSON.stringify(stored.result) : null,
          stored.error ?? null,
        );
      }
    }
    return stored;
  }

  updateEvalJob(jobId: string, patch: Partial<Omit<RlvrEvalJob, "jobId" | "createdAtMs">>): RlvrEvalJob | undefined {
    const current = this.getEvalJob(jobId);
    if (!current) return undefined;
    const updated: RlvrEvalJob = {
      ...current,
      ...patch,
      updatedAtMs: patch.updatedAtMs ?? Date.now(),
    };
    this.#evalJobs.set(jobId, updated);
    this.#persistEvalJobs();
    if (this.#stmtUpdateEvalJob) {
      const certPayload = updated.certificate ?? updated.result?.certificate;
      if (this.#hasExtendedEvalJobCols) {
        this.#stmtUpdateEvalJob.run(
          updated.status,
          updated.updatedAtMs,
          updated.result !== undefined ? JSON.stringify(updated.result) : null,
          updated.error ?? null,
          updated.isolationTier ?? updated.isolationTierExecuted ?? null,
          certPayload !== undefined ? JSON.stringify(certPayload) : null,
          jobId,
        );
      } else {
        this.#stmtUpdateEvalJob.run(
          updated.status,
          updated.updatedAtMs,
          updated.result !== undefined ? JSON.stringify(updated.result) : null,
          updated.error ?? null,
          jobId,
        );
      }
    }
    return updated;
  }

  getEvalJob(jobId: string): RlvrEvalJob | undefined {
    if (this.#stmtGetEvalJob) {
      const row = this.#stmtGetEvalJob.get(jobId);
      const parsed = this.#parseEvalJobRow(row);
      if (parsed) {
        return parsed;
      }
    }
    return this.#evalJobs.get(jobId);
  }

  listEvalJobs(filter?: {
    envId?: string | undefined;
    spaceId?: string | undefined;
    status?: RlvrEvalJobStatus | undefined;
    limit?: number | undefined;
  }): RlvrEvalJob[] {
    const byId = new Map<string, RlvrEvalJob>();
    for (const job of this.#evalJobs.values()) {
      byId.set(job.jobId, job);
    }
    if (this.#stmtListEvalJobs) {
      for (const row of this.#stmtListEvalJobs.all()) {
        const parsed = this.#parseEvalJobRow(row);
        if (parsed) {
          byId.set(parsed.jobId, parsed);
        }
      }
    }
    let jobs = Array.from(byId.values());
    if (filter?.envId) {
      jobs = jobs.filter((j) => j.envId === filter.envId);
    }
    if (filter?.spaceId) {
      jobs = jobs.filter((j) => j.spaceId === filter.spaceId);
    }
    if (filter?.status) {
      jobs = jobs.filter((j) => j.status === filter.status);
    }
    jobs.sort((a, b) => b.createdAtMs - a.createdAtMs);
    if (filter?.limit !== undefined && filter.limit >= 0) {
      jobs = jobs.slice(0, filter.limit);
    }
    return jobs;
  }

  /**
   * Counts active (`queued` and `running`) evaluation jobs owned by a given user.
   */
  countActiveJobsForOwner(ownerUserId: number): { queued: number; running: number; total: number } {
    let queued = 0;
    let running = 0;
    if (this.#db && this.#stmtCountActiveJobsForOwner) {
      const rows = this.#stmtCountActiveJobsForOwner.all(ownerUserId);
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const status = String(row["status"] ?? "");
        const cnt = Number(row["cnt"] ?? 0);
        if (!Number.isFinite(cnt) || cnt <= 0) continue;
        if (status === "queued") queued += Math.trunc(cnt);
        else if (status === "running") running += Math.trunc(cnt);
      }
      return { queued, running, total: queued + running };
    }
    for (const job of this.#evalJobs.values()) {
      if (job.ownerUserId !== ownerUserId) continue;
      if (job.status === "queued") queued++;
      else if (job.status === "running") running++;
    }
    return { queued, running, total: queued + running };
  }

  /**
   * Resets orphaned `running` evaluation jobs older than `olderThanMs` back to `queued`.
   */
  reclaimStaleRunningJobs(olderThanMs = 0): number {
    const now = Date.now();
    const cutoff = now - olderThanMs;
    let memReclaimed = 0;
    for (const [jobId, job] of this.#evalJobs.entries()) {
      if (job.status === "running" && job.updatedAtMs <= cutoff) {
        this.#evalJobs.set(jobId, {
          ...job,
          status: "queued",
          updatedAtMs: now,
        });
        memReclaimed++;
      }
    }
    if (memReclaimed > 0) {
      this.#persistEvalJobs();
    }
    if (this.#db && this.#stmtReclaimStaleRunningJobs) {
      const info = this.#stmtReclaimStaleRunningJobs.run(now, cutoff) as { changes?: unknown } | undefined;
      const dbChanges = typeof info?.changes === "number" && Number.isFinite(info.changes) ? info.changes : 0;
      return dbChanges > 0 ? dbChanges : memReclaimed;
    }
    return memReclaimed;
  }

  /**
   * Lists pending `queued` evaluation jobs ordered oldest-first by `createdAtMs`.
   */
  listPendingQueuedJobs(limit = 50): RlvrEvalJobRecord[] {
    const safeLimit = Number.isFinite(limit) && limit >= 0 ? Math.trunc(limit) : 50;
    if (safeLimit === 0) return [];
    if (this.#db && this.#stmtListPendingQueuedJobs) {
      const jobs: RlvrEvalJobRecord[] = [];
      for (const row of this.#stmtListPendingQueuedJobs.all(safeLimit)) {
        const parsed = this.#parseEvalJobRow(row);
        if (parsed) {
          jobs.push(parsed);
        }
      }
      return jobs;
    }
    return Array.from(this.#evalJobs.values())
      .filter((job) => job.status === "queued")
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .slice(0, safeLimit);
  }
}
