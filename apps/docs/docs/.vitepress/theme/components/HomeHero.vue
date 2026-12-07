<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { METRICS } from "../data/metrics";
import { isHomePolyglotSandboxEnabled, isPricingEnabled } from "../data/feature-flags";
import { useWorkbenchUrls } from "../util/network";
import MsIcon from "./MsIcon.vue";

const appVersion = __APP_VERSION__;

const { editorUrl } = useWorkbenchUrls();

/** Launch announcement shown above the headline. */
const LAUNCH_POST_URL = "/blog/2026-12-04-introducing-modelscript";

/** In-page anchor for the live sandbox rendered directly below the hero. */
const SANDBOX_ANCHOR = "#polyglot-sandbox";

/** Rotating completions for "One toolchain for every …". The first entry is the SSR / reduced-motion text. */
const ROTATING_PHRASES = [
  "engineering model",
  "Modelica model",
  "SysML v2 architecture",
  "SPICE netlist",
  "KiCad board",
  "STEP assembly",
  "PSS/E grid case",
] as const;

const HOLD_MS = 2600;

const phraseIndex = ref(0);
let timer: ReturnType<typeof setInterval> | undefined;

function stop(): void {
  if (timer !== undefined) {
    clearInterval(timer);
    timer = undefined;
  }
}

function start(): void {
  stop();
  timer = setInterval(() => {
    phraseIndex.value = (phraseIndex.value + 1) % ROTATING_PHRASES.length;
  }, HOLD_MS);
}

function onVisibilityChange(): void {
  if (document.hidden) stop();
  else start();
}

/**
 * Smooth-scroll to the live sandbox instead of a hard anchor jump. The link has `target="_self"` so the
 * capture-phase VitePress router skips it (its hash scroll is unanimated); without JS it is a plain anchor.
 */
function scrollToSandbox(event: MouseEvent): void {
  const target = document.querySelector<HTMLElement>(SANDBOX_ANCHOR);
  if (!target) return;
  event.preventDefault();
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  // Keep the sandbox header pills clear of the sticky VitePress nav bar.
  const navHeight = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--vp-nav-height"), 10) || 64;
  const top = target.getBoundingClientRect().top + window.scrollY - navHeight - 16;
  window.scrollTo({ top, behavior: reduce ? "auto" : "smooth" });
  history.replaceState(history.state, "", SANDBOX_ANCHOR);
}

onMounted(() => {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
  start();
  document.addEventListener("visibilitychange", onVisibilityChange);
});

onBeforeUnmount(() => {
  stop();
  document.removeEventListener("visibilitychange", onVisibilityChange);
});
</script>

<template>
  <section class="home-hero" aria-labelledby="home-hero-title">
    <div class="hero-backdrop" aria-hidden="true" />

    <div class="ms-container hero-inner">
      <a class="hero-announce" :href="LAUNCH_POST_URL">
        <span class="hero-announce-tag">
          <MsIcon name="sparkles" :size="12" :stroke="2" />
          v{{ appVersion }}
        </span>
        <span class="hero-announce-text">
          <span class="hero-announce-lead">Unlocking Physical AI across {{ METRICS.languages }} formats.</span>
          Read the launch post
        </span>
        <MsIcon name="arrowRight" :size="13" :stroke="2.1" class="hero-announce-arrow" />
      </a>

      <h1
        id="home-hero-title"
        class="hero-title"
        aria-label="One clean-room compiler for every engineering model — and verifiable Physical AI"
      >
        <span class="hero-title-lead" aria-hidden="true">One compiler for every</span>
        <span class="hero-rotator" aria-hidden="true">
          <Transition name="hero-roll">
            <span :key="phraseIndex" class="hero-rotator-word">
              {{ ROTATING_PHRASES[phraseIndex] }}
            </span>
          </Transition>
        </span>
        <span class="hero-title-tail" aria-hidden="true">and verifiable Physical AI.</span>
      </h1>

      <p class="hero-subtitle">
        Parse, simulate, and formally verify {{ METRICS.languages }} engineering formats with 93 clean-room standard
        libraries and 22 theory oracles—from zero-install browser tabs and RLVR training clusters to air-gapped
        sovereign enclaves. <strong>No vendor dongles, no sign-up, and your models never leave your machine.</strong>
      </p>

      <div class="hero-actions">
        <a
          v-if="isHomePolyglotSandboxEnabled"
          class="hero-btn hero-btn--primary"
          :href="SANDBOX_ANCHOR"
          target="_self"
          @click="scrollToSandbox"
        >
          <span>Try it live</span>
          <MsIcon name="chevronDown" :size="16" :stroke="2.2" class="hero-btn-icon hero-btn-icon--down" />
        </a>
        <a v-else class="hero-btn hero-btn--primary" :href="editorUrl" target="_blank" rel="noopener noreferrer">
          <span>Try it in your browser</span>
          <MsIcon name="arrow-up-right" :size="15" :stroke="2.1" class="hero-btn-icon" />
        </a>

        <a
          v-if="isHomePolyglotSandboxEnabled"
          class="hero-btn hero-btn--secondary"
          :href="editorUrl"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>Open the full Editor</span>
          <MsIcon name="arrow-up-right" :size="15" :stroke="2.1" class="hero-btn-icon" />
        </a>

        <a class="hero-link" href="/guide/rlvr-and-slm">
          <span>RLVR &amp; Datasets</span>
          <MsIcon name="arrowRight" :size="14" :stroke="2.1" class="hero-btn-icon" />
        </a>
      </div>

      <ul class="hero-meta">
        <li>
          <MsIcon name="github" :size="14" :stroke="2" class="hero-meta-icon" />
          <span>
            Open source (AGPL-3.0) &amp;
            <a v-if="isPricingEnabled" class="hero-meta-link" href="/pricing">Enterprise / Sovereign</a>
            <a v-else class="hero-meta-link" href="mailto:sales@modelscript.org">Enterprise / Sovereign</a>
          </span>
        </li>
        <li>
          <MsIcon name="box" :size="14" :stroke="2" class="hero-meta-icon" />
          <span>93 clean-room stdlibs · Zero vendor dongles</span>
        </li>
        <li>
          <MsIcon name="shield" :size="14" :stroke="2" class="hero-meta-icon" />
          <span>RLVR, certified datasets &amp; air-gap ready</span>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.home-hero {
  position: relative;
  isolation: isolate;
  padding: 40px 0 20px;
  text-align: center;
}

.hero-backdrop {
  position: absolute;
  inset: -80px 0 -420px 0;
  background-image:
    radial-gradient(ellipse 50% 42% at 50% 14%, rgba(56, 189, 248, 0.14), transparent 70%),
    radial-gradient(ellipse 52% 48% at 74% 32%, var(--ms-glow-cyan), transparent 72%),
    radial-gradient(ellipse 46% 46% at 24% 24%, var(--ms-glow-indigo), transparent 72%),
    linear-gradient(var(--ms-grid-line) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-line) 1px, transparent 1px),
    linear-gradient(var(--ms-grid-sub) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-sub) 1px, transparent 1px);
  background-size:
    100% 100%,
    100% 100%,
    100% 100%,
    64px 64px,
    64px 64px,
    16px 16px,
    16px 16px;
  mask-image: radial-gradient(ellipse 92% 78% at 50% 34%, #000 32%, transparent 84%);
  -webkit-mask-image: radial-gradient(ellipse 92% 78% at 50% 34%, #000 32%, transparent 84%);
  pointer-events: none;
  z-index: -1;
}

.hero-inner {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  max-width: 1180px;
}

/* ── Launch announcement ── */
.hero-announce {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 22px;
  padding: 4px 12px 4px 4px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 500;
  color: var(--vp-c-text-2);
  text-decoration: none;
  background: color-mix(in srgb, var(--vp-c-bg-elv) 80%, transparent);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 22%, var(--vp-c-divider));
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  box-shadow: 0 4px 14px -8px rgba(14, 116, 144, 0.35);
  transition:
    border-color 0.2s ease,
    color 0.2s ease,
    transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
}

.hero-announce:hover {
  color: var(--vp-c-text-1);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 55%, var(--vp-c-divider));
  transform: translateY(-1px);
}

.hero-announce:focus-visible {
  outline: none;
  box-shadow: var(--ms-focus-ring);
}

.hero-announce-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: #ffffff;
  background: linear-gradient(135deg, var(--ms-brand) 0%, #0284c7 52%, #4f46e5 100%);
}

.hero-announce-arrow {
  transition: transform 0.18s ease;
}

.hero-announce:hover .hero-announce-arrow {
  transform: translateX(2px);
}

/* ── Headline ── */
.hero-title {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 100%;
  margin: 0;
  max-width: 980px;
  font-size: clamp(2.3rem, 5vw, 3.9rem);
  font-weight: 800;
  line-height: 1.08;
  letter-spacing: -0.04em;
  color: var(--vp-c-text-1);
}

.hero-title-lead {
  display: block;
}

.hero-title-tail {
  display: block;
  margin-top: 2px;
  font-size: clamp(1.35rem, 2.8vw, 2.15rem);
  font-weight: 750;
  line-height: 1.15;
  letter-spacing: -0.03em;
  color: var(--vp-c-text-2);
}

/* Fixed-height line so rotating phrases never shift content or flash blank. */
.hero-rotator {
  position: relative;
  display: block;
  width: 100%;
  height: 1.2em;
  overflow: hidden;
  padding-bottom: 0.05em;
}

.hero-rotator-word {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  background: var(--ms-gradient-text);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}

.hero-roll-enter-active,
.hero-roll-leave-active {
  transition:
    transform 0.42s cubic-bezier(0.2, 0.8, 0.2, 1),
    opacity 0.32s ease,
    filter 0.32s ease;
}

.hero-roll-enter-from {
  opacity: 0;
  transform: translateY(0.45em);
  filter: blur(6px);
}

.hero-roll-leave-to {
  opacity: 0;
  transform: translateY(-0.45em);
  filter: blur(6px);
}

/* ── Subheadline ── */
.hero-subtitle {
  margin: 18px auto 0;
  max-width: 660px;
  font-size: clamp(1rem, 1.3vw, 1.14rem);
  line-height: 1.6;
  text-wrap: balance;
  color: var(--vp-c-text-2);
}

/* ── CTAs ── */
.hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-top: 26px;
}

.hero-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 46px;
  padding: 0 22px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  text-decoration: none;
  transition:
    transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
    box-shadow 0.2s ease,
    border-color 0.2s ease,
    background-color 0.2s ease;
}

.hero-btn:focus-visible {
  outline: none;
  box-shadow: var(--ms-focus-ring);
}

.hero-btn-icon {
  transition: transform 0.18s ease;
}

.hero-btn:hover .hero-btn-icon {
  transform: translate(2px, 0);
}

.hero-btn--primary:hover .hero-btn-icon,
.hero-btn--secondary:hover .hero-btn-icon {
  transform: translate(1px, -1px);
}

.hero-btn--primary:hover .hero-btn-icon--down {
  transform: translateY(2px);
}

.hero-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 46px;
  padding: 0 10px;
  font-size: 15px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  text-decoration: none;
  border-radius: 999px;
  transition: color 0.2s ease;
}

.hero-link:hover {
  color: var(--vp-c-brand-1);
}

.hero-link:hover .hero-btn-icon {
  transform: translateX(2px);
}

.hero-link:focus-visible {
  outline: none;
  box-shadow: var(--ms-focus-ring);
}

.hero-btn--primary {
  color: #ffffff;
  background: linear-gradient(135deg, var(--ms-brand) 0%, #0284c7 52%, #4f46e5 100%);
  border: 1px solid rgba(255, 255, 255, 0.18);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.28),
    0 8px 24px -6px rgba(14, 116, 144, 0.48),
    0 2px 6px -1px rgba(2, 6, 23, 0.25);
}

.hero-btn--primary:hover {
  transform: translateY(-1px);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.35),
    0 12px 30px -6px rgba(34, 211, 238, 0.55),
    0 6px 18px -4px rgba(99, 102, 241, 0.45);
}

.hero-btn--secondary {
  color: var(--vp-c-text-1);
  background: color-mix(in srgb, var(--vp-c-bg-elv) 88%, transparent);
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.1),
    0 4px 14px -6px rgba(2, 6, 23, 0.2);
}

.hero-btn--secondary:hover {
  transform: translateY(-1px);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 52%, var(--vp-c-divider));
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.16),
    0 8px 22px -6px rgba(56, 189, 248, 0.22);
}

/* ── Reassurance line ── */
.hero-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px 22px;
  margin: 24px 0 0;
  padding: 0;
  list-style: none;
  font-size: 13px;
  color: var(--vp-c-text-2);
}

.hero-meta li {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
}

.hero-meta-icon {
  color: var(--vp-c-brand-1);
  opacity: 0.85;
}

.hero-meta-link {
  color: var(--vp-c-text-1);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 3px;
  transition: color 0.2s ease;
}

.hero-meta-link:hover {
  color: var(--vp-c-brand-1);
}

.hero-meta-link:focus-visible {
  outline: none;
  border-radius: 3px;
  box-shadow: var(--ms-focus-ring);
}

@media (max-width: 640px) {
  .home-hero {
    padding: 28px 0 16px;
  }

  .hero-title {
    font-size: clamp(1.65rem, 6.8vw, 2.25rem);
  }

  .hero-actions {
    width: 100%;
    flex-direction: column;
    gap: 10px;
  }

  .hero-btn {
    width: 100%;
    max-width: 320px;
  }

  .hero-meta {
    flex-direction: column;
    align-items: center;
  }

  .hero-announce-lead {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .hero-roll-enter-active,
  .hero-roll-leave-active {
    transition: none;
  }
}
</style>

<style>
.dark .home-hero .hero-backdrop {
  background-image:
    radial-gradient(ellipse 50% 42% at 50% 14%, rgba(56, 189, 248, 0.18), transparent 70%),
    radial-gradient(ellipse 52% 48% at 74% 32%, var(--ms-glow-cyan), transparent 72%),
    radial-gradient(ellipse 46% 46% at 24% 24%, var(--ms-glow-indigo), transparent 72%),
    linear-gradient(var(--ms-grid-line) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-line) 1px, transparent 1px),
    linear-gradient(var(--ms-grid-sub) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-sub) 1px, transparent 1px);
}

.dark .home-hero .hero-title-lead {
  background: linear-gradient(180deg, #ffffff 30%, #cbd5e1 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}

.dark .home-hero .hero-subtitle {
  color: #c4cfdd;
}

.home-hero .hero-subtitle strong {
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.dark .home-hero .hero-announce {
  background: rgba(15, 23, 42, 0.66);
  border-color: rgba(56, 189, 248, 0.28);
}

.dark .home-hero .hero-meta {
  color: #a8b4c6;
}

.dark .home-hero .hero-btn--primary {
  background: linear-gradient(135deg, #0891b2 0%, #0284c7 52%, #6366f1 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.26),
    0 10px 28px -6px rgba(34, 211, 238, 0.42),
    0 4px 16px -4px rgba(99, 102, 241, 0.4);
}

.dark .home-hero .hero-btn--secondary {
  background: rgba(15, 23, 42, 0.72);
  border-color: rgba(148, 163, 184, 0.3);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.1),
    0 6px 20px -8px rgba(0, 0, 0, 0.6);
}
</style>
