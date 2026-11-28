<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { METRICS } from "../data/metrics";
import { useAnsatzOrigin } from "../util/ansatz";
import MsIcon from "./MsIcon.vue";

const { ansatzOrigin } = useAnsatzOrigin();
</script>

<template>
  <section class="home-hero" aria-labelledby="home-hero-title">
    <div class="hero-backdrop" aria-hidden="true" />

    <div class="ms-container hero-inner">
      <a
        class="hero-eyebrow"
        href="https://github.com/modelscript/modelscript/releases"
        target="_blank"
        rel="noopener noreferrer"
      >
        <span class="hero-eyebrow-dot" aria-hidden="true" />
        <span class="hero-eyebrow-version">v0.1.0</span>
        <span class="hero-eyebrow-sep" aria-hidden="true">·</span>
        <span class="hero-eyebrow-text">{{ METRICS.languages }} Engineering Formats · Open Core</span>
        <MsIcon name="arrowRight" :size="13" class="hero-eyebrow-arrow" />
      </a>

      <h1 id="home-hero-title" class="hero-title">
        One web-native compiler for
        <span class="hero-title-accent">every engineering model</span>
      </h1>

      <p class="hero-subtitle">
        Compile, simulate, and formally verify {{ METRICS.languages }} engineering formats in one computable digital
        thread — in your browser, CLI, or AI-agent workflow.
      </p>

      <div class="hero-actions">
        <a class="hero-btn hero-btn--primary" href="/guide/getting-started">
          <span>Get Started</span>
          <MsIcon name="arrowRight" :size="16" :stroke="2.2" class="hero-btn-icon" />
        </a>

        <a
          class="hero-btn hero-btn--secondary"
          :href="`${ansatzOrigin}/editor`"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>ModelScript Editor</span>
          <MsIcon name="arrow-up-right" :size="15" :stroke="2.1" class="hero-btn-icon" />
        </a>

        <a
          class="hero-btn hero-btn--secondary"
          :href="`${ansatzOrigin}/studio`"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>ModelScript Studio</span>
          <MsIcon name="arrow-up-right" :size="15" :stroke="2.1" class="hero-btn-icon" />
        </a>
      </div>
    </div>
  </section>
</template>

<style scoped>
.home-hero {
  position: relative;
  isolation: isolate;
  padding: 26px 0 36px;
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
  max-width: 920px;
}

/* Announcement Eyebrow Pill */
.hero-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px 5px 10px;
  margin-bottom: 14px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--ms-brand) 28%, var(--vp-c-divider));
  background: color-mix(in srgb, var(--vp-c-bg-soft) 82%, transparent);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  text-decoration: none;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.3;
  color: var(--vp-c-text-2);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.08),
    0 2px 10px -4px rgba(2, 6, 23, 0.18);
  transition:
    border-color 0.2s ease,
    background-color 0.2s ease,
    color 0.2s ease,
    transform 0.2s ease;
}

.hero-eyebrow:hover {
  transform: translateY(-1px);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 55%, var(--vp-c-divider));
  color: var(--vp-c-text-1);
}

.hero-eyebrow-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.2);
  flex-shrink: 0;
}

.hero-eyebrow-version {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 600;
  color: #059669;
}

.hero-eyebrow-sep {
  color: var(--vp-c-text-3);
}

.hero-eyebrow-arrow {
  color: var(--vp-c-text-3);
  transition:
    transform 0.2s ease,
    color 0.2s ease;
}

.hero-eyebrow:hover .hero-eyebrow-arrow {
  transform: translateX(2px);
  color: var(--vp-c-brand-1);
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

.hero-title-accent {
  display: inline-block;
  padding-bottom: 0.14em;
  margin-bottom: -0.14em;
  background: var(--ms-gradient-text);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}

/* Subheadline */
.hero-subtitle {
  margin: 12px auto 0;
  max-width: 620px;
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
  transform: translateX(2px);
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

.hero-btn-icon {
  transition: transform 0.18s ease;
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

  .hero-eyebrow {
    margin-bottom: 12px;
    font-size: 11.5px;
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

.dark .home-hero .hero-eyebrow-dot {
  background: #34d399;
  box-shadow: 0 0 8px rgba(52, 211, 153, 0.75);
}

.dark .home-hero .hero-eyebrow-version {
  color: #34d399;
}

.dark .home-hero .hero-title {
  background: linear-gradient(180deg, #ffffff 30%, #cbd5e1 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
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
</style>
