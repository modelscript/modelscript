#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Verifies RLVR packaging, container hardening, and cluster launch scripts.
 * Emits a structured JSON summary and exits 0 only when all checks pass.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");

function readText(relPath) {
  const fullPath = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing required file: ${relPath}`);
  }
  return fs.readFileSync(fullPath, "utf-8");
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function checkPyproject() {
  const relPath = "packages/rlvr-py/pyproject.toml";
  const text = readText(relPath);
  const errors = [];

  const nameMatch = text.match(/^\s*name\s*=\s*"([^"]+)"/m);
  const name = nameMatch ? nameMatch[1] : null;
  if (name !== "modelscript-rlvr") {
    errors.push(`Expected name="modelscript-rlvr", got ${JSON.stringify(name)}`);
  }

  const reqPyMatch = text.match(/^\s*requires-python\s*=\s*"([^"]+)"/m);
  const requiresPython = reqPyMatch ? reqPyMatch[1] : null;
  if (!requiresPython) {
    errors.push("Missing requires-python");
  }

  const optionalExtras = {};
  for (const extra of ["gym", "wasm", "dev"]) {
    const present = new RegExp(`^\\s*${extra}\\s*=\\s*\\[`, "m").test(text);
    optionalExtras[extra] = present;
    if (!present) {
      errors.push(`Missing [project.optional-dependencies] extra '${extra}'`);
    }
  }

  return {
    file: relPath,
    passed: errors.length === 0,
    details: { name, requiresPython, optionalExtras },
    errors,
  };
}

function checkRlvrCorePkg() {
  const relPath = "packages/rlvr-core/package.json";
  const pkg = readJson(relPath);
  const errors = [];

  if (pkg.name !== "@modelscript/rlvr-core") {
    errors.push(`Expected name="@modelscript/rlvr-core", got ${JSON.stringify(pkg.name)}`);
  }
  if (!pkg.main || typeof pkg.main !== "string") {
    errors.push("Missing string 'main' field");
  }
  if (!pkg.types || typeof pkg.types !== "string") {
    errors.push("Missing string 'types' field");
  }
  if (!pkg.exports || typeof pkg.exports !== "object" || !pkg.exports["."]) {
    errors.push("Missing 'exports' map or root '.' export");
  } else {
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (typeof target !== "object" || target === null || !target.types || !target.default) {
        errors.push(`Export '${subpath}' must declare both 'types' and 'default'`);
      }
    }
  }

  return {
    file: relPath,
    passed: errors.length === 0,
    details: {
      name: pkg.name,
      main: pkg.main ?? null,
      types: pkg.types ?? null,
      bin: pkg.bin ?? null,
      exportKeys: pkg.exports ? Object.keys(pkg.exports) : [],
    },
    errors,
  };
}

function checkCliPkg() {
  const relPath = "apps/cli/package.json";
  const pkg = readJson(relPath);
  const errors = [];

  if (pkg.name !== "@modelscript/cli") {
    errors.push(`Expected name="@modelscript/cli", got ${JSON.stringify(pkg.name)}`);
  }
  if (!pkg.bin || typeof pkg.bin !== "object" || !pkg.bin.msx) {
    errors.push("Missing bin.msx entry");
  }

  return {
    file: relPath,
    passed: errors.length === 0,
    details: {
      name: pkg.name,
      bin: pkg.bin ?? null,
    },
    errors,
  };
}

function checkDockerfile() {
  const relPath = "docker/rlvr/Dockerfile.rlvr-sandbox";
  const text = readText(relPath);
  const errors = [];

  const requiredPatterns = [
    { label: "node:24-bookworm-slim base", re: /FROM\s+node:24-bookworm-slim/ },
    { label: "TARGETARCH support", re: /ARG\s+TARGETARCH/ },
    { label: "wasmtime installation", re: /\/usr\/local\/bin\/wasmtime/ },
    { label: "USER 65534:65534", re: /^\s*USER\s+65534:65534\b/m },
    { label: "EXPOSE 8765", re: /^\s*EXPOSE\s+8765\b/m },
    { label: "HEALTHCHECK on /health", re: /HEALTHCHECK[\s\S]*127\.0\.0\.1:8765\/health/ },
    {
      label: "ENTRYPOINT rlvr-serve",
      re: /ENTRYPOINT\s*\[\s*"node"\s*,\s*"apps\/cli\/dist\/main\.js"\s*,\s*"rlvr-serve"/,
    },
  ];

  const matched = {};
  for (const { label, re } of requiredPatterns) {
    const ok = re.test(text);
    matched[label] = ok;
    if (!ok) {
      errors.push(`Missing ${label}`);
    }
  }

  return {
    file: relPath,
    passed: errors.length === 0,
    details: matched,
    errors,
  };
}

function checkDockerCompose() {
  const relPath = "docker/rlvr/docker-compose.rlvr.yml";
  const text = readText(relPath);
  const errors = [];

  const requiredPatterns = [
    { label: "rlvr-sandbox service", re: /^\s*rlvr-sandbox:\s*$/m },
    { label: "Dockerfile.rlvr-sandbox build", re: /dockerfile:\s*docker\/rlvr\/Dockerfile\.rlvr-sandbox/ },
    { label: "read_only: true", re: /^\s*read_only:\s*true\s*$/m },
    { label: "cap_drop ALL", re: /cap_drop:\s*\n\s*-\s*ALL|cap_drop:\s*\[\s*"?ALL"?\s*\]/ },
    { label: "no-new-privileges:true", re: /no-new-privileges:true/ },
    { label: "pids_limit: 256", re: /^\s*pids_limit:\s*256\s*$/m },
    { label: "mem_limit: 2g", re: /^\s*mem_limit:\s*2g\s*$/m },
    { label: "tmpfs /tmp", re: /\/tmp:rw,noexec,nosuid,size=256m/ },
    { label: "port 8765:8765", re: /8765:8765/ },
    { label: "rlvr-sandbox-gvisor service", re: /^\s*rlvr-sandbox-gvisor:\s*$/m },
    { label: "gvisor profile", re: /profiles:\s*(\[\s*"?gvisor"?\s*\]|\n\s*-\s*gvisor)/ },
    { label: "runtime: runsc", re: /^\s*runtime:\s*runsc\s*$/m },
    { label: "--isolation-trust=untrusted_wasm", re: /--isolation-trust=untrusted_wasm/ },
    { label: "--fail-closed", re: /--fail-closed/ },
  ];

  const matched = {};
  for (const { label, re } of requiredPatterns) {
    const ok = re.test(text);
    matched[label] = ok;
    if (!ok) {
      errors.push(`Missing ${label}`);
    }
  }

  return {
    file: relPath,
    passed: errors.length === 0,
    details: matched,
    errors,
  };
}

function checkLaunchScript(relPath, expectedFormat) {
  const fullPath = path.join(REPO_ROOT, relPath);
  const text = readText(relPath);
  const stat = fs.statSync(fullPath);
  const executable = (stat.mode & 0o111) !== 0;
  const errors = [];

  if (!executable) {
    errors.push("Script is not executable (missing +x permission bit)");
  }
  const hasShebang = /^#!\/usr\/bin\/env\s+bash\b|^#!\/bin\/bash\b/.test(text);
  if (!hasShebang) {
    errors.push("Missing bash shebang");
  }
  const hasStrictMode = /^\s*set\s+-euo\s+pipefail\b/m.test(text);
  if (!hasStrictMode) {
    errors.push("Missing 'set -euo pipefail'");
  }
  for (const varName of ["ENV_ID", "BASE_MODEL", "SERVE_PORT", "WORKERS", "OUT_DIR", "DRY_RUN"]) {
    if (!new RegExp(`\\b${varName}\\b`).test(text)) {
      errors.push(`Missing configurable variable '${varName}'`);
    }
  }
  if (!/rlvr\s+isolation-check/.test(text)) {
    errors.push("Missing 'rlvr isolation-check' invocation");
  }
  if (!/rlvr-serve/.test(text)) {
    errors.push("Missing 'rlvr-serve' invocation");
  }
  if (!/trap\s+cleanup\s+EXIT/.test(text)) {
    errors.push("Missing EXIT cleanup trap");
  }
  if (!/\/health/.test(text)) {
    errors.push("Missing /health readiness check");
  }
  if (!new RegExp(`rlvr\\s+export-recipe[\\s\\S]*--format\\s+${expectedFormat}\\b`).test(text)) {
    errors.push(`Missing 'rlvr export-recipe --format ${expectedFormat}'`);
  }

  return {
    file: relPath,
    passed: errors.length === 0,
    details: { executable, hasShebang, hasStrictMode, expectedFormat },
    errors,
  };
}

function main() {
  const checks = {
    pyproject: checkPyproject(),
    rlvrCorePackage: checkRlvrCorePkg(),
    cliPackage: checkCliPkg(),
    dockerfile: checkDockerfile(),
    dockerCompose: checkDockerCompose(),
    launchVerlCluster: checkLaunchScript("scripts/rlvr/launch-verl-cluster.sh", "verl"),
    launchPrimeRl: checkLaunchScript("scripts/rlvr/launch-prime-rl.sh", "prime-rl"),
  };

  const allPassed = Object.values(checks).every((c) => c.passed);
  const summary = {
    ok: allPassed,
    checkedAt: new Date().toISOString(),
    checks,
  };

  console.log(JSON.stringify(summary, null, 2));
  process.exit(allPassed ? 0 : 1);
}

main();
