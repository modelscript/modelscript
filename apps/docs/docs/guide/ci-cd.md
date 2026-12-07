---
title: CI/CD & GitHub Actions
description: Gate pull requests with headless polyglot linting, SARIF 2.1.0 formal verification reports for GitHub Code Scanning, visual schematic PR diffs, FMI 3.0 FMU builds, and FDA/ISO Design History File dossiers.
---

# CI/CD & GitHub Actions

Because every ModelScript artifact — from Modelica equations and SysML v2 requirements to PSCAD schematics and STEP geometry — is stored as text in Git, your entire cyber-physical digital thread can be linted, simulated, formally verified, and packaged inside standard CI/CD pipelines.

All `msx` CLI commands return strict POSIX exit codes (`0` = pass/proven safe, `1` = lint error/counterexample falsified, `2` = usage error) and respect `NO_COLOR=1` in non-interactive runners.

---

## 1. Continuous Verification Pipeline Overview

```mermaid
flowchart LR
    PR["Git Push / Pull Request"] --> Lint["1. Polyglot Static Lint<br/>(msx lint --format json)"]
    Lint --> Diff["2. Visual & Semantic PR Diff<br/>(msx pr-diff --format pr-comment)"]
    Diff --> Verify["3. Formal Contract & STL Proofs<br/>(msx verify --format sarif)"]
    Verify --> SARIF["GitHub Code Scanning<br/>(Upload results.sarif)"]
    Verify --> Artifacts["4. Release Artifacts<br/>(msx fmu / msx dhf export)"]
```

| Stage                      | Command                                        | Output Format                             | Purpose                                                                                                                         |
| :------------------------- | :--------------------------------------------- | :---------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| **Static Analysis**        | `msx lint ./models ./requirements`             | `json`, `text`                            | Enforces {{metrics.lintRules}} static syntax, type, unit, and structural rules across {{metrics.languages}} documented formats. |
| **Cross-Domain Alignment** | `msx polyglot verify .`                        | Terminal / Exit Code                      | Verifies `@satisfies` / `@verifies` bindings and cross-language port compatibility.                                             |
| **Visual PR Review**       | `msx pr-diff --base origin/main`               | `pr-comment`, `visual-svg`, `visual-html` | Generates color-coded schematic diffs (added = green, modified = amber, deleted = red).                                         |
| **Formal Verification**    | `msx verify <Class> <file> --format sarif`     | `sarif`, `junit`, `ctrf`, `html`, `dhf`   | Runs $\text{CDCL}(\mathcal{T})$ SMT, IC3/PDR, and flowpipe proofs; integrates with GitHub Security tab.                         |
| **STL Falsification**      | `msx falsify --modelica <file> --sysml <file>` | Counterexample trace JSON                 | Searches parameter and disturbance spaces via CMA-ES / Differential Evolution for safety violations.                            |
| **Deliverables & DHF**     | `msx fmu` & `msx dhf export`                   | `.fmu`, `.md`, `.html`, `.json`           | Packages FMI 3.0 Co-Simulation FMUs and signed FDA 21 CFR Part 820 / ISO 26262 DHF dossiers.                                    |

---

## 2. Complete GitHub Actions Workflow (`.github/workflows/modelscript-ci.yml`)

Copy the workflow below into `.github/workflows/modelscript-ci.yml` to run polyglot linting, upload **SARIF 2.1.0** formal verification proofs to **GitHub Code Scanning**, post automated **Visual PR Diff** summaries on pull requests, and archive **FMI 3.0 FMUs** and **Regulatory DHF Dossiers**:

```yaml
name: ModelScript Digital Thread CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

permissions:
  contents: read
  pull-requests: write
  security-events: write

env:
  NO_COLOR: "1"

jobs:
  verify-digital-thread:
    name: Lint, Verify & Package Digital Thread
    runs-on: ubuntu-latest

    steps:
      - name: Checkout repository with full history for PR diffs
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "24"

      - name: Pull @modelscript/cli container image
        run: docker pull ghcr.io/modelscript/cli-ce:latest

      - name: 1. Polyglot Static Linting
        run: |
          docker run --rm -v "$PWD:/work" -w /work ghcr.io/modelscript/cli-ce:latest lint ./models ./architecture

      - name: 2. Verify Cross-Language Digital Thread Links
        run: |
          docker run --rm -v "$PWD:/work" -w /work ghcr.io/modelscript/cli-ce:latest polyglot verify .

      - name: 3. Formal Contract Verification (SARIF + JUnit)
        run: |
          docker run --rm -v "$PWD:/work" -w /work ghcr.io/modelscript/cli-ce:latest verify BrakingController models/BrakingController.mo \
            --format sarif \
            --report results.sarif \
            --daemon

      - name: Upload SARIF Proof Report to GitHub Code Scanning
        if: always()
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: results.sarif
          category: modelscript-formal-verification

      - name: 4. Generate Visual & Semantic Pull Request Diff
        if: github.event_name == 'pull_request'
        run: |
          msx pr-diff \
            --base origin/${{ github.base_ref }} \
            --format pr-comment \
            -o pr-diff-comment.md
          msx pr-diff \
            --base origin/${{ github.base_ref }} \
            --format visual-svg \
            -o visual-diff.svg

      - name: 5. Build FMI 3.0 Co-Simulation FMU & Regulatory DHF Dossier
        run: |
          mkdir -p dist
          msx fmu BrakingController models/BrakingController.mo \
            --fmi-version 3 \
            --type cs \
            --wasm \
            --output dist/BrakingController.fmu
          msx dhf export ./models ./architecture \
            --format html \
            -o dist/design-history-file.html
          msx dhf audit ./models ./architecture

      - name: Upload FMU, Visual Diff & DHF Artifacts
        uses: actions/upload-artifact@v4
        with:
          name: modelscript-release-bundle
          path: |
            dist/BrakingController.fmu
            dist/design-history-file.html
            results.sarif
            visual-diff.svg
```

---

## 3. Visual & Semantic Pull Request Diffs (`msx pr-diff`)

Traditional text diffs struggle to convey the engineering impact of rewired acausal connectors or altered SysML v2 internal block diagrams. `msx pr-diff` parses both the base revision (`--base`) and head revision (`--head`) into CSTs and flattened DAEs, computing:

- **Structural & Equation Delta**: Added, removed, or re-typed components, modified parameter bindings, and changed differential equations (ignoring whitespace or comment reformatting).
- **Breaking Interface Detection (`--breaking-only`)**: Flags removed public connectors, narrowed requirement constraint intervals, or altered causal input/output signatures with exit code `1`.
- **Color-Coded Visual Schematics (`--format visual-svg` / `visual-html`)**: Renders an overlay schematic highlighting added blocks in green, modified parameters in amber, and deleted connections in red.

```bash
# Generate a Markdown summary table for GitHub / GitLab PR comments
msx pr-diff --base origin/main --format pr-comment -o pr-summary.md

# Render a standalone interactive HTML schematic comparison
msx pr-diff models/Powertrain.mo --base HEAD~1 --format visual-html -o diff.html

# Fail CI if a pull request introduces breaking port or contract changes
msx pr-diff --base origin/main --breaking-only
```

---

## 4. Domain-Specific Compliance Gates

In addition to general Modelica and SysML v2 verification, you can gate pull requests on industry-specific homologation standards:

### Power Grid Interconnection (IEEE Std 2800-2022)

```bash
# Lint PSCAD EMT schematics and verify LVRT/HVRT ride-through compliance
msx pscad lint grid/SolarPlant_250MW.pscx
msx pscad verify-ieee2800 grid/SolarPlant_250MW.pscx --tstop 3.0 --step 20us -o ieee2800.json
```

### Railway Vehicle Running Safety (EN 14363 / UIC 518)

```bash
# Lint GENSYS railway vehicle model and emit a SARIF homologation report
msx gensys lint rail/HighSpeedBogie.calc
msx gensys report rail/HighSpeedBogie.calc --format sarif --out en14363.sarif
```

### Subsea Flow Assurance (OLGA Severe Slugging & Hydrate Margins)

```bash
# Lint and verify MAOP, hydrate subcooling margin, and erosional velocity limits
msx olga lint subsea/Tieback.opi
msx olga verify subsea/Tieback.opi
```

---

## 5. Offloading Heavy Campaigns to Cloud HPC (`msx cloud`)

When a CI pipeline needs to run a 10,000-shot Monte Carlo uncertainty study or a multi-hour 3D CFD/FEA co-simulation, dispatch the job to a remote Slurm HPC cluster using `MODELSCRIPT_API_URL` and `MODELSCRIPT_TOKEN`:

```bash
# Dispatch a high-memory simulation job to the ModelScript Cloud Slurm cluster
msx simulate ThermalGrid models/ThermalGrid.mo \
  --cloud \
  --profile high-memory \
  --stop-time 3600 \
  --output-dir ./artifacts/thermal

# Or inspect and download artifacts from an asynchronous cloud job
msx cloud status job_01j8x9k2m
msx cloud download job_01j8x9k2m -o ./artifacts
```

---

## 6. Turnkey `msx ci gate` & 6 Domain Presets

For zero-configuration polyglot gating across heterogeneous engineering repositories, `msx ci gate [paths..]` auto-discovers supported models, runs deep language-specific static and formal checks, evaluates safety-gate policies, and writes **SARIF 2.1.0** (`--sarif`), **JUnit XML** (`--junit`), and **SHA-256 hashed verification dossiers** (`--dossier`).

```bash
# Run the turnkey Power Grid compliance gate with SARIF, JUnit, and dossier outputs
msx ci gate ./substation --preset power-grid \
  --sarif results.sarif \
  --junit junit.xml \
  --dossier dossier.json
```

You can also layer project-specific thresholds (such as `maxErrors`, `maxWarnings`, `exclude`, or `safetyGate.requiredLanguages`) via `modelscript.ci.json` or `--config <path>`, or package offline standard-library and PDK assets with `msx ci airgap-bundle --preset stdlib-core --out ./airgap-bundle`.

### Domain Presets

| Preset (`--preset`) | Domain                               | Languages                                              | File Extensions                                     | Compliance Standards                                          | Default `strict` |
| :------------------ | :----------------------------------- | :----------------------------------------------------- | :-------------------------------------------------- | :------------------------------------------------------------ | :--------------- |
| `power-grid`        | Power Grid & EMT Compliance          | `psse`, `pscad`, `opendss`                             | `.raw`, `.dyr`, `.pscx`, `.dss`                     | `NERC-MOD-032`, `NERC-PRC-024`, `IEEE-2800-2022`, `FERC-CEII` | `true`           |
| `mbse`              | MBSE & Systems Engineering           | `modelica`, `sysml2`, `magicdraw`, `reqif`, `ssp`      | `.mo`, `.sysml`, `.kerml`, `.reqif`, `.ssp`, `.ssd` | `OMG-SysML-v2`, `OMG-ReqIF-1.2`, `ISO-80000`                  | `false`          |
| `pcb`               | PCB, Analog SPICE & Hardware         | `kicad`, `spice`, `atopile`                            | `.kicad_sch`, `.kicad_pcb`, `.cir`, `.sp`, `.ato`   | `IPC-2581`, `ERC/DRC`                                         | `false`          |
| `pipeline`          | Pipeline & Flow Assurance            | `olga`, `lps`                                          | `.opi`, `.lps`                                      | `ASME-B31.4`, `ASME-B31.8`, `NACE-MR0175`                     | `true`           |
| `aerospace`         | Aerospace, Autonomy & Digital Thread | `simulink`, `opendrive`, `openscenario`, `step`, `qif` | `.xodr`, `.xosc`, `.step`, `.stp`, `.qif`           | `DO-178C`, `IEEE-2846-RSS`, `ISO-23952-QIF`                   | `true`           |
| `medical`           | Medical Devices, Radiotherapy & QSP  | `dicom-rt`, `three-mf`, `sbml`                         | `.inp`, `.xml`, `.3mf`                              | `FDA-21-CFR-Part-11`, `QUANTEC`                               | `true`           |

### Deterministic Exit Codes

`msx ci gate` emits deterministic exit codes so CI/CD runners can distinguish syntax/lint issues from safety policy violations and runner misconfiguration:

| Exit Code | Meaning                                    | Trigger Conditions                                                                                                                                                                                                                                      |
| :-------- | :----------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`       | **Pass**                                   | Zero blocking errors, zero safety-gate violations, and (when `--strict` or `--fail-on-warning` is active) zero warnings.                                                                                                                                |
| `1`       | **Lint / Diagnostic Fail**                 | One or more error diagnostics emitted, or one or more warnings emitted when `--strict` or `--fail-on-warning` is set.                                                                                                                                   |
| `2`       | **Safety / Gate Policy Fail**              | Any safety diagnostic (`M7xxx`, `S7xxx`, `X7xxx`, `SAFETY`, `formal-proof-defect`, `safety-*`) or `safetyGate` policy breach (`disallowEmptyWorkspace`, `requiredLanguages`, `requireAllDomainsPass`, `requireZeroErrors`, `maxErrors`, `maxWarnings`). |
| `3`       | **Runtime / Infra / Invalid Preset Error** | Unknown `--preset`, missing input path or `--config` file, unknown `ci` action, or unexpected execution error.                                                                                                                                          |

---

## 7. Air-Gapped GitLab CI & Scoped CI Workload Tokens

In air-gapped enclaves and regulated intranets, Enterprise Edition (`ee/`) provides non-interactive HMAC-SHA256 CI workload service tokens (`msx_ci_<payload>.<sig>`, signed with `MSX_CI_TOKEN_SECRET` or `JWT_SECRET`) so headless runners never rely on interactive user sessions.

### Minting & Verifying CI Workload Tokens

| Endpoint                      | Method | Purpose & Payload Fields                                                                                                                                                                                                                                                                                                             |
| :---------------------------- | :----- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/v1/ee/ci-tokens/mint`   | `POST` | Mints a scoped `msx_ci_...` token (requires `saml_oidc_sso` license feature and admin/auditor role in production). Body: `sub` (required), `scopes` (required non-empty array), optional `orgId`, `repoAllowlist` (`["*"]`, `["org/*"]`, or exact repo slugs), and `ttlSeconds` (default `3600`). Returns `201` `{ token, claims }`. |
| `/api/v1/ee/ci-tokens/verify` | `POST` | Verifies signature, expiration, optional `requiredScope`, and optional `repo` against `repoAllowlist`. Returns `200` `{ valid: true, claims }` or `401`/`403` `{ valid: false, reason }`.                                                                                                                                            |

Pass the minted token to `msx` CLI commands via `MODELSCRIPT_CI_TOKEN`, or to Enterprise HTTP APIs via either `Authorization: Bearer <token>` or the `X-MSX-CI-Token: <token>` header (alongside `X-MSX-CI-Repo` when enforcing `repoAllowlist`).

| Scope              | Permitted Operations                                                                               |
| :----------------- | :------------------------------------------------------------------------------------------------- |
| `ci:gate`          | Execute automated verification gates and submit models to `/api/v1/grid-gatekeeper/evaluate`.      |
| `airgap:verify`    | Run air-gap runtime posture checks and verify offline bundle manifests against the appliance.      |
| `hpc:sweep:submit` | Package and submit sharded polyglot sweeps (`msx sweep run --target appliance` or `--target hpc`). |
| `dossier:read`     | Fetch generated compliance dossiers, RSAW worksheets, and HTML sweep reports (`report.html`).      |

### Self-Hosted Air-Gapped `.gitlab-ci.yml` Example

```yaml
stages:
  - verify

variables:
  NO_COLOR: "1"
  MODELSCRIPT_API_URL: "https://modelscript.internal.corp"

modelscript_power_grid_gate:
  stage: verify
  image: registry.internal.corp/modelscript/cli-runner:latest
  tags:
    - airgap-enclave
  script:
    # Verify the masked MODELSCRIPT_CI_TOKEN against the internal appliance before gating
    - |
      curl -fsSL -X POST "${MODELSCRIPT_API_URL}/api/v1/ee/ci-tokens/verify" \
        -H "Content-Type: application/json" \
        -d "{\"token\":\"${MODELSCRIPT_CI_TOKEN}\",\"requiredScope\":\"ci:gate\",\"repo\":\"${CI_PROJECT_PATH}\"}"
    # Run turnkey power-grid gate offline and emit SARIF, JUnit, and SHA-256 dossier artifacts
    - |
      msx ci gate ./models \
        --preset power-grid \
        --sarif results.sarif \
        --junit junit.xml \
        --dossier dossier.json
  artifacts:
    when: always
    reports:
      junit: junit.xml
    paths:
      - results.sarif
      - junit.xml
      - dossier.json
```

---

## 8. Live Power Grid ISO Gatekeeper (`POST /api/v1/grid-gatekeeper/evaluate`)

Transmission planners and generator interconnection teams can submit raw PSS/E and PSCAD source artifacts directly to the Enterprise **Grid Code Gatekeeper** API using a `ci:gate`-scoped token (`X-MSX-CI-Token` or `Authorization: Bearer`).

When `rawPowerFlowContent` (`.raw`), `dyrDynamicsContent` (`.dyr`), or `pscadModelContent` (`.pscx`) are supplied, the service runs the automated **5-stage Model Quality Test (MQT)** screening pipeline (`GET /api/v1/grid-gatekeeper/health` lists supported standards and stages):

1. **Stage 1 — MOD-032 Static Completeness & Parameter Bounds:** Validates `.raw` / `.dyr` presence, bus topology, and reactive power limits.
2. **Stage 2 — Flat-Start Equilibrium & Initialization:** Checks 10 s no-disturbance steady-state drift (`flatStartMaxDriftPercent <= 1.0%`).
3. **Stage 3 — Short-Circuit Ratio (SCR) Weak-Grid Stability:** Screens weak-grid stability across SCR = `5.0` down to `1.2` (`lowestStableScr`).
4. **Stage 4 — IEEE 2800 / PRC-024 Ride-Through Verification:** Evaluates LVRT (`lvrtPass`) and HVRT (`hvrtPass`) compliance without momentary cessation.
5. **Stage 5 — EMT vs. RMS Model Parity (FERC Order 901):** Verifies PSCAD EMT vs. PSS/E RMS active-power NRMSE (`emtRmsNrmse <= 0.10`).

The response returns a structured `GatekeeperScorecard` (`APPROVED`, `NEEDS_REVISION`, or `REJECTED` with per-stage verdicts and remediation advice), which feeds directly into ModelScript's **Ed25519-signed regulatory dossier** compiler (generating NERC RSAWs, NIST OSCAL 1.1 `assessment-results`, and FERC CEII watermarks):

```bash
curl -fsSL -X POST "https://modelscript.internal.corp/api/v1/grid-gatekeeper/evaluate" \
  -H "Content-Type: application/json" \
  -H "X-MSX-CI-Token: ${MODELSCRIPT_CI_TOKEN}" \
  -H "X-MSX-CI-Repo: ${CI_PROJECT_PATH}" \
  -d '{
    "submissionId": "SUB-2026-0412",
    "developerOrganization": "Sunridge Renewables LLC",
    "plantName": "Sunridge Solar + BESS",
    "gridInterconnection": "Western",
    "ratedMva": 250.0,
    "poiKv": 230.0,
    "rawPowerFlowContent": "...",
    "dyrDynamicsContent": "...",
    "pscadModelContent": "..."
  }' -o gatekeeper-scorecard.json
```

---

## Next Steps

- **[CLI Overview](../cli/overview.md)** — Global flags (`--daemon`), environment variables, and exit code conventions.
- **[CLI Commands Reference](../cli/commands.md)** — Exhaustive flag tables for all {{metrics.cliCommands}} registered `msx` commands.
- **[Standards & Export Formats](../reference/export-formats.md)** — Details on SARIF 2.1.0, FMI 2.0/3.0, SSP, ReqIF, OSLC 3.0, and FDA/ISO DHF bundles.
