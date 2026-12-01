// SPDX-License-Identifier: AGPL-3.0-or-later

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { REPO_ROOT } from "../lib/workspaces.js";

const __filename = fileURLToPath(import.meta.url);

export const DISCLAIMER =
  "Automated engineering compliance guardrail only — NOT legal advice and NOT a formal BIS CCATS / EAR99 / ECCN determination.";

export const KNOWN_CONFIDENTIALITY_CRYPTO_FILES = [
  "apps/api/src/util/totp.ts",
  "apps/api/src/services/security/factory-provisioning-service.ts",
] as const;

const DISALLOWED_CONFIDENTIALITY_PACKAGES = new Set([
  "libsodium",
  "libsodium-wrappers",
  "sodium-native",
  "tweetnacl",
  "node-forge",
  "crypto-js",
  "@noble/ciphers",
  "openpgp",
  "aes-js",
  "sjcl",
]);

const SOURCE_PREFIXES = ["apps/", "packages/", "languages/", "ee/"];
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts"]);
const SOURCE_EXCLUDE_REGEX = /(\/tests\/|\/__tests__\/|\/fixtures\/|\/testsuite\/|\.(test|spec)\.[cm]?[jt]sx?$)/;

const CONFIDENTIALITY_API_REGEX =
  /\b(createCipheriv|createDecipheriv|createCipher|createDecipher|publicEncrypt|privateDecrypt)\s*\(|subtle\.(encrypt|decrypt|wrapKey|unwrapKey)\s*\(/;

const MARKING_SCAN_PREFIXES = ["languages/", "data/", "testsuite/", "packages/", "apps/", "ee/"];
const MARKING_EXCLUSIONS = new Set([
  "apps/api/src/util/compliance.ts",
  "ee/src/compliance/export-control.ts",
  "apps/api/src/routes/admin/settings-and-system.ts",
  "scripts/lint/audit-export-compliance.ts",
]);
const BINARY_EXTS = new Set([
  ".wasm",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".pdf",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".ico",
  ".svg",
  ".map",
  ".bin",
  ".dat",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".a",
  ".o",
  ".node",
  ".sqlite",
  ".db",
  ".parquet",
  ".arrow",
]);
const MAX_TEXT_SCAN_BYTES = 2 * 1024 * 1024;

const RESTRICTED_MARKING_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: "EXPORT CONTROLLED", pattern: /\bEXPORT\s+CONTROLLED\b/i },
  { label: "ITAR CONTROLLED", pattern: /\bITAR\s+CONTROLLED\b/i },
  { label: "USML Category", pattern: /\bUSML\s+Category\b/i },
  { label: "Distribution Statement B-F", pattern: /\bDistribution\s+Statement\s+[B-F]\b/i },
  { label: "NOFORN", pattern: /\bNOFORN\b/ },
  { label: "CUI//SP-EXPT", pattern: /\bCUI\/\/SP-EXPT\b/i },
];

const CORE_OFAC_CODES = ["CU", "IR", "KP", "SY", "UA-43", "UA-14", "UA-09"] as const;

export interface CheckResult {
  id: string;
  name: string;
  ok: boolean;
  errors: string[];
  warnings: string[];
  details?: Record<string, unknown>;
}

export interface ExportComplianceReport {
  ok: boolean;
  disclaimer: string;
  checks: CheckResult[];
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

function findMatchingLines(content: string, regex: RegExp): { line: number; text: string }[] {
  const matches: { line: number; text: string }[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    if (regex.test(lineText)) {
      matches.push({ line: i + 1, text: lineText.trim() });
    }
  }
  return matches;
}

export function checkConfidentialityCrypto(trackedFiles: readonly string[], rootDir = REPO_ROOT): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const discoveredFiles: string[] = [];
  const discoveredMatches: { file: string; line: number; snippet: string }[] = [];

  for (const relPath of trackedFiles) {
    if (!SOURCE_PREFIXES.some((prefix) => relPath.startsWith(prefix))) continue;
    const ext = path.extname(relPath);
    if (!SOURCE_EXTS.has(ext)) continue;
    if (SOURCE_EXCLUDE_REGEX.test(relPath)) continue;

    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) continue;
    const content = fs.readFileSync(absPath, "utf-8");
    const lineMatches = findMatchingLines(content, CONFIDENTIALITY_API_REGEX);
    if (lineMatches.length > 0) {
      discoveredFiles.push(relPath);
      for (const m of lineMatches) {
        discoveredMatches.push({
          file: relPath,
          line: m.line,
          snippet: m.text.slice(0, 140),
        });
      }
    }
  }

  const knownSet = new Set<string>(KNOWN_CONFIDENTIALITY_CRYPTO_FILES);
  const discoveredSet = new Set<string>(discoveredFiles);

  for (const file of discoveredFiles) {
    if (!knownSet.has(file)) {
      errors.push(
        `Unregistered confidentiality encryption usage in '${file}'. Review export-control impact and update KNOWN_CONFIDENTIALITY_CRYPTO_FILES if intentional.`,
      );
    }
  }

  for (const knownFile of KNOWN_CONFIDENTIALITY_CRYPTO_FILES) {
    if (!discoveredSet.has(knownFile)) {
      warnings.push(
        `Allowlisted confidentiality crypto file '${knownFile}' no longer matches confidentiality APIs; consider pruning KNOWN_CONFIDENTIALITY_CRYPTO_FILES.`,
      );
    }
  }

  const packageJsonPattern = /^(package\.json|(apps|packages|languages)\/[^/]+\/package\.json|ee\/package\.json)$/;
  const foundDisallowedDeps: { manifest: string; section: string; pkg: string }[] = [];

  for (const relPath of trackedFiles) {
    if (!packageJsonPattern.test(relPath)) continue;
    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(absPath, "utf-8")) as Record<string, unknown>;
      for (const section of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
        const deps = parsed[section];
        if (!deps || typeof deps !== "object") continue;
        for (const depName of Object.keys(deps as Record<string, unknown>)) {
          if (DISALLOWED_CONFIDENTIALITY_PACKAGES.has(depName)) {
            foundDisallowedDeps.push({ manifest: relPath, section, pkg: depName });
            errors.push(
              `Unregistered third-party confidentiality crypto dependency '${depName}' in '${relPath}' (${section}). Review export-control impact before adding.`,
            );
          }
        }
      }
    } catch (err) {
      errors.push(`Failed to parse '${relPath}': ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    id: "confidentiality-crypto",
    name: "Confidentiality Cryptography Inventory & Drift Guard",
    ok: errors.length === 0,
    errors,
    warnings,
    details: {
      knownFiles: [...KNOWN_CONFIDENTIALITY_CRYPTO_FILES],
      discoveredFiles,
      matches: discoveredMatches,
      disallowedDependencies: foundDisallowedDeps,
    },
  };
}

export function checkRestrictedMarkings(trackedFiles: readonly string[], rootDir = REPO_ROOT): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let scannedCount = 0;

  for (const relPath of trackedFiles) {
    if (!MARKING_SCAN_PREFIXES.some((prefix) => relPath.startsWith(prefix))) continue;
    if (MARKING_EXCLUSIONS.has(relPath)) continue;
    if (/(\.|\/)(test|spec)\./.test(relPath) || /\/tests\//.test(relPath)) continue;

    const ext = path.extname(relPath).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;

    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) continue;
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_TEXT_SCAN_BYTES) continue;

    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) continue;

    scannedCount++;
    const content = buf.toString("utf-8");
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      for (const { label, pattern } of RESTRICTED_MARKING_PATTERNS) {
        if (pattern.test(lineText)) {
          errors.push(
            `Restricted marking (${label}) detected at ${relPath}:${i + 1}: ${lineText.trim().slice(0, 140)}`,
          );
        }
      }
    }
  }

  return {
    id: "restricted-markings",
    name: "Restricted Technical Data & Export-Control Marking Scan",
    ok: errors.length === 0,
    errors,
    warnings,
    details: { scannedFiles: scannedCount },
  };
}

export function checkCeEeIsolationAndKeys(trackedFiles: readonly string[], rootDir = REPO_ROOT): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const trackedPrivateKeys: string[] = [];
  for (const relPath of trackedFiles) {
    if (/(\/tests\/|\/testsuite\/)/.test(relPath)) continue;
    const base = path.posix.basename(relPath);
    const isKeyFile =
      relPath.startsWith(".keys/") ||
      relPath.includes("/.keys/") ||
      relPath.endsWith(".pem") ||
      relPath.endsWith(".key") ||
      base === "id_rsa" ||
      base === "id_ed25519";
    if (isKeyFile) {
      trackedPrivateKeys.push(relPath);
      errors.push(`Tracked private key or credential material found in Git: '${relPath}'.`);
    }
  }

  const eePkgPath = path.join(rootDir, "ee/package.json");
  if (!fs.existsSync(eePkgPath)) {
    errors.push("Missing 'ee/package.json'.");
  } else {
    try {
      const eePkg = JSON.parse(fs.readFileSync(eePkgPath, "utf-8")) as {
        private?: unknown;
        license?: unknown;
      };
      if (eePkg.private !== true) {
        errors.push(`'ee/package.json' must set "private": true (found: ${JSON.stringify(eePkg.private)}).`);
      }
      if (eePkg.license !== "LicenseRef-ModelScript-Enterprise") {
        errors.push(
          `'ee/package.json' must set "license": "LicenseRef-ModelScript-Enterprise" (found: ${JSON.stringify(eePkg.license)}).`,
        );
      }
    } catch (err) {
      errors.push(`Failed to parse 'ee/package.json': ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const dockerfilePath = path.join(rootDir, "Dockerfile");
  if (!fs.existsSync(dockerfilePath)) {
    errors.push("Missing 'Dockerfile' at repository root.");
  } else {
    const dockerfile = fs.readFileSync(dockerfilePath, "utf-8");
    if (!dockerfile.includes("MSX_EDITION=ce")) {
      errors.push("'Dockerfile' must define an explicit MSX_EDITION=ce open-core build target.");
    }
    if (!dockerfile.includes("MSX_EDITION=ee")) {
      errors.push("'Dockerfile' must define an explicit MSX_EDITION=ee enterprise build target.");
    }
  }

  return {
    id: "ce-ee-isolation-keys",
    name: "CE / EE Isolation & Private Key Hygiene",
    ok: errors.length === 0,
    errors,
    warnings,
    details: { trackedPrivateKeys },
  };
}

export function checkSanctionsAndDocs(rootDir = REPO_ROOT): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const sanctionsFiles = ["apps/api/src/util/compliance.ts", "ee/src/compliance/export-control.ts"];
  for (const relPath of sanctionsFiles) {
    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Missing runtime sanctions enforcement module '${relPath}'.`);
      continue;
    }
    const content = fs.readFileSync(absPath, "utf-8");
    for (const code of CORE_OFAC_CODES) {
      if (!content.includes(`"${code}"`)) {
        errors.push(`Sanctions module '${relPath}' is missing required embargoed code "${code}".`);
      }
    }
  }

  return {
    id: "sanctions-guard",
    name: "Hosted Service Sanctions Guard",
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

export function runExportComplianceAudit(rootDir = REPO_ROOT): ExportComplianceReport {
  const trackedFiles = getTrackedFiles(rootDir);
  const checks = [
    checkConfidentialityCrypto(trackedFiles, rootDir),
    checkRestrictedMarkings(trackedFiles, rootDir),
    checkCeEeIsolationAndKeys(trackedFiles, rootDir),
    checkSanctionsAndDocs(rootDir),
  ];
  return {
    ok: checks.every((c) => c.ok),
    disclaimer: DISCLAIMER,
    checks,
  };
}

function main(): void {
  const jsonOutput = process.argv.includes("--json");
  const report = runExportComplianceAudit();

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  console.log("ModelScript Export Compliance Guardrail Audit");
  console.log(`Disclaimer: ${report.disclaimer}\n`);

  for (const check of report.checks) {
    const badge = check.ok ? "PASS" : "FAIL";
    console.log(`[${badge}] ${check.name}`);
    if (check.id === "confidentiality-crypto" && check.details) {
      const discovered = (check.details["discoveredFiles"] as string[] | undefined) ?? [];
      console.log(
        `       Known confidentiality-crypto files (${discovered.length}): ${discovered.join(", ") || "none"}`,
      );
    }
    if (check.id === "restricted-markings" && check.details) {
      const scanned = check.details["scannedFiles"] as number | undefined;
      console.log(`       Scanned ${scanned ?? 0} tracked text/source/data files`);
    }
    for (const warning of check.warnings) {
      console.log(`  WARN: ${warning}`);
    }
    for (const err of check.errors) {
      console.error(`  ERROR: ${err}`);
    }
  }

  console.log(
    report.ok ? "\nAll export-compliance guardrail checks passed." : "\nExport-compliance guardrail checks FAILED.",
  );
  process.exit(report.ok ? 0 : 1);
}

if (path.resolve(process.argv[1] || "") === __filename) {
  main();
}
