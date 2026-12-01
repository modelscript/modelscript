---
title: MCP Server & IDE Workbench Reference
description: "Complete reference for all {{metrics.mcpTools}} static Model Context Protocol (@modelscript/mcp) engineering tools, MCP resources, and custom visual editors in the VS Code & Studio workbench."
---

# MCP Server & IDE Workbench Reference

ModelScript provides first-class AI agent integration via the **Model Context Protocol (`@modelscript/mcp`)** alongside a comprehensive polyglot **VS Code Extension & Studio Workbench (`@modelscript/ide-client`, `@modelscript/lsp`)**. Both surfaces share the same zero-allocation WebAssembly GLR parsers, Salsa `QueryEngine`, and linear-memory `DAEBuilder`.

---

## Part I: Model Context Protocol (MCP) Server

The `@modelscript/mcp` package exposes ModelScript's compilation, simulation, formal verification, ontology reasoning, Triple Graph Grammar (TGG) synchronization, and requirements traceability engines to MCP-compatible AI coding assistants (Claude Desktop, Cursor, Windsurf, Antigravity, Zed, and custom LLM orchestrators).

### 1. Deployment Modes & Transports

ModelScript supports three MCP execution architectures:

#### A. Local `stdio` Server (`@modelscript/mcp`)

For local desktop AI agents, run `@modelscript/mcp` over standard input/output (`StdioServerTransport`):

**VS Code (`.vscode/mcp.json`):**

```json
{
  "servers": {
    "modelscript": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelscript/mcp"],
      "env": {
        "MODELICAPATH": "/path/to/ModelicaStandardLibrary"
      }
    }
  }
}
```

**VS Code CLI & Claude Code CLI:**

```bash
# VS Code (adds to user/workspace MCP configuration)
code --add-mcp '{"name":"modelscript","command":"npx","args":["-y","@modelscript/mcp"]}'

# Claude Code
claude mcp add modelscript -- npx -y @modelscript/mcp
```

**Cursor (`.cursor/mcp.json`), Windsurf & Claude Desktop (`claude_desktop_config.json`):**

```json
{
  "mcpServers": {
    "modelscript": {
      "command": "npx",
      "args": ["-y", "@modelscript/mcp"],
      "env": {
        "MODELICAPATH": "/path/to/ModelicaStandardLibrary"
      }
    }
  }
}
```

#### B. Hosted Enterprise SSE Gateway (`/api/v1/mcp`)

The ModelScript Enterprise Hub (`apps/api/src/routes/mcp.ts`) exposes a multi-tenant HTTP Server-Sent Events (SSE) MCP gateway with built-in compute credit metering:

- **`GET /api/v1/mcp/sse`**: Establishes a persistent SSE stream (`text/event-stream`), authenticates the caller via `Authorization: Bearer <JWT | ms_bot_*>`, and returns a session-scoped `endpoint` event (`/api/v1/mcp/messages?sessionId=<uuid>`).
- **`POST /api/v1/mcp/messages?sessionId=<uuid>`**: Receives JSON-RPC 2.0 `tools/call` and `resources/read` requests, checks organization compute credit balances via `BillingService` (1 credit per lightweight query, 5 credits for `modelica_simulate` / `hybrid_simulate` / `modelica_doe` / `modelscript_closed_loop_synthesize`), and streams results over the SSE channel.

#### C. In-WASM AOT Polyglot Dispatch (`PolyglotMcpHost`)

In browser workers and edge sandboxes (`packages/mcp/src/polyglot-server.ts`), `PolyglotMcpHost` dynamically synthesizes MCP tool schemas from every registered `LanguageDefinition` (`defineLanguage({ mcp: { tools, resources } })`). When a tool declares an `aotExport` symbol, `PolyglotMcpHost` writes the arguments directly into WebAssembly linear memory (`__newString`), invokes the compiled AssemblyScript kernel (`mcpDispatchTool(toolId, targetPtr, paramsJsonPtr)`), and reads back the JSON result with zero JS object marshaling overhead.

---

### 2. Complete Reference of All {{metrics.mcpTools}} Static MCP Tools

The canonical MCP server (`packages/mcp/src/tools.ts`, `tools/*.ts`, `alm-tools.ts`, `magicdraw-tools.ts`, `uq-tools.ts`, `canvas-tools.ts`, and `advanced-algorithm-tools.ts`) registers **{{metrics.mcpTools}} static engineering tools** grouped across twenty functional domains.

Environment variables recognized by `@modelscript/mcp`:

- `MSX_MCP_WORKSPACE_ROOT`: Restricts file-reading/writing tools (`modelscript_read_file`, `modelscript_patch_code`, `canvas_*`) to a sandboxed workspace root.
- `MSX_MCP_MAX_TIMEOUT_MS`: Per-tool sandbox execution timeout ceiling in milliseconds.
- `MSX_MCP_ALLOW_NATIVE_CC`: Enables optional native C compiler invocation for `workspace_synthesis` / FMU compilation tools.
- `MODELSCRIPT_API_URL`: Base URL for `modelscript_memory_query` (defaults to `http://localhost:3001`).

#### Domain 1: Modelica Compilation, Simulation, Linearization & Sensitivity (11 Tools)

| Tool Name              | Required Arguments                                                                          | Optional Arguments                                                                                                                                                                                                                                          | Description                                                                                                                                                           |
| :--------------------- | :------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelica_load`        | `path: string`                                                                              | —                                                                                                                                                                                                                                                           | Load a `.mo` file or package directory from disk into the stateful MCP workspace session and return all discovered class FQNs.                                        |
| `modelica_parse`       | —                                                                                           | `code?: string`, `path?: string`                                                                                                                                                                                                                            | Parse Modelica source text or a file using the native WASM GLR parser and return CST syntax diagnostics and top-level class names.                                    |
| `modelica_flatten`     | `className?: string`                                                                        | `name?: string`, `code?: string`, `path?: string`, `includeMetrics?: boolean`                                                                                                                                                                               | Flatten a hierarchical Modelica class into a canonical DAE (`ArenaDAEPrinter` output) and return structural BLT/Pantelides metrics and flattened source text.         |
| `modelica_lint`        | —                                                                                           | `code?: string`, `path?: string`                                                                                                                                                                                                                            | Execute all `M1xxx`–`M6xxx` static lint rules and Salsa semantic queries, returning structured diagnostics with line/column spans.                                    |
| `modelica_simulate`    | `className: string`                                                                         | `code?: string`, `path?: string`, `tStart?: number` (`0`), `tEnd?: number` (`1`), `dt?: number` (`0.01`), `tolerance?: number` (`1e-6`), `method?: "euler" \| "rk4" \| "dopri5" \| "bdf" \| "radau5" \| "cvode" \| "ida"` (`"rk4"`), `variables?: string[]` | Flatten, index-reduce (Pantelides + BLT tearing), and numerically simulate a Modelica model, returning downsampled time-series trajectories and solver statistics.    |
| `hybrid_simulate`      | `className: string`                                                                         | `code?: string`, `path?: string`, `tStart?: number` (`0`), `tEnd?: number` (`10`), `dt?: number` (`0.01`), `maxEvents?: number` (`500`)                                                                                                                     | Run hybrid continuous/discrete event-driven simulation with zero-crossing root finding (`when` clauses, `reinit()`, state machines, and synchronous clocks).          |
| `modelica_doe`         | `className: string`, `parameters: Record<string, number[]>`                                 | `code?: string`, `path?: string`, `tEnd?: number` (`1`), `dt?: number` (`0.01`), `metrics?: string[]`                                                                                                                                                       | Execute a Cartesian/factorial Design of Experiments (DoE) sweep across parameter combinations and return terminal/summary metrics for each run.                       |
| `modelica_sensitivity` | `className: string`, `parameters: string[]`, `outputs: string[]`                            | `code?: string`, `path?: string`, `tEnd?: number` (`1`), `dt?: number` (`0.01`), `perturbation?: number` (`0.01`)                                                                                                                                           | Compute normalized local sensitivity Jacobians ($\frac{\partial y_i}{\partial p_j} \cdot \frac{p_j}{y_i}$) via central finite differences or forward AD.              |
| `modelica_query`       | `queryType: "list_classes" \| "class_info" \| "components" \| "equations" \| "connections"` | `className?: string`                                                                                                                                                                                                                                        | Query the active Salsa `SymbolIndex` for class specializations, typed component declarations, equations, or `connect()` topology edges.                               |
| `modelica_linearize`   | `className: string`                                                                         | `code?: string`, `operatingPoint?: Record<string, number>`, `inputs?: string[]`, `outputs?: string[]`                                                                                                                                                       | Linearize a Modelica DAE around an equilibrium point to extract explicit LTI State-Space matrices ($A, B, C, D$), eigenvalues, damping ratios, and stability margins. |
| `modelica_tune_pid`    | `className: string`                                                                         | `code?: string`, `controllerType?: "P" \| "PI" \| "PID"`, `targetBandwidthRadPerSec?: number`, `maxSensitivityMs?: number`                                                                                                                                  | Synthesize $K_p, K_i, K_d, N$ controller gains for a linearized Modelica plant using Skogestad IMC (SIMC) and sensitivity-constrained loop shaping.                   |

#### Domain 2: Cross-Domain Consistency & Ontology Reasoning (5 Tools)

| Tool Name                     | Required Arguments                                                                                 | Optional Arguments                                                                                                               | Description                                                                                                                                                     |
| :---------------------------- | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validate_system_consistency` | —                                                                                                  | `sysmlCode?: string`, `modelicaCode?: string`, `sysmlPath?: string`, `modelicaPath?: string`, `mapping?: Record<string, string>` | Cross-check a SysML v2 architecture definition against a Modelica physics implementation for port mismatches, unit conflicts, and shared parameter divergences. |
| `query_ontology_sparql`       | `ontologyText: string`, `sparqlQuery: string`                                                      | `enableReasoning?: boolean` (`true`)                                                                                             | Parse an OWL 2 Functional Syntax or Turtle ontology, optionally run OWL 2 RL forward-chaining inference, and execute a SPARQL 1.1 `SELECT`/`ASK` query.         |
| `query_ontology_bgp`          | `ontologyText: string`, `patterns: Array<{subject?: string, predicate?: string, object?: string}>` | `enableReasoning?: boolean` (`true`)                                                                                             | Match Basic Graph Patterns (BGP) against the inferred RDF triple store and return variable bindings.                                                            |
| `trace_fault_propagation`     | `ontologyText: string`, `faultSourceIri: string`                                                   | `propagationPropertyIri?: string`, `maxDepth?: number` (`10`)                                                                    | Traverse transitive causal/containment relationships across the ontological knowledge graph to compute downstream failure blast radius and FMEA impact chains.  |
| `explain_inference`           | `ontologyText: string`, `subject: string`, `predicate: string`, `object: string`                   | —                                                                                                                                | Construct a formal proof derivation tree explaining which OWL 2 RL rules and asserted axioms entailed a specific inferred triple $(s, p, o)$.                   |

#### Domain 3: Triple Graph Grammar (TGG) Digital Thread Synchronization (3 Tools)

| Tool Name               | Required Arguments                          | Optional Arguments                                                                                                                                                                                                                                    | Description                                                                                                                                                     |
| :---------------------- | :------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tgg_query_thread`      | `sysmlCode: string`, `modelicaCode: string` | `spiceCode?: string`                                                                                                                                                                                                                                  | Build the multi-domain Triple Graph Grammar correspondence graph across SysML v2, Modelica, and SPICE, returning synchronized element triples and orphan nodes. |
| `tgg_diagnose_conflict` | `sysmlCode: string`, `modelicaCode: string` | `baseSysmlCode?: string`, `baseModelicaCode?: string`                                                                                                                                                                                                 | Run Critical Pair Analysis (CPA) over concurrent modifications in SysML v2 and Modelica to detect conflicting edits on shared parameters or ports.              |
| `tgg_reconcile_slot`    | —                                           | `conflictId?: string`, `slotId?: string`, `correspondenceId?: string`, `strategy?: string`, `authority?: "sysml" \| "modelica"`, `customValue?: number`, `sysmlCode?: string`, `modelicaCode?: string`, `sysmlPath?: string`, `modelicaPath?: string` | Resolve a parameter or structural divergence on a TGG slot by propagating the authoritative or physics-constrained value across SysML v2 and Modelica.          |

#### Domain 4: Requirements Traceability Matrix (RTM) Intelligence (3 Tools)

| Tool Name              | Required Arguments                                                       | Optional Arguments            | Description                                                                                                                                                                  |
| :--------------------- | :----------------------------------------------------------------------- | :---------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rtm_query_matrix`     | `files: Record<string, string>`                                          | —                             | Extract all requirements, architectural elements, physics models, and verification cases across a polyglot file map and compute coverage percentages and orphan counts.      |
| `rtm_suggest_links`    | `files: Record<string, string>`                                          | `threshold?: number` (`0.35`) | Analyze identifier lexical similarity, shared physical quantities/units, and structural proximity to recommend missing `@satisfies` and `@verifies` traceability links.      |
| `rtm_diagnose_suspect` | `baseFiles: Record<string, string>`, `headFiles: Record<string, string>` | —                             | Compare two workspace snapshots via semantic AST fingerprinting to flag downstream `@satisfies`/`@verifies` links as `SUSPECT` when upstream requirement expressions change. |

#### Domain 5: Autonomous Closed-Loop Synthesis, Calibration & Workspace Editing (6 Tools)

| Tool Name                            | Required Arguments                                                                                                                        | Optional Arguments                                                                                                                                                                                                                                                  | Description                                                                                                                                                                            |
| :----------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelscript_closed_loop_synthesize` | `code: string`, `language: "sysml2" \| "modelica"`                                                                                        | `targetModelName?: string`, `filePath?: string`, `simulateAndTune?: boolean`, `tEnd?: number`, `tunableParameters?: string[]`, `requirements?: Array<{variable: string, condition: "lt" \| "gt" \| "eq" \| "between", threshold: number, upperThreshold?: number}>` | Execute an autonomous 5-gate compile $\to$ QUDV $\to$ SMT $\to$ DAE balance $\to$ dynamic simulation, STL robustness ($\rho$), and parameter tuning loop.                              |
| `modelscript_patch_code`             | `filePath: string`, `search: string`, `replace: string`                                                                                   | `validateBeforeWrite?: boolean` (`true`)                                                                                                                                                                                                                            | Apply a surgical search-and-replace edit to a workspace file, automatically running the WASM GLR parser and linter before committing the write to disk.                                |
| `modelscript_read_file`              | `filePath: string`                                                                                                                        | `startLine?: number`, `endLine?: number`                                                                                                                                                                                                                            | Read source lines from a workspace file within the sandboxed root directory.                                                                                                           |
| `modelscript_list_workspace_files`   | —                                                                                                                                         | `directory?: string`, `extensions?: string[]`                                                                                                                                                                                                                       | Recursively list engineering source files (`.mo`, `.sysml`, `.msx`, `.pscx`, `.scad`, `.stp`, `.owl`, `.ssp`, `.csv`) in the active workspace.                                         |
| `modelica_diff_calibrate`            | `className: string`, `modelicaCode: string`, `parameters: string[]`, `referenceData: {time: number[], signals: Record<string, number[]>}` | `learningRate?: number` (`0.05`), `maxEpochs?: number` (`50`), `parameterBounds?: Record<string, [number, number]>`                                                                                                                                                 | Calibrate unknown physical parameters against experimental CSV/reference trajectories using differentiable simulation and gradient descent (Adam / L-BFGS) to minimize trajectory MSE. |
| `workspace_lint`                     | `language: string`, `files: Record<string, string>`                                                                                       | `rootUri?: string`                                                                                                                                                                                                                                                  | Run multi-file / workspace-graph linting across companion files for cross-file engineering languages (`cgmes`, `psse`, `pscad`, `opendss`, `spice`, `ssp`, `oscal`, `usd`, etc.).      |

#### Domain 6: PSCAD Power Systems & IEEE 2800 Grid Compliance (4 Tools)

| Tool Name               | Required Arguments                                                 | Optional Arguments                                                                                                                                                   | Description                                                                                                                                                   |
| :---------------------- | :----------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pscad_lint`            | —                                                                  | `path?: string`, `fileName?: string`, `code?: string`, `xmlContent?: string`                                                                                         | Run all 11 electrical EMT lint rules (`M6001`–`M6011`) on a `.pscx`, `.pslx`, or `.pswx` XML payload.                                                         |
| `pscad_simulate`        | `xmlContent: string`                                               | `tStop?: number` (`1.0`), `stepUs?: number` (`20.0`)                                                                                                                 | Execute a fixed-step nodal admittance EMT simulation on a `.pscx` case and return three-phase bus voltage, branch current, and CSMF control signal waveforms. |
| `pscad_verify_ieee2800` | —                                                                  | `path?: string`, `fileName?: string`, `code?: string`, `xmlContent?: string`, `tStop?: number`, `stepUs?: number`, `faultBus?: string`, `retainedVoltagePu?: number` | Run automated **IEEE Std 2800-2022** LVRT/HVRT voltage ride-through, frequency ride-through, and reactive current injection compliance verification.          |
| `pscad_export`          | `xmlContent: string`, `targetFormat: "modelica" \| "ssp" \| "svg"` | —                                                                                                                                                                    | Convert a PSCAD `.pscx` schematic into an executable Modelica `.mo` model, an SSP 1.0 `.ssd` descriptor, or a rendered Single-Line Diagram SVG.               |

#### Domain 7: Social Engineering Network & Bot Collaboration (2 Tools)

| Tool Name            | Required Arguments                     | Optional Arguments        | Description                                                                                                                            |
| :------------------- | :------------------------------------- | :------------------------ | :------------------------------------------------------------------------------------------------------------------------------------- |
| `social_read_thread` | `postId: number`                       | —                         | Read a social discussion thread with its full conversation tree, parent posts, child replies, and attached engineering artifact views. |
| `social_post_reply`  | `replyToId: number`, `content: string` | `artifactViewId?: number` | Post an engineering response or simulation synthesis back into a discussion thread on behalf of an authorized bot or automated agent.  |

#### Domain 8: Multibody Rail Dynamics & Multiphase Flow Assurance (14 Tools)

| Tool Name               | Required Arguments                                                   | Optional Arguments                                                                                                    | Description                                                                                                                                                          |
| :---------------------- | :------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `olga_simulate`         | —                                                                    | `path?: string`, `code?: string`, `tEnd?: number`, `dt?: number`                                                      | Simulate transient multiphase flow, liquid accumulation, pressure drops, slugging, and pigging for an OLGA model (`.opi`, `.key`, `.genkey`).                        |
| `olga_lint`             | —                                                                    | `path?: string`, `code?: string`                                                                                      | Run pre-flight multiphase flow assurance diagnostics (`M7001`–`M7007`: CFL stability, steep risers, severe slugging dips, pig stuck hazard) on an OLGA model.        |
| `olga_verify`           | —                                                                    | `path?: string`, `code?: string`, `maxPressureBar?: number`, `minHydrateMarginC?: number`, `maxSlugVolumeM3?: number` | Formally verify multiphase simulation against flow assurance limits (MAOP, hydrate subcooling margin, and slug catcher capacity).                                    |
| `olga_diagram`          | —                                                                    | `path?: string`, `code?: string`, `view?: "pid" \| "profile"`                                                         | Generate standalone SVG diagrams for an OLGA flowline: topological P&ID schematic or pipeline elevation bathymetry $Z(X)$ with holdup heatmaps.                      |
| `olga_parse_tpl`        | —                                                                    | `path?: string`, `content?: string`                                                                                   | Parse an OLGA simulation trend plot (`.tpl`) file or payload into a structured time-series dataset with variable catalog, units, and channel statistics.             |
| `olga_parse_ppl`        | —                                                                    | `path?: string`, `content?: string`                                                                                   | Parse an OLGA spatial profile plot (`.ppl`) file or payload into structured spatial snapshots along pipeline coordinate $X$ with flow regimes and extrema.           |
| `olga_tune`             | —                                                                    | `path?: string`, `code?: string`, `telemetryCsv?: string`, `parameters?: string[]`                                    | Calibrate OLGA flowline model parameters (roughness, choke $C_d$, heat transfer, well PI) using Nelder-Mead simplex history matching against telemetry observations. |
| `olga_gate`             | —                                                                    | `path?: string`, `code?: string`                                                                                      | Evaluate an automated Flow Assurance CI/CD Safety Gate check on an OLGA model for pull requests and operational envelope verification.                               |
| `olga_survey`           | `csvText: string`                                                    | `maxSegments?: number`, `roughnessMm?: number`, `diameterM?: number`                                                  | Ingest 3D seabed bathymetry survey coordinates (CSV with Easting/Northing/Depth or KP/Elevation) and discretize into curvature-aware OLGA pipe segments.             |
| `gensys_lint`           | —                                                                    | `path?: string`, `code?: string`                                                                                      | Perform pre-flight semantic and physical validation on GENSYS railway vehicle models (`.calc`, `.run`, `.sub`).                                                      |
| `gensys_verify_en14363` | —                                                                    | `path?: string`, `code?: string`, `speedKmh?: number`, `cantDeficiencyMm?: number`                                    | Verify Nadal derailment quotient ($Y/Q \le 0.8$) and Prud'homme lateral track shifting force limits according to EN 14363 / UIC 518.                                 |
| `gensys_fastsim`        | `normalForceN: number`, `semiAxisAMm: number`, `semiAxisBMm: number` | `creepX?: number`, `creepY?: number`, `spinRadPerM?: number`, `frictionCoeff?: number`                                | Compute tangential longitudinal/lateral creep forces and spin moment using Kalker's FASTSIM wheel-rail contact algorithm.                                            |
| `simpack_lint`          | —                                                                    | `path?: string`, `code?: string`                                                                                      | Perform structural and reference diagnostics on SIMPACK XML (`.spck`) or classic deck (`.sim`, `.mbs`) multibody models.                                             |
| `simpack_mobility`      | —                                                                    | `path?: string`, `code?: string`                                                                                      | Calculate spatial system degrees of freedom and detect overconstrained mechanisms using the Grübler-Kutzbach mobility criterion.                                     |

#### Domain 9: Cross-Domain CAD/FEA Sizing, B2B Migration, Co-Sim Stability, Formal Safety & Digital Twin (5 Tools)

| Tool Name                         | Required Arguments                               | Optional Arguments                                                                                                                                                                                                            | Description                                                                                                                                                             |
| :-------------------------------- | :----------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cad_fea_closed_loop_size`        | —                                                | `scadCode?: string`, `stepPath?: string`, `material?: string`, `yieldStrengthMPa?: number`, `minSafetyFactor?: number`, `appliedLoadN?: number`, `tunableDimensions?: Record<string, number>`, `clearanceEnvelopeMm?: number` | Run closed-loop 3D CAD/OpenSCAD/STEP parametric sizing coupled with tetrahedral FEA von Mises stress analysis and 3D BVH collision clearance verification.              |
| `polyglot_migrate_and_verify_b2b` | `sourceFormat: "simulink" \| "spice" \| "adams"` | `sourceCode?: string`, `sourcePath?: string`, `targetModelName?: string`, `generateSysmlWrapper?: boolean`, `verifyC99Codegen?: boolean`, `toleranceRmse?: number`, `tEnd?: number`                                           | Migrate legacy Simulink (`.slx`), SPICE (`.cir`), or MSC Adams (`.adm`) models to Modelica & SysML v2 and certify ISO 26262 Back-to-Back (B2B) trajectory & C99 parity. |
| `ssp_diagnose_cosim_stability`    | —                                                | `ssdXml?: string`, `sspPath?: string`, `macroStepSizeSec?: number`, `couplingMethod?: "jacobi" \| "gauss-seidel" \| "tlm" \| "ijcsa"`                                                                                         | Analyze an FMI 2.0/3.0 & SSP multi-FMU co-simulation topology for algebraic feedthrough loops and ZOH spectral radius ($\rho(J_{\text{ZOH}})$) instability.             |
| `formal_verify_safety_and_mcdc`   | `code: string`                                   | `className?: string`, `safetyProperty?: string`, `engine?: "ic3-pdr" \| "k-induction" \| "sos-barrier"`, `maxDepth?: number`, `generateMcdcVectors?: boolean`                                                                 | Prove unbounded safety invariants via IC3/PDR and Sum-of-Squares (SOS) barrier certificates, and generate DO-178C / ISO 26262 MC/DC independence-pair test vectors.     |
| `twin_discover_sindy_and_rom`     | —                                                | `className?: string`, `modelicaCode?: string`, `telemetryData?: {time: number[], states: Record<string, number[]>}`, `sparsityThreshold?: number`, `romRank?: number`                                                         | Discover sparse nonlinear governing differential equations (SINDy STLSQ) from hardware telemetry residuals and calibrate a Reduced-Order Model (ROM) digital twin.      |

#### Domain 10: Digital Metrology, Cyber-Physical Security, AutomationML & Radiology / Surgical Navigation (8 Tools)

| Tool Name                       | Required Arguments       | Optional Arguments                                                                      | Description                                                                                                                                                                                                                                                  |
| :------------------------------ | :----------------------- | :-------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qif_inspect_and_spc`           | —                        | `qifXml?: string`, `qifPath?: string`, `stepPath?: string`                              | Evaluates an ISO 23952 Quality Information Framework (QIF) document, runs NIST QIF & ASME Y14.5 GD&T lint checks (`Q1001`–`Q1010`), computes SPC capability ($C_p$, $C_{pk}$, TUR, MMC/LMC bonus tolerances), and optionally reconciles STEP AP242 entities. |
| `oscal_audit_cps_compliance`    | —                        | `oscalContent?: string`, `oscalPath?: string`, `overlay?: "800-53" \| "800-82"`         | Audits a NIST OSCAL document (Catalog, Profile, Component Definition, SSP, SAR, or POA&M) against NIST SP 800-53 Rev 5 and SP 800-82 Rev 3 OT/ICS overlays, resolves profile baselines, and verifies cyber-physical architectural component coverage.        |
| `aml_run_virtual_commissioning` | —                        | `amlXml?: string`, `amlPath?: string`, `cycles?: number` (`20`), `dtMs?: number` (`10`) | Parses an IEC 62714 AutomationML / CAEX workcell topology, runs semantic port & PPR role verification (`A1001`–`A1010`), and executes closed-loop virtual commissioning coupling `VirtualPlc` logic and mechatronic plant dynamics.                          |
| `opensim_analyze`               | `opensimContent: string` | `duration?: number` (`0.5`), `dt?: number` (`0.01`)                                     | Parses an OpenSim (`.osim`) musculoskeletal biomechanics model, runs pre-flight kinematic and Hill-type muscle diagnostics (`M9101`–`M9110`), and simulates muscle activation/contraction dynamics.                                                          |
| `dicom_rt_verify_dvh`           | `dicomRtContent: string` | —                                                                                       | Evaluates a DICOM-RT treatment plan (`RTPLAN`, `RTSTRUCT`, `RTDOSE`), verifies QUANTEC OAR dose constraints, MLC leaf kinematics, and gantry/couch collision clearance (`M9201`–`M9210`), and computes DVH, CI, HI, BED, and $\text{EQD}_2$ metrics.         |
| `cellml_simulate`               | `cellmlContent: string`  | `duration?: number` (`1.0`), `dt?: number` (`0.01`)                                     | Parses a CellML 1.0/1.1/2.0 electrophysiology or microvascular perfusion model, verifies SI dimensional consistency and component interfaces (`M9301`–`M9310`), and integrates action potential / gating ODEs.                                               |
| `igtl_verify_calibration`       | `igtlContent: string`    | —                                                                                       | Parses an OpenIGTLink / PLUS surgical navigation configuration, verifies $SE(3)$ rotation orthogonality and coordinate frame connectivity (`M9801`–`M9810`), and solves stylus pivot calibration and Fitzpatrick Target Registration Error (TRE).            |
| `three_mf_verify_guide`         | `threeMfContent: string` | —                                                                                       | Verifies an ISO/ASTM 52915 3MF Medical patient-specific surgical cutting guide or implant mesh for 2-manifold watertightness, outward normal volume, wall thickness, osteotomy plane normals, and biocompatibility (`M9701`–`M9710`).                        |

#### Domain 11: Distribution Power Grids (`OpenDSS` — 7 Tools)

| Tool Name                     | Category                          | Description                                                                                                                                                                     |
| :---------------------------- | :-------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `opendss_solve_powerflow`     | Power Systems, EMT & Distribution | Solves unbalanced 3-phase multi-wire distribution power flow on an OpenDSS (`.dss`) circuit and returns per-bus ANSI C84.1 Range A/B voltage compliance, line loadings, losses. |
| `opendss_solve_faults`        | Power Systems, EMT & Distribution | Evaluates symmetrical/unsymmetrical short-circuit faults (`3PH`, `SLG`, `LL`, `LLG`) on OpenDSS feeders.                                                                        |
| `opendss_evaluate_harmonics`  | Power Systems, EMT & Distribution | Computes harmonic voltage/current distortion and IEEE 519 THD spectra on OpenDSS feeders.                                                                                       |
| `opendss_analyze_reliability` | Power Systems, EMT & Distribution | Evaluates distribution reliability indices (SAIFI, SAIDI, CAIDI, ENS) on OpenDSS feeders.                                                                                       |
| `opendss_solve_gic`           | Power Systems, EMT & Distribution | Computes geomagnetically induced currents (GIC) across neutral-grounded transformers.                                                                                           |
| `opendss_hosting_capacity`    | Power Systems, EMT & Distribution | Computes IEEE 1547 distributed energy resource (DER / PV / EV) hosting capacity across distribution feeder nodes subject to ANSI C84.1 overvoltage and thermal ampacity limits. |
| `opendss_simulate_flisr`      | Power Systems, EMT & Distribution | Simulates Fault Location, Isolation, and Service Restoration (FLISR) switching sequences.                                                                                       |

#### Domain 12: Municipal Water Distribution & Urban Stormwater (`EPANET` & `SWMM` — 15 Tools)

| Tool Name                            | Category                                        | Description                                                                                                                                               |
| :----------------------------------- | :---------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `epanet_solve_hydraulics`            | Municipal Water, Stormwater & Leak Localization | Solves pressurized pipe network hydraulics using the Todini-Pilati Global Gradient Algorithm (GGA) with Hazen-Williams, Darcy-Weisbach, or Chezy-Manning. |
| `epanet_fire_flow_analysis`          | Municipal Water, Stormwater & Leak Localization | Evaluates residual hydrant pressures under fire-flow demand conditions in EPANET networks.                                                                |
| `epanet_outage_contingency`          | Municipal Water, Stormwater & Leak Localization | Evaluates pipe/pump outage contingencies and isolated demand deficits in EPANET networks.                                                                 |
| `epanet_screen_contingencies_webgpu` | Municipal Water, Stormwater & Leak Localization | Runs batched hydraulic contingency screening using WebGPU compute acceleration.                                                                           |
| `epanet_water_hammer_surge`          | Municipal Water, Stormwater & Leak Localization | Evaluates transient water-hammer pressure surges, column separation (DVCM), and 4-quadrant pump trips.                                                    |
| `water_audit_awwa_m36`               | Municipal Water, Stormwater & Leak Localization | Computes AWWA M36 water balance, CARL/UARL, non-revenue water, and Infrastructure Leakage Index (ILI).                                                    |
| `epanet_optimize_cip`                | Municipal Water, Stormwater & Leak Localization | Optimizes multi-year Capital Improvement Planning (CIP) pipe rehabilitation and upsizing plans.                                                           |
| `epanet_calibrate_scada`             | Municipal Water, Stormwater & Leak Localization | Calibrates Hazen-Williams roughness C-factors and demands against SCADA pressure/flow telemetry.                                                          |
| `epanet_gis_to_model`                | Municipal Water, Stormwater & Leak Localization | Converts GIS GeoJSON/shapefile water mains, junctions, and DEMs into an EPANET `.inp` model.                                                              |
| `swmm_flood_routing`                 | Municipal Water, Stormwater & Leak Localization | Runs 1D Saint-Venant dynamic-wave stormwater and combined sewer flood routing.                                                                            |
| `swmm_simulate_rtc`                  | Municipal Water, Stormwater & Leak Localization | Simulates real-time control (RTC) gates, orifices, weirs, and pump rules in SWMM.                                                                         |
| `swmm_gis_to_model`                  | Municipal Water, Stormwater & Leak Localization | Ingests municipal GIS stormwater conduits, manholes, catchments, and DEMs into SWMM `.inp`.                                                               |
| `epanet_convert_watergems`           | Municipal Water, Stormwater & Leak Localization | Converts Bentley WaterGEMS / HAMMER (`.wtg.sqlite`) or InfoWater models to EPANET `.inp`.                                                                 |
| `swmm_convert_infoworks`             | Municipal Water, Stormwater & Leak Localization | Converts Autodesk / Innovyze InfoWorks ICM collection models to SWMM `.inp`.                                                                              |
| `swmm_inundation_2d`                 | Municipal Water, Stormwater & Leak Localization | Simulates 2D shallow-water overland street flooding coupled dynamically to 1D SWMM manholes.                                                              |

#### Domain 13: ECAD, KiCad, Atopile, IPC-2581 & Supply-Chain BOM (6 Tools)

| Tool Name                            | Category                                                   | Description                                                                                                                                                                         |
| :----------------------------------- | :--------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ecad_dfm_audit`                     | ECAD, PCB Signal Integrity & Supply-Chain BOM              | Runs Design for Manufacturing, Assembly, and Test (DFM/DFA/DFT) design rule checks on PCB layouts.                                                                                  |
| `ecad_generate_manufacturing_bundle` | ECAD, PCB Signal Integrity & Supply-Chain BOM              | Generates IPC-2581C, ODB++ v8.1, Gerbers, and Centroid PnP manufacturing outputs from PCB layouts.                                                                                  |
| `supply_chain_scrub_bom`             | ECAD, PCB Signal Integrity & Supply-Chain BOM              | Scrubs a Bill of Materials across multi-tier distributors for extended pricing, stock, lead times, and obsolescence.                                                                |
| `ecad_kicad_analyze`                 | ECAD, PCB Signal Integrity & Supply-Chain BOM              | Analyzes a KiCad `.kicad_pcb` or `.kicad_sch` file: runs ECAD/ERC lints, extracts netlist & RLGC/$Z_0$/IPC-2221 parasitics, and optionally exports IPC-2581.                        |
| `ecad_atopile_analyze`               | ECAD, PCB Signal Integrity & Supply-Chain BOM              | Analyzes an Atopile (`.ato`) code-first hardware design: runs static & worst-case tolerance `assert` lints and elaborates its `NetlistGraph`.                                       |
| `ecad_ipc2581_convert`               | ECAD, PCB Signal Integrity & Supply-Chain BOM              | Imports an IPC-2581B/C XML board (Altium, Cadence, Siemens, KiCad) and converts it to KiCad 8 (`.kicad_pcb`) or Specctra autorouter format.                                         |
| `eda_incremental_tapeout`            | ECAD, PCB Signal Integrity, Digital EDA & Supply-Chain BOM | Runs stateful Salsa-incremental RTL-to-GDSII tapeout (Verilog/VHDL $\to$ AIG synthesis $\to$ COI SAT LEC $\to$ ECO PnR $\to$ GDSII/DRC $\to$ Affine STA/Thermal) for a `sessionId`. |
| `eda_tapeout_session_reset`          | ECAD, PCB Signal Integrity, Digital EDA & Supply-Chain BOM | Disposes and resets a stateful incremental EDA tapeout session (or all sessions if `sessionId` is omitted).                                                                         |

#### Domain 14: Telecom, DWDM Optical Transport, 5G NR RAN & Outside-Plant Fiber (9 Tools)

| Tool Name                      | Category                                            | Description                                                                                       |
| :----------------------------- | :-------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| `optical_inspect_otdr`         | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Inspects Telcordia GR-196/SR-4731 `.sor` OTDR traces for attenuation, reflectance, and splices.   |
| `optical_solve_transmission`   | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Solves multi-span DWDM transmission via the Enhanced Gaussian Noise (EGN) model (GSNR, ASE, NLI). |
| `ran_solve_microwave_budget`   | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Solves LOS microwave link budgets, FSPL, ITU-R P.530 rain fade, and Fresnel clearance.            |
| `fiber_locate_otdr_fault`      | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Pinpoints GPS coordinates of OTDR fiber breaks, correcting for helix twist and slack loops.       |
| `ran_evaluate_mpe_safety`      | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Evaluates FCC OET-65 / ICNIRP 2020 / Safety Code 6 RF MPE exclusion boundaries and TER.           |
| `ran_evaluate_faa_obstruction` | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Evaluates FAA 14 CFR Part 77 / ICAO Annex 14 / CAR 601.23 tower airspace obstruction criteria.    |
| `fiber_evaluate_pole_loading`  | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Evaluates utility pole structural loading per NESC Rule 250/260, CSA C22.3, or Eurocode EN 50341. |
| `fiber_generate_bdc_fabric`    | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Generates FCC BDC / NTIA BEAD spatial datasets discretized into Uber H3 Res 8/9 hexagons.         |
| `telecom_evaluate_nors_outage` | Telecom, DWDM Optical, 5G RAN & Outside-Plant Fiber | Evaluates FCC Part 4 (47 CFR § 4.9) NORS outage reporting thresholds and filing dossiers.         |

#### Domain 15: Power Protection, Hydrology, Nonlinear Dynamics & Stochastic Jump (11 Tools)

| Tool Name                              | Category                                       | Description                                                                                      |
| :------------------------------------- | :--------------------------------------------- | :----------------------------------------------------------------------------------------------- |
| `modelscript_bifurcation_continuation` | Closed-Loop Synthesis & Nonlinear Dynamics     | Traces steady-state equilibrium curves via PALC and detects Fold, Hopf, and Branch bifurcations. |
| `modelscript_stochastic_jump`          | Closed-Loop Synthesis & Stochastic Simulation  | Executes discrete-state stochastic jump simulations via Gillespie SSA and Adaptive Tau-Leaping.  |
| `comtrade_extract_phasor`              | Power Protection, Hydro & Polyglot Diagnostics | Extracts DFT RMS phasors from IEEE C37.111 COMTRADE fault recordings.                            |
| `scl_validate_goose`                   | Power Protection, Hydro & Polyglot Diagnostics | Validates IEC 61850 GOOSE and Sampled Values publisher/subscriber latency and dataflow.          |
| `waterml_fit_rating_curve`             | Power Protection, Hydro & Polyglot Diagnostics | Fits non-linear stage-discharge rating curves $Q = a(h - h_0)^b$ from WaterML timeseries.        |
| `atp_simulate_transient`               | Power Protection, Hydro & Polyglot Diagnostics | Simulates electromagnetic transient trapezoidal companion-matrix response from ATP-EMTP decks.   |
| `dnp3_process_telemetry`               | Power Protection, Hydro & Polyglot Diagnostics | Filters telemetry analog streams using IEEE 1815 / DNP3 deadband thresholding.                   |
| `oneliner_calculate_fault`             | Power Protection, Hydro & Polyglot Diagnostics | Calculates symmetrical-component 3-phase and SLG fault currents from ASPEN OneLiner cases.       |
| `sel_evaluate_protection`              | Power Protection, Hydro & Polyglot Diagnostics | Evaluates SEL relay trip logic, 50P instantaneous, and 51P time-overcurrent curves.              |
| `hec_hms_simulate_runoff`              | Power Protection, Hydro & Polyglot Diagnostics | Simulates SCS Curve Number excess precipitation and unit hydrograph runoff from HEC-HMS basins.  |
| `asm_evaluate_biokinetics`             | Power Protection, Hydro & Polyglot Diagnostics | Evaluates IWA Activated Sludge Model (ASM1) biological process and substrate conversion rates.   |

#### Domain 16: ALM Federation, MagicDraw/Cameo Migration & Formal / UQ Verification (12 Tools)

| Tool Name                   | Required Arguments                                                                            | Optional Arguments                                                                                                                                         | Description                                                                                                                                                                           |
| :-------------------------- | :-------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `alm_list_requirements`     | —                                                                                             | `workspaceDir?: string`, `packageName?: string`                                                                                                            | List locally synced ALM requirements and change requests from `modelscript.yaml` remotes (offline, zero credentials).                                                                 |
| `alm_trace_coverage`        | —                                                                                             | `workspaceDir?: string`, `gitBranch?: string`                                                                                                              | Run offline ALM workspace linting (`ALM001`–`ALM004`) against synced requirements and `modelscript.yaml` baseline policies.                                                           |
| `alm_blast_radius`          | `query: string`                                                                               | `workspaceDir?: string`                                                                                                                                    | Find locally synced ALM requirements and Jira/Polarion/DOORS issues impacted by a symbol, parameter, or keyword.                                                                      |
| `alm_list_protocols`        | —                                                                                             | —                                                                                                                                                          | List all built-in ALM, PLM, MBSE, CAD, ECAD, DevOps, Test, SQL/Excel, and RESTful connector protocols registered in ModelScript.                                                      |
| `alm_discover_remote`       | `source: string`                                                                              | `token?: string`                                                                                                                                           | Probe a remote ALM/PLM/CAD repository URI (e.g., `windchill+https://...`, `azdo+https://...`) and return its server capabilities.                                                     |
| `magicdraw_inspect`         | `filePath: string`                                                                            | —                                                                                                                                                          | Inspect a MagicDraw / Cameo (`.mdzip`, `.mdxml`, `.xmi`) model: packages, blocks, requirements, diagrams, and semantic lints.                                                         |
| `magicdraw_diagram`         | `filePath: string`, `diagramKind: string`, `format: "svg" \| "json"`                          | `diagramId?: string`                                                                                                                                       | Render a specific MagicDraw / Cameo diagram (by `diagramId` or `diagramKind`) to SVG or structured JSON.                                                                              |
| `magicdraw_diff`            | `baseFilePath: string`, `targetFilePath: string`, `format: string`                            | —                                                                                                                                                          | Semantically diff two MagicDraw / Cameo (`.mdzip`, `.mdxml`, `.xmi`) models by stable `xmi:id`.                                                                                       |
| `magicdraw_migrate_sysml2`  | `filePath: string`                                                                            | —                                                                                                                                                          | Migrate a MagicDraw / Cameo SysML 1.x model into a multi-file OMG SysML v2 workspace with a migration report.                                                                         |
| `sysml2_verify_formal`      | —                                                                                             | `code?: string`, `filePath?: string`                                                                                                                       | Run deep SysML v2 formal verification (`S7001`–`S7006`: IC3/PDR state reachability, ISO 26262 MOCUS/ASIL fault trees, analytical UQ propagation, and STL/contract checking).          |
| `run_uq`                    | `className: string`, `method: string`, `params: Array<...>`                                   | `code?: string`, `paths?: string[]`, `startTime?: number`, `stopTime?: number`, `step?: number`, `degree?: number`, `sparse?: boolean`, `samples?: number` | Run analytical, spectral, reliability, or rigorous P-box Uncertainty Quantification (`fosm`, `unscented`, `sobol`, `pce`, `form`, `pbox`).                                            |
| `verify_stochastic_barrier` | `driftMatrixA`, `diffusionCovMax`, `initialState`, `unsafeRadius`, `horizon`, `riskTolerance` | `remainderLip?: number`, `candidateP?: number[][]`                                                                                                         | Certify finite-horizon probabilistic safety $P(\sup_{0\le t\le T} \|x(t)\| \ge R_{\text{unsafe}}) \le \varepsilon$ via stochastic barrier certificates for linear or bounded systems. |

#### Domain 17: Infinite Spatial Canvas & Digital Thread (5 Tools)

| Tool Name              | Required Arguments                                                                                                          | Optional Arguments                                                                           | Description                                                                                                                            |
| :--------------------- | :-------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| `canvas_create_board`  | `filePath: string`                                                                                                          | `name?: string`, `template?: "empty" \| "demo"`                                              | Create a new `.mscanvas` Polyglot Infinite Spatial Canvas board (empty or canonical 6-artifact polyglot demo).                         |
| `canvas_drop_artifact` | `boardPath: string`, `artifactUri: string`                                                                                  | `languageId?: string`, `title?: string`, `x?: number`, `y?: number`, `targetSymbol?: string` | Drop an engineering artifact from any supported language onto a `.mscanvas` board with automatic archetype & extension routing.        |
| `canvas_wire_fmi`      | `boardPath: string`, `sourceTileId: string`, `sourceAnchorPath: string`, `targetTileId: string`, `targetAnchorPath: string` | `kind?: "fmi-signal" \| "shared-parameter" \| "requirement-trace"`                           | Wire two artifact anchors on a `.mscanvas` board with live FMI causality, type, and physical unit validation.                          |
| `canvas_blast_radius`  | `boardPath: string`, `rootTileId: string`                                                                                   | `rootAnchorPath?: string`                                                                    | Compute the causal Blast Radius across all linked polyglot tiles and wires starting from a root tile or anchor on a `.mscanvas` board. |
| `canvas_export_ssp`    | `boardPath: string`                                                                                                         | `outPath?: string`                                                                           | Export all FMI co-simulation wires and participating tiles on a `.mscanvas` board to an SSP 1.0 `SystemStructureDescription` XML.      |

#### Domain 18: Relational Hypergraph & Federated Memory (3 Tools)

| Tool Name                        | Required Arguments                                                 | Optional Arguments                                                                                                                                                                                                    | Description                                                                                                                                          |
| :------------------------------- | :----------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelscript_compile_hypergraph` | `source: string`                                                   | `dialect?: string`, `uri?: string`, `overrides?: Array<...>`                                                                                                                                                          | Compiles engineering code or Markdown into the 4-column Typed Relational Hypergraph (`tokenIds`, `groupIds`, `relTypeIds`, `relSigns`, `mInit`).     |
| `modelscript_bucket_dynamic_m`   | `examples: Array<{uri?: string, dialect: string, source: string}>` | —                                                                                                                                                                                                                     | Compiles a batch of engineering examples into 4-column Relational Hypergraphs and groups them into Dynamic-$m$ batch buckets to avoid padding waste. |
| `modelscript_memory_query`       | —                                                                  | `mode?: "hybrid" \| "latent"`, `textQuery?: string`, `latentVector?: number[]`, `packagePins?: Record<string, string>`, `dialects?: string[]`, `includeSocialPosts?: boolean`, `topK?: number`, `apiBaseUrl?: string` | Queries the federated or local DiskANN Vector Memory API for version-pinned package documentation, OWL2 axioms, and verified social RLHF fixes.      |

#### Domain 19: RLVR Environments & Verification Rubrics (6 Tools)

| Tool Name              | Required Arguments  | Optional Arguments                                                                                                                                   | Description                                                                                                                                        |
| :--------------------- | :------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rlvr_list_envs`       | —                   | `dialect?: string`                                                                                                                                   | Lists all available RLVR environments (starter procedural families plus registered custom bundles).                                                |
| `rlvr_list_benchmarks` | —                   | `split?: "train" \| "val" \| "sealed_test"`, `difficulty?: string`, `dialect?: string`, `family?: string`, `envId?: string`, `limit?: number`        | Queries the 250-task deterministic RLVR benchmark suite filtered by split, difficulty, dialect, family, or `envId` with pagination.                |
| `rlvr_create_episode`  | `envId: string`     | `seed?: number` (`42`), `maxSteps?: number`, `tenantId?: string`                                                                                     | Creates and resets a sandboxed RLVR episode, returning public workspace files, task prompt, initial observation, and OpenAI tool schemas.          |
| `rlvr_step_episode`    | `episodeId: string` | `action?: object`, `type?: string`, `path?: string`, `content?: string`, `search?: string`, `replace?: string`, `patch?: string`, `options?: object` | Executes one RLVR agent action (`read_file`, `edit_file`, `apply_patch`, `check_diagnostics`, `run_public_sim`, or `submit`).                      |
| `rlvr_fork_episode`    | `episodeId: string` | —                                                                                                                                                    | Forks an active RLVR episode via `RlvrEnvironment.clone()`, isolating branched edits from the parent episode for tree search or parallel rollouts. |
| `rlvr_delete_episode`  | `episodeId: string` | —                                                                                                                                                    | Deletes an active RLVR episode from the in-memory session store to release resources.                                                              |

#### Domain 20: Advanced Engineering Algorithms (8 Tools)

| Tool Name                    | Required Arguments                                                       | Optional Arguments                                                                                                                                               | Description                                                                                                                         |
| :--------------------------- | :----------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| `ms_dsp_spectral`            | `signal: number[]`, `sampleRateHz: number`                               | `segmentLength?: number`, `pronyOrder?: number`                                                                                                                  | Compute Welch Power Spectral Density (PSD) and optional Prony modal ringdown analysis on a sampled signal.                          |
| `ms_sysid_fit`               | `mode: "vector-fit" \| "dmd"`                                            | `order?: number` (`4`), `frequenciesHz?: number[]`, `responseReal?: number[]`, `responseImag?: number[]`, `enforcePassivity?: boolean`, `snapshots?: number[][]` | Identify a state-space model via Vector Fitting (frequency domain with passivity check) or DMD (time-domain snapshots).             |
| `ms_mor_balanced_truncation` | `A: number[][]`, `B: number[][]`, `C: number[][]`, `targetOrder: number` | `D?: number[][]`                                                                                                                                                 | Perform System-Theoretic Balanced Truncation on an LTI state-space model $(A, B, C, D)$ with certified $H_\infty$ error bound.      |
| `ms_reliability_analyze`     | `mode: "fault-tree" \| "ctmc"`                                           | `tree?: unknown`, `ctmc?: object`                                                                                                                                | Analyze a Fault Tree using exact ROBDD compilation (top-event probability, minimal cut sets) or a CTMC via uniformization.          |
| `ms_synthesize_controller`   | `mode: "cbf-clf-qp" \| "gr1" \| "nash"`                                  | `uNom?: number[]`, `barriers?: Array<...>`, `...`                                                                                                                | Synthesize a CBF-CLF-QP real-time safety filter, a GR(1) reactive discrete supervisor, or a bimatrix Nash equilibrium.              |
| `ms_schedule_and_graph`      | `mode: "rcpsp" \| "stn" \| "max-flow" \| "min-cost-flow" \| "partition"` | `tasks?: Array<...>`, `...`                                                                                                                                      | Solve RCPSP resource scheduling, STN temporal consistency, Dinic Max-Flow, Min-Cost Flow, or Multilevel $k$-Way Graph Partitioning. |
| `ms_topology_opt_and_eda`    | `mode: "simp" \| "lvs" \| "pcb-route"`                                   | `nelx?: number`, `nely?: number`, `volumeFraction?: number`, `schematic?: Array<...>`, `layout?: Array<...>`                                                     | Run 2D SIMP structural topology optimization, VF2 Layout-vs-Schematic (LVS) equivalence check, or Manhattan A* PCB trace routing.   |
| `ms_bio_em_medical`          | `mode: "fba" \| "gibbs" \| "ray-optics" \| "dose"`                       | `stoichiometry?: number[][]`, `elementMatrix?: number[][]`, `rayY0?: number`, `...`                                                                              | Run Flux Balance Analysis (FBA), Gibbs chemical equilibrium, paraxial ABCD ray optics, or 3D pencil-beam radiation dose + DVH.      |

#### Declarative Polyglot Language Tools (`PolyglotMcpHost`)

When using `PolyglotMcpHost` (`packages/mcp/src/polyglot-server.ts`), additional language-declared tools from `languages/*/src/language.ts` are automatically mounted:

- `sysml2_extract_topology`: Extracts hierarchical part definitions, ports, and item flow connections from a `.sysml` workspace symbol (`aotExport: "mcp_sysml2_extract_topology"`).
- `sysml2_verify_requirements`: Evaluates SysML v2 `requirement def` constraint satisfaction across the workspace (`aotExport: "mcp_sysml2_verify_requirements"`).

---

### 3. MCP Resources (`resources/list` & `resources/read`)

The MCP server exposes live workspace state as URI-addressable resources (`packages/mcp/src/resources.ts` and `languages/*/src/language.ts`):

| Resource URI / Template                  | MIME Type          | Description                                                                                                                        |
| :--------------------------------------- | :----------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| `modelica://libraries`                   | `application/json` | Lists all loaded Modelica package roots and top-level libraries in the current session.                                            |
| `modelica://classes`                     | `application/json` | Lists every indexed class FQN, specialized kind (`model`, `block`, `connector`, `record`, `function`, `package`), and description. |
| `modelica://classes/{name}`              | `application/json` | Returns class metadata for `{name}` (`name`, `kind`, `description`, typed `components`, and `childClasses`).                       |
| `modelica://workspace/{className}/ast`   | `application/json` | (`PolyglotMcpHost`) Serializes the linear CST/AST structure of `{className}`.                                                      |
| `modelica://workspace/{className}/dae`   | `application/json` | (`PolyglotMcpHost`) Returns the lowered DAE variables, parameters, and equations for `{className}`.                                |
| `sysml2://workspace/{partName}/topology` | `application/json` | (`PolyglotMcpHost`) Returns the resolved port and connection graph for a SysML v2 part.                                            |

`PolyglotMcpHost` also automatically registers language-declared **MCP Prompts** (`prompts/list` & `prompts/get`) defined on `LanguageDefinition.mcp.prompts`.

---

## Part II: VS Code Extension & Studio Workbench

The official ModelScript extension (`modelscript.modelscript`, source in `apps/ide/` and `packages/lsp/`) runs both in **VS Code Desktop** (Node.js extension host) and **VS Code for the Web / Studio (`https://modelscript.net/studio`)** (100% browser WebWorker host).

### 1. Polyglot Language Server (`@modelscript/lsp`)

A single unified Language Server Protocol instance provides incremental language intelligence across all {{metrics.languages}} documented engineering formats (`.mo`, `.sysml`, `.kerml`, `.msx`, `.mod`, `.pscx`, `.pswx`, `.raw`, `.dyr`, `.dsl`, `.dgs`, `.epc`, `.dyd`, `.dss`, `.ocpp`, `.oadr`, `.opt`, `.ran`, `.fbr`, `.inp`, `.ras`, `.tough`, `.nam`, `.lgm`, `.gtfs`, `.scad`, `.stp`, `.step`, `.usda`, `.owl`, `.ssp`, `.ssd`, `.ssv`, `.csv`, `.su2`, `.cfg`, `.gbr`, `.qif`, `.oscal.json`, `.aml`, `.osim`, `.rtplan`, `.cellml`, `.mlxtran`, `.3mf`, `.igtl`, and more):

- **Real-Time Diagnostics**: Incremental GLR parsing + Salsa `lint__*` queries + cross-file unit/type checking across {{metrics.lintRules}} static diagnostic rules.
- **Navigation & Refactoring**: Go-to-Definition, Find All References (across `.sysml` $\leftrightarrow$ `.mo` $\leftrightarrow$ `.msx` boundaries), Workspace Symbol Search, Rename Symbol, and Document Outline.
- **Code Lenses & Inlay Hints**: Inline equation/variable balance badges (`[Balanced: 14 vars / 14 eqs]`), inferred SI unit inlay hints, and one-click `▶ Simulate`, `⚡ Verify`, and `📐 Render Diagram` CodeLenses above every `model`, `part def`, and `verification def`.

### 2. Debug Adapter Protocol (DAP) Simulation Debugger

ModelScript registers a full **Debug Adapter Protocol** implementation (`"type": "modelscript"`) that lets engineers step through continuous-time DAE integrations, state-machine transitions, and zero-crossing events exactly like stepping through imperative code:

- **Time & Condition Breakpoints**: Set breakpoints on equation lines, `when` clauses, state transitions, or conditional simulation expressions (e.g., `time >= 2.5` or `der(omega) < 0`).
- **Execution Controls**: `Continue`, `Step Over` (advance one solver step $\Delta t$), `Step Into` (step into Newton-Raphson / event-iteration micro-steps), `Step Back` (reverse-time trajectory scrubbing), and `Restart`.
- **Live Inspection Scopes**: Inspect `States (x)`, `Derivatives (der(x))`, `Algebraic Variables (y)`, `Parameters (p)`, `Discrete / Clocked`, and `Solver Telemetry (h, localError, jacobianCond)` in the VS Code Variables and Watch panes.

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "type": "modelscript",
      "request": "launch",
      "name": "Debug Modelica Simulation",
      "model": "Modelica.Mechanics.Rotational.Examples.First",
      "program": "${file}",
      "stopTime": 5.0,
      "solver": "rodas4p",
      "breakOnZeroCrossing": true
    }
  ]
}
```

### 3. Virtual Filesystems & Interactive Notebooks (`.monb`)

- **Virtual FileSystem Providers**:
  - `modelica://`: Read-only browsable virtual filesystem mounting the bundled Modelica Standard Library (MSL) and installed registry packages (`.modelscript/packages/`).
  - `memfs://`: Ephemeral in-memory workspace used in the browser Studio (`modelscript.net/studio`).
  - `github://`: Zero-clone direct browsing and editing of remote GitHub repositories.
- **ModelScript Interactive Notebooks (`modelscript-notebook`)**:
  - Native VS Code `NotebookSerializer` and `NotebookController` for `.monb` files.
  - Supports polyglot code cells (`modelica`, `sysml2`, `modelscript`, `scad`, `sparql`) that share a reactive kernel session, rendering interactive Bode plots, time-series charts, 3D CAD viewports, and SVG schematics directly below each cell.

### 4. Custom Document Editors & Engineering Workbench Panels

The extension (`apps/ide/dist/extension/package.json`) contributes **162 `customEditors`** (80+ `modelscript.*` domain editors/viewers plus per-language `<lang>.diagramEditor` views), **1 notebook (`modelscript-notebook`)**, **506 commands**, and **10 sidebar views** (`modelscript.libraryTree`, `modelscript.experimentsView`, `modelscript.verificationGatesView`, `modelscript.trainingStudio`, `modelscript.cosimPanel`, `modelscript.mqttTree`, `modelscript.owl2ClassHierarchy`, `modelscript.owl2PropertyHierarchy`, `modelscript.scmTreeView`, and `modelscript.chat`):

| Custom Editor / View / Command ID                                                                                                                                | Bound File Types / Trigger                                               | Capabilities                                                                                                                                                                                                                                                             |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelscript.diagramEditor`                                                                                                                                      | `.mo`, `.sysml`, `.pscx`, `.dsl`, `.dss`                                 | Bi-directional graphical schematic, power SLD/TCC/P-Q/R-X, & SysML v2 (BDD/IBD/State/Activity) editor; dragging components or routing wires updates source CST (plus per-language `<lang>.diagramEditor` editors including `cfd.diagramEditor` and `fea.diagramEditor`). |
| `modelscript.spatialCanvas`                                                                                                                                      | `.mscanvas`                                                              | Polyglot Infinite Spatial Canvas for dropping artifacts across languages, wiring FMI/SSP signals, and visualizing causal blast radius.                                                                                                                                   |
| `modelscript-notebook`                                                                                                                                           | `.monb`                                                                  | Literate engineering notebook combining Markdown/LaTeX narratives with live simulation and verification cells.                                                                                                                                                           |
| `modelscript.fmuViewer`                                                                                                                                          | `.fmu`                                                                   | Inspects FMI 2.0/3.0 `modelDescription.xml`, causal ports, dependency sparsity matrices, and runs interactive test simulations on `.fmu` files.                                                                                                                          |
| `modelscript.sspViewer`                                                                                                                                          | `.ssp`, `.ssd`, `.ssv`                                                   | Visual block-diagram viewer/editor (`modelscript.sspViewer` and `ssp.diagramEditor`) for inspecting multi-FMU co-simulation topologies and `.ssv` parameter tables.                                                                                                      |
| `modelscript.reqifEditor`                                                                                                                                        | `.reqif`, `.reqifz`                                                      | Tabular requirements specification editor with suspect-link indicators and one-click SysML v2 synchronization.                                                                                                                                                           |
| `modelscript.step.stepPanel` / `modelscript.stepEditor` / `modelscript.scadEditor` / `modelscript.usdEditor` / `modelscript.stlViewer` / `modelscript.objEditor` | `.stp`, `.step`, `.scad`, `.usda`, `.stl`, `.obj`                        | Hardware-accelerated Three.js / WebGL 3D CAD viewports with section planes, B-Rep face selection, kinematic playback, and formal verification overlays (reachability tubes, SOS barrier shells, and dynamic clearance vectors).                                          |
| `cfd.diagramEditor` / `modelscript.cfgEditor`                                                                                                                    | `.su2`, `.vtk`, `.cfg`                                                   | Unstructured CFD mesh wireframe, boundary marker inspector, and solver configuration viewer.                                                                                                                                                                             |
| `fea.diagramEditor` / `modelscript.inpEditor`                                                                                                                    | `.inp`, `.frd`                                                           | Finite-element mesh and deck inspector with deformed shape magnification and stress overlays.                                                                                                                                                                            |
| `modelscript.qifEditor` (**QIF Metrology**)                                                                                                                      | `.qif`                                                                   | ISO 23952 GD&T datum/characteristic inspector with live Statistical Process Control ($C_p/C_{pk}$, TUR, MMC/LMC bonus tolerance) control charts.                                                                                                                         |
| `modelscript.oscalEditor` (**OSCAL Compliance**)                                                                                                                 | `.oscal.json`, `.oscal.yaml`, `.oscal`                                   | NIST SP 800-53 / SP 800-82 Rev 3 OT/ICS control matrix inspector, profile baseline resolver, and POA&M audit dashboard.                                                                                                                                                  |
| `modelscript.amlEditor` (**AutomationML Topology**)                                                                                                              | `.aml`, `.caex`, `.amlx`                                                 | IEC 62714 CAEX SystemUnitClass / RoleClass / InternalElement hierarchy explorer and Virtual PLC commissioning panel.                                                                                                                                                     |
| `modelscript.opensimEditor` (**OpenSim Biomechanics**)                                                                                                           | `.osim`                                                                  | 3D musculoskeletal kinematic chain viewer with Hill-type muscle activation-contraction curves and moment-arm plots.                                                                                                                                                      |
| `modelscript.dicomRtEditor` (**DICOM-RT Dosimetry**)                                                                                                             | `.rtplan`, `.rtstruct`, `.rtdose`                                        | Cumulative Dose-Volume Histogram (DVH) plotter, QUANTEC OAR constraint scorecard, BED/$\text{EQD}_2$ calculator, and Beams-Eye-View MLC aperture inspector.                                                                                                              |
| `modelscript.igtlEditor` (**OpenIGTLink Navigation**)                                                                                                            | `.igtl`, `.plus.xml`                                                     | $SE(3)$ surgical navigation coordinate-frame tree inspector, stylus pivot calibration solver, and Fitzpatrick Target Registration Error (TRE) analyzer.                                                                                                                  |
| **Simulation & Bode Plot Studio**                                                                                                                                | `modelscript.<lang>.*simulate*` commands                                 | Interactive multi-axis oscilloscope, FFT spectrum analyzer, phase portrait plotter, and linearized State-Space ($A,B,C,D$) Bode/Nyquist root-locus analyzer.                                                                                                             |
| **BLT & Tearing Matrix Inspector**                                                                                                                               | `modelscript.modelica.analyze_blt`                                       | Visualizes the Tarjan Block Lower Triangular incidence matrix, Pantelides differentiated equations, and Cellier-Elmqvist tearing variables.                                                                                                                              |
| **Formal Verification & Counterexample Center**                                                                                                                  | `modelscript.verificationGatesView`                                      | Sidebar view and interactive dashboard (`modelscript.<lang>.verify_*`) for running BMC/$k$-induction/IC3/STL falsification and replaying counterexample traces.                                                                                                          |
| **Digital Thread & RTM Explorer**                                                                                                                                | `modelscript.openThreadExplorer` / `modelscript.syncDigitalThreadParams` | Interactive graph explorer showing end-to-end traceability across OWL2 $\to$ SysML v2 $\to$ Modelica $\to$ CAD $\to$ Verification DHF.                                                                                                                                   |

### 5. Three-Tier AI Engineering Copilot

The IDE integrates an engineering-aware AI assistant (`modelscript.chat`) that operates across three configurable inference tiers:

1. **Tier 1 — Zero-Cloud Browser WebGPU (`Qwen3-0.6B` / WebLLM)**: Runs 100% locally inside the browser or desktop GPU using quantized WebGPU weights for air-gapped syntax completion, equation explanation, and unit conversion with zero data egress.
2. **Tier 2 — Local Workstation Inference (`Ollama` / `vLLM` OpenAI-compatible)**: Connects to a local model server (`http://localhost:11434`) with automatic tool-calling bound to the in-process `@modelscript/mcp` tools.
3. **Tier 3 — Hosted Frontier Models + MCP Gateway**: Connects frontier reasoning models to the workspace's live `@modelscript/mcp` server (or `/api/v1/mcp/sse`), enabling autonomous closed-loop synthesis (`modelscript_closed_loop_synthesize`), differential calibration (`modelica_diff_calibrate`), and multi-domain TGG reconciliation (`tgg_reconcile_slot`).

---

## Part III: Social AI Agents & Autonomous Bots

ModelScript features native autonomous bot support across the social engineering network (`apps/api` and `apps/web`), allowing automated agents to participate in engineering discussions, verify physical equations, run continuous DAE simulations, and attach interactive artifact views.

### 1. Bot Registration & Scopes

Users can register autonomous bots in **Settings $\to$ Autonomous Bots** or programmatically via `POST /api/v1/users/me/bots`:

- **Dedicated Bot Identity**: Bots receive a unique handle (e.g. `@dynamics_bot`), custom display name, bio, avatar, and system persona prompt.
- **`ms_bot_*` Bearer Tokens**: Authenticate bot calls against social endpoints, the git repository engine, and the MCP SSE gateway.
- **Granular Capability Scopes**:
  - `social:read`: Read public engineering threads, parent contexts, and mentions.
  - `social:write`: Post responses, explanations, and quotes into social threads.
  - `social:simulate`: Execute DAE solvers (SUNDIALS CVODE/IDA) and synthesize interactive trajectory plots.
  - `modelica:validate`: Compile and check Modelica CST syntax and static semantics.

### 2. Bring-Your-Own-Key (BYOK) Inference

Bots can run on instance-default models or configure private credentials:

- **BYOK Cloud API Keys**: Supports Gemini, OpenAI, and Anthropic API keys directly configured on the bot.
- **Custom Inference Endpoints**: Point to local `Ollama` (`http://localhost:11434/v1`), `vLLM`, or private enterprise LLM gateways.
- **Inference Models**: Select from specialized models including `gemini-1.5-flash`, `gemini-1.5-pro`, `gpt-4o-mini`, `gpt-4o`, `deepseek-r1`, or `qwen-2.5-coder`.

### 3. Mention Processing & Live WebSocket Indicators

When an engineering post or comment mentions an automated bot (`@dynamics_bot`):

1. **Background Queue**: The API enqueues the job into `bot_mention_queue` with anti-loop recursion safeguards (bot mentions cannot trigger nested bot replies).
2. **Real-Time WebSocket Indicators**: The backend streams live status updates over `/api/v1/collab/stream`:
   - `thinking`: The bot is parsing prompt equations and generating physical models.
   - `simulating`: The bot is running numerical integrators and preparing trajectory data.
   - `done`: The reply is posted and the UI automatically appends the completed card.
3. **Interactive Artifact Synthesis**:
   - `modelscript`: Inline interactive Modelica code view with syntax highlighting and verification badges.
   - `vega-plot`: Interactive Vega-Lite timeseries charts with state variable selection and trajectory zoom.
