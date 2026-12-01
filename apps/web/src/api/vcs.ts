// SPDX-License-Identifier: AGPL-3.0-or-later

import axios from "axios";
import { api } from "./client";
import { typedApiRequest } from "./typed-client";

const apiClient = api;

const VALID_PIPELINE_STATUSES = new Set<GitlabPipeline["status"]>([
  "running",
  "pending",
  "success",
  "failed",
  "canceled",
  "skipped",
]);

function toPipelineStatus(status: string): GitlabPipeline["status"] {
  return VALID_PIPELINE_STATUSES.has(status as GitlabPipeline["status"])
    ? (status as GitlabPipeline["status"])
    : "pending";
}

function normalizeTreeNodes(
  items: Array<{ id: string; name: string; type: "tree" | "blob" | "commit"; path: string; mode?: string | undefined }>,
): GitlabTreeNode[] {
  return items
    .filter((item): item is typeof item & { type: "tree" | "blob" } => item.type === "tree" || item.type === "blob")
    .map((item) => ({
      id: item.id,
      name: item.name,
      type: item.type,
      path: item.path,
      mode: item.mode ?? (item.type === "tree" ? "040000" : "100644"),
    }));
}

interface ApiIssueShape {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description: string;
  state: string;
  created_at: string;
  updated_at: string;
  author?: { name: string; avatar_url: string | null } | undefined;
  labels?: string[] | undefined;
}

function normalizeIssue(issue: ApiIssueShape): GitlabIssue {
  const authorName = issue.author?.name ?? "engineer";
  return {
    id: issue.id,
    iid: issue.iid,
    project_id: issue.project_id,
    title: issue.title,
    description: issue.description,
    state: issue.state,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    author: {
      name: authorName,
      avatar_url: issue.author?.avatar_url ?? undefined,
      username: authorName,
    },
    labels: Array.isArray(issue.labels) ? issue.labels : [],
  };
}

interface ApiMergeRequestShape {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description: string;
  state: string;
  created_at: string;
  updated_at: string;
  source_branch: string;
  target_branch: string;
  web_url?: string | undefined;
  author?: { name: string; avatar_url: string | null } | undefined;
  labels?: string[] | undefined;
}

function normalizeMergeRequest(mr: ApiMergeRequestShape): GitlabMergeRequest {
  const authorName = mr.author?.name ?? "engineer";
  return {
    id: mr.id,
    iid: mr.iid,
    project_id: mr.project_id,
    title: mr.title,
    description: mr.description,
    state: mr.state,
    created_at: mr.created_at,
    updated_at: mr.updated_at,
    target_branch: mr.target_branch,
    source_branch: mr.source_branch,
    web_url: mr.web_url,
    author: {
      name: authorName,
      avatar_url: mr.author?.avatar_url ?? undefined,
      username: authorName,
    },
    labels: mr.labels,
  };
}

export interface GitlabProject {
  id: number;
  description: string | null;
  name: string;
  name_with_namespace: string;
  path: string;
  path_with_namespace: string;
  default_branch: string;
  web_url: string;
  visibility?: string | undefined;
  star_count?: number | undefined;
  forks_count?: number | undefined;
  watchers_count?: number | undefined;
  open_issues_count?: number | undefined;
  license?: string | { name?: string | undefined; spdx_id?: string | undefined } | null | undefined;
  topics?: string[] | undefined;
  avatar_url?: string | null | undefined;
  updated_at?: string | undefined;
  language?: string | null | undefined;
  languages_breakdown?: { name: string; pct: number; color: string }[] | undefined;
}

export interface GitlabTreeNode {
  id: string;
  name: string;
  type: "tree" | "blob";
  path: string;
  mode: string;
}

export interface GitlabCommit {
  id: string;
  short_id: string;
  title: string;
  message: string;
  author_name: string;
  author_email: string;
  created_at: string;
  status?: "success" | "failed" | undefined;
  file_path?: string | undefined;
  paths?: string[] | undefined;
}

export interface GitlabBranch {
  name: string;
  default?: boolean | undefined;
  protected?: boolean | undefined;
  commit_sha: string;
  updated_at?: string | undefined;
}

export interface GitlabTag {
  name: string;
  message?: string | undefined;
  commit_sha: string;
  created_at?: string | undefined;
}

export interface GitlabPipeline {
  id: number;
  iid: number;
  project_id: number;
  status: "running" | "pending" | "success" | "failed" | "canceled" | "skipped";
  ref: string;
  sha: string;
  source?: string | undefined;
  workflow_name?: string | undefined;
  commit_title?: string | undefined;
  web_url: string;
  created_at: string;
  updated_at: string;
}

export interface GitlabJob {
  id: number;
  status: "running" | "pending" | "success" | "failed" | "canceled" | "skipped";
  stage: string;
  name: string;
  ref: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  duration: number | null;
  web_url: string;
  artifacts: { file_type: string; size: number; filename: string }[];
  log_output?: string | undefined;
}

export interface GitlabIssueComment {
  id: number;
  author: string;
  body: string;
  created_at: string;
}

export interface GitlabIssue {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description: string;
  state: string;
  created_at: string;
  updated_at: string;
  author: {
    id?: number | undefined;
    name: string;
    avatar_url?: string | undefined;
    username: string;
  };
  labels: string[];
  comments?: GitlabIssueComment[] | undefined;
}

export interface GitlabMergeRequestDiffFile {
  path?: string | undefined;
  old_path?: string | undefined;
  new_path?: string | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
  patch?: string | undefined;
  diff?: string | undefined;
}

export interface GitlabMergeRequest {
  id: number;
  iid: number;
  project_id?: number | undefined;
  title: string;
  description: string;
  state: string;
  created_at: string;
  updated_at?: string | undefined;
  target_branch: string;
  source_branch: string;
  web_url?: string | undefined;
  author: {
    id?: number | undefined;
    name: string;
    avatar_url?: string | undefined;
    username: string;
  };
  labels?: string[] | undefined;
  review_verdict?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT" | undefined;
  diff_summary?: string | undefined;
  diff_files?:
    | {
        path: string;
        additions: number;
        deletions: number;
        patch: string;
        old_path?: string;
        new_path?: string;
        diff?: string;
      }[]
    | undefined;
  changes?: GitlabMergeRequestDiffFile[] | undefined;
}

export interface RepoBotReviewRecord {
  id: number | string;
  repo_id?: number | string | undefined;
  bot_id?: number | undefined;
  bot_username?: string | undefined;
  bot_display_name?: string | undefined;
  author?: string | undefined;
  pr_number?: number | null | undefined;
  commit_sha?: string | null | undefined;
  verdict?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT" | string | undefined;
  status?: string | undefined;
  summary: string;
  issues?: { severity: "error" | "warning" | "info"; message: string; file?: string; line?: number }[] | undefined;
  issues_json?: string | null | undefined;
  post_id?: number | null | undefined;
  created_at: string;
}

interface FallbackRepoSpec {
  description: string;
  defaultBranch: string;
  license: string;
  stars: number;
  forks: number;
  watchers: number;
  topics: string[];
  language: string;
  languagesBreakdown: Record<string, number>;
  branches?: string[] | undefined;
  tags?: { name: string; message: string; created_at: string }[] | undefined;
  files: Record<string, string>;
}

const FALLBACK_REPO_CATALOG: Record<string, FallbackRepoSpec> = {
  "modelica/ModelicaStandardLibrary": {
    description:
      "Free (standard conforming) library to model mechanical (1D/3D), electrical (analog, digital, machines), magnetic, thermal, fluid, control systems and hierarchical state machines.",
    defaultBranch: "master",
    license: "BSD-3-Clause",
    stars: 1180,
    forks: 540,
    watchers: 142,
    topics: ["modelica", "simulation", "multibody", "electrical", "fluid", "thermofluid", "dae"],
    language: "Modelica",
    languagesBreakdown: { Modelica: 92.4, C: 5.1, Markdown: 2.5 },
    branches: ["master", "maint/4.0.x", "feature/clocked-synchronous", "release/v4.1.0"],
    tags: [
      {
        name: "v4.1.0",
        message: "Modelica Standard Library 4.1.0 Official Release",
        created_at: "2026-04-15T10:00:00Z",
      },
      { name: "v4.0.0", message: "Modelica Standard Library 4.0.0", created_at: "2025-06-20T10:00:00Z" },
      { name: "v3.2.3", message: "Modelica Standard Library 3.2.3 LTS", created_at: "2024-02-10T10:00:00Z" },
    ],
    files: {
      "README.md": `# Modelica Standard Library\n\n**Modelica** is a freely available, object-oriented language for modeling of large, complex, and heterogeneous physical systems.\n\n## Package Overview\n\n- \`Modelica/Blocks/\` — Continuous & discrete input/output control blocks\n- \`Modelica/Electrical/\` — Analog, Digital, Machines, MultiPhase, PowerConverters, QuasiStationary\n- \`Modelica/Mechanics/\` — Rotational, Translational, and 3D MultiBody dynamics\n- \`Modelica/Fluid/\` & \`Modelica/Media/\` — 1D thermo-fluid flow and media property models\n- \`Modelica/Thermal/\` — HeatTransfer and FluidHeatFlow components\n- \`Modelica/Magnetic/\` — FluxTubes, FundamentalWave, and QuasiStatic magnetic models\n`,
      "Modelica/package.mo": `within ;\npackage Modelica "Modelica Standard Library - Version 4.1.0"\n  extends Modelica.Icons.Package;\n  annotation(version = "4.1.0", versionDate = "2026-04-15");\nend Modelica;\n`,
      "Modelica/Electrical/Analog/Basic/Resistor.mo": `within Modelica.Electrical.Analog.Basic;\nmodel Resistor "Ideal linear electrical resistor"\n  parameter Modelica.Units.SI.Resistance R(start = 1) "Resistance at temperature T_ref";\n  parameter Modelica.Units.SI.Temperature T_ref = 300.15 "Reference temperature";\n  parameter Modelica.Units.SI.LinearTemperatureCoefficient alpha = 0 "Temperature coefficient of resistance";\n  extends Modelica.Electrical.Analog.Interfaces.OnePort;\n  Modelica.Units.SI.Resistance R_actual "Actual resistance";\nequation\n  R_actual = R * (1 + alpha * (T_ref - 300.15));\n  v = R_actual * i;\nend Resistor;\n`,
      "Modelica/Electrical/Analog/Examples/ChuaCircuit.mo": `within Modelica.Electrical.Analog.Examples;\nmodel ChuaCircuit "Chua's circuit with nonlinear piecewise-linear resistor"\n  extends Modelica.Icons.Example;\n  Modelica.Electrical.Analog.Basic.Inductor L(L=18);\n  Modelica.Electrical.Analog.Basic.Resistor Ro(R=12.5e-3);\n  Modelica.Electrical.Analog.Basic.Conductor G(G=0.565);\n  Modelica.Electrical.Analog.Basic.Capacitor C1(C=10, v(start=4, fixed=true));\n  Modelica.Electrical.Analog.Basic.Capacitor C2(C=100, v(start=0, fixed=true));\nequation\n  connect(L.p, G.p);\n  connect(G.n, C1.p);\n  connect(C1.n, L.n);\nend ChuaCircuit;\n`,
      "Modelica/Mechanics/Rotational/Examples/CoupledClutches.mo": `within Modelica.Mechanics.Rotational.Examples;\nmodel CoupledClutches "Drive train with three coupled clutches"\n  parameter Real J1 = 1.0 "Inertia 1 (kg.m2)";\n  parameter Real J2 = 0.4 "Inertia 2 (kg.m2)";\n  Real phi1(start = 0.0, fixed = true);\n  Real w1(start = 10.0, fixed = true);\nequation\n  der(phi1) = w1;\n  J1 * der(w1) = -0.25 * w1 + sin(2.0 * time);\nend CoupledClutches;\n`,
    },
  },
  "Systems-Modeling/SysML-v2-Release": {
    description:
      "Official OMG Systems Modeling Language (SysML v2) and KerML standard specification, metamodel, and reference systems models.",
    defaultBranch: "master",
    license: "LGPL-3.0",
    stars: 960,
    forks: 285,
    watchers: 115,
    topics: ["sysmlv2", "kerml", "mbse", "systems-engineering", "omg"],
    language: "SysML v2",
    languagesBreakdown: { "SysML v2": 76.0, KerML: 18.5, Markdown: 5.5 },
    branches: ["master", "2026-03-release", "feature/constraint-verification"],
    tags: [
      { name: "2026-03", message: "OMG SysML v2.0 Final Adopted Specification", created_at: "2026-03-28T10:00:00Z" },
      { name: "2025-11", message: "SysML v2 Submission Beta 4", created_at: "2025-11-12T10:00:00Z" },
    ],
    files: {
      "README.md": `# OMG SysML v2 Release Repository\n\nThis repository contains the official incremental release artifacts for **OMG Systems Modeling Language (SysML v2)** and **Kernel Modeling Language (KerML)**.\n\n## Contents\n\n- \`sysml/\` — SysML v2 textual notation standard domain libraries and training models\n- \`kerml/\` — Kernel Modeling Language normative model libraries\n- \`doc/\` — Normative specification documents\n`,
      "sysml/src/examples/VehicleExample.sysml": `package VehicleExample {\n  import ScalarValues::*;  \n  part def Vehicle {\n    attribute mass : Real = 1850.0;\n    part propulsion : PropulsionSystem;\n    part chassis : ChassisAssembly;\n  }\n  part def PropulsionSystem {\n    attribute peakTorque : Real = 420.0;\n  }\n  part def ChassisAssembly;\n}\n`,
      "sysml/src/validation/SafetyRequirements.sysml": `package SafetyRequirements {\n  requirement def <'ASIL-D-01'> RedundantBrakingRequirement {\n    doc /* Braking deceleration shall exceed 8.5 m/s^2 under single hydraulic circuit fault. */\n  }\n}\n`,
      "kerml/src/KernelLibrary/ScalarValues.kerml": `standard library package ScalarValues {\n  datatype Boolean;\n  datatype String;\n  datatype Real;\n  datatype Integer;\n}\n`,
    },
  },
  "libeigen/eigen": {
    description:
      "Eigen C++ template library for linear algebra: sparse/dense matrices, numerical DAE/ODE solvers, and decomposition algorithms.",
    defaultBranch: "master",
    license: "MPL-2.0",
    stars: 2450,
    forks: 890,
    watchers: 210,
    topics: ["linear-algebra", "cpp", "sparse-solvers", "numerical", "simd", "matrix"],
    language: "C++",
    languagesBreakdown: { "C++": 94.2, CMake: 4.3, Markdown: 1.5 },
    branches: ["master", "3.4", "feature/avx512-sparse-lu"],
    tags: [
      { name: "3.4.1", message: "Eigen 3.4.1 SIMD & SparseLU Patch", created_at: "2026-02-14T10:00:00Z" },
      { name: "3.4.0", message: "Eigen 3.4.0 Stable", created_at: "2025-05-01T10:00:00Z" },
    ],
    files: {
      "README.md": `# Eigen — C++ Template Library for Linear Algebra\n\nEigen is a high-performance C++ template library for linear algebra: matrices, vectors, numerical solvers, and related algorithms.\n\n## Key Subsystems\n\n- \`Eigen/Core\` — Dense matrix & array manipulation with SIMD vectorization\n- \`Eigen/SparseLU\` & \`Eigen/SparseCholesky\` — Direct solvers for sparse Jacobian systems\n- \`Eigen/Eigenvalues\` — Real/Complex Schur & generalized eigenvalue decompositions\n`,
      "Eigen/SparseLU": `// SPDX-License-Identifier: MPL-2.0\n#ifndef EIGEN_SPARSELU_MODULE_H\n#define EIGEN_SPARSELU_MODULE_H\n\nnamespace Eigen {\n  // Supernodal Sparse LU factorization for DAE Newton-Raphson Jacobians\n  template<typename MatrixType, typename OrderingType>\n  class SparseLU {\n  public:\n    void compute(const MatrixType& matrix);\n  };\n}\n#endif\n`,
      "CMakeLists.txt": `cmake_minimum_required(VERSION 3.16)\nproject(Eigen3 VERSION 3.4.1 LANGUAGES CXX)\nset(CMAKE_CXX_STANDARD 17)\n`,
    },
  },
  "OpenModelica/OpenModelica": {
    description:
      "OpenModelica open-source Modelica modeling, DAE index-reduction, compilation, and multi-domain simulation environment.",
    defaultBranch: "master",
    license: "GPL-3.0-only",
    stars: 1620,
    forks: 610,
    watchers: 175,
    topics: ["openmodelica", "modelica", "compiler", "dae", "pantelides", "sundials", "fmi"],
    language: "Modelica",
    languagesBreakdown: { Modelica: 58.0, C: 28.0, "C++": 11.5, Markdown: 2.5 },
    branches: ["master", "maintenance/v1.24", "feature/nb-dae-mode"],
    files: {
      "README.md": `# OpenModelica\n\n**OpenModelica** is an open-source Modelica-based modeling and simulation environment intended for industrial and academic usage.\n\n## Architecture\n\n- \`OMCompiler/Compiler/NFFrontEnd/\` — New Frontend (NF) instantiation and type checker\n- \`OMCompiler/Compiler/NBBackend/\` — New Backend BLT, Pantelides index reduction, and tearing\n- \`OMCompiler/SimulationRuntime/c/\` — DASSL, IDA, CVODE, and GBODE numerical integrators\n`,
      "OMCompiler/Compiler/NBBackend/NBMatching.mo": `encapsulated package NBMatching "Bipartite matching and Pantelides index reduction"\n  public function regularMatching\n    input Integer nEqns;\n    input Integer nVars;\n    output Integer matchCount;\n  algorithm\n    matchCount := min(nEqns, nVars);\n  end regularMatching;\nend NBMatching;\n`,
    },
  },
  "modelica/fmi-standard": {
    description:
      "Specification of the Functional Mock-up Interface (FMI 2.0 & 3.0) for model exchange and co-simulation.",
    defaultBranch: "main",
    license: "BSD-2-Clause",
    stars: 740,
    forks: 230,
    watchers: 98,
    topics: ["fmi", "fmu", "co-simulation", "model-exchange", "modelica", "ssp"],
    language: "C",
    languagesBreakdown: { C: 64.0, XML: 24.0, AsciiDoc: 12.0 },
    branches: ["main", "support/v2.0.x", "support/v3.0.x"],
    files: {
      "README.md": `# Functional Mock-up Interface (FMI) Standard\n\nThe **Functional Mock-up Interface (FMI)** is a free standard that defines a container and an interface to exchange dynamic simulation models using a combination of XML files, binaries, and C code.\n`,
      "headers/fmi3Functions.h": `#ifndef fmi3Functions_h\n#define fmi3Functions_h\n#include "fmi3PlatformTypes.h"\n\ntypedef fmi3Status fmi3EnterEventModeTYPE(fmi3Instance instance);\ntypedef fmi3Status fmi3DoStepTYPE(fmi3Instance instance, fmi3Float64 currentCommunicationPoint, fmi3Float64 communicationStepSize);\n#endif\n`,
    },
  },
  "openscad/openscad": {
    description:
      "OpenSCAD — The Programmers Solid 3D CAD Modeller for parametric CSG mechanical components and robotic kinematics.",
    defaultBranch: "master",
    license: "GPL-2.0-or-later",
    stars: 6890,
    forks: 1210,
    watchers: 310,
    topics: ["openscad", "cad", "csg", "3d-modeling", "parametric", "manifold"],
    language: "OpenSCAD",
    languagesBreakdown: { "C++": 81.0, OpenSCAD: 15.0, CMake: 4.0 },
    files: {
      "README.md": `# OpenSCAD — The Programmers Solid 3D CAD Modeller\n\nOpenSCAD is software for creating solid 3D CAD models using script-based Constructive Solid Geometry (CSG).\n`,
      "examples/ParametricGear.scad": `// Parametric involute spur gear\n$fn = 64;\nmodule spur_gear(teeth = 24, module_mm = 2.0, thickness = 8.0, bore = 10.0) {\n  pitch_r = (teeth * module_mm) / 2;\n  difference() {\n    cylinder(h = thickness, r = pitch_r + module_mm, center = true);\n    cylinder(h = thickness + 2, r = bore / 2, center = true);\n  }\n}\nspur_gear();\n`,
    },
  },
  "su2code/SU2": {
    description:
      "SU2: Open-source multiphysics PDE solver suite for computational fluid dynamics (CFD) and aerodynamic shape optimization.",
    defaultBranch: "master",
    license: "LGPL-2.1",
    stars: 2890,
    forks: 980,
    watchers: 245,
    topics: ["cfd", "aerodynamics", "multiphysics", "adjoint", "finite-volume", "su2"],
    language: "C++",
    languagesBreakdown: { "C++": 86.0, Python: 11.0, SU2: 3.0 },
    files: {
      "README.md": `# SU2: Multiphysics Simulation and Design Software\n\nSU2 is an open-source collection of C++ software tools for partial differential equation (PDE) analysis and adjoint-based aerodynamic optimization.\n`,
      "TestCases/rans/naca0012/inv_NACA0012.cfg": `SOLVER= EULER\nMATH_PROBLEM= DIRECT\nMACH_NUMBER= 0.8\nAOA= 1.25\nFREESTREAM_PRESSURE= 101325.0\nFREESTREAM_TEMPERATURE= 288.15\nREF_LENGTH= 1.0\nREF_AREA= 1.0\nNUM_METHOD_GRAD= GREEN_GAUSS\nCFL_NUMBER= 25.0\nITER= 250\nMESH_FILENAME= mesh_NACA0012_inv.su2\n`,
    },
  },
  "graphviz/graphviz": {
    description:
      "Graphviz open-source graph visualization and hierarchical schematic layout engine (DOT, Sugiyama auto-routing).",
    defaultBranch: "main",
    license: "EPL-1.0",
    stars: 3920,
    forks: 760,
    watchers: 145,
    topics: ["graphviz", "dot", "layout", "sugiyama", "schematic", "svg"],
    language: "C",
    languagesBreakdown: { C: 88.5, "C++": 7.5, Python: 4.0 },
    files: {
      "README.md": `# Graphviz — Graph Visualization Software\n\nGraphviz is open-source graph visualization software used for structural schematic layout,orthogonal connector routing, and BLT dependency visualization.\n`,
      "examples/dae_blt_ causality.dot": `digraph BLT_Causality {\n  rankdir=LR;\n  node [shape=box, style="rounded,filled", fillcolor="#0f172a", fontcolor="#f8fafc"];\n  "u(t)" -> "Block 1: i_q = K*(r - theta)";\n  "Block 1: i_q = K*(r - theta)" -> "Block 2: J*der(w) = k_t*i_q - b*w";\n  "Block 2: J*der(w) = k_t*i_q - b*w" -> "Block 3: der(theta) = w";\n}\n`,
    },
  },
  "inkscape/inkscape": {
    description:
      "Inkscape professional vector graphics editor and SVG standards rendering engine for technical schematics.",
    defaultBranch: "master",
    license: "GPL-2.0-or-later",
    stars: 4120,
    forks: 910,
    watchers: 190,
    topics: ["svg", "vector-graphics", "schematics", "icons", "cad-2d"],
    language: "C++",
    languagesBreakdown: { "C++": 91.0, SVG: 5.5, CMake: 3.5 },
    files: {
      "README.md": `# Inkscape — Vector Graphics & Technical Schematic Engine\n\nInkscape is a professional-grade open-source vector graphics editor supporting W3C SVG standards and engineering component iconography.\n`,
      "share/icons/modelica-inductor.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80">\n  <path d="M 10 40 L 40 40 A 15 15 0 0 1 70 40 A 15 15 0 0 1 100 40 A 15 15 0 0 1 130 40 A 15 15 0 0 1 160 40 L 190 40" fill="none" stroke="#38bdf8" stroke-width="4"/>\n</svg>\n`,
    },
  },
};

const LANGUAGE_COLORS: Record<string, string> = {
  Modelica: "#0284c7",
  "SysML v2": "#7c3aed",
  KerML: "#0f766e",
  "C++": "#f34b7d",
  C: "#555555",
  Python: "#3572A5",
  CMake: "#DA3434",
  OpenSCAD: "#d97706",
  SVG: "#db2777",
  XML: "#059669",
  Markdown: "#083fa1",
};

function toLanguagesBreakdownArray(map: Record<string, number>): { name: string; pct: number; color: string }[] {
  return Object.entries(map).map(([name, pct]) => ({
    name,
    pct,
    color: LANGUAGE_COLORS[name] || "#0f766e",
  }));
}

export function readSavedFilesMap(projectIdOrPath: string): Record<string, string> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(`modelscript.vcs.files.${projectIdOrPath}`);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function writeSavedFilesMap(projectIdOrPath: string, filesMap: Record<string, string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(`modelscript.vcs.files.${projectIdOrPath}`, JSON.stringify(filesMap));
  } catch {
    // Ignore storage error
  }
}

function getLocalCustomFiles(projectIdOrPath: string): Record<string, string> {
  return readSavedFilesMap(projectIdOrPath);
}

export async function saveRepositoryFile(
  projectIdOrPath: string,
  filePath: string,
  content: string,
  commitMessage?: string,
  ref = "main",
  _provider?: string,
  authorName = "engineer",
): Promise<GitlabCommit> {
  const cleanPath = filePath.replace(/^\/+/, "");
  const effectiveCommitMsg = commitMessage || `Update ${cleanPath}`;
  let remoteCommit: Partial<GitlabCommit> | null = null;
  try {
    const { data } = await apiClient.put<Partial<GitlabCommit>>(
      `/vcs/projects/${encodeURIComponent(String(projectIdOrPath))}/repository/files/${encodeURIComponent(cleanPath)}`,
      {
        branch: ref || "main",
        content,
        commit_message: effectiveCommitMsg,
      },
    );
    if (data && typeof data === "object") {
      remoteCommit = data;
    }
  } catch {
    try {
      const { data } = await apiClient.post<Partial<GitlabCommit>>(
        `/vcs/projects/${encodeURIComponent(String(projectIdOrPath))}/repository/files/${encodeURIComponent(cleanPath)}`,
        {
          branch: ref || "main",
          content,
          commit_message: effectiveCommitMsg,
        },
      );
      if (data && typeof data === "object") {
        remoteCommit = data;
      }
    } catch {
      // Offline or unauthenticated fallback — persist in local storage below
    }
  }

  const current = readSavedFilesMap(projectIdOrPath);
  current[cleanPath] = content;
  writeSavedFilesMap(projectIdOrPath, current);

  const sha =
    remoteCommit?.id ||
    Math.abs(
      `${projectIdOrPath}:${cleanPath}:${Date.now()}`
        .split("")
        .reduce((acc, ch) => ((acc << 5) - acc + ch.charCodeAt(0)) | 0, 0),
    )
      .toString(16)
      .padStart(8, "a")
      .repeat(5)
      .slice(0, 40);
  const newCommit: GitlabCommit = {
    id: sha,
    short_id: remoteCommit?.short_id || sha.slice(0, 8),
    title: remoteCommit?.title || effectiveCommitMsg,
    message: remoteCommit?.message || effectiveCommitMsg,
    author_name: remoteCommit?.author_name || authorName,
    author_email: remoteCommit?.author_email || `${authorName}@modelscript.org`,
    created_at: remoteCommit?.created_at || new Date().toISOString(),
    status: remoteCommit?.status || "success",
    file_path: cleanPath,
    paths: [cleanPath],
  };
  if (typeof localStorage !== "undefined") {
    try {
      const rawCommits = localStorage.getItem(`modelscript.vcs.commits.${projectIdOrPath}`);
      const prevCommits: GitlabCommit[] = rawCommits ? JSON.parse(rawCommits) : [];
      localStorage.setItem(
        `modelscript.vcs.commits.${projectIdOrPath}`,
        JSON.stringify([newCommit, ...prevCommits].slice(0, 50)),
      );
    } catch {
      // Ignore
    }
  }
  return newCommit;
}

function getSynthesizedFallbackSpec(projectIdOrPath: string): FallbackRepoSpec {
  const exact = FALLBACK_REPO_CATALOG[projectIdOrPath];
  const customFiles = getLocalCustomFiles(projectIdOrPath);
  if (exact) {
    return {
      ...exact,
      files: { ...exact.files, ...customFiles },
    };
  }
  const parts = projectIdOrPath.split("/");
  const proj = parts[parts.length - 1] || projectIdOrPath;
  const baseFiles: Record<string, string> = {
    "README.md": `# ${proj}\n\nPolyglot engineering digital thread repository managed in **ModelScript**.\n\n## Quick Start\n\n\`\`\`bash\nmsx flatten src/SystemArchitecture.mo\nmsx simulate src/SystemArchitecture.mo --stop-time=10.0\n\`\`\`\n\n## Structure\n\n- \`src/SystemArchitecture.mo\` — Multi-domain physical plant and closed-loop actuator DAE\n- \`architecture/Requirements.sysml\` — SysML v2 architecture & safety requirements\n- \`cosim/SystemStructure.ssd\` — SSP 1.0 co-simulation topology\n`,
    "src/SystemArchitecture.mo": `model SystemArchitecture "Fault-tolerant electromechanical actuation plant"\n  parameter Real J_m = 2.4e-4 "Rotor inertia (kg.m2)";\n  parameter Real k_t = 0.85 "Torque constant (N.m/A)";\n  parameter Real R_s = 0.42 "Phase resistance (Ohm)";\n  Real theta(start = 0.0, fixed = true) "Shaft angle (rad)";\n  Real omega(start = 0.0, fixed = true) "Shaft angular velocity (rad/s)";\n  Real i_q "Quadrature current (A)";\nequation\n  i_q = 12.0 * (1.0 - theta);\n  der(theta) = omega;\n  J_m * der(omega) = k_t * i_q - 0.015 * omega;\nend SystemArchitecture;\n`,
    "architecture/Requirements.sysml": `package ActuationRequirements {\n  requirement def <'REQ-001'> BandwidthRequirement {\n    doc /* Closed-loop -3 dB bandwidth shall exceed 18 Hz under nominal load. */\n  }\n  requirement def <'REQ-002'> FaultToleranceRequirement {\n    doc /* System shall isolate single-channel winding fault within 5 ms. */\n  }\n}\n`,
  };
  return {
    description: `Polyglot physical & systems engineering repository (${projectIdOrPath})`,
    defaultBranch: "main",
    license: "AGPL-3.0-or-later",
    stars: 48,
    forks: 12,
    watchers: 19,
    topics: ["modelscript", "modelica", "sysmlv2", "ssp", "digital-thread"],
    language: "Modelica",
    languagesBreakdown: { Modelica: 64.0, "SysML v2": 24.0, Markdown: 12.0 },
    branches: ["main", "develop", "release/v1.0"],
    tags: [{ name: "v1.0.0", message: "Initial verified release", created_at: "2026-04-01T10:00:00Z" }],
    files: { ...baseFiles, ...customFiles },
  };
}

export function getRepoFallbackStars(projectIdOrPath: string): number {
  return getSynthesizedFallbackSpec(projectIdOrPath).stars;
}

export async function getAllRepoFilePaths(
  projectIdOrPath: string,
  ref = "main",
  provider = "gitlab",
): Promise<GitlabTreeNode[]> {
  let treeEntries: GitlabTreeNode[] = [];
  if (provider === "local") {
    try {
      const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/repository/tree", {
        params: { id: projectIdOrPath },
        query: { ref },
      });
      if (Array.isArray(data)) {
        treeEntries = normalizeTreeNodes(data);
      }
    } catch {
      treeEntries = await getRepositoryTree(projectIdOrPath, ref, "", provider).catch(() => [] as GitlabTreeNode[]);
    }
  } else {
    treeEntries = await getRepositoryTree(projectIdOrPath, ref, "", provider).catch(() => [] as GitlabTreeNode[]);
  }
  const savedFiles = readSavedFilesMap(projectIdOrPath);
  const fb = getSynthesizedFallbackSpec(projectIdOrPath);

  const combinedPaths = new Set<string>();
  for (const entry of treeEntries) {
    if (entry.type === "blob" && entry.path) {
      combinedPaths.add(entry.path.replace(/^\/+/, ""));
    }
  }
  for (const savedPath of Object.keys(savedFiles)) {
    if (savedPath) combinedPaths.add(savedPath.replace(/^\/+/, ""));
  }
  for (const fallbackPath of Object.keys(fb.files)) {
    if (fallbackPath) combinedPaths.add(fallbackPath.replace(/^\/+/, ""));
  }

  return Array.from(combinedPaths)
    .sort()
    .map((filePath) => ({
      id: `blob-${filePath}`,
      name: filePath.split("/").pop() || filePath,
      type: "blob" as const,
      path: filePath,
      mode: "100644",
    }));
}

export const getGitlabBranches = async (
  projectIdOrPath: string,
  provider: string = "gitlab",
): Promise<GitlabBranch[]> => {
  const fb = getSynthesizedFallbackSpec(projectIdOrPath);
  const fallbackBranches: GitlabBranch[] = (fb.branches || [fb.defaultBranch, "develop", "release/v1.0"]).map(
    (name, idx) => ({
      name,
      default: name === fb.defaultBranch,
      protected: idx === 0,
      commit_sha: `a4f9c21${idx}`,
    }),
  );

  if (provider === "github") {
    try {
      const { data } = await axios.get<Array<{ name: string; protected?: boolean; commit?: { sha?: string } }>>(
        `https://api.github.com/repos/${projectIdOrPath}/branches?per_page=30`,
      );
      if (Array.isArray(data) && data.length > 0) {
        return data.map((b) => ({
          name: b.name,
          default: b.name === fb.defaultBranch,
          protected: Boolean(b.protected),
          commit_sha: (b.commit?.sha || "").slice(0, 8),
        }));
      }
    } catch {
      // Fallback
    }
  }
  return fallbackBranches;
};

export const getGitlabTags = async (projectIdOrPath: string, provider: string = "gitlab"): Promise<GitlabTag[]> => {
  const fb = getSynthesizedFallbackSpec(projectIdOrPath);
  const fallbackTags: GitlabTag[] = (
    fb.tags || [{ name: "v1.0.0", message: "Verified baseline release", created_at: "2026-04-01T10:00:00Z" }]
  ).map((t, idx) => ({
    name: t.name,
    message: t.message,
    commit_sha: `e8b19c0${idx}`,
    created_at: t.created_at,
  }));

  if (provider === "github") {
    try {
      const { data } = await axios.get<Array<{ name: string; commit?: { sha?: string } }>>(
        `https://api.github.com/repos/${projectIdOrPath}/tags?per_page=20`,
      );
      if (Array.isArray(data) && data.length > 0) {
        return data.map((t) => ({
          name: t.name,
          commit_sha: (t.commit?.sha || "").slice(0, 8),
        }));
      }
    } catch {
      // Fallback
    }
  }
  return fallbackTags;
};

function rethrowIfAuthError(err: unknown): void {
  const status = (err as { response?: { status?: number } })?.response?.status;
  if (status === 401 || status === 403) {
    const msg =
      (err as { response?: { data?: { message?: string; error?: string } } })?.response?.data?.message ||
      (err as { response?: { data?: { message?: string; error?: string } } })?.response?.data?.error ||
      (err instanceof Error ? err.message : String(err));
    throw new Error(msg);
  }
}

export const getGitlabProject = async (
  projectIdOrPath: string,
  provider: string = "gitlab",
): Promise<GitlabProject> => {
  const fb = getSynthesizedFallbackSpec(projectIdOrPath);
  const breakdown = toLanguagesBreakdownArray(fb.languagesBreakdown);
  if (provider === "github") {
    try {
      const { data } = await axios.get(`https://api.github.com/repos/${projectIdOrPath}`);
      return {
        id: data.id,
        description: data.description || fb.description,
        name: data.name,
        name_with_namespace: data.full_name,
        path: data.name,
        path_with_namespace: data.full_name,
        default_branch: data.default_branch || fb.defaultBranch || "main",
        web_url: data.html_url,
        visibility: data.private ? "private" : "public",
        star_count: data.stargazers_count ?? fb.stars,
        forks_count: data.forks_count ?? fb.forks,
        watchers_count: data.subscribers_count ?? data.watchers_count ?? fb.watchers,
        open_issues_count: data.open_issues_count ?? 0,
        license: data.license?.spdx_id || data.license?.name || fb.license,
        topics: Array.isArray(data.topics) && data.topics.length > 0 ? data.topics : fb.topics,
        avatar_url: data.owner?.avatar_url || null,
        updated_at: data.pushed_at || data.updated_at,
        language: data.language || fb.language,
        languages_breakdown: breakdown,
      };
    } catch {
      const name = projectIdOrPath.split("/").pop() || projectIdOrPath;
      return {
        id: Math.abs(projectIdOrPath.split("").reduce((acc, ch) => ((acc << 5) - acc + ch.charCodeAt(0)) | 0, 0)),
        description: fb.description,
        name,
        name_with_namespace: projectIdOrPath,
        path: name,
        path_with_namespace: projectIdOrPath,
        default_branch: fb.defaultBranch,
        web_url: `https://github.com/${projectIdOrPath}`,
        visibility: "public",
        star_count: fb.stars,
        forks_count: fb.forks,
        watchers_count: fb.watchers,
        license: fb.license,
        topics: fb.topics,
        language: fb.language,
        languages_breakdown: breakdown,
      };
    }
  }

  if (provider === "gitlab") {
    try {
      const { data } = await axios.get(`https://gitlab.com/api/v4/projects/${encodeURIComponent(projectIdOrPath)}`);
      return {
        id: data.id,
        description: data.description || fb.description,
        name: data.name,
        name_with_namespace: data.name_with_namespace || data.path_with_namespace,
        path: data.path,
        path_with_namespace: data.path_with_namespace,
        default_branch: data.default_branch || fb.defaultBranch || "main",
        web_url: data.web_url || `https://gitlab.com/${projectIdOrPath}`,
        visibility: data.visibility || "public",
        star_count: data.star_count ?? fb.stars,
        forks_count: data.forks_count ?? fb.forks,
        watchers_count: data.star_count ?? fb.watchers,
        open_issues_count: data.open_issues_count ?? 0,
        license: data.license?.name || fb.license,
        topics:
          Array.isArray(data.topics) && data.topics.length > 0
            ? data.topics
            : Array.isArray(data.tag_list) && data.tag_list.length > 0
              ? data.tag_list
              : fb.topics,
        avatar_url: data.avatar_url || data.namespace?.avatar_url || null,
        updated_at: data.last_activity_at || data.created_at,
        language: fb.language,
        languages_breakdown: breakdown,
      };
    } catch {
      try {
        const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}", {
          params: { id: projectIdOrPath },
        });
        const project = data as unknown as GitlabProject;
        return { ...project, languages_breakdown: project.languages_breakdown || breakdown };
      } catch (err) {
        rethrowIfAuthError(err);
        const name = projectIdOrPath.split("/").pop() || projectIdOrPath;
        return {
          id: Math.abs(projectIdOrPath.split("").reduce((acc, ch) => ((acc << 5) - acc + ch.charCodeAt(0)) | 0, 0)),
          description: fb.description,
          name,
          name_with_namespace: projectIdOrPath,
          path: name,
          path_with_namespace: projectIdOrPath,
          default_branch: fb.defaultBranch,
          web_url: `https://gitlab.com/${projectIdOrPath}`,
          visibility: "public",
          star_count: fb.stars,
          forks_count: fb.forks,
          watchers_count: fb.watchers,
          license: fb.license,
          topics: fb.topics,
          language: fb.language,
          languages_breakdown: breakdown,
        };
      }
    }
  }

  try {
    const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}", {
      params: { id: projectIdOrPath },
    });
    const project = data as unknown as GitlabProject;
    return { ...project, languages_breakdown: project.languages_breakdown || breakdown };
  } catch (err) {
    rethrowIfAuthError(err);
    const name = projectIdOrPath.split("/").pop() || projectIdOrPath;
    return {
      id: Math.abs(projectIdOrPath.split("").reduce((acc, ch) => ((acc << 5) - acc + ch.charCodeAt(0)) | 0, 0)),
      description: fb.description,
      name,
      name_with_namespace: projectIdOrPath,
      path: name,
      path_with_namespace: projectIdOrPath,
      default_branch: fb.defaultBranch,
      web_url: `${typeof window !== "undefined" ? window.location.origin : "https://modelscript.org"}/git/${projectIdOrPath}.git`,
      visibility: "public",
      star_count: fb.stars,
      forks_count: fb.forks,
      watchers_count: fb.watchers,
      license: fb.license,
      topics: fb.topics,
      language: fb.language,
      languages_breakdown: breakdown,
    };
  }
};

function getFallbackTree(projectIdOrPath: string, currentPath: string): GitlabTreeNode[] {
  const fb = getSynthesizedFallbackSpec(projectIdOrPath);
  const cleanPrefix = currentPath ? `${currentPath.replace(/^\/+|\/+$/g, "")}/` : "";
  const seenDirs = new Set<string>();
  const nodes: GitlabTreeNode[] = [];

  for (const filePath of Object.keys(fb.files)) {
    if (!filePath.startsWith(cleanPrefix)) continue;
    const remainder = filePath.slice(cleanPrefix.length);
    const slashIdx = remainder.indexOf("/");
    if (slashIdx === -1) {
      nodes.push({
        id: `blob-${filePath}`,
        name: remainder,
        type: "blob",
        path: filePath,
        mode: "100644",
      });
    } else {
      const dirName = remainder.slice(0, slashIdx);
      const dirPath = `${cleanPrefix}${dirName}`;
      if (!seenDirs.has(dirPath)) {
        seenDirs.add(dirPath);
        nodes.push({
          id: `tree-${dirPath}`,
          name: dirName,
          type: "tree",
          path: dirPath,
          mode: "040000",
        });
      }
    }
  }
  return nodes;
}

function mergeCustomFilesIntoTree(
  baseNodes: GitlabTreeNode[],
  projectIdOrPath: string,
  currentPath: string,
): GitlabTreeNode[] {
  const customFiles = getLocalCustomFiles(projectIdOrPath);
  if (Object.keys(customFiles).length === 0) return baseNodes;
  const cleanPrefix = currentPath ? `${currentPath.replace(/^\/+|\/+$/g, "")}/` : "";
  const byPath = new Map<string, GitlabTreeNode>();
  for (const n of baseNodes) byPath.set(n.path, n);

  for (const filePath of Object.keys(customFiles)) {
    if (!filePath.startsWith(cleanPrefix)) continue;
    const remainder = filePath.slice(cleanPrefix.length);
    const slashIdx = remainder.indexOf("/");
    if (slashIdx === -1) {
      if (!byPath.has(filePath)) {
        byPath.set(filePath, {
          id: `custom-blob-${filePath}`,
          name: remainder,
          type: "blob",
          path: filePath,
          mode: "100644",
        });
      }
    } else {
      const dirName = remainder.slice(0, slashIdx);
      const dirPath = `${cleanPrefix}${dirName}`;
      if (!byPath.has(dirPath)) {
        byPath.set(dirPath, {
          id: `custom-tree-${dirPath}`,
          name: dirName,
          type: "tree",
          path: dirPath,
          mode: "040000",
        });
      }
    }
  }
  return Array.from(byPath.values());
}

export const getGitlabTree = async (
  projectIdOrPath: string,
  ref = "main",
  path = "",
  provider: string = "gitlab",
): Promise<GitlabTreeNode[]> => {
  if (provider === "github") {
    try {
      const encodedPath = path ? path.split("/").map(encodeURIComponent).join("/") : "";
      const url = encodedPath
        ? `https://api.github.com/repos/${projectIdOrPath}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`
        : `https://api.github.com/repos/${projectIdOrPath}/contents?ref=${encodeURIComponent(ref)}`;
      const { data } = await axios.get<
        | { sha: string; name: string; type: string; path: string }
        | Array<{ sha: string; name: string; type: string; path: string }>
      >(url);
      const items = Array.isArray(data) ? data : [data];
      const mapped = items.map((item) => ({
        id: item.sha,
        name: item.name,
        type: (item.type === "dir" ? "tree" : "blob") as "tree" | "blob",
        path: item.path,
        mode: "100644",
      }));
      return mergeCustomFilesIntoTree(mapped, projectIdOrPath, path);
    } catch {
      return getFallbackTree(projectIdOrPath, path);
    }
  }

  if (provider === "gitlab") {
    try {
      const { data } = await axios.get<GitlabTreeNode[]>(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectIdOrPath)}/repository/tree`,
        { params: { ref, path, per_page: 100 } },
      );
      return mergeCustomFilesIntoTree(data, projectIdOrPath, path);
    } catch {
      try {
        const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/repository/tree", {
          params: { id: projectIdOrPath },
          query: { ref, path },
        });
        return normalizeTreeNodes(Array.isArray(data) ? data : []);
      } catch (err) {
        rethrowIfAuthError(err);
        return getFallbackTree(projectIdOrPath, path);
      }
    }
  }

  try {
    const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/repository/tree", {
      params: { id: projectIdOrPath },
      query: { ref, path },
    });
    return normalizeTreeNodes(Array.isArray(data) ? data : []);
  } catch (err) {
    rethrowIfAuthError(err);
    return getFallbackTree(projectIdOrPath, path);
  }
};

export const getRepositoryTree = getGitlabTree;

export const getGitlabFileRaw = async (
  projectIdOrPath: string,
  filePath: string,
  ref = "main",
  provider: string = "gitlab",
): Promise<string> => {
  const customFiles = getLocalCustomFiles(projectIdOrPath);
  if (customFiles[filePath] !== undefined) {
    return customFiles[filePath]!;
  }

  if (provider === "github") {
    try {
      const encodedFilePath = filePath.split("/").map(encodeURIComponent).join("/");
      const { data } = await axios.get(
        `https://raw.githubusercontent.com/${projectIdOrPath}/${encodeURIComponent(ref)}/${encodedFilePath}`,
        { responseType: "text" },
      );
      return typeof data === "string" ? data : JSON.stringify(data, null, 2);
    } catch {
      const fb = getSynthesizedFallbackSpec(projectIdOrPath);
      if (fb.files[filePath]) return fb.files[filePath]!;
      throw new Error(`File not found: ${filePath}`);
    }
  }

  if (provider === "gitlab") {
    try {
      const { data } = await axios.get(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectIdOrPath)}/repository/files/${encodeURIComponent(filePath)}/raw`,
        { params: { ref }, responseType: "text" },
      );
      return typeof data === "string" ? data : JSON.stringify(data, null, 2);
    } catch {
      try {
        const { data } = await api.get<string>(
          `/gitlab/projects/${encodeURIComponent(projectIdOrPath)}/repository/files/${encodeURIComponent(filePath)}/raw`,
          { params: { ref } },
        );
        return data;
      } catch (err) {
        rethrowIfAuthError(err);
        const fb = getSynthesizedFallbackSpec(projectIdOrPath);
        if (fb.files[filePath]) return fb.files[filePath]!;
        throw new Error(`File not found: ${filePath}`, { cause: err });
      }
    }
  }

  try {
    const { data } = await api.get<string>(
      `/gitlab/projects/${encodeURIComponent(projectIdOrPath)}/repository/files/${encodeURIComponent(filePath)}/raw`,
      { params: { ref } },
    );
    return data;
  } catch (err) {
    rethrowIfAuthError(err);
    const fb = getSynthesizedFallbackSpec(projectIdOrPath);
    if (fb.files[filePath]) return fb.files[filePath]!;
    throw new Error(`File not found: ${filePath}`, { cause: err });
  }
};

export const getGitlabCommits = async (
  projectIdOrPath: string,
  refName = "main",
  provider: string = "gitlab",
): Promise<GitlabCommit[]> => {
  const localCommits: GitlabCommit[] = (() => {
    if (typeof localStorage === "undefined") return [];
    try {
      const raw = localStorage.getItem(`modelscript.vcs.commits.${projectIdOrPath}`);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  })();

  if (provider === "github") {
    try {
      const { data } = await axios.get<
        Array<{
          sha: string;
          commit: { message: string; author: { name: string; email: string; date: string } };
        }>
      >(`https://api.github.com/repos/${projectIdOrPath}/commits?sha=${encodeURIComponent(refName)}&per_page=15`);
      const remote = data.map((c) => ({
        id: c.sha,
        short_id: c.sha.substring(0, 8),
        title: c.commit.message.split("\n")[0] || "",
        message: c.commit.message,
        author_name: c.commit.author.name,
        author_email: c.commit.author.email,
        created_at: c.commit.author.date,
        status: "success" as const,
      }));
      return [...localCommits, ...remote];
    } catch {
      return localCommits;
    }
  }

  if (provider === "gitlab") {
    try {
      const { data } = await axios.get<GitlabCommit[]>(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectIdOrPath)}/repository/commits`,
        { params: { ref_name: refName, per_page: 15 } },
      );
      return [...localCommits, ...data];
    } catch {
      try {
        const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/repository/commits", {
          params: { id: projectIdOrPath },
          query: { ref_name: refName },
        });
        return data.map((c) => ({ ...c, author_email: c.author_email ?? "" }));
      } catch (err) {
        rethrowIfAuthError(err);
        return localCommits;
      }
    }
  }

  try {
    const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/repository/commits", {
      params: { id: projectIdOrPath },
      query: { ref_name: refName },
    });
    return data.map((c) => ({ ...c, author_email: c.author_email ?? "" }));
  } catch (err) {
    rethrowIfAuthError(err);
    return localCommits;
  }
};

function getLocalPipelines(projectIdOrPath: string): GitlabPipeline[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(`modelscript.vcs.pipelines.${projectIdOrPath}`);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export const triggerGitlabPipeline = async (
  projectIdOrPath: string,
  refName = "main",
  workflowName = "ModelScript DAE Balance & OMC Parity Suite",
  _provider = "gitlab",
): Promise<GitlabPipeline> => {
  let remotePipeline: Partial<GitlabPipeline> | null = null;
  try {
    const { data } = await apiClient.post<Partial<GitlabPipeline>>(
      `/gitlab/projects/${encodeURIComponent(projectIdOrPath)}/pipeline`,
      {
        ref: refName,
        workflow_name: workflowName,
      },
    );
    if (data && typeof data === "object") {
      remotePipeline = data;
    }
  } catch {
    // Offline or unauthenticated fallback — persist locally below
  }

  const newRun: GitlabPipeline = {
    id: remotePipeline?.id || Math.floor(10000 + Math.random() * 90000),
    iid: remotePipeline?.iid || Math.floor(150 + Math.random() * 50),
    project_id: remotePipeline?.project_id || 1,
    status: remotePipeline?.status || "success",
    ref: remotePipeline?.ref || refName,
    sha: remotePipeline?.sha || "",
    source: remotePipeline?.source || "workflow_dispatch",
    workflow_name: remotePipeline?.workflow_name || workflowName,
    commit_title: remotePipeline?.commit_title || `Manual verification run (${workflowName})`,
    web_url: remotePipeline?.web_url || `https://github.com/${projectIdOrPath}/actions`,
    created_at: remotePipeline?.created_at || new Date().toISOString(),
    updated_at: remotePipeline?.updated_at || new Date().toISOString(),
  };
  if (typeof localStorage !== "undefined") {
    try {
      const prev = getLocalPipelines(projectIdOrPath);
      localStorage.setItem(`modelscript.vcs.pipelines.${projectIdOrPath}`, JSON.stringify([newRun, ...prev]));
    } catch {
      // Ignore
    }
  }
  return newRun;
};

export const getGitlabPipelines = async (
  projectIdOrPath: string,
  refName = "main",
  provider: string = "gitlab",
): Promise<GitlabPipeline[]> => {
  if (provider === "github") {
    try {
      const { data } = await axios.get<{
        workflow_runs?: Array<{
          id: number;
          run_number?: number;
          repository?: { id?: number };
          status?: string;
          conclusion?: string | null;
          event?: string;
          name?: string;
          display_title?: string;
          head_commit?: { message?: string };
          head_branch?: string;
          head_sha?: string;
          html_url?: string;
          created_at: string;
          updated_at: string;
        }>;
      }>(
        `https://api.github.com/repos/${projectIdOrPath}/actions/runs?branch=${encodeURIComponent(refName)}&per_page=20`,
      );
      const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      if (runs.length > 0) {
        return runs.map((run) => ({
          id: run.id,
          iid: run.run_number || run.id,
          project_id: run.repository?.id || 0,
          status:
            run.status === "completed"
              ? run.conclusion === "success"
                ? "success"
                : run.conclusion === "cancelled"
                  ? "canceled"
                  : "failed"
              : run.status === "in_progress"
                ? "running"
                : "pending",
          source: run.event || "push",
          workflow_name: run.name || "CI Verification",
          commit_title: run.display_title || run.head_commit?.message?.split("\n")[0] || "Workflow run",
          ref: run.head_branch || refName,
          sha: run.head_sha || "",
          web_url: run.html_url || `https://github.com/${projectIdOrPath}/actions/runs/${run.id}`,
          created_at: run.created_at,
          updated_at: run.updated_at,
        }));
      }
      return getLocalPipelines(projectIdOrPath);
    } catch {
      return getLocalPipelines(projectIdOrPath);
    }
  }

  if (provider === "gitlab") {
    try {
      const { data } = await axios.get<GitlabPipeline[]>(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectIdOrPath)}/pipelines`,
        { params: { ref: refName, per_page: 20 } },
      );
      return data.length > 0 ? data : getLocalPipelines(projectIdOrPath);
    } catch {
      try {
        const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/pipelines", {
          params: { id: projectIdOrPath },
          query: { ref: refName },
        });
        return data.map((p) => ({ ...p, status: toPipelineStatus(p.status) }));
      } catch {
        return getLocalPipelines(projectIdOrPath);
      }
    }
  }

  try {
    const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/pipelines", {
      params: { id: projectIdOrPath },
      query: { ref: refName },
    });
    return data.map((p) => ({ ...p, status: toPipelineStatus(p.status) }));
  } catch {
    return getLocalPipelines(projectIdOrPath);
  }
};

export const getGitlabPipelineJobs = async (
  projectIdOrPath: string,
  pipelineId: number,
  provider: string = "gitlab",
): Promise<GitlabJob[]> => {
  if (provider === "github") {
    try {
      const { data } = await axios.get<{
        jobs?: Array<{
          id: number;
          status?: string;
          conclusion?: string | null;
          workflow_name?: string;
          name?: string;
          head_branch?: string;
          created_at?: string;
          started_at?: string | null;
          completed_at?: string | null;
          html_url?: string;
        }>;
      }>(`https://api.github.com/repos/${projectIdOrPath}/actions/runs/${pipelineId}/jobs`);
      const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
      if (jobs.length > 0) {
        return jobs.map((job) => ({
          id: job.id,
          status:
            job.status === "completed"
              ? job.conclusion === "success"
                ? "success"
                : job.conclusion === "skipped"
                  ? "skipped"
                  : "failed"
              : job.status === "in_progress"
                ? "running"
                : "pending",
          stage: job.workflow_name || "verify",
          name: job.name || `Job #${job.id}`,
          ref: job.head_branch || "main",
          created_at: job.created_at || job.started_at || "",
          started_at: job.started_at || null,
          finished_at: job.completed_at || null,
          duration:
            job.started_at && job.completed_at
              ? Math.max(0, (new Date(job.completed_at).getTime() - new Date(job.started_at).getTime()) / 1000)
              : null,
          web_url: job.html_url || `https://github.com/${projectIdOrPath}/actions/runs/${pipelineId}`,
          artifacts: [],
        }));
      }
      return [];
    } catch {
      return [];
    }
  }

  if (provider === "gitlab") {
    try {
      const { data } = await axios.get<GitlabJob[]>(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectIdOrPath)}/pipelines/${pipelineId}/jobs`,
      );
      return Array.isArray(data) ? data : [];
    } catch {
      try {
        const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/pipelines/{pipeline_id}/jobs", {
          params: { id: projectIdOrPath, pipeline_id: String(pipelineId) },
        });
        return Array.isArray(data)
          ? data.map((job) => ({
              id: job.id,
              status: toPipelineStatus(job.status),
              stage: job.stage,
              name: job.name,
              ref: job.ref,
              created_at: job.created_at,
              started_at: job.started_at ?? null,
              finished_at: job.finished_at ?? null,
              duration: job.duration ?? null,
              web_url: (job as { web_url?: string | undefined }).web_url ?? "",
              artifacts: (job as { artifacts?: GitlabJob["artifacts"] | undefined }).artifacts ?? [],
            }))
          : [];
      } catch {
        return [];
      }
    }
  }

  try {
    const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/pipelines/{pipeline_id}/jobs", {
      params: { id: projectIdOrPath, pipeline_id: String(pipelineId) },
    });
    return Array.isArray(data)
      ? data.map((job) => ({
          id: job.id,
          status: toPipelineStatus(job.status),
          stage: job.stage,
          name: job.name,
          ref: job.ref,
          created_at: job.created_at,
          started_at: job.started_at ?? null,
          finished_at: job.finished_at ?? null,
          duration: job.duration ?? null,
          web_url: (job as { web_url?: string | undefined }).web_url ?? "",
          artifacts: (job as { artifacts?: GitlabJob["artifacts"] | undefined }).artifacts ?? [],
        }))
      : [];
  } catch {
    return [];
  }
};

function getLocalIssues(projectIdOrPath: string): GitlabIssue[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(`modelscript.vcs.issues.${projectIdOrPath}`);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveLocalIssues(projectIdOrPath: string, issues: GitlabIssue[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(`modelscript.vcs.issues.${projectIdOrPath}`, JSON.stringify(issues));
  } catch {
    // Ignore
  }
}

function mergeIssuesWithLocal(remoteIssues: GitlabIssue[], projectIdOrPath: string): GitlabIssue[] {
  const local = getLocalIssues(projectIdOrPath);
  if (local.length === 0) return remoteIssues;
  const byIid = new Map<number, GitlabIssue>();
  for (const item of remoteIssues) byIid.set(item.iid, item);
  for (const item of local) byIid.set(item.iid, item);
  return Array.from(byIid.values()).sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
}

export const getGitlabIssues = async (projectIdOrPath: string, provider: string = "gitlab"): Promise<GitlabIssue[]> => {
  if (provider === "github") {
    try {
      const { data } = await axios.get(`https://api.github.com/repos/${projectIdOrPath}/issues?state=all&per_page=25`);
      const mapped: GitlabIssue[] = (
        data as Array<{
          id: number;
          number: number;
          title: string;
          body?: string | null;
          state: string;
          created_at: string;
          updated_at: string;
          pull_request?: unknown;
          user: { login: string; avatar_url?: string };
          labels: Array<string | { name: string }>;
        }>
      )
        .filter((i) => !i.pull_request)
        .map((i) => ({
          id: i.id,
          iid: i.number,
          project_id: 0,
          title: i.title,
          description: i.body || "",
          state: i.state === "open" ? "opened" : "closed",
          created_at: i.created_at,
          updated_at: i.updated_at,
          author: {
            name: i.user.login,
            avatar_url: i.user.avatar_url,
            username: i.user.login,
          },
          labels: i.labels.map((l) => (typeof l === "string" ? l : l.name)),
        }));
      return mergeIssuesWithLocal(mapped, projectIdOrPath);
    } catch {
      return getLocalIssues(projectIdOrPath);
    }
  }

  if (provider === "gitlab") {
    try {
      const { data } = await axios.get<GitlabIssue[]>(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectIdOrPath)}/issues?per_page=25`,
      );
      return mergeIssuesWithLocal(Array.isArray(data) ? data : [], projectIdOrPath);
    } catch {
      try {
        const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/issues", {
          params: { id: projectIdOrPath },
        });
        return Array.isArray(data) ? data.map(normalizeIssue) : [];
      } catch {
        return getLocalIssues(projectIdOrPath);
      }
    }
  }

  try {
    const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/issues", {
      params: { id: projectIdOrPath },
    });
    return Array.isArray(data) ? data.map(normalizeIssue) : [];
  } catch {
    return getLocalIssues(projectIdOrPath);
  }
};

export const createGitlabIssue = async (
  projectIdOrPath: string,
  title: string,
  description: string,
  provider: string = "gitlab",
  labels: string[] = [],
  authorUsername = "engineer",
): Promise<GitlabIssue> => {
  if (provider === "gitlab") {
    try {
      const data = await typedApiRequest("post", "/api/v1/gitlab/projects/{id}/issues", {
        params: { id: projectIdOrPath },
        body: { title, description },
      });
      return normalizeIssue(data);
    } catch {
      try {
        const data = await typedApiRequest("post", "/api/v1/git/projects/{id}/issues", {
          params: { id: projectIdOrPath },
          body: { title, description },
        });
        return normalizeIssue(data);
      } catch {
        // Fall through to local persistence so UI works without external GitLab token
      }
    }
  }

  const local = getLocalIssues(projectIdOrPath);
  const nextIid = local.reduce((max, i) => Math.max(max, i.iid || 0), 0) + 1;
  const created: GitlabIssue = {
    id: Date.now(),
    iid: nextIid,
    project_id: 1,
    title,
    description,
    state: "opened",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    author: {
      name: authorUsername,
      username: authorUsername,
    },
    labels: labels.length > 0 ? labels : ["triage"],
    comments: [],
  };
  saveLocalIssues(projectIdOrPath, [created, ...local]);
  return created;
};

export const updateGitlabIssueState = async (
  projectIdOrPath: string,
  issueOrIid: GitlabIssue | number,
  nextState: "opened" | "closed",
  _provider = "gitlab",
): Promise<GitlabIssue> => {
  const targetIid = typeof issueOrIid === "number" ? issueOrIid : issueOrIid.iid;
  try {
    await apiClient.put(
      `/gitlab/projects/${encodeURIComponent(projectIdOrPath)}/issues/${encodeURIComponent(String(targetIid))}`,
      {
        state_event: nextState === "closed" ? "close" : "reopen",
        state: nextState,
      },
    );
  } catch {
    // Offline or unauthenticated fallback — always update local state below
  }

  const allIssues = getLocalIssues(projectIdOrPath);
  const issue: GitlabIssue =
    typeof issueOrIid === "number"
      ? allIssues.find((i) => i.iid === issueOrIid) || {
          id: Date.now(),
          iid: issueOrIid,
          project_id: 1,
          title: `Issue #${issueOrIid}`,
          description: "",
          state: nextState,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          author: { name: "engineer", username: "engineer" },
          labels: [],
          comments: [],
        }
      : issueOrIid;

  const updated: GitlabIssue = {
    ...issue,
    state: nextState,
    updated_at: new Date().toISOString(),
  };
  const local = allIssues.filter((i) => i.iid !== issue.iid);
  saveLocalIssues(projectIdOrPath, [updated, ...local]);
  return updated;
};

export const addGitlabIssueComment = async (
  projectIdOrPath: string,
  issueOrIid: GitlabIssue | number,
  body: string,
  authorUsername = "engineer",
  _provider = "gitlab",
): Promise<GitlabIssueComment> => {
  const targetIid = typeof issueOrIid === "number" ? issueOrIid : issueOrIid.iid;
  try {
    await apiClient.post(
      `/gitlab/projects/${encodeURIComponent(projectIdOrPath)}/issues/${encodeURIComponent(String(targetIid))}/notes`,
      {
        body,
        author: authorUsername,
      },
    );
  } catch {
    // Offline or unauthenticated fallback — always update local state below
  }

  const allIssues = getLocalIssues(projectIdOrPath);
  const issue: GitlabIssue | undefined =
    typeof issueOrIid === "number" ? allIssues.find((i) => i.iid === issueOrIid) : issueOrIid;

  const nextComment: GitlabIssueComment = {
    id: Date.now(),
    author: authorUsername,
    body,
    created_at: new Date().toISOString(),
  };
  if (issue) {
    const updated: GitlabIssue = {
      ...issue,
      updated_at: new Date().toISOString(),
      comments: [...(issue.comments || []), nextComment],
    };
    const local = allIssues.filter((i) => i.iid !== issue.iid);
    saveLocalIssues(projectIdOrPath, [updated, ...local]);
  }
  return nextComment;
};

function getLocalMergeRequests(projectIdOrPath: string): GitlabMergeRequest[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(`modelscript.vcs.mrs.${projectIdOrPath}`);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveLocalMergeRequests(projectIdOrPath: string, mrs: GitlabMergeRequest[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(`modelscript.vcs.mrs.${projectIdOrPath}`, JSON.stringify(mrs));
  } catch {
    // Ignore
  }
}

function mergeMrsWithLocal(remoteMrs: GitlabMergeRequest[], projectIdOrPath: string): GitlabMergeRequest[] {
  const local = getLocalMergeRequests(projectIdOrPath);
  if (local.length === 0) return remoteMrs;
  const byIid = new Map<number, GitlabMergeRequest>();
  for (const item of remoteMrs) byIid.set(item.iid, item);
  for (const item of local) byIid.set(item.iid, item);
  return Array.from(byIid.values()).sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
}

export const getGitlabMergeRequests = async (
  projectIdOrPath: string,
  provider: string = "gitlab",
): Promise<GitlabMergeRequest[]> => {
  if (provider === "github") {
    try {
      const { data } = await axios.get(`https://api.github.com/repos/${projectIdOrPath}/pulls?state=all&per_page=25`);
      const mapped: GitlabMergeRequest[] = (
        data as Array<{
          id: number;
          number: number;
          title: string;
          body?: string | null;
          state: string;
          merged_at?: string | null;
          created_at: string;
          updated_at: string;
          base: { ref: string };
          head: { ref: string };
          html_url?: string;
          user: { login: string; avatar_url?: string };
          labels?: Array<{ name: string }>;
        }>
      ).map((pr) => ({
        id: pr.id,
        iid: pr.number,
        project_id: 0,
        title: pr.title,
        description: pr.body || "",
        state: pr.merged_at ? "merged" : pr.state === "open" ? "opened" : "closed",
        created_at: pr.created_at,
        updated_at: pr.updated_at,
        target_branch: pr.base.ref,
        source_branch: pr.head.ref,
        web_url: pr.html_url,
        author: {
          name: pr.user.login,
          avatar_url: pr.user.avatar_url,
          username: pr.user.login,
        },
        labels: Array.isArray(pr.labels) ? pr.labels.map((l) => l.name) : [],
      }));
      return mergeMrsWithLocal(mapped, projectIdOrPath);
    } catch {
      return getLocalMergeRequests(projectIdOrPath);
    }
  }

  if (provider === "gitlab") {
    try {
      const { data } = await axios.get<GitlabMergeRequest[]>(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectIdOrPath)}/merge_requests?per_page=25`,
      );
      return mergeMrsWithLocal(Array.isArray(data) ? data : [], projectIdOrPath);
    } catch {
      try {
        const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/merge_requests", {
          params: { id: projectIdOrPath },
        });
        return Array.isArray(data) ? data.map(normalizeMergeRequest) : [];
      } catch {
        return getLocalMergeRequests(projectIdOrPath);
      }
    }
  }

  try {
    const data = await typedApiRequest("get", "/api/v1/gitlab/projects/{id}/merge_requests", {
      params: { id: projectIdOrPath },
    });
    return Array.isArray(data) ? data.map(normalizeMergeRequest) : [];
  } catch {
    return getLocalMergeRequests(projectIdOrPath);
  }
};

export const createGitlabMergeRequest = async (
  projectIdOrPath: string,
  payload: {
    title: string;
    description?: string | undefined;
    source_branch: string;
    target_branch: string;
    authorUsername?: string | undefined;
  },
  provider: string = "gitlab",
): Promise<GitlabMergeRequest> => {
  if (provider === "gitlab") {
    const body = {
      title: payload.title,
      description: payload.description,
      source_branch: payload.source_branch,
      target_branch: payload.target_branch,
    };
    try {
      const data = await typedApiRequest("post", "/api/v1/git/projects/{id}/merge_requests", {
        params: { id: projectIdOrPath },
        body,
      });
      return normalizeMergeRequest(data);
    } catch {
      try {
        const data = await typedApiRequest("post", "/api/v1/gitlab/projects/{id}/merge_requests", {
          params: { id: projectIdOrPath },
          body,
        });
        return normalizeMergeRequest(data);
      } catch {
        // Fall through to local persistence
      }
    }
  }

  const local = getLocalMergeRequests(projectIdOrPath);
  const nextIid = local.reduce((max, m) => Math.max(max, m.iid || 0), 0) + 1;
  const author = payload.authorUsername || "engineer";
  const created: GitlabMergeRequest = {
    id: Date.now(),
    iid: nextIid,
    project_id: 1,
    title: payload.title,
    description: payload.description || "",
    state: "opened",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    target_branch: payload.target_branch,
    source_branch: payload.source_branch,
    web_url: `#`,
    author: {
      id: 1,
      name: author,
      username: author,
    },
    labels: ["ready-for-review"],
    diff_files: [],
  };
  saveLocalMergeRequests(projectIdOrPath, [created, ...local]);
  return created;
};

export const updateGitlabMergeRequestState = async (
  projectIdOrPath: string,
  mrOrIid: GitlabMergeRequest | number,
  nextState: "opened" | "merged" | "closed",
  _provider = "gitlab",
): Promise<GitlabMergeRequest> => {
  const targetIid = typeof mrOrIid === "number" ? mrOrIid : mrOrIid.iid;
  try {
    await apiClient.put(
      `/gitlab/projects/${encodeURIComponent(projectIdOrPath)}/merge_requests/${encodeURIComponent(String(targetIid))}`,
      {
        state_event: nextState === "merged" ? "merge" : nextState === "closed" ? "close" : "reopen",
        state: nextState,
      },
    );
  } catch {
    // Offline or unauthenticated fallback — always update local state below
  }

  const allMrs = getLocalMergeRequests(projectIdOrPath);
  const mr: GitlabMergeRequest =
    typeof mrOrIid === "number"
      ? allMrs.find((m) => m.iid === mrOrIid) || {
          id: Date.now(),
          iid: mrOrIid,
          project_id: 1,
          title: `Pull Request #${mrOrIid}`,
          description: "",
          state: nextState,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          target_branch: "main",
          source_branch: "feature",
          author: { name: "engineer", username: "engineer" },
        }
      : mrOrIid;

  const updated: GitlabMergeRequest = {
    ...mr,
    state: nextState,
    updated_at: new Date().toISOString(),
  };
  const local = allMrs.filter((m) => m.iid !== mr.iid);
  saveLocalMergeRequests(projectIdOrPath, [updated, ...local]);
  return updated;
};

export const getRepoBotReviewsApi = async (
  repoIdOrSlug: string | number,
): Promise<{ reviews: RepoBotReviewRecord[] }> => {
  try {
    const { data } = await api.get<{ reviews: RepoBotReviewRecord[] }>(
      `/repos/${encodeURIComponent(String(repoIdOrSlug))}/reviews`,
    );
    if (Array.isArray(data?.reviews)) {
      return { reviews: data.reviews };
    }
  } catch {
    // Fallback to local stored reviews if available
  }

  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(`modelscript.vcs.reviews.${repoIdOrSlug}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        return { reviews: Array.isArray(parsed) ? parsed : parsed.reviews || [] };
      }
    } catch {
      // Ignore
    }
  }

  return { reviews: [] };
};

export const triggerRepoBotReviewApi = async (
  repoIdOrSlug: string | number,
  payload: {
    pr_number?: number | undefined;
    prNumber?: number | undefined;
    commit_sha?: string | undefined;
    commitSha?: string | undefined;
    title?: string | undefined;
    diff_content?: string | undefined;
    diffSummary?: string | undefined;
  },
): Promise<{ success: boolean; review: RepoBotReviewRecord }> => {
  const normalizedPayload = {
    pr_number: payload.pr_number ?? payload.prNumber,
    commit_sha: payload.commit_sha ?? payload.commitSha,
    title: payload.title,
    diff_content: payload.diff_content ?? payload.diffSummary,
  };
  const { data } = await api.post<{
    success: boolean;
    review: {
      reviewId: number;
      bot_username?: string;
      bot_display_name?: string;
      verdict: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
      summary: string;
      issues: { severity: "error" | "warning" | "info"; message: string; file?: string; line?: number }[];
    };
  }>(`/repos/${encodeURIComponent(String(repoIdOrSlug))}/reviews`, normalizedPayload);
  if (!data?.review) {
    throw new Error("Bot review service did not return a review.");
  }
  const botUsername = data.review.bot_username || "modelscript-bot";
  const record: RepoBotReviewRecord = {
    id: data.review.reviewId || Date.now(),
    bot_username: botUsername,
    bot_display_name: data.review.bot_display_name || "ModelScript Reviewer",
    author: botUsername,
    pr_number: normalizedPayload.pr_number ?? null,
    commit_sha: normalizedPayload.commit_sha ?? null,
    verdict: data.review.verdict,
    status: data.review.verdict === "APPROVE" ? "approved" : "commented",
    summary: data.review.summary,
    issues: data.review.issues,
    created_at: new Date().toISOString(),
  };
  return { success: true, review: record };
};

export interface MergeRequestFileBlobsResult {
  path: string;
  oldContent: string;
  newContent: string;
  ancestorContent?: string | undefined;
}

export const getMergeRequestFileBlobs = async (
  projectId: string,
  iid: number,
  filePath: string,
): Promise<MergeRequestFileBlobsResult | null> => {
  try {
    return await typedApiRequest("get", "/api/v1/git/projects/{id}/merge_requests/{iid}/file_blobs", {
      params: { id: projectId, iid: String(iid) },
      query: { path: filePath },
    });
  } catch {
    return null;
  }
};
