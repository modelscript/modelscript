---
title: Platform Administration & Enterprise Hub Guide
description: Self-hosting, RBAC, SSO/SAML, Git Smart HTTP, content-addressable package registry, Slurm HPC offload, and air-gapped appliance runbooks for ModelScript.
---

# Platform Administration & Enterprise Hub Guide

The **ModelScript Enterprise Hub** (`@modelscript/api`, `@modelscript/web`, and `@modelscript/ee`) provides a self-hostable or cloud-managed control plane for polyglot package management, Git Smart HTTP hosting, OMG SysML v2 / Semantic Web APIs, Slurm HPC simulation offload, operational digital twins, and cryptographically verifiable regulatory compliance.

> [!IMPORTANT]
> **Community (`MSX_EDITION=ce`), Flagship (`MSX_EDITION=fe`), and Enterprise Edition (`MSX_EDITION=ee`)**:
> The core package registry, Git server, GraphQL/SPARQL endpoints, and browser-side WebAssembly simulation runtime are licensed under **AGPL-3.0-or-later**. Subsystems located in `ee/` (`@modelscript/ee`) — including Corporate SAML/OIDC SSO & Org RBAC (`saml_oidc_sso`), Air-Gap NERC CIP / FERC CEII & ITAR/EAR Compliance (`airgap_compliance`), FDA 21 CFR Part 11 DHF Attestations (`dhf_attestation`), Server-Side Slurm HPC & Compute Billing (`slurm_hpc`), Operational Digital Twins & Historian (`digital_twins`), Digital Thread Governance (`digital_thread_governance`), OMG SysML v2 REST (`sysml2_omg_api`), Hosted MCP SSE Gateway (`mcp_sse_gateway`), Real-Time HIL Codegen (`hil_codegen`), and Enterprise PLM/CAE Connectors (`plm_connectors`) — are licensed under `LicenseRef-ModelScript-Enterprise` and verified offline via an Ed25519-signed `MSX_LICENSE_KEY`. Setting `MSX_EDITION=fe` runs Flagship Public-Database Mode (OAuth2-only login, zero-PII daily `.db.gz` snapshots, HKDF actor keys, and GitHub Sponsors HPC quotas with zero free server-side compute).

---

## 1. First-Run Install Wizard (`/setup`), Console & Staff RBAC

### First-Run Install Wizard (`/setup`) & Headless Bootstrap

When a new ModelScript instance is deployed without an existing administrator account (`needsSetup: true` on `GET /api/v1/instance/banner` and `GET /api/v1/setup/status`), the web UI displays a `[FIRST-BOOT SETUP]` banner and provides a guided 4-step **First-Run Install Wizard** at `/setup`:

1. **Deployment Architecture Profile & Migration Restore**:
   - **Community (Self-Hosted)**: `invite_only` registration with ActivityPub federation disabled by default (`federationMode: "disabled"` — toggleable in env via `FEDERATION_MODE=open` or in `/admin`).
   - **Enterprise (Corporate Intranet / Air-Gapped Appliance)**: `domain_allowlist` registration, outbound federation locked off, `14` hot backup retention.
   - **Public Flagship Hub**: `open` registration with anti-Sybil verification, `open` federation, `30` hot backup retention (`modelscript.net`).
   - **Optional Migration Restore**: Upload a Portable Instance Migration Bundle (`.json`) directly in Step 1 to clone settings, federation policies, feature flags, and quarantines from a prior instance.
2. **Founding Administrator Account**: Creates the initial `admin` user (`1,000` initial compute credits) and provisions Ed25519 instance keys plus RSA-2048 ActivityPub actor keys.
3. **Instance Identity, Registration & Federation Policy**: Configures NodeInfo 2.0/2.1 metadata, email domain allowlists, and moderation auto-quarantine thresholds.
4. **Starter Invites & Baseline Snapshot**: Generates initial invitation codes, records a `first-boot-baseline` SQLite hot backup (`VACUUM INTO` + SHA-256), signs the founding admin in, and **permanently locks** `POST /api/v1/setup/complete` (`403 Forbidden` on any subsequent calls).

For automated GitOps / Helm / Ansible / Docker Compose deployments, setting `ADMIN_INIT_USERNAME` and `ADMIN_INIT_PASSWORD` (or `AUTO_SEED_ADMIN=true`) alongside `DEPLOYMENT_PRESET` (`community`, `enterprise`, or `flagship`) bootstraps the founding administrator headlessly on boot, applies the tier branding and federation policies, provisions cryptographic keys, and permanently locks the setup wizard without requiring any manual interaction.

### Role-Based Access Control (RBAC)

Access to the Platform Administration Console (`/admin`) and `/api/v1/admin/*` endpoints is enforced via JWT authentication and tiered staff RBAC (`requireStaffRole`):

- **`admin`**: Full platform superuser privileges across all 10 Admin Console tabs (Moderation, Users & Credits, Analytics, Federation, DMCA & Quarantine, Audit Logs, Database & Backups, Feature Flags, Instance Settings & Invites, and System & License Posture).
- **`moderator`**: Trust & Safety access to the **Moderation Queue** (`/api/v1/admin/moderation/*`) and **Users & Governance** (`/api/v1/admin/users`, including User Forensic Dossiers). Cannot promote accounts to `admin`/`auditor` or mutate database/system settings.
- **`auditor`**: Read-only compliance inspector access to **Security & Audit Logs** (`/api/v1/admin/audit-logs`, hash-chain verification), **Analytics & Traffic** (`/api/v1/admin/analytics`), **System Health** (`/api/v1/admin/system`), and **Enterprise Compliance Posture** (`/api/v1/admin/ee/posture`).
- **`user` / Organization Roles (`owner`, `admin`, `member`, `billing`, `viewer`)**: Scoped access within `/api/v1/organizations/:org` namespaces.

### Instance Admin Console Tabs (`/admin`)

1. **Moderation Queue**: Enriched forensic snapshots, keyboard-driven triage (`j`/`k` navigate, `x` select, `r` resolve, `d` dismiss), bulk resolution, content warnings (`mark_sensitive`), ActivityPub `Delete` tombstone broadcast, outbound `Flag` forwarding, and automated report-threshold quarantine (`autoQuarantineReportThreshold`).
2. **Users & Governance**: Global status breakdown (`active`, `frozen`, `suspended`, `admins`, `moderators`, `auditors`), role promotion (`user` | `moderator` | `auditor` | `admin`), session token revocation, HPC compute credit grants/deductions (`POST /api/v1/admin/users/:id/credits`), and slide-over **User Forensic Dossiers** (`GET /api/v1/admin/users/:id/forensics`).
3. **Analytics & Traffic**: First-party privacy-preserving pageview rollups across `web` and `docs` surfaces, bot filtering, geographic heatmaps, and retention pruning.
4. **Federation Domains & S2S Queue**: Domain policy tiers (`allow`, `silence`, `suspend`), consortium `allowlist` mode, Mastodon/Oliphant CSV & JSON blocklist import/export, live WebFinger + NodeInfo peer connectivity tester, S2S JSON payload inspector, and ActivityPub `Move` (`alsoKnownAs`) migration broadcast.
5. **DMCA & Universal Resource Quarantine**: Public statutory takedown intake (`POST /api/v1/admin/dmca/notices`), universal resource quarantine across `post`, `package`, `repository`, and `artifact` targets, 17 U.S.C. § 512(g) counter-notice filing (14-day statutory window), and one-click restoration.
6. **Security & Audit Logs**: Cryptographic SHA-256 hash-chained audit ledger (`GET /api/v1/admin/audit-logs/verify`) with hash-preserving GDPR IP redaction (`POST /api/v1/admin/audit-logs/redact-expired`, replacing expired raw IPs with `REDACTED:<ipToken>` without breaking chain verification).
7. **Database, Backups & Migration**: Live schema migration dry-run/upgrade, `PRAGMA` relational & physical integrity checks, online SQLite WAL `VACUUM INTO` snapshots with SHA-256 checksums, `.db` snapshot download, point-in-time online restore (with automatic `pre-restore` safety snapshot), retention pruning, and portable instance migration bundles (`/api/v1/admin/bundle/export` & `/import`).
8. **Instance Settings & Registration Invites**: Dynamic NodeInfo 2.0/2.1 branding (`instanceName`, `instanceDescription`, `contactEmail`), registration policy (`open`, `invite_only`, `domain_allowlist`, `closed`), multi-use registration invite codes with initial compute credit and role grants, and a live global announcement / multi-tiered maintenance mode banner (`/api/v1/instance/banner`).
9. **System Health & Enterprise Posture**: Live storage & SQLite WAL telemetry, HPC job queue counters, GeoIP/Mailer readiness, and (in Enterprise Edition) Air-Gap / FERC CEII / ITAR compliance posture.

### Multi-Tiered Maintenance Mode, Step-Up Sudo & Prometheus Metrics

- **Multi-Tiered Maintenance Mode (`off` | `scheduled` | `read_only` | `lockdown`)**:
  - Configurable dynamically via `PATCH /api/v1/admin/settings` (`maintenanceMode` and `maintenanceEta`) or via environment variables (`MSX_MAINTENANCE_MODE`, `MSX_MAINTENANCE_ETA`).
  - `scheduled` surfaces a countdown banner on `/api/v1/instance/banner`; `read_only` blocks non-admin `POST`/`PUT`/`PATCH`/`DELETE` requests with `503 Service Unavailable` and `Retry-After` headers while keeping read/download routes online; `lockdown` restricts all non-admin traffic during major maintenance windows.
- **Step-Up Sudo Mode (`POST /api/v1/admin/sudo/verify` & `REQUIRE_ADMIN_SUDO=true`)**:
  - Re-verifies the administrator's password or TOTP code and mints a 15-minute `admin_sudo` JWT token (`X-Admin-Sudo-Token`) required when `REQUIRE_ADMIN_SUDO=true` for high-impact mutations (role changes, database restores, bundle imports, and DMCA restorations).
- **Prometheus & OpenMetrics Telemetry (`GET /api/v1/admin/metrics`)**:
  - Exposes real-time instance metrics in standard Prometheus `text/plain; version=0.0.4` format (`modelscript_process_memory_bytes`, `modelscript_db_size_bytes`, `modelscript_users_total`, `modelscript_packages_total`, `modelscript_federation_activities_total`, `modelscript_hpc_jobs_total`, `modelscript_moderation_open_reports`).

### Headless CLI Database, Diagnostics & Backup Management (`msx db`)

```bash
msx db status                                  # View current schema version and pending migrations
msx db upgrade [--dry-run]                     # Apply pending migrations with automatic pre-flight snapshot
msx db verify                                  # Run PRAGMA foreign_key_check & integrity_check
msx db doctor                                  # Deep health check (SQLite, audit hash-chain, disk headroom)
msx db support-bundle --file support.json      # Export redacted diagnostic support bundle (zero secrets)
msx db backup [--label pre-release]            # Create online SQLite WAL snapshot with SHA-256 digest
msx db backups                                 # List available snapshots, sizes, and SHA-256 digests
msx db restore --file modelscript-backup-..db  # Verify integrity & perform online point-in-time restore
msx db prune [--keep 7]                        # Prune older snapshots while retaining latest N
msx db export-bundle --file bundle.json        # Export portable instance migration bundle + snapshot
msx db import-bundle --file bundle.json        # Import settings, federation rules, flags & quarantines
```

---

## 2. Runtime Feature Flags & Progressive Rollouts

ModelScript includes an in-memory and database-backed **Feature Flag Engine** (`apps/api/src/services/feature-flag-service.ts`) that allows operators to toggle experimental compilers, cloud solvers, or UI capabilities at runtime without redeploying containers.

### Flag Evaluation Precedence

1. **Environment Variable Override**: Setting `FEATURE_FLAG_<UPPER_SNAKE_KEY>=true|false` (for example, `FEATURE_FLAG_WEBGPU_CLOUD_SOLVER=true`) overrides database state for deterministic staging/CI configuration.
2. **Role Gate (`allowedRoles`)**: If a flag specifies `allowedRoles` (e.g., `["admin", "moderator"]`), only authenticated users holding one of those roles receive `true`.
3. **Deterministic Percentage Rollout (`rolloutPercentage`)**: When `0 < rolloutPercentage < 100`, the service computes a deterministic hash over `(flagKey, userId)` so a given user receives a consistent cohort experience across sessions.

### Administrative Flag Endpoints

| Method & Endpoint                | Access        | Description                                                                                                                                                          |
| :------------------------------- | :------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/flags`              | Public / User | Evaluate all feature flags for the current caller's `userId` and `role`.                                                                                             |
| `GET /api/v1/admin/flags`        | `admin`       | List all registered feature flags with full rollout metadata, role gates, and environment override states.                                                           |
| `PATCH /api/v1/admin/flags/:key` | `admin`       | Dynamically update `enabled` (`boolean`), `rolloutPercentage` (`0`–`100`), `allowedRoles` (`string[]`), or `description`, and record an immutable admin audit event. |

---

## 3. Enterprise Authentication, SSO, 2FA & Bot Accounts

The authentication subsystem (`/api/v1/auth`, `/api/v1/auth/oidc/*`, `/api/v1/auth/2fa`, `/api/v1/users/me/bots`) supports defense-in-depth enterprise identity requirements:

- **OpenID Connect (OIDC) & SAML Enterprise SSO (`/api/v1/auth/oidc/*`)**: Connect Okta, Azure AD / Entra ID, Keycloak, or Google Workspace identity providers with automatic Just-in-Time (JIT) organization provisioning and group-to-role mapping.
- **TOTP Two-Factor Authentication (`/api/v1/auth/2fa`)**: RFC 6238 Time-Based One-Time Password enrollment (QR code provisioning, backup recovery codes, and mandatory 2FA enforcement policies per organization).
- **Machine & CI/CD Bot Accounts (`/api/v1/users/me/bots`)**: Provision scoped, non-interactive service accounts bearing `ms_bot_*` API tokens with granular permissions (`package:read`, `package:publish`, `cloud:dispatch`, `mcp:invoke`, `dhf:export`) and automatic token rotation schedules.
- **Signed Outbound Webhooks (`/api/v1/webhooks`)**: Subscribe external CI/CD pipelines to workspace events (`package.published`, `simulation.completed`, `verification.failed`, `twin.anomaly_detected`) signed with HMAC-SHA256 (`X-ModelScript-Signature-256`).

---

## 4. Native Git Smart HTTP Server & Content-Addressable Registry

The Hub integrates both a **Git Smart HTTP Backend** and a **Signed Content-Addressable Package Registry**:

### Native Git Smart HTTP Server (`/git/:namespace/:project`)

Engineers can clone, fetch, branch, and push polyglot model repositories using standard `git` clients over HTTPS:

```bash
git clone https://hub.example.com/git/aerospace/flight-control.git
```

- Supports `git-upload-pack` (`GET /info/refs?service=git-upload-pack`) and `git-receive-pack` (`POST /git-receive-pack`) authenticated via Basic Auth (`username` + PAT or `ms_bot_*` token).
- Pre-receive hooks optionally enforce zero-error `msx lint` checks and Digital Thread correspondence verification before accepting pushes to protected branches.

### Cryptographic Package Signing & Multi-Lens Manifests (`/api/v1/packages`)

Every package published via `msx publish` is stored in a SHA-256 Content-Addressable Storage (CAS) blob store and signed with the publisher's **Ed25519** private key:

- **Integrity & Provenance**: `msx install` validates both the SHA-256 tarball digest against `modelscript.lock` and the Ed25519 signature against the registry's public keyring (`--frozen-lockfile` / `--offline` for strict deterministic builds).
- **Multi-Lens Manifest Projection (`GET /api/v1/packages/:name/:version?lens=<lens>`)**: The registry dynamically projects any `modelscript.yaml` package manifest into three industry interoperability schemas on the fly:
  - `?lens=npm`: Standard Node/NPM-compatible package metadata for JavaScript/TypeScript tooling.
  - `?lens=aas`: **IDTA Asset Administration Shell (AAS v3.0)** JSON submodel descriptor containing `TechnicalData` and `SimulationModels` (FMU) references.
  - `?lens=okh`: **DIN SPEC 3105 / OSHWA Open Know-How (OKH v1.0)** hardware manifest exposing CAD/ECAD bill-of-materials, manufacturing files, and SPDX license metadata.

---

## 5. Standards-Compliant Systems & Semantic Web APIs

The Hub natively implements open MBSE and Semantic Web specifications so external enterprise tools can query models without proprietary adapters:

| API Surface                 | Base Path                             | Standard / Capabilities                                                                                                                                                                                                              |
| :-------------------------- | :------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OMG SysML v2 REST API**   | `/api/v1/sysml2` (and root `/` alias) | Implements the **OMG Systems Modeling API and Services v2.0** specification: `/projects`, `/projects/{id}/commits`, `/projects/{id}/branches`, `/projects/{id}/tags`, `/projects/{id}/commits/{cid}/elements`, and `/relationships`. |
| **GraphQL Library API**     | `/api/v1/libraries/graphql`           | Strongly typed GraphQL schema for querying packages, Modelica classes, ports, equations, physical units, and dependency graphs in a single round-trip.                                                                               |
| **W3C RDF Serialization**   | `/api/v1/libraries/rdf`               | Exports package and workspace ontologies as `text/turtle`, `application/ld+json`, or `application/n-triples`.                                                                                                                        |
| **W3C SPARQL 1.1 Endpoint** | `/api/v1/libraries/sparql`            | Executes SPARQL 1.1 `SELECT`, `CONSTRUCT`, and `ASK` queries with optional OWL 2 RL entailment reasoning over indexed engineering libraries.                                                                                         |
| **OSLC 3.0 & TRS 3.0**      | `msx oslc serve` / `/api/v1/threads`  | Exposes OASIS OSLC Requirements (`oslc_rm`) and Architecture (`oslc_am`) catalogs with Tracked Resource Set (TRS 3.0) incremental change logs for IBM DOORS Next and Polarion synchronization.                                       |

---

## 6. Cloud Slurm HPC Offload, CAE Sweeps & Compute Credit Billing

When engineers run `msx simulate --cloud` or `msx cloud dispatch`, the Hub orchestrates containerized batch execution across Slurm HPC clusters or Kubernetes GPU pools:

- **Cloud Simulation & CAE Endpoints (`/api/v1/cloud` & `/api/v1/cae`)**:
  - Dispatches single-run stiff DAE simulations, multi-thousand-run Monte Carlo ensembles, SU2 CFD runs, and CalculiX FEA jobs to isolated worker nodes.
  - Streams live progress events and solver logs via WebSockets (`/ws`) and persists output trajectories (`CSV`, `Parquet`, `VTK`, `FRD`) to S3-compatible object storage.
- **Compute Credit Wallet & Stripe Billing (`/api/v1/billing`)**:
  - Each user or organization maintains an ACID transactional **Compute Credit Wallet**.
  - Job submission places a pre-authorization hold (`reserveCredits`) based on the requested hardware profile (`standard`, `high-memory`, `gpu-a100`, `hpc-mpi-64`, `emt-distributed-cluster`); upon completion or cancellation (`msx cloud cancel`), exact wall-clock consumption is settled and unused credits are refunded.
  - Supports self-service credit top-ups via Stripe Checkout webhooks (`/api/v1/billing/webhook`) or manual enterprise quota allocation by platform admins.

---

## 7. Digital Thread Hash-Chained Audit Ledger & Operational Digital Twins

For safety-critical industries (aerospace DO-178C, automotive ISO 26262, medical FDA 21 CFR Part 11 / 820, and nuclear IEC 61513), the Hub maintains a tamper-evident digital thread and live twin telemetry pipeline:

### Cryptographic Hash-Chained Audit Ledger (`/api/v1/threads/audit-log`)

Every mutation to a requirement, model equation, TGG alignment link, verification proof, or administrative setting is appended to a hash-chained SQLite WAL audit ledger where each record $k$ chains its cryptographic digest to the previous record:

$$H_k = \text{SHA256}\bigl(H_{k-1} \;\|\; \text{timestamp}_k \;\|\; \text{actorId}_k \;\|\; \text{action}_k \;\|\; \text{payloadHash}_k\bigr)$$

| Symbol                 | Meaning                                                              | Units / Domain     |
| :--------------------- | :------------------------------------------------------------------- | :----------------- |
| $H_k, H_{k-1}$         | SHA-256 chain digests for audit record $k$ and its predecessor $k-1$ | 256-bit hex string |
| $\text{timestamp}_k$   | UTC timestamp when record $k$ was committed                          | ISO-8601 string    |
| $\text{actorId}_k$     | Authenticated user or service-account identifier                     | UUID / string      |
| $\text{action}_k$      | Mutation event type (e.g., `CREATE_LINK`, `VERIFY_PROOF`)            | Enum / string      |
| $\text{payloadHash}_k$ | SHA-256 digest of the canonicalized JSON mutation payload            | 256-bit hex string |
| $\|$                   | Deterministic string/byte concatenation operator                     | —                  |

Operators and external auditors can verify the unbroken integrity of the entire historical chain at any time via the CLI or REST API:

```bash
# Verify cryptographic hash-chain integrity across the SQLite WAL audit ledger
msx db verify

# Export and verify a signed Design History File (DHF) compliance archive
msx dhf export ./workspace -o release_v1.dhf.md
msx dhf audit release_v1.dhf.md
```

### Operational Digital Twins (`/api/v1/twins` & `/api/v1/instances`)

- **Asset Instance Registry (`/api/v1/instances`)**: Tracks serialized physical assets in the field (e.g., tail numbers, inverter serial IDs, or battery packs) bound to specific immutable commits of their ModelScript digital twin.
- **Live Telemetry & Drift Detection (`/api/v1/twins`)**: Ingests time-series sensor telemetry via REST/WebSockets, executes an online Extended Kalman Filter (EKF) / moving-horizon observer against the compiled WASM DAE arena, and triggers automated alerts when physical parameter drift or residual anomalies exceed safety thresholds.

---

## 8. Hosted MCP SSE Gateway (`/api/v1/mcp`)

Enterprise teams can connect cloud AI agents and internal copilot orchestrators directly to the Hub's **Hosted Model Context Protocol (MCP) Gateway**:

- **`GET /api/v1/mcp/sse`**: Authenticates via Bearer token (`JWT` or `ms_bot_*`) and opens a server-sent events transport session.
- **`POST /api/v1/mcp/messages`**: Dispatches any of the [{{metrics.mcpTools}} static MCP engineering tools](../reference/mcp-and-ide.md) inside sandboxed worker isolates with automatic compute credit metering and full audit-ledger logging of every AI tool invocation.

---

## 9. Deployment & Self-Hosting Runbook

ModelScript publishes distinct **Community Edition (`-ce`)** and **Enterprise Edition (`-ee`)** container images to GitHub Container Registry (`ghcr.io/modelscript/*`). Choose the deployment scenario below that matches your environment.

| Container Image                    |                      Edition                      |      `/app/ee` Included?      | Default Environment                                                                               | Target Scenario                                                          |
| :--------------------------------- | :-----------------------------------------------: | :---------------------------: | :------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------- |
| `ghcr.io/modelscript/api-ce`       |           **CE** (`AGPL-3.0-or-later`)            | **No** _(physically omitted)_ | `MSX_EDITION=ce`                                                                                  | Self-Hosted Community Edition                                            |
| `ghcr.io/modelscript/cli-ce`       |           **CE** (`AGPL-3.0-or-later`)            | **No** _(physically omitted)_ | `MSX_EDITION=ce`                                                                                  | Open-core CI/CD runner                                                   |
| `ghcr.io/modelscript/api-ee`       | **EE / FE** (`LicenseRef-ModelScript-Enterprise`) |            **Yes**            | `MSX_EDITION=ee` (or `fe`), `MSX_LICENSE_ENFORCE=true`                                            | Corporate EE Cluster (`ee`) & Flagship `modelscript.org` / `.net` (`fe`) |
| `ghcr.io/modelscript/cli-ee`       |   **EE** (`LicenseRef-ModelScript-Enterprise`)    |            **Yes**            | `MSX_EDITION=ee`, `MSX_LICENSE_ENFORCE=true`                                                      | Licensed Enterprise CI/CD & HIL codegen runner                           |
| `ghcr.io/modelscript/appliance`    |   **EE** (`LicenseRef-ModelScript-Enterprise`)    |            **Yes**            | `MSX_EDITION=ee`, `MSX_LICENSE_ENFORCE=true`, `ENTERPRISE_APPLIANCE=true`, `AIRGAP_ENFORCED=true` | Single-container Air-Gapped Intranet Appliance (`:8080`)                 |
| `ghcr.io/modelscript/web`          |                      Shared                       |              N/A              | Nginx SPA (`/`) + Docs (`/docs`) + IDE (`/ide`)                                                   | Self-hosted Web UI & Documentation Portal                                |
| `ghcr.io/modelscript/web-flagship` |                      Shared                       |              N/A              | Dual-domain flagship SPA (`modelscript.net` + `modelscript.org`)                                  | Official `modelscript.org` / `modelscript.net` cluster                   |
| `ghcr.io/modelscript/sim-runner`   |                      Shared                       |              N/A              | Rootless isolated simulation sidecar (`HPC_BACKEND=sidecar`)                                      | Sandboxed worker simulation execution                                    |

_(Release builds in `.github/workflows/release.yml` also publish specialized HPC/solver images: `hpc-worker`, `hpc-worker-cuda`, `solver-calculix`, and `solver-su2`.)_

---

### Scenario A: Self-Hosted Community Edition (`MSX_EDITION=ce`)

For individual engineers, universities, and open-source teams running under **GNU AGPLv3** without a commercial license key:

- Uses `ghcr.io/modelscript/api-ce:latest` (which physically excludes `/app/ee`) or sets `MSX_EDITION=ce`.
- Includes the full {{metrics.languages}}-format polyglot compiler, browser-side WebAssembly DAE simulation engine, local package registry, public repositories, GraphQL/RDF queries, Studio workbench, and the core **Instance Admin Console** (`/admin` and `/api/v1/admin/*` for content moderation, federation domain governance, DMCA takedowns, audit logs, and online SQLite backups).
- Enterprise-only and server-side HPC endpoints (`/api/v1/ee/*`, `/api/v1/admin/stats`, `/api/v1/admin/ee/*`, `/api/v1/organizations`, `/api/v1/cae`, `/api/v1/cloud`, `/api/v1/hpc`, `/api/v1/simulate`, `/api/v1/physics`, `/api/v1/jobs`, `/api/v1/billing`, `/api/v1/twins`, `/api/v1/cosim`, `/api/v1/threads`, `/api/v1/sysml2`, `/api/v1/mcp`, `/api/v1/webhooks`, etc.) return `501 Not Implemented`.

```bash
# Option 1: Run the physically isolated Community Edition API container directly
docker run -d \
  --name modelscript-api-ce \
  -p 3001:3001 \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e AUDIT_HMAC_SECRET="$(openssl rand -hex 32)" \
  -v modelscript-data:/app/apps/api/data \
  ghcr.io/modelscript/api-ce:latest

# Option 2: Run the full multi-container Community Edition stack (Caddy + API-CE + Web)
export JWT_SECRET="$(openssl rand -hex 32)"
export AUDIT_HMAC_SECRET="$(openssl rand -hex 32)"
export PUBLIC_DOMAIN=localhost
docker compose -f docker-compose.federated.yml up -d
# Or from root compose: docker compose --profile ce up -d
```

---

### Scenario B: Corporate Self-Hosted Enterprise Edition (`MSX_EDITION=ee`)

For regulated utilities, civil aerospace manufacturers, medical device companies, and enterprise engineering organizations holding a signed `msx_lic_<payloadBase64Url>.<ed25519SigBase64Url>` license key.

#### B.1 Single-Container Air-Gapped Intranet Appliance (Recommended for Isolated Enclaves / NERC CIP / Cleanrooms)

Bundles the API server, `@modelscript/ee`, Web SPA (ModelScript Editor & ModelScript Studio), Unified Documentation Portal (`/docs`), and ModelScript Studio into a single hardened container on port `8080` with zero outbound network dependencies:

```bash
# 1. On an internet-connected bastion, pull and export the appliance image for offline transfer
docker pull ghcr.io/modelscript/appliance:latest
docker save ghcr.io/modelscript/appliance:latest | gzip > modelscript-appliance.tar.gz

# 2. Inside the air-gapped enclave, load and start the appliance with your offline license token
docker load < modelscript-appliance.tar.gz

docker run -d \
  --name modelscript-appliance \
  --restart unless-stopped \
  -p 8080:8080 \
  -e MSX_EDITION=ee \
  -e MSX_LICENSE_ENFORCE=true \
  -e MSX_LICENSE_KEY="msx_lic_<PAYLOAD>.<SIGNATURE>" \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e AUDIT_HMAC_SECRET="$(openssl rand -hex 32)" \
  -e TOTP_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -v modelscript-data:/app/apps/api/data \
  -v modelscript-uploads:/app/apps/api/uploads \
  ghcr.io/modelscript/appliance:latest
```

Or via Docker Compose using [`ee/deploy/docker-compose.yml`](https://github.com/modelscript/modelscript/blob/main/ee/deploy/docker-compose.yml) or the root `appliance` profile:

```bash
export MSX_LICENSE_KEY="msx_lic_<PAYLOAD>.<SIGNATURE>"
export JWT_SECRET="$(openssl rand -hex 32)"
export AUDIT_HMAC_SECRET="$(openssl rand -hex 32)"
export TOTP_ENCRYPTION_KEY="$(openssl rand -hex 32)"
docker compose --profile appliance up -d
```

#### B.2 Corporate Multi-Container Stack (with Caddy TLS, MQTT Unified Namespace & TimescaleDB Historian)

For corporate intranet clusters running live Operational Digital Twins, distributed FMI/MQTT co-simulation, and TimescaleDB telemetry historians:

```bash
cp .env.production.example .env.enterprise
# Edit .env.enterprise:
#   PUBLIC_DOMAIN=modelscript.corp.internal
#   PUBLIC_URL=https://modelscript.corp.internal
#   MSX_EDITION=ee
#   MSX_LICENSE_ENFORCE=true
#   MSX_LICENSE_KEY=msx_lic_<PAYLOAD>.<SIGNATURE>
#   JWT_SECRET=<64-hex-secret>
#   AUDIT_HMAC_SECRET=<64-hex-secret>
#   TOTP_ENCRYPTION_KEY=<64-hex-secret>

# Ensure ./config/mosquitto.passwd is provisioned and TIMESCALE_PASSWORD is set in .env.enterprise
docker compose --env-file .env.enterprise --profile federated --profile historian up -d
```

#### B.3 Kubernetes StatefulSet Deployment

Apply the hardened Kubernetes manifest at [`ee/deploy/kubernetes-appliance.yaml`](https://github.com/modelscript/modelscript/blob/main/ee/deploy/kubernetes-appliance.yaml) (pre-configured as a single-writer `StatefulSet` (`replicas: 1`) with `runAsNonRoot: true`, `seccompProfile: RuntimeDefault`, RFC 1918 `TRUSTED_PROXY_IPS`, and a strict zero-egress `NetworkPolicy`):

```bash
kubectl create namespace modelscript-system
kubectl -n modelscript-system create secret generic modelscript-enterprise-secrets \
  --from-literal=license-key="msx_lic_<PAYLOAD>.<SIGNATURE>" \
  --from-literal=jwt-secret="$(openssl rand -hex 32)" \
  --from-literal=audit-hmac-secret="$(openssl rand -hex 32)" \
  --from-literal=totp-encryption-key="$(openssl rand -hex 32)"
kubectl apply -f ee/deploy/kubernetes-appliance.yaml
```

#### B.4 Verifying Enterprise License & Compliance Readiness

```bash
# Verify Ed25519 license status and enabled feature entitlements
curl -s http://localhost:8080/api/v1/ee/license/status | jq .

# Verify NERC CIP / FERC CEII air-gap compliance posture
curl -s http://localhost:8080/api/v1/compliance/airgap | jq .
```

---

### Scenario C: Official `modelscript.org` & `modelscript.net` Flagship Deployment (`MSX_EDITION=fe`)

`modelscript.org` and `modelscript.net` run on a shared multi-container **Flagship Edition** stack via [`docker-compose.yml`](https://github.com/modelscript/modelscript/blob/main/docker-compose.yml) + [`docker-compose.prod.yml`](https://github.com/modelscript/modelscript/blob/main/docker-compose.prod.yml) (`--profile flagship`) behind Caddy automatic multi-domain TLS (`PUBLIC_DOMAIN=modelscript.net`, `DOCS_DOMAIN=modelscript.org`). Flagship Edition enforces **Public-Database Mode**: zero-PII OAuth2 authentication, HKDF-derived ActivityPub actor keys (`MSX_MASTER_KEY`), daily SHA-256-verified `.db.gz` snapshots (`/open-data` and `/api/v1/public-db/*`), stdout-only audit logs, and GitHub Sponsors server-side HPC quotas (zero free server-side HPC; non-sponsors run browser WASM simulation). Host-based routing in Nginx serves the **Unified VitePress Documentation & PDF Manual** (`/` and `/docs`, `/guide/*`, `/network/*`, `/languages/*`, `/pricing`) on `modelscript.org` and the **ModelScript Network Federated Web SPA** (`/`, `/home`, `/explore`, `/packages`, `/repos`, `/editor`) on `modelscript.net`, alongside Studio (`/studio`, `/vscode`) and API (`/api/*`, `/git/*`).

#### C.1 Initial Server Provisioning (`/opt/modelscript`)

```bash
sudo mkdir -p /opt/modelscript/config
cd /opt/modelscript

# Copy docker-compose.yml, docker-compose.prod.yml, config/Caddyfile, config/mosquitto.conf, config/init-timescaledb.sql
cp .env.production.example .env.production
chmod 600 .env.production

# Edit .env.production to set production secrets for Flagship (MSX_EDITION=fe):
#   PUBLIC_DOMAIN=modelscript.net
#   DOCS_DOMAIN=modelscript.org
#   PUBLIC_URL=https://modelscript.net
#   CORS_ALLOWED_ORIGINS=https://modelscript.net,https://modelscript.org
#   DEPLOYMENT_PRESET=flagship
#   MSX_EDITION=fe
#   MSX_LICENSE_ENFORCE=true
#   MSX_LICENSE_KEY=<pre-minted modelscript-flagship Ed25519 token with slurm_hpc>
#   MSX_MASTER_KEY=<production-64-char-hex-secret; back up securely for HKDF actor keys>
#   JWT_SECRET=<production-64-char-hex-secret>
#   OAUTH_GITHUB_CLIENT_ID=... / OAUTH_GITHUB_CLIENT_SECRET=...
#   GITHUB_SPONSORS_TOKEN=<PAT with read:user/sponsorshipsAsMaintainer>
#   GITHUB_SPONSORS_LOGIN=<GitHub user/org slug receiving sponsorships>
#   GITHUB_SPONSORS_WEBHOOK_SECRET=<GitHub Sponsors webhook HMAC secret>
#   SIM_SIDECAR_TOKEN=<production-64-char-hex-secret if using sim-runner sidecar>

# Pull prebuilt GHCR images and launch the production stack
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --env-file .env.production --profile flagship pull

docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --env-file .env.production --profile flagship up -d --wait --remove-orphans
```

#### C.2 Automated CI/CD Rollouts & GitHub Repository Secrets/Variables

Every push to `main` and every tagged release in `.github/workflows/ci.yml` and `.github/workflows/release.yml` builds and pushes Docker images to `ghcr.io/modelscript/*` and triggers `deploy_production` via `.github/actions/deploy-production`. Before rolling out new containers, the action executes an online SQLite `VACUUM INTO` snapshot inside the running `api` container (`/app/apps/api/data/backups/pre-deploy-<timestamp>.db`).

If upgrading an existing pre-Flagship database for the first time, back it up and run `pnpm --filter @modelscript/api exec tsx scripts/scrub-public-db.ts` (plus delete legacy `audit.db` / `analytics.db` files) before booting `MSX_EDITION=fe`.

**Deployment Transport Secrets:**

| GitHub Secret                          | Description                                                                                  |
| :------------------------------------- | :------------------------------------------------------------------------------------------- |
| `PROD_SSH_HOST`                        | Hostname or IP of the production server                                                      |
| `PROD_SSH_USER`                        | Deployment SSH user (with `docker` group permissions)                                        |
| `PROD_SSH_KEY`                         | Ed25519 private SSH key for `PROD_SSH_USER`                                                  |
| `PROD_SSH_KNOWN_HOSTS` _(optional)_    | Pinned SSH host key entry for `PROD_SSH_HOST` (falls back to `ssh-keyscan` if omitted)       |
| `PROD_DEPLOY_PATH`                     | Directory on the production host (defaults to `/opt/modelscript`)                            |
| `PROD_ENV_FILE` _(optional)_           | Full `.env.production` override; if set, skips synthesizing `.env.production` from secrets   |
| `PROD_DEPLOY_WEBHOOK_URL` _(optional)_ | Webhook URL if triggering rollouts via an external orchestrator (Portainer / Coolify / Argo) |
| `PROD_DEPLOY_TOKEN` _(optional)_       | Bearer token for `PROD_DEPLOY_WEBHOOK_URL`                                                   |

**Application Secrets (synthesized into `.env.production` when `PROD_ENV_FILE` is unset):**

| GitHub Secret                                                                                                    | Modes            | Purpose                                                                                                 |
| :--------------------------------------------------------------------------------------------------------------- | :--------------- | :------------------------------------------------------------------------------------------------------ |
| `JWT_SECRET`                                                                                                     | All              | Signs user session JWTs (`>= 32` chars)                                                                 |
| `MSX_LICENSE_KEY`                                                                                                | `fe`, `ee`       | Offline Ed25519 license unlocking `ee/` routes (needs `slurm_hpc` for server-side HPC)                  |
| `MSX_MASTER_KEY`                                                                                                 | `fe`             | 32+ char HKDF master secret deriving deterministic ActivityPub actor keys in Public-Database Mode       |
| `GITHUB_SPONSORS_TOKEN`                                                                                          | `fe`             | GitHub PAT with GraphQL `sponsorshipsAsMaintainer` read access for Sponsor tier reconciliation          |
| `GITHUB_SPONSORS_WEBHOOK_SECRET`                                                                                 | `fe`             | HMAC secret verifying `sponsorship` events sent to `/api/v1/public-db/sponsors/webhook`                 |
| `OAUTH_GITHUB_CLIENT_ID` / `_SECRET`                                                                             | `fe`, `ce`, `ee` | GitHub OAuth app credentials (primary login mechanism in Flagship `fe`)                                 |
| `GITLAB_CLIENT_ID` / `_SECRET` _(or `OAUTH_*`)_                                                                  | Optional         | GitLab OAuth app credentials                                                                            |
| `SIM_SIDECAR_TOKEN`                                                                                              | `fe`, `ee`       | Shared secret for isolated `sim-runner` container when `HPC_BACKEND=sidecar`                            |
| `CLOUDFLARE_TUNNEL_TOKEN`                                                                                        | Optional         | Cloudflare Zero Trust Tunnel ingress token                                                              |
| `TOTP_ENCRYPTION_KEY`, `BOT_SECRET_ENCRYPTION_KEY`, `AUDIT_HMAC_SECRET`, `ADMIN_INIT_PASSWORD`, `RESEND_API_KEY` | `ee` / `ce`      | Symmetric encryption keys for 2FA/bot vaults, HMAC audit log chaining, seeded admin password, and email |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*`                                                   | `ee` only        | Stripe billing & compute wallet top-ups (unused in `fe` / `ce`)                                         |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `LEAD_INQUIRY_EMAIL`      | Optional         | Web Push VAPID keys, Cloudflare Turnstile anti-bot keys, and enterprise inquiry routing                 |

**Repository Variables (`vars.*`, non-secret configuration):**

| GitHub Variable                                                                                                                                                                                       | Default                                                            | Modes      | Purpose                                                                                       |
| :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------- | :--------- | :-------------------------------------------------------------------------------------------- |
| `MSX_EDITION`                                                                                                                                                                                         | `fe`                                                               | All        | Set `fe` (Flagship), `ee` (Commercial Enterprise), or `ce` (Federated)                        |
| `DEPLOYMENT_PRESET`                                                                                                                                                                                   | `flagship`                                                         | All        | Setup preset (`community`, `enterprise`, `flagship`)                                          |
| `DEPLOY_PROFILE`                                                                                                                                                                                      | `flagship`                                                         | All        | Docker Compose `--profile` passed by `action.yml`                                             |
| `PUBLIC_DOMAIN` / `DOCS_DOMAIN` / `PUBLIC_URL`                                                                                                                                                        | `modelscript.net` / `.org`                                         | All        | Domain routing and ActivityPub/WebFinger origin                                               |
| `GITHUB_SPONSORS_LOGIN`                                                                                                                                                                               | —                                                                  | `fe`       | GitHub maintainer/org login owning the Sponsors profile                                       |
| `MSX_SPONSORS_URL` / `MSX_SPONSOR_TIERS_JSON`                                                                                                                                                         | GitHub Sponsors URL / default tiers                                | `fe`       | Custom Sponsors CTA URL and JSON override for CPU/GPU tier thresholds                         |
| `MSX_PUBLIC_DB_STRICT`, `MSX_PUBLIC_DB_SNAPSHOT_ON_BOOT`, `MSX_PUBLIC_DB_RETENTION_DAYS`, `MSX_PUBLIC_DB_INTERVAL_HOURS`, `MSX_PUBLIC_DB_CDN_BASE_URL`, `MSX_PUBLIC_DB_S3_PREFIX`, `MSX_AUDIT_STDOUT` | `true` / `true` / `7` / `24` / unset / `public-snapshots` / `true` | `fe`       | Controls strict boot PII audit, daily snapshot cadence, CDN base URL, and stdout SIEM logging |
| `HPC_BACKEND` / `SIM_SIDECAR_URL`                                                                                                                                                                     | `sidecar` / `http://sim-runner:3009`                               | `fe`, `ee` | Selects server-side HPC execution driver                                                      |

#### C.3 Issuing & Verifying Customer License Keys (Maintainer Runbook)

The offline Ed25519 license keypair generator and token signer lives in `ee/src/cli/license-cli.ts`:

```bash
# 1. Generate a new Ed25519 keypair (stored in .keys/, which is gitignored)
npm run ee:keygen -- --out-dir=.keys

# 2. Mint a signed offline customer license token
npm run ee:sign-license -- \
  --private-key=.keys/msx-license-private.pem \
  --org="Acme Aerospace Corp" \
  --tier=appliance \
  --seats=100 \
  --days=365 \
  --out=.keys/acme-aerospace.license.json

# 3. Verify any license token offline against the embedded production public key
npm run ee:verify-license -- msx_lic_<PAYLOAD>.<SIGNATURE>
```

---

### Upgrading & Rollback Runbook

Follow this standard operating procedure whenever upgrading a self-hosted ModelScript hub or Enterprise appliance:

```bash
# 1. Place the hub in read_only maintenance mode so in-flight jobs finish cleanly
curl -X PATCH https://hub.corp.internal/api/v1/admin/settings \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "X-Admin-Sudo-Token: $SUDO_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"maintenanceMode": "read_only"}'

# 2. Take an atomic pre-upgrade snapshot and verify health
msx db backup --label pre-upgrade
msx db doctor

# 3. Pull the target release images and preview pending schema migrations
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --env-file .env.production --profile flagship pull
msx db upgrade --dry-run

# 4. Recreate containers and verify post-upgrade integrity
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --env-file .env.production --profile flagship up -d --wait --remove-orphans
msx db verify

# 5. Exit maintenance mode once /health and /health/ready report healthy
curl -X PATCH https://hub.corp.internal/api/v1/admin/settings \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "X-Admin-Sudo-Token: $SUDO_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"maintenanceMode": "off"}'
```

If a release verification check fails and an immediate rollback is required:

```bash
# 1. Restore the pre-upgrade SQLite snapshot atomically
msx db restore --file modelscript-backup-pre-upgrade.db

# 2. Pin the previous image tag in .env.production (or docker-compose.prod.yml) and restart
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --env-file .env.production --profile flagship up -d --wait
```

---

## 10. Production Security Hardening & Pre-Flight Verification

For commercial paid deployments (`modelscript.org`, `modelscript.net`, and customer VPC appliances), ModelScript applies a defense-in-depth security model designed to safeguard compute infrastructure, proprietary models, and billing ledgers.

### 10.1 Automated Pre-Flight Sentinel (`npm run preflight:prod`)

Before launching containers or opening public ingress, execute the pre-flight sentinel to audit host permissions, kernel sandboxing capabilities, and secret entropy:

```bash
# Run security pre-flight sentinel
npm run preflight:prod
```

The sentinel audits five core hardening areas:

- **Sandbox Isolation**: Verifies Bubblewrap (`bwrap`) is installed and rootless unprivileged user namespaces (`--unshare-net`) function on the host kernel.
- **Cryptographic Secrets**: Checks `JWT_SECRET` for $\ge 32$ characters and entropy (rejects dictionary words), validates `STRIPE_WEBHOOK_SECRET` format (`whsec_...`), and verifies `AUDIT_HMAC_SECRET`.
- **Storage & Registry Permissions**: Validates that local package stores and S3/MinIO CAS buckets are accessible and writable under unprivileged UID 1000.
- **Network & Reverse-Proxy**: Ensures `TRUST_PROXY=true` behind reverse proxies (Caddy/Cloudflare) to prevent rate-limit bypass via header spoofing.
- **Regulatory Licensing**: Validates offline Ed25519 `MSX_LICENSE_KEY` signatures in Enterprise mode.

> [!TIP]
> The automated rollout script ([`scripts/ops/deploy.sh`](https://github.com/modelscript/modelscript/blob/main/scripts/ops/deploy.sh)) executes this sentinel as **Step 2c**. If any critical (P0) security check fails, the deployment halts automatically before modifying active containers.

### 10.2 Worker Sandboxing & Execution Isolation

Native C simulation models and external FMU binaries execute within a multi-layered sandbox:

- **Bubblewrap (`bwrap`) Containerization**: Worker processes run with `--unshare-net` (no outbound network access), `--ro-bind / /` (read-only root filesystem), `/tmp` mounted on memory tmpfs (`size=512m`), `--cap-drop ALL`, and bind mounts strictly restricted to the job's working directory.
- **Watchdogs & Quotas**: Simulation execution is bound to wall-clock timeouts (`15 min` default) and memory watchdogs that terminate runaway processes without stalling the API event loop.

### 10.3 Ingress DoS Defense & Distributed Rate Limiting

- **Pre-Buffering Ingress Gate**: Incoming request bodies are inspected before memory allocation: strict **256KB** limits on `/api/v1/auth/*` and **2MB** limits on standard JSON API endpoints (exempting streaming CAS package tarballs and admin migration bundles).
- **Distributed Redis Rate Limiter**: When `REDIS_URL` is set, rate-limiting counters are synchronized across all cluster replicas via atomic `INCR` + `PEXPIRE` commands, with automatic fallback to local memory maps if Redis becomes unreachable.
- **Content Security Policy (CSP)**: Default CSP headers enforce `default-src 'self'`, `object-src 'none'`, `base-uri 'self'`, and `frame-ancestors 'self'` across all API and web routes, with support for custom environment policies via `CUSTOM_CSP`.

### 10.4 Financial Escrow & Dispute Kill-Switches

- **Two-Phase Credit Escrow**: Simulation job dispatch pre-authorizes maximum estimated compute credits before worker execution begins; upon completion or cancellation, exact seconds are settled and unused funds are refunded.
- **Active Job Kill-Switch**: If an account receives a payment dispute or chargeback, all running and queued Slurm or local worker jobs for that user are immediately canceled via `scancel` and `SIGKILL`.

### 10.5 Package Immutability & Regulatory Non-Repudiation

- **CAS Immutability Early Guard**: Publishing an existing package version (`name@version`) immediately fast-fails with `409 Conflict` before archive extraction or AST parsing.
- **DHF Merkle Hash Chaining**: FDA 21 CFR Part 11 and ISO 13485 compliance dossiers link consecutive attestations in an unbroken SHA-256 Merkle chain (`previousAttestationHash`) verified via `verifyComplianceAttestationChain()`.
- **Clock Rollback Protection**: Monotonic timestamp checks reject system clock manipulation attempts to extend expired offline licenses.
