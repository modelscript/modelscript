// SPDX-License-Identifier: AGPL-3.0-or-later

import * as childProcess from "node:child_process";
import crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { REPO_ROOT } from "../lib/workspaces.js";

const __filename = fileURLToPath(import.meta.url);

export const DISCLAIMER =
  "Automated post-quantum cryptography (PQC) compliance guardrail (NIST FIPS 203/204/205 & CNSA 2.0 readiness) — NOT a formal FIPS 140-3 CMVP validation.";

export const KNOWN_LEGACY_RSA_FILES = [
  "apps/api/src/database/repositories/moderation-safety.ts",
  "apps/api/src/database/repositories/user-lifecycle.ts",
  "apps/api/src/middleware/activitypub.ts",
  "apps/api/src/util/activitypub-crypto.ts",
  "apps/api/src/util/oidc-verifier.ts",
  "apps/api/src/util/public-db-mode.ts",
  "ee/src/auth/ci-workload-auth.ts",
] as const;

export const KNOWN_LEGACY_ED25519_PREFIX_FILES = [
  "apps/api/src/broker/server.ts",
  "apps/api/src/routes/memory/memory-helpers.ts",
  "apps/api/src/routes/models-and-runs/attestation-helpers.ts",
  "apps/api/src/services/federated-diskann.ts",
  "apps/api/src/services/git-sync/federation-signing.ts",
  "apps/api/src/services/git-sync/key-registry.ts",
  "apps/api/src/services/git-sync/proofs.ts",
  "apps/api/src/services/git-sync/sshsig.ts",
  "apps/api/src/util/package-signature.ts",
  "apps/api/src/util/public-db-mode.ts",
  "apps/cli/src/commands/install.ts",
  "apps/cli/src/util/signing.ts",
] as const;

export const KNOWN_LEGACY_WEAK_HASH_FILES = [
  "apps/api/src/routes/publish.ts",
  "apps/api/src/services/local-git-vault.ts",
  "apps/api/src/util/seed-examples.ts",
] as const;

const SOURCE_PREFIXES = ["apps/", "packages/", "languages/", "ee/"];
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts"]);
const SOURCE_EXCLUDE_REGEX = /(\/tests\/|\/__tests__\/|\/fixtures\/|\/testsuite\/|\.(test|spec)\.[cm]?[jt]sx?$)/;

const RSA_PATTERN = /(generateKeyPairSync\(['"]rsa['"]|RSA-SHA256)/;
const NON_AGILE_ED25519_PATTERN = /\b(ED25519_SPKI_PREFIX|PKCS8_ED25519_PREFIX)\b/;
const WEAK_HASH_PATTERN = /createHash\(['"](md5|sha1|sha-1)['"]\)/i;

export interface PqcCheckResult {
  id: string;
  name: string;
  ok: boolean;
  errors: string[];
  warnings: string[];
  details?: Record<string, unknown>;
}

export interface PqcComplianceReport {
  ok: boolean;
  disclaimer: string;
  checks: PqcCheckResult[];
}

function getTrackedFiles(rootDir = REPO_ROOT): string[] {
  const output = childProcess.execFileSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return output
    .split("\0")
    .map((f) => f.trim().replace(/\\/g, "/"))
    .filter(Boolean);
}

function isProductionSourceFile(relPath: string): boolean {
  if (!SOURCE_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return false;
  if (!SOURCE_EXTS.has(path.extname(relPath))) return false;
  if (SOURCE_EXCLUDE_REGEX.test(relPath)) return false;
  return true;
}

function scanTrackedFilesForPattern(
  trackedFiles: readonly string[],
  pattern: RegExp,
  rootDir: string,
): { file: string; line: number; snippet: string }[] {
  const hits: { file: string; line: number; snippet: string }[] = [];
  for (const relPath of trackedFiles) {
    if (!isProductionSourceFile(relPath)) continue;
    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) continue;
    const content = fs.readFileSync(absPath, "utf-8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      if (pattern.test(lineText)) {
        hits.push({ file: relPath, line: i + 1, snippet: lineText.trim().slice(0, 140) });
      }
    }
  }
  return hits;
}

function evaluateAllowlistedPattern(
  id: string,
  name: string,
  trackedFiles: readonly string[],
  pattern: RegExp,
  allowlist: readonly string[],
  errorMessagePrefix: string,
  rootDir: string,
): PqcCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const hits = scanTrackedFilesForPattern(trackedFiles, pattern, rootDir);
  const discoveredFiles = Array.from(new Set(hits.map((h) => h.file))).sort();
  const allowSet = new Set<string>(allowlist);
  const discoveredSet = new Set<string>(discoveredFiles);

  for (const file of discoveredFiles) {
    if (!allowSet.has(file)) {
      errors.push(`${errorMessagePrefix}: '${file}'.`);
    }
  }
  for (const known of allowlist) {
    if (!discoveredSet.has(known)) {
      warnings.push(`Legacy allowlisted file '${known}' no longer matches (${id}); consider pruning allowlist.`);
    }
  }

  return {
    id,
    name,
    ok: errors.length === 0,
    errors,
    warnings,
    details: {
      discoveredFiles,
      hitCount: hits.length,
    },
  };
}

export function checkRuntimePqcSupport(): PqcCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let mlDsaSupported = false;
  let mlKemSupported = false;

  const gen = crypto.generateKeyPairSync as unknown as (type: string) => {
    publicKey: crypto.KeyObject;
    privateKey: crypto.KeyObject;
  };

  try {
    const dsa = gen("ml-dsa-65");
    mlDsaSupported = String(dsa.publicKey.asymmetricKeyType ?? "") === "ml-dsa-65";
  } catch (err) {
    errors.push(`Runtime does not support FIPS 204 ml-dsa-65: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const kem = gen("ml-kem-768");
    mlKemSupported = String(kem.publicKey.asymmetricKeyType ?? "") === "ml-kem-768";
  } catch (err) {
    errors.push(`Runtime does not support FIPS 203 ml-kem-768: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    id: "runtime-pqc",
    name: "Node.js / OpenSSL Native FIPS 203/204 PQC Support",
    ok: errors.length === 0 && mlDsaSupported && mlKemSupported,
    errors,
    warnings,
    details: {
      nodeVersion: process.version,
      opensslVersion: process.versions.openssl,
      mlDsaSupported,
      mlKemSupported,
    },
  };
}

export function checkEePqcReadiness(rootDir = REPO_ROOT): PqcCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const pqcModulePath = path.join(rootDir, "ee/src/crypto/pqc-signing.ts");
  if (!fs.existsSync(pqcModulePath)) {
    errors.push("Missing Enterprise PQC crypto-agility module 'ee/src/crypto/pqc-signing.ts'.");
  }

  const requiredConsumers = [
    "ee/src/license/verifier.ts",
    "ee/src/compliance/dhf-attestation.ts",
    "ee/src/scada/scada-governance.ts",
  ];

  for (const relPath of requiredConsumers) {
    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Missing Enterprise security module '${relPath}'.`);
      continue;
    }
    const content = fs.readFileSync(absPath, "utf-8");
    if (!content.includes("pqc-signing")) {
      errors.push(`Enterprise security module '${relPath}' does not integrate 'pqc-signing' crypto-agility.`);
    }
  }

  return {
    id: "ee-pqc-readiness",
    name: "Enterprise Edition PQC Crypto-Agility Integration",
    ok: errors.length === 0,
    errors,
    warnings,
    details: { requiredConsumers },
  };
}

export function checkTlsPqcPolicy(rootDir = REPO_ROOT): PqcCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const caddyFiles = ["config/Caddyfile", "config/Caddyfile.federated"];

  for (const relPath of caddyFiles) {
    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Missing Caddy TLS configuration '${relPath}'.`);
      continue;
    }
    const content = fs.readFileSync(absPath, "utf-8");
    if (!/protocols\s+tls1\.3/.test(content)) {
      errors.push(
        `Caddy TLS configuration '${relPath}' must enforce 'protocols tls1.3' for X25519MLKEM768 post-quantum hybrid key exchange and downgrade protection.`,
      );
    }
  }

  return {
    id: "tls-pqc-policy",
    name: "TLS 1.3 Post-Quantum Key Exchange Policy (Caddy)",
    ok: errors.length === 0,
    errors,
    warnings,
    details: { caddyFiles },
  };
}

export function checkCorePqcAdoption(rootDir = REPO_ROOT): PqcCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const requiredCoreFiles = [
    "packages/runtime/src/formal/proof_manifest.ts",
    "packages/scada/src/shield/safety-shield.ts",
    "apps/api/src/services/security/factory-provisioning-service.ts",
  ];

  for (const relPath of requiredCoreFiles) {
    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Missing core PQC adoption module '${relPath}'.`);
      continue;
    }
    const content = fs.readFileSync(absPath, "utf-8");
    if (!content.includes("ml-dsa-65") && !content.includes("ml-kem-768")) {
      errors.push(`Core security module '${relPath}' does not reference 'ml-dsa-65' or 'ml-kem-768'.`);
    }
  }

  return {
    id: "core-pqc-adoption",
    name: "Core Runtime / SCADA / API PQC Adoption (ML-DSA-65 / ML-KEM-768)",
    ok: errors.length === 0,
    errors,
    warnings,
    details: { requiredCoreFiles },
  };
}

export function runPqcComplianceAudit(rootDir = REPO_ROOT): PqcComplianceReport {
  const trackedFiles = getTrackedFiles(rootDir);
  const checks: PqcCheckResult[] = [
    checkRuntimePqcSupport(),
    evaluateAllowlistedPattern(
      "rsa-guardrail",
      "RSA Usage Drift Guard (NIST IR 8547 / CNSA 2.0)",
      trackedFiles,
      RSA_PATTERN,
      KNOWN_LEGACY_RSA_FILES,
      "New non-quantum-safe RSA usage detected outside legacy allowlist",
      rootDir,
    ),
    evaluateAllowlistedPattern(
      "non-agile-ed25519-guardrail",
      "Hardcoded Ed25519 DER Prefix Drift Guard",
      trackedFiles,
      NON_AGILE_ED25519_PATTERN,
      KNOWN_LEGACY_ED25519_PREFIX_FILES,
      "New non-agile hardcoded Ed25519 DER prefix detected; use crypto-agile SPKI/PKCS#8 parsing",
      rootDir,
    ),
    checkEePqcReadiness(rootDir),
    checkTlsPqcPolicy(rootDir),
    checkCorePqcAdoption(rootDir),
    evaluateAllowlistedPattern(
      "weak-hash-guardrail",
      "MD5 / SHA-1 Weak Hash Drift Guard",
      trackedFiles,
      WEAK_HASH_PATTERN,
      KNOWN_LEGACY_WEAK_HASH_FILES,
      "New MD5/SHA-1 createHash() usage detected outside legacy allowlist",
      rootDir,
    ),
  ];

  return {
    ok: checks.every((c) => c.ok),
    disclaimer: DISCLAIMER,
    checks,
  };
}

function main(): void {
  const jsonOutput = process.argv.includes("--json");
  const report = runPqcComplianceAudit();

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  console.log("ModelScript Post-Quantum Cryptography (PQC) Compliance Audit");
  console.log(`Disclaimer: ${report.disclaimer}\n`);

  for (const check of report.checks) {
    const badge = check.ok ? "PASS" : "FAIL";
    console.log(`[${badge}] ${check.name}`);
    for (const warning of check.warnings) {
      console.log(`  WARN: ${warning}`);
    }
    for (const err of check.errors) {
      console.error(`  ERROR: ${err}`);
    }
  }

  console.log(report.ok ? "\nAll PQC compliance checks passed." : "\nPQC compliance checks FAILED.");
  process.exit(report.ok ? 0 : 1);
}

if (path.resolve(process.argv[1] || "") === __filename) {
  main();
}
