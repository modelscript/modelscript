<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { isPricingEnabled } from "../data/feature-flags";
import MsIcon from "./MsIcon.vue";

const proof = [
  { value: "0–3", label: "Deterministic CI exit codes" },
  { value: "100k+", label: "Cases & RLVR rollouts per sweep" },
  { value: "22", label: "Cross-domain theory oracles" },
  { value: "13/13", label: "Air-gap self-test invariants" },
];
</script>

<template>
  <section class="ent-hero" aria-labelledby="ent-hero-title">
    <div class="ent-hero-backdrop" aria-hidden="true" />
    <div class="ms-container ent-hero-inner">
      <span class="ms-eyebrow">ModelScript Enterprise &amp; Sovereign AI</span>
      <h1 id="ent-hero-title" class="ent-hero-title">
        Verification &amp; sovereign Physical AI for regulated engineering
      </h1>
      <p class="ent-hero-lead">
        Gate every model change in CI, fan out 100k-case simulation sweeps, and train proprietary Physical AI models on
        decades of internal archives—without a single byte leaving your enclave.
      </p>
      <div class="ent-hero-actions">
        <a class="ms-btn ms-btn-brand" href="/contact">
          Talk to us about a pilot
          <MsIcon name="arrowRight" :size="15" />
        </a>
        <a v-if="isPricingEnabled" class="ms-btn ms-btn-ghost" href="/pricing">Plans &amp; pricing</a>
        <a class="ms-btn ms-btn-ghost" href="#roi">Estimate your ROI</a>
      </div>
      <dl class="ent-hero-proof">
        <div v-for="p in proof" :key="p.label" class="ent-hero-stat">
          <dt>{{ p.label }}</dt>
          <dd>{{ p.value }}</dd>
        </div>
      </dl>
    </div>
  </section>
</template>

<style scoped>
.ent-hero {
  position: relative;
  isolation: isolate;
  padding: 56px 0 24px;
  text-align: center;
}

.ent-hero-backdrop {
  position: absolute;
  inset: -80px 0 -200px;
  background-image:
    radial-gradient(ellipse 50% 45% at 50% 10%, var(--ms-glow-indigo), transparent 70%),
    linear-gradient(var(--ms-grid-line) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-line) 1px, transparent 1px);
  background-size:
    100% 100%,
    64px 64px,
    64px 64px;
  mask-image: radial-gradient(ellipse 85% 70% at 50% 30%, #000 30%, transparent 80%);
  -webkit-mask-image: radial-gradient(ellipse 85% 70% at 50% 30%, #000 30%, transparent 80%);
  z-index: -1;
  pointer-events: none;
}

.ent-hero-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
}

.ent-hero-title {
  margin: 14px 0 0;
  max-width: 820px;
  font-size: clamp(2.1rem, 4.4vw, 3.3rem);
  font-weight: 800;
  line-height: 1.1;
  letter-spacing: -0.035em;
  text-wrap: balance;
  color: var(--vp-c-text-1);
}

.ent-hero-lead {
  margin: 18px 0 0;
  max-width: 640px;
  font-size: 1.08rem;
  line-height: 1.6;
  color: var(--vp-c-text-2);
  text-wrap: balance;
}

.ent-hero-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 26px;
}

.ent-hero-actions .ms-btn {
  min-height: 44px;
}

.ent-hero-proof {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  width: 100%;
  max-width: 880px;
  margin: 40px 0 0;
}

.ent-hero-stat {
  display: flex;
  flex-direction: column-reverse;
  gap: 4px;
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--ms-border, var(--vp-c-divider));
  background: var(--vp-c-bg-soft);
}

.ent-hero-stat dd {
  margin: 0;
  font-family: var(--vp-font-family-mono);
  font-size: 1.4rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ent-hero-stat dt {
  font-size: 12.5px;
  color: var(--vp-c-text-2);
}

@media (max-width: 760px) {
  .ent-hero-proof {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 520px) {
  .ent-hero-actions {
    flex-direction: column;
    width: 100%;
    max-width: 320px;
  }

  .ent-hero-actions .ms-btn {
    justify-content: center;
  }
}
</style>
