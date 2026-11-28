<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser } from "vitepress";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import languageExamplesUrl from "../data/language-examples.generated.json?url";
import languagesData from "../data/languages.generated.json";
import { useAnsatzOrigin } from "../util/ansatz.js";
import type { SharedLspDiagnostic } from "../util/docs-editor-mount.js";
import { loadDocsEditorModule } from "../util/load-docs-editor.js";
import {
  buildEditorHandoffUrl,
  detectPolyglotLanguage,
  injectRealisticFault,
  type DetectedLanguageMatch,
} from "../util/polyglot-paste-detector.js";
import MsIcon from "./MsIcon.vue";
import UnifiedModelScriptBlock from "./UnifiedModelScriptBlock.vue";

interface LanguageMeta {
  slug: string;
  name: string;
  ext: string;
  tier: string;
  group?: string;
  ruleCount?: number;
  role?: string;
}

interface SandboxTab {
  id: string;
  uri: string;
  langSlug: string;
  fileName: string;
  code: string;
}

interface ScopedDiagnosticEntry {
  tab: SandboxTab;
  diag: SharedLspDiagnostic;
  key: string;
}

interface LanguageExampleEntry {
  slug: string;
  ext: string;
  filename: string;
  code: string;
  highlightedLines?: string[];
  permalinkToken?: string;
  viewLabel?: string;
}

const GROUP_TITLES: Record<string, string> = {
  core: "Core Systems & Multi-Physics",
  integration: "Systems Exchange, Controls & ReqIF",
  geometry: "3D CAD, CAE Mesh & Metrology",
  electronics: "Electrical Circuits, RF & Semiconductors",
  power: "Power Grids & Energy Markets",
  aerospace: "Aerospace & Flight Dynamics",
  automotive: "Automotive & Autonomy",
  robotics: "Robotics & Biomechanics",
  rail: "Rail & Transit",
  marine: "Marine & Offshore",
  "oil-gas": "Subsurface, Oil & Gas",
  nuclear: "Nuclear & Thermal-Hydraulics",
  process: "Chemical Process & Water Infrastructure",
  buildings: "Buildings & HVAC",
  "life-sciences": "Chemistry, Systems Biology & Medical",
};

const props = withDefaults(
  defineProps<{
    hero?: boolean;
  }>(),
  {
    hero: false,
  },
);

const { ansatzOrigin } = useAnsatzOrigin();

const allLanguages = computed(() =>
  [...(languagesData as LanguageMeta[])].sort((a, b) => a.name.localeCompare(b.name)),
);

const langFilter = ref("");
const filteredLanguages = computed(() => {
  const q = langFilter.value.trim().toLowerCase();
  if (!q) return allLanguages.value;
  const rank = (l: LanguageMeta): number => {
    const name = l.name.toLowerCase();
    const slug = l.slug.toLowerCase();
    const ext = l.ext.toLowerCase();
    if (name === q || slug === q) return 0;
    if (name.startsWith(q) || slug.startsWith(q)) return 1;
    if (name.includes(q) || slug.includes(q) || ext.includes(q)) return 2;
    if ((l.role ?? "").toLowerCase().includes(q)) return 3;
    return 99;
  };
  return allLanguages.value
    .map((l) => ({ lang: l, r: rank(l) }))
    .filter((x) => x.r < 99)
    .sort((a, b) => a.r - b.r || a.lang.name.localeCompare(b.lang.name))
    .map((x) => x.lang);
});

const groupedFilteredLanguages = computed(() => {
  const q = langFilter.value.trim();
  const byGroup = new Map<string, LanguageMeta[]>();
  for (const lang of filteredLanguages.value) {
    const g = q ? "matches" : lang.group || "core";
    const list = byGroup.get(g) ?? [];
    list.push(lang);
    byGroup.set(g, list);
  }
  return Array.from(byGroup.entries()).map(([group, items]) => ({
    group,
    title: q ? `Matches (${items.length})` : GROUP_TITLES[group] ?? group,
    items,
  }));
});

const DEFAULT_MODELICA_EXAMPLE: LanguageExampleEntry = {
  slug: "modelica",
  ext: ".mo",
  filename: "RCLowPassCircuit.mo",
  viewLabel: "Acausal Electrical Schematic",
  code: `model RCLowPassCircuit "First-order RC low-pass electrical filter"
  connector Pin "Electrical pin connector"
    Real v "Potential [V]";
    flow Real i "Current [A]";
    annotation(Icon(graphics={
      Rectangle(extent={{-100,-100},{100,100}}, lineColor={0,0,255}, fillColor={0,0,255}, fillPattern=FillPattern.Solid)
    }));
  end Pin;

  partial model TwoPin "Two-pin electrical element"
    Pin p "Positive pin"
      annotation(Placement(transformation(extent={{-110,-10},{-90,10}})));
    Pin n "Negative pin"
      annotation(Placement(transformation(extent={{90,-10},{110,10}})));
    Real v "Voltage drop [V]";
    Real i "Branch current [A]";
  equation
    v = p.v - n.v;
    0 = p.i + n.i;
    i = p.i;
  end TwoPin;

  model Resistor "Linear electrical resistor"
    extends TwoPin;
    parameter Real R = 1000.0 "Resistance [Ohm]";
  equation
    v = R * i;
    annotation(Icon(graphics={
      Line(points={{-100,0},{-60,0}}, color={0,0,255}),
      Line(points={{60,0},{100,0}}, color={0,0,255}),
      Rectangle(extent={{-60,-28},{60,28}}, lineColor={0,0,255}, fillColor={255,255,255}, fillPattern=FillPattern.Solid),
      Text(extent={{-100,40},{100,90}}, textString="%name", lineColor={0,0,255})
    }));
  end Resistor;

  model Capacitor "Linear electrical capacitor"
    extends TwoPin;
    parameter Real C = 1e-6 "Capacitance [F]";
  equation
    C * der(v) = i;
    annotation(Icon(graphics={
      Line(points={{-100,0},{-16,0}}, color={0,0,255}),
      Line(points={{16,0},{100,0}}, color={0,0,255}),
      Line(points={{-16,48},{-16,-48}}, color={0,0,255}),
      Line(points={{16,48},{16,-48}}, color={0,0,255}),
      Text(extent={{-100,54},{100,104}}, textString="%name", lineColor={0,0,255})
    }));
  end Capacitor;

  model StepSource "Constant DC voltage source"
    Pin p "Positive pin"
      annotation(Placement(transformation(extent={{-10,90},{10,110}})));
    Pin n "Negative pin"
      annotation(Placement(transformation(extent={{-10,-110},{10,-90}})));
    parameter Real V0 = 5.0 "Step voltage [V]";
  equation
    p.v - n.v = V0;
    p.i + n.i = 0;
    annotation(Icon(graphics={
      Line(points={{0,100},{0,50}}, color={0,0,255}),
      Line(points={{0,-50},{0,-100}}, color={0,0,255}),
      Ellipse(extent={{-50,-50},{50,50}}, lineColor={0,0,255}, fillColor={255,255,255}, fillPattern=FillPattern.Solid),
      Line(points={{-26,-12},{0,-12},{0,16},{26,16}}, color={0,0,255}),
      Text(extent={{-130,-20},{-58,20}}, textString="%name", lineColor={0,0,255})
    }));
  end StepSource;

  model Ground "Electrical ground reference"
    Pin p "Ground pin"
      annotation(Placement(transformation(extent={{-10,90},{10,110}})));
  equation
    p.v = 0;
    annotation(Icon(graphics={
      Line(points={{0,100},{0,20}}, color={0,0,255}),
      Line(points={{-60,20},{60,20}}, color={0,0,255}),
      Line(points={{-40,-8},{40,-8}}, color={0,0,255}),
      Line(points={{-20,-36},{20,-36}}, color={0,0,255}),
      Text(extent={{-100,-96},{100,-50}}, textString="%name", lineColor={0,0,255})
    }));
  end Ground;

  StepSource V1(V0 = 5.0) "Input voltage source"
    annotation(Placement(transformation(extent={{-80,-20},{-40,20}})));
  Resistor R1(R = 1000.0) "Series resistor"
    annotation(Placement(transformation(extent={{-20,20},{20,60}})));
  Capacitor C1(C = 1e-6) "Shunt capacitor"
    annotation(Placement(transformation(origin={60,0}, extent={{-20,-20},{20,20}}, rotation=-90)));
  Ground Gnd "Ground potential"
    annotation(Placement(transformation(extent={{-20,-80},{20,-40}})));
equation
  connect(V1.p, R1.p);
  connect(R1.n, C1.p);
  connect(C1.n, Gnd.p);
  connect(V1.n, Gnd.p);
end RCLowPassCircuit;`,
};

const examplesBySlug = shallowRef(new Map<string, LanguageExampleEntry>([["modelica", DEFAULT_MODELICA_EXAMPLE]]));
let examplesLoadPromise: Promise<void> | null = null;
let allExamplesLoaded = false;

function ensureLanguageExamplesLoaded(): Promise<void> {
  if (allExamplesLoaded) return Promise.resolve();
  if (!examplesLoadPromise) {
    examplesLoadPromise = fetch(languageExamplesUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<LanguageExampleEntry[]>;
      })
      .then((list) => {
        const nextMap = new Map<string, LanguageExampleEntry>();
        for (const ex of list) {
          nextMap.set(ex.slug, ex);
        }
        examplesBySlug.value = nextMap;
        allExamplesLoaded = true;
        for (let i = 0; i < tabs.value.length; i++) {
          const tab = tabs.value[i]!;
          if (tab.code.trim() !== "") continue;
          const ex = nextMap.get(tab.langSlug);
          if (!ex?.code) continue;
          tab.fileName = ex.filename || tab.fileName;
          tab.code = ex.code;
          tab.uri = `file:///sandbox/${tab.fileName}`;
        }
      })
      .catch(() => {
        examplesLoadPromise = null;
      });
  }
  return examplesLoadPromise;
}

function makePrimaryExt(rawExt: string): string {
  return (rawExt.split(",")[0] ?? ".txt").trim();
}

let nextTabSeq = 1;

function createTabForLang(slug: string, idx: number, customCode?: string, customFileName?: string): SandboxTab {
  const meta = allLanguages.value.find((l) => l.slug === slug) ?? allLanguages.value[0]!;
  const ex = examplesBySlug.value.get(meta.slug);
  const ext = makePrimaryExt(meta.ext);
  const fileName = customFileName || ex?.filename || `model_${idx}${ext}`;
  const code = customCode ?? ex?.code ?? "";
  return {
    id: `tab-${idx}-${nextTabSeq++}`,
    uri: `file:///sandbox/${fileName}`,
    langSlug: meta.slug,
    fileName,
    code,
  };
}

function diagnosticKey(fileKey: string, d: SharedLspDiagnostic): string {
  return `${fileKey}:${d.range.start.line}:${d.range.start.character}:${d.code ?? ""}:${d.message}`;
}

function posToOffset(txt: string, pos: { line: number; character: number }): number {
  const lines = txt.split("\n");
  let off = 0;
  const targetLine = Math.max(0, Math.min(pos.line, lines.length - 1));
  for (let i = 0; i < targetLine; i++) {
    off += lines[i]!.length + 1;
  }
  return off + Math.max(0, Math.min(pos.character, lines[targetLine]?.length ?? 0));
}

const tabs = ref<SandboxTab[]>([createTabForLang("modelica", 1)]);
const activeTabId = ref<string>(tabs.value[0]!.id);
const editorKey = ref(1);
const eagerEditor = ref(false);
const editorMounted = ref(false);

const diagnosticsByFile = ref<Record<string, SharedLspDiagnostic[]>>({});
const latestUriByFile = ref<Record<string, string>>({});
const quickFixByDiagKey = ref<Record<string, { title: string; changes: Record<string, any[]> }>>({});
const diagScope = ref<"all" | "active">("all");
const langMenuOpen = ref(false);
const highlightedLangIndex = ref(0);
const langDropdownRef = ref<HTMLElement | null>(null);
const langSearchInputRef = ref<HTMLInputElement | null>(null);
const showSkippedStages = ref(false);
const expandedStages = ref<Record<string, boolean>>({});
const workerError = ref<string | null>(null);
const verifying = ref(false);
const verifyResult = ref<any>(null);
const detectedHint = ref<(DetectedLanguageMatch & { targetName: string }) | null>(null);
const faultBanner = ref<string | null>(null);
const copiedLink = ref(false);
const isDragActive = ref(false);

const activeTab = computed(() => tabs.value.find((t) => t.id === activeTabId.value) ?? tabs.value[0]!);
const activeLangMeta = computed(
  () => allLanguages.value.find((l) => l.slug === activeTab.value.langSlug) ?? allLanguages.value[0]!,
);
const activeExampleMeta = computed(() => examplesBySlug.value.get(activeTab.value.langSlug));

const projectFilesMap = computed<Record<string, string>>(() => {
  const out: Record<string, string> = {};
  for (const t of tabs.value) {
    out[t.fileName] = t.code;
  }
  return out;
});

const activeDiagnostics = computed(() => diagnosticsByFile.value[activeTab.value.fileName] ?? []);
const allScopedDiagnostics = computed<ScopedDiagnosticEntry[]>(() => {
  const out: ScopedDiagnosticEntry[] = [];
  for (const tab of tabs.value) {
    for (const diag of diagnosticsByFile.value[tab.fileName] ?? []) {
      out.push({ tab, diag, key: diagnosticKey(tab.fileName, diag) });
    }
  }
  return out;
});
const visibleDiagnostics = computed<ScopedDiagnosticEntry[]>(() =>
  diagScope.value === "active"
    ? activeDiagnostics.value.map((diag) => ({
        tab: activeTab.value,
        diag,
        key: diagnosticKey(activeTab.value.fileName, diag),
      }))
    : allScopedDiagnostics.value,
);
const totalDiagCount = computed(() => allScopedDiagnostics.value.length);

const STAGE_DISPLAY_NAMES: Record<string, string> = {
  theory_coordination: "SMT Theory Coordination",
  taxonomy_bundles: "Taxonomy & Bundle Closure",
  decisions: "Decision Tables & Parameter Bounds",
  abstract_domains: "Spatiotemporal & Difference Logic",
  flow_algebra: "Port & Kirchhoff Flow Conservation",
  unit_systems: "SI Physical Units & Dimensions",
  flowpipes_barriers: "Safety Envelopes (ISO 26262)",
  regionDecomposition: "Symbolic Region Decomposition",
  contracts: "Assume-Guarantee Contracts",
  stateMachines: "State Machines & Activities",
  flowpipes: "Validated DAE Flowpipes",
  barriers: "Sum-of-Squares Barriers",
  trajectories: "Trajectory Requirements",
  clearance: "3D CAD Spatial Clearance",
  b2b: "MiL vs SiL Equivalence",
  algorithms: "Algorithmic RTE Safety",
  uq: "Uncertainty Quantification",
  polyglot_digital_thread: "Cross-File Digital Thread",
};

interface NormalizedVerifyStage {
  key: string;
  label: string;
  status: "passed" | "failed" | "skipped";
  summary: string;
  durationMs: number;
  certified: boolean;
  violations: Array<{ message: string; severity?: string; id?: string }>;
}

function classifyStage(st: any): "passed" | "failed" | "skipped" {
  if (st?.passed === false) return "failed";
  const summary = String(st?.summary ?? "");
  if (
    st?.skipped === true ||
    st?.status === "skipped" ||
    /^Not evaluated:/i.test(summary) ||
    /\bskipped\b|\bno\s+(?:contracts?|state\s+machines?|barriers?|flowpipes?|algorithms?|clearance|decisions?|trajectories|compiled\s+dae|continuous\s+(?:dynamic|state))/i.test(
      summary,
    )
  ) {
    return "skipped";
  }
  return "passed";
}

function formatStageLabel(key: string, st: any): string {
  if (STAGE_DISPLAY_NAMES[key]) return STAGE_DISPLAY_NAMES[key]!;
  if (typeof st?.name === "string" && st.name.trim()) return st.name.trim();
  return key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const normalizedStages = computed<NormalizedVerifyStage[]>(() => {
  const stages = verifyResult.value?.stages as Record<string, any> | undefined;
  if (!stages) return [];
  return Object.entries(stages).map(([key, st]) => ({
    key,
    label: formatStageLabel(key, st),
    status: classifyStage(st),
    summary: String(st?.summary ?? ""),
    durationMs: typeof st?.durationMs === "number" ? Math.max(0, Math.round(st.durationMs)) : 0,
    certified: Boolean(st?.certified),
    violations: Array.isArray(st?.violations) ? st.violations : [],
  }));
});

const activeVerifyStages = computed(() => normalizedStages.value.filter((s) => s.status !== "skipped"));
const skippedVerifyStages = computed(() => normalizedStages.value.filter((s) => s.status === "skipped"));

const stageSummary = computed(() => {
  if (normalizedStages.value.length === 0) return null;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let durationMs = 0;
  for (const st of normalizedStages.value) {
    durationMs += st.durationMs;
    if (st.status === "failed") failed++;
    else if (st.status === "skipped") skipped++;
    else passed++;
  }
  const reportedDur = verifyResult.value?.summary?.durationMs;
  return {
    passed,
    failed,
    skipped,
    total: passed + failed + skipped,
    durationMs: typeof reportedDur === "number" ? Math.round(reportedDur) : durationMs,
  };
});

function toggleStageExpand(key: string): void {
  expandedStages.value = {
    ...expandedStages.value,
    [key]: !expandedStages.value[key],
  };
}

let stopDiagSub: (() => void) | null = null;
let quickFixTimer: ReturnType<typeof setTimeout> | null = null;
let codeActionRefreshToken = 0;
let lastQuickFixSig = "";

function matchTabByUri(uri: string): SandboxTab | undefined {
  return tabs.value.find((t) => t.uri === uri || uri.endsWith(`/${t.fileName}`));
}

function scheduleQuickFixes(fileName: string, uri: string, diags: SharedLspDiagnostic[]): void {
  const sig = `${fileName}|${diags.map((d) => diagnosticKey(fileName, d)).join("|")}`;
  if (sig === lastQuickFixSig) return;
  lastQuickFixSig = sig;
  if (quickFixTimer) clearTimeout(quickFixTimer);
  quickFixTimer = setTimeout(() => {
    quickFixTimer = null;
    void refreshQuickFixes(fileName, uri, diags);
  }, 120);
}

async function refreshQuickFixes(fileName: string, uri: string, diags: SharedLspDiagnostic[]): Promise<void> {
  if (!inBrowser) return;
  const token = ++codeActionRefreshToken;
  const nextFixes: Record<string, { title: string; changes: Record<string, any[]> }> = {};
  const prefix = `${fileName}:`;
  for (const [k, v] of Object.entries(quickFixByDiagKey.value)) {
    if (!k.startsWith(prefix)) nextFixes[k] = v;
  }
  if (diags.length === 0) {
    quickFixByDiagKey.value = nextFixes;
    return;
  }
  const mod = await loadDocsEditorModule();
  for (const d of diags.slice(0, 4)) {
    const actions = await mod.getCodeActionsSharedLsp(uri, d.range, [d]).catch(() => []);
    if (token !== codeActionRefreshToken) return;
    const fix = actions.find((a) => a?.edit?.changes);
    if (fix?.edit?.changes) {
      nextFixes[diagnosticKey(fileName, d)] = {
        title: String(fix.title || "Apply QuickFix"),
        changes: fix.edit.changes,
      };
    }
  }
  quickFixByDiagKey.value = nextFixes;
}

async function attachSharedDiagnostics(): Promise<void> {
  if (!inBrowser || stopDiagSub) return;
  const mod = await loadDocsEditorModule();
  stopDiagSub = mod.onSharedLspDiagnostics((uri, diags) => {
    const tab = matchTabByUri(uri);
    if (!tab) return;
    latestUriByFile.value = { ...latestUriByFile.value, [tab.fileName]: uri };
    diagnosticsByFile.value = { ...diagnosticsByFile.value, [tab.fileName]: diags };
    if (tab.fileName === activeTab.value.fileName) {
      scheduleQuickFixes(tab.fileName, uri, diags);
    }
  });
}

function onWorkbenchMounted(): void {
  editorMounted.value = true;
  void attachSharedDiagnostics();
}

function handleCodeChange(nextCode: string): void {
  if (activeTab.value.code === nextCode) return;
  activeTab.value.code = nextCode;
  faultBanner.value = null;
  const match = detectPolyglotLanguage(nextCode, activeTab.value.fileName);
  if (match && match.slug !== activeTab.value.langSlug && nextCode.trim().length > 24) {
    const meta = allLanguages.value.find((l) => l.slug === match.slug);
    if (meta && match.confidence >= 0.85) {
      detectedHint.value = { ...match, targetName: meta.name };
    }
  } else {
    detectedHint.value = null;
  }
}

function handleUpdateProjectFile(fileName: string, nextContent: string): void {
  const tab = tabs.value.find((t) => t.fileName === fileName);
  if (tab && tab.code !== nextContent) {
    tab.code = nextContent;
  }
}

function handleSelectProjectFile(fileName: string): void {
  const tab = tabs.value.find((t) => t.fileName === fileName);
  if (tab && tab.id !== activeTabId.value) {
    activeTabId.value = tab.id;
  }
}

function handleDialectChange(nextDialect: string): void {
  const meta = allLanguages.value.find((l) => l.slug === nextDialect);
  if (meta && activeTab.value.langSlug !== meta.slug) {
    activeTab.value.langSlug = meta.slug;
  }
}

const flatFilteredLanguages = computed(() => groupedFilteredLanguages.value.flatMap((g) => g.items));

function toggleLangMenu(): void {
  if (langMenuOpen.value) {
    closeLangMenu();
  } else {
    void openLangMenu();
  }
}

async function openLangMenu(): Promise<void> {
  langMenuOpen.value = true;
  void ensureLanguageExamplesLoaded();
  const idx = flatFilteredLanguages.value.findIndex((l) => l.slug === activeTab.value.langSlug);
  highlightedLangIndex.value = idx >= 0 ? idx : 0;
  await nextTick();
  langSearchInputRef.value?.focus();
}

function closeLangMenu(): void {
  langMenuOpen.value = false;
  langFilter.value = "";
}

async function selectLanguageFromMenu(slug: string): Promise<void> {
  closeLangMenu();
  await onLanguageChange(slug);
}

function onLangSearchKeydown(ev: KeyboardEvent): void {
  const list = flatFilteredLanguages.value;
  if (ev.key === "Escape") {
    ev.preventDefault();
    closeLangMenu();
    return;
  }
  if (list.length === 0) return;
  if (ev.key === "ArrowDown") {
    ev.preventDefault();
    highlightedLangIndex.value = (highlightedLangIndex.value + 1) % list.length;
  } else if (ev.key === "ArrowUp") {
    ev.preventDefault();
    highlightedLangIndex.value = (highlightedLangIndex.value - 1 + list.length) % list.length;
  } else if (ev.key === "Enter") {
    ev.preventDefault();
    const pick = list[Math.max(0, Math.min(highlightedLangIndex.value, list.length - 1))];
    if (pick) void selectLanguageFromMenu(pick.slug);
  }
}

function onDocumentPointerDown(ev: MouseEvent): void {
  if (!langMenuOpen.value) return;
  const target = ev.target as Node | null;
  if (langDropdownRef.value && target && !langDropdownRef.value.contains(target)) {
    closeLangMenu();
  }
}

watch(langFilter, () => {
  highlightedLangIndex.value = 0;
});

onMounted(() => {
  document.addEventListener("mousedown", onDocumentPointerDown);
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onDocumentPointerDown);
  if (quickFixTimer) clearTimeout(quickFixTimer);
  stopDiagSub?.();
  stopDiagSub = null;
});

async function switchTabLanguage(tab: SandboxTab, newSlug: string, keepExistingCode: boolean): Promise<void> {
  const meta = allLanguages.value.find((l) => l.slug === newSlug);
  if (!meta) return;
  if (!keepExistingCode) {
    await ensureLanguageExamplesLoaded();
  }
  const ex = examplesBySlug.value.get(meta.slug);
  const ext = makePrimaryExt(meta.ext);
  const tabIdx = Math.max(0, tabs.value.indexOf(tab)) + 1;
  tab.langSlug = meta.slug;
  if (!keepExistingCode) {
    tab.fileName = ex?.filename || `model_${tabIdx}${ext}`;
    tab.code = ex?.code || "";
  } else {
    const stem = tab.fileName.includes(".") ? tab.fileName.slice(0, tab.fileName.lastIndexOf(".")) : tab.fileName;
    tab.fileName = `${stem}${ext}`;
  }
  tab.uri = `file:///sandbox/${tab.fileName}`;
  diagnosticsByFile.value = {};
  verifyResult.value = null;
  expandedStages.value = {};
  showSkippedStages.value = false;
  detectedHint.value = null;
  faultBanner.value = null;
  editorKey.value++;
}

async function onLanguageChange(newSlug: string): Promise<void> {
  eagerEditor.value = true;
  await switchTabLanguage(activeTab.value, newSlug, false);
}

async function acceptDetectedLanguage(): Promise<void> {
  if (!detectedHint.value) return;
  eagerEditor.value = true;
  await switchTabLanguage(activeTab.value, detectedHint.value.slug, true);
  await runVerifyAll();
}

async function onDropFiles(ev: DragEvent): Promise<void> {
  isDragActive.value = false;
  const dropped = Array.from(ev.dataTransfer?.files ?? []);
  if (dropped.length === 0) return;

  eagerEditor.value = true;
  const newTabs: SandboxTab[] = [];
  let idx = tabs.value.length + 1;
  for (const file of dropped.slice(0, 8)) {
    if (file.size > 1024 * 1024) continue;
    const text = await file.text();
    const match = detectPolyglotLanguage(text, file.name);
    const slug = match?.slug ?? activeTab.value.langSlug;
    newTabs.push(createTabForLang(slug, idx++, text, file.name));
  }
  if (newTabs.length > 0) {
    tabs.value.push(...newTabs);
    activeTabId.value = newTabs[0]!.id;
    editorKey.value++;
    await runVerifyAll();
  }
}

async function addCrossFileTab(): Promise<void> {
  eagerEditor.value = true;
  await ensureLanguageExamplesLoaded();
  const idx = tabs.value.length + 1;
  const nextSlug = tabs.value.some((t) => t.langSlug === "spice") ? "sysml2" : "spice";
  const tab = createTabForLang(nextSlug, idx);
  tabs.value.push(tab);
  activeTabId.value = tab.id;
}

async function removeTab(tabId: string): Promise<void> {
  if (tabs.value.length <= 1) return;
  const idx = tabs.value.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const [removed] = tabs.value.splice(idx, 1);
  if (removed) {
    const next = { ...diagnosticsByFile.value };
    delete next[removed.fileName];
    diagnosticsByFile.value = next;
  }
  if (activeTabId.value === tabId) {
    activeTabId.value = tabs.value[Math.max(0, idx - 1)]!.id;
  }
  await runVerifyAll();
}

async function loadPolyglotTwinPreset(): Promise<void> {
  eagerEditor.value = true;
  const sysmlTab: SandboxTab = {
    id: `tab-sysml-${Date.now()}`,
    uri: "file:///sandbox/PowerSupply.sysml",
    langSlug: "sysml2",
    fileName: "PowerSupply.sysml",
    code: `package PowerSupply {
  part def FilterStage {
    attribute v_out = 5.0 [V];
    attribute r_series = 1000 [Ohm];
  }
}`,
  };
  const spiceTab: SandboxTab = {
    id: `tab-spice-${Date.now() + 1}`,
    uri: "file:///sandbox/FilterStage.sp",
    langSlug: "spice",
    fileName: "FilterStage.sp",
    code: `* @twin: v_out <-> PowerSupply::FilterStage.v_out
* @twin: R1 <-> PowerSupply::FilterStage.r_series
* @unit: v_out = mV
.param v_out=3300
V1 in 0 5
R1 in out 1k
R2 out 0 1k`,
  };

  diagnosticsByFile.value = {};
  verifyResult.value = null;
  expandedStages.value = {};
  showSkippedStages.value = false;
  detectedHint.value = null;
  faultBanner.value = null;
  tabs.value = [sysmlTab, spiceTab];
  activeTabId.value = spiceTab.id;
  editorKey.value++;
  await nextTick();
  await runVerifyAll();
}

async function onInjectFault(): Promise<void> {
  eagerEditor.value = true;
  const res = injectRealisticFault(activeTab.value.langSlug, activeTab.value.code);
  activeTab.value.code = res.code;
  faultBanner.value = res.label;
  await nextTick();
  await runVerifyAll();
}

async function runVerifyAll(): Promise<void> {
  if (!inBrowser) return;
  eagerEditor.value = true;
  verifying.value = true;
  workerError.value = null;
  try {
    await attachSharedDiagnostics();
    const mod = await loadDocsEditorModule();
    const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
    const { report, uriByFileName } = await mod.verifyAllSharedLsp(
      tabs.value.map((t) => ({ fileName: t.fileName, langSlug: t.langSlug, code: t.code })),
      activeTab.value.fileName,
      `${rawBase}/lsp`,
    );
    latestUriByFile.value = { ...latestUriByFile.value, ...uriByFileName };
    verifyResult.value = report;
  } catch (err: any) {
    if (err?.message !== "SUPERSEDED") {
      workerError.value = err?.message || String(err);
    }
  } finally {
    verifying.value = false;
  }
}

function applyLspWorkspaceChanges(changes: Record<string, any[]>): void {
  for (const [uri, textEdits] of Object.entries(changes)) {
    const targetTab = matchTabByUri(uri);
    if (!targetTab || !Array.isArray(textEdits)) continue;
    let nextCode = targetTab.code;
    const resolved = textEdits
      .map((te) => ({
        start: posToOffset(nextCode, te.range.start),
        end: posToOffset(nextCode, te.range.end),
        newText: String(te.newText ?? ""),
      }))
      .sort((a, b) => b.start - a.start);
    for (const r of resolved) {
      nextCode = nextCode.slice(0, r.start) + r.newText + nextCode.slice(r.end);
    }
    targetTab.code = nextCode;
  }
}

async function applyDiagnosticQuickFix(changes: Record<string, any[]>): Promise<void> {
  applyLspWorkspaceChanges(changes);
  quickFixByDiagKey.value = {};
  await nextTick();
  await runVerifyAll();
}

async function applySuggestedQuickFix(): Promise<void> {
  const thread = verifyResult.value?.polyglotDigitalThread;
  const edits: Array<{ uri?: string; fileName?: string; startOffset?: number; endOffset?: number; newText: string }> =
    Array.isArray(thread?.suggestedEdits) ? thread.suggestedEdits : [];

  if (edits.length > 0) {
    const grouped = new Map<SandboxTab, typeof edits>();
    for (const se of edits) {
      const targetTab = tabs.value.find(
        (t) => t.uri === se.uri || t.fileName === se.fileName || (se.uri && se.uri.endsWith(`/${t.fileName}`)),
      );
      if (targetTab && se.startOffset !== undefined && se.endOffset !== undefined) {
        const list = grouped.get(targetTab) ?? [];
        list.push(se);
        grouped.set(targetTab, list);
      }
    }
    for (const [targetTab, list] of grouped.entries()) {
      const sorted = [...list].sort((a, b) => b.startOffset! - a.startOffset!);
      let nextCode = targetTab.code;
      for (const se of sorted) {
        nextCode = nextCode.slice(0, se.startOffset!) + se.newText + nextCode.slice(se.endOffset!);
      }
      targetTab.code = nextCode;
    }
    await nextTick();
    await runVerifyAll();
    return;
  }

  const diags = activeDiagnostics.value;
  if (diags.length > 0 && inBrowser) {
    const mod = await loadDocsEditorModule();
    const targetUri = latestUriByFile.value[activeTab.value.fileName] ?? activeTab.value.uri;
    const actions = await mod.getCodeActionsSharedLsp(targetUri, diags[0]!.range, diags);
    const fix = actions.find((a) => a?.edit?.changes);
    if (fix?.edit?.changes) {
      applyLspWorkspaceChanges(fix.edit.changes);
      await nextTick();
      await runVerifyAll();
    }
  }
}

async function revealDiagnosticLocation(entry: ScopedDiagnosticEntry): Promise<void> {
  if (activeTabId.value !== entry.tab.id) {
    activeTabId.value = entry.tab.id;
  }
}

async function openInEditorWithState(): Promise<void> {
  const activeIdx = Math.max(0, tabs.value.findIndex((t) => t.id === activeTab.value.id));
  const url = await buildEditorHandoffUrl(ansatzOrigin.value, tabs.value, activeIdx);
  window.open(url, "_blank", "noopener,noreferrer");
}

async function copyEditorLink(): Promise<void> {
  const activeIdx = Math.max(0, tabs.value.findIndex((t) => t.id === activeTab.value.id));
  const url = await buildEditorHandoffUrl(ansatzOrigin.value, tabs.value, activeIdx);
  try {
    await navigator.clipboard?.writeText(url);
    copiedLink.value = true;
    setTimeout(() => {
      copiedLink.value = false;
    }, 2000);
  } catch {
    // Clipboard unavailable
  }
}

function severityLabel(sev?: number): string {
  if (sev === 1) return "Error";
  if (sev === 2) return "Warning";
  return "Info";
}
</script>

<template>
  <section
    id="polyglot-sandbox"
    class="sandbox-section"
    :class="{ 'sandbox-section--hero': props.hero }"
    aria-label="In-browser polyglot verification playground"
  >
    <div class="sandbox-container">
      <div class="sandbox-header" :class="{ 'sandbox-header--hero': props.hero }">
        <div v-if="props.hero" class="sandbox-hero-lead">
          <span class="sandbox-hero-pill">
            <span class="sandbox-hero-dot" aria-hidden="true" />
            <span>In-Browser WASM Verifier</span>
            <span class="sandbox-hero-sep" aria-hidden="true">·</span>
            <span>100% Local</span>
          </span>
        </div>
        <div v-else>
          <span class="sandbox-eyebrow">Live In-Browser WASM LSP · {{ allLanguages.length }} Languages · Runs 100% Locally</span>
          <h2 class="sandbox-title">Paste Any Engineering Model. Lint &amp; Verify in Your Browser.</h2>
          <p class="sandbox-subtitle">
            Powered by <code>@modelscript/lsp</code> WebAssembly GLR parsers, <code>CompilerLint</code> rules, and the
            cross-file <code>SemanticTheoryCoordinator</code> — your models never leave your browser.
          </p>
        </div>
        <div class="sandbox-header-actions">
          <button type="button" class="sb-btn sb-btn-ghost" @click="loadPolyglotTwinPreset">
            <MsIcon name="workflow" :size="14" />
            <span>SysML + SPICE Twin</span>
          </button>
          <button type="button" class="sb-btn sb-btn-ghost" @click="copyEditorLink">
            <MsIcon name="copy" :size="14" />
            <span>{{ copiedLink ? "Copied!" : "Share" }}</span>
          </button>
          <button v-if="!props.hero" type="button" class="sb-btn sb-btn-outline" @click="openInEditorWithState">
            <span>Open in Editor</span>
            <MsIcon name="arrow-up-right" :size="14" />
          </button>
        </div>
      </div>

      <div
        class="sandbox-card"
        :class="{ 'is-dragging': isDragActive, 'sandbox-card--hero': props.hero }"
        @dragover.prevent="isDragActive = true"
        @dragleave.prevent="isDragActive = false"
        @drop.prevent="onDropFiles"
      >
        <div
          class="sb-top-progress"
          :class="{ 'is-active': verifying }"
          role="progressbar"
          :aria-label="verifying ? 'Running formal verification…' : 'WASM LSP Status'"
          :aria-hidden="!verifying"
        >
          <div class="sb-top-progress-bar" />
        </div>

        <div class="sb-toolbar">
          <div class="sb-tabs">
            <button
              v-for="tab in tabs"
              :key="tab.id"
              type="button"
              class="sb-tab"
              :class="{ active: tab.id === activeTab.id }"
              @click="activeTabId = tab.id"
            >
              <span class="sb-tab-name">{{ tab.fileName }}</span>
              <span
                v-if="(diagnosticsByFile[tab.fileName]?.length ?? 0) > 0"
                class="sb-tab-badge"
              >
                {{ diagnosticsByFile[tab.fileName]!.length }}
              </span>
              <span
                v-if="tabs.length > 1"
                class="sb-tab-close"
                role="button"
                aria-label="Close tab"
                @click.stop="removeTab(tab.id)"
              >×</span>
            </button>
            <button type="button" class="sb-tab sb-tab-add" @click="addCrossFileTab">
              + Add File
            </button>
          </div>

          <div class="sb-controls">
            <div ref="langDropdownRef" class="sb-primer-dropdown">
              <button
                type="button"
                class="sb-primer-trigger"
                aria-haspopup="listbox"
                :aria-expanded="langMenuOpen"
                aria-label="Select engineering language"
                @click="toggleLangMenu"
              >
                <span class="sb-primer-trigger-label">{{ activeLangMeta.name }}</span>
                <span class="sb-primer-trigger-ext">{{ makePrimaryExt(activeLangMeta.ext) }}</span>
                <MsIcon name="chevronDown" :size="14" class="sb-primer-caret" />
              </button>

              <div v-if="langMenuOpen" class="sb-primer-popover" role="dialog" aria-label="Select language">
                <div class="sb-primer-search-wrap">
                  <MsIcon name="search" :size="14" class="sb-primer-search-icon" />
                  <input
                    ref="langSearchInputRef"
                    v-model="langFilter"
                    type="search"
                    class="sb-primer-search"
                    :placeholder="`Search ${allLanguages.length} formats…`"
                    aria-label="Filter languages"
                    @keydown="onLangSearchKeydown"
                  />
                </div>
                <div class="sb-primer-list" role="listbox" aria-label="Engineering languages">
                  <div v-if="groupedFilteredLanguages.length === 0" class="sb-primer-empty">
                    No matching language found.
                  </div>
                  <div v-for="grp in groupedFilteredLanguages" :key="grp.group" class="sb-primer-group">
                    <div class="sb-primer-group-title">{{ grp.title }}</div>
                    <button
                      v-for="lang in grp.items"
                      :key="lang.slug"
                      type="button"
                      role="option"
                      class="sb-primer-option"
                      :class="{
                        'is-selected': lang.slug === activeTab.langSlug,
                        'is-highlighted': flatFilteredLanguages[highlightedLangIndex]?.slug === lang.slug,
                      }"
                      :aria-selected="lang.slug === activeTab.langSlug"
                      @click="selectLanguageFromMenu(lang.slug)"
                    >
                      <span class="sb-primer-check">
                        <MsIcon v-if="lang.slug === activeTab.langSlug" name="check" :size="13" />
                      </span>
                      <span class="sb-primer-opt-name">{{ lang.name }}</span>
                      <span class="sb-primer-opt-ext">{{ makePrimaryExt(lang.ext) }}</span>
                      <span class="sb-primer-opt-tier" :class="`tier-${lang.tier}`">{{ lang.tier }}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <button type="button" class="sb-btn sb-btn-ghost" title="Inject a syntax or digital-thread fault" @click="onInjectFault">
              <span>Inject Fault</span>
            </button>
            <button type="button" class="sb-btn sb-btn-primary" :disabled="verifying" @click="runVerifyAll">
              <MsIcon name="shield" :size="14" />
              <span>{{ verifying ? "Verifying…" : "Verify" }}</span>
            </button>
          </div>
        </div>

        <div v-if="detectedHint" class="sb-hint-bar">
          <span>
            Detected <strong>{{ detectedHint.targetName }}</strong> ({{ detectedHint.reason }}).
          </span>
          <button type="button" class="sb-fix-btn" @click="acceptDetectedLanguage">
            Switch to {{ detectedHint.targetName }} &amp; Verify
          </button>
        </div>
        <div v-else-if="faultBanner" class="sb-hint-bar sb-hint-warn">
          <span>{{ faultBanner }}</span>
        </div>

        <div class="sb-body">
          <div class="sb-editor-pane">
            <UnifiedModelScriptBlock
              :code="activeTab.code"
              :dialect="activeTab.langSlug"
              :filename="activeTab.fileName"
              :active-file-name="activeTab.fileName"
              :project-files="projectFilesMap"
              :highlighted-lines="activeExampleMeta?.highlightedLines"
              :editor-key="`sandbox-${editorKey}`"
              :eager="eagerEditor"
              :show-header="false"
              height="520px"
              initial-view="split"
              card-class="sb-embedded-workbench"
              @update:code="handleCodeChange"
              @update:project-file="handleUpdateProjectFile"
              @select:project-file="handleSelectProjectFile"
              @update:dialect="handleDialectChange"
              @editor-mounted="onWorkbenchMounted"
            />
          </div>

          <div class="sb-results-pane">
            <div class="sb-pane-meta">
              <div class="sb-results-heading">
                <span class="sb-results-title">Diagnostics ({{ totalDiagCount }})</span>
                <div v-if="tabs.length > 1" class="sb-scope-toggle" role="group" aria-label="Diagnostic file scope">
                  <button
                    type="button"
                    class="sb-scope-btn"
                    :class="{ active: diagScope === 'all' }"
                    @click="diagScope = 'all'"
                  >
                    All Tabs ({{ totalDiagCount }})
                  </button>
                  <button
                    type="button"
                    class="sb-scope-btn"
                    :class="{ active: diagScope === 'active' }"
                    @click="diagScope = 'active'"
                  >
                    Active ({{ activeDiagnostics.length }})
                  </button>
                </div>
              </div>
              <button
                v-if="verifyResult?.polyglotDigitalThread?.suggestedEdits?.length"
                type="button"
                class="sb-fix-btn"
                :disabled="verifying"
                @click="applySuggestedQuickFix"
              >
                Apply QuickFix ({{ verifyResult.polyglotDigitalThread.suggestedEdits.length }})
              </button>
            </div>

            <div class="sb-results-scroll">
              <div v-if="workerError" class="sb-alert sb-alert-err">
                Worker error: {{ workerError }}
              </div>

              <div
                v-if="verifyResult?.polyglotDigitalThread"
                class="sb-thread-box"
                :class="verifyResult.polyglotDigitalThread.isSat ? 'is-sat' : 'is-unsat'"
              >
                <div class="sb-thread-top">
                  <strong>Digital Thread: {{ verifyResult.polyglotDigitalThread.status }}</strong>
                  <span>{{ verifyResult.polyglotDigitalThread.fileCount }} files · {{ (verifyResult.polyglotDigitalThread.domains || []).join(", ") }}</span>
                </div>
                <p class="sb-thread-summary">{{ verifyResult.polyglotDigitalThread.summaryText }}</p>
                <ul v-if="verifyResult.polyglotDigitalThread.conflicts?.length" class="sb-conflict-list">
                  <li v-for="(c, idx) in verifyResult.polyglotDigitalThread.conflicts" :key="idx">
                    <strong>[{{ c.theoryName }}]</strong> {{ c.explanation }}
                  </li>
                </ul>
              </div>

              <div v-if="visibleDiagnostics.length === 0 && !verifyResult" class="sb-ready-card">
                <div class="sb-ready-head">
                  <span class="sb-ready-pill">Zero-Install Browser Compiler</span>
                  <span class="sb-ready-meta">{{ activeLangMeta.ruleCount ?? 0 }} rules</span>
                </div>
                <p class="sb-ready-copy">
                  Edit, paste, or drop any of <strong>{{ allLanguages.length }} engineering formats</strong> to run
                  WASM GLR parsing, lint diagnostics, SMT contracts, 3D CAD, and interactive schematics locally.
                </p>
                <div class="sb-ready-checks">
                  <span><MsIcon name="check" :size="12" /> Native WASM GLR parser</span>
                  <span><MsIcon name="check" :size="12" /> LSP QuickFixes</span>
                  <span><MsIcon name="check" :size="12" /> Live Schematics, 3D &amp; SMT</span>
                </div>
              </div>

              <div
                v-else-if="visibleDiagnostics.length === 0 && verifyResult && stageSummary"
                class="sb-verify-banner"
                :class="stageSummary.failed > 0 ? 'is-fail' : 'is-pass'"
              >
                <div class="sb-verify-banner-main">
                  <MsIcon :name="stageSummary.failed > 0 ? 'alert' : 'check'" :size="15" />
                  <span>
                    <template v-if="stageSummary.failed === 0">
                      <strong>Verified</strong> · 0 lint errors · {{ stageSummary.passed }} active check{{
                        stageSummary.passed === 1 ? "" : "s"
                      }} passed
                    </template>
                    <template v-else>
                      <strong>{{ stageSummary.failed }} check{{ stageSummary.failed === 1 ? "" : "s" }} failed</strong> ·
                      {{ stageSummary.passed }} passed
                    </template>
                  </span>
                </div>
                <span class="sb-verify-dur">{{ stageSummary.durationMs }} ms</span>
              </div>

              <ul v-if="visibleDiagnostics.length > 0" class="sb-diag-list">
                <li
                  v-for="(entry, idx) in visibleDiagnostics"
                  :key="entry.key + ':' + idx"
                  class="sb-diag-item"
                  :class="`sev-${entry.diag.severity ?? 1}`"
                  title="Click to switch to tab"
                  @click="revealDiagnosticLocation(entry)"
                >
                  <div class="sb-diag-head">
                    <span class="sb-diag-badge">{{ severityLabel(entry.diag.severity) }}</span>
                    <span v-if="tabs.length > 1" class="sb-diag-file">{{ entry.tab.fileName }}</span>
                    <code v-if="entry.diag.code" class="sb-diag-code">{{ entry.diag.code }}</code>
                    <span class="sb-diag-loc">L{{ entry.diag.range.start.line + 1 }}:{{ entry.diag.range.start.character + 1 }}</span>
                    <button
                      v-if="quickFixByDiagKey[entry.key]"
                      type="button"
                      class="sb-inline-fix"
                      @click.stop="applyDiagnosticQuickFix(quickFixByDiagKey[entry.key]!.changes)"
                    >
                      {{ quickFixByDiagKey[entry.key]!.title }}
                    </button>
                  </div>
                  <span class="sb-diag-msg">{{ entry.diag.message }}</span>
                </li>
              </ul>

              <div v-if="verifyResult?.stages && stageSummary" class="sb-stages-wrap">
                <div class="sb-stages-head">
                  <span class="sb-stages-heading">Verification Checks</span>
                  <span class="sb-stages-counts">
                    <strong class="st-pass">{{ stageSummary.passed }} passed</strong>
                    <template v-if="stageSummary.failed > 0">
                      · <strong class="st-fail">{{ stageSummary.failed }} failed</strong>
                    </template>
                    <template v-if="stageSummary.skipped > 0">
                      · <span class="st-skip">{{ stageSummary.skipped }} not applicable</span>
                    </template>
                  </span>
                </div>

                <ul v-if="activeVerifyStages.length > 0" class="sb-stage-list">
                  <li
                    v-for="st in activeVerifyStages"
                    :key="st.key"
                    class="sb-stage-row"
                    :class="[st.status === 'failed' ? 'is-fail' : 'is-pass', { 'is-open': expandedStages[st.key] }]"
                  >
                    <button
                      type="button"
                      class="sb-stage-trigger"
                      :aria-expanded="Boolean(expandedStages[st.key])"
                      @click="toggleStageExpand(st.key)"
                    >
                      <span class="sb-stage-icon" aria-hidden="true">{{ st.status === "failed" ? "✕" : "✓" }}</span>
                      <span class="sb-stage-text">
                        <span class="sb-stage-title">{{ st.label }}</span>
                        <span class="sb-stage-summary">{{ st.summary }}</span>
                      </span>
                      <span class="sb-stage-meta">{{ st.durationMs }} ms</span>
                    </button>
                    <div v-if="expandedStages[st.key]" class="sb-stage-details">
                      <p class="sb-stage-full-summary">{{ st.summary }}</p>
                      <ul v-if="st.violations.length > 0" class="sb-stage-violations">
                        <li v-for="(v, vIdx) in st.violations" :key="vIdx">{{ v.message }}</li>
                      </ul>
                    </div>
                  </li>
                </ul>

                <div v-if="skippedVerifyStages.length > 0" class="sb-skipped-wrap">
                  <button
                    type="button"
                    class="sb-skipped-toggle"
                    :aria-expanded="showSkippedStages"
                    @click="showSkippedStages = !showSkippedStages"
                  >
                    <span>
                      {{ showSkippedStages ? "▾" : "▸" }}
                      {{ skippedVerifyStages.length }} additional formal engine{{
                        skippedVerifyStages.length === 1 ? "" : "s"
                      }} not applicable to this file
                    </span>
                  </button>
                  <ul v-if="showSkippedStages" class="sb-skipped-list">
                    <li v-for="st in skippedVerifyStages" :key="st.key" class="sb-skipped-item">
                      <strong>{{ st.label }}</strong>
                      <span>{{ st.summary.replace(/^Not evaluated:\s*/i, "") }}</span>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.sandbox-section {
  padding: 40px 24px 56px;
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
.sandbox-section--hero {
  padding: 16px 24px 32px;
  border-top: none;
  background: transparent;
}
@media (min-width: 960px) {
  .sandbox-section {
    padding: 56px 32px;
  }
  .sandbox-section--hero {
    padding: 16px 32px 36px;
  }
}
.sandbox-container {
  max-width: calc(var(--vp-layout-max-width, 1440px) - 64px);
  margin: 0 auto;
}
.sandbox-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-end;
  gap: 16px;
  margin-bottom: 20px;
}
.sandbox-header--hero {
  align-items: center;
  margin-bottom: 12px;
}
.sandbox-hero-lead {
  display: flex;
  align-items: center;
}
.sandbox-hero-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sandbox-hero-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #10b981;
}
.sandbox-hero-sep {
  color: var(--vp-c-text-3);
}
.sandbox-eyebrow {
  display: inline-block;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--vp-c-brand-1);
  margin-bottom: 6px;
}
.sandbox-title {
  margin: 0 0 8px;
  font-size: 28px;
  line-height: 1.2;
}
.sandbox-subtitle {
  margin: 0;
  color: var(--vp-c-text-2);
  max-width: 680px;
}
.sandbox-header-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.sandbox-card {
  position: relative;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg);
  overflow: visible;
  transition: border-color 0.15s ease;
}
.sandbox-card--hero {
  box-shadow: 0 18px 48px -20px rgba(15, 23, 42, 0.18);
}
.sandbox-card.is-dragging {
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 0 0 2px var(--vp-c-brand-soft);
}
.sb-top-progress {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  border-top-left-radius: inherit;
  border-top-right-radius: inherit;
  overflow: hidden;
  pointer-events: none;
  opacity: 0;
  z-index: 20;
  transition: opacity 0.18s ease;
  background: color-mix(in srgb, var(--vp-c-brand-1) 14%, transparent);
}
.sb-top-progress.is-active {
  opacity: 1;
}
.sb-top-progress-bar {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 38%;
  border-radius: 999px;
  background: linear-gradient(90deg, transparent, var(--vp-c-brand-1, #2563eb), #22d3ee, transparent);
  animation: sb-progress-slide 1.15s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}
@keyframes sb-progress-slide {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(280%);
  }
}
.sb-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--vp-c-divider);
  border-top-left-radius: inherit;
  border-top-right-radius: inherit;
  background: var(--vp-c-bg-alt);
}
.sb-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.sb-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 13px;
  cursor: pointer;
}
.sb-tab.active {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
  font-weight: 600;
}
.sb-tab-badge {
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(239, 68, 68, 0.16);
  color: #ef4444;
  font-size: 11px;
}
.sb-tab-close {
  opacity: 0.7;
  padding-left: 2px;
}
.sb-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.sb-primer-dropdown {
  position: relative;
}
.sb-primer-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  min-width: 185px;
  max-width: 260px;
  border-radius: 6px;
  border: 1px solid #d0d7de;
  background: #f6f8fa;
  color: #1f2328;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.sb-primer-trigger:hover {
  background: #f3f4f6;
  border-color: #afb8c1;
}
.sb-primer-trigger-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-primer-trigger-ext {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(175, 184, 193, 0.2);
  color: #656d76;
  flex-shrink: 0;
}
.sb-primer-caret {
  margin-left: auto;
  color: #656d76;
}
.sb-primer-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  width: 320px;
  max-width: min(320px, calc(100vw - 32px));
  border-radius: 12px;
  border: 1px solid #d0d7de;
  background: #ffffff;
  color: #1f2328;
  box-shadow: 0 8px 24px rgba(140, 149, 159, 0.25);
  overflow: hidden;
}
.sb-primer-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  padding: 8px;
  border-bottom: 1px solid #d8dee4;
  background: #ffffff;
}
.sb-primer-search-icon {
  position: absolute;
  left: 18px;
  color: #656d76;
  pointer-events: none;
}
.sb-primer-search {
  width: 100%;
  padding: 6px 10px 6px 30px;
  border-radius: 6px;
  border: 1px solid #d0d7de;
  background: #f6f8fa;
  color: #1f2328;
  font-size: 13px;
  outline: none;
}
.sb-primer-list {
  max-height: 320px;
  overflow-y: auto;
  padding: 6px;
}
.sb-primer-empty {
  padding: 18px 12px;
  text-align: center;
  font-size: 12.5px;
  color: #656d76;
}
.sb-primer-group + .sb-primer-group {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid #eaeef2;
}
.sb-primer-group-title {
  padding: 4px 8px;
  font-size: 11px;
  font-weight: 600;
  color: #656d76;
}
.sb-primer-option {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #1f2328;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.sb-primer-option:hover,
.sb-primer-option.is-highlighted {
  background: rgba(208, 215, 222, 0.32);
}
.sb-primer-option.is-selected {
  background: rgba(9, 105, 218, 0.1);
  font-weight: 600;
}
.sb-primer-check {
  width: 14px;
  height: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #0969da;
  flex-shrink: 0;
}
.sb-primer-opt-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-primer-opt-ext {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: #656d76;
  flex-shrink: 0;
}
.sb-primer-opt-tier {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid #d0d7de;
  color: #656d76;
  text-transform: capitalize;
  flex-shrink: 0;
}
.sb-primer-opt-tier.tier-beta {
  color: #0969da;
  border-color: rgba(9, 105, 218, 0.35);
}
.sb-hint-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  font-size: 13px;
  background: var(--vp-c-brand-soft);
  border-bottom: 1px solid var(--vp-c-divider);
}
.sb-hint-bar.sb-hint-warn {
  background: rgba(245, 158, 11, 0.12);
}
.sb-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
  border: 1px solid transparent;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
.sb-btn-primary {
  background: var(--ms-brand, #2563eb);
  color: #fff;
}
.sb-btn-primary:hover:not(:disabled) {
  background: var(--ms-brand-hover, #1d4ed8);
}
.sb-btn-primary:disabled {
  opacity: 0.65;
  cursor: wait;
}
.sb-btn-ghost {
  background: var(--vp-c-bg);
  border-color: var(--vp-c-divider);
  color: var(--vp-c-text-1);
}
.sb-btn-ghost:hover {
  border-color: var(--vp-c-brand-1);
}
.sb-btn-outline {
  background: transparent;
  border-color: var(--vp-c-divider);
  color: var(--vp-c-text-1);
}
.sb-btn-outline:hover {
  border-color: var(--vp-c-brand-1);
}
.sb-body {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(300px, 0.65fr);
  min-height: 520px;
  border-bottom-left-radius: inherit;
  border-bottom-right-radius: inherit;
}
.sb-editor-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-right: 1px solid var(--vp-c-divider);
  border-bottom-left-radius: inherit;
  overflow: hidden;
}
.sb-editor-pane :deep(.sb-embedded-workbench) {
  margin: 0 !important;
  border: none !important;
  border-radius: 0 !important;
}
.sb-results-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  max-height: 520px;
  padding: 12px 14px;
  gap: 10px;
  border-bottom-right-radius: inherit;
  overflow: hidden;
}
.sb-results-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-right: 2px;
}
@media (max-width: 1024px) {
  .sb-body {
    grid-template-columns: 1fr;
  }
  .sb-editor-pane {
    border-right: none;
    border-bottom: 1px solid var(--vp-c-divider);
  }
  .sb-results-pane {
    max-height: 420px;
  }
}
.sb-pane-meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 0 0 8px;
  font-size: 12px;
  color: var(--vp-c-text-2);
  border-bottom: 1px solid var(--vp-c-divider);
  flex-shrink: 0;
}
.sb-results-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.sb-results-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sb-scope-toggle {
  display: inline-flex;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  overflow: hidden;
}
.sb-scope-btn {
  padding: 2px 8px;
  font-size: 11px;
  background: transparent;
  color: var(--vp-c-text-2);
  border: none;
  cursor: pointer;
}
.sb-scope-btn.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}
.sb-fix-btn {
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  border: 1px solid var(--vp-c-brand-1);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.sb-ready-card {
  padding: 12px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sb-ready-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sb-ready-pill {
  font-size: 11px;
  font-weight: 700;
  color: var(--vp-c-brand-1);
}
.sb-ready-meta {
  font-size: 11px;
  color: var(--vp-c-text-3);
}
.sb-ready-copy {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--vp-c-text-2);
}
.sb-ready-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}
.sb-ready-checks span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.sb-thread-box {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  font-size: 13px;
}
.sb-thread-box.is-sat {
  border-color: rgba(34, 197, 94, 0.4);
  background: rgba(34, 197, 94, 0.08);
}
.sb-thread-box.is-unsat {
  border-color: rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.08);
}
.sb-thread-top {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
.sb-thread-summary {
  margin: 0;
  color: var(--vp-c-text-2);
}
.sb-conflict-list {
  margin: 6px 0 0;
  padding-left: 18px;
  font-size: 12px;
}
.sb-diag-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sb-diag-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  font-size: 12px;
  cursor: pointer;
}
.sb-diag-item:hover {
  border-color: var(--vp-c-brand-1);
}
.sb-diag-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.sb-diag-msg {
  color: var(--vp-c-text-1);
  line-height: 1.4;
}
.sb-diag-badge {
  font-weight: 600;
  color: #ef4444;
}
.sb-diag-item.sev-2 .sb-diag-badge {
  color: #f59e0b;
}
.sb-diag-item.sev-3 .sb-diag-badge,
.sb-diag-item.sev-4 .sb-diag-badge {
  color: #38bdf8;
}
.sb-diag-loc {
  color: var(--vp-c-text-3);
  font-family: var(--vp-font-family-mono);
}
.sb-diag-file {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  color: var(--vp-c-text-2);
}
.sb-inline-fix {
  margin-left: auto;
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.sb-inline-fix:hover {
  background: var(--ms-brand, #2563eb);
  border-color: var(--ms-brand, #2563eb);
  color: #fff;
}
.sb-alert {
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 13px;
}
.sb-alert-err {
  background: rgba(239, 68, 68, 0.12);
  color: #ef4444;
}
.sb-verify-banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 8px 11px;
  border-radius: 8px;
  font-size: 12.5px;
  border: 1px solid rgba(16, 185, 129, 0.32);
  background: rgba(16, 185, 129, 0.09);
  color: var(--vp-c-text-1);
}
.sb-verify-banner.is-fail {
  border-color: rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.1);
}
.sb-verify-banner-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.sb-verify-banner.is-pass .sb-verify-banner-main :deep(svg) {
  color: #10b981;
  flex-shrink: 0;
}
.sb-verify-banner.is-fail .sb-verify-banner-main :deep(svg) {
  color: #ef4444;
  flex-shrink: 0;
}
.sb-verify-dur {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-3);
  flex-shrink: 0;
}
.sb-stages-wrap {
  margin-top: 2px;
  padding-top: 8px;
  border-top: 1px solid var(--vp-c-divider);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sb-stages-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--vp-c-text-2);
}
.sb-stages-heading {
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sb-stages-counts {
  font-size: 11.5px;
}
.st-pass {
  color: #10b981;
}
.st-fail {
  color: #ef4444;
}
.st-skip {
  color: var(--vp-c-text-3);
}
.sb-stage-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.sb-stage-row {
  border-radius: 7px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  overflow: hidden;
}
.sb-stage-row.is-fail {
  border-color: rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.08);
}
.sb-stage-trigger {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 9px;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
  color: var(--vp-c-text-1);
}
.sb-stage-icon {
  font-size: 11.5px;
  font-weight: 700;
  line-height: 1.4;
  flex-shrink: 0;
  color: #10b981;
}
.sb-stage-row.is-fail .sb-stage-icon {
  color: #ef4444;
}
.sb-stage-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
  gap: 1px;
}
.sb-stage-title {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--vp-c-text-1);
}
.sb-stage-summary {
  font-size: 11px;
  line-height: 1.35;
  color: var(--vp-c-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sb-stage-meta {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  color: var(--vp-c-text-3);
  flex-shrink: 0;
  line-height: 1.5;
}
.sb-stage-details {
  padding: 0 9px 8px 25px;
  font-size: 11.5px;
  color: var(--vp-c-text-2);
  line-height: 1.45;
}
.sb-stage-full-summary {
  margin: 0;
}
.sb-stage-violations {
  margin: 4px 0 0;
  padding-left: 16px;
  color: #ef4444;
}
.sb-skipped-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sb-skipped-toggle {
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--vp-c-text-3);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}
.sb-skipped-list {
  list-style: none;
  margin: 0;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px dashed var(--vp-c-divider);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--vp-c-text-3);
}
</style>

<style>
html.dark #polyglot-sandbox .sb-primer-trigger {
  border-color: #30363d;
  background: #21262d;
  color: #f0f6fc;
}
html.dark #polyglot-sandbox .sb-primer-trigger:hover {
  background: #30363d;
  border-color: #8b949e;
}
html.dark #polyglot-sandbox .sb-primer-trigger-ext,
html.dark #polyglot-sandbox .sb-primer-caret {
  color: #8b949e;
}
html.dark #polyglot-sandbox .sb-primer-popover {
  border-color: #30363d;
  background: #161b22;
  color: #f0f6fc;
  box-shadow: 0 16px 36px rgba(1, 4, 9, 0.72);
}
html.dark #polyglot-sandbox .sb-primer-search-wrap {
  border-bottom-color: #30363d;
  background: #161b22;
}
html.dark #polyglot-sandbox .sb-primer-search {
  border-color: #30363d;
  background: #0d1117;
  color: #f0f6fc;
}
html.dark #polyglot-sandbox .sb-primer-option {
  color: #f0f6fc;
}
html.dark #polyglot-sandbox .sb-primer-option:hover,
html.dark #polyglot-sandbox .sb-primer-option.is-highlighted {
  background: rgba(177, 186, 196, 0.12);
}
html.dark #polyglot-sandbox .sb-primer-option.is-selected {
  background: rgba(56, 139, 253, 0.16);
}
html.dark #polyglot-sandbox .sb-primer-check {
  color: #58a6ff;
}
html.dark #polyglot-sandbox .sandbox-card--hero {
  box-shadow:
    0 28px 72px -24px rgba(0, 0, 0, 0.65),
    0 0 0 1px rgba(56, 189, 248, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.06);
}
</style>
