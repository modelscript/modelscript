// SPDX-License-Identifier: AGPL-3.0-or-later

export interface FeatureFlagDefinition {
  key: string;
  name: string;
  description: string;
  defaultValue: boolean;
  category: "core" | "compute" | "financial" | "social" | "iot" | "developer" | "experimental" | "languages";
  maturity: "production" | "beta" | "alpha" | "internal";
  allowedRoles?: ("admin" | "beta_tester" | "user" | "guest")[] | undefined;
}

export interface PolyglotLanguageFlagSpec {
  id: string;
  name: string;
  ext: string;
  defaultValue: boolean;
  maturity: "production" | "beta" | "alpha";
}

export const POLYGLOT_LANGUAGE_SPECS: readonly PolyglotLanguageFlagSpec[] = [
  { id: "modelica", name: "Modelica 3.x", ext: ".mo", defaultValue: true, maturity: "production" },
  { id: "modelscript", name: "ModelScript (.msx)", ext: ".msx", defaultValue: false, maturity: "alpha" },
  { id: "sysml2", name: "SysML v2 / KerML", ext: ".sysml", defaultValue: true, maturity: "production" },
  { id: "step", name: "STEP (ISO 10303)", ext: ".step", defaultValue: true, maturity: "production" },
  { id: "owl2", name: "OWL2 Ontology", ext: ".owl", defaultValue: true, maturity: "production" },
  { id: "scad", name: "OpenSCAD (CSG)", ext: ".scad", defaultValue: true, maturity: "production" },
  { id: "pscad", name: "PSCAD (EMT)", ext: ".pscx", defaultValue: true, maturity: "production" },
  { id: "spice", name: "SPICE Circuit", ext: ".sp", defaultValue: true, maturity: "production" },
  { id: "fea", name: "FEA Deck (CalculiX/Abaqus)", ext: ".inp", defaultValue: false, maturity: "alpha" },
  { id: "cfd", name: "CFD Config (SU2)", ext: ".cfg", defaultValue: false, maturity: "alpha" },
  { id: "ssp", name: "SSP Architecture", ext: ".ssd", defaultValue: true, maturity: "production" },
  { id: "psse", name: "PSS/E Power Flow", ext: ".raw", defaultValue: true, maturity: "production" },
  { id: "gensys", name: "GENSYS Railway", ext: ".tsimf", defaultValue: true, maturity: "production" },
  { id: "simpack", name: "SIMPACK Multibody", ext: ".spck", defaultValue: true, maturity: "production" },
  { id: "verilog-a", name: "Verilog-A", ext: ".va", defaultValue: false, maturity: "alpha" },
  { id: "c", name: "C (Embedded)", ext: ".c", defaultValue: true, maturity: "production" },
  { id: "fortran", name: "Fortran 90", ext: ".f90", defaultValue: false, maturity: "alpha" },
  { id: "plcopen", name: "PLCopen ST (IEC 61131-3)", ext: ".st", defaultValue: false, maturity: "alpha" },
  { id: "autosar", name: "AUTOSAR ARXML", ext: ".arxml", defaultValue: false, maturity: "alpha" },
  { id: "simulink", name: "Simulink Model", ext: ".mdl", defaultValue: true, maturity: "production" },
  { id: "reqif", name: "ReqIF Requirements", ext: ".reqif", defaultValue: true, maturity: "production" },
  { id: "ccsds", name: "CCSDS Orbit Ephemeris", ext: ".oem", defaultValue: true, maturity: "production" },
  { id: "opendrive", name: "OpenDRIVE Road Network", ext: ".xodr", defaultValue: true, maturity: "production" },
  { id: "openscenario", name: "OpenSCENARIO", ext: ".xosc", defaultValue: true, maturity: "production" },
  { id: "urdf", name: "URDF Robotics", ext: ".urdf", defaultValue: true, maturity: "production" },
  { id: "adams", name: "ADAMS Multibody", ext: ".adm", defaultValue: true, maturity: "production" },
  { id: "sima", name: "SIMA Offshore Mooring", ext: ".sima", defaultValue: false, maturity: "alpha" },
  { id: "olga", name: "OLGA Multiphase Flow", ext: ".opi", defaultValue: true, maturity: "production" },
  { id: "lps", name: "LPS Pipeline", ext: ".lps", defaultValue: true, maturity: "production" },
  { id: "epanet", name: "EPANET Hydraulic", ext: ".inp", defaultValue: true, maturity: "production" },
  { id: "swmm", name: "SWMM Stormwater", ext: ".swmm", defaultValue: true, maturity: "production" },
  { id: "gtsuite", name: "GT-SUITE Powertrain", ext: ".gtm", defaultValue: true, maturity: "production" },
  { id: "easy5", name: "Easy5 Controls", ext: ".ez5", defaultValue: true, maturity: "production" },
  { id: "rocets", name: "ROCETS Rocket Propulsion", ext: ".roc", defaultValue: true, maturity: "production" },
  { id: "relap5", name: "RELAP5 Thermal-Hydraulics", ext: ".r5", defaultValue: true, maturity: "production" },
  { id: "energyplus", name: "EnergyPlus Building HVAC", ext: ".idf", defaultValue: true, maturity: "production" },
  { id: "aspen", name: "Aspen Process Flowsheet", ext: ".aspen", defaultValue: false, maturity: "alpha" },
  { id: "eclipse", name: "ECLIPSE Reservoir", ext: ".data", defaultValue: false, maturity: "alpha" },
  { id: "sbml", name: "SBML Systems Biology", ext: ".sbml", defaultValue: false, maturity: "alpha" },
  { id: "jsbsim", name: "JSBSim Flight Dynamics", ext: ".jsbsim", defaultValue: true, maturity: "production" },
  { id: "touchstone", name: "Touchstone RF S-Params", ext: ".s2p", defaultValue: true, maturity: "production" },
  { id: "ibis", name: "IBIS Signal Integrity", ext: ".ibs", defaultValue: true, maturity: "production" },
  { id: "opendss", name: "OpenDSS Distribution Grid", ext: ".dss", defaultValue: false, maturity: "alpha" },
  { id: "csv", name: "CSV Tabular Dataset", ext: ".csv", defaultValue: true, maturity: "production" },
  { id: "qif", name: "QIF 3.0 Metrology (ISO 23952)", ext: ".qif", defaultValue: true, maturity: "production" },
  { id: "oscal", name: "NIST OSCAL 1.1 Security", ext: ".oscal.json", defaultValue: false, maturity: "alpha" },
  { id: "automationml", name: "AutomationML (IEC 62714)", ext: ".aml", defaultValue: false, maturity: "alpha" },
];

export function getLanguageFeatureFlagKey(langId: string): string {
  const normalized = langId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
  return `lang_${normalized}`;
}

const GENERATED_LANGUAGE_FLAGS: Record<string, FeatureFlagDefinition> = Object.fromEntries(
  POLYGLOT_LANGUAGE_SPECS.map((spec) => {
    const key = getLanguageFeatureFlagKey(spec.id);
    return [
      key,
      {
        key,
        name: `Language: ${spec.name} (${spec.ext})`,
        description: `Enable or hide ${spec.name} (${spec.ext}) across modelscript, composer, IDE, and study template dialect pickers.`,
        defaultValue: spec.defaultValue,
        category: "languages",
        maturity: spec.maturity,
      } satisfies FeatureFlagDefinition,
    ];
  }),
);

export const FEATURE_FLAGS: Record<string, FeatureFlagDefinition> = {
  // ── Core Features (Production - Enabled by default) ──
  modelica_simulation: {
    key: "modelica_simulation",
    name: "Modelica Wasm Simulation",
    description: "In-browser WebAssembly DAE compilation and simulation engine.",
    defaultValue: false,
    category: "core",
    maturity: "production",
    allowedRoles: ["admin", "beta_tester"],
  },
  modelscript_editor: {
    key: "modelscript_editor",
    name: "ModelScript Editor",
    description: "Fast interactive modeling editor with real-time trajectory visualization.",
    defaultValue: true,
    category: "core",
    maturity: "production",
  },
  package_browser: {
    key: "package_browser",
    name: "Package & Library Registry",
    description: "Modelica Standard Library (MSL) and open package exploration and documentation.",
    defaultValue: true,
    category: "core",
    maturity: "production",
  },
  user_signup: {
    key: "user_signup",
    name: "User Registration & Sign Up",
    description: "Enable public user registration (/signup and /api/v1/auth/register).",
    defaultValue: false,
    category: "core",
    maturity: "production",
    allowedRoles: ["admin", "beta_tester"],
  },
  git_repositories: {
    key: "git_repositories",
    name: "Git Repositories",
    description: "Git repository hosting, GitHub/GitLab integration, and repository exploration.",
    defaultValue: false,
    category: "developer",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  references: {
    key: "references",
    name: "Scholarly References & Citations",
    description:
      "Scientific literature exploration, OpenAlex indexing, BibTeX/CSL citation manager, and /references library.",
    defaultValue: false,
    category: "developer",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  community_social: {
    key: "community_social",
    name: "Community Feed & Posts",
    description: "Platform discussion feeds, comments, and simulation trajectory sharing.",
    defaultValue: false,
    category: "social",
    maturity: "production",
    allowedRoles: ["admin", "beta_tester"],
  },
  cad_step_viewer: {
    key: "cad_step_viewer",
    name: "3D CAD STEP Viewer",
    description: "In-browser WebGL/Three.js rendering for CAD STEP and CSG models.",
    defaultValue: false,
    category: "core",
    maturity: "production",
    allowedRoles: ["admin", "beta_tester"],
  },
  package_quality_scorecard: {
    key: "package_quality_scorecard",
    name: "Engineering Quality Scorecard",
    description: "Display the verification, security, CVE, and quality scorecard metrics on package detail pages.",
    defaultValue: false,
    category: "core",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  spaces_hub: {
    key: "spaces_hub",
    name: "ModelScript Spaces & Organization Portals",
    description:
      "Polymorphic Organization and User Spaces bundling Living Docs (CMS), Engineering Blog, Repositories, Packages, and Digital Thread.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  space_chat: {
    key: "space_chat",
    name: "Real-Time Space Chat & Sidenav",
    description:
      "Slack/Discord-style real-time engineering channels, sidenav dock, inline WASM execution, and thread promotion to Living Docs / ECOs.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  organizations: {
    key: "organizations",
    name: "Organizations & Teams",
    description:
      "Multi-tenant organization accounts, team workspaces, RBAC member management, and shared repositories.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  invites: {
    key: "invites",
    name: "Registration & User Invites",
    description: "Peer invite codes, golden tickets, and referral link generation.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },

  // ── High-Liability / Heavy Subsystems (Disabled by default for launch) ──
  cae_cloud_solver: {
    key: "cae_cloud_solver",
    name: "Cloud CAE & Slurm HPC Compute",
    description: "Remote OpenFOAM CFD, CalculiX FEA, and Slurm cluster job dispatch.",
    defaultValue: false,
    category: "compute",
    maturity: "alpha",
    allowedRoles: ["admin"],
  },
  billing_stripe_live: {
    key: "billing_stripe_live",
    name: "Stripe Billing & Paid Credits",
    description: "Live Stripe payment intents, credit wallet deduction, and 3DS authentication.",
    defaultValue: false,
    category: "financial",
    maturity: "alpha",
    allowedRoles: ["admin"],
  },
  digital_twins: {
    key: "digital_twins",
    name: "Operational Digital Twins",
    description: "Live telemetry binding, hardware serial tracking, and parameter estimation.",
    defaultValue: false,
    category: "iot",
    maturity: "alpha",
    allowedRoles: ["admin"],
  },
  cosim_mqtt: {
    key: "cosim_mqtt",
    name: "Co-Simulation & MQTT Orchestrator",
    description: "Distributed multi-FMU orchestrator, MQTT participant discovery, and broker streaming.",
    defaultValue: false,
    category: "compute",
    maturity: "alpha",
    allowedRoles: ["admin"],
  },
  timescaledb_historian: {
    key: "timescaledb_historian",
    name: "TimescaleDB Telemetry Historian",
    description: "Time-series simulation telemetry storage, hypertable compression, and session replay.",
    defaultValue: false,
    category: "compute",
    maturity: "alpha",
    allowedRoles: ["admin"],
  },
  activitypub_federation: {
    key: "activitypub_federation",
    name: "ActivityPub Social Federation",
    description: "Inter-server Fediverse actor federation, remote inboxes, and cryptographic signatures.",
    defaultValue: false,
    category: "social",
    maturity: "production",
    allowedRoles: ["admin", "beta_tester", "user", "guest"],
  },
  sysml2_omg_api: {
    key: "sysml2_omg_api",
    name: "OMG SysML v2 REST API",
    description: "OMG JSON-LD compliant project, commit, and element query endpoints.",
    defaultValue: false,
    category: "developer",
    maturity: "beta",
    allowedRoles: ["admin"],
  },
  digital_thread_explorer: {
    key: "digital_thread_explorer",
    name: "Digital Thread Hypergraph",
    description: "Multi-domain cross-discipline hypergraph explorer and SMT conflict solver.",
    defaultValue: false,
    category: "developer",
    maturity: "alpha",
    allowedRoles: ["admin"],
  },
  heavy_vscode_ide: {
    key: "heavy_vscode_ide",
    name: "Full VS Code Web Workbench",
    description: "Iframe-based VS Code Web environment for multi-file projects and repositories.",
    defaultValue: true,
    category: "developer",
    maturity: "production",
  },
  experimental_viewers: {
    key: "experimental_viewers",
    name: "Experimental Artifact Viewers",
    description: "TEI XML, WebGPU zero-copy, GCode toolpaths, AAS, and USD 3D viewers.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin"],
  },
  package_artifacts_tab: {
    key: "package_artifacts_tab",
    name: "Package Artifacts Tab & Viewers",
    description: "Bundled polyglot artifacts tab and interactive artifact viewers on package detail pages.",
    defaultValue: true,
    category: "core",
    maturity: "production",
    allowedRoles: ["admin", "beta_tester", "user", "guest"],
  },
  package_version_compare: {
    key: "package_version_compare",
    name: "Package Version Diff & Compare Tab",
    description: "Cross-version AST, equation, and parameter comparison tab on package detail pages.",
    defaultValue: true,
    category: "developer",
    maturity: "production",
    allowedRoles: ["admin", "beta_tester", "user", "guest"],
  },
  package_advanced_exports: {
    key: "package_advanced_exports",
    name: "Package Advanced Exports (AASX, OKH, Salsa DB, DataPackage)",
    description:
      "Industry 4.0 Asset Administration Shell (.aasx), Open Know-How (.okh.json), Salsa DB, and Frictionless DataPackage exports.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  bot_accounts: {
    key: "bot_accounts",
    name: "Autonomous Bot Accounts",
    description: "Automated headless bot tokens (ms_bot_*), scoped permissions, and LLM-powered social agents.",
    defaultValue: false,
    category: "developer",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester", "user"],
  },
  sparql_rdf_endpoints: {
    key: "sparql_rdf_endpoints",
    name: "SPARQL & RDF Endpoints",
    description: "Direct public SPARQL triplestore querying and RDF graph traversal.",
    defaultValue: false,
    category: "developer",
    maturity: "alpha",
    allowedRoles: ["admin"],
  },
  mcp_gateway_sse: {
    key: "mcp_gateway_sse",
    name: "Hosted MCP AI Agent Gateway",
    description: "Server-Sent Events gateway for autonomous AI coding agents (Claude, Cursor).",
    defaultValue: false,
    category: "developer",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  composer_ai_polish: {
    key: "composer_ai_polish",
    name: "AI Composer Polish",
    description: "Enable AI-powered text polishing, grammar correction, and style presets in the post composer.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  modelscript_ai: {
    key: "modelscript_ai",
    name: "ModelScript AI Assistant",
    description:
      "Enable hybrid AI copilot in ModelScript (local WebGPU/Prompt API, local Ollama/vLLM, ModelScript cloud models, and 3rd-party BYOK providers with MCP tool calling).",
    defaultValue: false,
    category: "developer",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  ml_arena: {
    key: "ml_arena",
    name: "ML & AI Training Arena / Studio",
    description:
      "Enable RLHF Arena, Datasets & Recipes, Models Hub, Training Runs, Leaderboards, Vector Memory, and ModelScript AI Studio.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  vr_rotunda: {
    key: "vr_rotunda",
    name: "Engineering VR Rotunda & WebXR",
    description:
      "Enable the 3D Engineering VR Rotunda, WebXR immersive VR/AR sessions, and spatial VR handoff controls.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  inspector_calibration: {
    key: "inspector_calibration",
    name: "Inspector: Parameter Calibration",
    description:
      "Enable the Calibration subtab (CSV/COMTRADE parameter fitting) inside the ModelScript Editor Inspector.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  inspector_rtm_contracts: {
    key: "inspector_rtm_contracts",
    name: "Inspector: RTM & Contracts",
    description:
      "Enable the Requirements Traceability Matrix (RTM) & Contracts subtab inside the ModelScript Editor Inspector.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  inspector_opt_uq: {
    key: "inspector_opt_uq",
    name: "Inspector: Optimization & UQ",
    description:
      "Enable the Optimization, Monte Carlo UQ, and Surrogate subtab inside the ModelScript Editor Inspector.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  inspector_repl: {
    key: "inspector_repl",
    name: "Inspector: Interactive REPL",
    description: "Enable the interactive expression REPL subtab inside the ModelScript Editor Inspector.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  inspector_modelica_diagram: {
    key: "inspector_modelica_diagram",
    name: "Inspector: Modelica Embedded Diagram & Library Tabs",
    description: "Show the secondary Diagram and static Library tabs inside the Modelica Domain Inspector panel.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  cad_variable_bindings: {
    key: "cad_variable_bindings",
    name: "3D CAD Variable Binding Picker",
    description:
      "Enable the 'Link 3D CAD Geometry to Simulation Variables' modal and selection ribbon action inside the 3D CAD Viewer.",
    defaultValue: false,
    category: "experimental",
    maturity: "alpha",
    allowedRoles: ["admin", "beta_tester"],
  },
  feeds_page: {
    key: "feeds_page",
    name: "External RSS Feeds Page",
    description: "External RSS/Atom feed subscriptions and reader view (/feeds).",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  explore_page: {
    key: "explore_page",
    name: "Explore Page & Sidebar Button",
    description: "Show the Explore navigation button in the left sidebar and enable the /explore page.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  encyclopedia: {
    key: "encyclopedia",
    name: "Federated Engineering Encyclopedia",
    description: "Enable the Federated Engineering Encyclopedia (/wiki) and /api/v1/wiki/* endpoints.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  qa_portal: {
    key: "qa_portal",
    name: "Engineering Q&A Portal",
    description: "Enable the Engineering Q&A Portal (/qa) and /api/v1/qa/* endpoints.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  right_panel_join: {
    key: "right_panel_join",
    name: "Right Panel: Join ModelScript",
    description: "Show the Join ModelScript sign-up/sign-in card in the right sidebar for guests.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  right_panel_topics: {
    key: "right_panel_topics",
    name: "Right Panel: Topics",
    description: "Show the Topics (Trending Topics) panel in the right sidebar.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  right_panel_who_to_follow: {
    key: "right_panel_who_to_follow",
    name: "Right Panel: Who to Follow",
    description: "Show the Who to Follow suggested users panel in the right sidebar.",
    defaultValue: false,
    category: "social",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },
  topic_dismissal: {
    key: "topic_dismissal",
    name: "Trending Topic Dismissal Menu",
    description: "Enable the three-dot kebab action menu on trending topics in the sidebar to dismiss/hide topics.",
    defaultValue: false,
    category: "social",
    maturity: "production",
    allowedRoles: ["admin", "beta_tester"],
  },
  public_open_data: {
    key: "public_open_data",
    name: "Public Open Data Snapshots",
    description: "Public database snapshot downloads and /open-data page.",
    defaultValue: false,
    category: "developer",
    maturity: "beta",
    allowedRoles: ["admin", "beta_tester"],
  },

  analytics_api: {
    key: "analytics_api",
    name: "First-Party Analytics API",
    description:
      "Enable first-party pageview/client-error beacon intake (/api/v1/analytics/*) and admin analytics endpoints (/api/v1/admin/analytics*). Disabled by default.",
    defaultValue: false,
    category: "developer",
    maturity: "internal",
  },
  s3_storage: {
    key: "s3_storage",
    name: "S3 Object Storage Backend",
    description:
      "Enable S3 / MinIO / R2 object storage for package artifacts, backups, and shard blobs (disabled by default; uses local filesystem storage).",
    defaultValue: false,
    category: "developer",
    maturity: "beta",
    allowedRoles: ["admin"],
  },

  // ── Generic Per-Language Feature Flags (All 170 Languages) ──
  ...GENERATED_LANGUAGE_FLAGS,
};

export type FeatureFlagKey = keyof typeof FEATURE_FLAGS;

/**
 * Returns true only when the `s3_storage` feature flag is explicitly enabled via
 * `FEATURE_FLAG_S3_STORAGE=true` (disabled by default).
 */
export function isS3StorageEnabled(): boolean {
  return process.env["FEATURE_FLAG_S3_STORAGE"]?.trim().toLowerCase() === "true";
}
