// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript / ModelScript: Production Hardening & Pre-Flight Audit Sentinel
 *
 * Usage:
 *   npx tsx scripts/ops/preflight-audit.ts [--strict]
 *
 * Verifies host environment, kernel namespaces, sandboxing runtimes (bwrap),
 * secret entropy, storage permissions, and regulatory compliance readiness
 * prior to public paid commercial deployment.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { URL, pathToFileURL } from "node:url";

const PLACEHOLDER_SECRET_RE = /change[_-]?me|replace|example|placeholder/i;
const WEAK_JWT_RE = /^(secret|changeme|password|modelscript|12345678|default)$/i;

export function isPlaceholderSecret(value: string): boolean {
  return PLACEHOLDER_SECRET_RE.test(value);
}

export interface AuditCheck {
  id: string;
  name: string;
  category: "sandbox" | "secrets" | "storage" | "network" | "compliance";
  level: "P0" | "P1" | "P2";
  passed: boolean;
  message: string;
  detail?: string | undefined;
}

export function runPreflightAudit(): { checks: AuditCheck[]; allPassed: boolean; criticalPassed: boolean } {
  const checks: AuditCheck[] = [];
  const rawEdition = (process.env["MSX_EDITION"] || "ce").toLowerCase().trim();
  const isFlagship = rawEdition === "fe" || rawEdition === "flagship";
  const isEnterprise = rawEdition === "ee" || rawEdition === "enterprise";
  const isCommunity = !isFlagship && !isEnterprise;

  // ==========================================
  // Category 1: Untrusted Execution & Sandboxing
  // ==========================================
  if (isCommunity) {
    checks.push({
      id: "SANDBOX_CE_NO_SERVER_HPC",
      name: "Community Edition Server-Side HPC Isolation",
      category: "sandbox",
      level: "P1",
      passed: true,
      message: "MSX_EDITION=ce disables server-side HPC execution; only browser WebAssembly simulation is active.",
    });
  } else {
    const hpcBackend = (process.env["HPC_BACKEND"] || process.env["HPC_DRIVER"] || "local").trim().toLowerCase();
    const isContainer = process.env["MSX_PREFLIGHT_CONTAINER"] === "true";
    const sandboxEnabled = process.env["HPC_SANDBOX_ENABLED"] !== "false";
    const remoteBackends = new Set(["slurm", "slurm-rest", "kuberay", "pbs", "sidecar", "remote"]);

    const isValidHttpUrl = (raw: string): boolean => {
      try {
        const parsed = new URL(raw);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    };

    const findExecutable = (bin: string): string | null => {
      try {
        return execFileSync("which", [bin], { encoding: "utf-8" }).trim() || null;
      } catch {
        return null;
      }
    };

    if (remoteBackends.has(hpcBackend)) {
      let remoteValid = false;
      let remoteMessage = "";
      let remoteDetail: string | undefined;

      if (hpcBackend === "slurm" || hpcBackend === "slurm-rest") {
        const slurmRestUrl = (process.env["SLURM_REST_URL"] || "").trim();
        if (slurmRestUrl) {
          remoteValid = isValidHttpUrl(slurmRestUrl);
          remoteMessage = remoteValid
            ? `Remote Slurm REST API configured (${slurmRestUrl}).`
            : `SLURM_REST_URL must be a valid http:// or https:// URL (got '${slurmRestUrl}').`;
        } else if (hpcBackend === "slurm") {
          const sbatchPath = findExecutable("sbatch");
          remoteValid = Boolean(sbatchPath);
          remoteMessage = remoteValid
            ? `Slurm CLI (sbatch) detected at ${sbatchPath}.`
            : "HPC_BACKEND=slurm requires either SLURM_REST_URL or sbatch in PATH.";
        } else {
          remoteValid = false;
          remoteMessage = "HPC_BACKEND=slurm-rest requires SLURM_REST_URL to be set.";
        }
      } else if (hpcBackend === "kuberay") {
        const rayUrl = (process.env["RAY_DASHBOARD_URL"] || "").trim();
        remoteValid = Boolean(rayUrl) && isValidHttpUrl(rayUrl);
        remoteMessage = remoteValid
          ? `Remote KubeRay dashboard configured (${rayUrl}).`
          : "HPC_BACKEND=kuberay requires RAY_DASHBOARD_URL to be a valid http:// or https:// URL.";
      } else if (hpcBackend === "pbs") {
        const qsubPath = findExecutable("qsub");
        remoteValid = Boolean(qsubPath);
        remoteMessage = remoteValid
          ? `PBS CLI (qsub) detected at ${qsubPath}.`
          : "HPC_BACKEND=pbs requires qsub in PATH.";
      } else if (hpcBackend === "sidecar") {
        const sidecarUrl = (process.env["SIM_SIDECAR_URL"] || "").trim();
        const sidecarToken = (process.env["SIM_SIDECAR_TOKEN"] || "").trim();
        const urlValid = Boolean(sidecarUrl) && isValidHttpUrl(sidecarUrl);
        const tokenValid = sidecarToken.length >= 32 && !isPlaceholderSecret(sidecarToken);
        remoteValid = urlValid && tokenValid;
        if (!urlValid) {
          remoteMessage = "HPC_BACKEND=sidecar requires SIM_SIDECAR_URL to be a valid http:// or https:// URL.";
        } else if (!tokenValid) {
          remoteMessage =
            "HPC_BACKEND=sidecar requires SIM_SIDECAR_TOKEN to be non-empty, >= 32 chars, and not a placeholder.";
        } else {
          remoteMessage = `Simulation sandbox sidecar configured (${sidecarUrl}).`;
        }
      } else {
        const remoteCandidates = [
          process.env["HPC_REMOTE_URL"],
          process.env["SLURM_REST_URL"],
          process.env["RAY_DASHBOARD_URL"],
          process.env["HPC_WORKER_URL"],
          process.env["DOCKER_HOST"],
        ]
          .map((v) => (v || "").trim())
          .filter(Boolean);
        remoteValid = remoteCandidates.length > 0;
        remoteMessage = remoteValid
          ? `Remote HPC backend configured (${remoteCandidates[0]}).`
          : "HPC_BACKEND=remote requires a remote endpoint (HPC_REMOTE_URL, SLURM_REST_URL, RAY_DASHBOARD_URL, HPC_WORKER_URL, or DOCKER_HOST).";
        remoteDetail = remoteValid
          ? undefined
          : "Set a valid remote compute endpoint so jobs are not executed unsandboxed locally.";
      }

      checks.push({
        id: "SANDBOX_REMOTE_HPC",
        name: `Remote HPC Execution Backend (${hpcBackend})`,
        category: "sandbox",
        level: "P0",
        passed: remoteValid,
        message: remoteMessage,
        detail: remoteDetail,
      });
    } else if (hpcBackend !== "local") {
      checks.push({
        id: "SANDBOX_HPC_BACKEND_VALID",
        name: "HPC Execution Backend Configuration",
        category: "sandbox",
        level: "P0",
        passed: false,
        message: `Unknown HPC_BACKEND '${hpcBackend}'. Expected one of: local, slurm, slurm-rest, pbs, kuberay, sidecar, remote.`,
      });
    } else if (!sandboxEnabled) {
      const cloudSimEnabled =
        process.env["FEATURE_FLAG_CAE_CLOUD_SOLVER"] === "true" ||
        process.env["FEATURE_FLAG_MODELICA_SIMULATION"] === "true";
      checks.push({
        id: "SANDBOX_LOCAL_UNSANDBOXED",
        name: "Local HPC Sandbox Mode (HPC_SANDBOX_ENABLED)",
        category: "sandbox",
        level: cloudSimEnabled ? "P0" : "P1",
        passed: false,
        message: "HPC_BACKEND=local is running with HPC_SANDBOX_ENABLED=false (unsandboxed local execution).",
        detail:
          "Enable Bubblewrap sandboxing (HPC_SANDBOX_ENABLED=true) or configure a remote HPC_BACKEND (slurm/kuberay) for untrusted user code.",
      });
    } else {
      const cloudSimEnabled =
        process.env["FEATURE_FLAG_CAE_CLOUD_SOLVER"] === "true" ||
        process.env["FEATURE_FLAG_MODELICA_SIMULATION"] === "true";
      const containerSandboxLevel: AuditCheck["level"] = isContainer && !cloudSimEnabled ? "P1" : "P0";
      const bwrapPath = findExecutable("bwrap");
      if (!bwrapPath) {
        checks.push({
          id: "SANDBOX_BWRAP_INSTALLED",
          name: "Bubblewrap (bwrap) Binary Presence",
          category: "sandbox",
          level: containerSandboxLevel,
          passed: false,
          message: isContainer
            ? "bwrap binary not found in unprivileged container with HPC_BACKEND=local."
            : "bwrap binary not found in PATH.",
          detail: isContainer
            ? "Use HPC_BACKEND=sidecar (sim-runner) or a remote HPC_BACKEND (slurm, kuberay) for containerized deployments."
            : "Install bubblewrap (apt-get install -y bubblewrap) for rootless, unprivileged Linux sandboxing.",
        });
      } else {
        let bwrapWorks = false;
        let bwrapErr = "";
        try {
          execFileSync(bwrapPath, ["--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "true"], {
            stdio: "pipe",
          });
          bwrapWorks = true;
        } catch (err: unknown) {
          bwrapErr = err instanceof Error ? err.message : String(err);
        }

        checks.push({
          id: "SANDBOX_BWRAP_UNSHARE_NET",
          name: "Bubblewrap Unprivileged User Namespaces & Network Isolation",
          category: "sandbox",
          level: isContainer && !bwrapWorks ? containerSandboxLevel : "P0",
          passed: bwrapWorks,
          message: bwrapWorks
            ? `Bubblewrap rootless isolation verified at ${bwrapPath}.`
            : isContainer
              ? "Bubblewrap cannot isolate namespaces inside unprivileged container with HPC_BACKEND=local."
              : "Bubblewrap failed to isolate network/namespaces.",
          detail: bwrapErr || undefined,
        });
      }
    }
  }

  // ==========================================
  // Category 2: Secrets & Cryptographic Entropy
  // ==========================================
  {
    const jwtSecret = (process.env["JWT_SECRET"] || "").trim();
    const isWeakJwt = jwtSecret.length < 32 || WEAK_JWT_RE.test(jwtSecret) || isPlaceholderSecret(jwtSecret);

    checks.push({
      id: "SEC_JWT_ENTROPY",
      name: "JWT Signing Secret Entropy",
      category: "secrets",
      level: "P0",
      passed: !isWeakJwt,
      message: !isWeakJwt
        ? "JWT secret has sufficient cryptographic length (>= 32 chars)."
        : "JWT_SECRET is missing, too short (< 32 chars), weak, or contains a placeholder value.",
    });

    const stripeWebhookSecret = (process.env["STRIPE_WEBHOOK_SECRET"] || "").trim();
    const hasStripeKey = Boolean((process.env["STRIPE_SECRET_KEY"] || "").trim());
    if (hasStripeKey || Boolean(stripeWebhookSecret)) {
      const validStripeWebhook =
        stripeWebhookSecret.startsWith("whsec_") &&
        stripeWebhookSecret.length >= 16 &&
        !isPlaceholderSecret(stripeWebhookSecret);
      checks.push({
        id: "SEC_STRIPE_WEBHOOK_SECRET",
        name: "Stripe Webhook Signature Secret",
        category: "secrets",
        level: "P0",
        passed: validStripeWebhook,
        message: validStripeWebhook
          ? "STRIPE_WEBHOOK_SECRET format valid (non-placeholder whsec_ secret)."
          : "STRIPE_WEBHOOK_SECRET must be a valid non-placeholder Stripe signing secret (starts with whsec_).",
      });
    }

    const isProd = process.env["NODE_ENV"] === "production";
    const auditHmacSecret = (process.env["AUDIT_HMAC_SECRET"] || "").trim();
    const auditHasPlaceholder = Boolean(auditHmacSecret) && isPlaceholderSecret(auditHmacSecret);
    if (isFlagship) {
      checks.push({
        id: "SEC_AUDIT_HMAC_SECRET",
        name: "Public-DB Audit Mode (Stdout Only)",
        category: "secrets",
        level: "P1",
        passed: !auditHasPlaceholder,
        message: auditHasPlaceholder
          ? "AUDIT_HMAC_SECRET contains a placeholder value and should be cleared or replaced."
          : "MSX_EDITION=fe emits structured SIEM events to stdout and skips audit.db persistence.",
      });
    } else {
      const auditValid = auditHmacSecret.length >= 32 && !auditHasPlaceholder;
      checks.push({
        id: "SEC_AUDIT_HMAC_SECRET",
        name: "Tamper-Proof Audit Log HMAC Key",
        category: "secrets",
        level: isProd || auditHasPlaceholder || (Boolean(auditHmacSecret) && auditHmacSecret.length < 32) ? "P0" : "P1",
        passed: auditValid,
        message: auditValid
          ? "AUDIT_HMAC_SECRET configured for cryptographic audit log sealing."
          : auditHasPlaceholder
            ? "AUDIT_HMAC_SECRET contains a placeholder value and must be replaced with a random secret."
            : isProd && !auditHmacSecret
              ? "AUDIT_HMAC_SECRET must be explicitly configured (>= 32 chars) in production mode."
              : "AUDIT_HMAC_SECRET is recommended (>= 32 chars) to prevent tampering with historical audit ledgers.",
      });
    }

    if (isFlagship) {
      const brokerSocket = (process.env["MSX_BROKER_SOCKET"] || "").trim();
      const masterKey = (process.env["MSX_MASTER_KEY"] || "").trim();
      const masterHasPlaceholder = Boolean(masterKey) && isPlaceholderSecret(masterKey);
      const brokerIsolated = Boolean(brokerSocket) && !masterHasPlaceholder;
      const masterValid = brokerIsolated || (masterKey.length >= 32 && !masterHasPlaceholder);
      checks.push({
        id: "SEC_MSX_MASTER_KEY",
        name: "Flagship HKDF Actor Key Master Secret",
        category: "secrets",
        level: isProd ? "P0" : "P1",
        passed: masterValid,
        message: brokerIsolated
          ? `MSX_MASTER_KEY isolated in broker sidecar (${brokerSocket}); API delegates signing/HKDF to broker.`
          : masterValid
            ? "MSX_MASTER_KEY configured (>= 32 chars) for deterministic HKDF ActivityPub key derivation."
            : masterHasPlaceholder
              ? "MSX_MASTER_KEY contains a placeholder value and must be replaced with a random secret."
              : "MSX_MASTER_KEY must be set to at least 32 characters in Flagship Edition (MSX_EDITION=fe).",
      });
    }

    const totpEncryptionKey = (process.env["TOTP_ENCRYPTION_KEY"] || "").trim();
    const totpHasPlaceholder = Boolean(totpEncryptionKey) && isPlaceholderSecret(totpEncryptionKey);
    const totpValid = totpEncryptionKey.length >= 32 && !totpHasPlaceholder;
    checks.push({
      id: "SEC_TOTP_ENCRYPTION_KEY",
      name: "TOTP MFA Vault Encryption Key",
      category: "secrets",
      level: totpHasPlaceholder || (Boolean(totpEncryptionKey) && totpEncryptionKey.length < 32) ? "P0" : "P1",
      passed: totpValid,
      message: totpValid
        ? "TOTP_ENCRYPTION_KEY configured with sufficient length (>= 32 chars)."
        : totpHasPlaceholder
          ? "TOTP_ENCRYPTION_KEY contains a placeholder value and must be replaced with a random secret."
          : "TOTP_ENCRYPTION_KEY is recommended (>= 32 chars) for dedicated MFA vault key separation.",
    });

    const placeholderCheckedSecrets: Array<{ envKey: string; id: string; name: string }> = [
      {
        envKey: "ADMIN_INIT_PASSWORD",
        id: "SEC_ADMIN_INIT_PASSWORD_PLACEHOLDER",
        name: "Initial Admin Password Placeholder Check",
      },
      {
        envKey: "TIMESCALE_PASSWORD",
        id: "SEC_TIMESCALE_PASSWORD_PLACEHOLDER",
        name: "TimescaleDB Password Placeholder Check",
      },
      {
        envKey: "STRIPE_SECRET_KEY",
        id: "SEC_STRIPE_SECRET_KEY_PLACEHOLDER",
        name: "Stripe Secret Key Placeholder Check",
      },
      {
        envKey: "BOT_SECRET_ENCRYPTION_KEY",
        id: "SEC_BOT_SECRET_ENCRYPTION_KEY_PLACEHOLDER",
        name: "Bot Secret Encryption Key Placeholder Check",
      },
    ];
    for (const { envKey, id, name } of placeholderCheckedSecrets) {
      const value = (process.env[envKey] || "").trim();
      if (value) {
        const hasPlaceholder = isPlaceholderSecret(value);
        checks.push({
          id,
          name,
          category: "secrets",
          level: "P0",
          passed: !hasPlaceholder,
          message: hasPlaceholder
            ? `${envKey} contains a placeholder value and must be replaced with a real secret.`
            : `${envKey} does not contain a placeholder value.`,
        });
      }
    }
  }

  // ==========================================
  // Category 3: Storage & Content Immutability
  // ==========================================
  {
    const storageDir = process.env["STORAGE_DIR"] || path.resolve(process.cwd(), "data/libraries");
    let storageWritable = false;
    try {
      fs.mkdirSync(storageDir, { recursive: true });
      const testFile = path.join(storageDir, `.msx-test-${Date.now()}`);
      fs.writeFileSync(testFile, "test", "utf-8");
      fs.unlinkSync(testFile);
      storageWritable = true;
    } catch {
      storageWritable = false;
    }

    checks.push({
      id: "STORAGE_WRITABLE",
      name: "Package Registry & CAS Storage Permissions",
      category: "storage",
      level: "P0",
      passed: storageWritable,
      message: storageWritable
        ? `Storage directory '${storageDir}' is writable.`
        : `Storage directory '${storageDir}' is not writable. Check volume permissions.`,
    });

    const isS3 = process.env["STORAGE_BACKEND"] === "s3";
    if (isS3) {
      const bucket = process.env["S3_BUCKET"];
      const keyId = process.env["S3_ACCESS_KEY_ID"];
      const secret = process.env["S3_SECRET_ACCESS_KEY"];
      const validS3 = Boolean(bucket && keyId && secret);

      checks.push({
        id: "STORAGE_S3_CREDENTIALS",
        name: "S3 / MinIO CAS Configuration",
        category: "storage",
        level: "P0",
        passed: validS3,
        message: validS3
          ? `S3 storage configured for bucket '${bucket}'.`
          : "S3_BUCKET, S3_ACCESS_KEY_ID, or S3_SECRET_ACCESS_KEY missing.",
      });
    }
  }

  // ==========================================
  // Category 4: Network, Rate Limiting & DoS
  // ==========================================
  {
    const redisUrl = process.env["REDIS_URL"];
    if (redisUrl) {
      let validUrl = false;
      try {
        const u = new URL(redisUrl);
        validUrl = u.protocol === "redis:" || u.protocol === "rediss:";
      } catch {
        validUrl = false;
      }

      checks.push({
        id: "NET_REDIS_URL",
        name: "Distributed Redis Cluster URL",
        category: "network",
        level: "P1",
        passed: validUrl,
        message: validUrl
          ? "REDIS_URL format is valid for distributed rate-limiting."
          : "REDIS_URL must use redis:// or rediss:// protocol.",
      });
    }

    const trustProxy = process.env["TRUST_PROXY"] === "true";
    checks.push({
      id: "NET_TRUST_PROXY",
      name: "Reverse-Proxy Trust Header Configuration",
      category: "network",
      level: "P1",
      passed: trustProxy || process.env["NODE_ENV"] !== "production",
      message: trustProxy
        ? "TRUST_PROXY=true configured for accurate IP rate limiting behind Cloudflare/Caddy."
        : "TRUST_PROXY should be 'true' in production to prevent IP spoofing.",
    });

    const corsRaw = (process.env["CORS_ALLOWED_ORIGINS"] || "").trim();
    const corsOrigins = corsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const hasWildcardCors = corsOrigins.some((origin) => origin === "*" || origin.includes("*"));
    const hasInvalidCorsUrl = corsOrigins.some((origin) => {
      if (origin === "*" || origin.includes("*")) return false;
      try {
        const parsed = new URL(origin);
        return parsed.protocol !== "https:" && parsed.protocol !== "http:";
      } catch {
        return true;
      }
    });
    checks.push({
      id: "NET_CORS_ALLOWED_ORIGINS",
      name: "CORS Allowed Origins Non-Wildcard Policy",
      category: "network",
      level: hasWildcardCors ? "P0" : "P1",
      passed: !hasWildcardCors && !hasInvalidCorsUrl,
      message: hasWildcardCors
        ? "CORS_ALLOWED_ORIGINS must not contain wildcard '*' entries."
        : hasInvalidCorsUrl
          ? "CORS_ALLOWED_ORIGINS contains an invalid HTTP/HTTPS origin URL."
          : corsOrigins.length > 0
            ? `CORS_ALLOWED_ORIGINS configured with ${corsOrigins.length} explicit origin(s).`
            : "CORS_ALLOWED_ORIGINS unset (relying strictly on PUBLIC_URL single-origin policy).",
    });

    const publicUrl = (process.env["PUBLIC_URL"] || "").trim();
    let publicUrlHttps = false;
    if (publicUrl) {
      try {
        publicUrlHttps = new URL(publicUrl).protocol === "https:";
      } catch {
        publicUrlHttps = false;
      }
    }
    checks.push({
      id: "NET_PUBLIC_URL_HTTPS",
      name: "Public URL HTTPS Transport",
      category: "network",
      level: "P1",
      passed: publicUrlHttps,
      message: publicUrlHttps
        ? `PUBLIC_URL uses HTTPS (${publicUrl}).`
        : `PUBLIC_URL should use https:// in production (got '${publicUrl || "(unset)"}').`,
    });
  }

  // ==========================================
  // Category 5: Regulatory Compliance & Edition
  // ==========================================
  {
    const licenseKey = (process.env["MSX_LICENSE_KEY"] || "").trim();
    const licenseHasPlaceholder = Boolean(licenseKey) && isPlaceholderSecret(licenseKey);
    if (isEnterprise || isFlagship) {
      const enforceLicense = process.env["MSX_LICENSE_ENFORCE"] === "true";
      const hasValidKey = Boolean(licenseKey) && !licenseHasPlaceholder;

      checks.push({
        id: "EE_LICENSE_ENFORCEMENT",
        name: "Enterprise / Flagship License Enforcement",
        category: "compliance",
        level: "P0",
        passed: !licenseHasPlaceholder && (!enforceLicense || hasValidKey),
        message: licenseHasPlaceholder
          ? "MSX_LICENSE_KEY contains a placeholder value and must be replaced with a signed token."
          : !enforceLicense || hasValidKey
            ? `${isFlagship ? "Flagship" : "Enterprise"} license configuration valid.`
            : "MSX_LICENSE_ENFORCE is true but MSX_LICENSE_KEY is not provided.",
      });
    } else if (licenseHasPlaceholder) {
      checks.push({
        id: "EE_LICENSE_PLACEHOLDER",
        name: "Enterprise License Key Placeholder Check",
        category: "compliance",
        level: "P0",
        passed: false,
        message: "MSX_LICENSE_KEY contains a placeholder value.",
      });
    }
  }

  // ==========================================
  // Category 5: Dangerous Dev Flags Guard
  // ==========================================
  {
    const allowDevSeeding = process.env["ALLOW_DEV_SEEDING"] === "true";
    checks.push({
      id: "DEV_SEEDING_DISABLED",
      name: "Dev Seeding Disabled in Production",
      category: "secrets",
      level: "P0",
      passed: !allowDevSeeding,
      message: !allowDevSeeding
        ? "ALLOW_DEV_SEEDING is disabled."
        : "ALLOW_DEV_SEEDING=true must never be enabled in production.",
    });

    const allowInsecureSecrets = process.env["ALLOW_INSECURE_DEV_SECRETS"] === "true";
    checks.push({
      id: "DEV_INSECURE_SECRETS_DISABLED",
      name: "Insecure Dev Secrets Disabled",
      category: "secrets",
      level: "P0",
      passed: !allowInsecureSecrets,
      message: !allowInsecureSecrets
        ? "ALLOW_INSECURE_DEV_SECRETS is disabled."
        : "ALLOW_INSECURE_DEV_SECRETS=true must never be enabled in production.",
    });

    const allowQueryToken = process.env["ALLOW_QUERY_STRING_TOKEN"] === "true";
    checks.push({
      id: "AUTH_QUERY_TOKEN_DISABLED",
      name: "Query String Token Auth Disabled",
      category: "secrets",
      level: "P0",
      passed: !allowQueryToken,
      message: !allowQueryToken
        ? "ALLOW_QUERY_STRING_TOKEN is disabled."
        : "ALLOW_QUERY_STRING_TOKEN=true exposes bearer tokens in proxy/server logs and must be disabled in production.",
    });
  }

  const criticalFailed = checks.filter((c) => c.level === "P0" && !c.passed);
  const anyFailed = checks.filter((c) => !c.passed);

  return {
    checks,
    allPassed: anyFailed.length === 0,
    criticalPassed: criticalFailed.length === 0,
  };
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath || import.meta.url === `file://${process.argv[1] ?? ""}`) {
  const strict = process.argv.includes("--strict");
  console.log("================================================================================");
  console.log(" ModelScript / ModelScript: Production Hardening Pre-Flight Audit Sentinel");
  console.log(` Host:     ${os.hostname()} (${os.platform()} ${os.arch()})`);
  console.log(` Mode:     ${strict ? "strict (fail on P0 and P1)" : "standard (fail on P0)"}`);
  console.log(` Time:     ${new Date().toISOString()}`);
  console.log("================================================================================");

  const result = runPreflightAudit();
  let p0FailCount = 0;
  let p1WarnCount = 0;

  for (const check of result.checks) {
    const symbol = check.passed ? "✓" : check.level === "P0" ? "🚨 FAIL" : "⚠️  WARN";
    console.log(`[${symbol}] [${check.level}] ${check.name}`);
    console.log(`      ${check.message}`);
    if (check.detail && !check.passed) {
      console.log(`      Detail: ${check.detail}`);
    }
    if (!check.passed) {
      if (check.level === "P0") {
        p0FailCount++;
      } else if (check.level === "P1") {
        p1WarnCount++;
      }
    }
  }

  console.log("================================================================================");
  const passed = strict ? result.allPassed : result.criticalPassed;
  if (passed) {
    console.log("✓ PRE-FLIGHT AUDIT PASSED: System meets production hardening requirements.");
    process.exit(0);
  } else if (strict && result.criticalPassed) {
    console.error(`🚨 PRE-FLIGHT AUDIT FAILED (--strict): ${p1WarnCount} P1 warning(s) failed in strict mode.`);
    process.exit(1);
  } else {
    console.error(
      `🚨 PRE-FLIGHT AUDIT FAILED: ${p0FailCount} critical (P0) and ${p1WarnCount} warning (P1) check(s) failed.`,
    );
    process.exit(1);
  }
}
