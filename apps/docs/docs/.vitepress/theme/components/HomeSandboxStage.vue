<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { withBase } from "vitepress";
import { defineAsyncComponent, onBeforeUnmount, onMounted, ref } from "vue";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import { useWorkbenchUrls } from "../util/network";
import MsIcon from "./MsIcon.vue";

const { isRtl, t } = useI18n();

/**
 * Responsive stage for the hero polyglot workbench.
 *
 * - Wide viewports (≥ 1200px): mounts the live `HomePolyglotSandbox` after hydration, with a
 *   same-height skeleton in the SSR markup so there is no layout shift while it loads.
 * - Compact viewports: shows a static poster with a direct path into the full Editor.
 *   The multi-pane workbench does not fit a phone, and skipping it avoids downloading the
 *   WASM language server on mobile data. Visitors can still opt in with "Load live demo".
 */
const sandboxLoadError = ref<string | null>(null);
const sandboxComponentKey = ref(0);

const HomePolyglotSandbox = defineAsyncComponent({
  loader: () =>
    import("./HomePolyglotSandbox.vue").catch((err) => {
      sandboxLoadError.value = err instanceof Error ? err.message : String(err ?? "Failed to load workbench");
      throw err;
    }),
  onError(err, _retry, fail) {
    sandboxLoadError.value = err instanceof Error ? err.message : String(err ?? "Failed to load workbench");
    fail();
  },
});

const COMPACT_QUERY = "(max-width: 1199px)";

const { editorUrl } = useWorkbenchUrls();
const stageRef = ref<HTMLElement | null>(null);
const isCompact = ref(false);
const mountLive = ref(false);
const forcedLive = ref(false);

let media: MediaQueryList | undefined;
let intersectionObserver: IntersectionObserver | undefined;
let idleCallbackId: number | undefined;
let fallbackTimerId: ReturnType<typeof setTimeout> | undefined;

function cancelDeferredMount(): void {
  if (intersectionObserver) {
    intersectionObserver.disconnect();
    intersectionObserver = undefined;
  }
  if (idleCallbackId !== undefined && typeof window.cancelIdleCallback === "function") {
    window.cancelIdleCallback(idleCallbackId);
    idleCallbackId = undefined;
  }
  if (fallbackTimerId !== undefined) {
    clearTimeout(fallbackTimerId);
    fallbackTimerId = undefined;
  }
}

function scheduleLiveMount(): void {
  if (mountLive.value || idleCallbackId !== undefined || fallbackTimerId !== undefined) return;
  const activate = () => {
    idleCallbackId = undefined;
    fallbackTimerId = undefined;
    mountLive.value = true;
  };
  if (typeof window.requestIdleCallback === "function") {
    idleCallbackId = window.requestIdleCallback(activate, { timeout: 400 });
  } else {
    fallbackTimerId = setTimeout(activate, 150);
  }
}

function sync(): void {
  isCompact.value = Boolean(media?.matches);
  if (forcedLive.value) {
    cancelDeferredMount();
    mountLive.value = true;
    return;
  }
  if (isCompact.value || mountLive.value) return;

  const target = stageRef.value;
  if (!target || typeof IntersectionObserver !== "function") {
    scheduleLiveMount();
    return;
  }
  if (!intersectionObserver) {
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          intersectionObserver?.disconnect();
          intersectionObserver = undefined;
          scheduleLiveMount();
        }
      },
      { rootMargin: "200px" },
    );
    intersectionObserver.observe(target);
  }
}

function activateLive(): void {
  cancelDeferredMount();
  sandboxLoadError.value = null;
  mountLive.value = true;
}

function loadLiveDemo(): void {
  cancelDeferredMount();
  sandboxLoadError.value = null;
  forcedLive.value = true;
  mountLive.value = true;
}

function retrySandboxLoad(): void {
  sandboxLoadError.value = null;
  sandboxComponentKey.value += 1;
  mountLive.value = true;
}

onMounted(() => {
  media = window.matchMedia(COMPACT_QUERY);
  sync();
  media.addEventListener("change", sync);
});

onBeforeUnmount(() => {
  cancelDeferredMount();
  media?.removeEventListener("change", sync);
});
</script>

<template>
  <div
    id="polyglot-sandbox"
    ref="stageRef"
    class="sbs"
    :class="{ 'is-live': mountLive, 'is-forced': forcedLive }"
  >
    <!-- Compact poster (CSS-gated so the first paint is correct before hydration) -->
    <div v-if="!forcedLive" class="sbs-poster ms-container">
      <div class="sbs-poster-card">
        <div class="sbs-poster-media" aria-hidden="true">
          <img
            class="sbs-poster-img sbs-poster-img--light"
            :src="withBase('/assets/home/sandbox-poster-light.webp')"
            alt=""
            width="1200"
            height="760"
            loading="lazy"
            decoding="async"
          />
          <img
            class="sbs-poster-img sbs-poster-img--dark"
            :src="withBase('/assets/home/sandbox-poster-dark.webp')"
            alt=""
            width="1200"
            height="760"
            loading="lazy"
            decoding="async"
          />
        </div>
        <div class="sbs-poster-body">
          <span class="sbs-poster-pill">
            <span class="sbs-poster-dot" aria-hidden="true" />
            Runs 100% in your browser
          </span>
          <h2 class="sbs-poster-title">A full modeling workbench, no install</h2>
          <p class="sbs-poster-text">
            Diagrams, code, verification, and simulation across {{ METRICS.engineeringLanguages }} engineering formats.
            The live workbench is built for larger screens.
          </p>
          <div class="sbs-poster-actions">
            <a class="ms-btn ms-btn-brand sbs-poster-btn" :href="editorUrl" target="_blank" rel="noopener noreferrer">
              Open the Editor
              <MsIcon name="arrow-up-right" :size="15" />
            </a>
            <button type="button" class="ms-btn ms-btn-ghost sbs-poster-btn" @click="loadLiveDemo">
              Load live demo here
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Live workbench (wide viewports, or when the visitor opts in) -->
    <div class="sbs-live">
      <div v-if="sandboxLoadError" class="sbs-error-card ms-container" role="alert">
        <div class="sbs-error-title">Interactive workbench failed to load</div>
        <div class="sbs-error-msg">{{ sandboxLoadError }}</div>
        <div class="sbs-error-actions">
          <button type="button" class="ms-btn ms-btn-brand" @click="retrySandboxLoad">Retry</button>
          <a class="ms-btn ms-btn-ghost" :href="editorUrl" target="_blank" rel="noopener noreferrer">
            Open Full Editor
            <MsIcon name="arrow-up-right" :size="15" />
          </a>
        </div>
      </div>
      <HomePolyglotSandbox v-else-if="mountLive" :key="sandboxComponentKey" hero />
      <div
        v-else
        class="sbs-skeleton ms-container"
        aria-hidden="true"
        @click="activateLive"
        @pointerenter.once="activateLive"
      >
        <div class="sbs-skeleton-bar" />
        <div class="sbs-skeleton-frame">
          <div class="sbs-skeleton-toolbar" />
          <div class="sbs-skeleton-body">
            <div class="sbs-skeleton-side" />
            <div class="sbs-skeleton-canvas" />
          </div>
        </div>
      </div>
      <div v-if="!forcedLive" class="ms-container sbs-try-anchor" aria-hidden="true">
        <div class="sbs-try-cta">
          <span class="sbs-try-text">
            {{ t("sbs.tryLine1") }}<br />
            {{ t("sbs.tryLine2") }}<span :class="{ 'ms-cta-bang': isRtl }">!</span>
          </span>
          <svg class="sbs-try-arrow" viewBox="0 0 60 92" fill="none">
            <path
              class="sbs-try-stroke"
              d="M 22 4 C 4 28, 4 62, 26 84"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path
              class="sbs-try-head"
              d="M 16 80 L 27 85 L 24 73"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sbs {
  position: relative;
  scroll-margin-top: calc(var(--vp-nav-height, 64px) + 16px);
}

/* ── Poster (compact only) ── */
.sbs-poster {
  display: none;
  padding-top: 8px;
  padding-bottom: 24px;
}

.sbs-poster-card {
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background: var(--vp-c-bg-soft);
  box-shadow: 0 18px 40px -24px rgba(2, 6, 23, 0.45);
}

.sbs-poster-media {
  position: relative;
  aspect-ratio: 1200 / 760;
  overflow: hidden;
  border-bottom: 1px solid var(--ms-border, var(--vp-c-divider));
  background: var(--vp-c-bg-alt);
}

.sbs-poster-media::after {
  content: "";
  position: absolute;
  inset: auto 0 0 0;
  height: 30%;
  background: linear-gradient(transparent, var(--vp-c-bg-soft));
  pointer-events: none;
}

.sbs-poster-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top left;
}

.sbs-poster-img--dark {
  display: none;
}

.sbs-poster-body {
  padding: 20px 20px 22px;
}

.sbs-poster-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid rgba(16, 185, 129, 0.32);
  background: rgba(16, 185, 129, 0.1);
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.sbs-poster-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.2);
}

.sbs-poster-title {
  margin: 12px 0 6px;
  font-size: 1.3rem;
  font-weight: 700;
  line-height: 1.25;
  letter-spacing: -0.015em;
  color: var(--vp-c-text-1);
}

.sbs-poster-text {
  margin: 0;
  font-size: 0.95rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}

.sbs-poster-actions {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 18px;
}

.sbs-poster-btn {
  justify-content: center;
  min-height: 44px;
}

/* ── Skeleton (SSR placeholder on wide viewports) ── */
.sbs-skeleton {
  padding-top: 12px;
}

.sbs-skeleton-bar {
  width: 220px;
  height: 28px;
  margin-bottom: 12px;
  border-radius: 999px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--ms-border, var(--vp-c-divider));
}

.sbs-skeleton-frame {
  height: calc(var(--sb-stage-height, clamp(560px, 70vh, 720px)) + 48px);
  overflow: hidden;
  border-radius: 16px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background: var(--vp-c-bg);
}

.sbs-skeleton-toolbar {
  height: 48px;
  border-bottom: 1px solid var(--ms-border, var(--vp-c-divider));
  background: var(--vp-c-bg-soft);
}

.sbs-skeleton-body {
  display: flex;
  height: calc(100% - 48px);
}

.sbs-skeleton-side {
  width: 220px;
  border-right: 1px solid var(--ms-border, var(--vp-c-divider));
  background: var(--vp-c-bg-soft);
}

.sbs-skeleton-canvas {
  flex: 1;
  background-image:
    linear-gradient(var(--ms-grid-sub, rgba(148, 163, 184, 0.12)) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-sub, rgba(148, 163, 184, 0.12)) 1px, transparent 1px);
  background-size: 16px 16px;
}

.sbs-skeleton-bar,
.sbs-skeleton-toolbar,
.sbs-skeleton-side {
  animation: sbs-pulse 1.6s ease-in-out infinite;
}

@keyframes sbs-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.6;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sbs-skeleton-bar,
  .sbs-skeleton-toolbar,
  .sbs-skeleton-side {
    animation: none;
  }

  .sbs-try-stroke,
  .sbs-try-head {
    stroke-dasharray: none;
    stroke-dashoffset: 0;
    animation: none;
  }
}

/* ── Error fallback ── */
.sbs-error-card {
  margin: 16px auto;
  padding: 28px 24px;
  border-radius: 16px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background: var(--vp-c-bg-soft);
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.sbs-error-title {
  font-size: 1rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.sbs-error-msg {
  font-size: 0.875rem;
  color: var(--vp-c-text-2);
  max-width: 520px;
}

.sbs-error-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 6px;
}

/* ── Handwritten margin note pointing into the live workbench ── */
.sbs-live {
  position: relative;
}

.sbs-try-anchor {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 0;
  pointer-events: none;
  z-index: 28;
}

.sbs-try-cta {
  display: none;
  flex-direction: column;
  align-items: flex-start;
  position: absolute;
  inset-inline-start: 6px;
  top: -96px;
  color: var(--vp-c-brand-1, #0284c7);
  opacity: 0.85;
  pointer-events: none;
  user-select: none;
}

.sbs-try-text {
  font-family: "Caveat", "Segoe Print", "Bradley Hand", cursive;
  font-size: 42px;
  font-weight: 600;
  line-height: 0.98;
  letter-spacing: 0.01em;
  text-align: center;
  transform: rotate(-4deg);
}

.sbs-try-arrow {
  width: 92px;
  height: auto;
  margin-top: -4px;
  margin-inline-start: 14px;
  overflow: visible;
}

.sbs-try-stroke,
.sbs-try-head {
  stroke-dasharray: 120;
  stroke-dashoffset: 120;
  animation: sbs-try-draw 0.6s cubic-bezier(0.22, 1, 0.36, 1) 0.35s forwards;
}

@keyframes sbs-try-draw {
  to {
    stroke-dashoffset: 0;
  }
}

@media (min-width: 1280px) {
  .sbs-try-cta {
    display: flex;
  }
}

@media (max-width: 1199px) {
  .sbs:not(.is-forced) .sbs-poster {
    display: block;
  }

  .sbs:not(.is-forced) .sbs-live {
    display: none;
  }
}
</style>

<style>
html.dark .sbs-poster-media .sbs-poster-img--light {
  display: none;
}

html.dark .sbs-poster-media .sbs-poster-img--dark {
  display: block;
}

html.dark .sbs-try-cta {
  color: #38bdf8;
}
</style>
