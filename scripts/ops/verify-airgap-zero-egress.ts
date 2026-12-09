// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-Egress Air-Gap Container & Network-Isolation Verification Harness.
 *
 * Audits Docker Compose and Kubernetes deployment manifests under `ee/deploy/`
 * for zero-egress network isolation, read-only root filesystems, dropped Linux
 * capabilities, non-root execution, and offline bundle configuration.
 *
 * Usage:
 *   npx tsx scripts/ops/verify-airgap-zero-egress.ts [--json] [--docker] [--image=<tag>]
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface AirgapManifestCheck {
  name: string;
  passed: boolean;
  details: string;
}

export interface AirgapManifestAuditResult {
  ok: boolean;
  checks: AirgapManifestCheck[];
}

export interface DockerZeroEgressSmokeResult {
  status: "passed" | "failed" | "skipped";
  imageTag: string;
  reason?: string | undefined;
  output?: string | undefined;
}

function stripYamlComments(content: string): string {
  return content
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, ""))
    .join("\n");
}

function extractYamlBlock(content: string, headerPattern: RegExp): string | null {
  const lines = content.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => headerPattern.test(line));
  if (startIdx === -1) {
    return null;
  }

  const headerLine = lines[startIdx] ?? "";
  const baseIndent = headerLine.search(/\S/);
  const collected: string[] = [headerLine];

  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      collected.push(line);
      continue;
    }
    const indent = line.search(/\S/);
    if (indent <= baseIndent) {
      break;
    }
    collected.push(line);
  }

  return collected.join("\n");
}

/**
 * Audits `ee/deploy/docker-compose.yml` and `ee/deploy/kubernetes-appliance.yaml`
 * for strict zero-egress air-gap and container hardening controls.
 */
export function auditAirgapDeploymentManifests(repoRoot: string): AirgapManifestAuditResult {
  const checks: AirgapManifestCheck[] = [];
  const resolvedRoot = path.resolve(repoRoot);

  const composePath = path.join(resolvedRoot, "ee", "deploy", "docker-compose.yml");
  if (!fs.existsSync(composePath)) {
    checks.push({
      name: "compose:manifest-present",
      passed: false,
      details: `Missing Docker Compose deployment manifest at ${composePath}`,
    });
  } else {
    const composeRaw = fs.readFileSync(composePath, "utf-8");
    const compose = stripYamlComments(composeRaw);

    const networksBlock = extractYamlBlock(compose, /^networks:\s*$/);
    const hasInternalNetwork = Boolean(networksBlock && /^\s+internal:\s*true\s*$/m.test(networksBlock));
    checks.push({
      name: "compose:internal-network",
      passed: hasInternalNetwork,
      details: hasInternalNetwork
        ? "Docker Compose network defines `internal: true` for zero-egress isolation."
        : "Docker Compose `networks:` section is missing `internal: true`.",
    });

    const hasAirgapEnv = /^\s*-\s*AIRGAP_ENFORCED=true\s*$/m.test(compose);
    checks.push({
      name: "compose:airgap-enforced",
      passed: hasAirgapEnv,
      details: hasAirgapEnv
        ? "Docker Compose configures `AIRGAP_ENFORCED=true`."
        : "Docker Compose is missing `AIRGAP_ENFORCED=true`.",
    });

    const hpcWorkerBlock = extractYamlBlock(compose, /^ {2}hpc-worker:\s*$/);
    const hasHpcProfiles = Boolean(
      hpcWorkerBlock &&
      /profiles:[ \t]*\n(?:[ \t]*-[ \t]*[^\n]+\n)*?[ \t]*-[ \t]*appliance-hpc\b/m.test(hpcWorkerBlock),
    );
    checks.push({
      name: "compose:hpc-worker-profile",
      passed: hasHpcProfiles,
      details: hasHpcProfiles
        ? "`hpc-worker` service is declared under the `appliance-hpc` profile."
        : "`hpc-worker` service under `appliance-hpc` profile was not found.",
    });

    const hasReadOnly = Boolean(hpcWorkerBlock && /^\s+read_only:\s*true\s*$/m.test(hpcWorkerBlock));
    checks.push({
      name: "compose:read-only-rootfs",
      passed: hasReadOnly,
      details: hasReadOnly
        ? "`hpc-worker` enforces `read_only: true` root filesystem."
        : "`hpc-worker` is missing `read_only: true`.",
    });

    const hasCapDropAll = Boolean(
      hpcWorkerBlock && /cap_drop:[ \t]*\n(?:[ \t]*-[ \t]*[^\n]+\n)*?[ \t]*-[ \t]*ALL\b/m.test(hpcWorkerBlock),
    );
    checks.push({
      name: "compose:cap-drop-all",
      passed: hasCapDropAll,
      details: hasCapDropAll
        ? "`hpc-worker` drops all Linux capabilities (`cap_drop: [ALL]`)."
        : "`hpc-worker` is missing `cap_drop: [ALL]`.",
    });

    const hasNoNewPrivileges = Boolean(hpcWorkerBlock && /^\s*-\s*no-new-privileges:true\s*$/m.test(hpcWorkerBlock));
    checks.push({
      name: "compose:no-new-privileges",
      passed: hasNoNewPrivileges,
      details: hasNoNewPrivileges
        ? "`hpc-worker` enforces `no-new-privileges:true`."
        : "`hpc-worker` is missing `no-new-privileges:true`.",
    });

    const hasOfflineBundleMount = Boolean(
      hpcWorkerBlock && /^\s*-\s*offline-bundle:\/var\/lib\/modelscript\/offline-bundle:ro\s*$/m.test(hpcWorkerBlock),
    );
    checks.push({
      name: "compose:offline-bundle-mount",
      passed: hasOfflineBundleMount,
      details: hasOfflineBundleMount
        ? "`hpc-worker` mounts `offline-bundle` read-only."
        : "`hpc-worker` is missing read-only `offline-bundle` volume mount.",
    });
  }

  const k8sPath = path.join(resolvedRoot, "ee", "deploy", "kubernetes-appliance.yaml");
  if (!fs.existsSync(k8sPath)) {
    checks.push({
      name: "k8s:manifest-present",
      passed: false,
      details: `Missing Kubernetes deployment manifest at ${k8sPath}`,
    });
  } else {
    const k8sRaw = fs.readFileSync(k8sPath, "utf-8");
    const k8s = stripYamlComments(k8sRaw);
    const docs = k8s.split(/^---\s*$/m);

    const hpcZeroEgressPolicyDoc = docs.find(
      (doc) =>
        /^\s*kind:\s*NetworkPolicy\s*$/m.test(doc) && /^\s*name:\s*modelscript-hpc-worker-zero-egress\s*$/m.test(doc),
    );
    const hasPolicyEgress = Boolean(
      hpcZeroEgressPolicyDoc &&
      /^\s*-\s*Egress\s*$/m.test(hpcZeroEgressPolicyDoc) &&
      /^\s*egress:\s*$/m.test(hpcZeroEgressPolicyDoc),
    );
    checks.push({
      name: "k8s:hpc-worker-zero-egress-network-policy",
      passed: hasPolicyEgress,
      details: hasPolicyEgress
        ? "Kubernetes `NetworkPolicy` `modelscript-hpc-worker-zero-egress` restricts pod egress."
        : "Kubernetes `NetworkPolicy` `modelscript-hpc-worker-zero-egress` with Egress rules was not found.",
    });

    const hasRunAsNonRoot = /^\s+runAsNonRoot:\s*true\s*$/m.test(k8s);
    checks.push({
      name: "k8s:run-as-non-root",
      passed: hasRunAsNonRoot,
      details: hasRunAsNonRoot
        ? "Kubernetes Pod/Container securityContext enforces `runAsNonRoot: true`."
        : "Kubernetes manifest is missing `runAsNonRoot: true`.",
    });

    const hasReadOnlyRootFs = /^\s+readOnlyRootFilesystem:\s*true\s*$/m.test(k8s);
    checks.push({
      name: "k8s:read-only-root-filesystem",
      passed: hasReadOnlyRootFs,
      details: hasReadOnlyRootFs
        ? "Kubernetes container securityContext enforces `readOnlyRootFilesystem: true`."
        : "Kubernetes manifest is missing `readOnlyRootFilesystem: true`.",
    });

    const hasNoPrivEsc = /^\s+allowPrivilegeEscalation:\s*false\s*$/m.test(k8s);
    checks.push({
      name: "k8s:allow-privilege-escalation-false",
      passed: hasNoPrivEsc,
      details: hasNoPrivEsc
        ? "Kubernetes container securityContext enforces `allowPrivilegeEscalation: false`."
        : "Kubernetes manifest is missing `allowPrivilegeEscalation: false`.",
    });

    const hasAutomountFalse = /^\s*automountServiceAccountToken:\s*false\s*$/m.test(k8s);
    checks.push({
      name: "k8s:automount-service-account-token-false",
      passed: hasAutomountFalse,
      details: hasAutomountFalse
        ? "Kubernetes ServiceAccount/Pod enforces `automountServiceAccountToken: false`."
        : "Kubernetes manifest is missing `automountServiceAccountToken: false`.",
    });

    const hasK8sAirgapEnforced =
      /^\s*AIRGAP_ENFORCED:\s*"?true"?\s*$/m.test(k8s) ||
      /^\s*-\s*name:\s*AIRGAP_ENFORCED\s*\n\s*value:\s*"?true"?\s*$/m.test(k8s);
    const hasK8sBundleDir =
      /^\s*MSX_AIRGAP_OFFLINE_BUNDLE_DIR:\s*"?\/[^\n"]+"?\s*$/m.test(k8s) ||
      /^\s*-\s*name:\s*MSX_AIRGAP_OFFLINE_BUNDLE_DIR\s*\n\s*value:\s*"?\/[^\n"]+"?\s*$/m.test(k8s);
    checks.push({
      name: "k8s:airgap-env-and-bundle-dir",
      passed: hasK8sAirgapEnforced && hasK8sBundleDir,
      details:
        hasK8sAirgapEnforced && hasK8sBundleDir
          ? "Kubernetes manifest configures `AIRGAP_ENFORCED` and `MSX_AIRGAP_OFFLINE_BUNDLE_DIR`."
          : "Kubernetes manifest is missing `AIRGAP_ENFORCED` or `MSX_AIRGAP_OFFLINE_BUNDLE_DIR`.",
    });
  }

  return {
    ok: checks.length > 0 && checks.every((check) => check.passed),
    checks,
  };
}

/**
 * Runs an offline container smoke test using `docker run --rm --network=none` if the
 * Docker CLI is installed and `imageTag` is already present locally.
 */
export function runDockerZeroEgressSmokeTest(
  imageTag = process.env["MSX_APPLIANCE_IMAGE"] || "ghcr.io/modelscript/appliance:latest",
): DockerZeroEgressSmokeResult {
  try {
    execFileSync("docker", ["--version"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return {
      status: "skipped",
      imageTag,
      reason: "Docker CLI is not installed or unavailable in PATH.",
    };
  }

  try {
    execFileSync("docker", ["image", "inspect", imageTag], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return {
      status: "skipped",
      imageTag,
      reason: `Local Docker image '${imageTag}' not found.`,
    };
  }

  try {
    const output = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--network=none",
        "-e",
        "AIRGAP_ENFORCED=true",
        "-e",
        "ENTERPRISE_APPLIANCE=true",
        imageTag,
        "--version",
      ],
      {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return {
      status: "passed",
      imageTag,
      output: output.trim(),
    };
  } catch (err: unknown) {
    return {
      status: "failed",
      imageTag,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function resolveDefaultRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../..");
}

function main(argv: string[]): void {
  const jsonMode = argv.includes("--json");
  const dockerMode = argv.includes("--docker");
  const imageFlag = argv.find((arg) => arg.startsWith("--image="));
  const imageTag = imageFlag ? imageFlag.slice("--image=".length) : undefined;

  const repoRoot = resolveDefaultRepoRoot();
  const manifestAudit = auditAirgapDeploymentManifests(repoRoot);
  const dockerSmoke = dockerMode ? runDockerZeroEgressSmokeTest(imageTag) : undefined;
  const ok = manifestAudit.ok && (!dockerSmoke || dockerSmoke.status !== "failed");

  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          ok,
          manifestAudit,
          ...(dockerSmoke ? { dockerSmoke } : {}),
        },
        null,
        2,
      ),
    );
  } else {
    console.log("=== Air-Gap Zero-Egress Verification ===");
    for (const check of manifestAudit.checks) {
      const tag = check.passed ? "PASS" : "FAIL";
      console.log(`[${tag}] ${check.name}: ${check.details}`);
    }
    if (dockerSmoke) {
      console.log(
        `[${dockerSmoke.status.toUpperCase()}] docker:zero-egress-smoke (${dockerSmoke.imageTag})${
          dockerSmoke.reason ? `: ${dockerSmoke.reason}` : ""
        }`,
      );
    }
  }

  process.exit(ok ? 0 : 1);
}

const invokedHref = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedHref || import.meta.url === `file://${process.argv[1] ?? ""}`) {
  main(process.argv.slice(2));
}
