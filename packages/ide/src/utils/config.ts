// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";

export type LanguageMaturityTier = "beta" | "alpha" | "pre-alpha";

export const LANGUAGE_MATURITY_MAP: Record<string, LanguageMaturityTier> = {
  // Alpha (121 languages — derived from languages/*/package.json#modelscript.tier)
  acsl: "alpha",
  adams: "alpha",
  ampl: "alpha",
  apdl: "alpha",
  apt: "alpha",
  arinc429: "alpha",
  asm: "alpha",
  asn1: "alpha",
  atopile: "alpha",
  atp: "alpha",
  bufr: "alpha",
  c: "alpha",
  cantera: "alpha",
  ccsds: "alpha",
  cea: "alpha",
  cgmes: "alpha",
  chemkin: "alpha",
  cif: "alpha",
  comtrade: "alpha",
  "cplex-lp": "alpha",
  csmp: "alpha",
  csv: "alpha",
  datcom: "alpha",
  doe2: "alpha",
  dxf: "alpha",
  dynamo: "alpha",
  easy5: "alpha",
  edif: "alpha",
  endf6: "alpha",
  energyplus: "alpha",
  epanet: "alpha",
  esl: "alpha",
  esterel: "alpha",
  fiber: "alpha",
  fits: "alpha",
  gams: "alpha",
  gaussian: "alpha",
  gcode: "alpha",
  gdsii: "alpha",
  gensys: "alpha",
  gerber: "alpha",
  gpss: "alpha",
  grib: "alpha",
  gtsuite: "alpha",
  hdf4: "alpha",
  "hec-hms": "alpha",
  hec1: "alpha",
  hec2: "alpha",
  ibis: "alpha",
  "ieee-cdf": "alpha",
  iges: "alpha",
  ihex: "alpha",
  irig106: "alpha",
  "iucr-cif": "alpha",
  "jcamp-dx": "alpha",
  jedec: "alpha",
  jsbsim: "alpha",
  kicad: "alpha",
  lps: "alpha",
  lsdyna: "alpha",
  lustre: "alpha",
  magicdraw: "alpha",
  mcnp: "alpha",
  melcor: "alpha",
  mlxtran: "alpha",
  modelica: "alpha",
  modelscript: "alpha",
  molfile: "alpha",
  mps: "alpha",
  "nasa-cdf": "alpha",
  nec2: "alpha",
  netcdf: "alpha",
  nmea0183: "alpha",
  nmodl: "alpha",
  nmtran: "alpha",
  obj: "alpha",
  olga: "alpha",
  oneliner: "alpha",
  opendrive: "alpha",
  openscenario: "alpha",
  owl2: "alpha",
  plot3d: "alpha",
  powerfactory: "alpha",
  pscad: "alpha",
  pslf: "alpha",
  psse: "alpha",
  qif: "alpha",
  relap5: "alpha",
  reqif: "alpha",
  rinex: "alpha",
  rocets: "alpha",
  scad: "alpha",
  scale: "alpha",
  scl: "alpha",
  sdl: "alpha",
  segy: "alpha",
  sel: "alpha",
  simpack: "alpha",
  simscript: "alpha",
  simulink: "alpha",
  sinda: "alpha",
  slam: "alpha",
  smiles: "alpha",
  spice: "alpha",
  srec: "alpha",
  ssp: "alpha",
  step: "alpha",
  stl: "alpha",
  swmm: "alpha",
  sysml2: "alpha",
  touchstone: "alpha",
  tough: "alpha",
  trasys: "alpha",
  trnsys: "alpha",
  twentysim: "alpha",
  urdf: "alpha",
  usd: "alpha",
  "usgs-dem": "alpha",
  verilog: "alpha",
  vhdl: "alpha",
  waterml: "alpha",

  // Pre-Alpha (49 languages — derived from languages/*/package.json#modelscript.tier)
  antimony: "pre-alpha",
  aspen: "pre-alpha",
  automationml: "pre-alpha",
  autosar: "pre-alpha",
  bngl: "pre-alpha",
  c37118: "pre-alpha",
  cellml: "pre-alpha",
  cfd: "pre-alpha",
  cyme: "pre-alpha",
  "dicom-rt": "pre-alpha",
  dnp3: "pre-alpha",
  eclipse: "pre-alpha",
  fea: "pre-alpha",
  febio: "pre-alpha",
  fortran: "pre-alpha",
  genbank: "pre-alpha",
  gproms: "pre-alpha",
  gridlabd: "pre-alpha",
  gtfs: "pre-alpha",
  "hec-ras": "pre-alpha",
  iec104: "pre-alpha",
  igtl: "pre-alpha",
  landgem: "pre-alpha",
  las: "pre-alpha",
  matpower: "pre-alpha",
  modflow: "pre-alpha",
  nifti: "pre-alpha",
  ocpp: "pre-alpha",
  openadr: "pre-alpha",
  opendss: "pre-alpha",
  opensim: "pre-alpha",
  optical: "pre-alpha",
  oscal: "pre-alpha",
  pdb: "pre-alpha",
  phreeqc: "pre-alpha",
  plcopen: "pre-alpha",
  plscadd: "pre-alpha",
  powerworld: "pre-alpha",
  pypsa: "pre-alpha",
  ran: "pre-alpha",
  rtds: "pre-alpha",
  sbml: "pre-alpha",
  sbol: "pre-alpha",
  sedml: "pre-alpha",
  sima: "pre-alpha",
  sparql: "pre-alpha",
  "three-mf": "pre-alpha",
  topas: "pre-alpha",
  "verilog-a": "pre-alpha",

  // Aliases & domain variants
  sysml: "alpha",
  openscad: "alpha",
  owl: "alpha",
  openfoam: "pre-alpha",
  aml: "pre-alpha",
  caex: "pre-alpha",
  vhdlams: "pre-alpha",
  verilogams: "pre-alpha",
  bondgraph: "pre-alpha",
  smv: "pre-alpha",
};

export function getLanguageMaturity(languageId: string): LanguageMaturityTier {
  return LANGUAGE_MATURITY_MAP[languageId.toLowerCase()] ?? "pre-alpha";
}

export function getLanguageMaturityBadge(languageId: string): string {
  const tier = getLanguageMaturity(languageId);
  if (tier === "beta") return "🟢 Beta";
  if (tier === "alpha") return "🟡 Alpha";
  return "🧪 Pre-Alpha";
}

export function getLanguageMaturityTierSetting(): LanguageMaturityTier {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.languages");
    const tier = cfg?.get<string>("maturityTier");
    if (tier === "stable") {
      return "beta";
    }
    if (tier === "beta" || tier === "alpha" || tier === "pre-alpha") {
      return tier;
    }
    if (tier === "experimental" || tier === "all") {
      return "pre-alpha";
    }
  } catch {
    // Fallback
  }
  return "pre-alpha";
}

export function isLanguageEnabled(languageId: string): boolean {
  try {
    const id = languageId.toLowerCase();
    const langCfg = vscode.workspace?.getConfiguration?.(`modelscript.languages.${id}`);
    const inspect = langCfg?.inspect<boolean>("enabled");
    const explicit =
      inspect?.workspaceFolderValue ??
      inspect?.workspaceValue ??
      inspect?.globalValue ??
      langCfg?.get<boolean>("enabled");
    if (typeof explicit === "boolean") {
      return explicit;
    }
    const minTier = getLanguageMaturityTierSetting();
    const langTier = getLanguageMaturity(id);
    const rank: Record<LanguageMaturityTier, number> = { beta: 3, alpha: 2, "pre-alpha": 1 };
    return rank[langTier] >= rank[minTier];
  } catch {
    return true;
  }
}

export type FeatureChannel = "stable" | "preview" | "experimental" | "dev";

export interface ModelScriptFeatureFlags {
  codeLensSimulate: boolean;
  experiments: boolean;
  formalVerification: boolean;
  caeWorkbench: boolean;
  coSimulation: boolean;
  historian: boolean;
  cloudCompute: boolean;
  digitalThread: boolean;
  polyglotProjection: boolean;
  scaffolding: boolean;
  aiCopilot: boolean;
  trainingStudio: boolean;
  demos: boolean;
}

export const FEATURE_MIN_CHANNEL: Record<keyof ModelScriptFeatureFlags, FeatureChannel> = {
  codeLensSimulate: "stable",
  experiments: "preview",
  formalVerification: "preview",
  caeWorkbench: "preview",
  coSimulation: "experimental",
  historian: "dev",
  cloudCompute: "dev",
  digitalThread: "experimental",
  polyglotProjection: "experimental",
  scaffolding: "experimental",
  aiCopilot: "experimental",
  trainingStudio: "experimental",
  demos: "dev",
};

export const FEATURE_LABELS: Record<
  keyof ModelScriptFeatureFlags,
  { label: string; description: string; channel: FeatureChannel }
> = {
  codeLensSimulate: {
    label: "Simulate & Study CodeLens",
    description: "Inline '▶ Simulate' and '▶ Run Study' CodeLens actions above declarations",
    channel: "stable",
  },
  experiments: {
    label: "Experiments & Studies View",
    description: "Sidebar view for simulation experiments, parameter sweeps, and study configurations",
    channel: "preview",
  },
  formalVerification: {
    label: "Formal Verification & DAE Proofs",
    description: "Contract checking, DAE structural singularity proofs, MC/DC & reachability",
    channel: "preview",
  },
  caeWorkbench: {
    label: "CAE Mesh & Study Workbench",
    description: "CAD -> FEA/CFD mesh discretization (.inp, .su2) and simulation study generation",
    channel: "preview",
  },
  coSimulation: {
    label: "FMI Co-Simulation & MQTT",
    description: "Multi-FMU Co-Simulation Orchestrator and live MQTT participants view",
    channel: "experimental",
  },
  historian: {
    label: "Telemetry Historian & Session Replay",
    description: "TimescaleDB and local time-series telemetry historian recording and replay",
    channel: "dev",
  },
  cloudCompute: {
    label: "Cloud HPC Job Dispatch",
    description: "Remote cloud simulation job execution, queue management, and status bar telemetry",
    channel: "experimental",
  },
  digitalThread: {
    label: "Cross-Domain Digital Thread",
    description: "Live cross-domain parameter twin alignment, hover links, and synchronization",
    channel: "experimental",
  },
  polyglotProjection: {
    label: "Polyglot Model Projection",
    description: "Cross-language model projection and 3D Polyglot Visualizer",
    channel: "experimental",
  },
  scaffolding: {
    label: "Multi-Domain Scaffolding",
    description: "Generate linked OpenSCAD, Modelica, and FEA models from SysML v2 parts",
    channel: "experimental",
  },
  aiCopilot: {
    label: "AI Copilot & Closed-Loop Synthesis",
    description: "ModelScript AI Copilot sidebar view and compiler-in-the-loop synthesis",
    channel: "experimental",
  },
  trainingStudio: {
    label: "Dynamic-m Training Studio",
    description: "Zonotope test-time compute dial, RLVR reward gates, and DiskANN memory sidebar view",
    channel: "experimental",
  },
  demos: {
    label: "Vertical Showcase Demos",
    description: "Reachability flowpipe comparison and vertical verification showcases",
    channel: "dev",
  },
};

const CHANNEL_RANK: Record<FeatureChannel, number> = {
  stable: 1,
  preview: 2,
  experimental: 3,
  dev: 4,
};

export function getFeatureChannelSetting(): FeatureChannel {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.features");
    const ch = cfg?.get<string>("channel");
    if (ch === "stable" || ch === "preview" || ch === "experimental" || ch === "dev") {
      return ch;
    }
  } catch {
    // Fallback
  }
  return "stable";
}

export function isFeatureEnabled(featureKey: keyof ModelScriptFeatureFlags): boolean {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.features");
    const inspect = cfg?.inspect<boolean>(featureKey);
    const explicit = inspect?.workspaceFolderValue ?? inspect?.workspaceValue ?? inspect?.globalValue;
    if (typeof explicit === "boolean") {
      return explicit;
    }
    // Cloud HPC and Historian are disabled by default unless explicitly enabled in configuration
    if (featureKey === "cloudCompute" || featureKey === "historian") {
      return false;
    }
    const channel = getFeatureChannelSetting();
    return CHANNEL_RANK[channel] >= CHANNEL_RANK[FEATURE_MIN_CHANNEL[featureKey]];
  } catch {
    if (featureKey === "cloudCompute" || featureKey === "historian") {
      return false;
    }
    return CHANNEL_RANK["stable"] >= CHANNEL_RANK[FEATURE_MIN_CHANNEL[featureKey]];
  }
}

export function getResolvedFeatureFlags(): ModelScriptFeatureFlags & { channel: FeatureChannel } {
  const channel = getFeatureChannelSetting();
  return {
    channel,
    codeLensSimulate: isFeatureEnabled("codeLensSimulate"),
    experiments: isFeatureEnabled("experiments"),
    formalVerification: isFeatureEnabled("formalVerification"),
    caeWorkbench: isFeatureEnabled("caeWorkbench"),
    coSimulation: isFeatureEnabled("coSimulation"),
    historian: isFeatureEnabled("historian"),
    cloudCompute: isFeatureEnabled("cloudCompute"),
    digitalThread: isFeatureEnabled("digitalThread"),
    polyglotProjection: isFeatureEnabled("polyglotProjection"),
    scaffolding: isFeatureEnabled("scaffolding"),
    aiCopilot: isFeatureEnabled("aiCopilot"),
    trainingStudio: isFeatureEnabled("trainingStudio"),
    demos: isFeatureEnabled("demos"),
  };
}

/**
 * Synchronizes resolved feature flags to VS Code `setContext` keys (`modelscript.feature.<name>`)
 * so that `package.json` `when` clauses dynamically show/hide views and menu items.
 */
export async function syncFeatureContextKeys(): Promise<void> {
  try {
    const flags = getResolvedFeatureFlags();
    await vscode.commands?.executeCommand?.("setContext", "modelscript.feature.channel", flags.channel);
    const keys: (keyof ModelScriptFeatureFlags)[] = [
      "codeLensSimulate",
      "experiments",
      "formalVerification",
      "caeWorkbench",
      "coSimulation",
      "cloudCompute",
      "digitalThread",
      "polyglotProjection",
      "scaffolding",
      "aiCopilot",
      "trainingStudio",
      "demos",
    ];
    for (const key of keys) {
      await vscode.commands?.executeCommand?.("setContext", `modelscript.feature.${key}`, flags[key]);
    }
  } catch {
    // Ignore outside VS Code extension host
  }
}

export function shouldShowMaturityBadges(): boolean {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.languages");
    return cfg?.get<boolean>("showMaturityBadges") ?? true;
  } catch {
    return true;
  }
}

export function getStatusBarConfig(): {
  visibility: "always" | "whenActive" | "never";
  showCloudStatus: boolean;
  showSocialFeed: boolean;
} {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.ui.statusBar");
    const rawVisibility = cfg?.get<string>("visibility") ?? "relevantOnly";
    const visibility: "always" | "whenActive" | "never" =
      rawVisibility === "always"
        ? "always"
        : rawVisibility === "hidden" || rawVisibility === "never"
          ? "never"
          : "whenActive";
    const demosEnabled = isFeatureEnabled("demos");
    const cloudEnabled = isFeatureEnabled("cloudCompute");
    const showCloudStatus = (cfg?.get<boolean>("showCloudStatus") ?? false) && cloudEnabled;
    const showSocialFeed = (cfg?.get<boolean>("showSocialFeed") ?? false) && demosEnabled;
    return { visibility, showCloudStatus, showSocialFeed };
  } catch {
    return { visibility: "whenActive", showCloudStatus: false, showSocialFeed: false };
  }
}

/**
 * Returns the configured or default ModelScript API base URL.
 */
export function getApiBaseUrl(): string {
  try {
    const config = vscode.workspace?.getConfiguration?.("modelscript");
    const custom = config?.get<string>("apiUrl");
    if (custom && typeof custom === "string" && custom.trim().length > 0) {
      return custom.trim().replace(/\/+$/, "");
    }
  } catch {
    // Fallback if running outside VS Code extension host (e.g. unit tests)
  }
  return "https://modelscript.net/api/v1";
}

/**
 * Returns the configured or default Cloud HPC API base URL.
 */
export function getCloudApiUrl(): string {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.cloud");
    const custom = cfg?.get<string>("apiUrl") || cfg?.get<string>("apiBaseUrl");
    if (custom && typeof custom === "string" && custom.trim().length > 0) {
      return custom.trim().replace(/\/+$/, "");
    }
  } catch {
    // Fallback
  }
  return getApiBaseUrl();
}

/**
 * Returns the configured Cloud status bar poll interval in milliseconds (0 disables polling).
 */
export function getCloudPollIntervalMs(): number {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.cloud");
    const ms = cfg?.get<number>("pollIntervalMs");
    if (typeof ms === "number" && ms >= 0) {
      return ms;
    }
    const sec = cfg?.get<number>("pollIntervalSeconds");
    if (typeof sec === "number" && sec >= 0) {
      return sec * 1000;
    }
  } catch {
    // Fallback
  }
  return 60000;
}

/**
 * Returns the configured or default Co-Simulation MQTT WebSocket URL.
 */
export function getMqttWsUrl(): string {
  try {
    const cosimCfg = vscode.workspace?.getConfiguration?.("modelscript.cosim");
    const customCosim =
      cosimCfg?.get<string>("mqttWsUrl") ||
      cosimCfg?.get<string>("mqttBrokerUrl") ||
      cosimCfg?.get<string>("brokerUrl");
    if (customCosim && typeof customCosim === "string" && customCosim.trim().length > 0) {
      return customCosim.trim();
    }
    const mqttCfg = vscode.workspace?.getConfiguration?.("modelscript.mqtt");
    const customMqtt = mqttCfg?.get<string>("brokerUrl");
    if (customMqtt && typeof customMqtt === "string" && customMqtt.trim().length > 0) {
      return customMqtt.trim();
    }
  } catch {
    // Fallback
  }
  return "wss://modelscript.net/mqtt";
}

function normalizeModelScriptBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/api/v1") || trimmed.endsWith("/registry")) {
    return trimmed;
  }
  return `${trimmed}/api/v1`;
}

/**
 * Returns the configured or default ModelScript Package Registry API base URL (ending in `/api/v1`).
 */
export function getRegistryUrl(): string {
  try {
    const regCfg = vscode.workspace?.getConfiguration?.("modelscript.registry");
    const inspect = regCfg?.inspect<string>("url");
    const explicitRegUrl = inspect?.workspaceFolderValue ?? inspect?.workspaceValue ?? inspect?.globalValue;
    if (explicitRegUrl && typeof explicitRegUrl === "string" && explicitRegUrl.trim().length > 0) {
      return normalizeModelScriptBaseUrl(explicitRegUrl);
    }
    const rootCfg = vscode.workspace?.getConfiguration?.("modelscript");
    const legacyInspect = rootCfg?.inspect<string>("registryUrl");
    const explicitLegacy =
      legacyInspect?.workspaceFolderValue ?? legacyInspect?.workspaceValue ?? legacyInspect?.globalValue;
    if (explicitLegacy && typeof explicitLegacy === "string" && explicitLegacy.trim().length > 0) {
      return normalizeModelScriptBaseUrl(explicitLegacy);
    }
    const apiInspect = rootCfg?.inspect<string>("apiUrl");
    const explicitApiUrl = apiInspect?.workspaceFolderValue ?? apiInspect?.workspaceValue ?? apiInspect?.globalValue;
    if (explicitApiUrl && typeof explicitApiUrl === "string" && explicitApiUrl.trim().length > 0) {
      return normalizeModelScriptBaseUrl(explicitApiUrl);
    }
  } catch {
    // Fallback
  }
  return "https://modelscript.net/api/v1";
}

/**
 * Returns user-configured simulation defaults from `modelscript.simulation.*`.
 */
export function getSimulationDefaults(): {
  solver: string;
  stopTime: number;
  intervals: number;
  tolerance: number;
  executionTarget: string;
} {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.simulation");
    return {
      solver: cfg?.get<string>("defaultSolver") ?? "dopri5",
      stopTime: cfg?.get<number>("defaultStopTime") ?? 10.0,
      intervals: cfg?.get<number>("defaultIntervals") ?? 500,
      tolerance: cfg?.get<number>("defaultTolerance") ?? 1e-6,
      executionTarget: cfg?.get<string>("executionTarget") ?? "auto",
    };
  } catch {
    return {
      solver: "dopri5",
      stopTime: 10.0,
      intervals: 500,
      tolerance: 1e-6,
      executionTarget: "auto",
    };
  }
}

/**
 * Returns user-configured diagram layout and rendering preferences from `modelscript.diagram.*`.
 */
export function getDiagramConfig(): {
  defaultLayoutDirection: string;
  routingStyle: string;
  showGrid: boolean;
  snapToGrid: boolean;
  colorTheme: string;
  lodThreshold: number;
} {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.diagram");
    return {
      defaultLayoutDirection: cfg?.get<string>("defaultLayoutDirection") ?? "LR",
      routingStyle: cfg?.get<string>("routingStyle") ?? "orthogonal",
      showGrid: cfg?.get<boolean>("showGrid") ?? true,
      snapToGrid: cfg?.get<boolean>("snapToGrid") ?? true,
      colorTheme: cfg?.get<string>("colorTheme") ?? "matchEditor",
      lodThreshold: cfg?.get<number>("lodThreshold") ?? 250,
    };
  } catch {
    return {
      defaultLayoutDirection: "LR",
      routingStyle: "orthogonal",
      showGrid: true,
      snapToGrid: true,
      colorTheme: "matchEditor",
      lodThreshold: 250,
    };
  }
}

/**
 * Builds the `modelscript/updateSettings` payload to keep the LSP server in sync with VS Code settings.
 */
export function buildLspSettingsPayload(languageIds: string[] = Object.keys(LANGUAGE_MATURITY_MAP)): {
  features: ModelScriptFeatureFlags & { channel: FeatureChannel };
  languages: {
    maturityTier: "all" | "betaAndStable" | "stableOnly";
    enabledOverrides: Record<string, boolean>;
  };
  codeLens: {
    enabled: boolean;
    simulate: boolean;
    diagram: boolean;
    verification: "all" | "problemsOnly" | "off" | boolean;
    polyglotLinks: boolean;
    cadMetrics: boolean;
    fileConversions: boolean;
  };
  inlayHints: {
    enabled: boolean;
    unitsAndBounds: boolean;
    formalProofBadges: boolean;
    variabilityPrefixes: boolean;
  };
  diagnostics: {
    enabled: boolean;
    maxNumberOfProblems: number;
    disabledRules: string[];
    crossDomainDrift: "error" | "warning" | "information" | "off";
    lintProfile: "default" | "relaxed" | "strict" | "misra";
    unnecessaryAsHint: boolean;
    formalVerificationOnSave: boolean;
    daeSingularityCheck: boolean;
  };
} {
  const features = getResolvedFeatureFlags();
  const langCfg = vscode.workspace?.getConfiguration?.("modelscript.languages");
  const rawTier = langCfg?.get<string>("maturityTier") ?? "experimental";
  const maturityTier: "all" | "betaAndStable" | "stableOnly" =
    rawTier === "stable" || rawTier === "stableOnly"
      ? "stableOnly"
      : rawTier === "beta" || rawTier === "betaAndStable"
        ? "betaAndStable"
        : "all";

  const enabledOverrides: Record<string, boolean> = {};
  for (const id of languageIds) {
    const inspected = langCfg?.inspect<boolean>(`${id}.enabled`);
    const explicit = inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
    if (typeof explicit === "boolean") {
      enabledOverrides[id.toLowerCase()] = explicit;
    }
  }

  const clCfg = vscode.workspace?.getConfiguration?.("modelscript.codeLens");
  const ihCfg = vscode.workspace?.getConfiguration?.("modelscript.inlayHints");
  const diagCfg = vscode.workspace?.getConfiguration?.("modelscript.diagnostics");

  const rawVerif = clCfg?.get<string | boolean>("verification");
  const verification: "all" | "problemsOnly" | "off" | boolean =
    rawVerif === "all" || rawVerif === "problemsOnly" || rawVerif === "off" || typeof rawVerif === "boolean"
      ? rawVerif
      : features.formalVerification
        ? "problemsOnly"
        : "off";

  const rawDrift = diagCfg?.get<string>("crossDomainDrift");
  const crossDomainDrift: "error" | "warning" | "information" | "off" =
    rawDrift === "error" || rawDrift === "warning" || rawDrift === "information" || rawDrift === "off"
      ? rawDrift
      : "warning";

  const rawLintProfile = diagCfg?.get<string>("lintProfile");
  const lintProfile: "default" | "relaxed" | "strict" | "misra" =
    rawLintProfile === "relaxed" || rawLintProfile === "strict" || rawLintProfile === "misra"
      ? rawLintProfile
      : "default";

  return {
    features,
    languages: {
      maturityTier,
      enabledOverrides,
    },
    codeLens: {
      enabled: clCfg?.get<boolean>("enabled") ?? true,
      simulate: (clCfg?.get<boolean>("simulate") ?? true) && features.codeLensSimulate,
      diagram: clCfg?.get<boolean>("diagram") ?? false,
      verification,
      polyglotLinks: (clCfg?.get<boolean>("polyglotLinks") ?? false) && features.digitalThread,
      cadMetrics: clCfg?.get<boolean>("cadMetrics") ?? false,
      fileConversions: clCfg?.get<boolean>("fileConversions") ?? false,
    },
    inlayHints: {
      enabled: ihCfg?.get<boolean>("enabled") ?? true,
      unitsAndBounds: ihCfg?.get<boolean>("unitsAndBounds") ?? ihCfg?.get<boolean>("units") ?? true,
      formalProofBadges: ihCfg?.get<boolean>("formalProofBadges") ?? false,
      variabilityPrefixes: ihCfg?.get<boolean>("variabilityPrefixes") ?? true,
    },
    diagnostics: {
      enabled: diagCfg?.get<boolean>("enabled") ?? true,
      maxNumberOfProblems: diagCfg?.get<number>("maxNumberOfProblems") ?? 250,
      disabledRules: diagCfg?.get<string[]>("disabledRules") ?? [],
      crossDomainDrift,
      lintProfile,
      unnecessaryAsHint: diagCfg?.get<boolean>("unnecessaryAsHint") ?? false,
      formalVerificationOnSave: diagCfg?.get<boolean>("formalVerificationOnSave") ?? false,
      daeSingularityCheck: diagCfg?.get<boolean>("daeSingularityCheck") ?? true,
    },
  };
}

/**
 * Returns whether strict air-gapped / offline operation is active.
 * When enabled, all default phone-home network traffic to external public endpoints (modelscript.net, modelscript.org) is blocked.
 */
export function isAirgapped(): boolean {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.network");
    return cfg?.get<boolean>("airgapped") ?? false;
  } catch {
    return false;
  }
}

/**
 * Returns the list of explicitly configured trusted parent origins allowed to communicate
 * with ModelScript Studio via postMessage (e.g. ['https://network.internal.corp']).
 */
export function getTrustedOrigins(): string[] {
  try {
    const cfg = vscode.workspace?.getConfiguration?.("modelscript.security");
    const origins = cfg?.get<string[]>("trustedOrigins");
    if (Array.isArray(origins)) {
      return origins.map((o) => (typeof o === "string" ? o.trim() : "")).filter(Boolean);
    }
  } catch {
    // Fallback
  }
  return [];
}
