<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { isHomePolyglotSandboxEnabled } from "../data/feature-flags";
import { METRICS } from "../data/metrics";
import { useWorkbenchUrls } from "../util/network";
import MsIcon from "./MsIcon.vue";

const { editorUrl, studioUrl } = useWorkbenchUrls();

const ROTATING_PHRASES = [
  "engineering model",
  "AI agent workflow",
  "RLVR rollout",
  "CAD & circuit model",
  "verified digital twin",
] as const;

const TYPE_MS = 55;
const DELETE_MS = 30;
const HOLD_MS = 2400;
const GAP_MS = 220;

const displayedPhrase = ref<string>(ROTATING_PHRASES[0]);
const isPaused = ref(true);

let timer: ReturnType<typeof setTimeout> | undefined;

onMounted(() => {
  if (typeof window === "undefined") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;

  let phraseIdx = 0;
  let charIdx = ROTATING_PHRASES[0].length;
  let deleting = true;

  const tick = () => {
    const target = ROTATING_PHRASES[phraseIdx];

    if (deleting) {
      isPaused.value = false;
      charIdx = Math.max(0, charIdx - 1);
      displayedPhrase.value = target.slice(0, charIdx);

      if (charIdx === 0) {
        deleting = false;
        phraseIdx = (phraseIdx + 1) % ROTATING_PHRASES.length;
        timer = setTimeout(tick, GAP_MS);
      } else {
        timer = setTimeout(tick, DELETE_MS);
      }
    } else {
      isPaused.value = false;
      charIdx = Math.min(target.length, charIdx + 1);
      displayedPhrase.value = target.slice(0, charIdx);

      if (charIdx === target.length) {
        deleting = true;
        isPaused.value = true;
        timer = setTimeout(tick, HOLD_MS);
      } else {
        timer = setTimeout(tick, TYPE_MS);
      }
    }
  };

  timer = setTimeout(tick, HOLD_MS);
});

onBeforeUnmount(() => {
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
});
</script>

<template>
  <section class="home-hero" aria-labelledby="home-hero-title">
    <div class="hero-backdrop" aria-hidden="true" />

    <div class="ms-container hero-inner">
      <h1
        id="home-hero-title"
        class="hero-title"
        aria-label="One web-native compiler for every engineering model"
      >
        <span aria-hidden="true">
          One web-native compiler for
          <br />
          <span class="hero-title-line">
            <span class="hero-title-accent">every {{ displayedPhrase }}</span><span
              class="hero-cursor"
              :class="{ 'is-blinking': isPaused }"
            />
          </span>
        </span>
      </h1>

      <p class="hero-subtitle">
        Compile, simulate, and formally verify {{ METRICS.languages }} engineering formats in a container-free WASM
        physics sandbox — from interactive browser design to AI agents and millisecond RLVR rollouts.
      </p>

      <div class="hero-actions">
        <a
          class="hero-btn hero-btn--primary"
          :href="editorUrl"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span class="hero-editor-pip" aria-hidden="true" />
          <span>ModelScript Editor</span>
          <MsIcon name="arrow-up-right" :size="15" :stroke="2.1" class="hero-btn-icon" />
        </a>

        <a
          class="hero-btn hero-btn--editor"
          :href="studioUrl"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>ModelScript Studio</span>
          <MsIcon name="arrow-up-right" :size="15" :stroke="2.1" class="hero-btn-icon" />
        </a>
      </div>

      <a v-if="isHomePolyglotSandboxEnabled" class="hero-try-cta" href="#polyglot-sandbox">
        <span class="hero-try-text">
          Try me live<br />
          in your browser!
        </span>
        <svg
          class="hero-try-arrow"
          viewBox="0 0 56 50"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M 26 3 C 18 16, 24 30, 36 44"
            stroke="currentColor"
            stroke-width="2.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M 37 33 Q 36.5 38.5 36 44 Q 30.5 42.5 25 41"
            stroke="currentColor"
            stroke-width="2.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </a>
    </div>
  </section>
</template>

<style scoped>
.home-hero {
  position: relative;
  isolation: isolate;
  padding: 26px 0 16px;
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
  display: flex;
  flex-direction: column;
  align-items: center;
  max-width: 1180px;
}

/* Primary Headline */
.hero-title {
  margin: 0 0 -0.14em;
  padding-bottom: 0.14em;
  max-width: 820px;
  font-size: clamp(2.25rem, 4.2vw, 3.45rem);
  font-weight: 800;
  line-height: 1.12;
  letter-spacing: -0.035em;
  text-wrap: balance;
  color: var(--vp-c-text-1);
}

.hero-title-line {
  display: inline-block;
  min-height: 1.14em;
}

.hero-title-accent {
  display: inline-block;
  padding-bottom: 0.14em;
  margin-bottom: -0.14em;
  background: var(--ms-gradient-text);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}

.hero-cursor {
  display: inline-block;
  width: 0.065em;
  height: 0.82em;
  margin-left: 0.07em;
  vertical-align: -0.06em;
  border-radius: 2px;
  background: var(--ms-brand, #0284c7);
  box-shadow: 0 0 8px rgba(2, 132, 199, 0.35);
}

.hero-cursor.is-blinking {
  animation: hero-cursor-blink 1.05s steps(2, start) infinite;
}

@keyframes hero-cursor-blink {
  0%,
  50% {
    opacity: 1;
  }
  50.01%,
  100% {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .hero-cursor {
    display: none;
  }
}

/* Subheadline */
.hero-subtitle {
  margin: 12px auto 0;
  max-width: 680px;
  font-size: clamp(1rem, 1.3vw, 1.12rem);
  line-height: 1.5;
  text-wrap: balance;
  color: var(--vp-c-text-2);
}

/* Primary & Secondary CTAs */
.hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-top: 18px;
}

.hero-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 44px;
  padding: 0 22px;
  border-radius: 999px;
  font-size: 14.5px;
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

.hero-btn--primary:hover .hero-btn-icon {
  transform: translate(1px, -1px);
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

.hero-btn--secondary:hover .hero-btn-icon {
  transform: translate(1px, -1px);
}

.hero-btn--editor {
  color: #0f172a;
  background:
    radial-gradient(circle at 20% 20%, rgba(99, 102, 241, 0.12), transparent 70%),
    radial-gradient(circle at 80% 80%, rgba(6, 182, 212, 0.12), transparent 70%),
    #ffffff;
  border: 1px solid color-mix(in srgb, var(--ms-brand, #0e7490) 35%, #818cf8 45%);
  box-shadow:
    0 1px 3px rgba(15, 23, 42, 0.06),
    0 4px 12px -2px rgba(99, 102, 241, 0.14);
}

.hero-btn--editor:hover {
  transform: translateY(-1px);
  color: #020617;
  border-color: color-mix(in srgb, var(--ms-brand, #0e7490) 55%, #6366f1 65%);
  box-shadow:
    0 2px 6px rgba(15, 23, 42, 0.08),
    0 6px 18px -2px rgba(99, 102, 241, 0.25);
}

.hero-btn--editor:hover .hero-btn-icon {
  transform: translate(1px, -1px);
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
    box-shadow: 0 0 8px #34d399;
  }
  50% {
    opacity: 0.55;
    transform: scale(0.85);
    box-shadow: 0 0 3px #34d399;
  }
}

.hero-btn-icon {
  transition: transform 0.18s ease;
}

/* Handwritten "Try me" annotation pointing to WASM Verifier */
.hero-try-cta {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  margin-top: 14px;
  margin-bottom: -10px;
  padding: 2px 6px;
  color: var(--vp-c-brand-1);
  text-decoration: none;
  user-select: none;
  transition:
    color 0.18s ease,
    transform 0.2s cubic-bezier(0.2, 0.8, 0.2, 1);
}

.hero-try-cta:hover {
  color: #0284c7;
  transform: translateY(2px);
}

.hero-try-text {
  font-family: "Caveat", "Segoe Print", "Bradley Hand", cursive;
  font-size: clamp(32px, 3.2vw, 38px);
  font-weight: 600;
  line-height: 1.02;
  letter-spacing: 0.01em;
  text-align: center;
  transform: rotate(-5deg);
}

.hero-try-arrow {
  width: clamp(72px, 6.2vw, 86px);
  height: auto;
  flex-shrink: 0;
  margin-top: -2px;
  overflow: visible;
  transition: transform 0.2s ease;
}

.hero-try-cta:hover .hero-try-arrow {
  transform: translate(1px, 2px);
}

@media (min-width: 1120px) {
  .hero-try-cta {
    position: absolute;
    left: 8px;
    bottom: -16px;
    margin: 0;
  }
}

@media (min-width: 1320px) {
  .hero-try-cta {
    left: clamp(-72px, -4.5vw, -44px);
  }
}

/* Secondary CLI Utility Row */
.hero-utility-row {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 10px 14px;
  margin-top: 12px;
}

.hero-cli-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px 5px 12px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: color-mix(in srgb, var(--vp-c-bg-alt) 84%, transparent);
  color: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
  cursor: pointer;
  transition:
    border-color 0.18s ease,
    background-color 0.18s ease;
}

.hero-cli-chip:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 48%, var(--vp-c-divider));
}

.hero-cli-chip.is-copied {
  border-color: rgba(16, 185, 129, 0.5);
}

.hero-cli-prompt {
  color: var(--vp-c-brand-1);
  user-select: none;
}

.hero-cli-cmd {
  font-family: inherit;
  font-size: inherit;
  background: transparent;
  padding: 0;
  color: var(--vp-c-text-1);
}

.hero-cli-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-left: 8px;
  border-left: 1px solid var(--vp-c-divider);
  font-family: var(--vp-font-family-base);
  font-size: 11.5px;
  font-weight: 500;
  color: var(--vp-c-text-3);
}

.hero-cli-chip.is-copied .hero-cli-status {
  color: #10b981;
}

@media (max-width: 640px) {
  .home-hero {
    padding: 18px 0 14px;
  }

  .hero-actions {
    width: 100%;
    flex-direction: column;
    gap: 10px;
  }

  .hero-btn {
    width: 100%;
    max-width: 300px;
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

.dark .home-hero .hero-title {
  background: linear-gradient(180deg, #ffffff 30%, #cbd5e1 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}

.dark .home-hero .hero-cursor {
  background: #38bdf8;
  box-shadow: 0 0 10px rgba(56, 189, 248, 0.65);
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
  border-color: rgba(148, 163, 184, 0.26);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.1),
    0 6px 20px -8px rgba(0, 0, 0, 0.6);
}

.dark .home-hero .hero-btn--editor {
  color: #f8fafc;
  background:
    radial-gradient(circle at 20% 20%, rgba(129, 140, 248, 0.3), transparent 70%),
    radial-gradient(circle at 80% 80%, rgba(34, 211, 238, 0.22), transparent 70%),
    var(--vp-c-bg-elv, rgba(15, 23, 42, 0.8));
  border-color: color-mix(in srgb, var(--vp-c-brand-1, #22d3ee) 45%, #818cf8 55%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.18),
    0 4px 16px -4px rgba(129, 140, 248, 0.45),
    0 0 12px -2px rgba(34, 211, 238, 0.3);
}

.dark .home-hero .hero-btn--editor:hover {
  color: #ffffff;
  border-color: var(--vp-c-brand-1, #22d3ee);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.3),
    0 8px 24px -4px rgba(129, 140, 248, 0.65),
    0 0 18px rgba(34, 211, 238, 0.55);
}

.dark .home-hero .hero-editor-pip {
  background-color: #34d399;
  box-shadow: 0 0 8px #34d399;
}

.dark .home-hero .hero-try-cta {
  color: #38bdf8;
}

.dark .home-hero .hero-try-cta:hover {
  color: #7dd3fc;
}
</style>
