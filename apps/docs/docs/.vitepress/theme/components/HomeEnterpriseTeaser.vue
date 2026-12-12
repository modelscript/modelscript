<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import { isEnterpriseEnabled } from "../data/feature-flags";
import type { IconName } from "../data/icons";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import MsIcon from "./MsIcon.vue";

const { t } = useI18n();

const pillars = computed<{ icon: IconName; title: string; body: string; href: string }[]>(() => [
  {
    icon: "terminal",
    title: t("ent.p1.title"),
    body: t("ent.p1.body"),
    href: isEnterpriseEnabled ? "/enterprise#showcase" : "/guide/ci-cd",
  },
  {
    icon: "grid",
    title: t("ent.p2.title"),
    body: t("ent.p2.body"),
    href: isEnterpriseEnabled ? "/enterprise#showcase" : "/guide/hpc-batch-sweeps",
  },
  {
    icon: "bot",
    title: t("ent.p3.title"),
    body: t("ent.p3.body", { oracles: METRICS.theoryOracles }),
    href: isEnterpriseEnabled ? "/enterprise#showcase" : "/guide/rlvr-and-slm",
  },
  {
    icon: "shield",
    title: t("ent.p4.title"),
    body: t("ent.p4.body"),
    href: "/guide/air-gapped-appliance",
  },
]);

const regimes = ["NERC CIP", "FERC CEII", "ITAR / EAR", "FDA 21 CFR Part 11", "National Labs"];
</script>

<template>
  <section class="ms-section home-ent" aria-labelledby="home-ent-title">
    <div class="ms-container">
      <div class="ent-card">
        <div class="ent-glow" aria-hidden="true" />
        <div class="ent-head">
          <div>
            <span class="ms-eyebrow">{{ t("ent.eyebrow") }}</span>
            <h2 id="home-ent-title" class="ent-title">{{ t("ent.title") }}</h2>
            <p class="ent-lead">{{ t("ent.lead") }}</p>
          </div>
          <div class="ent-actions">
            <a v-if="isEnterpriseEnabled" class="ms-btn ms-btn-brand" href="/enterprise">
              {{ t("ent.ctaExplore") }}
              <MsIcon name="arrowRight" :size="15" />
            </a>
            <a v-else class="ms-btn ms-btn-brand" href="/guide/air-gapped-appliance">
              {{ t("ent.ctaAirgap") }}
              <MsIcon name="arrowRight" :size="15" />
            </a>
            <a v-if="isEnterpriseEnabled" class="ms-btn ms-btn-ghost" href="/enterprise#roi">{{ t("ent.ctaRoi") }}</a>
            <a v-else class="ms-btn ms-btn-ghost" href="/guide/security-and-procurement">{{ t("ent.ctaSecurity") }}</a>
          </div>
        </div>

        <div class="ent-grid">
          <a v-for="p in pillars" :key="p.title" class="ent-pillar" :href="p.href">
            <span class="ent-icon"><MsIcon :name="p.icon" :size="20" :duotone="true" /></span>
            <span class="ent-pillar-title">{{ p.title }}</span>
            <span class="ent-pillar-body">{{ p.body }}</span>
          </a>
        </div>

        <div class="ent-regimes" aria-label="Designed for regulated environments">
          <span class="ent-regimes-label">{{ t("ent.designedFor") }}</span>
          <span v-for="r in regimes" :key="r" class="ent-regime">{{ r }}</span>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.ent-card {
  position: relative;
  overflow: hidden;
  padding: clamp(24px, 4vw, 44px);
  border-radius: 24px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background:
    radial-gradient(120% 90% at 100% 0%, color-mix(in srgb, #6366f1 10%, transparent), transparent 60%),
    var(--vp-c-bg-soft);
  box-shadow: 0 24px 60px -36px rgba(2, 6, 23, 0.45);
}

.ent-glow {
  position: absolute;
  top: -120px;
  right: -80px;
  width: 360px;
  height: 360px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(56, 189, 248, 0.18), transparent 70%);
  pointer-events: none;
}

.ent-head {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: 24px 40px;
}

.ent-title {
  margin: 10px 0 10px;
  max-width: 640px;
  font-size: clamp(1.6rem, 2.6vw, 2.2rem);
  font-weight: 750;
  line-height: 1.15;
  letter-spacing: -0.025em;
  color: var(--vp-c-text-1);
  text-wrap: balance;
}

.ent-lead {
  margin: 0;
  max-width: 640px;
  font-size: 1rem;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.ent-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.ent-actions .ms-btn {
  min-height: 44px;
}

.ent-grid {
  position: relative;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin-top: 32px;
}

.ent-pillar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 20px;
  border-radius: 16px;
  border: 1px solid var(--ms-border, var(--vp-c-divider));
  background: var(--vp-c-bg);
  text-decoration: none;
  transition:
    border-color 0.2s ease,
    transform 0.2s ease;
}

.ent-pillar:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 55%, var(--vp-c-divider));
  transform: translateY(-2px);
}

.ent-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: var(--ms-brand-soft, var(--vp-c-brand-soft));
  color: var(--vp-c-brand-1);
}

.ent-pillar-title {
  margin-top: 4px;
  font-size: 1rem;
  font-weight: 650;
  color: var(--vp-c-text-1);
}

.ent-pillar-body {
  font-size: 0.9rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}

.ent-regimes {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 24px;
}

.ent-regimes-label {
  margin-right: 4px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-text-3);
}

.ent-regime {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--ms-border, var(--vp-c-divider));
  font-size: 12.5px;
  font-weight: 500;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg);
}

@media (max-width: 1040px) {
  .ent-head {
    grid-template-columns: 1fr;
    align-items: start;
  }

  .ent-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 600px) {
  .ent-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 520px) {
  .ent-actions {
    flex-direction: column;
    width: 100%;
  }

  .ent-actions .ms-btn {
    justify-content: center;
  }
}
</style>
