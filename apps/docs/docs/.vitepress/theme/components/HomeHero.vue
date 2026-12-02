<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { METRICS } from "../data/metrics";
import { useWorkbenchUrls } from "../util/network";
import MsIcon from "./MsIcon.vue";

const { editorUrl } = useWorkbenchUrls();

/** Rotating completions for "One compiler for every …". The first entry is the SSR / reduced-motion text. */
const ROTATING_PHRASES = [
  "engineering model",
  "Modelica & FMU system",
  "SysML v2 architecture",
  "SPICE & KiCad circuit",
  "STEP & CAD assembly",
  "PSS/E & PSCAD grid",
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
      <h1 id="home-hero-title" class="hero-title" aria-label="One compiler for every engineering model">
        <span class="hero-title-lead" aria-hidden="true">One compiler for every</span>
        <span class="hero-rotator" aria-hidden="true">
          <Transition name="hero-roll">
            <span :key="phraseIndex" class="hero-rotator-word">
              {{ ROTATING_PHRASES[phraseIndex] }}
            </span>
          </Transition>
        </span>
      </h1>

      <p class="hero-subtitle">
        Open-source and web-native. Parse, lint, simulate, and formally verify {{ METRICS.languages }} engineering
        formats, from Modelica and SysML v2 to STEP and SPICE, in your browser, your terminal, or an air-gapped
        cluster.
      </p>

      <div class="hero-actions">
        <a class="hero-btn hero-btn--primary" :href="editorUrl" target="_blank" rel="noopener noreferrer">
          <span class="hero-editor-pip" aria-hidden="true" />
          <span>Try it in your browser</span>
          <MsIcon name="arrow-up-right" :size="15" :stroke="2.1" class="hero-btn-icon" />
        </a>

        <a class="hero-btn hero-btn--secondary" href="/guide/getting-started">
          <span>Read the quickstart</span>
          <MsIcon name="arrowRight" :size="15" :stroke="2.1" class="hero-btn-icon" />
        </a>
      </div>

      <p class="hero-meta">
        <span>AGPL-3.0 &amp; commercial licenses</span>
        <span class="hero-meta-sep" aria-hidden="true">·</span>
        <span>No sign-up required</span>
        <span class="hero-meta-sep" aria-hidden="true">·</span>
        <span>Self-hostable</span>
      </p>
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

.hero-btn--primary:hover .hero-btn-icon {
  transform: translate(1px, -1px);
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

.hero-editor-pip {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background-color: #34d399;
  box-shadow: 0 0 8px rgba(52, 211, 153, 0.85);
  animation: hero-editor-pip-pulse 2.2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
  flex-shrink: 0;
}

@keyframes hero-editor-pip-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.55;
    transform: scale(0.85);
  }
}

/* ── Reassurance line ── */
.hero-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 4px 0;
  margin: 26px 0 0;
  font-size: 13px;
  color: var(--vp-c-text-3);
}

.hero-meta-sep {
  margin: 0 10px;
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

  .hero-meta-sep {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .hero-editor-pip {
    animation: none;
  }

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

.dark .home-hero .hero-meta {
  color: #94a3b8;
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
