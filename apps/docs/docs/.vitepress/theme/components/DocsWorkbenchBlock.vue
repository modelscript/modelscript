<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser } from "vitepress";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import languagesData from "../data/languages.generated.json";
import type { SharedLspDiagnostic } from "../util/docs-editor-mount.js";
import { loadDocsEditorModule } from "../util/load-docs-editor.js";
import {
  applyStackedFaults,
  getFaultCatalogForLanguage,
  type FaultDefinition,
} from "../util/polyglot-paste-detector.js";
import LanguageFileIcon from "./LanguageFileIcon.vue";
import MsIcon from "./MsIcon.vue";
import UnifiedModelScriptBlock from "./UnifiedModelScriptBlock.vue";

type DocsWorkbenchView = "split" | "diagram" | "code" | "simulation" | "3d" | "inspector" | "preview";

export interface WorkbenchCompanionFile {
  filename: string;
  langSlug: string;
  code: string;
}

interface WorkbenchFileTab {
  filename: string;
  langSlug: string;
  code: string;
}

interface GeneratedLangEntry {
  slug: string;
  name: string;
  ext: string;
  workbenchViews?: {
    diagram: boolean;
    simulation: boolean;
    threeD: boolean;
    inspector?: boolean;
    defaultView: "diagram" | "code" | "simulation" | "3d" | "inspector";
  };
}

const props = withDefaults(
  defineProps<{
    code: string;
    dialect: string;
    filename?: string;
    title?: string;
    description?: string;
    badge?: string;
    height?: string;
    initialView?: DocsWorkbenchView;
    highlightedLines?: string[];
    permalinkToken?: string;
    editorKey?: string | number;
    cardClass?: string;
    previewSvgDark?: string;
    previewSvgLight?: string;
    previewViewLabel?: string;
    companionFiles?: WorkbenchCompanionFile[];
    enableFaultInjection?: boolean;
  }>(),
  {
    badge: "Live Example",
    height: "clamp(560px, 70vh, 720px)",
    initialView: "split",
    enableFaultInjection: true,
  },
);

const langBySlug = new Map<string, GeneratedLangEntry>(
  (languagesData as GeneratedLangEntry[]).map((entry) => [entry.slug, entry]),
);

function buildInitialFileTabs(): WorkbenchFileTab[] {
  const primaryName = props.filename || `model.${props.dialect || "mo"}`;
  const tabs: WorkbenchFileTab[] = [
    { filename: primaryName, langSlug: props.dialect, code: props.code },
  ];
  if (Array.isArray(props.companionFiles)) {
    for (const cf of props.companionFiles) {
      if (cf && cf.filename && cf.filename !== primaryName) {
        tabs.push({ filename: cf.filename, langSlug: cf.langSlug, code: cf.code });
      }
    }
  }
  return tabs;
}

const fileTabs = ref<WorkbenchFileTab[]>(buildInitialFileTabs());
const activeFileIdx = ref(0);
const hasInteractedWithTabs = ref(false);
const sidecarFiles = ref<Record<string, string>>({});

const activeFile = computed<WorkbenchFileTab>(
  () =>
    fileTabs.value[activeFileIdx.value] ??
    fileTabs.value[0] ?? {
      filename: props.filename || `model.${props.dialect || "mo"}`,
      langSlug: props.dialect,
      code: props.code,
    },
);

const activeLangSlug = computed(() => activeFile.value.langSlug || props.dialect);
const displayFilename = computed(() => activeFile.value.filename);
const isPrimaryFileActive = computed(() => activeFileIdx.value === 0);
const isMarkdownActive = computed(
  () =>
    activeLangSlug.value === "markdown" ||
    activeFile.value.filename.toLowerCase().endsWith(".md"),
);

const langMeta = computed(() => langBySlug.get(activeLangSlug.value));

const supportedViews = computed(() => {
  if (isMarkdownActive.value) {
    return {
      preview: true,
      diagram: false,
      simulation: false,
      threeD: false,
      inspector: false,
    };
  }
  const wv = langMeta.value?.workbenchViews;
  return {
    preview: false,
    diagram: wv?.diagram ?? true,
    simulation: wv?.simulation ?? false,
    threeD: wv?.threeD ?? false,
    inspector: wv?.inspector ?? false,
  };
});

const hasVisualPane = computed(
  () =>
    supportedViews.value.diagram ||
    supportedViews.value.simulation ||
    supportedViews.value.threeD ||
    supportedViews.value.inspector,
);

const projectFilesMap = computed<Record<string, string> | undefined>(() => {
  if (fileTabs.value.length <= 1 && Object.keys(sidecarFiles.value).length === 0) {
    return undefined;
  }
  const out: Record<string, string> = { ...sidecarFiles.value };
  for (const t of fileTabs.value) {
    out[t.filename] = t.code;
  }
  return out;
});

const expectedFaultedCode = ref(props.code);
const activeFaultIds = ref<string[]>([]);
const faultBanner = ref<string | null>(null);
const faultMenuOpen = ref(false);
const faultDropdownRef = ref<HTMLElement | null>(null);

const activeView = ref<DocsWorkbenchView>(props.initialView);
const simulateTriggerCount = ref(0);
const hasSimulatedCurrentModel = ref(false);

const editorMounted = ref(false);
const verifying = ref(false);
const showProgressBar = ref(false);
const diagnosticsByFile = ref<Record<string, SharedLspDiagnostic[]>>({});
const diagnostics = computed<SharedLspDiagnostic[]>(
  () => diagnosticsByFile.value[displayFilename.value] ?? [],
);
const diagnosticsOpen = ref(false);
const workerError = ref<string | null>(null);
const verifyResult = ref<any>(null);
const latestUri = ref<string>("");

const faultCatalog = computed<FaultDefinition[]>(() =>
  props.enableFaultInjection && isPrimaryFileActive.value
    ? getFaultCatalogForLanguage(props.dialect)
    : [],
);

const isUserModified = computed(() => {
  if ((fileTabs.value[0]?.code ?? "") !== expectedFaultedCode.value) return true;
  if (!Array.isArray(props.companionFiles)) return false;
  return props.companionFiles.some((cf, idx) => {
    const tab = fileTabs.value[idx + 1];
    return tab && tab.code !== cf.code;
  });
});
const isDirty = computed(() => activeFaultIds.value.length > 0 || isUserModified.value);

const errorCount = computed(() => diagnostics.value.filter((d) => (d.severity ?? 1) === 1).length);
const warningCount = computed(() => diagnostics.value.filter((d) => d.severity === 2).length);
const totalIssueCount = computed(() => diagnostics.value.length);

let faultMutationSeq = 0;
let verifyReqSeq = 0;
let autoVerifyTimer: ReturnType<typeof setTimeout> | null = null;
let progressBarTimer: ReturnType<typeof setTimeout> | null = null;
let stopSharedDiagnostics: (() => void) | null = null;
let previousIssueCount = 0;

function resolveLspBasePath(): string {
  const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
  return `${rawBase}/lsp`;
}

function resetStateForNewExample(): void {
  faultMutationSeq++;
  verifyReqSeq++;
  if (autoVerifyTimer) {
    clearTimeout(autoVerifyTimer);
    autoVerifyTimer = null;
  }
  fileTabs.value = buildInitialFileTabs();
  activeFileIdx.value = 0;
  hasInteractedWithTabs.value = false;
  sidecarFiles.value = {};
  expectedFaultedCode.value = props.code;
  activeFaultIds.value = [];
  faultBanner.value = null;
  faultMenuOpen.value = false;
  activeView.value = props.initialView;
  hasSimulatedCurrentModel.value = false;
  simulateTriggerCount.value = 0;
  diagnosticsByFile.value = {};
  diagnosticsOpen.value = false;
  workerError.value = null;
  verifyResult.value = null;
  previousIssueCount = 0;
}

watch(
  [() => props.dialect, () => props.code, () => props.filename, () => props.companionFiles],
  () => {
    resetStateForNewExample();
    if (editorMounted.value) {
      scheduleAutoVerify(220);
    }
  },
);

function selectFileTab(idx: number): void {
  if (idx < 0 || idx >= fileTabs.value.length) return;
  activeFileIdx.value = idx;
  hasInteractedWithTabs.value = true;
  faultMenuOpen.value = false;
  const tab = fileTabs.value[idx]!;
  const isMd = tab.langSlug === "markdown" || tab.filename.toLowerCase().endsWith(".md");
  if (isMd) {
    activeView.value = "preview";
  } else if (activeView.value === "preview") {
    activeView.value = props.initialView === "preview" ? "split" : props.initialView;
  }
}

function selectView(view: DocsWorkbenchView): void {
  if (view === "preview") {
    hasInteractedWithTabs.value = true;
  }
  activeView.value = view;
  if (view === "simulation" && !hasSimulatedCurrentModel.value) {
    hasSimulatedCurrentModel.value = true;
    simulateTriggerCount.value++;
  }
}

function handleActiveViewChange(view: string): void {
  // While in split mode, ModelScriptEditor reports the active right-hand visual pane
  // (e.g. "3d" for STEP or "diagram" for SysML v2) via onActiveViewChange. Keep split mode
  // active unless the user explicitly switches tabs in our toolbar.
  if (activeView.value === "split" && view !== "split") {
    return;
  }
  if (
    view === "split" ||
    view === "diagram" ||
    view === "code" ||
    view === "simulation" ||
    view === "3d" ||
    view === "inspector" ||
    view === "preview"
  ) {
    activeView.value = view;
  }
}

function handleCodeChange(nextCode: string): void {
  const tab = fileTabs.value[activeFileIdx.value];
  if (tab) {
    tab.code = nextCode;
  }
  if (activeFileIdx.value === 0) {
    hasSimulatedCurrentModel.value = false;
  }
  if (editorMounted.value) {
    scheduleAutoVerify(350);
  }
}

function handleUpdateProjectFile(fileName: string, nextContent: string): void {
  if (fileName.endsWith(".layout")) {
    if (sidecarFiles.value[fileName] !== nextContent) {
      sidecarFiles.value = { ...sidecarFiles.value, [fileName]: nextContent };
    }
    return;
  }
  const tab = fileTabs.value.find((t) => t.filename === fileName);
  if (tab && tab.code !== nextContent) {
    tab.code = nextContent;
    if (editorMounted.value) {
      scheduleAutoVerify(150);
    }
  }
}

function handleSelectProjectFile(fileName: string): void {
  const idx = fileTabs.value.findIndex((t) => t.filename === fileName);
  if (idx >= 0 && idx !== activeFileIdx.value) {
    selectFileTab(idx);
  }
}

function toggleFaultMenu(): void {
  faultMenuOpen.value = !faultMenuOpen.value;
}

function closeFaultMenu(): void {
  faultMenuOpen.value = false;
}

function faultCategoryLabel(category: string): string {
  if (category === "syntax") return "Syntax";
  if (category === "linter") return "Linter";
  return "Semantic";
}

function severityLabel(severity?: number): string {
  if (severity === 2) return "Warning";
  if (severity === 3) return "Info";
  if (severity === 4) return "Hint";
  return "Error";
}

function severityClass(severity?: number): string {
  if (severity === 2) return "is-warning";
  if (severity === 3 || severity === 4) return "is-info";
  return "is-error";
}

async function attachSharedDiagnostics(): Promise<void> {
  if (!inBrowser || stopSharedDiagnostics) return;
  try {
    const mod = await loadDocsEditorModule();
    if (stopSharedDiagnostics) return;
    stopSharedDiagnostics = mod.onSharedLspDiagnostics((uri, diags) => {
      for (const tab of fileTabs.value) {
        const cleanName = tab.filename.replace(/^\/+/, "");
        if ((tab === activeFile.value && uri === latestUri.value) || uri.endsWith(`/${cleanName}`)) {
          diagnosticsByFile.value = { ...diagnosticsByFile.value, [tab.filename]: diags };
          break;
        }
      }
      if (diags.length > 0 && previousIssueCount === 0 && activeFaultIds.value.length > 0) {
        diagnosticsOpen.value = true;
      }
      previousIssueCount = diags.length;
    });
  } catch {
    // Diagnostics remain empty if LSP module fails to load
  }
}

function scheduleAutoVerify(delayMs = 300): void {
  if (!inBrowser) return;
  if (autoVerifyTimer) clearTimeout(autoVerifyTimer);
  autoVerifyTimer = setTimeout(() => {
    autoVerifyTimer = null;
    void runVerifyAll("auto");
  }, delayMs);
}

async function runVerifyAll(source: "auto" | "manual" = "manual"): Promise<void> {
  if (!inBrowser) return;
  if (autoVerifyTimer) {
    clearTimeout(autoVerifyTimer);
    autoVerifyTimer = null;
  }
  const reqSeq = ++verifyReqSeq;
  verifying.value = true;
  if (progressBarTimer) {
    clearTimeout(progressBarTimer);
    progressBarTimer = null;
  }
  if (source === "manual") {
    showProgressBar.value = true;
  } else {
    showProgressBar.value = false;
    progressBarTimer = setTimeout(() => {
      progressBarTimer = null;
      if (verifying.value && reqSeq === verifyReqSeq) {
        showProgressBar.value = true;
      }
    }, 350);
  }
  workerError.value = null;
  try {
    await attachSharedDiagnostics();
    const mod = await loadDocsEditorModule();
    if (reqSeq !== verifyReqSeq) return;
    const { report, activeUri } = await mod.verifyAllSharedLsp(
      fileTabs.value.map((tab) => ({ fileName: tab.filename, langSlug: tab.langSlug, code: tab.code })),
      displayFilename.value,
      resolveLspBasePath(),
    );
    if (reqSeq !== verifyReqSeq) return;
    latestUri.value = activeUri;
    verifyResult.value = report;
  } catch (err: unknown) {
    if (reqSeq === verifyReqSeq) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== "SUPERSEDED") {
        workerError.value = msg;
      }
    }
  } finally {
    if (reqSeq === verifyReqSeq) {
      if (progressBarTimer) {
        clearTimeout(progressBarTimer);
        progressBarTimer = null;
      }
      showProgressBar.value = false;
      verifying.value = false;
    }
  }
}

async function applyFaultIds(nextFaultIds: string[]): Promise<void> {
  const seq = ++faultMutationSeq;
  activeFaultIds.value = [...nextFaultIds];

  if (nextFaultIds.length === 0) {
    expectedFaultedCode.value = props.code;
    if (fileTabs.value[0]) {
      fileTabs.value[0].code = props.code;
    }
    if (Array.isArray(props.companionFiles)) {
      props.companionFiles.forEach((cf, idx) => {
        const tab = fileTabs.value[idx + 1];
        if (tab) tab.code = cf.code;
      });
    }
    faultBanner.value = null;
    hasSimulatedCurrentModel.value = false;
    await nextTick();
    if (seq !== faultMutationSeq) return;
    await runVerifyAll();
    return;
  }

  const localRes = applyStackedFaults(props.dialect, props.code, nextFaultIds);
  expectedFaultedCode.value = localRes.code;
  if (fileTabs.value[0]) {
    fileTabs.value[0].code = localRes.code;
  }
  faultBanner.value = localRes.label;
  hasSimulatedCurrentModel.value = false;
  diagnosticsOpen.value = true;

  // Ensure code is visible when a fault is injected (keep split if already split, otherwise show code)
  if (activeView.value !== "split" && activeView.value !== "code") {
    activeView.value = "split";
  }

  if (inBrowser) {
    try {
      const mod = await loadDocsEditorModule();
      if (seq !== faultMutationSeq) return;
      const res = await mod.injectFaultsSharedLsp(props.dialect, props.code, nextFaultIds, resolveLspBasePath());
      if (seq !== faultMutationSeq) return;
      if (res?.success && typeof res.code === "string") {
        expectedFaultedCode.value = res.code;
        if (fileTabs.value[0]) {
          fileTabs.value[0].code = res.code;
        }
        faultBanner.value = res.label;
      }
    } catch {
      // Keep local CST-anchor result
    }
  }

  if (seq !== faultMutationSeq) return;
  await nextTick();
  await runVerifyAll();
}

async function onSelectFault(fault: FaultDefinition): Promise<void> {
  const alreadyActive = activeFaultIds.value.includes(fault.id);
  const nextIds = alreadyActive
    ? activeFaultIds.value.filter((id) => id !== fault.id)
    : [...activeFaultIds.value, fault.id];
  await applyFaultIds(nextIds);
}

async function onResetClean(): Promise<void> {
  closeFaultMenu();
  await applyFaultIds([]);
}

function applyTextEdits(source: string, edits: Array<{ range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }>): string {
  const lines = source.split("\n");
  const lineOffsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }
  const toOffset = (pos: { line: number; character: number }) => {
    const lineIdx = Math.max(0, Math.min(pos.line, lineOffsets.length - 1));
    return (lineOffsets[lineIdx] ?? 0) + pos.character;
  };
  const sorted = [...edits]
    .map((e) => ({ start: toOffset(e.range.start), end: toOffset(e.range.end), newText: e.newText }))
    .sort((a, b) => b.start - a.start);
  let out = source;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.newText + out.slice(edit.end);
  }
  return out;
}

async function applySuggestedQuickFix(): Promise<void> {
  const suggested = verifyResult.value?.polyglotDigitalThread?.suggestedEdits;
  if (!Array.isArray(suggested) || suggested.length === 0) return;
  const edits = suggested
    .map((item: any) => item?.edit ?? item)
    .filter((e: any) => e?.range?.start && e?.range?.end && typeof e?.newText === "string");
  if (edits.length === 0) return;
  const tab = fileTabs.value[activeFileIdx.value];
  if (tab) {
    tab.code = applyTextEdits(tab.code, edits);
  }
  activeFaultIds.value = [];
  faultBanner.value = null;
  await nextTick();
  await runVerifyAll();
}

function onEditorMounted(): void {
  editorMounted.value = true;
  scheduleAutoVerify(250);
}

function onDocumentClick(ev: MouseEvent): void {
  if (!faultMenuOpen.value) return;
  const target = ev.target as Node | null;
  if (faultDropdownRef.value && target && !faultDropdownRef.value.contains(target)) {
    closeFaultMenu();
  }
}

function onDocumentKeydown(ev: KeyboardEvent): void {
  if (ev.key === "Escape" && faultMenuOpen.value) {
    closeFaultMenu();
  }
}

onMounted(() => {
  if (!inBrowser) return;
  document.addEventListener("click", onDocumentClick);
  document.addEventListener("keydown", onDocumentKeydown);
});

onBeforeUnmount(() => {
  if (autoVerifyTimer) {
    clearTimeout(autoVerifyTimer);
    autoVerifyTimer = null;
  }
  stopSharedDiagnostics?.();
  stopSharedDiagnostics = null;
  if (inBrowser) {
    document.removeEventListener("click", onDocumentClick);
    document.removeEventListener("keydown", onDocumentKeydown);
  }
});
</script>

<template>
  <UnifiedModelScriptBlock
    :code="activeFile.code"
    :dialect="activeLangSlug"
    :filename="displayFilename"
    :active-file-name="displayFilename"
    :project-files="projectFilesMap"
    :eager="hasInteractedWithTabs"
    :title="title"
    :description="description"
    :badge="badge"
    :height="height"
    :initial-view="activeView"
    :highlighted-lines="isPrimaryFileActive ? highlightedLines : undefined"
    :permalink-token="permalinkToken"
    :preview-svg-dark="isPrimaryFileActive ? previewSvgDark : undefined"
    :preview-svg-light="isPrimaryFileActive ? previewSvgLight : undefined"
    :preview-view-label="previewViewLabel"
    :editor-key="editorKey"
    :card-class="cardClass"
    :hide-center-floating-toolbar="true"
    :simulate-trigger-count="simulateTriggerCount"
    @update:code="handleCodeChange"
    @update:project-file="handleUpdateProjectFile"
    @select:project-file="handleSelectProjectFile"
    @active-view-change="handleActiveViewChange"
    @editor-mounted="onEditorMounted"
  >
    <template #header-actions>
      <slot name="header-actions" />
    </template>

    <template #toolbar>
      <slot name="sub-toolbar" />

      <div v-if="fileTabs.length > 1" class="dwb-file-tabs" role="tablist" aria-label="Example workspace files">
        <button
          v-for="(tab, idx) in fileTabs"
          :key="tab.filename"
          type="button"
          role="tab"
          class="dwb-file-tab"
          :class="{ active: activeFileIdx === idx }"
          :aria-selected="activeFileIdx === idx"
          :title="tab.filename"
          @click="selectFileTab(idx)"
        >
          <LanguageFileIcon :lang="tab.langSlug" :size="16" class="dwb-file-tab-icon" />
          <span class="dwb-file-tab-name">{{ tab.filename }}</span>
          <span v-if="(diagnosticsByFile[tab.filename]?.length ?? 0) > 0" class="dwb-file-tab-badge">
            {{ diagnosticsByFile[tab.filename]!.length }}
          </span>
        </button>
      </div>

      <div class="dwb-toolbar">
        <div class="dwb-view-switch" role="tablist" aria-label="Workbench view">
          <button
            v-if="supportedViews.preview"
            type="button"
            role="tab"
            class="dwb-view-btn"
            :class="{ active: activeView === 'preview' }"
            :aria-selected="activeView === 'preview'"
            @click="selectView('preview')"
          >
            Preview
          </button>
          <button
            v-if="hasVisualPane"
            type="button"
            role="tab"
            class="dwb-view-btn"
            :class="{ active: activeView === 'split' }"
            :aria-selected="activeView === 'split'"
            @click="selectView('split')"
          >
            Split
          </button>
          <button
            v-if="supportedViews.diagram"
            type="button"
            role="tab"
            class="dwb-view-btn"
            :class="{ active: activeView === 'diagram' }"
            :aria-selected="activeView === 'diagram'"
            @click="selectView('diagram')"
          >
            Diagram
          </button>
          <button
            type="button"
            role="tab"
            class="dwb-view-btn"
            :class="{ active: activeView === 'code' }"
            :aria-selected="activeView === 'code'"
            @click="selectView('code')"
          >
            Code
          </button>
          <button
            v-if="supportedViews.simulation"
            type="button"
            role="tab"
            class="dwb-view-btn"
            :class="{ active: activeView === 'simulation' }"
            :aria-selected="activeView === 'simulation'"
            @click="selectView('simulation')"
          >
            Simulation
          </button>
          <button
            v-if="supportedViews.threeD"
            type="button"
            role="tab"
            class="dwb-view-btn"
            :class="{ active: activeView === '3d' }"
            :aria-selected="activeView === '3d'"
            @click="selectView('3d')"
          >
            3D
          </button>
          <button
            v-if="supportedViews.inspector"
            type="button"
            role="tab"
            class="dwb-view-btn"
            :class="{ active: activeView === 'inspector' }"
            :aria-selected="activeView === 'inspector'"
            @click="selectView('inspector')"
          >
            Inspector
          </button>
        </div>

        <div class="dwb-actions">
          <button
            v-if="isDirty"
            type="button"
            class="dwb-btn dwb-btn-ghost"
            title="Restore original clean example"
            @click="onResetClean"
          >
            Reset
          </button>

          <div v-if="faultCatalog.length > 0" ref="faultDropdownRef" class="dwb-dropdown">
            <button
              type="button"
              class="dwb-btn dwb-fault-trigger"
              :class="{ 'has-faults': activeFaultIds.length > 0 }"
              aria-haspopup="menu"
              :aria-expanded="faultMenuOpen"
              title="Inject stackable syntax, linter, or semantic faults"
              @click="toggleFaultMenu"
            >
              <span>Inject Fault</span>
              <span v-if="activeFaultIds.length > 0" class="dwb-fault-count">{{ activeFaultIds.length }}</span>
              <MsIcon name="chevronDown" :size="12" />
            </button>

            <div
              v-if="faultMenuOpen"
              class="dwb-popover"
              role="menu"
              aria-label="Inject stackable faults"
            >
              <div class="dwb-popover-head">
                <span class="dwb-popover-title">{{ langMeta?.name || dialect }} Faults</span>
                <button
                  v-if="isDirty"
                  type="button"
                  class="dwb-reset-link"
                  @click="onResetClean"
                >
                  Reset Clean
                </button>
              </div>
              <div class="dwb-popover-list">
                <button
                  v-for="fault in faultCatalog"
                  :key="fault.id"
                  type="button"
                  role="menuitemcheckbox"
                  class="dwb-fault-option"
                  :class="{ 'is-active': activeFaultIds.includes(fault.id) }"
                  :aria-checked="activeFaultIds.includes(fault.id)"
                  @click="onSelectFault(fault)"
                >
                  <span class="dwb-checkbox" aria-hidden="true">
                    <MsIcon v-if="activeFaultIds.includes(fault.id)" name="check" :size="11" />
                  </span>
                  <span class="dwb-fault-body">
                    <span class="dwb-fault-top">
                      <span class="dwb-fault-title">{{ fault.title }}</span>
                      <span class="dwb-fault-cat" :class="`cat-${fault.category}`">
                        {{ faultCategoryLabel(fault.category) }}
                      </span>
                      <code v-if="fault.code" class="dwb-fault-code">{{ fault.code }}</code>
                    </span>
                    <span class="dwb-fault-desc">{{ fault.description }}</span>
                  </span>
                </button>
              </div>
            </div>
          </div>

          <button
            type="button"
            class="dwb-btn dwb-diag-toggle"
            :class="{
              'has-errors': errorCount > 0,
              'has-warnings': errorCount === 0 && warningCount > 0,
              'is-open': diagnosticsOpen,
            }"
            :aria-expanded="diagnosticsOpen"
            title="Toggle live WASM LSP diagnostics drawer"
            @click="diagnosticsOpen = !diagnosticsOpen"
          >
            <span class="dwb-diag-dot" />
            <span>
              {{
                verifying
                  ? "Verifying…"
                  : totalIssueCount === 0
                    ? "0 issues"
                    : `${totalIssueCount} ${totalIssueCount === 1 ? "issue" : "issues"}`
              }}
            </span>
            <MsIcon name="chevronDown" :size="12" class="dwb-diag-caret" :class="{ 'is-rotated': diagnosticsOpen }" />
          </button>
        </div>

        <div
          class="dwb-progress"
          :class="{ 'is-active': showProgressBar }"
          role="progressbar"
          :aria-hidden="!showProgressBar"
        >
          <div class="dwb-progress-bar" />
        </div>
      </div>

      <div v-if="faultBanner" class="dwb-fault-banner">
        <span>{{ faultBanner }}</span>
        <button type="button" class="dwb-banner-reset" @click="onResetClean">Reset Clean</button>
      </div>
    </template>

    <template #footer>
      <div v-if="diagnosticsOpen" class="dwb-diag-drawer" role="region" aria-label="Live LSP diagnostics">
        <div class="dwb-diag-head">
          <div class="dwb-diag-head-left">
            <span class="dwb-diag-title">Diagnostics</span>
            <span class="dwb-diag-pill" :class="totalIssueCount > 0 ? 'has-issues' : 'is-clean'">
              {{ totalIssueCount }}
            </span>
          </div>
          <div class="dwb-diag-head-right">
            <button
              v-if="verifyResult?.polyglotDigitalThread?.suggestedEdits?.length"
              type="button"
              class="dwb-quickfix-btn"
              :disabled="verifying"
              @click="applySuggestedQuickFix"
            >
              Apply QuickFix ({{ verifyResult.polyglotDigitalThread.suggestedEdits.length }})
            </button>
            <button
              type="button"
              class="dwb-mini-btn"
              :disabled="verifying"
              @click="runVerifyAll"
            >
              Re-verify
            </button>
          </div>
        </div>

        <div class="dwb-diag-body">
          <div v-if="workerError" class="dwb-diag-error">
            Worker error: {{ workerError }}
          </div>
          <div v-else-if="diagnostics.length === 0" class="dwb-diag-empty">
            No diagnostics reported for <code>{{ displayFilename }}</code>. Try injecting a fault or editing the model to see live WASM LSP linting.
          </div>
          <ul v-else class="dwb-diag-list">
            <li
              v-for="(diag, idx) in diagnostics"
              :key="`${diag.range.start.line}:${diag.range.start.character}:${diag.code ?? idx}`"
              class="dwb-diag-item"
              :class="severityClass(diag.severity)"
            >
              <span class="dwb-diag-sev" :class="severityClass(diag.severity)">
                {{ severityLabel(diag.severity) }}
              </span>
              <code v-if="diag.code" class="dwb-diag-code">{{ diag.code }}</code>
              <span class="dwb-diag-loc">
                Ln {{ diag.range.start.line + 1 }}:{{ diag.range.start.character + 1 }}
              </span>
              <span class="dwb-diag-msg">{{ diag.message }}</span>
            </li>
          </ul>
        </div>
      </div>
    </template>
  </UnifiedModelScriptBlock>
</template>

<style scoped>
.dwb-file-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 12px;
  overflow-x: auto;
  scrollbar-width: thin;
  background: var(--vp-c-bg-alt);
  border-bottom: 1px solid var(--vp-c-divider);
}

.dwb-file-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.25;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  border-radius: 7px;
  white-space: nowrap;
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;
}

.dwb-file-tab:hover {
  color: var(--vp-c-text-1);
  border-color: var(--vp-c-text-3);
}

.dwb-file-tab.active {
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  border-color: var(--vp-c-brand-1);
  font-weight: 600;
}

.dwb-file-tab-icon {
  flex-shrink: 0;
}

.dwb-file-tab-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  color: #dc2626;
  background: rgba(239, 68, 68, 0.12);
}

.dwb-toolbar {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  background: var(--vp-c-bg-soft);
  border-bottom: 1px solid var(--vp-c-divider);
}

.dwb-view-switch {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
}

.dwb-view-btn {
  padding: 4px 9px;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.25;
  color: var(--vp-c-text-2);
  background: transparent;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  transition: color 0.15s ease, background-color 0.15s ease;
}

.dwb-view-btn:hover {
  color: var(--vp-c-text-1);
}

.dwb-view-btn.active {
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  font-weight: 600;
}

.dwb-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dwb-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.25;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  border-radius: 7px;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
}

.dwb-btn:hover {
  color: var(--vp-c-text-1);
  border-color: var(--vp-c-brand-1);
}

.dwb-btn-ghost {
  background: transparent;
}

.dwb-fault-trigger.has-faults {
  color: #d97706;
  border-color: rgba(217, 119, 6, 0.45);
  background: rgba(217, 119, 6, 0.08);
}

.dwb-fault-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 9999px;
  font-size: 10px;
  font-weight: 700;
  background: rgba(217, 119, 6, 0.18);
}

.dwb-dropdown {
  position: relative;
}

.dwb-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: min(340px, 88vw);
  max-height: 320px;
  display: flex;
  flex-direction: column;
  background: var(--vp-c-bg-elv, var(--vp-c-bg));
  border: 1px solid var(--vp-c-divider);
  border-radius: 10px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
  z-index: 80;
  overflow: hidden;
}

.dwb-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.dwb-popover-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.dwb-reset-link {
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-brand-1);
  background: transparent;
  border: none;
  cursor: pointer;
  padding: 0;
}

.dwb-reset-link:hover {
  text-decoration: underline;
}

.dwb-popover-list {
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dwb-fault-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  text-align: left;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 7px;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.dwb-fault-option:hover {
  background: var(--vp-c-bg-soft);
}

.dwb-fault-option.is-active {
  background: var(--vp-c-brand-soft);
  border-color: rgba(6, 182, 212, 0.35);
}

.dwb-checkbox {
  flex-shrink: 0;
  width: 16px;
  height: 16px;
  margin-top: 1px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--vp-c-divider);
  border-radius: 4px;
  background: var(--vp-c-bg);
  color: var(--vp-c-brand-1);
}

.dwb-fault-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.dwb-fault-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.dwb-fault-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.dwb-fault-cat {
  font-size: 9.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
}

.dwb-fault-cat.cat-syntax {
  color: #dc2626;
  background: rgba(220, 38, 38, 0.1);
}

.dwb-fault-cat.cat-linter {
  color: #d97706;
  background: rgba(217, 119, 6, 0.12);
}

.dwb-fault-cat.cat-semantic {
  color: #7c3aed;
  background: rgba(124, 58, 237, 0.12);
}

.dwb-fault-code {
  font-size: 10px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
}

.dwb-fault-desc {
  font-size: 11px;
  line-height: 1.35;
  color: var(--vp-c-text-2);
}

.dwb-diag-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #10b981;
}

.dwb-diag-toggle.has-errors {
  color: #dc2626;
  border-color: rgba(220, 38, 38, 0.4);
  background: rgba(220, 38, 38, 0.07);
}

.dwb-diag-toggle.has-errors .dwb-diag-dot {
  background: #ef4444;
}

.dwb-diag-toggle.has-warnings {
  color: #d97706;
  border-color: rgba(217, 119, 6, 0.4);
  background: rgba(217, 119, 6, 0.08);
}

.dwb-diag-toggle.has-warnings .dwb-diag-dot {
  background: #f59e0b;
}

.dwb-diag-caret {
  transition: transform 0.15s ease;
}

.dwb-diag-caret.is-rotated {
  transform: rotate(180deg);
}

.dwb-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  overflow: hidden;
  opacity: 0;
  transition: opacity 0.15s ease;
  pointer-events: none;
}

.dwb-progress.is-active {
  opacity: 1;
}

.dwb-progress-bar {
  width: 40%;
  height: 100%;
  background: var(--vp-c-brand-1);
  animation: dwb-indeterminate 1.1s ease-in-out infinite;
}

@keyframes dwb-indeterminate {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(350%);
  }
}

.dwb-fault-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 12px;
  font-size: 11.5px;
  color: #b45309;
  background: rgba(245, 158, 11, 0.1);
  border-bottom: 1px solid rgba(245, 158, 11, 0.25);
}

.dwb-banner-reset {
  flex-shrink: 0;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 600;
  color: inherit;
  background: transparent;
  border: 1px solid currentColor;
  border-radius: 5px;
  cursor: pointer;
}

.dwb-diag-drawer {
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.dwb-diag-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-elv, var(--vp-c-bg-soft));
}

.dwb-diag-head-left,
.dwb-diag-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dwb-diag-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.dwb-diag-pill {
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 9999px;
}

.dwb-diag-pill.is-clean {
  color: #059669;
  background: rgba(16, 185, 129, 0.14);
}

.dwb-diag-pill.has-issues {
  color: #dc2626;
  background: rgba(239, 68, 68, 0.14);
}

.dwb-quickfix-btn,
.dwb-mini-btn {
  padding: 3px 8px;
  font-size: 11px;
  font-weight: 600;
  border-radius: 6px;
  cursor: pointer;
}

.dwb-quickfix-btn {
  color: #ffffff;
  background: var(--vp-c-brand-1);
  border: 1px solid transparent;
}

.dwb-mini-btn {
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}

.dwb-mini-btn:hover {
  color: var(--vp-c-text-1);
  border-color: var(--vp-c-brand-1);
}

.dwb-diag-body {
  max-height: 210px;
  overflow-y: auto;
  padding: 8px 12px;
}

.dwb-diag-empty {
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.dwb-diag-error {
  font-size: 12px;
  color: #dc2626;
}

.dwb-diag-list {
  list-style: none;
  margin: 0 !important;
  padding: 0 !important;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dwb-diag-item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 7px;
  font-size: 12px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}

.dwb-diag-sev {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 1px 5px;
  border-radius: 4px;
}

.dwb-diag-sev.is-error {
  color: #dc2626;
  background: rgba(239, 68, 68, 0.12);
}

.dwb-diag-sev.is-warning {
  color: #d97706;
  background: rgba(245, 158, 11, 0.14);
}

.dwb-diag-sev.is-info {
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.dwb-diag-code {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
}

.dwb-diag-loc {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-3);
}

.dwb-diag-msg {
  color: var(--vp-c-text-1);
  line-height: 1.4;
}
</style>

<style>
html.dark .dwb-fault-trigger.has-faults {
  color: #fbbf24;
  border-color: rgba(251, 191, 36, 0.45);
  background: rgba(251, 191, 36, 0.1);
}

html.dark .dwb-diag-toggle.has-errors {
  color: #f87171;
  border-color: rgba(248, 113, 113, 0.4);
  background: rgba(248, 113, 113, 0.1);
}

html.dark .dwb-fault-banner {
  color: #fcd34d;
  background: rgba(245, 158, 11, 0.12);
}

html.dark .dwb-diag-pill.has-issues,
html.dark .dwb-diag-sev.is-error {
  color: #f87171;
}
</style>
