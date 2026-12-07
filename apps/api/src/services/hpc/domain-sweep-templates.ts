// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DoEStrategy, ParametricSweepVariable } from "../cae-doe-sampler.js";

export type DomainSweepTier = "1A" | "1B" | "2A" | "2B" | "2C" | "3";

export interface DomainSweepTemplate {
  id: string;
  domain: string;
  tier: DomainSweepTier;
  languages: string[];
  defaultStrategy: DoEStrategy;
  maxSamples: number;
  defaultShardSize: number;
  recommendedProfile: string;
  parameters: ParametricSweepVariable[];
  metrics: string[];
  complianceStandards: string[];
  description: string;
}

export interface ShardSlice {
  shardIndex: number;
  startSample: number;
  endSample: number;
  count: number;
}

export interface ShardPlan {
  totalShards: number;
  shardSize: number;
  arrayRange: string;
  arrayThrottle: number | undefined;
  shards: ShardSlice[];
}

export const DOMAIN_SWEEP_TEMPLATES: DomainSweepTemplate[] = [
  // --- Tier 1A: Power Grid & EMT ---
  {
    id: "psse-n1",
    domain: "Power Systems (Transmission N-1 Contingency)",
    tier: "1A",
    languages: ["psse", "raw", "dyr"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 250,
    recommendedProfile: "high-memory",
    parameters: [
      { name: "loadScaleFactor", min: 0.7, max: 1.35, nominal: 1.0 },
      { name: "windPenetrationPu", min: 0.0, max: 0.85, nominal: 0.35 },
      { name: "branchOutageIndex", min: 1, max: 500, nominal: 1 },
    ],
    metrics: ["minBusVoltagePu", "maxBranchLoadingPct", "voltageViolationsCount", "thermalOverloadCount"],
    complianceStandards: ["NERC TPL-001-5", "IEEE 1547", "FERC Order 881"],
    description: "Automated N-1 and N-1-1 AC power-flow contingency screening across transmission networks.",
  },
  {
    id: "pscad-scr-lvrt",
    domain: "Electromagnetic Transients (IBR SCR / LVRT)",
    tier: "1A",
    languages: ["pscad", "emtp", "modelica"],
    defaultStrategy: "sobol",
    maxSamples: 100_000,
    defaultShardSize: 100,
    recommendedProfile: "emt-distributed-cluster",
    parameters: [
      { name: "shortCircuitRatio", min: 1.1, max: 10.0, nominal: 3.0 },
      { name: "faultDipVoltagePu", min: 0.0, max: 0.85, nominal: 0.15 },
      { name: "faultDurationMs", min: 50, max: 625, nominal: 150 },
    ],
    metrics: ["lvrtRideThroughPass", "pllPhaseJumpDeg", "rocofHzPerSec", "postFaultRecoveryMs"],
    complianceStandards: ["IEEE 2800-2022", "NERC PRC-024-3", "EN 50549"],
    description: "EMT sweep evaluating inverter-based resource low-voltage ride-through across weak-grid SCR regimes.",
  },
  {
    id: "opendss-hosting",
    domain: "Distribution Grid (DER Hosting Capacity)",
    tier: "1A",
    languages: ["opendss", "dss", "gridlabd"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 250,
    recommendedProfile: "standard",
    parameters: [
      { name: "pvHostingKw", min: 10, max: 5000, nominal: 500 },
      { name: "evChargerPenetration", min: 0.0, max: 1.0, nominal: 0.25 },
      { name: "voltVarSlope", min: 0.01, max: 0.1, nominal: 0.04 },
    ],
    metrics: ["maxNodeVoltagePu", "reversePowerFlowKw", "transformerLoadingPct", "tapOperationsCount"],
    complianceStandards: ["ANSI C84.1", "IEEE 1547-2018"],
    description: "Stochastic DER hosting-capacity and Volt-VAR control sweep for medium/low-voltage feeders.",
  },

  // --- Tier 1B: Systems Modeling, Co-Simulation & Optimization ---
  {
    id: "modelica-uq",
    domain: "Multi-Domain System Dynamics (Modelica UQ)",
    tier: "1B",
    languages: ["modelica", "mo"],
    defaultStrategy: "sobol",
    maxSamples: 100_000,
    defaultShardSize: 250,
    recommendedProfile: "standard",
    parameters: [
      { name: "ambientTempK", min: 233.15, max: 328.15, nominal: 293.15 },
      { name: "dampingRatio", min: 0.05, max: 0.95, nominal: 0.3 },
      { name: "actuationGain", min: 0.5, max: 2.5, nominal: 1.0 },
    ],
    metrics: ["peakOvershootPct", "settlingTimeSec", "steadyStateError", "energyDissipatedJ"],
    complianceStandards: ["Modelica 3.6", "ISO 26262"],
    description: "High-throughput Modelica DAE uncertainty quantification and Sobol sensitivity sweep.",
  },
  {
    id: "ssp-cosim-uq",
    domain: "FMI/SSP Co-Simulation Uncertainty Quantification",
    tier: "1B",
    languages: ["ssp", "fmu", "modelica"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 200,
    recommendedProfile: "standard",
    parameters: [
      { name: "macroStepSizeMs", min: 1, max: 50, nominal: 10 },
      { name: "plantMassKg", min: 500, max: 2500, nominal: 1200 },
      { name: "controllerKp", min: 0.1, max: 10.0, nominal: 1.5 },
    ],
    metrics: ["coSimEnergyDriftPct", "maxTrackingError", "contractMargin"],
    complianceStandards: ["FMI 3.0", "SSP 1.0"],
    description: "Distributed multi-FMU System Structure & Parameterization (SSP) co-simulation DoE sweep.",
  },
  {
    id: "ampl-scenario-opt",
    domain: "Stochastic Mathematical Programming (AMPL/Pyomo)",
    tier: "1B",
    languages: ["ampl", "mod", "dat"],
    defaultStrategy: "random",
    maxSamples: 100_000,
    defaultShardSize: 500,
    recommendedProfile: "high-memory",
    parameters: [
      { name: "demandMultiplier", min: 0.75, max: 1.4, nominal: 1.0 },
      { name: "fuelPriceUsdPerMmbtu", min: 2.0, max: 18.0, nominal: 4.5 },
      { name: "carbonPriceUsdPerTon", min: 0.0, max: 150.0, nominal: 40.0 },
    ],
    metrics: ["totalSystemCostUsd", "unservedEnergyMwh", "solverGapPct", "shadowPriceMax"],
    complianceStandards: ["MILP Convergence", "NERC Resource Adequacy"],
    description:
      "Scenario-parallel MILP/NLP unit commitment and capacity expansion sweep across price and demand realizations.",
  },
  {
    id: "rlvr-harness-train",
    domain: "Harness-Native RLVR Policy Training & Verifier Burst (Zero-Python)",
    tier: "1B",
    languages: ["modelica", "spice", "scad", "sysml2", "mjcf"],
    defaultStrategy: "random",
    maxSamples: 50_000,
    defaultShardSize: 64,
    recommendedProfile: "high-memory",
    parameters: [
      { name: "groupSize", min: 2, max: 32, nominal: 8 },
      { name: "clipHigh", min: 0.1, max: 0.5, nominal: 0.28 },
      { name: "klBeta", min: 0.001, max: 0.1, nominal: 0.02 },
      { name: "maxTurns", min: 1, max: 16, nominal: 6 },
      { name: "seed", min: 0, max: 100_000, nominal: 42 },
    ],
    metrics: ["meanReward", "passRate", "gate4PassRate", "meanTurns", "tokensPerSec", "klDivergence"],
    complianceStandards: ["ModelScript RLVR v1", "Zero-Python WASM/WebGPU"],
    description:
      "Zero-Python harness-native GRPO/RLVR multi-turn rollout, 4-gate formal verification, and policy burst sweep.",
  },

  // --- Tier 2A: Electronics, EDA & Telecom ---
  {
    id: "spice-pvt",
    domain: "Analog/Mixed-Signal IC (SPICE PVT Corners & Monte Carlo)",
    tier: "2A",
    languages: ["spice", "cir", "sp"],
    defaultStrategy: "random",
    maxSamples: 100_000,
    defaultShardSize: 500,
    recommendedProfile: "standard",
    parameters: [
      { name: "vddVolts", min: 0.72, max: 1.08, nominal: 0.9 },
      { name: "temperatureC", min: -40, max: 125, nominal: 27 },
      { name: "vthShiftMv", min: -45, max: 45, nominal: 0, distribution: "normal" },
    ],
    metrics: ["gainMarginDb", "phaseMarginDeg", "propagationDelayPs", "staticLeakageUw"],
    complianceStandards: ["AEC-Q100", "JEDEC JESD47"],
    description: "Process-Voltage-Temperature (PVT) corner and mismatch Monte Carlo yield sweep for SPICE netlists.",
  },
  {
    id: "kicad-tolerance",
    domain: "PCB & Power Electronics (KiCad Component Tolerance)",
    tier: "2A",
    languages: ["kicad_sch", "kicad_pcb", "spice"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 250,
    recommendedProfile: "standard",
    parameters: [
      { name: "inductorTolerancePct", min: -20, max: 20, nominal: 0, distribution: "normal" },
      { name: "capEsrMohm", min: 5, max: 120, nominal: 25 },
      { name: "traceImpedanceOhm", min: 42.5, max: 57.5, nominal: 50.0 },
    ],
    metrics: ["outputRippleMv", "returnLossDb", "peakComponentTempC", "yieldPassRate"],
    complianceStandards: ["IPC-2221", "IPC-2152", "CISPR 32"],
    description: "Worst-case circuit and signal-integrity tolerance sweep for KiCad schematics and PCB layouts.",
  },
  {
    id: "telecom-rf-siting",
    domain: "Telecom & RF Propagation (5G/LEO Link Budget)",
    tier: "2A",
    languages: ["rf", "matlab", "modelica"],
    defaultStrategy: "sobol",
    maxSamples: 100_000,
    defaultShardSize: 500,
    recommendedProfile: "gpu-a100",
    parameters: [
      { name: "carrierFreqGhz", min: 2.4, max: 39.0, nominal: 28.0 },
      { name: "antennaTiltDeg", min: 0.0, max: 15.0, nominal: 6.0 },
      { name: "rainRateMmHr", min: 0.0, max: 100.0, nominal: 10.0 },
    ],
    metrics: ["sinrDb", "cellEdgeThroughputMbps", "linkAvailabilityPct", "eirpDbm"],
    complianceStandards: ["3GPP TS 38.104", "ITU-R P.618", "FCC Part 30"],
    description: "Large-scale RF propagation, clutter attenuation, and antenna azimuth/tilt siting sweep.",
  },

  // --- Tier 2B: Process, Pipeline & Hydraulics ---
  {
    id: "olga-flow-assurance",
    domain: "Multiphase Flow Assurance (OLGA / Pipe Network)",
    tier: "2B",
    languages: ["olga", "genkey", "modelica"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 100,
    recommendedProfile: "high-memory",
    parameters: [
      { name: "gasOilRatioScfStb", min: 200, max: 4000, nominal: 1200 },
      { name: "waterCutFrac", min: 0.0, max: 0.85, nominal: 0.25 },
      { name: "seabedTempC", min: 2.0, max: 15.0, nominal: 4.0 },
    ],
    metrics: ["slugFrequencyHz", "hydrateSubcoolingC", "arrivalPressureBar", "erosionalVelocityRatio"],
    complianceStandards: ["API RP 14E", "DNV-ST-F101"],
    description: "Transient multiphase slugging, hydrate formation margin, and cooldown flow-assurance sweep.",
  },
  {
    id: "lps-surge",
    domain: "Pipeline Hydraulic Surge & Waterhammer",
    tier: "2B",
    languages: ["lps", "epanet", "modelica"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 250,
    recommendedProfile: "standard",
    parameters: [
      { name: "valveClosureSec", min: 0.5, max: 30.0, nominal: 5.0 },
      { name: "waveSpeedMps", min: 900, max: 1400, nominal: 1150 },
      { name: "pumpInertiaKgM2", min: 5, max: 200, nominal: 40 },
    ],
    metrics: ["maxSurgePressureBar", "minCavitationPressureBar", "surgeVesselMaxLevelM"],
    complianceStandards: ["ASME B31.4", "ASME B31.8", "AWWA M51"],
    description: "Waterhammer transient pressure envelope sweep across pump trip and rapid valve closure scenarios.",
  },

  // --- Tier 2C: Automotive, Rail & CAD/CAE ---
  {
    id: "adas-openscenario",
    domain: "Autonomous Driving & ADAS (OpenSCENARIO / FMI)",
    tier: "2C",
    languages: ["xosc", "xodr", "modelica"],
    defaultStrategy: "sobol",
    maxSamples: 100_000,
    defaultShardSize: 200,
    recommendedProfile: "gpu-a100",
    parameters: [
      { name: "egoSpeedKph", min: 20, max: 130, nominal: 80 },
      { name: "cutInTimeGapSec", min: 0.4, max: 2.5, nominal: 1.2 },
      { name: "roadFrictionMu", min: 0.2, max: 1.0, nominal: 0.85 },
    ],
    metrics: ["minTimeToCollisionSec", "collisionOccurred", "maxDecelMps2", "aebActivationLatencyMs"],
    complianceStandards: ["ISO 21448 (SOTIF)", "UN R157", "Euro NCAP"],
    description:
      "Concrete logical-scenario sweep over ASAM OpenSCENARIO traffic cut-in and weather friction envelopes.",
  },
  {
    id: "gensys-homologation",
    domain: "Rail Vehicle Dynamics & Homologation (Gensys)",
    tier: "2C",
    languages: ["gensys", "simpack", "modelica"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 200,
    recommendedProfile: "high-memory",
    parameters: [
      { name: "cantDeficiencyMm", min: -50, max: 180, nominal: 100 },
      { name: "railConicity", min: 0.05, max: 0.45, nominal: 0.2 },
      { name: "crosswindSpeedMps", min: 0, max: 35, nominal: 15 },
    ],
    metrics: ["derailmentQuotientYOverQ", "trackShiftForceKn", "lateralAccelMps2", "wheelUnloadingPct"],
    complianceStandards: ["EN 14363", "UIC 518", "FRA 49 CFR 213"],
    description:
      "Multi-body rail homologation sweep covering curve negotiation, hunting stability, and crosswind safety.",
  },
  {
    id: "cad-cae-parametric",
    domain: "Parametric CAD/FEA/CFD Structural & Aero Sweep",
    tier: "2C",
    languages: ["calculix", "su2", "openfoam", "step"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 100,
    recommendedProfile: "hpc-mpi-64",
    parameters: [
      { name: "wallThicknessMm", min: 1.5, max: 12.0, nominal: 4.5 },
      { name: "angleOfAttackDeg", min: -5.0, max: 18.0, nominal: 4.0 },
      { name: "appliedLoadN", min: 500, max: 15000, nominal: 5000 },
    ],
    metrics: ["maxVonMisesStressPa", "maxDisplacementM", "liftToDragRatio", "safetyFactor"],
    complianceStandards: ["ASME BPVC", "MIL-HDBK-5", "NASA-STD-5001"],
    description: "Distributed parametric FEA/CFD DoE sweep for surrogate ROM generation and structural optimization.",
  },

  // --- Tier 3: Nuclear, Pharma & Hydrology/Climate ---
  {
    id: "nuclear-bepu-wilks",
    domain: "Nuclear Thermal-Hydraulics (BEPU Wilks Non-Parametric)",
    tier: "3",
    languages: ["relap5", "trace", "modelica"],
    defaultStrategy: "random",
    maxSamples: 100_000,
    defaultShardSize: 100,
    recommendedProfile: "high-memory",
    parameters: [
      { name: "decayHeatMultiplier", min: 0.92, max: 1.08, nominal: 1.0, distribution: "normal" },
      { name: "breakAreaRatio", min: 0.05, max: 1.0, nominal: 0.5 },
      { name: "fuelGapConductanceW", min: 2500, max: 8500, nominal: 5000 },
    ],
    metrics: ["peakCladdingTempK", "minDnbr", "maxContainmentPressureBar", "oxidationFracPct"],
    complianceStandards: ["10 CFR 50.46", "US NRC RG 1.157", "IAEA SSG-2"],
    description: "Best-Estimate Plus Uncertainty (BEPU) Wilks order-statistic LOCA/transient licensing sweep.",
  },
  {
    id: "pharma-poppk",
    domain: "Pharmacometrics & QSP (PopPK/PD Virtual Cohort)",
    tier: "3",
    languages: ["nmtran", "sbml", "modelica"],
    defaultStrategy: "random",
    maxSamples: 100_000,
    defaultShardSize: 500,
    recommendedProfile: "standard",
    parameters: [
      { name: "bodyWeightKg", min: 42, max: 135, nominal: 72, distribution: "normal" },
      { name: "clearanceLPerHr", min: 1.5, max: 18.0, nominal: 6.2, distribution: "log-uniform" },
      { name: "doseMg", min: 25, max: 400, nominal: 100 },
    ],
    metrics: ["auc0InfMgHrPerL", "cMaxMgPerL", "tMaxHr", "targetOccupancyPct"],
    complianceStandards: ["FDA 21 CFR Part 11", "ICH E4", "EMA PopPK Guideline"],
    description:
      "Virtual patient cohort Population PK/PD Monte Carlo simulation for dose-exposure-response evaluation.",
  },
  {
    id: "water-climate-ensemble",
    domain: "Hydrology & Climate Ensemble (Flood/Watershed)",
    tier: "3",
    languages: ["hecras", "swmm", "epanet", "modelica"],
    defaultStrategy: "lhs",
    maxSamples: 100_000,
    defaultShardSize: 250,
    recommendedProfile: "high-memory",
    parameters: [
      { name: "precipIntensityMmHr", min: 10, max: 250, nominal: 65 },
      { name: "manningsRoughnessN", min: 0.015, max: 0.12, nominal: 0.045 },
      { name: "antecedentSoilMoisture", min: 0.1, max: 0.95, nominal: 0.5 },
    ],
    metrics: ["peakDischargeCms", "maxInundationDepthM", "damFreeboardM", "csoOverflowVolumeM3"],
    complianceStandards: ["FEMA NFIP", "EU Floods Directive 2007/60/EC"],
    description: "Multi-model climate ensemble watershed runoff and urban flood inundation probability sweep.",
  },
];

const TEMPLATE_BY_ID = new Map<string, DomainSweepTemplate>(
  DOMAIN_SWEEP_TEMPLATES.map((template) => [template.id, template]),
);

/**
 * Looks up a registered domain sweep template by ID.
 */
export function getDomainSweepTemplate(id: string): DomainSweepTemplate | undefined {
  return TEMPLATE_BY_ID.get(id);
}

/**
 * Computes a deterministic Slurm/K8s array shard plan for a batch sweep.
 */
export function computeShardPlan(sampleCount: number, shardSize = 250, maxParallelShards?: number): ShardPlan {
  if (typeof sampleCount !== "number" || !Number.isFinite(sampleCount) || sampleCount < 1) {
    throw new Error("Invalid sampleCount: must be a finite number >= 1.");
  }
  if (typeof shardSize !== "number" || !Number.isFinite(shardSize) || shardSize < 1) {
    throw new Error("Invalid shardSize: must be a finite number >= 1.");
  }

  const totalSamples = Math.floor(sampleCount);
  const effectiveShardSize = Math.floor(shardSize);
  const totalShards = Math.ceil(totalSamples / effectiveShardSize);

  const shards: ShardSlice[] = [];
  for (let shardIndex = 0; shardIndex < totalShards; shardIndex++) {
    const startSample = shardIndex * effectiveShardSize;
    const endSample = Math.min(totalSamples - 1, startSample + effectiveShardSize - 1);
    shards.push({
      shardIndex,
      startSample,
      endSample,
      count: endSample - startSample + 1,
    });
  }

  const arrayRange = totalShards === 1 ? "0" : `0-${totalShards - 1}`;
  let arrayThrottle: number | undefined;
  if (typeof maxParallelShards === "number" && Number.isFinite(maxParallelShards)) {
    arrayThrottle = Math.max(1, Math.min(10000, Math.floor(maxParallelShards)));
  }

  return {
    totalShards,
    shardSize: effectiveShardSize,
    arrayRange,
    arrayThrottle,
    shards,
  };
}
