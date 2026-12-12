<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import HomeFormatStrip from "./HomeFormatStrip.vue";
import HomeIndustries from "./HomeIndustries.vue";

const { t } = useI18n();

type ExploreView = "formats" | "industries";

const views = computed<{ id: ExploreView; label: string }[]>(() => [
  { id: "formats", label: t("explore.byFormat") },
  { id: "industries", label: t("explore.byIndustry") },
]);

const active = ref<ExploreView>("formats");

function onKey(e: KeyboardEvent): void {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  e.preventDefault();
  active.value = active.value === "formats" ? "industries" : "formats";
  const el = document.getElementById(`explore-tab-${active.value}`);
  el?.focus();
}
</script>

<template>
  <section class="ms-section ms-section-alt home-explore" aria-labelledby="home-explore-title">
    <div class="ms-container">
      <header class="ms-section-head explore-head">
        <span class="ms-eyebrow">{{ t("explore.eyebrow") }}</span>
        <h2 id="home-explore-title" class="ms-h2">
          {{ t("explore.title", { count: METRICS.engineeringLanguages }) }}
        </h2>
        <p class="ms-lead">
          {{
            t("explore.lead", {
              industries: METRICS.industries,
              dae: METRICS.daeLanguages,
              sim: METRICS.simulatedLanguages,
            })
          }}
        </p>
        <div class="explore-tabs" role="tablist" aria-label="Browse the catalog">
          <button
            v-for="v in views"
            :id="`explore-tab-${v.id}`"
            :key="v.id"
            type="button"
            role="tab"
            class="explore-tab"
            :class="{ active: active === v.id }"
            :aria-selected="active === v.id"
            :aria-controls="`explore-panel-${v.id}`"
            :tabindex="active === v.id ? 0 : -1"
            @click="active = v.id"
            @keydown="onKey"
          >
            {{ v.label }}
          </button>
        </div>
      </header>
    </div>

    <div
      v-show="active === 'formats'"
      id="explore-panel-formats"
      class="explore-panel"
      role="tabpanel"
      aria-labelledby="explore-tab-formats"
    >
      <HomeFormatStrip :heading="false" />
    </div>
    <div
      v-show="active === 'industries'"
      id="explore-panel-industries"
      class="explore-panel"
      role="tabpanel"
      aria-labelledby="explore-tab-industries"
    >
      <HomeIndustries :heading="false" />
    </div>
  </section>
</template>

<style scoped>
.explore-head {
  margin-bottom: 28px;
}

.explore-tabs {
  display: inline-flex;
  gap: 4px;
  margin-top: 24px;
  padding: 4px;
  border-radius: 999px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background: var(--vp-c-bg-soft);
}

.explore-tab {
  min-height: 38px;
  padding: 0 18px;
  border-radius: 999px;
  font-size: 14px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  transition:
    background-color 0.2s ease,
    color 0.2s ease,
    box-shadow 0.2s ease;
}

.explore-tab:hover {
  color: var(--vp-c-text-1);
}

.explore-tab:focus-visible {
  outline: none;
  box-shadow: var(--ms-focus-ring);
}

.explore-tab.active {
  color: var(--vp-c-text-1);
  background: var(--vp-c-bg);
  box-shadow:
    0 1px 2px rgba(2, 6, 23, 0.08),
    0 0 0 1px var(--ms-border, var(--vp-c-divider));
}

.explore-panel {
  position: relative;
  z-index: 1;
}

/* Child sections bring their own containers; drop their outer section padding. */
.explore-panel :deep(> section) {
  padding-top: 0;
  padding-bottom: 0;
}

@media (max-width: 768px) {
  .explore-tab {
    min-height: 40px;
  }
}
</style>
