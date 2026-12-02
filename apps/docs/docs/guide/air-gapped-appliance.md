---
title: Air-Gapped Enterprise Appliance
description: Deploy ModelScript Enterprise Edition in zero-egress networks with offline Ed25519 licensing, SHA-256 stdlib bundles, and automated zero-egress verification.
---

# Air-Gapped Enterprise Appliance

The **ModelScript Air-Gapped Enterprise Appliance** packages the Enterprise Hub control plane (`modelscript-appliance`) and optional isolated compute workers (`modelscript-hpc-worker`) for zero-egress intranets, classified cleanrooms, defense enclaves, and regulated utility networks. All compilation, verification, parameter sweeps, and web UI assets execute locally with outbound federation, telemetry, and external CDNs disabled at startup.

> [!IMPORTANT]
> **Fail-Closed Posture & Offline Licensing**:
> Enterprise Edition (`MSX_EDITION=ee`) verifies your `MSX_LICENSE_KEY` offline using an Ed25519 public key (`MSX_LICENSE_ENFORCE=true`) and enforces `AIRGAP_ENFORCED=true` and `ENTERPRISE_APPLIANCE=true`. If any file in `MSX_AIRGAP_OFFLINE_BUNDLE_DIR` fails its SHA-256 integrity check against `bundle-manifest.json`, `/api/v1/compliance/airgap/self-test` immediately fails closed with HTTP `503 Service Unavailable`.

---

## Zero-Egress Architecture

The deployment isolates ingress authentication, the control plane, and pull-based HPC simulation workers inside a strict zero-egress boundary (`appliance-net` with `internal: true` in Docker Compose, or `NetworkPolicy` resources in Kubernetes) while mounting standard libraries and open PDKs from a read-only offline bundle volume.

```mermaid
flowchart TB
    Internet["External Internet / Public Registries (Blocked)"]

    subgraph Enclave["Zero-Egress Enclave Boundary"]
        Proxy["Intranet Reverse Proxy / IdP (TLS + SAML 2.0 / OAuth2-Proxy)"]

        subgraph ControlPlane["Control Plane (modelscript-appliance)"]
            Appliance["modelscript-appliance (:8080, AIRGAP_ENFORCED=true)"]
            VaultPVC["Encrypted Vault Storage (modelscript-ceii-vault-pvc / RWO)"]
            Appliance --- VaultPVC
        end

        subgraph ComputePlane["Compute Plane (Internal Network / NetworkPolicy)"]
            Worker["modelscript-hpc-worker (UID 10001, readOnlyRootFilesystem)"]
        end

        BundlePVC["Read-Only Offline Bundle PVC (modelscript-offline-bundle-pvc, :ro)"]

        Proxy -->|"HTTPS / Trusted Headers"| Appliance
        Worker -->|"Internal Egress Only (:8080)"| Appliance
        Appliance -.->|"Reads SHA-256 Manifest"| BundlePVC
        Worker -.->|"Reads Stdlib & PDKs (:ro)"| BundlePVC
    end

    ControlPlane -.->|"Zero Internet Egress (internal: true / NetworkPolicy)"| Internet
    ComputePlane -.->|"Zero Internet Egress (Pull-Only, Ingress: [])"| Internet
```

---

## 4-Step Disconnected Deployment Runbook

### Step 1: Package Offline Stdlib & PDK Bundle

On an internet-connected staging workstation or build bastion inside your CI pipeline, generate a deterministic offline asset bundle with a SHA-256 `bundle-manifest.json`:

```bash
# Package built-in Modelica/SysML v2 standard libraries and open PDKs (SKY130, GF180MCU, IHP SG13G2)
msx ci airgap-bundle --preset stdlib-core --out ./offline-bundle

# Or package a custom local library directory
msx ci airgap-bundle --source ./enterprise-libraries --out ./offline-bundle
```

`--preset stdlib-core` collects `packages/pdk-sky130/assets`, `packages/pdk-gf180mcu/assets`, `packages/pdk-ihp-sg13g2/assets`, `languages/sysml2`, and `languages/modelica`, computing per-file SHA-256 digests and byte sizes into `./offline-bundle/bundle-manifest.json`. Transfer `./offline-bundle` alongside your exported container images (`ghcr.io/modelscript/appliance` and `ghcr.io/modelscript/hpc-worker`) across the air gap.

### Step 2: Mint an Offline Ed25519 License

Generate or verify an offline Ed25519 license key (`msx_lic_<PAYLOAD>.<SIGNATURE>`) using the `@modelscript/ee` license CLI (`ee/src/cli/license-cli.ts`)—no online activation server is ever contacted:

```bash
# 1. (Optional) Generate an internal Ed25519 signing keypair in .keys/
npm run ee:keygen -- --out-dir=.keys

# 2. Mint a signed offline appliance license token
npm run ee:sign-license -- \
  --private-key=.keys/msx-license-private.pem \
  --org="Acme Grid Operations" \
  --tier=appliance \
  --seats=50 \
  --days=365 \
  --out=.keys/acme-appliance.license.json

# 3. Verify the signed token offline before moving it to the enclave
npm run ee:verify-license -- msx_lic_<PAYLOAD>.<SIGNATURE>
```

### Step 3: Deploy with Docker Compose or Kubernetes

#### Option A: Docker Compose (`ee/deploy/docker-compose.yml`)

[`ee/deploy/docker-compose.yml`](https://github.com/modelscript/modelscript/blob/main/ee/deploy/docker-compose.yml) defines the hardened `modelscript-appliance` service, the optional `hpc-worker` (`--profile appliance-hpc`), and the internal-only bridge network `appliance-net` (`internal: true`):

```bash
# Export required secrets and license key (never commit to Git)
export MSX_LICENSE_KEY="msx_lic_<PAYLOAD>.<SIGNATURE>"
export JWT_SECRET="$(openssl rand -hex 32)"

# Populate the offline-bundle volume from ./offline-bundle, then launch appliance + HPC worker
docker compose -f ee/deploy/docker-compose.yml --profile appliance-hpc up -d
```

Key Docker Compose hardening controls:

- `appliance-net` sets `internal: true` to block external container egress.
- `AIRGAP_ENFORCED=true`, `ENTERPRISE_APPLIANCE=true`, `FEDERATION_MODE=disabled`, and `MSX_FEDERATION_MODE=disabled` disable telemetry, external CDNs, and ActivityPub federation.
- `offline-bundle` is mounted read-only at `/var/lib/modelscript/offline-bundle:ro`.
- `hpc-worker` runs non-root (`user: "10001:10001"`), with `read_only: true`, memory-backed `/tmp` (`tmpfs: /tmp:rw,noexec,nosuid,size=512m`), `cap_drop: [ALL]`, and `no-new-privileges:true`.

#### Option B: Hardened Kubernetes (`ee/deploy/kubernetes-appliance.yaml`)

[`ee/deploy/kubernetes-appliance.yaml`](https://github.com/modelscript/modelscript/blob/main/ee/deploy/kubernetes-appliance.yaml) provisions the `modelscript-system` namespace with `pod-security.kubernetes.io/enforce: "restricted"`, a single-replica `StatefulSet` for `modelscript-appliance`, a pull-based `Deployment` for `modelscript-hpc-worker`, and strict zero-egress `NetworkPolicy` manifests (`modelscript-appliance-zero-egress` and `modelscript-hpc-worker-zero-egress`):

```bash
# 1. Create the restricted namespace and runtime secrets
kubectl create namespace modelscript-system
kubectl -n modelscript-system create secret generic modelscript-enterprise-secrets \
  --from-literal=license-key="msx_lic_<PAYLOAD>.<SIGNATURE>" \
  --from-literal=jwt-secret="$(openssl rand -hex 32)" \
  --from-literal=audit-hmac-secret="$(openssl rand -hex 32)" \
  --from-literal=totp-encryption-key="$(openssl rand -hex 32)"

# 2. Pre-populate modelscript-offline-bundle-pvc (ReadOnlyMany) with ./offline-bundle

# 3. Apply the StatefulSet, HPC worker Deployment, PVCs, and zero-egress NetworkPolicies
kubectl apply -f ee/deploy/kubernetes-appliance.yaml
```

### Step 4: Verify Zero-Egress Posture & Fail-Closed Tamper Detection

Run the automated manifest and container smoke audit, then execute the authenticated runtime self-test against the live appliance:

```bash
# 1. Audit ee/deploy/ manifests and run a `--network=none` container smoke test
npx tsx scripts/ops/verify-airgap-zero-egress.ts --docker

# 2. Mint a short-lived, least-privilege `airgap:verify` CI service token
AIRGAP_TOKEN="$(curl -fsS -X POST http://127.0.0.1:8080/api/v1/ee/ci-tokens/mint \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -H "Content-Type: application/json" \
  -d '{"sub":"airgap-verifier","scopes":["airgap:verify"],"ttlSeconds":300}' | jq -r '.token')"

# 3. Run the runtime posture & SHA-256 offline bundle self-test (expects HTTP 200)
curl -fsS -i http://127.0.0.1:8080/api/v1/compliance/airgap/self-test \
  -H "Authorization: Bearer $AIRGAP_TOKEN"
```

A passing self-test returns HTTP `200` with `X-Airgap-Enforced: true`, `X-CEII-Compliance: FERC-18-CFR-388.113`, strict `Content-Security-Policy` headers, and `"ok": true` with `"bundleVerification": { "status": "pass", "tamperedFiles": [] }`.

#### Fail-Closed `503` Tamper Verification

To verify fail-closed tamper detection in a staging enclave, modify or delete any file listed in `bundle-manifest.json` inside the mounted bundle directory and re-query `GET /api/v1/compliance/airgap/self-test`:

```bash
# Expect HTTP 503 Service Unavailable with `"ok": false` and the modified path in `tamperedFiles`
curl -i http://127.0.0.1:8080/api/v1/compliance/airgap/self-test \
  -H "Authorization: Bearer $AIRGAP_TOKEN"
```

The endpoint immediately responds with HTTP `503`, `"status": "fail"`, `"checks": { "bundleIntegrity": { "ok": false } }`, and enumerates the exact `tamperedFiles` or `missingFiles` so automated admission gates or monitoring probes halt operations until the immutable bundle is restored.

---

## InfoSec & Regulatory Control Mapping

The table below maps the appliance's enforced technical controls to customer compliance programs across **FERC CEII**, **NERC CIP**, **ITAR**, and **FDA 21 CFR Part 11**.

| Technical Control                            | Implementation in ModelScript Appliance                                                                                                                                                              | FERC CEII (`18 CFR § 388.113`)                                                      | NERC CIP (`CIP-005 / 007 / 010 / 011 / 013`)                                                   | ITAR (`22 CFR Parts 120–130`)                                                          | FDA `21 CFR Part 11`                                                               |
| :------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------- |
| **`readOnlyRootFilesystem` / `read_only`**   | Immutable container root filesystem (`readOnlyRootFilesystem: true` in Kubernetes; `read_only: true` on `hpc-worker` in Compose) with memory-backed `/tmp`                                           | Prevents persistent tampering of CEII processing binaries                           | Supports CIP-007 & CIP-010 system integrity and baseline configuration control                 | Protects controlled technical-data toolchains from unauthorized runtime modification   | Preserves validated software state for electronic record generation                |
| **`cap_drop: [ALL]` & Non-Root**             | Drops all Linux capabilities (`cap_drop: [ALL]`), `allowPrivilegeEscalation: false`, `no-new-privileges:true`, `runAsNonRoot: true`, `RuntimeDefault` seccomp, `automountServiceAccountToken: false` | Enforces least-privilege runtime isolation around CEII workloads                    | Satisfies CIP-007 port/service/privilege minimization                                          | Reduces lateral-movement surface on export-controlled compute nodes                    | Enforces separation of system execution privileges from application roles          |
| **`NetworkPolicy` & Internal Bridge**        | `modelscript-appliance-zero-egress`, `modelscript-hpc-worker-zero-egress` (`ingress: []`, DNS/control-plane egress only), and Docker `appliance-net` (`internal: true`)                              | Keeps CEII grid models and results strictly inside the utility security perimeter   | Aligns with CIP-005 Electronic Security Perimeter (ESP) & interactive remote access boundaries | Prevents unauthorized cross-border network transmission of ITAR technical data         | Isolates GxP/DHF verification enclaves from untrusted external networks            |
| **CSP `default-src 'none'` on HTML Reports** | Standalone sweep HTML reports inject `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none';`; appliance API/UI enforces `default-src 'self'; object-src 'none';`          | Blocks outbound beacons or script exfiltration when inspecting CEII reports offline | Hardens browser-viewed artifacts against XSS and external resource fetches (CIP-007)           | Ensures exported technical-data summaries cannot phone home when opened locally        | Protects human-readable Part 11 review copies from dynamic script tampering        |
| **Ed25519 Offline Licenses**                 | `MSX_LICENSE_KEY` signed offline (`npm run ee:sign-license`) and verified locally via Ed25519 public key (`MSX_LICENSE_ENFORCE=true`)                                                                | Eliminates outbound license-server callouts from CEII enclaves                      | Supports disconnected operation inside CIP Electronic Security Perimeters                      | Avoids transmitting org/seat metadata across external networks                         | Maintains deterministic licensed validation state without cloud dependencies       |
| **SHA-256 `bundle-manifest.json`**           | `msx ci airgap-bundle` hashes every asset into `bundle-manifest.json`; `/api/v1/compliance/airgap/self-test` verifies all entries and fails closed (`503`) on mismatch                               | Verifies integrity of offline grid models and PDK dependencies                      | Supports CIP-010 configuration change management & CIP-013 supply-chain verification           | Provides cryptographic provenance for artifacts transferred across air gaps            | Establishes cryptographic record integrity for reference libraries and test inputs |
| **Scoped CI Service Tokens**                 | Short-lived HMAC-SHA256 `msx_ci_*` bearer tokens minted via `POST /api/v1/ee/ci-tokens/mint` with narrow scopes (`airgap:verify`, `ci:gate`), `orgId`, `repoAllowlist`, and `ttlSeconds`             | Limits automated pipeline access strictly to authorized CEII verification endpoints | Enforces CIP-007 least-privilege service authentication & time-bounded credentials             | Restricts automated CI access to explicitly allowlisted repositories and organizations | Supports unique automated identity attribution and time-bounded electronic access  |
