<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, withBase } from "vitepress";
import { computed, defineAsyncComponent, ref, watch } from "vue";
import languagesData from "../data/languages.generated.json";
import { getSandboxPosterUrls } from "../data/sandbox-posters";
import { useI18n } from "../i18n";
import { loadLanguageExample, type LanguageExampleItem } from "../util/example-loader";
import { buildEditorHref, useWorkbenchUrls } from "../util/network";
import LanguageFileIcon from "./LanguageFileIcon.vue";
import MsIcon from "./MsIcon.vue";

const HomePolyglotSandbox = defineAsyncComponent(() => import("./HomePolyglotSandbox.vue"));

interface GeneratedLangMeta {
  slug: string;
  name: string;
  ext: string;
  role?: string;
  workbenchViews?: {
    diagram: boolean;
    simulation: boolean;
    threeD: boolean;
    inspector?: boolean;
    defaultView: "diagram" | "code" | "simulation" | "3d" | "inspector";
  };
}

const props = withDefaults(
  defineProps<{
    languageSlug: string;
    example?: LanguageExampleItem;
    domainLabel?: string;
    resetKey?: string;
    posterLightUrl?: string;
    posterDarkUrl?: string;
    cardClass?: string;
    compact?: boolean;
    /** Optional poster title override (defaults to the example title) */
    titleOverride?: string;
    /** Optional poster description override (defaults to the example description) */
    descriptionOverride?: string;
    /** Optional poster status pill override */
    pillLabel?: string;
  }>(),
  {
    compact: false,
  },
);

const LANG_BY_SLUG = new Map<string, GeneratedLangMeta>(
  (languagesData as GeneratedLangMeta[]).map((entry) => [entry.slug, entry]),
);

const { editorUrl } = useWorkbenchUrls();
const { t } = useI18n();

const isActivated = ref(false);
const fetchedExample = ref<LanguageExampleItem | undefined>(undefined);

watch(
  () => props.resetKey,
  () => {
    isActivated.value = false;
  },
);

watch(
  [() => props.languageSlug, () => props.example],
  async ([slug, provided], _prev, onCleanup) => {
    if (provided && provided.slug === slug) {
      fetchedExample.value = provided;
      return;
    }
    if (!inBrowser || !slug) {
      fetchedExample.value = undefined;
      return;
    }
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    const loaded = await loadLanguageExample(slug);
    if (!cancelled) {
      fetchedExample.value = loaded;
    }
  },
  { immediate: true },
);

const resolvedExample = computed<LanguageExampleItem | undefined>(() => {
  if (props.example && props.example.slug === props.languageSlug) {
    return props.example;
  }
  if (fetchedExample.value && fetchedExample.value.slug === props.languageSlug) {
    return fetchedExample.value;
  }
  return undefined;
});

const langMeta = computed(() => LANG_BY_SLUG.get(props.languageSlug));

const primaryExt = computed(() => {
  const raw = langMeta.value?.ext || resolvedExample.value?.ext || ".mo";
  return (raw.split(",")[0] ?? ".mo").trim();
});

const displayFilename = computed(
  () => resolvedExample.value?.filename || `example${primaryExt.value}`,
);

const displayTitle = computed(
  () =>
    props.titleOverride ||
    resolvedExample.value?.title ||
    `${langMeta.value?.name ?? props.languageSlug} Verification Editor`,
);

const displayDescription = computed(
  () =>
    props.descriptionOverride ||
    resolvedExample.value?.description ||
    `Parse, lint, inspect diagrams, and verify ${langMeta.value?.name ?? props.languageSlug} models 100% locally in WebAssembly.`,
);

const posterViews = computed(() => {
  const wv = langMeta.value?.workbenchViews;
  return {
    diagram: wv?.diagram ?? true,
    code: true,
    simulation: wv?.simulation ?? false,
    threeD: wv?.threeD ?? false,
    inspector: wv?.inspector ?? false,
    defaultView: wv?.defaultView ?? "diagram",
  };
});

const resolvedPosterLightUrl = computed(
  () => props.posterLightUrl ?? getSandboxPosterUrls(props.languageSlug)?.light,
);
const resolvedPosterDarkUrl = computed(
  () => props.posterDarkUrl ?? getSandboxPosterUrls(props.languageSlug)?.dark,
);
const hasExplicitPoster = computed(() => Boolean(resolvedPosterLightUrl.value && resolvedPosterDarkUrl.value));

const fullEditorHref = computed(() => {
  const ex = resolvedExample.value;
  if (ex?.permalinkToken) {
    return buildEditorHref(editorUrl.value, { hash: `m=${ex.permalinkToken}` });
  }
  if (ex?.code) {
    return buildEditorHref(editorUrl.value, {
      hash: `${encodeURIComponent(props.languageSlug)}=${encodeURIComponent(ex.code)}`,
    });
  }
  return editorUrl.value;
});

function activate(): void {
  isActivated.value = true;
}
</script>

<template>
  <div class="ves-root" :class="[cardClass, { 'is-compact': compact, 'is-active': isActivated }]">
    <slot name="before-stage" />

    <div v-if="!isActivated" class="ves-poster">
      <div class="ves-poster-card">
        <div
          class="ves-poster-media"
          role="button"
          tabindex="0"
          :aria-label="`Launch interactive ${langMeta?.name ?? languageSlug} verification editor`"
          @click="activate"
          @keydown.enter.prevent="activate"
          @keydown.space.prevent="activate"
        >
          <template v-if="hasExplicitPoster">
            <img
              class="ves-poster-img ves-poster-img--light"
              :src="withBase(resolvedPosterLightUrl!)"
              :alt="`${langMeta?.name ?? languageSlug} verification workbench preview`"
              width="1200"
              height="760"
              loading="lazy"
              decoding="async"
            />
            <img
              class="ves-poster-img ves-poster-img--dark"
              :src="withBase(resolvedPosterDarkUrl!)"
              :alt="`${langMeta?.name ?? languageSlug} verification workbench preview`"
              width="1200"
              height="760"
              loading="lazy"
              decoding="async"
            />
          </template>

          <div v-else class="ves-mock-workbench" aria-hidden="true">
            <div class="ves-mock-toolbar">
              <div class="ves-mock-toolbar-left">
                <span class="ves-mock-brand">
                  <img :src="withBase('/ms-logo.png')" alt="" class="ves-mock-logo-light" width="15" height="15" />
                  <img :src="withBase('/ms-logo-on-dark.png')" alt="" class="ves-mock-logo-dark" width="15" height="15" />
                </span>
                <span class="ves-mock-sep" />
                <span class="ves-mock-tab">
                  <LanguageFileIcon :lang="languageSlug" :size="15" />
                  <span class="ves-mock-filename">{{ displayFilename }}</span>
                </span>
              </div>

              <div class="ves-mock-views">
                <span v-if="posterViews.diagram" class="ves-mock-view" :class="{ active: posterViews.defaultView === 'diagram' }">
                  Diagram
                </span>
                <span class="ves-mock-view" :class="{ active: posterViews.defaultView === 'code' }">
                  Code
                </span>
                <span v-if="posterViews.simulation" class="ves-mock-view" :class="{ active: posterViews.defaultView === 'simulation' }">
                  Simulation
                </span>
                <span v-if="posterViews.threeD" class="ves-mock-view" :class="{ active: posterViews.defaultView === '3d' }">
                  3D
                </span>
                <span v-if="posterViews.inspector" class="ves-mock-view" :class="{ active: posterViews.defaultView === 'inspector' }">
                  Inspector
                </span>
              </div>

              <div class="ves-mock-toolbar-right">
                <span class="ves-mock-status">
                  <span class="ves-mock-status-dot" />
                  Verified
                </span>
                <span class="ves-mock-lang-pill">{{ langMeta?.name ?? languageSlug }}</span>
              </div>
            </div>

            <div class="ves-mock-canvas">
              <template v-if="resolvedExample?.svgLight || resolvedExample?.svgDark">
                <div
                  v-if="resolvedExample.svgLight"
                  class="ves-mock-svg ves-mock-svg--light"
                  v-html="resolvedExample.svgLight"
                />
                <div
                  v-if="resolvedExample.svgDark"
                  class="ves-mock-svg ves-mock-svg--dark"
                  v-html="resolvedExample.svgDark"
                />
              </template>
              <div v-else class="ves-mock-skeleton">
                <div class="ves-mock-skeleton-card" />
              </div>
            </div>
          </div>

          <div class="ves-play-overlay" aria-hidden="true">
            <span class="ves-play-pill">
              <MsIcon name="play" :size="14" />
              <span>{{ t("ves.clickToLaunch") }}</span>
            </span>
          </div>
        </div>

        <div class="ves-poster-body">
          <div class="ves-poster-meta">
            <span class="ves-poster-pill">
              <span class="ves-poster-dot" aria-hidden="true" />
              {{ pillLabel || t("ves.defaultPill") }}
            </span>
            <span v-if="domainLabel" class="ves-poster-context">{{ domainLabel }}</span>
            <span v-else-if="langMeta?.name" class="ves-poster-context">{{ langMeta.name }} ({{ primaryExt }})</span>
          </div>

          <h3 class="ves-poster-title">{{ displayTitle }}</h3>
          <p class="ves-poster-text">{{ displayDescription }}</p>

          <div class="ves-poster-actions">
            <button type="button" class="ms-btn ms-btn-brand ves-launch-btn" @click="activate">
              <MsIcon name="play" :size="14" />
              <span>{{ t("ves.launchEditor") }}</span>
            </button>
            <a
              class="ms-btn ms-btn-ghost ves-poster-btn"
              :href="fullEditorHref"
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{{ t("ves.openFullEditor") }}</span>
              <MsIcon name="arrow-up-right" :size="14" />
            </a>
            <slot name="footer-links" />
          </div>
        </div>
      </div>
    </div>

    <HomePolyglotSandbox
      v-else
      :initial-language="languageSlug"
      :initial-example="resolvedExample"
      embedded
    />
  </div>
</template>

<style scoped>
.ves-root {
  margin: 18px 0 28px;
}

.ves-poster-card {
  overflow: hidden;
  border-radius: 16px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background: var(--vp-c-bg-soft);
  box-shadow: 0 18px 40px -24px rgba(2, 6, 23, 0.35);
}

.ves-poster-media {
  position: relative;
  aspect-ratio: 16 / 9;
  max-height: 460px;
  width: 100%;
  overflow: hidden;
  border-bottom: 1px solid var(--ms-border, var(--vp-c-divider));
  background: var(--vp-c-bg-alt);
  cursor: pointer;
  outline: none;
}

.ves-root.is-compact .ves-poster-media {
  max-height: 400px;
}

.ves-poster-media:focus-visible {
  box-shadow: inset 0 0 0 2px var(--ms-focus-border);
}

.ves-poster-media::after {
  content: "";
  position: absolute;
  inset: auto 0 0 0;
  height: 24%;
  background: linear-gradient(transparent, color-mix(in srgb, var(--vp-c-bg-soft) 80%, transparent));
  pointer-events: none;
}

.ves-poster-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top left;
  transition: transform 0.28s ease;
}

.ves-poster-media:hover .ves-poster-img {
  transform: scale(1.012);
}

.ves-poster-img--dark {
  display: none;
}

/* ── Synthesized language-specific workbench preview ── */
.ves-mock-workbench {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: var(--vp-c-bg);
}

.ves-mock-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  font-size: 12px;
  flex-shrink: 0;
}

.ves-mock-toolbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.ves-mock-brand {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.ves-mock-logo-dark {
  display: none;
}

.ves-mock-sep {
  width: 1px;
  height: 14px;
  background: var(--vp-c-divider);
  flex-shrink: 0;
}

.ves-mock-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 500;
  min-width: 0;
}

.ves-mock-filename {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 210px;
}

.ves-mock-views {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 2px;
  border-radius: 7px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.ves-mock-view {
  padding: 2px 8px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 500;
  color: var(--vp-c-text-2);
}

.ves-mock-view.active {
  background: color-mix(in srgb, var(--vp-c-brand-1) 14%, transparent);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.ves-mock-toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.ves-mock-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(16, 185, 129, 0.3);
  background: rgba(16, 185, 129, 0.1);
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.ves-mock-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #10b981;
}

.ves-mock-lang-pill {
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}

.ves-mock-canvas {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px 24px;
  background-image:
    linear-gradient(var(--ms-grid-sub, rgba(148, 163, 184, 0.12)) 1px, transparent 1px),
    linear-gradient(90deg, var(--ms-grid-sub, rgba(148, 163, 184, 0.12)) 1px, transparent 1px);
  background-size: 16px 16px;
  overflow: hidden;
}

.ves-mock-svg {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.28s ease;
}

.ves-poster-media:hover .ves-mock-svg {
  transform: scale(1.012);
}

.ves-mock-svg :deep(svg) {
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: auto;
  display: block;
  border-radius: 8px;
}

.ves-mock-svg--dark {
  display: none;
}

.ves-mock-skeleton {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.ves-mock-skeleton-card {
  width: 62%;
  height: 64%;
  border-radius: 12px;
  border: 1px solid var(--vp-c-divider);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 75%, transparent);
}

/* ── Floating launch pill ── */
.ves-play-overlay {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.04);
  transition: background 0.2s ease;
  pointer-events: none;
}

.ves-poster-media:hover .ves-play-overlay,
.ves-poster-media:focus-visible .ves-play-overlay {
  background: rgba(15, 23, 42, 0.12);
}

.ves-play-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 16px;
  border-radius: 999px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background: color-mix(in srgb, var(--vp-c-bg) 92%, transparent);
  backdrop-filter: blur(8px);
  box-shadow: 0 10px 28px -8px rgba(2, 6, 23, 0.35);
  font-size: 13px;
  font-weight: 600;
  color: var(--vp-c-text-1);
  transition: transform 0.2s ease, border-color 0.2s ease;
}

.ves-poster-media:hover .ves-play-pill,
.ves-poster-media:focus-visible .ves-play-pill {
  transform: translateY(-2px) scale(1.02);
  border-color: var(--ms-focus-border);
}

/* ── Poster footer body ── */
.ves-poster-body {
  padding: 18px 22px 22px;
}

.ves-poster-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ves-poster-pill {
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

.ves-poster-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.2);
}

.ves-poster-context {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}

.ves-poster-title {
  margin: 12px 0 6px;
  font-size: 1.2rem;
  font-weight: 700;
  line-height: 1.28;
  letter-spacing: -0.015em;
  color: var(--vp-c-text-1);
}

.ves-poster-text {
  margin: 0;
  font-size: 0.93rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}

.ves-poster-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 16px;
}

.ves-launch-btn,
.ves-poster-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 40px;
  text-decoration: none;
}

@media (max-width: 760px) {
  .ves-mock-views,
  .ves-mock-lang-pill {
    display: none;
  }

  .ves-poster-media {
    aspect-ratio: 4 / 3;
  }
}
</style>

<style>
html.dark .ves-poster-media .ves-poster-img--light,
html.dark .ves-mock-svg--light,
html.dark .ves-mock-logo-light {
  display: none;
}

html.dark .ves-poster-media .ves-poster-img--dark,
html.dark .ves-mock-svg--dark,
html.dark .ves-mock-logo-dark {
  display: flex;
}

html.dark .ves-poster-media .ves-poster-img--dark,
html.dark .ves-mock-logo-dark {
  display: block;
}
</style>
