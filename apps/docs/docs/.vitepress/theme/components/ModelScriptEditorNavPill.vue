<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useData } from "vitepress";
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "../i18n";
import { useWorkbenchUrls } from "../util/network";
import { activeMenuId, cancelSharedMenuTimers } from "./NavMegaMenu.vue";

const { t, isRtl } = useI18n();

const props = defineProps<{
  screenMenu?: boolean;
}>();

const closeScreen = inject<(() => void) | undefined>("close-screen", undefined);
const { frontmatter } = useData();
const isHomePage = computed(() => frontmatter.value?.layout === "home");
const isAtTop = ref(true);

function onScroll(): void {
  isAtTop.value = window.scrollY <= 24;
}

const MENU_ID = "editor";
const isOpen = computed(() => activeMenuId.value === MENU_ID);
const isHovered = ref(false);
const isFocused = ref(false);

const { editorUrl, studioUrl } = useWorkbenchUrls();
const hostLabel = computed(() => {
  try {
    const u = new URL(editorUrl.value);
    return u.pathname && u.pathname !== "/" ? `${u.host}${u.pathname}` : u.host;
  } catch {
    return "modelscript.net/editor";
  }
});

const editorHref = computed(() => editorUrl.value);
const studioHref = computed(() => studioUrl.value);

let openTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;

function openCard(): void {
  cancelSharedMenuTimers();
  clearTimeout(closeTimer);
  clearTimeout(openTimer);
  activeMenuId.value = MENU_ID;
}

function closeCard(): void {
  clearTimeout(openTimer);
  if (activeMenuId.value === MENU_ID) {
    activeMenuId.value = null;
  }
}

function scheduleOpen(): void {
  clearTimeout(closeTimer);
  clearTimeout(openTimer);
  if (activeMenuId.value !== null && activeMenuId.value !== MENU_ID) {
    openCard();
    return;
  }
  openTimer = setTimeout(openCard, 90);
}

function scheduleClose(): void {
  clearTimeout(openTimer);
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    if (!isHovered.value && !isFocused.value) {
      closeCard();
    }
  }, 150);
}

function onButtonEnter(e: PointerEvent): void {
  if (e.pointerType !== "mouse") return;
  isHovered.value = true;
  scheduleOpen();
}

function onButtonLeave(e: PointerEvent): void {
  if (e.pointerType !== "mouse") return;
  isHovered.value = false;
  scheduleClose();
}

function onTooltipEnter(e: PointerEvent): void {
  if (e.pointerType !== "mouse") return;
  isHovered.value = true;
  openCard();
}

function onTooltipLeave(e: PointerEvent): void {
  if (e.pointerType !== "mouse") return;
  isHovered.value = false;
  scheduleClose();
}

function onFocusIn(): void {
  isFocused.value = true;
  openCard();
}

function onFocusOut(e: FocusEvent): void {
  const currentTarget = e.currentTarget as HTMLElement | null;
  const relatedTarget = e.relatedTarget as HTMLElement | null;
  if (currentTarget && relatedTarget && currentTarget.contains(relatedTarget)) {
    return;
  }
  isFocused.value = false;
  scheduleClose();
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape" && isOpen.value) {
    closeCard();
    isHovered.value = false;
    isFocused.value = false;
  }
}

function onScreenClick(): void {
  closeScreen?.();
}

onMounted(() => {
  document.addEventListener("keydown", onKeydown);
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });
});

onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown);
  window.removeEventListener("scroll", onScroll);
  clearTimeout(openTimer);
  clearTimeout(closeTimer);
});
</script>

<template>
  <!-- Mobile / tablet screen drawer navigation -->
  <div v-if="props.screenMenu" class="editor-screen-item">
    <a
      :href="editorHref"
      target="_blank"
      rel="noopener noreferrer"
      class="VPNavScreenMenuLink editor-screen-link"
      @click="onScreenClick"
    >
      <div class="editor-screen-row">
        <span class="editor-screen-title">
          <span>{{ t("nav.openEditor") }}</span>
        </span>
        <span class="editor-screen-arrow" aria-hidden="true">↗</span>
      </div>
      <p class="editor-screen-desc">Zero-install web modeling, schematics &amp; live simulation</p>
    </a>

    <a
      :href="studioHref"
      target="_blank"
      rel="noopener noreferrer"
      class="VPNavScreenMenuLink editor-screen-link editor-screen-link--studio"
      @click="onScreenClick"
    >
      <div class="editor-screen-row">
        <span class="editor-screen-title">
          <svg class="studio-vscode-svg" viewBox="0 0 100 100" width="19" height="19" fill="none" aria-hidden="true">
            <mask id="studio-vscode-mask-screen" width="100" height="100" x="0" y="0" mask-type="alpha" maskUnits="userSpaceOnUse">
              <path fill="#fff" fill-rule="evenodd" d="M70.912 99.317a6.223 6.223 0 0 0 4.96-.19l20.589-9.907A6.25 6.25 0 0 0 100 83.587V16.413a6.25 6.25 0 0 0-3.54-5.632L75.874.874a6.226 6.226 0 0 0-7.104 1.21L29.355 38.04 12.187 25.01a4.162 4.162 0 0 0-5.318.236l-5.506 5.009a4.168 4.168 0 0 0-.004 6.162L16.247 50 1.36 63.583a4.168 4.168 0 0 0 .004 6.162l5.506 5.01a4.162 4.162 0 0 0 5.318.236l17.168-13.032L68.77 97.917a6.217 6.217 0 0 0 2.143 1.4ZM75.015 27.3 45.11 50l29.906 22.701V27.3Z" clip-rule="evenodd" />
            </mask>
            <g mask="url(#studio-vscode-mask-screen)">
              <path fill="#0065A9" d="M96.461 10.796 75.857.876a6.23 6.23 0 0 0-7.107 1.207l-67.451 61.5a4.167 4.167 0 0 0 .004 6.162l5.51 5.009a4.167 4.167 0 0 0 5.32.236l81.228-61.62c2.725-2.067 6.639-.124 6.639 3.297v-.24a6.25 6.25 0 0 0-3.539-5.63Z" />
              <path fill="#007ACC" d="m96.461 89.204-20.604 9.92a6.229 6.229 0 0 1-7.107-1.207l-67.451-61.5a4.167 4.167 0 0 1 .004-6.162l5.51-5.009a4.167 4.167 0 0 1 5.32-.236l81.228 61.62c2.725 2.067 6.639.124 6.639-3.297v.24a6.25 6.25 0 0 1-3.539 5.63Z" />
              <path fill="#1F9CF0" d="M75.858 99.126a6.232 6.232 0 0 1-7.108-1.21c2.306 2.307 6.25.674 6.25-2.588V4.672c0-3.262-3.944-4.895-6.25-2.589a6.232 6.232 0 0 1 7.108-1.21l20.6 9.908A6.25 6.25 0 0 1 100 16.413v67.174a6.25 6.25 0 0 1-3.541 5.633l-20.601 9.906Z" />
            </g>
          </svg>
          <span>ModelScript Studio</span>
        </span>
        <span class="editor-screen-arrow" aria-hidden="true">↗</span>
      </div>
      <p class="editor-screen-desc">Full VS Code workbench in the browser with debugger &amp; plots</p>
    </a>
  </div>

  <!-- Desktop nav bar: Editor pill + Studio VS Code icon + refined margin callout -->
  <div v-else class="editor-nav-wrapper" @focusout="onFocusOut">
    <a
      :href="editorHref"
      target="_blank"
      rel="noopener noreferrer"
      class="VPNavBarMenuLink editor-nav-pill"
      :class="{ 'has-focus': isFocused, 'has-hover': isHovered }"
      :aria-describedby="isOpen ? 'editor-nav-tooltip' : undefined"
      @pointerenter="onButtonEnter"
      @pointerleave="onButtonLeave"
      @focusin="onFocusIn"
    >
      <span class="editor-label">{{ t("nav.openEditor") }}</span>
      <svg
        class="editor-external"
        viewBox="0 0 24 24"
        width="13"
        height="13"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        stroke-width="2.2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M7 17L17 7" />
        <path d="M7 7h10v10" />
      </svg>
    </a>

    <a
      :href="studioHref"
      target="_blank"
      rel="noopener noreferrer"
      class="studio-nav-icon"
      aria-label="Open ModelScript Studio"
      title="ModelScript Studio — VS Code workbench in the browser"
    >
      <svg class="studio-vscode-svg" viewBox="0 0 100 100" width="22" height="22" fill="none" aria-hidden="true">
        <mask id="studio-vscode-mask-nav" width="100" height="100" x="0" y="0" mask-type="alpha" maskUnits="userSpaceOnUse">
          <path fill="#fff" fill-rule="evenodd" d="M70.912 99.317a6.223 6.223 0 0 0 4.96-.19l20.589-9.907A6.25 6.25 0 0 0 100 83.587V16.413a6.25 6.25 0 0 0-3.54-5.632L75.874.874a6.226 6.226 0 0 0-7.104 1.21L29.355 38.04 12.187 25.01a4.162 4.162 0 0 0-5.318.236l-5.506 5.009a4.168 4.168 0 0 0-.004 6.162L16.247 50 1.36 63.583a4.168 4.168 0 0 0 .004 6.162l5.506 5.01a4.162 4.162 0 0 0 5.318.236l17.168-13.032L68.77 97.917a6.217 6.217 0 0 0 2.143 1.4ZM75.015 27.3 45.11 50l29.906 22.701V27.3Z" clip-rule="evenodd" />
        </mask>
        <g mask="url(#studio-vscode-mask-nav)">
          <path fill="#0065A9" d="M96.461 10.796 75.857.876a6.23 6.23 0 0 0-7.107 1.207l-67.451 61.5a4.167 4.167 0 0 0 .004 6.162l5.51 5.009a4.167 4.167 0 0 0 5.32.236l81.228-61.62c2.725-2.067 6.639-.124 6.639 3.297v-.24a6.25 6.25 0 0 0-3.539-5.63Z" />
          <path fill="#007ACC" d="m96.461 89.204-20.604 9.92a6.229 6.229 0 0 1-7.107-1.207l-67.451-61.5a4.167 4.167 0 0 1 .004-6.162l5.51-5.009a4.167 4.167 0 0 1 5.32-.236l81.228 61.62c2.725 2.067 6.639.124 6.639-3.297v.24a6.25 6.25 0 0 1-3.539 5.63Z" />
          <path fill="#1F9CF0" d="M75.858 99.126a6.232 6.232 0 0 1-7.108-1.21c2.306 2.307 6.25.674 6.25-2.588V4.672c0-3.262-3.944-4.895-6.25-2.589a6.232 6.232 0 0 1 7.108-1.21l20.6 9.908A6.25 6.25 0 0 1 100 16.413v67.174a6.25 6.25 0 0 1-3.541 5.633l-20.601 9.906Z" />
        </g>
      </svg>
    </a>

    <!-- Handwritten margin note pointing up to both Editor and Studio -->
    <div
      v-if="isHomePage"
      class="editor-landing-cta"
      :class="{ 'is-hidden': !isAtTop || isOpen }"
      aria-hidden="true"
    >
      <svg class="editor-landing-arrow" viewBox="0 0 116 42" fill="none">
        <!-- Left prong pointing up to Open Editor -->
        <path
          class="editor-arrow-stroke"
          d="M 46 38 C 34 26, 26 16, 22 4"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <path
          class="editor-arrow-head"
          d="M 15 11 L 22 4 L 29 9"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <!-- Right prong pointing up to Studio (VS Code) icon -->
        <path
          class="editor-arrow-stroke editor-arrow-stroke--delay"
          d="M 64 38 C 78 26, 90 16, 98 6"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <path
          class="editor-arrow-head editor-arrow-head--delay"
          d="M 90 9 L 98 6 L 99 14"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      <span class="editor-landing-text">
        {{ t("nav.callout").replace(/!+$/, "") }}<span :class="{ 'ms-cta-bang': isRtl }">!</span>
      </span>
    </div>

    <Transition name="editor-tooltip-fade">
      <div
        v-if="isOpen"
        id="editor-nav-tooltip"
        class="editor-tooltip"
        role="tooltip"
        @pointerenter="onTooltipEnter"
        @pointerleave="onTooltipLeave"
      >
        <div class="editor-tooltip-arrow" aria-hidden="true" />

        <div class="editor-tooltip-header">
          <span class="editor-tooltip-title">{{ t("editorPill.title") }}</span>
          <span class="editor-tooltip-host">{{ hostLabel }}</span>
        </div>

        <p class="editor-tooltip-desc">{{ t("editorPill.desc") }}</p>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
/* ── Wrapper ── */
.editor-nav-wrapper {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  height: var(--vp-nav-height);
}

/* ── Studio VS Code icon button paired beside Open Editor ── */
.studio-nav-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: 8px;
  background-color: transparent;
  transition:
    transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
    background-color 0.2s ease;
}

.studio-nav-icon:hover {
  transform: scale(1.12);
  background-color: color-mix(in srgb, var(--vp-c-text-1) 8%, transparent);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--vp-c-text-1) 8%, transparent);
}

.studio-nav-icon:focus-visible {
  outline: none;
  box-shadow: var(--ms-focus-ring);
}

.studio-vscode-svg {
  display: block;
  flex-shrink: 0;
}

/* ── Mobile Screen Links ── */
.editor-screen-item {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--vp-c-divider);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.editor-screen-link {
  display: flex !important;
  flex-direction: column;
  align-items: flex-start !important;
  gap: 3px;
  text-decoration: none !important;
  border-bottom: none !important;
  padding: 0 !important;
}

.editor-screen-link--studio {
  padding-top: 6px !important;
}

.editor-screen-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
}

.editor-screen-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--text-sm);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
}

.editor-screen-arrow {
  font-size: 14px;
  color: var(--vp-c-text-3);
}

.editor-screen-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  white-space: normal;
  color: var(--vp-c-text-2);
}

/* ── Tooltip Card ── */
.editor-tooltip {
  position: absolute;
  top: calc(100% + 10px);
  right: 0;
  width: 276px;
  padding: 12px 14px;
  border-radius: 12px;
  z-index: 100;
  pointer-events: auto;
  text-align: left;
  white-space: normal;
  line-height: 1.45;
  font-weight: 400;

  background: var(--vp-c-bg-elv, #ffffff);
  color: var(--vp-c-text-1, #0f172a);
  border: 1px solid var(--vp-c-divider, rgba(15, 23, 42, 0.12));
  box-shadow:
    0 14px 32px -6px rgba(15, 23, 42, 0.16),
    0 4px 12px -2px rgba(15, 23, 42, 0.08);
}

.editor-tooltip::before {
  content: "";
  position: absolute;
  top: -12px;
  left: 0;
  right: 0;
  height: 12px;
}

.editor-tooltip-arrow {
  position: absolute;
  top: -6px;
  right: 54px;
  width: 10px;
  height: 10px;
  transform: rotate(45deg);
  background: var(--vp-c-bg-elv, #ffffff);
  border-left: 1px solid var(--vp-c-divider, rgba(15, 23, 42, 0.12));
  border-top: 1px solid var(--vp-c-divider, rgba(15, 23, 42, 0.12));
}

.editor-tooltip-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}

.editor-tooltip-title {
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  line-height: 1.3;
  color: var(--vp-c-text-1, #0f172a);
}

.editor-tooltip-host {
  font-family: var(--vp-font-family-mono, monospace);
  font-size: 11px;
  font-weight: 500;
  color: var(--vp-c-brand-1, #0e7490);
}

.editor-tooltip-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  white-space: normal;
  overflow-wrap: break-word;
  color: var(--vp-c-text-2, #475569);
}

.editor-tooltip-fade-enter-active,
.editor-tooltip-fade-leave-active {
  transition:
    opacity 0.15s ease,
    transform 0.15s ease;
}

.editor-tooltip-fade-enter-from,
.editor-tooltip-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

/* ── Refined Handwritten Margin Note pointing to Editor & Studio ── */
.editor-landing-cta {
  display: none;
  flex-direction: column;
  align-items: center;
  position: absolute;
  top: calc(100% + 2px);
  right: -12px;
  width: 136px;
  color: var(--vp-c-brand-1, #0284c7);
  opacity: 0.85;
  pointer-events: none;
  user-select: none;
  transition:
    opacity 0.22s ease,
    transform 0.22s ease;
}

.editor-landing-cta.is-hidden {
  opacity: 0;
  transform: translateY(-4px);
}

.editor-landing-arrow {
  width: 112px;
  height: auto;
  overflow: visible;
}

.editor-arrow-stroke,
.editor-arrow-head {
  stroke-dasharray: 72;
  stroke-dashoffset: 72;
  animation: editor-draw 0.55s cubic-bezier(0.22, 1, 0.36, 1) 0.2s forwards;
}

.editor-arrow-stroke--delay,
.editor-arrow-head--delay {
  animation-delay: 0.32s;
}

@keyframes editor-draw {
  to {
    stroke-dashoffset: 0;
  }
}

.editor-landing-text {
  margin-top: -2px;
  font-family: "Caveat", "Segoe Print", "Bradley Hand", cursive;
  font-size: 22px;
  font-weight: 600;
  line-height: 0.98;
  letter-spacing: 0.01em;
  text-align: center;
  white-space: nowrap;
  transform: rotate(-3deg);
}

@media (min-width: 1380px) {
  .editor-landing-cta {
    display: flex;
  }
}

@media (prefers-reduced-motion: reduce) {
  .editor-arrow-stroke,
  .editor-arrow-head {
    stroke-dasharray: none;
    stroke-dashoffset: 0;
    animation: none;
  }
}
</style>

<style>
html.dark .editor-tooltip {
  background: #0b1120;
  color: #f8fafc;
  border: 1px solid rgba(148, 163, 184, 0.22);
  box-shadow: 0 18px 40px -8px rgba(0, 0, 0, 0.75);
}

html.dark .editor-tooltip-arrow {
  background: #0b1120;
  border-left: 1px solid rgba(148, 163, 184, 0.22);
  border-top: 1px solid rgba(148, 163, 184, 0.22);
}

html.dark .editor-landing-cta {
  color: #38bdf8;
}
</style>
