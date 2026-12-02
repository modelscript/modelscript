---
title: Sharded Polyglot HPC Sweeps
description: Run 100,000-case parameter sweeps across Slurm job arrays, Kubernetes Indexed Jobs, and live domain solver shards with compressed bundle staging and air-gap-safe HTML reports.
---

# Sharded Polyglot HPC Sweeps

ModelScript scales Design-of-Experiments (DoE), uncertainty quantification (UQ), Monte Carlo yield, and contingency-screening studies up to **100,000 samples** per sweep by partitioning parameter matrices into deterministic, content-addressed execution shards. Workspaces are gzipped and deduplicated by SHA-256 hash once, dispatched in parallel waves across Slurm job arrays, Kubernetes Indexed Jobs, or local live domain solver runners, reduced into per-metric statistics (`min`, `max`, `mean`, `p95`, `violationCount`), and rendered into zero-external-CDN HTML reports.

---

## Architecture Overview

```mermaid
flowchart LR
    Client["CLI / Web IDE"] --> Bundle["POST /api/v1/cae/sweeps/bundles (Gzip + SHA-256)"]
    Bundle --> Dispatch["POST /api/v1/cae/sweeps/polyglot"]
    Dispatch --> Shards["Sharded Execution (Slurm --array / K8s Indexed Job / Live Domain Runners)"]
    Shards --> Outputs["SSE /stream + Reduced /summary + CSP-Strict /report.html"]
```

1. **Workspace Bundle Staging (`POST /api/v1/cae/sweeps/bundles`)**: Workspace files are sorted by normalized relative path, hashed with SHA-256 over `(path, byteLength, content)` tuples to produce a deterministic `workspaceBundleHash`, and uploaded as a gzipped JSON payload (up to 5,000 files and 100 MB uncompressed). Identical bundles are deduplicated by hash on the server.
2. **Sweep Creation & Shard Planning (`POST /api/v1/cae/sweeps/polyglot`)**: The orchestrator generates the DoE parameter matrix (`lhs`, `sobol`, `grid`, or `random`) and slices it into contiguous `shards/shard-<idx>.json` manifests bounded by `shardSize` and `maxParallelShards`.
3. **Sharded Execution (`POST /api/v1/cae/sweeps/polyglot/:sweepId/execute`)**: Each shard runs independently against the staged workspace via the configured `HPC_BACKEND` (Slurm job array, Slurm REST, Kubernetes `batch/v1` Indexed Job, PBS, KubeRay, Sidecar, or local live domain runners / `msx-hpc-worker`).
4. **Live Telemetry & Reduction**: Progress streams over Server-Sent Events (`GET /api/v1/cae/sweeps/polyglot/:sweepId/stream`), shard outputs reduce into `GET /api/v1/cae/sweeps/polyglot/:sweepId/summary`, and air-gap-safe reports render at `GET /api/v1/cae/sweeps/polyglot/:sweepId/report.html`.

---

## Domain Sweep Templates (17 Templates Across 6 Tiers)

All 17 built-in templates support up to `100,000` samples and map directly to `GET /api/v1/cae/sweeps/templates` and `msx sweep templates`.

### Tier 1A — Power Grid & Electromagnetic Transients (EMT)

| Template ID       | Domain                                       | Languages                    | Default Shard Size | Compliance Standards                            |
| :---------------- | :------------------------------------------- | :--------------------------- | :----------------: | :---------------------------------------------- |
| `psse-n1`         | Power Systems (Transmission N-1 Contingency) | `psse`, `raw`, `dyr`         |       `250`        | `NERC TPL-001-5`, `IEEE 1547`, `FERC Order 881` |
| `pscad-scr-lvrt`  | Electromagnetic Transients (IBR SCR / LVRT)  | `pscad`, `emtp`, `modelica`  |       `100`        | `IEEE 2800-2022`, `NERC PRC-024-3`, `EN 50549`  |
| `opendss-hosting` | Distribution Grid (DER Hosting Capacity)     | `opendss`, `dss`, `gridlabd` |       `250`        | `ANSI C84.1`, `IEEE 1547-2018`                  |

### Tier 1B — Systems Modeling, Co-Simulation & Optimization

| Template ID         | Domain                                           | Languages                | Default Shard Size | Compliance Standards                         |
| :------------------ | :----------------------------------------------- | :----------------------- | :----------------: | :------------------------------------------- |
| `modelica-uq`       | Multi-Domain System Dynamics (Modelica UQ)       | `modelica`, `mo`         |       `250`        | `Modelica 3.6`, `ISO 26262`                  |
| `ssp-cosim-uq`      | FMI/SSP Co-Simulation Uncertainty Quantification | `ssp`, `fmu`, `modelica` |       `200`        | `FMI 3.0`, `SSP 1.0`                         |
| `ampl-scenario-opt` | Stochastic Mathematical Programming (AMPL/Pyomo) | `ampl`, `mod`, `dat`     |       `500`        | `MILP Convergence`, `NERC Resource Adequacy` |

### Tier 2A — Electronics, EDA & Telecom

| Template ID         | Domain                                                   | Languages                         | Default Shard Size | Compliance Standards                           |
| :------------------ | :------------------------------------------------------- | :-------------------------------- | :----------------: | :--------------------------------------------- |
| `spice-pvt`         | Analog/Mixed-Signal IC (SPICE PVT Corners & Monte Carlo) | `spice`, `cir`, `sp`              |       `500`        | `AEC-Q100`, `JEDEC JESD47`                     |
| `kicad-tolerance`   | PCB & Power Electronics (KiCad Component Tolerance)      | `kicad_sch`, `kicad_pcb`, `spice` |       `250`        | `IPC-2221`, `IPC-2152`, `CISPR 32`             |
| `telecom-rf-siting` | Telecom & RF Propagation (5G/LEO Link Budget)            | `rf`, `matlab`, `modelica`        |       `500`        | `3GPP TS 38.104`, `ITU-R P.618`, `FCC Part 30` |

### Tier 2B — Process, Pipeline & Hydraulics

| Template ID           | Domain                                          | Languages                    | Default Shard Size | Compliance Standards                   |
| :-------------------- | :---------------------------------------------- | :--------------------------- | :----------------: | :------------------------------------- |
| `olga-flow-assurance` | Multiphase Flow Assurance (OLGA / Pipe Network) | `olga`, `genkey`, `modelica` |       `100`        | `API RP 14E`, `DNV-ST-F101`            |
| `lps-surge`           | Pipeline Hydraulic Surge & Waterhammer          | `lps`, `epanet`, `modelica`  |       `250`        | `ASME B31.4`, `ASME B31.8`, `AWWA M51` |

### Tier 2C — Automotive, Rail & CAD/CAE

| Template ID           | Domain                                         | Languages                             | Default Shard Size | Compliance Standards                        |
| :-------------------- | :--------------------------------------------- | :------------------------------------ | :----------------: | :------------------------------------------ |
| `adas-openscenario`   | Autonomous Driving & ADAS (OpenSCENARIO / FMI) | `xosc`, `xodr`, `modelica`            |       `200`        | `ISO 21448 (SOTIF)`, `UN R157`, `Euro NCAP` |
| `gensys-homologation` | Rail Vehicle Dynamics & Homologation (Gensys)  | `gensys`, `simpack`, `modelica`       |       `200`        | `EN 14363`, `UIC 518`, `FRA 49 CFR 213`     |
| `cad-cae-parametric`  | Parametric CAD/FEA/CFD Structural & Aero Sweep | `calculix`, `su2`, `openfoam`, `step` |       `100`        | `ASME BPVC`, `MIL-HDBK-5`, `NASA-STD-5001`  |

### Tier 3 — Nuclear, Pharma & Hydrology/Climate

| Template ID              | Domain                                                 | Languages                              | Default Shard Size | Compliance Standards                                  |
| :----------------------- | :----------------------------------------------------- | :------------------------------------- | :----------------: | :---------------------------------------------------- |
| `nuclear-bepu-wilks`     | Nuclear Thermal-Hydraulics (BEPU Wilks Non-Parametric) | `relap5`, `trace`, `modelica`          |       `100`        | `10 CFR 50.46`, `US NRC RG 1.157`, `IAEA SSG-2`       |
| `pharma-poppk`           | Pharmacometrics & QSP (PopPK/PD Virtual Cohort)        | `nmtran`, `sbml`, `modelica`           |       `500`        | `FDA 21 CFR Part 11`, `ICH E4`, `EMA PopPK Guideline` |
| `water-climate-ensemble` | Hydrology & Climate Ensemble (Flood/Watershed)         | `hecras`, `swmm`, `epanet`, `modelica` |       `250`        | `FEMA NFIP`, `EU Floods Directive 2007/60/EC`         |

---

## CLI Workflow (`msx sweep`)

Inspect the available templates in table or JSON form:

```bash
msx sweep templates
msx sweep templates --json
```

Run a 10,000-sample transmission contingency sweep against a remote HPC API endpoint and download the standalone HTML report:

```bash
msx sweep run ./grid \
  --template psse-n1 \
  --samples 10000 \
  --shard-size 250 \
  --max-parallel 32 \
  --target hpc \
  --report-html sweep.html
```

### How CLI Bundle Deduplication & Fallback Work

1. **Deterministic Workspace Packaging**: `msx sweep run` discovers all supported polyglot files under the target path(s), sorts them by relative POSIX path, and hashes `(path, byteLength, content)` with SHA-256 to compute `bundleHash`.
2. **Gzipped Bundle Upload (`POST /api/v1/cae/sweeps/bundles`)**: For `--target appliance` or `--target hpc`, the CLI serializes `{ files }` to JSON, compresses it with `gzip`, and sends it with `Content-Type: application/gzip`. On HTTP `2xx`, the server returns the deduplicated `workspaceBundleHash`, and the CLI strips inline `files` from the subsequent `POST /api/v1/cae/sweeps/polyglot` submission.
3. **Automatic `404` Inline Fallback**: If the target API endpoint does not expose `/api/v1/cae/sweeps/bundles` and responds with HTTP `404`, the CLI transparently falls back to attaching `workspaceBundleHash` and inline `files` directly in the `POST /api/v1/cae/sweeps/polyglot` request body.
4. **Authentication & Reporting**: Remote targets resolve credentials from `MODELSCRIPT_CI_TOKEN`, `MODELSCRIPT_API_TOKEN`, or `msx login`. When `--report-html` is passed with `--target hpc` or `--target appliance`, the CLI fetches `/api/v1/cae/sweeps/polyglot/<sweepId>/report.html`; with `--target local` (default), it stages `sweep-manifest.json` and `shards/shard-<idx>.json` under `.modelscript-sweep/<sweepId>` (or `--out`) and writes a self-contained local HTML summary.

### Key `msx sweep run` Flags

| Flag             | Description                                             | Default                   |
| :--------------- | :------------------------------------------------------ | :------------------------ |
| `--template`     | Domain sweep template ID (legacy aliases also resolved) | `modelica-uq`             |
| `--samples`      | Total number of sweep samples to generate               | Template default          |
| `--shard-size`   | Number of samples per execution shard                   | `4`                       |
| `--max-parallel` | Maximum parallel shards per execution wave              | `4`                       |
| `--target`       | Execution target: `local \| appliance \| hpc`           | `local`                   |
| `--api-url`      | ModelScript Appliance or Cloud HPC API URL              | Configured API URL        |
| `--out`          | Output directory for `--target local` artifacts         | `.modelscript-sweep/<id>` |
| `--report-html`  | Write self-contained HTML summary report to path        | —                         |
| `--json`         | Emit machine-readable JSON output                       | `false`                   |

---

## Web IDE Dashboard (`/hpc/sweeps`)

The Web IDE exposes an interactive Polyglot HPC Sweep Dashboard at `/hpc/sweeps` (`PolyglotSweepDashboard`):

1. **Tier Filtering & Template Inspection**: Filter the 17 templates across `All`, `Tier 1A`, `Tier 1B`, `Tier 2A`, `Tier 2B`, `Tier 2C`, and `Tier 3`. Selecting a template populates its DoE strategy, parameter bounds (`min`, `nominal`, `max`), output metrics, recommended compute profile, `maxSamples` ceiling (`100,000`), and compliance standards.
2. **Workspace Staging & Bundle Upload**: Add model or netlist files inline or upload local files, then click **Upload Bundle** (or submit directly) to stage them via `POST /api/v1/cae/sweeps/bundles` and bind the returned `workspaceBundleHash`.
3. **Sweep Configuration**: Set the sweep title, DoE strategy (`lhs`, `sobol`, `grid`, `random`), sample count (`1`–`100,000`), shard size, and max parallel shards while previewing the planned shard count.
4. **Live SSE Shard Progress Grid**: After clicking **Submit & Run Sweep**, the dashboard opens an `EventSource` stream to `/api/v1/cae/sweeps/polyglot/<sweepId>/stream` (automatically falling back to polling `/api/v1/cae/sweeps/polyglot/<sweepId>` every `1500 ms` if SSE is unavailable). Each shard tile shows its status (`queued`, `running`, `completed`, `failed`, `cancelled`), sample index range, completion count, and duration, with a **Cancel Sweep** (`DELETE`) control for active runs.
5. **Inline SVG Range Bars & Zero-External-CDN `report.html`**: Upon completion, `/summary` populates KPI cards (Completed Samples, Pass Rate, Completed Shards, Failed Shards) and renders horizontal inline `<svg>` metric range bars (`min`–`max` track, cyan `min`–`p95` band, green dot for `mean`, amber tick for `p95`, and violation badges). Clicking **Open HTML Report** opens `/api/v1/cae/sweeps/polyglot/<sweepId>/report.html`, which enforces a strict CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none';`), embeds all CSS and SVG charts inline with zero external CDNs or scripts, and includes a `data:` URI JSON export button suitable for air-gapped environments.

---

## Cluster Backends (`HPC_BACKEND`)

Select the cluster scheduler via the `HPC_BACKEND` environment variable on the ModelScript API server (supported values: `local`, `slurm`, `slurm-rest`, `pbs`, `kuberay`, `k8s-indexed-job`, `sidecar`):

### Slurm (`HPC_BACKEND=slurm`)

Generates reproducible `#SBATCH` scripts (`sbatch-generator.ts`) with job-array directives (`#SBATCH --array=0-N%M`, mapping `totalShards` to `0-<totalShards - 1>` and `maxParallelShards` to `%M`), `OMP_NUM_THREADS`, sanitized user environment variables, optional Apptainer/Singularity wrapping (`--net --network none` when network isolation is enabled), or `unshare -n -r` zero-egress sandboxing. Each array task receives `SLURM_ARRAY_TASK_ID`, which `msx-hpc-worker` resolves automatically.

### Slurm REST (`HPC_BACKEND=slurm-rest`)

Submits jobs over the `slurmrestd` HTTP API (also selected automatically when `HPC_BACKEND=slurm` and `SLURM_REST_URL` is set) using `SLURM_REST_URL`, `SLURM_JWT_TOKEN`, and `SLURM_USER`.

### Kubernetes Indexed Jobs (`HPC_BACKEND=k8s-indexed-job`)

Submits a hardened `batch/v1` `Job` (`K8sIndexedJobDriver`) with:

- `completionMode: "Indexed"`, `completions` set to total shard count, `parallelism` clamped to `maxParallelShards`, and `restartPolicy: "Never"`.
- Air-gapped runtime hardening: `AIRGAP_ENFORCED=true`, `automountServiceAccountToken: false`, `imagePullPolicy: "IfNotPresent"`, a read-only offline bundle PVC mounted at `/var/lib/modelscript/offline-bundle` (`K8S_OFFLINE_BUNDLE_PVC`), and an in-memory `/tmp` `emptyDir`.
- Non-root pod and container security context: `runAsNonRoot: true`, `runAsUser: 10001`, `runAsGroup: 10001`, `fsGroup: 10001`, `seccompProfile.type: "RuntimeDefault"`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, and `capabilities.drop: ["ALL"]`.
- Kubernetes injects `JOB_COMPLETION_INDEX` into each pod so [`msx-hpc-worker`](../architecture/native-acceleration.md#sharded-execution-mode-msx-hpc-worker) executes the corresponding shard deterministically.

### Local Live Domain Runners (`HPC_BACKEND=local`)

When `HPC_BACKEND` is unset (and `RAY_DASHBOARD_URL` is unset) or set to `local`, `createDomainShardRunner` inspects the staged workspace files and routes shards to live in-process domain solvers for six templates before falling back to the native `msx-hpc-worker` (when enabled) or the deterministic `defaultPolyglotShardRunner`:

| Template ID           | Workspace Extension(s)      | Live Domain Solver                                                             |
| :-------------------- | :-------------------------- | :----------------------------------------------------------------------------- |
| `psse-n1`             | `.raw`                      | In-process PSS/E AC power-flow N-1 contingency screening                       |
| `pscad-scr-lvrt`      | `.pscx`                     | In-process PSCAD/EMT weak-grid SCR and LVRT evaluation                         |
| `spice-pvt`           | `.cir`, `.sp`               | In-process SPICE PVT corner & Monte Carlo netlist solver                       |
| `kicad-tolerance`     | `.cir`, `.sp`, `.kicad_sch` | In-process SPICE / KiCad schematic netlist tolerance solver                    |
| `olga-flow-assurance` | `.opi`                      | In-process OLGA multiphase slugging & hydrate verification solver              |
| `lps-surge`           | `.lps`                      | In-process Liquid Pipeline Surge (`SteadyNetworkSolver` + `LiquidSurgeSolver`) |
