---
title: InfoSec, Compliance & Procurement Pack
description: Zero-egress data flow, Kubernetes and container hardening specs, offline Ed25519 licensing, RS256 JWKS OIDC CI workload auth, regulatory control mapping, and InfoSec pilot FAQ.
---

# InfoSec, Compliance & Procurement Pack

This pack consolidates the security posture, cryptographic trust boundaries, regulatory control mappings, and pilot procurement answers for **ModelScript Enterprise Edition** (`MSX_EDITION=ee`). For the step-by-step disconnected installation runbook, offline bundle creation, and live `503` tamper-detection check, see the [Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance) guide.

---

## Zero-Egress Data Flow

When deployed with `AIRGAP_ENFORCED=true` and `ENTERPRISE_APPLIANCE=true`, ModelScript disables outbound federation, telemetry, and external CDNs at startup. Compilation, linting, DAE lowering, verification, and sharded HPC sweeps execute inside the enclave perimeter with no outbound internet reachability.

```mermaid
flowchart LR
    Internet["External Internet and Public Registries (Blocked)"]

    IdP["Corporate IdP / Reverse Proxy (TLS + SAML 2.0 / OIDC)"] -->|"Trusted Auth Headers or JWT"| Appliance["Control Plane: modelscript-appliance (:8080, AIRGAP_ENFORCED=true)"]
    CIRunner["Internal CI Runner (GitLab CI / GitHub Enterprise)"] -->|"RS256 OIDC JWT -> POST /api/v1/ee/ci-tokens/exchange-oidc"| Appliance
    Appliance <-->|"RWO Encrypted Storage"| Vault["CEII Vault PVC (SQLite WAL + Hash-Chained Audit Ledger)"]
    Worker["Compute Plane: modelscript-hpc-worker (UID 10001, Pull-Only)"] -->|"Internal Egress Only (:8080)"| Appliance
    Bundle["Read-Only Offline Bundle PVC (SHA-256 bundle-manifest.json)"] -.->|"Mounted :ro"| Appliance
    Bundle -.->|"Mounted :ro"| Worker
    Appliance -->|"Outputs"| Reports["Zero-External-CDN Reports (SARIF, OSCAL, RSAW, CSP-Strict HTML)"]
    Appliance -.->|"Zero Egress (NetworkPolicy / internal: true)"| Internet
    Worker -.->|"Zero Egress (ingress: [])"| Internet
```

- **Fail-Closed Bundle Integrity**: Every asset in `MSX_AIRGAP_OFFLINE_BUNDLE_DIR` (standard libraries and open PDKs) is hashed into `bundle-manifest.json`. `GET /api/v1/compliance/airgap/self-test` verifies every digest and fails closed with HTTP `503 Service Unavailable` if any file is missing or modified.
- **Zero-External-CDN HTML Reports**: Standalone sweep and verification HTML reports enforce `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none';`, embedding CSS and SVG charts inline so offline review never triggers outbound network requests.

---

## Container & Kubernetes Hardening Specification

The reference Kubernetes manifest (`ee/deploy/kubernetes-appliance.yaml`), Docker Compose stack (`ee/deploy/docker-compose.yml`), and Kubernetes Indexed Job driver (`HPC_BACKEND=k8s-indexed-job`) enforce Defense-in-Depth Pod Security Standards (`pod-security.kubernetes.io/enforce: "restricted"`):

| Hardening Control                  | Kubernetes / Container Spec                                                                                                                                                            | Enforcement Scope                                                         | Security Objective                                                                            |
| :--------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------- |
| **Non-Root Execution**             | `runAsNonRoot: true`; UID/GID `10001` (`hpc-worker` & Indexed Jobs) and non-root UID `1000` (`modelscript-appliance`)                                                                  | All appliance, worker, and batch pods                                     | Prevents container breakout processes from holding root privileges on the host kernel         |
| **Read-Only Root Filesystem**      | `readOnlyRootFilesystem: true` (Kubernetes) / `read_only: true` (`hpc-worker` in Compose) with memory-backed `/tmp` (`emptyDir` / `tmpfs: /tmp:rw,noexec,nosuid,size=512m`)            | Control plane & compute workers                                           | Blocks persistent runtime tampering of binaries, shared libraries, and WASM kernels           |
| **Dropped Linux Capabilities**     | `capabilities.drop: ["ALL"]` / `cap_drop: [ALL]`, `allowPrivilegeEscalation: false`, `no-new-privileges:true`                                                                          | All containers                                                            | Eliminates `CAP_NET_RAW`, `CAP_SYS_ADMIN`, and setuid escalation vectors                      |
| **Seccomp Profile**                | `seccompProfile.type: RuntimeDefault`                                                                                                                                                  | Pod & container securityContext                                           | Restricts container syscalls to the container runtime's default allowlist                     |
| **ServiceAccount Token Isolation** | `automountServiceAccountToken: false`                                                                                                                                                  | `modelscript-appliance` & `modelscript-hpc-worker` ServiceAccounts & Pods | Prevents pods from reading or abusing Kubernetes API credentials from `/var/run/secrets`      |
| **Zero-Egress `NetworkPolicy`**    | `modelscript-appliance-zero-egress` & `modelscript-hpc-worker-zero-egress` (`ingress: []`, cluster-internal DNS/control-plane egress only); Compose `appliance-net` (`internal: true`) | Namespace `modelscript-system`                                            | Blocks all external internet egress and blocks unsolicited inbound traffic to compute workers |
| **Sandbox Worker Isolation**       | Bubblewrap (`bwrap`) with `--unshare-net`, `--ro-bind / /`, `--cap-drop ALL`, memory/wall-clock watchdogs                                                                              | Native C FMU / simulation workers                                         | Isolates untrusted third-party binary FMUs and native solvers from host network and storage   |

---

## Offline Ed25519 Licensing & RS256 OIDC Workload Auth

### Offline Ed25519 Licensing (`msx_lic_...`)

Enterprise deployments never contact an external licensing server:

1. **Token Structure**: Licenses use the self-contained format `msx_lic_<payloadBase64Url>.<ed25519SigBase64Url>` provided via `MSX_LICENSE_KEY` or `MSX_LICENSE_FILE`.
2. **Local Cryptographic Verification**: In `NODE_ENV=production` or `MSX_LICENSE_ENFORCE=true`, `@modelscript/ee` verifies the Ed25519 signature locally against the embedded `PRODUCTION_ENTERPRISE_PUBLIC_KEY_PEM` (or an organization-pinned `MSX_LICENSE_PUBLIC_KEY`), checks entitlement flags (`airgap_compliance`, `saml_oidc_sso`, `slurm_hpc`, `dhf_attestation`, `digital_thread_governance`, etc.), checks the revocation list, and enforces monotonic clock rollback protection.
3. **Offline Minting & Audit**: Air-gapped key management and token verification use `npm run ee:keygen`, `npm run ee:sign-license`, and `npm run ee:verify-license` without any network calls.

### Short-Lived CI Workload Authentication (`POST /api/v1/ee/ci-tokens/exchange-oidc`)

To avoid storing static long-lived API secrets in CI/CD variable stores, Enterprise Edition supports **OIDC Workload Identity federation** alongside scoped HMAC-SHA256 CI service tokens (`msx_ci_<payload>.<sig>`):

1. **RS256 JWKS Workload Exchange (`POST /api/v1/ee/ci-tokens/exchange-oidc`)**:
   - A CI/CD runner (GitHub Enterprise Actions or self-hosted GitLab CI) requests a short-lived OIDC ID token (`idToken`) from its runner metadata service and exchanges it at `POST /api/v1/ee/ci-tokens/exchange-oidc`.
   - ModelScript verifies the asymmetric **RS256** signature completely offline against the pre-pinned RSA public keys in `MSX_CI_OIDC_JWKS_JSON` and evaluates strict workload policy claims (`MSX_CI_OIDC_ALLOWED_ISSUERS`, `MSX_CI_OIDC_AUDIENCE`, `exp`/`nbf`, `MSX_CI_OIDC_ALLOWED_REPOSITORIES` against `repository` / `project_path`, and `MSX_CI_OIDC_PROTECTED_ONLY` against `ref_protected` / `ref`).
   - On success, the endpoint mints a short-lived (capped at `3600` seconds), repository-restricted `msx_ci_...` bearer token scoped strictly to the requested actions (`ci:gate`, `airgap:verify`, `hpc:sweep:submit`, `dossier:read`).
2. **Manual Minting & Verification (`POST /api/v1/ee/ci-tokens/mint` & `/verify`)**:
   - For isolated runners without OIDC issuers, administrators or auditors (requiring the `saml_oidc_sso` entitlement) can mint scoped `msx_ci_...` tokens with explicit `sub`, `scopes`, `orgId`, `repoAllowlist`, and `ttlSeconds` (default `3600`), and verify tokens offline or via `POST /api/v1/ee/ci-tokens/verify`.
   - Downstream CLI commands (`MODELSCRIPT_CI_TOKEN`) and API calls (`Authorization: Bearer <token>` or `X-MSX-CI-Token` + `X-MSX-CI-Repo`) enforce both scope and repository allowlist checks per request.

---

## Regulatory Controls Matrix

See [Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance#infosec-regulatory-control-mapping) for container-flag mappings. The matrix below summarizes procurement and audit controls across regulated industries:

| Control Domain                         | FERC CEII (`18 CFR § 388.113`)                                                                                                                           | NERC CIP-007 (Systems Security Management)                                                                                 | ITAR / EAR (`22 CFR Parts 120–130`)                                                                 | FDA `21 CFR Part 11` (Electronic Records)                                                          |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| **Data Residency & Perimeter**         | Zero internet egress (`AIRGAP_ENFORCED=true`, `NetworkPolicy`, `internal: true`); CEII watermarks and headers (`X-CEII-Compliance: FERC-18-CFR-388.113`) | Aligns with Electronic Security Perimeter (CIP-005) and blocks outbound telemetry/CDNs                                     | Prevents unauthorized cross-border transmission of controlled technical data                        | Isolates GxP/DHF verification pipelines inside validated customer VPCs or enclaves                 |
| **System Integrity & Least Privilege** | Immutable `readOnlyRootFilesystem: true`, `cap_drop: [ALL]`, non-root UID `10001`                                                                        | Minimizes active ports/services (`:8080` only), enforces seccomp `RuntimeDefault`, disables `automountServiceAccountToken` | Prevents runtime modification of toolchain binaries processing ITAR artifacts                       | Preserves validated, deterministic execution state across compiler and solver builds               |
| **Identity & Access Control**          | Enterprise SAML 2.0 / OIDC SSO, mandatory admin 2FA, organization RBAC                                                                                   | Enforces non-shared operator identities, 15-min Step-Up Sudo (`REQUIRE_ADMIN_SUDO=true`), scoped `msx_ci_*` tokens         | Restricts CI pipelines via `repoAllowlist` and OIDC `allowedRepositories` / `protectedBranchesOnly` | Unique user attribution (`actorId`), TOTP 2FA, and signed electronic attestations (`msx dhf`)      |
| **Cryptographic Audit & Provenance**   | SHA-256 `bundle-manifest.json` verification (`503` fail-closed on tamper)                                                                                | Hash-chained SQLite WAL audit ledger (`msx db verify`, `/api/v1/admin/audit-logs/verify`)                                  | Cryptographic provenance for offline stdlib/PDK transfers across air gaps                           | Unbroken SHA-256 Merkle chain (`previousAttestationHash`) for DHF dossiers and verification proofs |
| **Machine-Readable Audit Evidence**    | Grid Gatekeeper Scorecards & NERC RSAW dossiers                                                                                                          | NIST OSCAL 1.1 `assessment-results`, SARIF 2.1.0, JUnit XML                                                                | Self-contained CSP-strict `report.html` and SHA-256 `dossier.json`                                  | Signed `design-history-file.html` / `.md` bundles (`msx dhf export` & `msx dhf audit`)             |

---

## InfoSec Pilot Questionnaire FAQ

### 1. Does ModelScript phone home for licensing, telemetry, or CDN assets?

**No.** In Enterprise Appliance mode (`AIRGAP_ENFORCED=true`, `ENTERPRISE_APPLIANCE=true`, `FEDERATION_MODE=disabled`), zero outbound HTTP, DNS, telemetry, update-check, or CDN requests are made. Offline Ed25519 licenses (`msx_lic_...`) verify locally, standard libraries load from the SHA-256 verified offline bundle volume, and HTML reports carry `script-src 'none'` with zero external URLs.

### 2. What customer data leaves our network during a 30-day pilot?

**None**, when you deploy the self-hosted Enterprise Appliance (`ghcr.io/modelscript/appliance`) or CLI (`ghcr.io/modelscript/cli-ee`) inside your VPC, intranet, or disconnected enclave. Models, simulation trajectories, and compliance dossiers remain in your local `modelscript-ceii-vault-pvc` or Git repositories.

### 3. How are AI agents and MCP tools constrained in regulated environments?

ModelScript's compiler, linter, and simulation solvers are 100% deterministic and do not require an LLM. If you enable optional AI agent workflows or the Hosted MCP Gateway (`/api/v1/mcp`), the Kubernetes appliance manifest routes inference strictly to an **intra-namespace local endpoint** (`OLLAMA_BASE_URL=http://ollama.modelscript-system.svc.cluster.local:11434`), while `NetworkPolicy` blocks all external LLM API calls. Every MCP tool invocation is logged to the hash-chained audit ledger. See [AI Agents & MCP Workflows](/guide/ai-agents).

### 4. How are third-party binary FMUs and native solvers isolated?

Unverified C99 or binary `.fmu` models execute inside Bubblewrap (`bwrap`) sandboxes (`--unshare-net`, read-only root filesystem, memory-backed `/tmp`, `--cap-drop ALL`, wall-clock and memory watchdogs) or inside WebAssembly linear-memory workers where host filesystem and socket APIs are absent. See [Export & Exchange Formats](/reference/export-formats).

### 5. How is open-source vs. commercial licensing structured for procurement?

ModelScript uses a strict **open-core** boundary:

- **Community Edition (`MSX_EDITION=ce`, `ghcr.io/modelscript/api-ce`)**: Licensed under **`AGPL-3.0-or-later`**; physically omits the `ee/` directory.
- **Enterprise Edition (`MSX_EDITION=ee`, `ghcr.io/modelscript/appliance`, `ghcr.io/modelscript/api-ee`)**: Commercial subsystems in `ee/` (`@modelscript/ee`) are licensed under **`LicenseRef-ModelScript-Enterprise`**, governed by a commercial enterprise agreement and verified offline via `MSX_LICENSE_KEY`. See [Platform Administration](/guide/administration) and [Security Policy](/security).

### 6. How do security teams verify air-gap integrity after artifact transfer?

Run the automated deployment manifest and `--network=none` container smoke test (`npx tsx scripts/ops/verify-airgap-zero-egress.ts --docker`), then query `GET /api/v1/compliance/airgap/self-test` with an `airgap:verify`-scoped token. Any missing or altered file in the offline stdlib/PDK bundle triggers an immediate HTTP `503` fail-closed response listing the exact affected file paths.

### 7. Do internal models, RLVR rollouts, or compiled datasets ever train external AI models or exit our enclave?

**Never.** When organizations use `msx dataset compile` and `msx rlvr-serve` inside the Air-Gapped Enterprise Appliance (`AIRGAP_ENFORCED=true`, `FEDERATION_MODE=disabled`), all pre-training shards, post-training RLVR trajectories, model checkpoints, and Croissant JSON-LD lineage manifests remain strictly inside your enclave storage (`modelscript-ceii-vault-pvc` or internal Slurm shared volumes). Package and dataset manifests enforce explicit tenant-scoped `allowRag`, `allowPretrain`, and `allowPosttrain` governance flags recorded in the hash-chained audit ledger. See [RLVR, Certified Datasets & Compact SLMs](/guide/rlvr-and-slm).
