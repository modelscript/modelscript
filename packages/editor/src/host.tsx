// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Host context abstraction for `@modelscript/editor`.
 *
 * Decouples visual/code editor workbenches from app-shell contexts (`Theme`,
 * `FeatureFlags`, `Capabilities`, `ModelingPreferences`, `Toast`, `api.ts`,
 * `react-router-dom`, and `virtual:modelscript-language-ui`) so the exact same
 * editor workbench can mount in `apps/web`, the single-language dev editor,
 * docs embeds, and automated tests.
 */

import React, { createContext, useContext, useEffect, useLayoutEffect } from "react";
import { setActiveEditorLspTransport, type EditorLspTransport } from "./transport.js";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface EditorCapabilities {
  localSimulation?: boolean;
  cloudSimulation?: boolean;
  aiAssistant?: boolean;
  collaboration?: boolean;
  fmuExport?: boolean;
  cadViewer?: boolean;
  hasCapability?: (name: string) => boolean;
  [key: string]: unknown;
}

export interface EditorModelingPreferences {
  theme?: "dark" | "light";
  fontSize?: number;
  wordWrap?: "on" | "off";
  minimap?: boolean;
  lineNumbers?: "on" | "off";
  autoSimulate?: boolean;
  [key: string]: unknown;
}

export type EditorToolbarView = "diagram" | "icon" | "3d" | "simulation" | "inspector" | "code" | "*";

export interface EditorLanguageToolbarButton {
  languageId?: string | undefined;
  id: string;
  label: string;
  shortLabel?: string | undefined;
  tooltip?: string | undefined;
  icon?: string | undefined;
  iconSvg?: string | undefined;
  views?: EditorToolbarView[] | undefined;
  targets?: Array<"vscode" | "editor" | "artifact"> | undefined;
  placement?: "primary" | "overflow" | undefined;
  order?: number | undefined;
  kind?: "action" | "toggle" | undefined;
  actionId?: string | undefined;
  command?: string | undefined;
  shortcut?: string | undefined;
  featureFlag?: string | undefined;
}

export interface ResolvedLanguageToolbarButtons {
  primary: EditorLanguageToolbarButton[];
  overflow: EditorLanguageToolbarButton[];
  all: EditorLanguageToolbarButton[];
}

export interface EditorLanguageUiRegistry {
  editorPanels: Record<string, () => Promise<{ default: React.ComponentType<never> }>>;
  artifactPanels: Record<string, () => Promise<{ default: React.ComponentType<never> }>>;
  simulationCards: Array<{
    id: string;
    languageId: string;
    title: string;
    standards?: string[];
    load: () => Promise<{ default: React.ComponentType<never> }>;
  }>;
  stencils: Record<string, Array<{ label: string; className: string; snippet: string; category?: string }>>;
  toolbarButtons: Record<string, EditorLanguageToolbarButton[]>;
}

const LANGUAGE_UI_REGISTRY_SYMBOL = Symbol.for("@modelscript/editor/registeredLanguageUi");

function getGlobalLanguageUi(): EditorLanguageUiRegistry {
  const g = globalThis as Record<symbol, EditorLanguageUiRegistry | undefined>;
  if (!g[LANGUAGE_UI_REGISTRY_SYMBOL]) {
    g[LANGUAGE_UI_REGISTRY_SYMBOL] = {
      editorPanels: {},
      artifactPanels: {},
      simulationCards: [],
      stencils: {},
      toolbarButtons: {},
    };
  }
  return g[LANGUAGE_UI_REGISTRY_SYMBOL]!;
}

/**
 * Registers language UI panels, simulation cards, stencils, and toolbar buttons into `@modelscript/editor`.
 * Called once at boot by `apps/web` (from `virtual:modelscript-language-ui`) or by
 * `scripts/tools/language-editor.ts` (from `virtual:modelscript-editor-lang`).
 */
export function registerEditorLanguageUi(registry: Partial<EditorLanguageUiRegistry>): void {
  const current = getGlobalLanguageUi();
  (globalThis as Record<symbol, EditorLanguageUiRegistry>)[LANGUAGE_UI_REGISTRY_SYMBOL] = {
    editorPanels: registry.editorPanels ?? current.editorPanels,
    artifactPanels: registry.artifactPanels ?? current.artifactPanels,
    simulationCards: registry.simulationCards ?? current.simulationCards,
    stencils: registry.stencils ?? current.stencils,
    toolbarButtons: registry.toolbarButtons ?? current.toolbarButtons,
  };
}

export function getEditorLanguageUi(): EditorLanguageUiRegistry {
  return getGlobalLanguageUi();
}

/**
 * Resolves declarative toolbar buttons for a given `(languageId, activeView)` pair.
 * Enforces an inline cap (`maxPrimary`, default 2) and automatically folds excess
 * primary buttons plus explicit `"overflow"` buttons into the compact overflow menu.
 */
export function resolveLanguageToolbarButtons(
  buttons: readonly EditorLanguageToolbarButton[] | undefined,
  activeView: Exclude<EditorToolbarView, "*">,
  options?: {
    target?: "vscode" | "editor" | "artifact" | undefined;
    maxPrimary?: number | undefined;
    isFeatureEnabled?: ((flag: string) => boolean) | undefined;
  },
): ResolvedLanguageToolbarButtons {
  if (!buttons || buttons.length === 0) {
    return { primary: [], overflow: [], all: [] };
  }

  const target = options?.target ?? "editor";
  const maxPrimary = options?.maxPrimary ?? 2;
  const isFeatureEnabled = options?.isFeatureEnabled;

  const matching = buttons
    .filter((btn) => {
      const targets = btn.targets && btn.targets.length > 0 ? btn.targets : ["editor", "vscode"];
      if (!targets.includes(target)) return false;

      const views = btn.views && btn.views.length > 0 ? btn.views : ["*"];
      if (!views.includes("*") && !views.includes(activeView)) return false;

      if (btn.featureFlag && isFeatureEnabled && !isFeatureEnabled(btn.featureFlag)) {
        return false;
      }

      return true;
    })
    .slice()
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

  const primaryCandidates = matching.filter((b) => (b.placement ?? "primary") === "primary");
  const explicitOverflow = matching.filter((b) => b.placement === "overflow");

  const primary = primaryCandidates.slice(0, Math.max(0, maxPrimary));
  const overflow = [...primaryCandidates.slice(Math.max(0, maxPrimary)), ...explicitOverflow];

  return { primary, overflow, all: matching };
}

/**
 * React hook returning the resolved primary and overflow toolbar buttons for
 * `(languageId, activeView)`, gated by the host's feature flags.
 */
export function useLanguageToolbarButtons(
  languageId: string,
  activeView: Exclude<EditorToolbarView, "*">,
  options?: { target?: "vscode" | "editor" | "artifact"; maxPrimary?: number },
): ResolvedLanguageToolbarButtons {
  const host = useEditorHost();
  const rawButtons = getGlobalLanguageUi().toolbarButtons[languageId];
  return resolveLanguageToolbarButtons(rawButtons, activeView, {
    target: options?.target ?? "editor",
    maxPrimary: options?.maxPrimary ?? 2,
    isFeatureEnabled: host.isFeatureEnabled ? (flag) => Boolean(host.isFeatureEnabled!(flag)) : undefined,
  });
}

export interface EditorToolbarActionEventDetail {
  button: EditorLanguageToolbarButton;
  languageId: string;
  view: Exclude<EditorToolbarView, "*">;
  active?: boolean | undefined;
}

export interface ActiveToolbarContext {
  languageId: string;
  view: Exclude<EditorToolbarView, "*">;
}

let currentActiveToolbarContext: ActiveToolbarContext | null = null;

/** Records the currently active workbench `(languageId, view)` so CommandPalette and other surfaces can query active toolbar buttons. */
export function setActiveToolbarContext(ctx: ActiveToolbarContext | null): void {
  currentActiveToolbarContext = ctx;
}

/** Returns the currently active workbench `(languageId, view)`, or `null` if no editor toolbar is mounted. */
export function getActiveToolbarContext(): ActiveToolbarContext | null {
  return currentActiveToolbarContext;
}

/**
 * Pure matcher for declarative toolbar shortcut strings (e.g. `"Shift+L"`, `"Alt+F"`, `"Mod+Shift+P"`).
 */
export function matchesToolbarShortcut(
  shortcut: string | undefined,
  event: {
    key: string;
    ctrlKey?: boolean | undefined;
    metaKey?: boolean | undefined;
    altKey?: boolean | undefined;
    shiftKey?: boolean | undefined;
  },
): boolean {
  if (!shortcut) return false;
  const parts = shortcut
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return false;

  const keyToken = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1));

  const wantMod = mods.has("mod") || mods.has("cmdorctrl");
  const wantCtrl = mods.has("ctrl") || mods.has("control");
  const wantMeta = mods.has("meta") || mods.has("cmd") || mods.has("command");
  const wantAlt = mods.has("alt") || mods.has("opt") || mods.has("option");
  const wantShift = mods.has("shift");

  const hasCtrl = Boolean(event.ctrlKey);
  const hasMeta = Boolean(event.metaKey);
  const hasAlt = Boolean(event.altKey);
  const hasShift = Boolean(event.shiftKey);

  if (wantMod) {
    if (!hasCtrl && !hasMeta) return false;
  } else {
    if (hasCtrl !== wantCtrl) return false;
    if (hasMeta !== wantMeta) return false;
  }
  if (hasAlt !== wantAlt) return false;
  if (hasShift !== wantShift) return false;

  return event.key.toLowerCase() === keyToken;
}

/**
 * Dispatches a declarative toolbar button click to Editor and active language panels.
 * Fires `editor:toolbar-action` for general handlers and, when `command` uses the
 * `editor:<action>` convention, also dispatches `modelscript:editor-command`.
 */
export function dispatchEditorToolbarAction(
  button: EditorLanguageToolbarButton,
  context: { languageId: string; view: Exclude<EditorToolbarView, "*">; active?: boolean | undefined },
): void {
  if (typeof window === "undefined") return;
  const detail: EditorToolbarActionEventDetail = {
    button,
    languageId: context.languageId,
    view: context.view,
    active: context.active,
  };
  window.dispatchEvent(new CustomEvent<EditorToolbarActionEventDetail>("editor:toolbar-action", { detail }));

  if (button.command?.startsWith("editor:")) {
    const action = button.command.slice("editor:".length);
    window.dispatchEvent(new CustomEvent("modelscript:editor-command", { detail: { action, button } }));
  }
}

export interface EditorHostAdapter {
  /** Active color theme. */
  theme: "dark" | "light";
  /** Optional theme toggle callback. */
  toggleTheme?: (() => void) | undefined;
  /** Feature flag check (defaults to `true` for core/alpha/beta flags and fail-closed `false` for experimental/pre-alpha flags in standalone mode). */
  isFeatureEnabled?: ((flag: string | readonly string[]) => boolean) | undefined;
  /** Raw feature flags map. */
  featureFlags?: Record<string, boolean> | undefined;
  /** Host capabilities map (simulation, cloud, AI, etc.). */
  capabilities?: EditorCapabilities | undefined;
  /** User modeling/editor preferences. */
  modelingPreferences?: EditorModelingPreferences | undefined;
  /** Update user modeling/editor preferences. */
  updateModelingPreferences?: ((patch: Partial<EditorModelingPreferences>) => void) | undefined;
  /** Toast/notification callback. */
  notify?: ((message: string, level?: "info" | "success" | "warning" | "error") => void) | undefined;
  /** Optional injected LSP transport (overrides default WebWorker when provided). */
  lspTransport?: EditorLspTransport | undefined;
  /** Optional base path for the static LSP worker assets (defaults to `"/lsp"`). */
  lspBasePath?: string | undefined;
  /** Disable remote registry/API lookups inside the LSP worker (e.g., static docs builds). */
  disableRemoteLookups?: boolean | undefined;
  /** Enable loading locally staged standard library archives (MSL, SysML, SPICE) even when remote lookups are disabled. */
  enableLocalStdlibs?: boolean | undefined;
  /** Explicit package registry base URL for streaming standard libraries and index.msidx. */
  registryUrl?: string | undefined;
  /** Optional cap on simultaneously cached language parsers inside the LSP worker (docs/embedded mode). */
  maxCachedLanguages?: number | undefined;
  /** Optional single-language lock ID (restricts UI/templates to one language). */
  singleLanguageId?: string | undefined;
  /** Optional shortlink creator for Share modal. */
  createShortLink?:
    | ((payload: {
        code: string;
        dialect?: string;
        title?: string;
        view?: string;
      }) => Promise<{ id?: string; shortCode?: string; url?: string; embedUrl?: string } | null>)
    | undefined;
  /** Optional cloud simulation job result fetcher. */
  getSimulationJobResult?: ((jobId: string) => Promise<Record<string, unknown> | null>) | undefined;
  /** Optional curated example models for welcome/empty states. */
  heroExamples?: Array<Record<string, unknown>> | undefined;
  /** Optional router navigation callback (replaces react-router-dom useNavigate). */
  navigate?: ((path: string) => void) | undefined;
  /** Optional cloud simulation modal renderer provided by host web app. */
  renderCloudSimulationModal?: ((props: Record<string, unknown>) => React.ReactNode) | undefined;
  /** Optional ReqIF viewer renderer provided by host web app. */
  renderReqifViewer?: ((props: Record<string, unknown>) => React.ReactNode) | undefined;
}

const DEFAULT_CAPABILITIES: EditorCapabilities = {
  localSimulation: true,
  cloudSimulation: false,
  aiAssistant: false,
  collaboration: false,
  fmuExport: true,
  cadViewer: true,
};

const DEFAULT_PREFERENCES: EditorModelingPreferences = {
  fontSize: 14,
  wordWrap: "off",
  minimap: false,
  lineNumbers: "on",
  autoSimulate: false,
};

const FAIL_CLOSED_EXPERIMENTAL_FLAGS: ReadonlySet<string> = new Set([
  "ml_arena",
  "vr_rotunda",
  "modelscript_ai",
  "editor_labs",
  "digital_thread_explorer",
  "inspector_rtm_contracts",
  "cad_variable_bindings",
  "cad_direct_editing",
  "live_sim",
]);

export function isEnableAllFlagsEnvActive(): boolean {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env;
    const raw = metaEnv?.["VITE_ENABLE_ALL_FEATURE_FLAGS"];
    if (typeof raw === "boolean") return raw;
    const val = typeof raw === "string" ? raw.toLowerCase().trim() : "";
    return val === "true" || val === "1";
  } catch {
    return false;
  }
}

export function isDevFeatureFlagOverrideMode(): boolean {
  try {
    const metaEnv = (import.meta as unknown as { env?: { DEV?: boolean } }).env;
    return Boolean(metaEnv?.DEV);
  } catch {
    return false;
  }
}

export function readBrowserFlagOverride(flagKey: string): boolean | undefined {
  if (!isDevFeatureFlagOverrideMode()) return undefined;
  if (typeof window === "undefined") return undefined;
  try {
    const params = new URLSearchParams(window.location.search);
    const urlVal = params.get(`ff_${flagKey}`);
    if (urlVal !== null) return urlVal === "1" || urlVal.toLowerCase() === "true";
    const stored = window.localStorage?.getItem(`ff_${flagKey}`);
    if (stored !== null) return stored === "1" || stored.toLowerCase() === "true";
  } catch {
    // ignore storage errors
  }
  return undefined;
}

let preAlphaFlagKeysCache: ReadonlySet<string> | null = null;
function getPreAlphaFlagKeys(): ReadonlySet<string> {
  if (!preAlphaFlagKeysCache) {
    preAlphaFlagKeysCache = new Set(Array.from(PRE_ALPHA_LANGUAGE_IDS, (id) => getLanguageFlagKey(id)));
  }
  return preAlphaFlagKeysCache;
}

export function isDefaultHostFlagEnabled(flag: string | readonly string[]): boolean {
  if (Array.isArray(flag)) {
    return (flag as readonly string[]).some((k) => isDefaultHostFlagEnabled(k));
  }
  const key = flag as string;
  if (FAIL_CLOSED_EXPERIMENTAL_FLAGS.has(key)) {
    return isEnableAllFlagsEnvActive();
  }
  if (key === "lang_modelscript" || getPreAlphaFlagKeys().has(key)) {
    return isEnableAllFlagsEnvActive();
  }
  return true;
}

const DEFAULT_HOST: EditorHostAdapter = {
  theme: "dark",
  isFeatureEnabled: isDefaultHostFlagEnabled,
  featureFlags: {},
  capabilities: DEFAULT_CAPABILITIES,
  modelingPreferences: DEFAULT_PREFERENCES,
  notify: () => {},
  heroExamples: [],
};

const EDITOR_HOST_CONTEXT_SYMBOL = Symbol.for("@modelscript/editor/EditorHostContext");
const EDITOR_LSP_HOST_CONFIG_SYMBOL = Symbol.for("@modelscript/editor/lspHostConfig");

export interface EditorLspHostConfig {
  lspBasePath?: string | undefined;
  disableRemoteLookups?: boolean | undefined;
  enableLocalStdlibs?: boolean | undefined;
  registryUrl?: string | undefined;
  maxCachedLanguages?: number | undefined;
}

export function setActiveEditorLspHostConfig(config: EditorLspHostConfig | null): void {
  (globalThis as Record<symbol, EditorLspHostConfig | null>)[EDITOR_LSP_HOST_CONFIG_SYMBOL] = config;
}

export function getActiveEditorLspHostConfig(): EditorLspHostConfig | null {
  return (globalThis as Record<symbol, EditorLspHostConfig | null | undefined>)[EDITOR_LSP_HOST_CONFIG_SYMBOL] ?? null;
}

function getEditorHostContext(): React.Context<EditorHostAdapter> {
  const g = globalThis as Record<symbol, React.Context<EditorHostAdapter> | undefined>;
  if (!g[EDITOR_HOST_CONTEXT_SYMBOL]) {
    g[EDITOR_HOST_CONTEXT_SYMBOL] = createContext<EditorHostAdapter>(DEFAULT_HOST);
  }
  return g[EDITOR_HOST_CONTEXT_SYMBOL]!;
}

const EditorHostContext = getEditorHostContext();

const HOST_CONFIG_STACK_SYMBOL = Symbol.for("@modelscript/editor/lspHostConfigStack");
const HOST_TRANSPORT_STACK_SYMBOL = Symbol.for("@modelscript/editor/lspTransportStack");

function getHostConfigStack(): Array<{ id: symbol; config: EditorLspHostConfig }> {
  const g = globalThis as Record<symbol, Array<{ id: symbol; config: EditorLspHostConfig }> | undefined>;
  if (!g[HOST_CONFIG_STACK_SYMBOL]) g[HOST_CONFIG_STACK_SYMBOL] = [];
  return g[HOST_CONFIG_STACK_SYMBOL]!;
}

function getHostTransportStack(): Array<{ id: symbol; transport: EditorLspTransport }> {
  const g = globalThis as Record<symbol, Array<{ id: symbol; transport: EditorLspTransport }> | undefined>;
  if (!g[HOST_TRANSPORT_STACK_SYMBOL]) g[HOST_TRANSPORT_STACK_SYMBOL] = [];
  return g[HOST_TRANSPORT_STACK_SYMBOL]!;
}

export const EditorHostProvider: React.FC<{
  host: EditorHostAdapter;
  children: React.ReactNode;
}> = ({ host, children }) => {
  const config: EditorLspHostConfig = {
    lspBasePath: host.lspBasePath,
    disableRemoteLookups: host.disableRemoteLookups,
    enableLocalStdlibs: host.enableLocalStdlibs,
    registryUrl: host.registryUrl,
    maxCachedLanguages: host.maxCachedLanguages,
  };

  // Seed host LSP config synchronously before children render or run effects.
  // Parent useEffect runs AFTER child useEffect in React, so without synchronous
  // seeding + useLayoutEffect, child mount effects calling startLsp() would see null.
  if (getHostConfigStack().length === 0) {
    setActiveEditorLspHostConfig(config);
  }
  if (host.lspTransport && getHostTransportStack().length === 0) {
    setActiveEditorLspTransport(host.lspTransport);
  }

  useIsomorphicLayoutEffect(() => {
    const id = Symbol("EditorHostProviderConfig");
    const stack = getHostConfigStack();
    stack.push({ id, config });
    setActiveEditorLspHostConfig(config);
    return () => {
      const idx = stack.findIndex((e) => e.id === id);
      if (idx !== -1) stack.splice(idx, 1);
      setActiveEditorLspHostConfig(stack.length > 0 ? stack[stack.length - 1]!.config : null);
    };
  }, [host.lspBasePath, host.disableRemoteLookups, host.enableLocalStdlibs, host.registryUrl, host.maxCachedLanguages]);

  useIsomorphicLayoutEffect(() => {
    if (!host.lspTransport) return;
    const id = Symbol("EditorHostProviderTransport");
    const stack = getHostTransportStack();
    stack.push({ id, transport: host.lspTransport });
    setActiveEditorLspTransport(host.lspTransport);
    return () => {
      const idx = stack.findIndex((e) => e.id === id);
      if (idx !== -1) stack.splice(idx, 1);
      setActiveEditorLspTransport(stack.length > 0 ? stack[stack.length - 1]!.transport : null);
    };
  }, [host.lspTransport]);

  return <EditorHostContext.Provider value={host}>{children}</EditorHostContext.Provider>;
};

export function useEditorHost(): EditorHostAdapter {
  return useContext(EditorHostContext);
}

/** Convenience hook for reading feature flags via `EditorHostContext`. */
export function useEditorFeatureFlag(flag: string | readonly string[]): boolean {
  const host = useEditorHost();
  if (host.isFeatureEnabled) return host.isFeatureEnabled(flag);
  return isDefaultHostFlagEnabled(flag);
}

/** Convenience hook for reading capabilities via `EditorHostContext`. */
export function useEditorCapabilities(): EditorCapabilities & { hasCapability: (name: string) => boolean } {
  const host = useEditorHost();
  const caps = host.capabilities ?? DEFAULT_CAPABILITIES;
  const existingHasCapability =
    typeof caps.hasCapability === "function" ? (caps.hasCapability as (name: string) => boolean) : null;
  return {
    ...caps,
    hasCapability: existingHasCapability ?? ((name: string) => Boolean(caps[name])),
  };
}

/** Convenience hook for reading/updating modeling preferences via `EditorHostContext`. */
export function useEditorModelingPreferences(): {
  preferences: EditorModelingPreferences;
  updatePreferences: (patch: Partial<EditorModelingPreferences>) => void;
  resetPreferences: () => void;
} {
  const host = useEditorHost();
  return {
    preferences: host.modelingPreferences ?? DEFAULT_PREFERENCES,
    updatePreferences: (patch) => host.updateModelingPreferences?.(patch),
    resetPreferences: () => {},
  };
}

/** Convenience hook for reading/toggling theme via `EditorHostContext`. */
export function useEditorTheme(): { theme: "dark" | "light"; toggleTheme: () => void } {
  const host = useEditorHost();
  return {
    theme: host.theme,
    toggleTheme: () => host.toggleTheme?.(),
  };
}

/** Convenience hook for toast notifications via `EditorHostContext`. */
export function useEditorToast(): {
  info: (msg: string) => void;
  success: (msg: string) => void;
  warning: (msg: string) => void;
  error: (msg: string) => void;
  showToast: (msg: string, level?: "info" | "success" | "warning" | "error") => void;
} {
  const host = useEditorHost();
  return {
    info: (msg) => host.notify?.(msg, "info"),
    success: (msg) => host.notify?.(msg, "success"),
    warning: (msg) => host.notify?.(msg, "warning"),
    error: (msg) => host.notify?.(msg, "error"),
    showToast: (msg, level = "info") => host.notify?.(msg, level),
  };
}

export const POLYGLOT_LANGUAGE_IDS = [
  "acsl",
  "adams",
  "ampl",
  "antimony",
  "apdl",
  "apt",
  "arinc429",
  "asam-osi",
  "asm",
  "asn1",
  "aspen",
  "atopile",
  "atp",
  "automationml",
  "autosar",
  "bngl",
  "bufr",
  "c",
  "c37118",
  "can-dbc",
  "cantera",
  "ccsds",
  "cea",
  "cellml",
  "cfd",
  "cgmes",
  "chemkin",
  "cif",
  "comtrade",
  "cplex-lp",
  "csmp",
  "csv",
  "cyme",
  "datcom",
  "dicom-rt",
  "dnp3",
  "doe2",
  "dxf",
  "dynamo",
  "easy5",
  "eclipse",
  "edif",
  "endf6",
  "energyplus",
  "epanet",
  "esl",
  "esterel",
  "fea",
  "febio",
  "fiber",
  "fits",
  "fortran",
  "gams",
  "gaussian",
  "gcode",
  "gdsii",
  "genbank",
  "gensys",
  "gerber",
  "gproms",
  "gpss",
  "grib",
  "gridlabd",
  "gtfs",
  "gtsuite",
  "hdf4",
  "hec-hms",
  "hec-ras",
  "hec1",
  "hec2",
  "ibis",
  "iec104",
  "ieee-cdf",
  "iges",
  "igtl",
  "ihex",
  "irig106",
  "iucr-cif",
  "jcamp-dx",
  "jedec",
  "jsbsim",
  "kicad",
  "landgem",
  "las",
  "lps",
  "lsdyna",
  "lustre",
  "magicdraw",
  "matpower",
  "mcap",
  "mcnp",
  "mdf4",
  "melcor",
  "mlxtran",
  "modelica",
  "modelscript",
  "modflow",
  "molfile",
  "mps",
  "nasa-cdf",
  "nec2",
  "netcdf",
  "nifti",
  "nmea0183",
  "nmodl",
  "nmtran",
  "obj",
  "ocpp",
  "olga",
  "oneliner",
  "openadr",
  "opendrive",
  "opendss",
  "openscenario",
  "opensim",
  "optical",
  "oscal",
  "owl2",
  "pdb",
  "phreeqc",
  "plcopen",
  "plot3d",
  "plscadd",
  "powerfactory",
  "powerworld",
  "pscad",
  "pslf",
  "psse",
  "pypsa",
  "qif",
  "ran",
  "relap5",
  "reqif",
  "rinex",
  "rocets",
  "rtds",
  "sbml",
  "sbol",
  "scad",
  "scale",
  "scl",
  "sdl",
  "sedml",
  "segy",
  "sel",
  "sima",
  "simpack",
  "simscript",
  "simulink",
  "sinda",
  "slam",
  "smiles",
  "sparql",
  "spice",
  "srec",
  "ssp",
  "step",
  "stl",
  "swmm",
  "sysml2",
  "three-mf",
  "topas",
  "touchstone",
  "tough",
  "trasys",
  "trnsys",
  "twentysim",
  "urdf",
  "usd",
  "usgs-dem",
  "verilog",
  "verilog-a",
  "vhdl",
  "waterml",
] as const;

/**
 * Language IDs currently classified as `pre-alpha` in `languages/*\/package.json#modelscript.tier`
 * and `ALL_EDITOR_LANGUAGES` (hidden by default unless `lang_<id>` or `editor_labs` is enabled).
 */
export const PRE_ALPHA_LANGUAGE_IDS: ReadonlySet<string> = new Set([
  "antimony",
  "aspen",
  "automationml",
  "autosar",
  "bngl",
  "c37118",
  "cellml",
  "cfd",
  "cyme",
  "dicom-rt",
  "dnp3",
  "eclipse",
  "fea",
  "febio",
  "fortran",
  "genbank",
  "gproms",
  "gridlabd",
  "gtfs",
  "hec-ras",
  "iec104",
  "igtl",
  "landgem",
  "las",
  "matpower",
  "modflow",
  "nifti",
  "ocpp",
  "openadr",
  "opendss",
  "opensim",
  "optical",
  "oscal",
  "pdb",
  "phreeqc",
  "plcopen",
  "plscadd",
  "powerworld",
  "pypsa",
  "ran",
  "rtds",
  "sbml",
  "sbol",
  "sedml",
  "sima",
  "sparql",
  "three-mf",
  "topas",
  "verilog-a",
]);

export function getLanguageFlagKey(langId: string): string {
  const normalized = langId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
  return `lang_${normalized}`;
}

export function isLanguageEnabledInFlags(langId: string, isEnabledFn?: (key: string) => boolean): boolean {
  const normalizedId = langId.trim().toLowerCase();
  const key = getLanguageFlagKey(normalizedId);
  const check =
    isEnabledFn ??
    ((k: string) =>
      isEnableAllFlagsEnvActive() ||
      (k !== "lang_modelscript" && k !== "editor_labs" && !PRE_ALPHA_LANGUAGE_IDS.has(normalizedId)));
  if (PRE_ALPHA_LANGUAGE_IDS.has(normalizedId)) {
    return check(key) || check("editor_labs") || (!isEnabledFn && isEnableAllFlagsEnvActive());
  }
  return check(key);
}

/** Convenience hook for reading all feature flags via `EditorHostContext`. */
export function useEditorFeatureFlags(): {
  flags: Record<string, boolean>;
  isEnabled: (key: string) => boolean;
} {
  const host = useEditorHost();
  return {
    flags: host.featureFlags ?? {},
    isEnabled: (key: string) => (host.isFeatureEnabled ? host.isFeatureEnabled(key) : isDefaultHostFlagEnabled(key)),
  };
}
