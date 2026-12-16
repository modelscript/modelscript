// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module @modelscript/mcp/profiles
 *
 * Toolset profile definitions and helpers for filtering MCP server tool registrations
 * by engineering domain.
 */

/**
 * Supported MCP toolset profile identifiers.
 */
export const MCP_TOOLSET_PROFILES = [
  "all",
  "core",
  "ecad",
  "cad",
  "modelica",
  "grid",
  "fluids",
  "formal",
  "rlvr",
  "robotics",
  "systems",
] as const;

/**
 * Union type of all valid MCP toolset profile identifiers.
 */
export type McpToolsetProfile = (typeof MCP_TOOLSET_PROFILES)[number];

const VALID_PROFILE_SET: ReadonlySet<string> = new Set<string>(MCP_TOOLSET_PROFILES);

/**
 * Essential tool names exposed when the `"core"` profile is active (`<= 20` tools).
 */
export const CORE_MCP_TOOLS: ReadonlySet<string> = new Set<string>([
  "modelica_load",
  "modelica_parse",
  "modelica_flatten",
  "modelica_lint",
  "modelica_simulate",
  "hybrid_simulate",
  "modelscript_read_file",
  "modelscript_list_workspace_files",
  "modelscript_patch_code",
  "modelscript_closed_loop_synthesize",
  "modelscript_search_tools",
  "modelscript_activate_profile",
  "cad_scad_evaluate",
  "ecad_kicad_analyze",
  "sysml2_verify",
  "sysml2_eval",
  "tgg_query_thread",
  "validate_system_consistency",
]);

/**
 * Common alias mappings from domain keywords to canonical {@link McpToolsetProfile} identifiers.
 */
export const PROFILE_ALIASES: Readonly<Record<string, McpToolsetProfile>> = {
  full: "all",
  minimal: "core",
  pcb: "ecad",
  kicad: "ecad",
  eda: "ecad",
  fpga: "ecad",
  scad: "cad",
  openscad: "cad",
  bim: "cad",
  mfg: "cad",
  manufacturing: "cad",
  mo: "modelica",
  power: "grid",
  "power-grid": "grid",
  scada: "grid",
  water: "fluids",
  cfd: "fluids",
  bio: "fluids",
  biochem: "fluids",
  sysml: "formal",
  sysml2: "formal",
  verification: "formal",
  rl: "rlvr",
  ros: "robotics",
  ros2: "robotics",
  mbse: "systems",
  sys: "systems",
};

/**
 * Metadata describing a single MCP tool module in the registry without loading tool schemas.
 */
export interface McpModuleCatalogEntry {
  readonly id: string;
  readonly profiles: readonly McpToolsetProfile[];
  readonly category: string;
  readonly description: string;
  readonly tools: readonly string[];
}

/**
 * Metadata describing a canonical MCP toolset profile, its aliases, and enabled modules.
 */
export interface McpProfileCatalogEntry {
  readonly profile: McpToolsetProfile;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly modules: readonly string[];
  readonly categories: readonly string[];
}

/**
 * Lightweight catalog metadata for all domain MCP tool modules registered in `MCP_TOOL_MODULES`.
 */
export const MCP_MODULE_CATALOG: ReadonlyArray<McpModuleCatalogEntry> = [
  {
    id: "modelica",
    profiles: ["modelica", "systems"],
    category: "modelica",
    description:
      "Modelica library loading, parsing, flattening, linting, DAE simulation, DoE, linearization, and PID tuning.",
    tools: [
      "modelica_load",
      "modelica_parse",
      "modelica_flatten",
      "modelica_lint",
      "modelica_simulate",
      "hybrid_simulate",
      "modelica_doe",
      "modelica_sensitivity",
      "modelica_query",
      "modelica_diff_calibrate",
      "modelica_linearize",
      "modelica_tune_pid",
    ],
  },
  {
    id: "workspace-synthesis",
    profiles: ["modelica", "systems"],
    category: "synthesis",
    description:
      "Workspace file navigation/patching, closed-loop synthesis, co-simulation diagnostics, ROM discovery, and bifurcation.",
    tools: [
      "modelscript_closed_loop_synthesize",
      "modelscript_patch_code",
      "modelscript_read_file",
      "modelscript_list_workspace_files",
      "social_read_thread",
      "social_post_reply",
      "cad_fea_closed_loop_size",
      "polyglot_migrate_and_verify_b2b",
      "ssp_diagnose_cosim_stability",
      "formal_verify_safety_and_mcdc",
      "twin_discover_sindy_and_rom",
      "modelscript_bifurcation_continuation",
      "modelscript_stochastic_jump",
      "workspace_lint",
      "sysml2_verify_formal",
    ],
  },
  {
    id: "open-bridges",
    profiles: ["modelica", "systems"],
    category: "bridges",
    description:
      "External EDA/CAD/simulation bridges for EasyEDA, JLCPCB BoM, FreeCAD, Blender, KiCad IPC, and MATLAB.",
    tools: [
      "ecad_easyeda_import",
      "ecad_jlcpcb_bom_export",
      "bridge_freecad_exec",
      "bridge_blender_exec",
      "bridge_kicad_ipc_sync",
      "bridge_matlab_eval",
    ],
  },
  {
    id: "memory-hypergraph",
    profiles: ["modelica", "systems"],
    category: "hypergraph",
    description: "Dynamic hypergraph compilation, memory bucketing, and structural memory queries.",
    tools: ["modelscript_compile_hypergraph", "modelscript_bucket_dynamic_m", "modelscript_memory_query"],
  },
  {
    id: "ontology-tgg-rtm",
    profiles: ["formal", "systems"],
    category: "ontology-tgg-rtm",
    description:
      "OWL2/SPARQL ontology querying, TGG digital thread reconciliation, SHACL policies, and requirements traceability.",
    tools: [
      "validate_system_consistency",
      "query_ontology_sparql",
      "query_ontology_bgp",
      "trace_fault_propagation",
      "explain_inference",
      "tgg_query_thread",
      "tgg_diagnose_conflict",
      "tgg_reconcile_slot",
      "rtm_query_matrix",
      "rtm_suggest_links",
      "rtm_diagnose_suspect",
      "audit_semantic_ontology",
      "query_verification_graph",
      "register_workspace_shacl_policy",
      "discover_semantic_adapters",
      "run_bfo_iof_conformance",
    ],
  },
  {
    id: "power-grid",
    profiles: ["grid"],
    category: "power-grid",
    description:
      "PSCAD/EMT transients, IEEE 2800 compliance, OpenDSS power flow/faults/harmonics, COMTRADE, SCL, ATP, DNP3, and SEL.",
    tools: [
      "pscad_lint",
      "pscad_simulate",
      "pscad_verify_ieee2800",
      "pscad_export",
      "opendss_solve_powerflow",
      "opendss_solve_faults",
      "opendss_evaluate_harmonics",
      "opendss_analyze_reliability",
      "opendss_solve_gic",
      "opendss_hosting_capacity",
      "opendss_simulate_flisr",
      "comtrade_extract_phasor",
      "scl_validate_goose",
      "atp_simulate_transient",
      "dnp3_process_telemetry",
      "oneliner_calculate_fault",
      "sel_evaluate_protection",
    ],
  },
  {
    id: "scada",
    profiles: ["grid"],
    category: "scada",
    description: "Substation SCADA compilation, command verification, switching cards, and surrogate what-if analysis.",
    tools: ["scada_compile_electric", "scada_verify_command", "scada_draft_switching_card", "scada_what_if_surrogate"],
  },
  {
    id: "fluids-water",
    profiles: ["fluids"],
    category: "fluids-water",
    description:
      "OLGA multiphase flow, EPANET water networks & surge, SWMM stormwater/2D inundation, HEC-HMS, WaterML, and ASM biokinetics.",
    tools: [
      "olga_simulate",
      "olga_lint",
      "olga_verify",
      "olga_diagram",
      "olga_parse_tpl",
      "olga_parse_ppl",
      "olga_tune",
      "olga_gate",
      "olga_survey",
      "epanet_solve_hydraulics",
      "epanet_fire_flow_analysis",
      "epanet_outage_contingency",
      "epanet_screen_contingencies_webgpu",
      "epanet_water_hammer_surge",
      "water_audit_awwa_m36",
      "epanet_optimize_cip",
      "epanet_calibrate_scada",
      "epanet_gis_to_model",
      "swmm_flood_routing",
      "swmm_simulate_rtc",
      "swmm_gis_to_model",
      "epanet_convert_watergems",
      "swmm_convert_infoworks",
      "swmm_inundation_2d",
      "waterml_fit_rating_curve",
      "hec_hms_simulate_runoff",
      "asm_evaluate_biokinetics",
    ],
  },
  {
    id: "reservoir",
    profiles: ["fluids"],
    category: "reservoir",
    description:
      "Subsurface reservoir engineering workflows: DFN upscaling, ES-MDA history matching, EOR/workover screening, lift design, SPE-PRMS 1P/2P/3P reserves, FDP & RMP.",
    tools: [
      "reservoir_upscale_dfn",
      "reservoir_history_match",
      "reservoir_screen_eor",
      "reservoir_eval_workover",
      "reservoir_design_lift",
      "reservoir_audit_reserves",
      "reservoir_generate_fdp_rmp",
    ],
  },
  {
    id: "biochem",
    profiles: ["fluids"],
    category: "biochem",
    description:
      "Biochemical stoichiometry balance, PT flash thermodynamics, dFBA, OMEX/PEtab validation, and DEXPI batch parsing.",
    tools: [
      "biochem_check_balance",
      "biochem_pt_flash",
      "biochem_estimate_properties",
      "biochem_run_dfba",
      "biochem_validate_omex_petab",
      "biochem_parse_dexpi_batch",
    ],
  },
  {
    id: "ros2",
    profiles: ["robotics"],
    category: "robotics",
    description:
      "ROS 2 rosbridge connectivity, topic introspection/pub/sub, service calls, and sim-to-real differential checks.",
    tools: [
      "ros2_connect",
      "ros2_disconnect",
      "ros2_introspect",
      "ros2_topic_echo",
      "ros2_topic_publish",
      "ros2_service_call",
      "ros2_sim_to_real_diff",
    ],
  },
  {
    id: "multibody-bio-compliance",
    profiles: ["robotics"],
    category: "multibody-compliance",
    description:
      "Gensys/Simpack rail & multibody dynamics, AutomationML virtual commissioning, OpenSim, CellML, DICOM-RT, QIF, and OSCAL.",
    tools: [
      "gensys_lint",
      "gensys_verify_en14363",
      "gensys_fastsim",
      "simpack_lint",
      "simpack_mobility",
      "qif_inspect_and_spc",
      "oscal_audit_cps_compliance",
      "aml_run_virtual_commissioning",
      "opensim_analyze",
      "dicom_rt_verify_dvh",
      "cellml_simulate",
      "igtl_verify_calibration",
      "three_mf_verify_guide",
    ],
  },
  {
    id: "ecad",
    profiles: ["ecad"],
    category: "ecad",
    description:
      "KiCad/Atopile/Zener/IPC-2581 PCB design, synthesis, routing, signal/thermal STL verification, datasheet review, and async ECAD jobs.",
    tools: [
      "ecad_dfm_audit",
      "ecad_generate_manufacturing_bundle",
      "supply_chain_scrub_bom",
      "ecad_kicad_analyze",
      "ecad_atopile_analyze",
      "ecad_ipc2581_convert",
      "eda_incremental_tapeout",
      "eda_tapeout_session_reset",
      "ecad_kicad_verify_formal",
      "ecad_kicad_eco_tgg",
      "ecad_kicad_si_thermal_stl",
      "ecad_kicad_rlvr_dataset",
      "ecad_kicad_repair",
      "ecad_kicad_autoroute",
      "ecad_kicad_supply_chain",
      "ecad_kicad_via_em",
      "ecad_kicad_panelize",
      "ecad_kicad_fab_drawing",
      "ecad_kicad_constraints",
      "ecad_kicad_ibis_channel",
      "ecad_search_parts",
      "ecad_create_board",
      "ecad_add_parts",
      "ecad_connect_nets",
      "ecad_set_outline",
      "ecad_move_parts",
      "ecad_place_parts",
      "ecad_pour_zones",
      "ecad_atopile_to_pcb",
      "ecad_generate_enclosure",
      "ecad_fab_quote",
      "ecad_parse_datasheet",
      "ecad_synthesize_board",
      "ecad_local_kicad_sync",
      "ecad_pcb_collab",
      "ecad_simulate_firmware",
      "ecad_atopile_incremental_eco",
      "ecad_fab_order",
      "ecad_scan_datasheet_pdf",
      "ecad_design_review",
      "ecad_kicad_to_atopile",
      "ecad_import_zener",
      "ecad_zener_analyze",
      "ecad_zener_to_pcb",
      "ecad_open_in_ide",
      "ecad_start_job",
      "ecad_get_job",
      "ecad_answer_question",
      "ecad_cancel_job",
    ],
  },
  {
    id: "ecad-dfm",
    profiles: ["ecad"],
    category: "ecad-dfm",
    description:
      "Fabrication DFM auditing, auto-repair, CAM roundtrip checks, BoM DFSC optimization, and tapeout release gating.",
    tools: [
      "ecad_fab_dfm_audit",
      "ecad_dfm_auto_repair",
      "ecad_cam_roundtrip_verify",
      "ecad_dfsc_optimize_bom",
      "ecad_first_spin_tapeout_gate",
      "ecad_fab_release_bundle",
      "ecad_dfm_benchmark",
    ],
  },
  {
    id: "embedded-fpga",
    profiles: ["ecad", "formal"],
    category: "embedded-fpga",
    description: "Hardware debug probe flashing/memory/RTT inspection and FPGA Vivado synthesis & timing analysis.",
    tools: [
      "embedded_probe_connect",
      "embedded_probe_flash",
      "embedded_probe_memory",
      "embedded_probe_rtt",
      "fpga_vivado_run",
      "fpga_parse_timing_report",
    ],
  },
  {
    id: "cad-scad",
    profiles: ["cad"],
    category: "cad",
    description:
      "OpenSCAD CSG evaluation, parametric patching, multi-view rendering, STEP/STL export, and DFM verification.",
    tools: [
      "cad_scad_evaluate",
      "cad_scad_patch_params",
      "cad_scad_render_views",
      "cad_scad_export",
      "cad_scad_verify_dfm",
      "cad_kernel_exec",
    ],
  },
  {
    id: "manufacturing",
    profiles: ["cad"],
    category: "manufacturing",
    description:
      "3D slicing, printer control, carbon BoM sync, USD SimReady validation, factory cell layout, and UMP manufacturing plans.",
    tools: [
      "mfg_slice_model",
      "mfg_printer_status",
      "mfg_printer_control",
      "mfg_carbon_sync_bom",
      "mfg_carbon_create_job",
      "usd_validate_simready",
      "factory_design_from_assembly",
      "factory_place_and_route",
      "factory_simulate_hybrid",
      "factory_optimize_capacity",
      "factory_export_usd_animation",
      "mfg_search_catalog",
      "mfg_validate_binding",
      "mfg_simulate_plan",
      "mfg_optimize_and_uq",
      "mfg_compile_artifacts",
    ],
  },
  {
    id: "ifc",
    profiles: ["cad"],
    category: "bim-ifc",
    description:
      "IFC/BIM inspection, IDS linting, clash detection, building code checks, thermal DAE lowering, BCF, and IFC5/USD export.",
    tools: [
      "ifc_inspect_model",
      "ifc_lint_and_ids",
      "ifc_detect_clashes",
      "ifc_verify_building_codes",
      "ifc_lower_thermal_dae",
      "ifc_auto_repair",
      "ifc_semantic_diff",
      "ifc_export_bcf",
      "ifc_lifecycle_4d5d6d",
      "ifc_to_ifc5_usd",
      "ifc_multiphysics_export",
      "ifc_convert_format",
      "ifc_check_where_rules",
      "ifc_verified_edit",
    ],
  },
  {
    id: "rlvr",
    profiles: ["rlvr"],
    category: "rlvr",
    description:
      "Reinforcement Learning with Verifiable Rewards environments, benchmarks, episode stepping, and forking.",
    tools: [
      "rlvr_list_envs",
      "rlvr_list_benchmarks",
      "rlvr_create_episode",
      "rlvr_step_episode",
      "rlvr_fork_episode",
      "rlvr_delete_episode",
    ],
  },
  {
    id: "telecom-optical",
    profiles: ["systems"],
    category: "telecom-optical",
    description:
      "Optical OTDR/transmission, microwave RAN link budgets, FCC MPE/FAA obstruction, pole loading, and NORS outage evaluation.",
    tools: [
      "optical_inspect_otdr",
      "optical_solve_transmission",
      "ran_solve_microwave_budget",
      "fiber_locate_otdr_fault",
      "ran_evaluate_mpe_safety",
      "ran_evaluate_faa_obstruction",
      "fiber_evaluate_pole_loading",
      "fiber_generate_bdc_fabric",
      "telecom_evaluate_nors_outage",
    ],
  },
  {
    id: "humanities",
    profiles: ["systems"],
    category: "humanities",
    description:
      "Chronology, Harris matrix stratigraphy, stemma apparatus, music counterpoint, and standoff span verification.",
    tools: [
      "verify_chronology",
      "verify_harris_matrix",
      "verify_stemma_apparatus",
      "verify_music_counterpoint",
      "query_standoff_spans",
    ],
  },
  {
    id: "alm",
    profiles: ["systems"],
    category: "alm",
    description:
      "Application Lifecycle Management requirement listing, coverage tracing, blast radius, and remote adapter discovery.",
    tools: [
      "alm_list_requirements",
      "alm_trace_coverage",
      "alm_blast_radius",
      "alm_list_protocols",
      "alm_discover_remote",
    ],
  },
  {
    id: "canvas",
    profiles: ["systems"],
    category: "canvas",
    description:
      "System canvas board creation, artifact wiring, FMI co-simulation connections, blast radius, and SSP export.",
    tools: [
      "canvas_create_board",
      "canvas_drop_artifact",
      "canvas_wire_fmi",
      "canvas_blast_radius",
      "canvas_export_ssp",
    ],
  },
  {
    id: "magicdraw",
    profiles: ["systems"],
    category: "magicdraw",
    description: "Cameo/MagicDraw XMI inspection, diagram rendering, structural diffing, and SysML v2 migration.",
    tools: ["magicdraw_inspect", "magicdraw_diagram", "magicdraw_diff", "magicdraw_migrate_sysml2"],
  },
  {
    id: "cross-discipline",
    profiles: ["systems"],
    category: "cross-discipline",
    description:
      "Cross-discipline solvers for civil OpenSees/LandXML, DWSIM/MD chemistry, multibody/FEA, IC/PCB, SCADA, and engineering SVGs.",
    tools: [
      "civil_solve_opensees",
      "civil_analyze_landxml_gbxml",
      "chem_solve_dwsim_and_dexpi",
      "chem_validate_molecular_md",
      "mech_analyze_mesh_and_multibody",
      "eda_verify_ic_and_pcb",
      "scada_map_opcua_modbus",
      "diagram_render_engineering_svg",
    ],
  },
  {
    id: "uq",
    profiles: ["formal", "systems"],
    category: "uq",
    description: "Uncertainty quantification (Monte Carlo/PCE) and stochastic barrier certificate verification.",
    tools: ["run_uq", "verify_stochastic_barrier"],
  },
  {
    id: "advanced-algorithm",
    profiles: ["formal", "systems"],
    category: "algorithms",
    description:
      "DSP spectral analysis, system ID, balanced truncation MOR, reliability, controller synthesis, topology opt, and bio-EM.",
    tools: [
      "ms_dsp_spectral",
      "ms_sysid_fit",
      "ms_mor_balanced_truncation",
      "ms_reliability_analyze",
      "ms_synthesize_controller",
      "ms_schedule_and_graph",
      "ms_topology_opt_and_eda",
      "ms_bio_em_medical",
    ],
  },
  {
    id: "sysml-verification",
    profiles: ["formal", "systems"],
    category: "sysml2",
    description:
      "SysML v2 parsing, constraint evaluation, contract/STL verification, design space exploration, and optimization.",
    tools: [
      "sysml2_eval",
      "sysml2_verify",
      "sysml2_query",
      "sysml2_verify_contracts",
      "sysml2_verify_stl",
      "sysml2_dse",
      "sysml2_optimize",
    ],
  },
];

const PROFILE_DESCRIPTIONS: Record<McpToolsetProfile, string> = {
  all: "Full polyglot engineering suite across all domains and tool modules.",
  core: "Compact essential toolset (<= 20 tools) for Modelica, CAD/SCAD, ECAD/KiCad, SysML v2, workspace synthesis, and progressive profile activation.",
  ecad: "Electronics, KiCad/Atopile/Zener PCB design, DFM/CAM verification, supply chain, embedded debug probes, and FPGA tooling.",
  cad: "Parametric OpenSCAD CSG modeling, manufacturing/slicing/factory cells, and BIM/IFC verification.",
  modelica:
    "Modelica compilation, DAE simulation, workspace closed-loop synthesis, open engineering bridges, and hypergraph memory.",
  grid: "Electric power systems (PSCAD, OpenDSS, COMTRADE, ATP, DNP3, SEL) and substation SCADA switching.",
  fluids:
    "Multiphase pipeline flow (OLGA), EPANET/SWMM water networks, HEC-HMS hydrology, and biochemical process engineering.",
  formal:
    "Formal verification, SysML v2 contracts/STL, UQ, ontology/TGG/RTM traceability, advanced algorithms, and embedded/FPGA timing.",
  rlvr: "Reinforcement Learning with Verifiable Rewards (RLVR) environments, benchmarks, and episode management.",
  robotics:
    "ROS 2 runtime introspection/teleop, Gensys/Simpack multibody dynamics, virtual commissioning, and biomechanics/compliance.",
  systems:
    "Broad MBSE and systems engineering suite: Modelica, SysML v2, MagicDraw, ALM, Canvas, ontology/TGG, telecom, UQ, and cross-discipline.",
};

function aliasesForProfile(profile: McpToolsetProfile): string[] {
  return Object.entries(PROFILE_ALIASES)
    .filter(([, target]) => target === profile)
    .map(([alias]) => alias);
}

/**
 * Profile-indexed catalog mapping each canonical {@link McpToolsetProfile} to its description,
 * aliases, enabled module IDs, and categories.
 */
export const MCP_PROFILE_MODULES: Readonly<Record<McpToolsetProfile, McpProfileCatalogEntry>> = Object.fromEntries(
  MCP_TOOLSET_PROFILES.map((profile) => {
    const enabledModules =
      profile === "core"
        ? []
        : profile === "all"
          ? [...MCP_MODULE_CATALOG]
          : MCP_MODULE_CATALOG.filter((mod) => mod.profiles.includes(profile));
    const categories = Array.from(new Set(enabledModules.map((mod) => mod.category)));
    return [
      profile,
      {
        profile,
        description: PROFILE_DESCRIPTIONS[profile],
        aliases: aliasesForProfile(profile),
        modules: enabledModules.map((mod) => mod.id),
        categories,
      } satisfies McpProfileCatalogEntry,
    ];
  }),
) as unknown as Readonly<Record<McpToolsetProfile, McpProfileCatalogEntry>>;

/**
 * Error thrown when an unknown or empty MCP toolset profile specification is provided.
 */
export class InvalidMcpProfileError extends Error {
  public readonly invalidProfiles: string[];

  constructor(invalidProfiles: readonly string[], rawInput?: string | readonly string[]) {
    const validList = MCP_TOOLSET_PROFILES.join(", ");
    const detail =
      invalidProfiles.length > 0
        ? `Invalid MCP toolset profile(s): ${invalidProfiles.map((p) => `'${p}'`).join(", ")}.`
        : `Empty MCP toolset profile specification${rawInput !== undefined ? ` ('${Array.isArray(rawInput) ? rawInput.join(",") : String(rawInput)}')` : ""}.`;
    super(`${detail} Valid profiles are: ${validList}.`);
    this.name = "InvalidMcpProfileError";
    this.invalidProfiles = [...invalidProfiles];
  }
}

/**
 * Parses a toolset profile specification (comma-separated string, single profile, or array)
 * into a normalized set of {@link McpToolsetProfile} entries.
 *
 * Returns `new Set(["all"])` when `input === undefined` for backward compatibility.
 * Throws {@link InvalidMcpProfileError} when `input` is empty or contains any unrecognized profile token.
 */
export function parseMcpProfiles(
  input?: string | McpToolsetProfile | readonly McpToolsetProfile[],
): Set<McpToolsetProfile> {
  if (input === undefined) {
    return new Set<McpToolsetProfile>(["all"]);
  }

  const rawTokens: string[] =
    typeof input === "string"
      ? input
          .split(",")
          .map((entry) => entry.trim().toLowerCase())
          .filter((entry) => entry.length > 0)
      : input.map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : ""));

  if (rawTokens.length === 0) {
    throw new InvalidMcpProfileError([], input);
  }

  const invalid = rawTokens.filter((entry) => !VALID_PROFILE_SET.has(entry));
  if (invalid.length > 0) {
    throw new InvalidMcpProfileError(invalid, input);
  }

  return new Set<McpToolsetProfile>(rawTokens as McpToolsetProfile[]);
}

/**
 * Checks whether at least one of the `required` toolset profiles is enabled
 * for the given active profile set.
 *
 * Returns `true` if `profiles` is undefined, empty, contains `"all"`, or contains
 * any entry from `required`.
 */
export function isProfileEnabled(
  profiles: Set<McpToolsetProfile> | undefined,
  ...required: McpToolsetProfile[]
): boolean {
  if (!profiles || profiles.size === 0 || profiles.has("all")) {
    return true;
  }
  return required.some((profile) => profiles.has(profile));
}

/**
 * Resolves a profile name, alias, comma-separated list, or array of profiles
 * into a normalized set of canonical {@link McpToolsetProfile} identifiers.
 *
 * Throws {@link InvalidMcpProfileError} when `input` is missing, empty, or contains
 * any unrecognized profile/alias token.
 */
export function resolveMcpProfile(
  input: string | McpToolsetProfile | readonly McpToolsetProfile[],
): Set<McpToolsetProfile> {
  const rawTokens: string[] =
    typeof input === "string"
      ? input
          .split(",")
          .map((entry) => entry.trim().toLowerCase())
          .filter((entry) => entry.length > 0)
      : Array.isArray(input)
        ? input.map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : ""))
        : [];

  if (rawTokens.length === 0) {
    throw new InvalidMcpProfileError([], input);
  }

  const normalizedTokens = rawTokens.map((token) => PROFILE_ALIASES[token] ?? token);
  const invalid = normalizedTokens.filter((entry) => !VALID_PROFILE_SET.has(entry));
  if (invalid.length > 0) {
    throw new InvalidMcpProfileError(invalid, input);
  }

  return new Set<McpToolsetProfile>(normalizedTokens as McpToolsetProfile[]);
}

export interface SearchMcpCatalogOptions {
  query?: string | undefined;
  profile?: string | undefined;
  activeProfiles?: ReadonlySet<McpToolsetProfile> | undefined;
  registeredModules?: ReadonlySet<string> | undefined;
  registeredToolNames?: ReadonlySet<string> | undefined;
}

export interface SearchMcpToolMatch {
  name: string;
  moduleId: string;
  category: string;
  profiles: readonly McpToolsetProfile[];
  registered: boolean;
}

export interface SearchMcpCatalogResult {
  query: string | null;
  profileFilter: string | null;
  resolvedProfileFilter: McpToolsetProfile[] | null;
  unknownProfile: string | null;
  activeProfiles: McpToolsetProfile[];
  profiles: Array<McpProfileCatalogEntry & { active: boolean }>;
  modules: Array<McpModuleCatalogEntry & { registered: boolean }>;
  tools: SearchMcpToolMatch[];
}

/**
 * Searches MCP profiles, module metadata, and known tool names without materializing Zod schemas.
 */
export function searchMcpCatalog(options: SearchMcpCatalogOptions = {}): SearchMcpCatalogResult {
  const queryText = options.query?.trim().toLowerCase() ?? "";
  const profileRaw = options.profile?.trim() ?? "";
  const activeSet = options.activeProfiles ?? new Set<McpToolsetProfile>();
  const registeredModules = options.registeredModules ?? new Set<string>();
  const registeredToolNames = options.registeredToolNames ?? new Set<string>();

  let resolvedProfileSet: Set<McpToolsetProfile> | null = null;
  let unknownProfile: string | null = null;

  if (profileRaw.length > 0) {
    try {
      resolvedProfileSet = resolveMcpProfile(profileRaw);
    } catch {
      unknownProfile = profileRaw;
    }
  }

  const allProfiles = MCP_TOOLSET_PROFILES.map((id) => ({
    ...MCP_PROFILE_MODULES[id],
    active: activeSet.has(id) || activeSet.has("all"),
  }));

  if (unknownProfile !== null) {
    return {
      query: options.query?.trim() || null,
      profileFilter: profileRaw,
      resolvedProfileFilter: null,
      unknownProfile,
      activeProfiles: Array.from(activeSet),
      profiles: [],
      modules: [],
      tools: [],
    };
  }

  const matchesQuery = (haystackParts: readonly string[]): boolean => {
    if (queryText.length === 0) return true;
    const tokens = queryText.split(/\s+/).filter((t) => t.length > 0);
    const joined = haystackParts.join(" ").toLowerCase();
    return tokens.every((token) => joined.includes(token));
  };

  const filteredProfiles = allProfiles.filter((entry) => {
    if (resolvedProfileSet && !resolvedProfileSet.has("all") && !resolvedProfileSet.has(entry.profile)) {
      return false;
    }
    return matchesQuery([entry.profile, entry.description, ...entry.aliases, ...entry.modules, ...entry.categories]);
  });

  const filteredModules = MCP_MODULE_CATALOG.filter((mod) => {
    if (resolvedProfileSet) {
      if (resolvedProfileSet.has("core") && !resolvedProfileSet.has("all")) {
        const hasCoreTool = mod.tools.some((tool) => CORE_MCP_TOOLS.has(tool));
        const hasDomainProfile = Array.from(resolvedProfileSet).some((p) => p !== "core" && mod.profiles.includes(p));
        if (!hasCoreTool && !hasDomainProfile) return false;
      } else if (!resolvedProfileSet.has("all") && !mod.profiles.some((p) => resolvedProfileSet?.has(p))) {
        return false;
      }
    }
    return matchesQuery([mod.id, mod.category, mod.description, ...mod.profiles, ...mod.tools]);
  }).map((mod) => ({
    ...mod,
    registered: registeredModules.has(mod.id),
  }));

  const matchedTools: SearchMcpToolMatch[] = [];
  const seenTools = new Set<string>();
  for (const mod of MCP_MODULE_CATALOG) {
    const profileAllowsModule =
      !resolvedProfileSet ||
      resolvedProfileSet.has("all") ||
      mod.profiles.some((p) => resolvedProfileSet?.has(p)) ||
      resolvedProfileSet.has("core");
    if (!profileAllowsModule) continue;

    for (const toolName of mod.tools) {
      if (resolvedProfileSet?.has("core") && !resolvedProfileSet.has("all")) {
        const enabledByDomain = Array.from(resolvedProfileSet).some((p) => p !== "core" && mod.profiles.includes(p));
        if (!enabledByDomain && !CORE_MCP_TOOLS.has(toolName)) {
          continue;
        }
      }
      if (!matchesQuery([toolName, mod.id, mod.category, mod.description, ...mod.profiles])) {
        continue;
      }
      if (!seenTools.has(toolName)) {
        seenTools.add(toolName);
        matchedTools.push({
          name: toolName,
          moduleId: mod.id,
          category: mod.category,
          profiles: mod.profiles,
          registered: registeredToolNames.has(toolName),
        });
      }
    }
  }

  for (const metaTool of ["modelscript_search_tools", "modelscript_activate_profile"] as const) {
    if (
      (!resolvedProfileSet || resolvedProfileSet.has("all") || resolvedProfileSet.has("core")) &&
      matchesQuery([metaTool, "core", "discovery", "profile", "search", "activate"]) &&
      !seenTools.has(metaTool)
    ) {
      seenTools.add(metaTool);
      matchedTools.push({
        name: metaTool,
        moduleId: "core-meta",
        category: "discovery",
        profiles: ["core"],
        registered: registeredToolNames.has(metaTool),
      });
    }
  }

  return {
    query: options.query?.trim() || null,
    profileFilter: profileRaw || null,
    resolvedProfileFilter: resolvedProfileSet ? Array.from(resolvedProfileSet) : null,
    unknownProfile: null,
    activeProfiles: Array.from(activeSet),
    profiles: filteredProfiles,
    modules: filteredModules,
    tools: matchedTools,
  };
}
