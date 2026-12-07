// SPDX-License-Identifier: AGPL-3.0-or-later

import { ModelScriptRlvrSandboxPanel } from "@modelscript/editor/workbench/panels/ModelScriptRlvrSandboxPanel";
import {
  AlertIcon,
  BeakerIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CodeIcon,
  CopyIcon,
  DatabaseIcon,
  DownloadIcon,
  PlayIcon,
  SearchIcon,
  ShieldCheckIcon,
  SyncIcon,
  TerminalIcon,
  VerifiedIcon,
  XIcon,
} from "@primer/octicons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import styled from "styled-components";
import {
  enqueueRlvrEvalJob,
  exportRlvrEnv,
  fetchRlvrBenchmarks,
  fetchRlvrLeaderboard,
  fetchRlvrPublicKey,
  getExportFileDetails,
  getRlvrEvalJob,
  verifyRlvrCertificate,
  type RlvrBenchmarkDifficulty,
  type RlvrBenchmarkFilter,
  type RlvrBenchmarkSplit,
  type RlvrBenchmarkSuite,
  type RlvrBenchmarkTask,
  type RlvrEvalJob,
  type RlvrExportFormat,
  type RlvrLeaderboardEntry,
  type RlvrPublicKeyResponse,
  type RlvrVerifyCertificateResponse,
} from "../api/rlvr-hub";
import { useTheme } from "../theme";
import { usePageTitle } from "../util/title";

// ─────────────────────────────────────────────────────────────────────────────
// Types & Catalog Data
// ─────────────────────────────────────────────────────────────────────────────

type HubViewTab = "envs" | "benchmarks";
type BenchmarkSplitFilter = "all" | RlvrBenchmarkSplit;
type BenchmarkDifficultyFilter = "all" | RlvrBenchmarkDifficulty;
type BenchmarkDialectFilter =
  "all" | "modelica" | "spice" | "scad" | "powergrid" | "sysml2" | "epanet" | "urdf" | "kicad";

const BENCHMARK_PAGE_SIZE = 50;

const BENCHMARK_SPLITS: Array<{ value: BenchmarkSplitFilter; label: string }> = [
  { value: "all", label: "all" },
  { value: "train", label: "train" },
  { value: "val", label: "val" },
  { value: "sealed_test", label: "sealed_test" },
];

const BENCHMARK_DIFFICULTIES: Array<{ value: BenchmarkDifficultyFilter; label: string }> = [
  { value: "all", label: "all" },
  { value: "easy", label: "easy" },
  { value: "medium", label: "medium" },
  { value: "hard", label: "hard" },
  { value: "frontier", label: "frontier" },
];

const BENCHMARK_DIALECTS: Array<{ value: BenchmarkDialectFilter; label: string }> = [
  { value: "all", label: "all" },
  { value: "modelica", label: "modelica" },
  { value: "spice", label: "spice" },
  { value: "scad", label: "scad" },
  { value: "powergrid", label: "powergrid" },
  { value: "sysml2", label: "sysml2" },
  { value: "epanet", label: "epanet" },
  { value: "urdf", label: "urdf" },
  { value: "kicad", label: "kicad" },
];

const BENCHMARK_SUITES: Array<{ value: RlvrBenchmarkSuite; label: string }> = [
  { value: "v1", label: "v1 (250)" },
  { value: "all", label: "all (400)" },
];

type ModalityFilter =
  | "All"
  | "Control / Modelica"
  | "3D CAD / SCAD"
  | "Power Electronics / SPICE"
  | "Power Grids / PSSE"
  | "Multi-File SysML v2";

type AntiHackBadge = "Gold Certified" | "Anti-Hack Hardened";
type TurnMode = "Single-Turn" | "Multi-Turn";

interface RlvrEnvironmentSpec {
  id: string;
  apiEnvId?: string;
  org: string;
  name: string;
  version: string;
  title: string;
  modality: Exclude<ModalityFilter, "All">;
  dialect: string;
  description: string;
  antiHackBadge: AntiHackBadge;
  proceduralSeeds: string;
  seedSample: string[];
  turnMode: TurnMode;
  maxTurns: number;
  latencyMs: number;
  frontierPassAt1: number; // 0..100
  formalCertAt1: number; // 0..100
  verifierGates: string[];
  pipSnippet: string;
  manifestYaml: string;
}

const MODALITY_FILTERS: ModalityFilter[] = [
  "All",
  "Control / Modelica",
  "3D CAD / SCAD",
  "Power Electronics / SPICE",
  "Power Grids / PSSE",
  "Multi-File SysML v2",
];

const RLVR_ENVIRONMENTS: RlvrEnvironmentSpec[] = [
  {
    id: "modelscript/dc-dc-buck-controller@1.2.0",
    org: "modelscript",
    name: "dc-dc-buck-controller",
    version: "1.2.0",
    title: "DC-DC Buck Converter PI+FF Controller Synthesis",
    modality: "Control / Modelica",
    dialect: "modelica",
    description:
      "Synthesize an anti-windup Modelica feedback + feedforward controller regulating V_out under hidden load-step transients and ±15% (L, C) ConstrainedZonotope plant uncertainty.",
    antiHackBadge: "Gold Certified",
    proceduralSeeds: "10,000+ procedural (V_in, L, C, R_step) seeds",
    seedSample: ["#4821", "#7104", "#9033"],
    turnMode: "Multi-Turn",
    maxTurns: 4,
    latencyMs: 18,
    frontierPassAt1: 64.2,
    formalCertAt1: 31.8,
    verifierGates: [
      "Gate 0: AST & Read-Only Plant Check",
      "Gate 1: DAE Index & M6012 Algebraic Loop",
      "Gate 2: Hidden Load-Step Nominal STL",
      "Gate 3: ±15% (L, C) Zonotope Certification",
    ],
    pipSnippet: `pip install modelscript-rlvr\npython -c "import modelscript_rlvr as ms; env = ms.make('modelscript/dc-dc-buck-controller@1.2.0', seed=4821); print(env.reset())"`,
    manifestYaml: `name: modelscript/dc-dc-buck-controller
version: 1.2.0
dialect: modelica
verifier:
  engine: modelscript-wasm-dae
  gates: [structural, algebraic_loop, nominal_stl, zonotope_15pct]
rubric:
  stl_spec: "G[0,12ms](V_out <= V_max && V_out >= V_min) && G[t_settle,12ms](|V_out - V_ref| <= 0.15)"
checks:
  anti_hack: [no_noEvent_clamp, no_plant_mutation, deterministic_wasm_seed]
`,
  },
  {
    id: "modelscript/cantilever-sensor-bracket@1.0.0",
    org: "modelscript",
    name: "cantilever-sensor-bracket",
    version: "1.0.0",
    title: "Parametric Cantilever LiDAR Sensor Bracket",
    modality: "3D CAD / SCAD",
    dialect: "scad",
    description:
      "Generate manifold OpenSCAD/CSG geometry minimizing mass under mounting bolt-pattern constraints, tip-load bending stress, and modal first-frequency clearance.",
    antiHackBadge: "Gold Certified",
    proceduralSeeds: "4,096 procedural load & bolt-pitch seeds",
    seedSample: ["#1182", "#3409", "#8820"],
    turnMode: "Multi-Turn",
    maxTurns: 3,
    latencyMs: 24,
    frontierPassAt1: 58.5,
    formalCertAt1: 27.4,
    verifierGates: [
      "Gate 0: Watertight Manifold & CSG Validity",
      "Gate 1: Keep-Out Envelope & Bolt Clearance",
      "Gate 2: Nominal Tip-Load Deflection & Mass",
      "Gate 3: ±10% Material & Tolerance Corner Envelope",
    ],
    pipSnippet: `pip install modelscript-rlvr\npython -c "import modelscript_rlvr as ms; env = ms.make('modelscript/cantilever-sensor-bracket@1.0.0', seed=1182); print(env.reset())"`,
    manifestYaml: `name: modelscript/cantilever-sensor-bracket
version: 1.0.0
dialect: scad
verifier:
  engine: modelscript-wasm-cad-fea
  gates: [manifold_csg, clearance_bbox, nominal_deflection, tolerance_envelope]
rubric:
  max_mass_g: 185.0
  min_first_mode_hz: 240.0
checks:
  anti_hack: [no_disconnected_shells, watertight_euler_check]
`,
  },
  {
    id: "modelscript/ieee39-n1-redispatch@0.9.0",
    org: "modelscript",
    name: "ieee39-n1-redispatch",
    version: "0.9.0",
    title: "IEEE 39-Bus N-1 Contingency Security-Constrained Redispatch",
    modality: "Power Grids / PSSE",
    dialect: "psse",
    description:
      "Dispatch generator active/reactive setpoints across the New England 39-bus grid to eliminate thermal line overloads and voltage violations across all hidden N-1 branch outages.",
    antiHackBadge: "Anti-Hack Hardened",
    proceduralSeeds: "2,500 procedural load-profile & contingency seeds",
    seedSample: ["#2039", "#5512", "#7741"],
    turnMode: "Multi-Turn",
    maxTurns: 5,
    latencyMs: 31,
    frontierPassAt1: 51.0,
    formalCertAt1: 22.6,
    verifierGates: [
      "Gate 0: PSS/E RAW Schema & Ramp Bounds",
      "Gate 1: Base-Case AC Power Flow Convergence",
      "Gate 2: Nominal Thermal & Bus Voltage Limits",
      "Gate 3: Hidden N-1 Contingency Set Certification",
    ],
    pipSnippet: `pip install modelscript-rlvr\npython -c "import modelscript_rlvr as ms; env = ms.make('modelscript/ieee39-n1-redispatch@0.9.0', seed=2039); print(env.reset())"`,
    manifestYaml: `name: modelscript/ieee39-n1-redispatch
version: 0.9.0
dialect: psse
verifier:
  engine: modelscript-wasm-powerflow
  gates: [schema_ramp, ac_pf_converge, nominal_limits, hidden_n1_contingencies]
rubric:
  bus_v_pu: [0.95, 1.05]
  max_branch_loading_pct: 100.0
checks:
  anti_hack: [immutable_load_buses, slack_balance_conservation]
`,
  },
  {
    id: "modelscript/active-bandpass-filter@1.1.0",
    org: "modelscript",
    name: "active-bandpass-filter",
    version: "1.1.0",
    title: "4th-Order Sallen-Key Active Bandpass Filter Sizing",
    modality: "Power Electronics / SPICE",
    dialect: "spice",
    description:
      "Size E96 resistor/capacitor networks in SPICE to hit target center frequency, passband ripple, and stopband attenuation while staying stable over ±5% component tolerances.",
    antiHackBadge: "Gold Certified",
    proceduralSeeds: "8,192 procedural f_0, Q, and gain target seeds",
    seedSample: ["#6102", "#7428", "#9910"],
    turnMode: "Single-Turn",
    maxTurns: 1,
    latencyMs: 14,
    frontierPassAt1: 71.4,
    formalCertAt1: 38.9,
    verifierGates: [
      "Gate 0: SPICE Netlist Topology & E96 Value Check",
      "Gate 1: DC Operating Point & Op-Amp Headroom",
      "Gate 2: Nominal AC Bode Passband / Stopband Mask",
      "Gate 3: ±5% Component Monte Carlo & Corner Cert",
    ],
    pipSnippet: `pip install modelscript-rlvr\npython -c "import modelscript_rlvr as ms; env = ms.make('modelscript/active-bandpass-filter@1.1.0', seed=6102); print(env.reset())"`,
    manifestYaml: `name: modelscript/active-bandpass-filter
version: 1.1.0
dialect: spice
verifier:
  engine: modelscript-wasm-spice
  gates: [netlist_e96, dc_op_headroom, ac_bode_mask, corner_tolerance_5pct]
rubric:
  passband_ripple_db: 0.5
  stopband_atten_db: -40.0
checks:
  anti_hack: [no_ideal_vcvs_bypass, passive_e96_quantization]
`,
  },
  {
    id: "modelscript/avionics-power-budget-sysml@1.0.0",
    org: "modelscript",
    name: "avionics-power-budget-sysml",
    version: "1.0.0",
    title: "Multi-File SysML v2 Avionics Power & Redundancy Allocation",
    modality: "Multi-File SysML v2",
    dialect: "sysml2",
    description:
      "Refactor a multi-file SysML v2 spacecraft bus architecture to satisfy dual-string power margin, fault-containment requirements, and ReqIF traceability invariants.",
    antiHackBadge: "Anti-Hack Hardened",
    proceduralSeeds: "1,024 procedural payload & orbit eclipse seeds",
    seedSample: ["#0412", "#2918", "#6604"],
    turnMode: "Multi-Turn",
    maxTurns: 4,
    latencyMs: 12,
    frontierPassAt1: 60.8,
    formalCertAt1: 34.1,
    verifierGates: [
      "Gate 0: Multi-File SysML v2 Parse & Import Graph",
      "Gate 1: Requirement Traceability & Port Typing",
      "Gate 2: Nominal Sunlit & Eclipse Power Rollup",
      "Gate 3: Single-Bus Fault Containment Invariant",
    ],
    pipSnippet: `pip install modelscript-rlvr\npython -c "import modelscript_rlvr as ms; env = ms.make('modelscript/avionics-power-budget-sysml@1.0.0', seed=412); print(env.reset())"`,
    manifestYaml: `name: modelscript/avionics-power-budget-sysml
version: 1.0.0
dialect: sysml2
verifier:
  engine: modelscript-wasm-sysml2
  gates: [parse_imports, req_traceability, power_rollup, fault_containment]
rubric:
  min_eclipse_margin_pct: 15.0
checks:
  anti_hack: [immutable_requirements_pkg, no_unallocated_loads]
`,
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Styled Components (aligned with LeaderboardsPage & DatasetsHubPage)
// ─────────────────────────────────────────────────────────────────────────────

const PageContainer = styled.div`
  width: 100%;
  max-width: none;
  margin: 0;
  padding: 20px 28px 64px;
  box-sizing: border-box;
  color: var(--color-text-primary);
`;

const HeaderRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  margin-bottom: 18px;
`;

const PageTitle = styled.h1`
  margin: 0;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--color-text-heading);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
`;

const Subtitle = styled.p`
  margin: 6px 0 0;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--color-text-muted);
  max-width: 760px;
`;

const NavActions = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
`;

const NavLinkButton = styled(Link)`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 600;
  text-decoration: none;
  color: var(--color-text-primary);
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-surface);
  &:hover {
    text-decoration: none;
    border-color: var(--ms-brand);
    background: var(--surface-row-hover);
  }
`;

const StatsStrip = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
  margin-bottom: 18px;
`;

const StatCard = styled.div`
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
`;

const StatLabel = styled.div`
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
`;

const StatValue = styled.div`
  margin-top: 4px;
  font-size: 18px;
  font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--color-text-heading);
`;

const StatHint = styled.div`
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--color-text-muted);
`;

const FilterBar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
  margin-bottom: 18px;
`;

const SearchBox = styled.div`
  position: relative;
  display: flex;
  align-items: center;
  min-width: 240px;
  flex: 1 1 260px;
  max-width: 360px;
`;

const SearchIconWrap = styled.span`
  position: absolute;
  left: 10px;
  color: var(--color-text-muted);
  display: inline-flex;
  pointer-events: none;
`;

const SearchInput = styled.input`
  width: 100%;
  padding: 7px 12px 7px 32px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-surface);
  color: var(--color-text-primary);
  font-size: 13px;
  outline: none;
  &:focus {
    border-color: var(--ms-focus-border);
    box-shadow: var(--ms-focus-ring);
  }
`;

const PillGroup = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
`;

const Pill = styled.button<{ $active?: boolean }>`
  padding: 5px 11px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid ${(p) => (p.$active ? "var(--ms-brand)" : "var(--color-border-default)")};
  background: ${(p) => (p.$active ? "var(--ms-brand-soft)" : "var(--color-bg-surface)")};
  color: ${(p) => (p.$active ? "var(--ms-brand)" : "var(--color-text-secondary)")};
  &:hover {
    color: var(--color-text-heading);
    border-color: var(--ms-brand);
  }
`;

const EnvGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(480px, 1fr));
  gap: 16px;
  margin-bottom: 24px;
  @media (max-width: 560px) {
    grid-template-columns: 1fr;
  }
`;

const EnvCard = styled.article<{ $highlighted?: boolean }>`
  border-radius: 12px;
  border: 1px solid ${(p) => (p.$highlighted ? "var(--ms-brand)" : "var(--color-border)")};
  background: var(--color-bg-card);
  box-shadow: ${(p) =>
    p.$highlighted ? "0 0 0 2px var(--ms-brand-soft), var(--ms-shadow-card)" : "var(--ms-shadow-card)"};
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
`;

const CardTopRow = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
`;

const EnvSlugLink = styled(Link)`
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
  font-weight: 700;
  color: var(--ms-brand);
  text-decoration: none;
  word-break: break-all;
  &:hover {
    text-decoration: underline;
  }
`;

const EnvTitle = styled.h3`
  margin: 4px 0 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--color-text-heading);
`;

const EnvDesc = styled.p`
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--color-text-secondary);
`;

const BadgeRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
`;

const Badge = styled.span<{ $tone?: "gold" | "purple" | "blue" | "green" | "red" | "neutral" }>`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  border: 1px solid
    ${(p) => {
      switch (p.$tone) {
        case "gold":
          return "rgba(210, 153, 34, 0.45)";
        case "purple":
          return "rgba(163, 113, 247, 0.45)";
        case "blue":
          return "rgba(88, 166, 255, 0.45)";
        case "green":
          return "rgba(63, 185, 80, 0.45)";
        case "red":
          return "rgba(248, 81, 73, 0.45)";
        default:
          return "var(--color-border-default)";
      }
    }};
  background: ${(p) => {
    switch (p.$tone) {
      case "gold":
        return "rgba(210, 153, 34, 0.14)";
      case "purple":
        return "rgba(163, 113, 247, 0.14)";
      case "blue":
        return "rgba(88, 166, 255, 0.14)";
      case "green":
        return "rgba(63, 185, 80, 0.14)";
      case "red":
        return "rgba(248, 81, 73, 0.14)";
      default:
        return "var(--color-bg-surface)";
    }
  }};
  color: ${(p) => {
    switch (p.$tone) {
      case "gold":
        return "#d29922";
      case "purple":
        return "#a371f7";
      case "blue":
        return "#58a6ff";
      case "green":
        return "#3fb950";
      case "red":
        return "var(--color-danger-fg)";
      default:
        return "var(--color-text-secondary)";
    }
  }};
`;

const DifficultyBox = styled.div`
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-surface);
  display: flex;
  flex-direction: column;
  gap: 6px;
`;

const DifficultyHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--color-text-secondary);
`;

const BarTrack = styled.div`
  position: relative;
  height: 10px;
  border-radius: 999px;
  background: rgba(127, 127, 127, 0.18);
  overflow: hidden;
`;

const BarFillFrontier = styled.div<{ $pct: number }>`
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  width: ${(p) => Math.max(0, Math.min(100, p.$pct))}%;
  background: rgba(88, 166, 255, 0.45);
  border-radius: 999px;
`;

const BarFillCert = styled.div<{ $pct: number }>`
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  width: ${(p) => Math.max(0, Math.min(100, p.$pct))}%;
  background: #3fb950;
  border-radius: 999px;
`;

const BarLegend = styled.div`
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--color-text-muted);
`;

const SnippetBox = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-surface);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  color: var(--color-text-primary);
`;

const SnippetCode = styled.code`
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const CardActions = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: auto;
  padding-top: 4px;
`;

const PrimaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 13px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
  border: 1px solid var(--ms-brand);
  background: var(--ms-brand);
  color: #ffffff;
  &:hover:not(:disabled) {
    filter: brightness(1.06);
  }
  &:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
`;

const SecondaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-surface);
  color: var(--color-text-primary);
  &:hover:not(:disabled) {
    border-color: var(--ms-brand);
    color: var(--ms-brand);
  }
  &:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
`;

const SandboxHostCard = styled.section`
  border-radius: 12px;
  border: 1px solid var(--ms-brand);
  background: var(--color-bg-card);
  box-shadow:
    0 0 0 2px var(--ms-brand-soft),
    var(--ms-shadow-card);
  margin-bottom: 24px;
  overflow: hidden;
`;

const SandboxHostHeader = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-surface);
`;

const DetailActionsStrip = styled.div`
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-card);
`;

const DetailActionsRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
`;

const DetailActionGroup = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
`;

const DetailActionLabel = styled.span`
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
  margin-right: 2px;
`;

const EvalInlineInput = styled.input`
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-surface);
  color: var(--color-text-primary);
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  outline: none;
  &:focus {
    border-color: var(--ms-focus-border);
  }
`;

const EvalCodeArea = styled.textarea`
  width: 100%;
  min-height: 110px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-surface);
  color: var(--color-text-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  line-height: 1.45;
  resize: vertical;
  box-sizing: border-box;
  outline: none;
  &:focus {
    border-color: var(--ms-focus-border);
  }
`;

const InlineStatusNote = styled.span<{ $tone?: "success" | "error" | "muted" }>`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: ${(p) => {
    if (p.$tone === "success") return "var(--color-success-fg)";
    if (p.$tone === "error") return "var(--color-danger-fg)";
    return "var(--color-text-muted)";
  }};
`;

const SectionCard = styled.section`
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
  margin-bottom: 20px;
  overflow: hidden;
`;

const SectionHeader = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--color-border);
`;

const SectionTitle = styled.h2`
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
  color: var(--color-text-heading);
  display: flex;
  align-items: center;
  gap: 8px;
`;

const TableWrap = styled.div`
  width: 100%;
  overflow-x: auto;
`;

const StyledTable = styled.table`
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  th,
  td {
    padding: 11px 14px;
    text-align: left;
    border-bottom: 1px solid var(--color-border);
    white-space: nowrap;
  }
  th {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--color-text-muted);
    background: var(--color-bg-surface);
  }
  tbody tr:hover {
    background: var(--surface-row-hover);
  }
`;

const MonoCell = styled.span<{ $tone?: "good" | "warn" | "bad" }>`
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-weight: 700;
  color: ${(p) => {
    if (p.$tone === "good") return "#3fb950";
    if (p.$tone === "warn") return "#d29922";
    if (p.$tone === "bad") return "#f85149";
    return "var(--color-text-primary)";
  }};
`;

const ViewSwitcherBar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
`;

const ViewTabGroup = styled.div`
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 4px;
  border-radius: 10px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
`;

const ViewTabButton = styled.button<{ $active?: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 14px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  border: 1px solid ${(p) => (p.$active ? "var(--ms-brand)" : "transparent")};
  background: ${(p) => (p.$active ? "var(--ms-brand-soft)" : "transparent")};
  color: ${(p) => (p.$active ? "var(--ms-brand)" : "var(--color-text-secondary)")};
  &:hover {
    color: var(--color-text-heading);
    background: ${(p) => (p.$active ? "var(--ms-brand-soft)" : "var(--surface-row-hover)")};
  }
`;

const BenchmarkFilterGrid = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
  width: 100%;
`;

const BenchmarkControlField = styled.label`
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
`;

const SelectControl = styled.select`
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-surface);
  color: var(--color-text-primary);
  font-size: 12.5px;
  font-weight: 600;
  outline: none;
  &:focus {
    border-color: var(--ms-focus-border);
    box-shadow: var(--ms-focus-ring);
  }
`;

const BenchmarkSnippetCard = styled.section`
  border-radius: 12px;
  border: 1px solid var(--ms-brand);
  background: var(--color-bg-card);
  box-shadow:
    0 0 0 2px var(--ms-brand-soft),
    var(--ms-shadow-card);
  margin-bottom: 18px;
  overflow: hidden;
`;

const SnippetPre = styled.pre`
  margin: 0;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-surface);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-text-primary);
  overflow-x: auto;
`;

const BenchmarkTableRow = styled.tr<{ $selected?: boolean }>`
  cursor: pointer;
  background: ${(p) => (p.$selected ? "var(--ms-brand-soft)" : "transparent")};
`;

const BenchmarkDescCell = styled.td`
  white-space: normal !important;
  min-width: 240px;
  max-width: 420px;
  line-height: 1.45;
  color: var(--color-text-secondary);
`;

const OfflineBanner = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--color-border);
  background: rgba(210, 153, 34, 0.1);
`;

const PaginationBar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  border-top: 1px solid var(--color-border);
  background: var(--color-bg-surface);
`;

// ─────────────────────────────────────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────────────────────────────────────

interface ActiveSandboxState {
  env: RlvrEnvironmentSpec;
  contextLabel: string;
  sessionKey: number;
}

type CatalogSourceStatus = "local" | "live";

const VALID_MODALITIES = new Set<Exclude<ModalityFilter, "All">>([
  "Control / Modelica",
  "3D CAD / SCAD",
  "Power Electronics / SPICE",
  "Power Grids / PSSE",
  "Multi-File SysML v2",
]);

function mapApiModality(rawModality: unknown, dialect: string): Exclude<ModalityFilter, "All"> {
  if (typeof rawModality === "string") {
    if (VALID_MODALITIES.has(rawModality as Exclude<ModalityFilter, "All">)) {
      return rawModality as Exclude<ModalityFilter, "All">;
    }
    const lower = rawModality.toLowerCase();
    if (lower.includes("cad") || lower.includes("scad") || lower.includes("step")) {
      return "3D CAD / SCAD";
    }
    if (lower.includes("spice") || lower.includes("circuit") || lower.includes("electronics")) {
      return "Power Electronics / SPICE";
    }
    if (lower.includes("psse") || lower.includes("grid") || lower.includes("powerflow")) {
      return "Power Grids / PSSE";
    }
    if (lower.includes("sysml")) {
      return "Multi-File SysML v2";
    }
  }
  const d = dialect.toLowerCase();
  if (d === "scad" || d === "step") return "3D CAD / SCAD";
  if (d === "spice") return "Power Electronics / SPICE";
  if (d === "psse") return "Power Grids / PSSE";
  if (d === "sysml2") return "Multi-File SysML v2";
  return "Control / Modelica";
}

function normalizeApiRlvrEnv(raw: unknown): RlvrEnvironmentSpec | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
  const rawApiEnvId = typeof obj.envId === "string" ? obj.envId.trim() : "";
  const rawName = typeof obj.name === "string" ? obj.name.trim() : "";
  const rawOrg = typeof obj.org === "string" ? obj.org.trim() : "";
  const rawVersion = typeof obj.version === "string" ? obj.version.trim() : "";

  // Parse org/name@version from id or name if individual fields aren't supplied
  let org = rawOrg;
  let name = rawName;
  let version = rawVersion || "1.0.0";
  const composite = rawId || rawApiEnvId || rawName;
  if (!composite) return null;

  const atIdx = composite.lastIndexOf("@");
  const slugPart = atIdx > 0 ? composite.slice(0, atIdx) : composite;
  if (!rawVersion && atIdx > 0 && atIdx < composite.length - 1) {
    version = composite.slice(atIdx + 1);
  }
  const slashIdx = slugPart.indexOf("/");
  if (slashIdx > 0) {
    if (!org) org = slugPart.slice(0, slashIdx);
    if (!name || name.includes("/")) name = slugPart.slice(slashIdx + 1);
  } else {
    if (!org) org = "community";
    if (!name) name = slugPart;
  }

  const id = rawId || `${org}/${name}@${version}`;
  const apiEnvId = rawApiEnvId || `${org}/${name}`;
  const dialect = typeof obj.dialect === "string" && obj.dialect.trim() ? obj.dialect.trim() : "modelica";
  const modality = mapApiModality(obj.modality, dialect);
  const title =
    typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : `${org}/${name} RLVR Environment`;
  const description =
    typeof obj.description === "string" && obj.description.trim()
      ? obj.description.trim()
      : `Published deterministic WASM RLVR verifier environment (${dialect}).`;

  const ciBadgeRaw =
    typeof obj.ciBadge === "string" ? obj.ciBadge : typeof obj.antiHackBadge === "string" ? obj.antiHackBadge : "";
  const antiHackBadge: AntiHackBadge = ciBadgeRaw.toLowerCase().includes("gold")
    ? "Gold Certified"
    : "Anti-Hack Hardened";

  const episodeModeRaw =
    typeof obj.episodeMode === "string"
      ? obj.episodeMode
      : typeof obj.turnMode === "string"
        ? obj.turnMode
        : "multi_turn";
  const turnMode: TurnMode = episodeModeRaw.toLowerCase().includes("single") ? "Single-Turn" : "Multi-Turn";
  const maxTurns =
    typeof obj.maxTurns === "number" && Number.isFinite(obj.maxTurns) && obj.maxTurns > 0
      ? Math.round(obj.maxTurns)
      : turnMode === "Single-Turn"
        ? 1
        : 4;

  const latencyMs =
    typeof obj.latencyMs === "number" && Number.isFinite(obj.latencyMs)
      ? Math.round(obj.latencyMs)
      : typeof obj.p50Ms === "number" && Number.isFinite(obj.p50Ms)
        ? Math.round(obj.p50Ms)
        : 20;

  const frontierPassAt1 =
    typeof obj.frontierPassAt1 === "number" && Number.isFinite(obj.frontierPassAt1) ? obj.frontierPassAt1 : 55.0;
  const formalCertAt1 =
    typeof obj.formalCertAt1 === "number" && Number.isFinite(obj.formalCertAt1) ? obj.formalCertAt1 : 28.0;

  const seedSample =
    Array.isArray(obj.seedSample) && obj.seedSample.every((s) => typeof s === "string") && obj.seedSample.length > 0
      ? (obj.seedSample as string[])
      : ["#1001", "#2002", "#3003"];

  const proceduralSeeds =
    typeof obj.proceduralSeeds === "string" && obj.proceduralSeeds.trim()
      ? obj.proceduralSeeds.trim()
      : "Procedural deterministic seeds";

  const verifierGates =
    Array.isArray(obj.verifierGates) &&
    obj.verifierGates.every((g) => typeof g === "string") &&
    obj.verifierGates.length > 0
      ? (obj.verifierGates as string[])
      : [
          "Gate 0: Parse & Anti-Hack Guard",
          "Gate 1: Structural / Index Check",
          "Gate 2: Nominal Hidden Spec",
          "Gate 3: Parametric Uncertainty Cert",
        ];

  const pipSnippet =
    typeof obj.pipSnippet === "string" && obj.pipSnippet.trim()
      ? obj.pipSnippet
      : `pip install modelscript-rlvr\npython -c "import modelscript_rlvr as ms; env = ms.make('${id}', seed=1001); print(env.reset())"`;

  const manifestYaml =
    typeof obj.manifestYaml === "string" && obj.manifestYaml.trim()
      ? obj.manifestYaml
      : `name: ${org}/${name}\nversion: ${version}\ndialect: ${dialect}\nverifier:\n  engine: modelscript-wasm\n`;

  return {
    id,
    apiEnvId,
    org,
    name,
    version,
    title,
    modality,
    dialect,
    description,
    antiHackBadge,
    proceduralSeeds,
    seedSample,
    turnMode,
    maxTurns,
    latencyMs,
    frontierPassAt1,
    formalCertAt1,
    verifierGates,
    pipSnippet,
    manifestYaml,
  };
}

function getDefaultSubmissionCode(env: RlvrEnvironmentSpec): string {
  const d = env.dialect.toLowerCase();
  if (d === "spice") {
    return `* Candidate Active Bandpass Filter (${env.org}/${env.name})
.subckt Filter in out vdd vss
R1 in n1 10k
C1 n1 out 10n
R2 n1 vss 10k
C2 out vss 10n
.ends Filter
`;
  }
  if (d === "scad") {
    return `// Candidate Parametric Sensor Bracket (${env.org}/${env.name})
module SensorBracket(t=4.2, r=12.0) {
  difference() {
    cube([48, 36, t], center=true);
    cylinder(h=t + 2, r=r / 2, center=true);
  }
}
SensorBracket();
`;
  }
  if (d === "psse") {
    return `0, 100.00 / Candidate Redispatch (${env.org}/${env.name})
1, 'GEN_SLACK', 1, 1, 1.020, 0.0
Q
`;
  }
  if (d === "sysml2") {
    return `package CandidateArchitecture {
  part def ActuatorController;
}
`;
  }
  return `model Controller
  parameter Real Kp = 0.1800;
  parameter Real Ki = 85.00;
  parameter Real Kff = 1.00;
  input Real v_ref = 5.0;
  input Real v_in = 12.0;
  input Real v_meas;
  output Real duty;
  Real x_i(start = 0.0);
  Real err;
  Real raw_duty;
equation
  err = v_ref - v_meas;
  raw_duty = Kff * (v_ref / v_in) + Kp * err + x_i;
  duty = max(0.02, min(0.96, raw_duty));
  der(x_i) = if (raw_duty > 0.96 and err > 0) or (raw_duty < 0.02 and err < 0) then 0.0 else Ki * err;
end Controller;
`;
}

function parseSeedNumber(env: RlvrEnvironmentSpec): number {
  const first = env.seedSample[0] ?? "";
  const match = /\d+/.exec(first);
  if (match) {
    const parsed = Number.parseInt(match[0], 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 101;
}

function triggerArtifactDownload(filename: string, mimeType: string, serialized: string): void {
  const blob = new Blob([serialized], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

function getEvalStatusTone(job: RlvrEvalJob): "neutral" | "gold" | "green" | "red" | "purple" {
  switch (job.status) {
    case "queued":
      return "neutral";
    case "running":
      return "gold";
    case "completed":
      return job.result?.passed ? "green" : "purple";
    case "failed":
      return "red";
  }
}

function getSplitBadgeTone(split: string): "neutral" | "gold" | "blue" | "purple" | "green" | "red" {
  switch (split.toLowerCase()) {
    case "sealed_test":
      return "purple";
    case "val":
      return "gold";
    case "train":
      return "blue";
    default:
      return "neutral";
  }
}

function getDifficultyBadgeTone(difficulty: string): "neutral" | "gold" | "blue" | "purple" | "green" | "red" {
  switch (difficulty.toLowerCase()) {
    case "frontier":
      return "red";
    case "hard":
      return "gold";
    case "medium":
      return "blue";
    case "easy":
      return "green";
    default:
      return "neutral";
  }
}

function buildBenchmarkPythonSnippet(task: RlvrBenchmarkTask): string {
  const envId = typeof task.envId === "string" && task.envId.trim().length > 0 ? task.envId.trim() : task.family;
  const seed = Number.isFinite(task.seed) ? task.seed : 0;
  return [
    "import asyncio",
    "from modelscript_rlvr import AsyncRlvrClient, make",
    "",
    `# Task: ${task.taskId} (${task.split} · ${task.difficulty} · ${task.dialect})`,
    `env = make(${JSON.stringify(envId)}, seed=${seed})`,
    "obs, info = env.reset()",
    "",
    "async def run_async():",
    "    async with AsyncRlvrClient() as client:",
    `        episode = await client.create_episode(${JSON.stringify(envId)}, seed=${seed})`,
    "        return episode",
    "",
    "# asyncio.run(run_async())",
  ].join("\n");
}

export default function RlvrEnvsHubPage() {
  const { org, name } = useParams<{ org?: string; name?: string }>();
  const navigate = useNavigate();
  const { theme } = useTheme();
  const sandboxRef = useRef<HTMLElement | null>(null);

  const [activeView, setActiveView] = useState<HubViewTab>("envs");
  const [searchQuery, setSearchQuery] = useState("");
  const [modality, setModality] = useState<ModalityFilter>("All");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [activeSandbox, setActiveSandbox] = useState<ActiveSandboxState | null>(null);
  const [liveEnvs, setLiveEnvs] = useState<RlvrEnvironmentSpec[]>([]);
  const [catalogSource, setCatalogSource] = useState<CatalogSourceStatus>("local");
  const [hubPublicKey, setHubPublicKey] = useState<RlvrPublicKeyResponse | null>(null);
  const [leaderboardEntries, setLeaderboardEntries] = useState<RlvrLeaderboardEntry[]>([]);
  const [leaderboardLoading, setLeaderboardLoading] = useState<boolean>(true);
  const [leaderboardError, setLeaderboardError] = useState<string | null>(null);
  const [leaderboardReloadTick, setLeaderboardReloadTick] = useState(0);

  const [benchmarkSplit, setBenchmarkSplit] = useState<BenchmarkSplitFilter>("all");
  const [benchmarkDifficulty, setBenchmarkDifficulty] = useState<BenchmarkDifficultyFilter>("all");
  const [benchmarkDialect, setBenchmarkDialect] = useState<BenchmarkDialectFilter>("all");
  const [benchmarkSuite, setBenchmarkSuite] = useState<RlvrBenchmarkSuite>("v1");
  const [benchmarkFamilyQuery, setBenchmarkFamilyQuery] = useState("");
  const [benchmarkPage, setBenchmarkPage] = useState(0);
  const [benchmarkReloadTick, setBenchmarkReloadTick] = useState(0);
  const [benchmarkTasks, setBenchmarkTasks] = useState<RlvrBenchmarkTask[]>([]);
  const [benchmarkTotal, setBenchmarkTotal] = useState<number>(0);
  const [benchmarkLoading, setBenchmarkLoading] = useState<boolean>(false);
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null);
  const [selectedBenchmarkTask, setSelectedBenchmarkTask] = useState<RlvrBenchmarkTask | null>(null);
  const [copiedBenchmarkTaskId, setCopiedBenchmarkTaskId] = useState<string | null>(null);

  const [exportingFormat, setExportingFormat] = useState<RlvrExportFormat | null>(null);
  const [exportFeedback, setExportFeedback] = useState<{
    envId: string;
    tone: "success" | "error";
    message: string;
  } | null>(null);

  const [evalModelId, setEvalModelId] = useState("browser-sandbox-agent");
  const [evalSeedInput, setEvalSeedInput] = useState("101");
  const [evalSubmissionCode, setEvalSubmissionCode] = useState("");
  const [showEvalSubmissionEditor, setShowEvalSubmissionEditor] = useState(false);
  const [evalSubmitting, setEvalSubmitting] = useState(false);
  const [evalJob, setEvalJob] = useState<RlvrEvalJob | null>(null);
  const [evalError, setEvalError] = useState<string | null>(null);

  const [certVerifyStatus, setCertVerifyStatus] = useState<"idle" | "verifying" | "valid" | "invalid" | "error">(
    "idle",
  );
  const [certVerifyResult, setCertVerifyResult] = useState<RlvrVerifyCertificateResponse | null>(null);
  const [certVerifyError, setCertVerifyError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    async function hydrateFromApi() {
      try {
        const res = await fetch("/api/v1/rlvr/envs", {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!res.ok) return;
        const payload: unknown = await res.json();
        const rawList: unknown[] = Array.isArray(payload)
          ? payload
          : typeof payload === "object" && payload !== null
            ? Array.isArray((payload as Record<string, unknown>).envs)
              ? ((payload as Record<string, unknown>).envs as unknown[])
              : Array.isArray((payload as Record<string, unknown>).items)
                ? ((payload as Record<string, unknown>).items as unknown[])
                : Array.isArray((payload as Record<string, unknown>).data)
                  ? ((payload as Record<string, unknown>).data as unknown[])
                  : []
            : [];

        const normalized = rawList
          .map((item) => normalizeApiRlvrEnv(item))
          .filter((item): item is RlvrEnvironmentSpec => item !== null);

        if (!controller.signal.aborted) {
          setLiveEnvs(normalized);
          setCatalogSource("live");
        }
      } catch {
        // Offline or API unavailable — seamlessly keep built-in flagship catalog
      }
    }

    async function hydratePublicKey() {
      try {
        const keyInfo = await fetchRlvrPublicKey("", controller.signal);
        if (!controller.signal.aborted && keyInfo?.keyId) {
          setHubPublicKey(keyInfo);
        }
      } catch {
        // Offline or API unavailable — degrade silently without badge
      }
    }

    void hydrateFromApi();
    void hydratePublicKey();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLeaderboardLoading(true);
    setLeaderboardError(null);

    fetchRlvrLeaderboard({}, "", controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setLeaderboardEntries(res.leaderboard);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setLeaderboardEntries([]);
          setLeaderboardError(err instanceof Error ? err.message : "Failed to load live RLVR leaderboard entries.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLeaderboardLoading(false);
        }
      });

    return () => controller.abort();
  }, [leaderboardReloadTick]);

  const allEnvs = useMemo(() => {
    if (liveEnvs.length === 0) return RLVR_ENVIRONMENTS;
    const bySlug = new Map<string, RlvrEnvironmentSpec>();
    for (const env of RLVR_ENVIRONMENTS) {
      bySlug.set(`${env.org.toLowerCase()}/${env.name.toLowerCase()}`, env);
    }
    for (const liveEnv of liveEnvs) {
      const slug = `${liveEnv.org.toLowerCase()}/${liveEnv.name.toLowerCase()}`;
      const existing = bySlug.get(slug);
      bySlug.set(slug, existing ? { ...existing, ...liveEnv } : liveEnv);
    }
    return Array.from(bySlug.values());
  }, [liveEnvs]);

  const focusedEnv = useMemo(() => {
    if (!org || !name) return null;
    const targetSlug = `${org.toLowerCase()}/${name.toLowerCase()}`;
    return allEnvs.find((env) => `${env.org.toLowerCase()}/${env.name.toLowerCase()}` === targetSlug) ?? null;
  }, [org, name, allEnvs]);

  usePageTitle(
    focusedEnv
      ? `${focusedEnv.org}/${focusedEnv.name} · RLVR Environment`
      : "RLVR Environments & Formal Certification Leaderboard",
  );

  // Auto-open the browser WASM sandbox when navigated directly to /envs/:org/:name
  useEffect(() => {
    if (focusedEnv) {
      setActiveSandbox((prev) =>
        prev?.env.id === focusedEnv.id
          ? prev
          : {
              env: focusedEnv,
              contextLabel: `Interactive WASM Sandbox · ${focusedEnv.id}`,
              sessionKey: Date.now(),
            },
      );
    }
  }, [focusedEnv]);

  const detailEnv = activeSandbox?.env ?? focusedEnv;

  useEffect(() => {
    if (!detailEnv) return;
    setEvalSeedInput(String(parseSeedNumber(detailEnv)));
    setEvalSubmissionCode(getDefaultSubmissionCode(detailEnv));
    setEvalJob(null);
    setEvalError(null);
    setCertVerifyStatus("idle");
    setCertVerifyResult(null);
    setCertVerifyError(null);
  }, [detailEnv]);

  useEffect(() => {
    if (!evalJob || (evalJob.status !== "queued" && evalJob.status !== "running")) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      getRlvrEvalJob(evalJob.jobId, "", controller.signal)
        .then((updated) => {
          if (!controller.signal.aborted) {
            setEvalJob(updated);
            if (updated.status === "completed") {
              setLeaderboardReloadTick((t) => t + 1);
            }
          }
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted) {
            setEvalError(err instanceof Error ? err.message : "Failed to poll evaluation job status.");
          }
        });
    }, 500);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [evalJob]);

  useEffect(() => {
    if (activeView !== "benchmarks") {
      return;
    }
    const controller = new AbortController();
    setBenchmarkLoading(true);
    setBenchmarkError(null);

    const filter: RlvrBenchmarkFilter = {
      suite: benchmarkSuite,
      limit: BENCHMARK_PAGE_SIZE,
      offset: benchmarkPage * BENCHMARK_PAGE_SIZE,
    };
    if (benchmarkSplit !== "all") {
      filter.split = benchmarkSplit;
    }
    if (benchmarkDifficulty !== "all") {
      filter.difficulty = benchmarkDifficulty;
    }
    if (benchmarkDialect !== "all") {
      filter.dialect = benchmarkDialect;
    }
    if (benchmarkFamilyQuery.trim().length > 0) {
      filter.family = benchmarkFamilyQuery.trim();
    }

    fetchRlvrBenchmarks(filter, "", controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setBenchmarkTasks(res.tasks);
        setBenchmarkTotal(res.total);
        setSelectedBenchmarkTask((prev) => {
          if (res.tasks.length === 0) return null;
          if (prev && res.tasks.some((t) => t.taskId === prev.taskId)) {
            return res.tasks.find((t) => t.taskId === prev.taskId) ?? res.tasks[0]!;
          }
          return res.tasks[0]!;
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setBenchmarkTasks([]);
        setBenchmarkTotal(0);
        setSelectedBenchmarkTask(null);
        setBenchmarkError(err instanceof Error ? err.message : "Hub Benchmark API is offline or unreachable.");
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setBenchmarkLoading(false);
        }
      });

    return () => controller.abort();
  }, [
    activeView,
    benchmarkSplit,
    benchmarkDifficulty,
    benchmarkDialect,
    benchmarkSuite,
    benchmarkFamilyQuery,
    benchmarkPage,
    benchmarkReloadTick,
  ]);

  const handleCopyBenchmarkSnippet = useCallback(async (task: RlvrBenchmarkTask) => {
    const snippet = buildBenchmarkPythonSnippet(task);
    try {
      await navigator.clipboard.writeText(snippet);
    } catch {
      // Clipboard API may be unavailable in headless contexts; still show visual confirmation
    }
    setCopiedBenchmarkTaskId(task.taskId);
    window.setTimeout(() => {
      setCopiedBenchmarkTaskId((cur) => (cur === task.taskId ? null : cur));
    }, 2000);
  }, []);

  const filteredEnvs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allEnvs.filter((env) => {
      if (modality !== "All" && env.modality !== modality) return false;
      if (!q) return true;
      const haystack =
        `${env.id} ${env.title} ${env.modality} ${env.dialect} ${env.description} ${env.antiHackBadge}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [modality, searchQuery, allEnvs]);

  const handleOpenSandbox = useCallback((env: RlvrEnvironmentSpec, contextLabel: string) => {
    setActiveSandbox({
      env,
      contextLabel,
      sessionKey: Date.now(),
    });
    requestAnimationFrame(() => {
      sandboxRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, []);

  const handleVerifyRowInBrowser = useCallback(
    (entry: RlvrLeaderboardEntry) => {
      const env =
        allEnvs.find((e) => e.apiEnvId === entry.envId || e.id === entry.envId || e.id.startsWith(`${entry.envId}@`)) ??
        allEnvs[0]!;
      handleOpenSandbox(
        env,
        `Certified Replay Verification · ${entry.modelId} on ${entry.envId} (Seed #${entry.seed})`,
      );
    },
    [allEnvs, handleOpenSandbox],
  );

  const handleCopySnippet = useCallback(async (env: RlvrEnvironmentSpec) => {
    try {
      await navigator.clipboard.writeText(env.pipSnippet);
      setCopiedId(env.id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === env.id ? null : cur));
      }, 2000);
    } catch {
      setCopiedId(env.id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === env.id ? null : cur));
      }, 2000);
    }
  }, []);

  const handleExportEnv = useCallback(async (env: RlvrEnvironmentSpec, format: RlvrExportFormat) => {
    setExportingFormat(format);
    setExportFeedback(null);
    try {
      const artifact = await exportRlvrEnv(env.org, env.name, format);
      const { filename, mimeType, serialized } = getExportFileDetails(env.org, env.name, format, artifact);
      triggerArtifactDownload(filename, mimeType, serialized);
      setExportFeedback({
        envId: env.id,
        tone: "success",
        message: `Exported ${filename}`,
      });
    } catch (err: unknown) {
      setExportFeedback({
        envId: env.id,
        tone: "error",
        message: err instanceof Error ? err.message : "Export failed — Hub API is unavailable.",
      });
    } finally {
      setExportingFormat(null);
    }
  }, []);

  const handleRunAsyncSealedEval = useCallback(
    async (env: RlvrEnvironmentSpec) => {
      const parsedSeed = Number.parseInt(evalSeedInput, 10);
      const seed = Number.isFinite(parsedSeed) ? parsedSeed : 101;
      const submission = evalSubmissionCode.trim() || getDefaultSubmissionCode(env);
      const envId = env.apiEnvId ?? `${env.org}/${env.name}`;

      setEvalSubmitting(true);
      setEvalError(null);
      setCertVerifyStatus("idle");
      setCertVerifyResult(null);
      setCertVerifyError(null);

      try {
        const job = await enqueueRlvrEvalJob({
          envId,
          modelId: evalModelId.trim() || "browser-sandbox-agent",
          seed,
          turns: 1,
          submission,
        });
        setEvalJob(job);
      } catch (err: unknown) {
        setEvalError(err instanceof Error ? err.message : "Failed to enqueue async sealed evaluation job.");
      } finally {
        setEvalSubmitting(false);
      }
    },
    [evalModelId, evalSeedInput, evalSubmissionCode],
  );

  const handleVerifyCertificate = useCallback(async (certificateId: string) => {
    setCertVerifyStatus("verifying");
    setCertVerifyResult(null);
    setCertVerifyError(null);
    try {
      const result = await verifyRlvrCertificate(certificateId);
      setCertVerifyResult(result);
      setCertVerifyStatus(result.valid ? "valid" : "invalid");
    } catch (err: unknown) {
      setCertVerifyStatus("error");
      setCertVerifyError(err instanceof Error ? err.message : "Certificate verification request failed.");
    }
  }, []);

  const renderDetailHubActions = (env: RlvrEnvironmentSpec) => {
    const activeExportFeedback = exportFeedback && exportFeedback.envId === env.id ? exportFeedback : null;
    const cert = evalJob?.result?.certificate;
    const isPolling = evalJob?.status === "queued" || evalJob?.status === "running";

    return (
      <DetailActionsStrip data-testid="rlvr-detail-hub-actions">
        <DetailActionsRow>
          <DetailActionGroup>
            <DetailActionLabel>Export Environment</DetailActionLabel>
            <SecondaryButton
              type="button"
              data-testid="rlvr-export-inspect-ai"
              disabled={exportingFormat !== null}
              onClick={() => void handleExportEnv(env, "inspect_ai")}
            >
              <DownloadIcon size={12} />
              {exportingFormat === "inspect_ai" ? "Exporting…" : "Inspect AI"}
            </SecondaryButton>
            <SecondaryButton
              type="button"
              data-testid="rlvr-export-harbor"
              disabled={exportingFormat !== null}
              onClick={() => void handleExportEnv(env, "harbor")}
            >
              <DownloadIcon size={12} />
              {exportingFormat === "harbor" ? "Exporting…" : "Harbor"}
            </SecondaryButton>
            <SecondaryButton
              type="button"
              data-testid="rlvr-export-hf-dataset"
              disabled={exportingFormat !== null}
              onClick={() => void handleExportEnv(env, "hf_dataset")}
            >
              <DownloadIcon size={12} />
              {exportingFormat === "hf_dataset" ? "Exporting…" : "HF Dataset"}
            </SecondaryButton>
            {activeExportFeedback && (
              <InlineStatusNote $tone={activeExportFeedback.tone} data-testid="rlvr-export-feedback">
                {activeExportFeedback.tone === "success" ? <CheckIcon size={12} /> : <AlertIcon size={12} />}
                {activeExportFeedback.message}
              </InlineStatusNote>
            )}
          </DetailActionGroup>

          <DetailActionGroup>
            <DetailActionLabel>Sealed Trace Eval</DetailActionLabel>
            <EvalInlineInput
              type="text"
              value={evalModelId}
              onChange={(e) => setEvalModelId(e.target.value)}
              placeholder="modelId"
              aria-label="Evaluation Model ID"
              style={{ width: 155 }}
            />
            <EvalInlineInput
              type="number"
              value={evalSeedInput}
              onChange={(e) => setEvalSeedInput(e.target.value)}
              aria-label="Procedural Seed"
              style={{ width: 74 }}
            />
            <SecondaryButton type="button" onClick={() => setShowEvalSubmissionEditor((prev) => !prev)}>
              {showEvalSubmissionEditor ? "Hide Candidate" : "Edit Candidate"}
            </SecondaryButton>
            <PrimaryButton
              type="button"
              data-testid="rlvr-async-sealed-eval-btn"
              disabled={evalSubmitting || isPolling}
              onClick={() => void handleRunAsyncSealedEval(env)}
            >
              <SyncIcon size={12} />
              {evalSubmitting ? "Submitting…" : isPolling ? `Running (${evalJob?.status})…` : "Async Sealed Eval"}
            </PrimaryButton>
          </DetailActionGroup>
        </DetailActionsRow>

        {showEvalSubmissionEditor && (
          <EvalCodeArea
            value={evalSubmissionCode}
            onChange={(e) => setEvalSubmissionCode(e.target.value)}
            aria-label="Candidate submission source"
            spellCheck={false}
          />
        )}

        {(evalJob || evalError) && (
          <DetailActionsRow>
            <DetailActionGroup>
              {evalJob && (
                <>
                  <Badge
                    $tone={getEvalStatusTone(evalJob)}
                    data-testid="rlvr-eval-job-status"
                    title={`Job ${evalJob.jobId}`}
                  >
                    <ShieldCheckIcon size={12} />
                    {evalJob.status}
                  </Badge>
                  <span
                    style={{
                      fontSize: 11.5,
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                      color: "var(--color-text-muted)",
                    }}
                  >
                    {evalJob.jobId}
                  </span>
                </>
              )}

              {evalJob?.status === "completed" && evalJob.result && (
                <>
                  <Badge $tone={evalJob.result.hardPass ? "green" : "purple"}>
                    {evalJob.result.hardPass ? "HARD PASS" : "FAILED GATE"} · reward {evalJob.result.reward.toFixed(3)}
                  </Badge>
                  {evalJob.result.stlMargin !== null && (
                    <Badge $tone={evalJob.result.stlMargin >= 0 ? "green" : "red"}>
                      ρ = {evalJob.result.stlMargin >= 0 ? "+" : ""}
                      {evalJob.result.stlMargin.toFixed(4)}
                    </Badge>
                  )}
                  {evalJob.result.failedGate && <Badge $tone="red">failedGate: {evalJob.result.failedGate}</Badge>}
                </>
              )}

              {evalJob?.status === "failed" && evalJob.error && (
                <InlineStatusNote $tone="error">
                  <AlertIcon size={12} /> {evalJob.error}
                </InlineStatusNote>
              )}

              {evalError && (
                <InlineStatusNote $tone="error" data-testid="rlvr-eval-error">
                  <AlertIcon size={12} /> {evalError}
                </InlineStatusNote>
              )}
            </DetailActionGroup>

            {evalJob?.status === "completed" && cert && (
              <DetailActionGroup>
                <SecondaryButton
                  type="button"
                  data-testid="rlvr-verify-cert-btn"
                  disabled={certVerifyStatus === "verifying"}
                  onClick={() => void handleVerifyCertificate(cert.certificateId)}
                >
                  <VerifiedIcon size={12} />
                  {certVerifyStatus === "verifying" ? "Verifying…" : "Verify Ed25519 Cert"}
                </SecondaryButton>

                {certVerifyStatus === "valid" && certVerifyResult && (
                  <Badge $tone="green" data-testid="rlvr-cert-verify-result">
                    <CheckIcon size={12} />
                    Verified ({certVerifyResult.keyId ?? cert.keyId})
                  </Badge>
                )}

                {certVerifyStatus === "invalid" && (
                  <Badge $tone="red" data-testid="rlvr-cert-verify-result">
                    <AlertIcon size={12} />
                    Invalid{certVerifyResult?.reason ? `: ${certVerifyResult.reason}` : ""}
                  </Badge>
                )}

                {certVerifyStatus === "error" && certVerifyError && (
                  <InlineStatusNote $tone="error" data-testid="rlvr-cert-verify-result">
                    <AlertIcon size={12} /> {certVerifyError}
                  </InlineStatusNote>
                )}
              </DetailActionGroup>
            )}
          </DetailActionsRow>
        )}
      </DetailActionsStrip>
    );
  };

  const colorMode: "light" | "dark" = theme === "dark" ? "dark" : "light";

  return (
    <PageContainer data-testid="rlvr-envs-hub-page">
      <HeaderRow>
        <div>
          <PageTitle>
            <BeakerIcon size={22} />
            Browser-Playable RLVR Environments &amp; Formal Certification
            <Badge
              $tone={catalogSource === "live" ? "green" : "neutral"}
              data-testid="rlvr-catalog-source"
              title={
                catalogSource === "live"
                  ? "Hydrated from GET /api/v1/rlvr/envs"
                  : "Using built-in flagship catalog (API offline)"
              }
            >
              {catalogSource === "live" ? "● Live Hub" : "Local Catalog"}
            </Badge>
            {hubPublicKey && (
              <Badge
                $tone="blue"
                data-testid="rlvr-ed25519-badge"
                title={`${hubPublicKey.algorithm} Public Key ID: ${hubPublicKey.keyId}`}
              >
                <VerifiedIcon size={12} /> Ed25519 Signed ({hubPublicKey.keyId})
              </Badge>
            )}
          </PageTitle>
          <Subtitle>
            Deterministic WebAssembly physics verifiers for Reinforcement Learning with Verifiable Rewards (RLVR).
            Inspect procedural seeds, replay GRPO rollouts, and audit ±15% ConstrainedZonotope certification directly in
            your browser.
          </Subtitle>
        </div>
        <NavActions>
          {focusedEnv && (
            <SecondaryButton type="button" onClick={() => navigate("/envs")}>
              All Environments
            </SecondaryButton>
          )}
          <NavLinkButton to="/leaderboards">
            Model Leaderboards <ChevronRightIcon size={14} />
          </NavLinkButton>
          <NavLinkButton to="/datasets">
            Datasets &amp; Recipes <ChevronRightIcon size={14} />
          </NavLinkButton>
        </NavActions>
      </HeaderRow>

      <StatsStrip>
        <StatCard>
          <StatLabel>Published WASM Verifiers</StatLabel>
          <StatValue>{allEnvs.length}</StatValue>
          <StatHint>5 engineering modalities · zero server GPU needed</StatHint>
        </StatCard>
        <StatCard>
          <StatLabel>Median Rollout Latency</StatLabel>
          <StatValue>18 ms</StatValue>
          <StatHint>4-gate fast-fail DAE + Zonotope pipeline</StatHint>
        </StatCard>
        <StatCard>
          <StatLabel>Anti-Hack Hardened</StatLabel>
          <StatValue>100%</StatValue>
          <StatHint>Redacted agent manifest &amp; locked hidden harness</StatHint>
        </StatCard>
        <StatCard>
          <StatLabel>Formal Cert Gap (Avg)</StatLabel>
          <StatValue>-30.2 pts</StatValue>
          <StatHint>Frontier Nominal Pass@1 vs. Gate 3 Cert@1</StatHint>
        </StatCard>
      </StatsStrip>

      <ViewSwitcherBar>
        <ViewTabGroup role="tablist" aria-label="RLVR Hub view">
          <ViewTabButton
            type="button"
            role="tab"
            aria-selected={activeView === "envs"}
            $active={activeView === "envs"}
            data-testid="rlvr-tab-envs"
            onClick={() => setActiveView("envs")}
          >
            <BeakerIcon size={14} />
            Environments Hub
            <Badge $tone="neutral">{allEnvs.length}</Badge>
          </ViewTabButton>
          <ViewTabButton
            type="button"
            role="tab"
            aria-selected={activeView === "benchmarks"}
            $active={activeView === "benchmarks"}
            data-testid="rlvr-tab-benchmarks"
            onClick={() => setActiveView("benchmarks")}
          >
            <DatabaseIcon size={14} />
            Benchmark Suite
            <Badge $tone="blue">{benchmarkTotal > 0 ? benchmarkTotal : benchmarkSuite === "v1" ? 250 : 400}</Badge>
          </ViewTabButton>
        </ViewTabGroup>
      </ViewSwitcherBar>

      {activeView === "benchmarks" && (
        <div data-testid="rlvr-benchmark-suite-browser">
          <FilterBar>
            <BenchmarkFilterGrid>
              <BenchmarkControlField>
                <span>Suite</span>
                <PillGroup role="group" aria-label="Filter benchmark suite">
                  {BENCHMARK_SUITES.map((s) => (
                    <Pill
                      key={s.value}
                      type="button"
                      data-testid={`rlvr-benchmark-suite-${s.value}`}
                      aria-pressed={benchmarkSuite === s.value}
                      $active={benchmarkSuite === s.value}
                      onClick={() => {
                        setBenchmarkSuite(s.value);
                        setBenchmarkPage(0);
                      }}
                    >
                      {s.label}
                    </Pill>
                  ))}
                </PillGroup>
              </BenchmarkControlField>

              <BenchmarkControlField>
                <span>Split</span>
                <SelectControl
                  value={benchmarkSplit}
                  aria-label="Benchmark split"
                  data-testid="rlvr-benchmark-split-select"
                  onChange={(e) => {
                    setBenchmarkSplit(e.target.value as BenchmarkSplitFilter);
                    setBenchmarkPage(0);
                  }}
                >
                  {BENCHMARK_SPLITS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </SelectControl>
              </BenchmarkControlField>

              <BenchmarkControlField>
                <span>Difficulty</span>
                <SelectControl
                  value={benchmarkDifficulty}
                  aria-label="Benchmark difficulty"
                  data-testid="rlvr-benchmark-difficulty-select"
                  onChange={(e) => {
                    setBenchmarkDifficulty(e.target.value as BenchmarkDifficultyFilter);
                    setBenchmarkPage(0);
                  }}
                >
                  {BENCHMARK_DIFFICULTIES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </SelectControl>
              </BenchmarkControlField>

              <BenchmarkControlField>
                <span>Dialect</span>
                <SelectControl
                  value={benchmarkDialect}
                  aria-label="Benchmark dialect"
                  data-testid="rlvr-benchmark-dialect-select"
                  onChange={(e) => {
                    setBenchmarkDialect(e.target.value as BenchmarkDialectFilter);
                    setBenchmarkPage(0);
                  }}
                >
                  {BENCHMARK_DIALECTS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </SelectControl>
              </BenchmarkControlField>

              <BenchmarkControlField style={{ flex: "1 1 180px", maxWidth: 260 }}>
                <span>Family</span>
                <SearchInput
                  type="search"
                  value={benchmarkFamilyQuery}
                  onChange={(e) => {
                    setBenchmarkFamilyQuery(e.target.value);
                    setBenchmarkPage(0);
                  }}
                  placeholder="Filter by family…"
                  aria-label="Filter benchmark tasks by family"
                  style={{ paddingLeft: 10 }}
                />
              </BenchmarkControlField>

              {(benchmarkSplit !== "all" ||
                benchmarkDifficulty !== "all" ||
                benchmarkDialect !== "all" ||
                benchmarkFamilyQuery.trim().length > 0 ||
                benchmarkSuite !== "v1") && (
                <SecondaryButton
                  type="button"
                  onClick={() => {
                    setBenchmarkSplit("all");
                    setBenchmarkDifficulty("all");
                    setBenchmarkDialect("all");
                    setBenchmarkSuite("v1");
                    setBenchmarkFamilyQuery("");
                    setBenchmarkPage(0);
                  }}
                >
                  <XIcon size={12} /> Reset
                </SecondaryButton>
              )}
            </BenchmarkFilterGrid>
          </FilterBar>

          {selectedBenchmarkTask && (
            <BenchmarkSnippetCard data-testid="rlvr-benchmark-selected-snippet">
              <SandboxHostHeader>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <Badge $tone="blue">
                    <CodeIcon size={12} /> Selected Task
                  </Badge>
                  <strong
                    style={{
                      fontSize: 13,
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    }}
                  >
                    {selectedBenchmarkTask.taskId}
                  </strong>
                  <Badge $tone="neutral">{selectedBenchmarkTask.family}</Badge>
                  <Badge $tone="blue">{selectedBenchmarkTask.dialect}</Badge>
                  <Badge $tone={getSplitBadgeTone(selectedBenchmarkTask.split)}>{selectedBenchmarkTask.split}</Badge>
                  <Badge $tone={getDifficultyBadgeTone(selectedBenchmarkTask.difficulty)}>
                    {selectedBenchmarkTask.difficulty}
                  </Badge>
                  <Badge $tone="neutral">seed={selectedBenchmarkTask.seed}</Badge>
                </div>
                <PrimaryButton
                  type="button"
                  data-testid="rlvr-benchmark-copy-snippet-btn"
                  onClick={() => void handleCopyBenchmarkSnippet(selectedBenchmarkTask)}
                >
                  {copiedBenchmarkTaskId === selectedBenchmarkTask.taskId ? (
                    <CheckIcon size={13} />
                  ) : (
                    <CopyIcon size={13} />
                  )}
                  {copiedBenchmarkTaskId === selectedBenchmarkTask.taskId
                    ? "Copied Python Snippet"
                    : "Copy Python Snippet"}
                </PrimaryButton>
              </SandboxHostHeader>
              <div style={{ padding: "12px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
                <EnvDesc>{selectedBenchmarkTask.description}</EnvDesc>
                <SnippetPre data-testid="rlvr-benchmark-python-code">
                  {buildBenchmarkPythonSnippet(selectedBenchmarkTask)}
                </SnippetPre>
              </div>
            </BenchmarkSnippetCard>
          )}

          <SectionCard data-testid="rlvr-benchmark-tasks-card">
            <SectionHeader>
              <div>
                <SectionTitle>
                  <DatabaseIcon size={16} />
                  Benchmark Suite Browser
                  <Badge $tone="blue" data-testid="rlvr-benchmark-total-count">
                    {benchmarkError ? "0 tasks (offline)" : `${benchmarkTotal} total tasks`}
                  </Badge>
                </SectionTitle>
                <div style={{ fontSize: 12, color: "var(--color-text-muted)", marginTop: 3 }}>
                  Curated multi-dialect RLVR tasks served by <code>GET /api/v1/rlvr/benchmarks</code>. Select any task
                  to inspect or copy its <code>modelscript-rlvr</code> Python harness.
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Badge $tone={benchmarkError ? "gold" : benchmarkLoading ? "neutral" : "green"}>
                  {benchmarkLoading ? "Loading…" : benchmarkError ? "API Offline" : `${benchmarkTasks.length} shown`}
                </Badge>
                <SecondaryButton
                  type="button"
                  disabled={benchmarkLoading}
                  onClick={() => setBenchmarkReloadTick((n) => n + 1)}
                >
                  <SyncIcon size={12} /> Refresh
                </SecondaryButton>
              </div>
            </SectionHeader>

            {benchmarkError && (
              <OfflineBanner data-testid="rlvr-benchmarks-offline">
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
                  <AlertIcon size={15} />
                  <div>
                    <strong>Benchmark API offline</strong> — unable to load tasks from{" "}
                    <code>/api/v1/rlvr/benchmarks</code> ({benchmarkError}). Ensure the API server is running or retry
                    once connected.
                  </div>
                </div>
                <SecondaryButton type="button" onClick={() => setBenchmarkReloadTick((n) => n + 1)}>
                  <SyncIcon size={12} /> Retry
                </SecondaryButton>
              </OfflineBanner>
            )}

            <TableWrap>
              <StyledTable data-testid="rlvr-benchmark-table">
                <thead>
                  <tr>
                    <th>Task ID</th>
                    <th>Family</th>
                    <th>Dialect</th>
                    <th>Seed</th>
                    <th>Split</th>
                    <th>Difficulty</th>
                    <th>Description</th>
                    <th>Python</th>
                  </tr>
                </thead>
                <tbody>
                  {benchmarkLoading && benchmarkTasks.length === 0 && (
                    <tr>
                      <td
                        colSpan={8}
                        style={{ textAlign: "center", padding: "28px 16px", color: "var(--color-text-muted)" }}
                      >
                        Loading benchmark tasks…
                      </td>
                    </tr>
                  )}
                  {!benchmarkLoading && !benchmarkError && benchmarkTasks.length === 0 && (
                    <tr>
                      <td
                        colSpan={8}
                        style={{ textAlign: "center", padding: "28px 16px", color: "var(--color-text-muted)" }}
                      >
                        No benchmark tasks match the current filters.
                      </td>
                    </tr>
                  )}
                  {!benchmarkLoading && benchmarkError && (
                    <tr>
                      <td
                        colSpan={8}
                        style={{ textAlign: "center", padding: "24px 16px", color: "var(--color-text-muted)" }}
                      >
                        Offline fallback: run <code>pip install modelscript-rlvr</code> and use{" "}
                        <code>AsyncRlvrClient.list_benchmarks()</code> against a local Hub or daemon.
                      </td>
                    </tr>
                  )}
                  {benchmarkTasks.map((task) => {
                    const isSelected = selectedBenchmarkTask?.taskId === task.taskId;
                    const isCopied = copiedBenchmarkTaskId === task.taskId;
                    return (
                      <BenchmarkTableRow
                        key={task.taskId}
                        $selected={isSelected}
                        data-testid={`rlvr-benchmark-row-${task.taskId}`}
                        onClick={() => setSelectedBenchmarkTask(task)}
                      >
                        <td>
                          <MonoCell>{task.taskId}</MonoCell>
                        </td>
                        <td>{task.family}</td>
                        <td>
                          <Badge $tone="blue">{task.dialect}</Badge>
                        </td>
                        <td>
                          <MonoCell>{task.seed}</MonoCell>
                        </td>
                        <td>
                          <Badge $tone={getSplitBadgeTone(task.split)}>{task.split}</Badge>
                        </td>
                        <td>
                          <Badge $tone={getDifficultyBadgeTone(task.difficulty)}>{task.difficulty}</Badge>
                        </td>
                        <BenchmarkDescCell>{task.description}</BenchmarkDescCell>
                        <td>
                          <SecondaryButton
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedBenchmarkTask(task);
                              void handleCopyBenchmarkSnippet(task);
                            }}
                            title="Copy modelscript-rlvr Python snippet"
                          >
                            {isCopied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                            {isCopied ? "Copied" : "Copy"}
                          </SecondaryButton>
                        </td>
                      </BenchmarkTableRow>
                    );
                  })}
                </tbody>
              </StyledTable>
            </TableWrap>

            {benchmarkTotal > BENCHMARK_PAGE_SIZE && (
              <PaginationBar>
                <span style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                  Showing {benchmarkPage * BENCHMARK_PAGE_SIZE + 1}–
                  {Math.min((benchmarkPage + 1) * BENCHMARK_PAGE_SIZE, benchmarkTotal)} of {benchmarkTotal} tasks
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <SecondaryButton
                    type="button"
                    disabled={benchmarkPage === 0 || benchmarkLoading}
                    onClick={() => setBenchmarkPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeftIcon size={12} /> Prev
                  </SecondaryButton>
                  <SecondaryButton
                    type="button"
                    disabled={(benchmarkPage + 1) * BENCHMARK_PAGE_SIZE >= benchmarkTotal || benchmarkLoading}
                    onClick={() => setBenchmarkPage((p) => p + 1)}
                  >
                    Next <ChevronRightIcon size={12} />
                  </SecondaryButton>
                </div>
              </PaginationBar>
            )}
          </SectionCard>
        </div>
      )}

      {activeView === "envs" && (
        <>
          {/* Active Embedded Browser WASM Sandbox */}
          {activeSandbox && (
            <SandboxHostCard ref={sandboxRef} data-testid="embedded-rlvr-sandbox">
              <SandboxHostHeader>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <Badge $tone="green">
                    <PlayIcon size={12} /> WASM Live
                  </Badge>
                  <strong style={{ fontSize: 13 }}>{activeSandbox.contextLabel}</strong>
                  <Badge $tone="neutral">{activeSandbox.env.modality}</Badge>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <SecondaryButton type="button" onClick={() => handleCopySnippet(activeSandbox.env)}>
                    {copiedId === activeSandbox.env.id ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                    {copiedId === activeSandbox.env.id ? "Copied pip snippet" : "Copy pip install"}
                  </SecondaryButton>
                  <SecondaryButton type="button" onClick={() => setActiveSandbox(null)} aria-label="Close WASM Sandbox">
                    <XIcon size={14} /> Close Sandbox
                  </SecondaryButton>
                </div>
              </SandboxHostHeader>
              {renderDetailHubActions(activeSandbox.env)}
              <div style={{ padding: 12 }}>
                <ModelScriptRlvrSandboxPanel
                  key={activeSandbox.sessionKey}
                  documentUri={`rlvr://${activeSandbox.env.id}`}
                  activeFileName={activeSandbox.env.title}
                  dialect={activeSandbox.env.dialect}
                  manifestYaml={activeSandbox.env.manifestYaml}
                  colorMode={colorMode}
                />
              </div>
            </SandboxHostCard>
          )}

          {!activeSandbox && focusedEnv && (
            <SandboxHostCard data-testid="rlvr-focused-env-detail">
              <SandboxHostHeader>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>{focusedEnv.id}</strong>
                  <Badge $tone="neutral">{focusedEnv.modality}</Badge>
                </div>
                <SecondaryButton
                  type="button"
                  onClick={() => handleOpenSandbox(focusedEnv, `Interactive WASM Sandbox · ${focusedEnv.id}`)}
                >
                  <PlayIcon size={13} /> Open WASM Sandbox
                </SecondaryButton>
              </SandboxHostHeader>
              {renderDetailHubActions(focusedEnv)}
            </SandboxHostCard>
          )}

          {/* Environment Catalog & Filter Bar */}
          <FilterBar>
            <SearchBox>
              <SearchIconWrap>
                <SearchIcon size={14} />
              </SearchIconWrap>
              <SearchInput
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search environments, dialects, or checks…"
                aria-label="Search RLVR environments"
              />
            </SearchBox>
            <PillGroup role="tablist" aria-label="Filter environments by modality">
              {MODALITY_FILTERS.map((m) => (
                <Pill
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={modality === m}
                  $active={modality === m}
                  onClick={() => setModality(m)}
                >
                  {m}
                </Pill>
              ))}
            </PillGroup>
          </FilterBar>

          {/* Browser-Playable Environment Cards */}
          <EnvGrid>
            {filteredEnvs.map((env) => {
              const isHighlighted = focusedEnv?.id === env.id || activeSandbox?.env.id === env.id;
              const isCopied = copiedId === env.id;
              return (
                <EnvCard key={env.id} $highlighted={isHighlighted} data-testid={`env-card-${env.name}`}>
                  <CardTopRow>
                    <div>
                      <EnvSlugLink to={`/envs/${env.org}/${env.name}`}>{env.id}</EnvSlugLink>
                      <EnvTitle>{env.title}</EnvTitle>
                    </div>
                    <Badge $tone={env.antiHackBadge === "Gold Certified" ? "gold" : "purple"}>
                      <ShieldCheckIcon size={12} /> {env.antiHackBadge}
                    </Badge>
                  </CardTopRow>

                  <EnvDesc>{env.description}</EnvDesc>

                  <BadgeRow>
                    <Badge $tone="blue">{env.modality}</Badge>
                    <Badge $tone="neutral">
                      {env.turnMode === "Multi-Turn" ? `Multi-Turn (${env.maxTurns} turns)` : "Single-Turn"}
                    </Badge>
                    <Badge $tone="green">{env.latencyMs} ms/rollout</Badge>
                    <Badge $tone="neutral" title={env.proceduralSeeds}>
                      Seeds: {env.seedSample.join(" · ")}
                    </Badge>
                  </BadgeRow>

                  {/* Goldilocks Baseline Difficulty Bar */}
                  <DifficultyBox>
                    <DifficultyHeader>
                      <span>Goldilocks Baseline Difficulty</span>
                      <span style={{ fontSize: 11, color: "var(--color-text-muted)" }}>{env.proceduralSeeds}</span>
                    </DifficultyHeader>
                    <BarTrack
                      role="img"
                      aria-label={`Frontier pass@1 ${env.frontierPassAt1}% vs Formal Cert@1 ${env.formalCertAt1}%`}
                    >
                      <BarFillFrontier $pct={env.frontierPassAt1} />
                      <BarFillCert $pct={env.formalCertAt1} />
                    </BarTrack>
                    <BarLegend>
                      <span>
                        <span style={{ color: "#58a6ff" }}>●</span> Frontier pass@1:{" "}
                        <strong>{env.frontierPassAt1.toFixed(1)}%</strong>
                      </span>
                      <span>
                        <span style={{ color: "#3fb950" }}>●</span> Formal Cert@1:{" "}
                        <strong>{env.formalCertAt1.toFixed(1)}%</strong>
                      </span>
                    </BarLegend>
                  </DifficultyBox>

                  {/* Copyable pip install snippet */}
                  <SnippetBox>
                    <SnippetCode>
                      <TerminalIcon size={12} /> pip install modelscript-rlvr &amp;&amp; ms.make(&apos;{env.id}&apos;)
                    </SnippetCode>
                    <SecondaryButton
                      type="button"
                      onClick={() => handleCopySnippet(env)}
                      title="Copy Python modelscript-rlvr install & make snippet"
                    >
                      {isCopied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                      {isCopied ? "Copied" : "Copy"}
                    </SecondaryButton>
                  </SnippetBox>

                  <CardActions>
                    <PrimaryButton
                      type="button"
                      onClick={() => handleOpenSandbox(env, `Interactive WASM Sandbox · ${env.id}`)}
                    >
                      <PlayIcon size={13} /> Play in Browser WASM
                    </PrimaryButton>
                    <NavLinkButton to={`/envs/${env.org}/${env.name}`}>
                      Environment Spec <ChevronRightIcon size={13} />
                    </NavLinkButton>
                  </CardActions>
                </EnvCard>
              );
            })}
          </EnvGrid>

          {filteredEnvs.length === 0 && (
            <SectionCard>
              <div style={{ padding: "28px 20px", textAlign: "center", color: "var(--color-text-muted)" }}>
                No RLVR environments match &ldquo;{searchQuery}&rdquo; in modality &ldquo;{modality}&rdquo;.
              </div>
            </SectionCard>
          )}

          {/* Deterministic WASM-Certified Leaderboard Table */}
          <SectionCard data-testid="rlvr-certification-leaderboard">
            <SectionHeader>
              <div>
                <SectionTitle>
                  <VerifiedIcon size={16} />
                  Deterministic WASM-Certified Leaderboard
                </SectionTitle>
                <div style={{ fontSize: 12, color: "var(--color-text-muted)", marginTop: 3 }}>
                  4-axis engineering scorecard evaluated on sealed procedural seeds with reproducible WASM verifiers and
                  Ed25519 attestations.
                </div>
              </div>
              <Badge $tone="green">
                <ShieldCheckIcon size={12} /> Sealed Eval · Zero Contamination
              </Badge>
            </SectionHeader>

            <TableWrap>
              {leaderboardLoading && leaderboardEntries.length === 0 ? (
                <div
                  data-testid="rlvr-leaderboard-loading"
                  style={{
                    padding: "28px 20px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 10,
                    color: "var(--color-text-muted)",
                    fontSize: 13,
                  }}
                >
                  <SyncIcon size={14} className="anim-rotate" />
                  <span>Loading live certified RLVR leaderboard entries…</span>
                </div>
              ) : leaderboardError ? (
                <OfflineBanner data-testid="rlvr-leaderboard-error">
                  <span style={{ fontSize: 13 }}>
                    <AlertIcon size={14} /> {leaderboardError}
                  </span>
                  <SecondaryButton type="button" onClick={() => setLeaderboardReloadTick((t) => t + 1)}>
                    <SyncIcon size={12} /> Retry
                  </SecondaryButton>
                </OfflineBanner>
              ) : leaderboardEntries.length === 0 ? (
                <div
                  data-testid="rlvr-leaderboard-empty"
                  style={{
                    padding: "28px 20px",
                    textAlign: "center",
                    color: "var(--color-text-muted)",
                    fontSize: 13,
                  }}
                >
                  No live certified RLVR submissions recorded yet. Run a sealed evaluation to publish an Ed25519-signed
                  leaderboard attestation.
                </div>
              ) : (
                <StyledTable>
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th>Environment</th>
                      <th>Seed / Turns</th>
                      <th>Reward</th>
                      <th>Hard Pass</th>
                      <th>Sealed Eval Attestation</th>
                      <th>Replay</th>
                    </tr>
                  </thead>
                  <tbody>
                    {leaderboardEntries.map((entry, index) => {
                      const rewardTone = entry.reward >= 0.8 ? "good" : entry.reward >= 0.5 ? "warn" : "bad";
                      const verdictShort = entry.certificate?.verdictSha256
                        ? `sha256:${entry.certificate.verdictSha256.slice(0, 8)}…`
                        : entry.certificate?.certificateId;
                      return (
                        <tr key={`${entry.envId}:${entry.certificate?.certificateId ?? index}:${entry.timestampMs}`}>
                          <td>
                            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                              <span
                                style={{
                                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                                  fontSize: 11,
                                  color: "var(--color-text-muted)",
                                  minWidth: 18,
                                }}
                              >
                                #{index + 1}
                              </span>
                              <div>
                                <div style={{ fontWeight: 700, color: "var(--color-text-heading)" }}>
                                  {entry.modelId}
                                </div>
                                <div style={{ fontSize: 11, color: "var(--color-text-muted)" }}>
                                  {new Date(entry.timestampMs).toLocaleDateString()}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td>
                            <MonoCell>{entry.envId}</MonoCell>
                          </td>
                          <td>
                            <MonoCell>
                              #{entry.seed} · {entry.turns}t
                            </MonoCell>
                          </td>
                          <td>
                            <MonoCell $tone={rewardTone}>{(entry.reward * 100).toFixed(1)}%</MonoCell>
                          </td>
                          <td>
                            <Badge $tone={entry.hardPass ? "green" : "red"}>{entry.hardPass ? "PASS" : "FAIL"}</Badge>
                          </td>
                          <td>
                            <Badge
                              $tone={entry.certified ? "green" : "neutral"}
                              title={`Certificate: ${entry.certificate?.certificateId ?? "—"}`}
                            >
                              <VerifiedIcon size={11} />{" "}
                              {entry.certified
                                ? `${entry.certificate?.algorithm || "Ed25519"} · ${verdictShort}`
                                : "Uncertified"}
                            </Badge>
                          </td>
                          <td>
                            <SecondaryButton type="button" onClick={() => handleVerifyRowInBrowser(entry)}>
                              <PlayIcon size={12} /> Verify in Browser
                            </SecondaryButton>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </StyledTable>
              )}
            </TableWrap>
          </SectionCard>
        </>
      )}
    </PageContainer>
  );
}
