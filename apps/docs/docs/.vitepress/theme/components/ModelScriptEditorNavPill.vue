<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useData } from "vitepress";
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";
import { useWorkbenchUrls } from "../util/network";
import { activeMenuId, cancelSharedMenuTimers } from "./NavMegaMenu.vue";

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

const { editorUrl } = useWorkbenchUrls();
const hostLabel = computed(() => {
  try {
    const u = new URL(editorUrl.value);
    return u.pathname && u.pathname !== "/" ? `${u.host}${u.pathname}` : u.host;
  } catch {
    return "modelscript.net/editor";
  }
});

const editorHref = computed(() => editorUrl.value);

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
          <span>Open Editor</span>
        </span>
        <span class="editor-screen-arrow" aria-hidden="true">↗</span>
      </div>
      <p class="editor-screen-desc">Zero-install web modeling, schematics &amp; live simulation</p>
    </a>
  </div>

  <!-- Desktop nav bar pill button + compact popover -->
  <div v-else class="editor-nav-wrapper" @focusout="onFocusOut">
    <a
      :href="editorHref"
      target="_blank"
      rel="noopener noreferrer"
      class="VPNavBarMenuLink editor-nav-pill"
      :class="{ 'has-focus': isFocused, 'has-hover': isHovered }"
      aria-describedby="editor-nav-tooltip"
      @pointerenter="onButtonEnter"
      @pointerleave="onButtonLeave"
      @focusin="onFocusIn"
    >
      <span class="editor-label"><span class="editor-label-prefix">Open </span>Editor</span>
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
      v-if="isHomePage"
      :href="editorHref"
      target="_blank"
      rel="noopener noreferrer"
      class="editor-landing-cta"
      :class="{ 'is-hidden': !isAtTop || isOpen }"
      :tabindex="isAtTop && !isOpen ? 0 : -1"
      :aria-hidden="!isAtTop || isOpen"
    >
      <svg
        class="editor-landing-arrow"
        viewBox="0 0 72 52"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M 56 46 C 36 42, 18 28, 12 6"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <path
          d="M 4 15 Q 8 10.5 12 6 Q 17 9.5 22 13"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      <span class="editor-landing-text">
        Zero-install<br />
        web editor!
      </span>
    </a>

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
          <span class="editor-tooltip-title">ModelScript Editor</span>
          <span class="editor-tooltip-host">{{ hostLabel }}</span>
        </div>

        <p class="editor-tooltip-desc">Zero-install web modeling, schematics, and live simulation powered by ModelScript.</p>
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
  height: var(--vp-nav-height);
}

/* ── Mobile Screen Link ── */
.editor-screen-item {
  border-bottom: 1px solid var(--vp-c-divider);
  padding: 10px 0 12px;
}

.editor-screen-link {
  display: flex !important;
  flex-direction: column;
  gap: 4px;
  text-decoration: none !important;
  border-bottom: none !important;
  padding: 0 !important;
}

.editor-screen-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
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
  width: 264px;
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

/* Hover bridge so mouse movement into tooltip is continuous */
.editor-tooltip::before {
  content: "";
  position: absolute;
  top: -12px;
  left: 0;
  right: 0;
  height: 12px;
}

/* Triangle arrow pointer */
.editor-tooltip-arrow {
  position: absolute;
  top: -6px;
  right: 28px;
  width: 10px;
  height: 10px;
  transform: rotate(45deg);
  background: var(--vp-c-bg-elv, #ffffff);
  border-left: 1px solid var(--vp-c-divider, rgba(15, 23, 42, 0.12));
  border-top: 1px solid var(--vp-c-divider, rgba(15, 23, 42, 0.12));
}

/* Header */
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

/* Description */
.editor-tooltip-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  white-space: normal;
  overflow-wrap: break-word;
  color: var(--vp-c-text-2, #475569);
}

/* Transition */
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

/* ── Handwritten Landing CTA pointing up to 'Open Editor' ── */
.editor-landing-cta {
  display: none;
  position: absolute;
  top: calc(100% - 8px);
  left: 52%;
  flex-direction: column;
  align-items: flex-start;
  gap: 0;
  padding: 2px 6px;
  color: var(--vp-c-brand-1);
  text-decoration: none;
  white-space: nowrap;
  user-select: none;
  z-index: 20;
  transition:
    opacity 0.22s ease,
    color 0.18s ease,
    transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
}

.editor-landing-cta:hover {
  color: #0284c7;
  transform: translateY(-2px);
}

.editor-landing-cta.is-hidden {
  opacity: 0;
  pointer-events: none;
  transform: translateY(-6px);
}

.editor-landing-arrow {
  width: clamp(64px, 5vw, 76px);
  height: auto;
  flex-shrink: 0;
  margin-bottom: -4px;
  overflow: visible;
  transition: transform 0.2s ease;
}

.editor-landing-cta:hover .editor-landing-arrow {
  transform: translate(-1px, -2px);
}

.editor-landing-text {
  margin-left: 44px;
  font-family: "Caveat", "Segoe Print", "Bradley Hand", cursive;
  font-size: clamp(26px, 2.2vw, 31px);
  font-weight: 600;
  line-height: 1.02;
  letter-spacing: 0.01em;
  text-align: center;
  transform: rotate(3deg);
}

@media (min-width: 1280px) {
  .editor-landing-cta {
    display: inline-flex;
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

html.dark .editor-landing-cta:hover {
  color: #7dd3fc;
}
</style>
