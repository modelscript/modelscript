<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, useData, withBase } from "vitepress";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { buildEditorHref, useWorkbenchUrls } from "../util/network.js";
import type { DocsEditorMountHandle, DocsEditorMountProps } from "../util/docs-editor-mount.js";
import { loadDocsEditorModule } from "../util/load-docs-editor.js";
import { buildEditorHandoffUrl, detectPolyglotLanguage } from "../util/polyglot-paste-detector.js";
import MsIcon from "./MsIcon.vue";

const props = withDefaults(
  defineProps<{
    code: string;
    dialect: string;
    filename?: string;
    title?: string;
    description?: string;
    badge?: string;
    height?: string;
    initialView?: "split" | "code" | "diagram" | "3d" | "simulation" | "inspector" | "rlvr" | "slm" | "preview";
    slmDatasetsUrl?: string;
    slmWasmUrl?: string;
    highlightedLines?: string[];
    permalinkToken?: string;
    projectFiles?: Record<string, string>;
    activeFileName?: string;
    editorKey?: string | number;
    eager?: boolean;
    showHeader?: boolean;
    hideCenterFloatingToolbar?: boolean;
    showLeftSidebar?: boolean;
    hideProjectFilesInSidebar?: boolean;
    defaultTreeWidth?: number;
    floatingEmbedPanels?: boolean;
    floatingRightInset?: number;
    cardClass?: string;
    simulateTriggerCount?: number;
    revealRange?: { startLine: number; endLine: number; seq: number };
    externalCadComponents?: unknown[];
    externalVerificationOverlay?: unknown | null;
    externalGhostPoseSamples?: unknown[];
    externalAnimationController?: unknown | null;
    enableCadDirectEditing?: boolean;
    previewSvgDark?: string;
    previewSvgLight?: string;
    previewViewLabel?: string;
  }>(),
  {
    badge: "Live Example",
    height: "560px",
    initialView: "split",
    eager: false,
    showHeader: true,
    hideCenterFloatingToolbar: false,
    showLeftSidebar: false,
    hideProjectFilesInSidebar: false,
    floatingEmbedPanels: false,
    floatingRightInset: 0,
  },
);

const emit = defineEmits<{
  (e: "update:code", code: string): void;
  (e: "update:projectFile", fileName: string, content: string, options?: { select?: boolean }): void;
  (e: "select:projectFile", fileName: string): void;
  (e: "update:dialect", dialect: string): void;
  (e: "activeViewChange", view: string): void;
  (e: "loadSource", source: string, dialect: string, uri?: string): void;
  (e: "modelRegistered", modelId: string): void;
  (e: "leftSidebarVisibleChange", visible: boolean): void;
  (e: "cadPartSelect", partName: string): void;
  (e: "cadGizmoCommit", payload: { componentName: string; delta: [number, number, number]; newPosition: [number, number, number] }): void;
  (e: "editorMounted"): void;
  (e: "editorReady"): void;
}>();

const { isDark } = useData();
const { editorUrl } = useWorkbenchUrls();

const cardRef = ref<HTMLElement | null>(null);
const mountTargetRef = ref<HTMLElement | null>(null);
const hasDomMounted = ref(false);
const domDark = ref(false);
const effectiveDark = computed(() => (hasDomMounted.value ? domDark.value : isDark.value));

const editorActive = ref(false);
const editorLoading = ref(false);
const editorMounted = ref(false);
const editorReady = ref(false);
const mountError = ref<string | null>(null);
const copied = ref(false);
const liveCode = ref(props.code);
const liveHandoffHref = ref<string>("");

const activePreviewSvg = computed(() => (effectiveDark.value ? props.previewSvgDark : props.previewSvgLight) || "");
const showContainedLoader = computed(
  () => !editorMounted.value && !activePreviewSvg.value && (props.eager || editorActive.value),
);
const showStaticPreview = computed(
  () => !showContainedLoader.value && !editorReady.value && (Boolean(activePreviewSvg.value) || !editorMounted.value),
);

watch(
  () => props.code,
  (next) => {
    if (next !== liveCode.value) {
      liveCode.value = next;
    }
  },
);

const displayFilename = computed(() => props.activeFileName || props.filename || `model.${props.dialect || "mo"}`);
const codeLines = computed(() => liveCode.value.split("\n"));

const staticEditorHref = computed(() => {
  if (props.permalinkToken && liveCode.value === props.code && !props.projectFiles) {
    return buildEditorHref(editorUrl.value, { hash: `m=${props.permalinkToken}` });
  }
  if (liveHandoffHref.value) return liveHandoffHref.value;
  return buildEditorHref(editorUrl.value, {
    hash: `${encodeURIComponent(props.dialect)}=${encodeURIComponent(liveCode.value)}`,
  });
});

let handoffTimer: ReturnType<typeof setTimeout> | null = null;
let handoffSeq = 0;
function scheduleHandoffUrlUpdate(): void {
  if (!inBrowser) return;
  if (handoffTimer) clearTimeout(handoffTimer);
  const seq = ++handoffSeq;
  handoffTimer = setTimeout(async () => {
    handoffTimer = null;
    const filesMap = props.projectFiles ?? { [displayFilename.value]: liveCode.value };
    const tabs = Object.entries(filesMap).map(([fileName, code]) => {
      const isPrimary = fileName === displayFilename.value;
      const inferredSlug = isPrimary
        ? props.dialect
        : (detectPolyglotLanguage(code, fileName)?.slug ?? props.dialect);
      return {
        fileName,
        langSlug: inferredSlug,
        code: isPrimary ? liveCode.value : code,
      };
    });
    const activeIdx = Math.max(
      0,
      tabs.findIndex((t) => t.fileName === displayFilename.value),
    );
    const nextUrl = await buildEditorHandoffUrl(editorUrl.value, tabs, activeIdx);
    if (seq === handoffSeq) {
      liveHandoffHref.value = nextUrl;
    }
  }, 250);
}

watch([liveCode, () => props.dialect, () => props.projectFiles, () => props.activeFileName, editorUrl], () => {
  scheduleHandoffUrlUpdate();
});

async function copyCode(): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard) return;
  try {
    await navigator.clipboard.writeText(liveCode.value);
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 1800);
  } catch {
    copied.value = false;
  }
}

let mountHandle: DocsEditorMountHandle | null = null;
let intersectionObserver: IntersectionObserver | null = null;
let themeObserver: MutationObserver | null = null;
let idlePrefetchCancel: (() => void) | null = null;
let readyFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let mountCommitRafId: number | null = null;
let isComponentUnmounted = false;
let lastEmittedCode: string | null = null;

function buildNonActiveFilesSignature(
  files: Record<string, string> | undefined,
  activeName: string,
): string {
  if (!files) return "";
  return Object.keys(files)
    .sort()
    .map((k) => (k === activeName ? `${k}:<active>` : `${k}:${files[k] ?? ""}`))
    .join("\u0000");
}

function markEditorReady(): void {
  if (readyFallbackTimer) {
    clearTimeout(readyFallbackTimer);
    readyFallbackTimer = null;
  }
  if (!editorReady.value) {
    editorReady.value = true;
    emit("editorReady");
  }
}

function buildMountProps(): DocsEditorMountProps {
  const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
  return {
    code: props.code,
    dialect: props.dialect,
    activeFileName: props.activeFileName || props.filename,
    projectFiles: props.projectFiles,
    isDark: effectiveDark.value,
    initialView: props.initialView,
    hideCenterFloatingToolbar: props.hideCenterFloatingToolbar,
    showLeftSidebar: props.showLeftSidebar,
    onLeftSidebarVisibleChange: (visible: boolean) => {
      emit("leftSidebarVisibleChange", visible);
    },
    hideProjectFilesInSidebar: props.hideProjectFilesInSidebar,
    defaultTreeWidth: props.defaultTreeWidth,
    floatingEmbedPanels: props.floatingEmbedPanels,
    floatingRightInset: props.floatingRightInset,
    lspBasePath: `${rawBase}/lsp`,
    slmDatasetsUrl: props.slmDatasetsUrl ?? `${rawBase}/assets/slm-datasets/index.json`,
    slmWasmUrl: props.slmWasmUrl ?? `${rawBase}/lsp/server/dist/slm-release.wasm`,
    editorKey: props.editorKey,
    simulateTriggerCount: props.simulateTriggerCount,
    revealRange: props.revealRange,
    externalCadComponents: props.externalCadComponents,
    externalVerificationOverlay: props.externalVerificationOverlay,
    externalGhostPoseSamples: props.externalGhostPoseSamples,
    externalAnimationController: props.externalAnimationController,
    enableCadDirectEditing: props.enableCadDirectEditing,
    onCadPartSelect: (partName: string) => {
      emit("cadPartSelect", partName);
    },
    onExternalCadGizmoCommit: (payload) => {
      emit("cadGizmoCommit", payload);
    },
    onCodeChange: (nextCode: string) => {
      lastEmittedCode = nextCode;
      liveCode.value = nextCode;
      emit("update:code", nextCode);
    },
    onUpdateProjectFile: (fileName: string, content: string, options?: { select?: boolean }) => {
      emit("update:projectFile", fileName, content, options);
    },
    onSelectProjectFile: (fileName: string) => {
      emit("select:projectFile", fileName);
    },
    onDialectChange: (dialect: string) => {
      emit("update:dialect", dialect);
    },
    onActiveViewChange: (view: string) => {
      emit("activeViewChange", view);
    },
    onLoadGeneratedSource: (source: string, dialect: string, uri?: string) => {
      emit("loadSource", source, dialect, uri);
    },
    onModelRegistered: (modelId: string) => {
      emit("modelRegistered", modelId);
    },
    onReady: () => {
      markEditorReady();
    },
  };
}

async function activateEditor(): Promise<void> {
  if (!inBrowser || isComponentUnmounted || editorActive.value || editorLoading.value) return;
  editorActive.value = true;
  editorLoading.value = true;
  mountError.value = null;
  try {
    const modPromise = loadDocsEditorModule();
    await nextTick();
    if (isComponentUnmounted || !mountTargetRef.value) return;
    const mod = await modPromise;
    if (isComponentUnmounted || !mountTargetRef.value) return;
    lastMountMetaKey = computeMountMetaKey();
    lastEmittedCode = null;
    mountHandle = mod.mountDocsModelScriptEditor(mountTargetRef.value, buildMountProps());
    emit("editorMounted");
    // Hand off from Vue's pre-mount contained loader to React's ModelScriptEditorLoadingScreen
    // only once React has committed it into the DOM (or after a short cap), eliminating any blank gap.
    const markMountedWhenCommitted = (attemptsLeft = 12) => {
      mountCommitRafId = null;
      if (isComponentUnmounted) return;
      if (editorReady.value) {
        editorMounted.value = true;
        return;
      }
      const reactLoaderPresent = Boolean(
        mountTargetRef.value?.querySelector('[data-testid="editor-contained-loader"]'),
      );
      if (reactLoaderPresent || attemptsLeft <= 0 || typeof requestAnimationFrame !== "function") {
        editorMounted.value = true;
        return;
      }
      mountCommitRafId = requestAnimationFrame(() => markMountedWhenCommitted(attemptsLeft - 1));
    };
    if (typeof requestAnimationFrame === "function") {
      mountCommitRafId = requestAnimationFrame(() => markMountedWhenCommitted());
    } else {
      editorMounted.value = true;
    }
    if (!editorReady.value) {
      if (readyFallbackTimer) clearTimeout(readyFallbackTimer);
      readyFallbackTimer = setTimeout(() => {
        readyFallbackTimer = null;
        markEditorReady();
      }, 15_000);
    }
  } catch (err: unknown) {
    mountError.value = err instanceof Error ? err.message : String(err);
    editorActive.value = false;
  } finally {
    editorLoading.value = false;
  }
}

let lastMountMetaKey = "";

function computeMountMetaKey(): string {
  const activeName = props.activeFileName || props.filename || "";
  return [
    props.dialect,
    props.filename ?? "",
    props.activeFileName ?? "",
    props.initialView ?? "",
    props.slmDatasetsUrl ?? "",
    props.slmWasmUrl ?? "",
    String(props.hideCenterFloatingToolbar),
    String(props.showLeftSidebar),
    String(props.hideProjectFilesInSidebar),
    String(props.defaultTreeWidth ?? ""),
    String(props.floatingEmbedPanels ?? false),
    String(props.floatingRightInset ?? 0),
    String(props.editorKey ?? ""),
    String(props.simulateTriggerCount ?? 0),
    String(props.revealRange?.seq ?? 0),
    String(effectiveDark.value),
    buildNonActiveFilesSignature(props.projectFiles, activeName),
  ].join("\u0001");
}

watch(
  [
    () => props.dialect,
    () => props.activeFileName,
    () => props.editorKey,
  ],
  () => {
    lastEmittedCode = null;
  },
);

watch(
  [
    () => props.code,
    () => props.dialect,
    () => props.filename,
    () => props.activeFileName,
    () => props.projectFiles,
    () => props.initialView,
    () => props.slmDatasetsUrl,
    () => props.slmWasmUrl,
    () => props.hideCenterFloatingToolbar,
    () => props.showLeftSidebar,
    () => props.hideProjectFilesInSidebar,
    () => props.defaultTreeWidth,
    () => props.floatingEmbedPanels,
    () => props.floatingRightInset,
    () => props.editorKey,
    () => props.simulateTriggerCount,
    () => props.revealRange,
    effectiveDark,
  ],
  () => {
    if (!mountHandle) return;
    const metaKey = computeMountMetaKey();
    if (metaKey === lastMountMetaKey && lastEmittedCode !== null && props.code === lastEmittedCode) {
      return;
    }
    lastMountMetaKey = metaKey;
    lastEmittedCode = null;
    mountHandle.update(buildMountProps());
  },
);

watch(
  [
    () => props.externalCadComponents,
    () => props.externalVerificationOverlay,
    () => props.externalGhostPoseSamples,
    () => props.externalAnimationController,
    () => props.enableCadDirectEditing,
  ],
  () => {
    if (!mountHandle) return;
    mountHandle.update(buildMountProps());
  },
);

watch(
  () => props.eager,
  (isEager) => {
    if (isEager && inBrowser) {
      void activateEditor();
    }
  },
);

onMounted(() => {
  hasDomMounted.value = true;
  const syncDomDark = () => {
    domDark.value = document.documentElement.classList.contains("dark");
  };
  syncDomDark();
  if (typeof MutationObserver !== "undefined") {
    themeObserver = new MutationObserver(syncDomDark);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  }
  scheduleHandoffUrlUpdate();

  if (props.eager) {
    void activateEditor();
    return;
  }

  // Warm the editor bundle on idle so scrolling/clicking into the workbench mounts quickly.
  const win = window as unknown as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof win.requestIdleCallback === "function") {
    const idleId = win.requestIdleCallback(
      () => {
        void loadDocsEditorModule().catch(() => {});
      },
      { timeout: 1200 },
    );
    idlePrefetchCancel = () => win.cancelIdleCallback?.(idleId);
  } else {
    const t = setTimeout(() => {
      void loadDocsEditorModule().catch(() => {});
    }, 250);
    idlePrefetchCancel = () => clearTimeout(t);
  }

  if (typeof IntersectionObserver !== "undefined" && cardRef.value) {
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          intersectionObserver?.disconnect();
          intersectionObserver = null;
          void activateEditor();
        }
      },
      { rootMargin: "320px 0px" },
    );
    intersectionObserver.observe(cardRef.value);
  } else {
    void activateEditor();
  }
});

onBeforeUnmount(() => {
  isComponentUnmounted = true;
  if (mountCommitRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(mountCommitRafId);
    mountCommitRafId = null;
  }
  if (handoffTimer) clearTimeout(handoffTimer);
  if (readyFallbackTimer) clearTimeout(readyFallbackTimer);
  idlePrefetchCancel?.();
  idlePrefetchCancel = null;
  intersectionObserver?.disconnect();
  intersectionObserver = null;
  themeObserver?.disconnect();
  themeObserver = null;
  mountHandle?.unmount();
  mountHandle = null;
});

function onMountKeydown(ev: KeyboardEvent): void {
  if (ev.key === "/" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    ev.stopPropagation();
  }
}

defineExpose({
  activate: activateEditor,
  isMounted: editorMounted,
});
</script>

<template>
  <section
    ref="cardRef"
    class="ms-unified-block"
    :class="cardClass"
    role="region"
    :aria-label="title ? `${title} interactive workbench` : `${dialect} interactive workbench`"
  >
    <header v-if="showHeader" class="ms-unified-header">
      <div class="ms-unified-meta">
        <div class="ms-unified-title-row">
          <span class="ms-unified-brand-icon" aria-hidden="true" title="ModelScript">
            <img :src="withBase('/ms-logo.png')" alt="" class="ms-brand-logo-light" width="16" height="16" />
            <img :src="withBase('/ms-logo-on-dark.png')" alt="" class="ms-brand-logo-dark" width="16" height="16" />
          </span>
          <span v-if="badge" class="ms-unified-pill">{{ badge }}</span>
          <code class="ms-unified-filename">{{ displayFilename }}</code>
          <h3 v-if="title" class="ms-unified-title">{{ title }}</h3>
        </div>
        <p v-if="description" class="ms-unified-desc">{{ description }}</p>
      </div>

      <div class="ms-unified-controls">
        <slot name="header-actions" />
        <button type="button" class="ms-unified-btn" title="Copy source code" @click="copyCode">
          <MsIcon :name="copied ? 'check' : 'copy'" :size="13" />
          <span>{{ copied ? "Copied" : "Copy" }}</span>
        </button>
        <a
          :href="staticEditorHref"
          target="_blank"
          rel="noopener noreferrer"
          class="ms-unified-editor-link"
          title="Open this model in ModelScript Editor"
        >
          <span>ModelScript Editor</span>
          <MsIcon name="arrow-up-right" :size="13" />
        </a>
      </div>
    </header>

    <slot name="toolbar" />

    <div class="ms-unified-stage" :style="{ height }">
      <div
        v-show="editorActive"
        ref="mountTargetRef"
        class="ms-unified-mount vp-raw"
        :data-color-mode="effectiveDark ? 'dark' : 'light'"
        :data-theme="effectiveDark ? 'dark' : 'light'"
        @keydown="onMountKeydown"
      />

      <div
        v-if="showContainedLoader"
        class="ms-unified-loading-screen"
        :class="{ 'is-dark': effectiveDark }"
        data-testid="editor-contained-loader"
        role="status"
        aria-live="polite"
      >
        <div class="ms-unified-loading-brand">
          <img
            :src="withBase(effectiveDark ? '/ms-logo-on-dark.png' : '/ms-logo.png')"
            alt="ModelScript"
            height="36"
            class="ms-unified-loading-logo"
          />
          <span class="ms-unified-loading-title">ModelScript</span>
        </div>
        <div class="ms-unified-loading-bar">
          <div class="ms-unified-loading-bar-fill" />
        </div>
        <span class="ms-unified-loading-msg">
          {{
            mountError
              ? `Failed to mount workbench: ${mountError}`
              : "Loading ModelScript Editor…"
          }}
        </span>
      </div>

      <div
        v-else-if="showStaticPreview"
        class="ms-unified-preview"
        role="button"
        tabindex="0"
        aria-label="Load interactive ModelScript Editor workbench"
        @click="activateEditor"
        @keydown.enter.prevent="activateEditor"
        @keydown.space.prevent="activateEditor"
      >
        <div class="ms-unified-preview-banner">
          <span class="ms-unified-preview-status">
            <span class="ms-unified-dot" :class="{ 'is-pulsing': editorLoading || editorActive }" />
            {{
              mountError
                ? `Failed to mount workbench: ${mountError}`
                : editorActive
                  ? "Mounting ModelScript Editor (Monaco + WASM LSP)…"
                  : "Interactive ModelScript Workbench — Click or scroll to launch"
            }}
          </span>
        </div>
        <div v-if="activePreviewSvg && initialView !== 'code'" class="ms-unified-preview-split">
          <div class="ms-unified-code-scroll">
            <pre class="ms-unified-code-pre shiki"><code><span
              v-for="(line, idx) in codeLines"
              :key="idx"
              class="code-line"
            ><span class="line-num">{{ idx + 1 }}</span><span v-if="highlightedLines?.[idx]" class="line-text" v-html="highlightedLines[idx]" /><span v-else class="line-text">{{ line || " " }}</span></span></code></pre>
          </div>
          <div class="ms-unified-preview-visual">
            <div class="ms-unified-preview-visual-head">
              {{ previewViewLabel || "Diagram Preview" }}
            </div>
            <div class="ms-unified-preview-svg" v-html="activePreviewSvg" />
          </div>
        </div>
        <div v-else class="ms-unified-code-scroll">
          <pre class="ms-unified-code-pre shiki"><code><span
            v-for="(line, idx) in codeLines"
            :key="idx"
            class="code-line"
          ><span class="line-num">{{ idx + 1 }}</span><span v-if="highlightedLines?.[idx]" class="line-text" v-html="highlightedLines[idx]" /><span v-else class="line-text">{{ line || " " }}</span></span></code></pre>
        </div>
      </div>
    </div>

    <slot name="footer" />
  </section>
</template>

<style scoped>
.ms-unified-block {
  margin: 0 0 28px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-border);
  border-radius: 12px;
  overflow: hidden;
  transition: border-color 0.2s ease;
}

.ms-unified-block:hover {
  border-color: var(--ms-border-strong, var(--vp-c-border));
}

.ms-unified-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: var(--vp-c-bg-elv);
  border-bottom: 1px solid var(--vp-c-divider);
}

.ms-unified-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 220px;
  flex: 1;
}

.ms-unified-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ms-unified-pill {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  padding: 2px 8px;
  border-radius: 9999px;
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  border: 1px solid rgba(6, 182, 212, 0.28);
}

.ms-unified-filename {
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  padding: 2px 7px;
  border-radius: 5px;
}

.ms-unified-title {
  margin: 0 !important;
  padding: 0 !important;
  border: none !important;
  font-size: 14px !important;
  font-weight: 600 !important;
  line-height: 1.35 !important;
  color: var(--vp-c-text-1);
}

.ms-unified-desc {
  margin: 0 !important;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--vp-c-text-2);
}

.ms-unified-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ms-unified-btn,
.ms-unified-editor-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 500;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  cursor: pointer;
  text-decoration: none !important;
  transition: all 0.15s ease;
}

.ms-unified-btn:hover,
.ms-unified-editor-link:hover {
  color: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
}

.ms-unified-stage {
  position: relative;
  width: 100%;
  min-height: 360px;
  background: var(--vp-c-bg);
  overflow: hidden;
}
@media (max-width: 768px) {
  .ms-unified-stage {
    min-height: 320px;
  }
}

.ms-unified-mount {
  width: 100%;
  height: 100%;
  position: relative;
  overflow: hidden;
}

.ms-unified-mount > :deep(div) {
  width: 100%;
  height: 100%;
}

.ms-unified-loading-screen {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  z-index: 45;
  background-color: var(--vp-c-bg, #ffffff);
  background-image:
    radial-gradient(ellipse 60% 40% at 50% 0%, var(--ms-glow-cyan, rgba(8, 145, 178, 0.14)) 0%, transparent 70%),
    radial-gradient(ellipse 40% 30% at 100% 100%, var(--ms-glow-cyan, rgba(8, 145, 178, 0.14)) 0%, transparent 70%),
    linear-gradient(to bottom, transparent 0%, color-mix(in srgb, var(--vp-c-bg, #ffffff) 55%, transparent) 260px, var(--vp-c-bg, #ffffff) 560px),
    linear-gradient(var(--ms-grid-line, rgba(15, 23, 42, 0.06)) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-line, rgba(15, 23, 42, 0.06)) 1px, transparent 1px);
  background-size: 100% 100%, 100% 100%, 100% 100%, 48px 48px, 48px 48px;
  background-repeat: no-repeat, no-repeat, no-repeat, repeat, repeat;
}

.ms-unified-loading-screen.is-dark {
  background-color: var(--vp-c-bg, #0b0f17);
  background-image:
    radial-gradient(ellipse 60% 40% at 50% 0%, var(--ms-glow-cyan, rgba(8, 145, 178, 0.14)) 0%, transparent 70%),
    radial-gradient(ellipse 40% 30% at 100% 100%, var(--ms-glow-cyan, rgba(8, 145, 178, 0.14)) 0%, transparent 70%),
    linear-gradient(to bottom, transparent 0%, color-mix(in srgb, var(--vp-c-bg, #0b0f17) 55%, transparent) 260px, var(--vp-c-bg, #0b0f17) 560px),
    linear-gradient(var(--ms-grid-line, rgba(255, 255, 255, 0.06)) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-line, rgba(255, 255, 255, 0.06)) 1px, transparent 1px);
}

.ms-unified-loading-brand {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin-bottom: 4px;
}

.ms-unified-loading-logo {
  height: 36px;
  width: auto;
  display: block;
  border-radius: 6px;
}

.ms-unified-loading-title {
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--vp-c-text-1, #0f172a);
}

.ms-unified-loading-bar {
  width: min(260px, 72%);
  height: 6px;
  border-radius: 3px;
  background-color: var(--vp-c-divider, rgba(148, 163, 184, 0.3));
  overflow: hidden;
}

.ms-unified-loading-bar-fill {
  width: 15%;
  height: 100%;
  border-radius: 3px;
  background-color: var(--ms-brand, #0891b2);
  transition: width 0.3s ease;
}

.ms-unified-loading-msg {
  font-size: 13px;
  color: var(--vp-c-text-2, #64748b);
}

.ms-unified-preview {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: var(--vp-code-block-bg);
  cursor: pointer;
  z-index: 45;
}

.ms-unified-preview-split {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}

.ms-unified-preview-split .ms-unified-code-scroll {
  border-right: 1px solid var(--vp-c-divider);
}

.ms-unified-preview-visual {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--vp-c-bg);
}

.ms-unified-preview-visual-head {
  padding: 5px 12px;
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg-soft);
  border-bottom: 1px solid var(--vp-c-divider);
}

.ms-unified-preview-svg {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
  overflow: hidden;
}

.ms-unified-preview-svg :deep(svg) {
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: auto;
}

@media (max-width: 768px) {
  .ms-unified-preview-split {
    display: flex;
    flex-direction: column;
  }
  .ms-unified-preview-split .ms-unified-code-scroll {
    flex: 1 1 50%;
    min-height: 0;
    max-height: 52%;
    border-right: none;
    border-bottom: 1px solid var(--vp-c-divider);
  }
  .ms-unified-preview-visual {
    display: flex;
    flex: 1 1 50%;
    min-height: 140px;
    max-height: 52%;
  }
  .ms-unified-preview-svg {
    padding: 8px;
  }
}

.ms-unified-preview-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  font-size: 11.5px;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg-soft);
  border-bottom: 1px solid var(--vp-c-divider);
}

.ms-unified-preview-status {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-weight: 500;
}

.ms-unified-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #10b981;
}

.ms-unified-dot.is-pulsing {
  animation: ms-dot-pulse 1s ease-in-out infinite;
}

@keyframes ms-dot-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}

.ms-unified-code-scroll {
  flex: 1;
  overflow: auto;
  padding: 10px 0;
}

.ms-unified-code-pre {
  margin: 0 !important;
  padding: 0 12px !important;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  line-height: 1.55;
  background: transparent !important;
}

.ms-unified-code-pre code {
  display: block;
}

.code-line {
  display: flex;
  align-items: baseline;
  min-height: 1.55em;
}

.line-num {
  flex-shrink: 0;
  user-select: none;
  text-align: right;
  padding-right: 12px;
  min-width: 2.6em;
  color: var(--vp-c-text-3);
  font-size: 11px;
}

.line-text {
  flex: 1;
  white-space: pre;
  color: var(--vp-c-text-1);
}

.ms-unified-code-pre.shiki :deep(span[style*="--shiki-light"]) {
  color: var(--shiki-light, inherit);
}

.ms-unified-brand-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex-shrink: 0;
}

.ms-unified-brand-icon img {
  width: 16px;
  height: 16px;
  object-fit: contain;
  display: block;
}

.ms-unified-brand-icon .ms-brand-logo-dark {
  display: none;
}
</style>

<style>
html.dark .ms-unified-code-pre.shiki span[style*="--shiki-dark"] {
  color: var(--shiki-dark, inherit);
}

html.dark .ms-unified-brand-icon .ms-brand-logo-light {
  display: none;
}

html.dark .ms-unified-brand-icon .ms-brand-logo-dark {
  display: block;
}
</style>
