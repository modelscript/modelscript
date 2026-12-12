<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser } from "vitepress";
import { computed, ref, watch } from "vue";
import { useI18n } from "../i18n";
import { loadLanguageExample, type LanguageExampleItem } from "../util/example-loader";
import VerificationEditorStage from "./VerificationEditorStage.vue";

const { t } = useI18n();

export interface BlogLiveEditorFile {
  filename: string;
  code: string;
  /** Optional language slug override for companion files (defaults to `props.lang`). */
  langSlug?: string;
  /** Alias for `langSlug` for ergonomic Markdown usage. */
  lang?: string;
}

/**
 * Click-to-activate live editor for blog posts.
 *
 * Renders a static light/dark poster thumbnail until the reader clicks, then mounts the same
 * in-page polyglot WASM workbench used on the landing page (`HomePolyglotSandbox`) with either
 * co-located `:files` passed by the post or the language's flagship example. Nothing heavy
 * (WASM, LSP worker, Monaco, three.js) loads before the click.
 */
const props = withDefaults(
  defineProps<{
    /** Language slug whose flagship example to load (e.g. `modelica`, `psse`). */
    lang: string;
    /** Optional co-located files; `files[0]` is primary and `files.slice(1)` are companion files. */
    files?: BlogLiveEditorFile[];
    /** Light-theme poster thumbnail (public path). */
    posterLight?: string;
    /** Dark-theme poster thumbnail (public path). */
    posterDark?: string;
    /** Poster card title. */
    title?: string;
    /** Poster card description. */
    description?: string;
    /** Small context chip next to the status pill (e.g. "Modelica · MultiBody"). */
    domain?: string;
    /** Figure label (e.g. "Figure 1"). */
    figure?: string;
    /** Caption beneath the figure. */
    caption?: string;
    /** Guided "Try this" prompt shown above the editor. */
    hint?: string;
  }>(),
  {},
);

function extractExtension(filename: string): string {
  const dotIdx = filename.lastIndexOf(".");
  return dotIdx > 0 ? filename.slice(dotIdx) : "";
}

const fallbackExample = ref<LanguageExampleItem | undefined>(undefined);

watch(
  () => props.lang,
  async (slug) => {
    if (!inBrowser || !slug) return;
    fallbackExample.value = await loadLanguageExample(slug).catch(() => undefined);
  },
  { immediate: true },
);

const inlineExample = computed<LanguageExampleItem | undefined>(() => {
  if (!props.files || props.files.length === 0) return undefined;
  const primary = props.files[0]!;
  return {
    slug: props.lang,
    name: props.lang,
    ext: extractExtension(primary.filename),
    filename: primary.filename,
    title: props.title ?? primary.filename,
    description: props.description ?? "",
    viewLabel: props.domain ?? primary.filename,
    code: primary.code,
    lineCount: primary.code.split("\n").length,
    permalinkToken: "",
    svgDark: fallbackExample.value?.svgDark ?? "",
    svgLight: fallbackExample.value?.svgLight ?? "",
    companionFiles: props.files.slice(1).map((f) => ({
      filename: f.filename,
      langSlug: f.langSlug ?? f.lang ?? props.lang,
      code: f.code,
    })),
  };
});
</script>

<template>
  <figure class="ms-blog-live-figure">
    <div v-if="hint" class="ms-blog-live-hint">
      <span class="ms-blog-live-hint-label">Try this</span>
      <span class="ms-blog-live-hint-text">{{ hint }}</span>
    </div>

    <VerificationEditorStage
      :language-slug="lang"
      :example="inlineExample"
      :poster-light-url="posterLight"
      :poster-dark-url="posterDark"
      :title-override="title"
      :description-override="description"
      :domain-label="domain"
      :pill-label="t('blog.liveEditorPill')"
      card-class="ms-blog-live-card"
    />

    <figcaption v-if="caption || figure" class="ms-blog-live-caption">
      <strong v-if="figure">{{ figure }}:</strong>
      {{ caption }}
    </figcaption>
  </figure>
</template>

<style scoped>
.ms-blog-live-figure {
  margin: 32px 0;
}

.ms-blog-live-hint {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 10px;
  padding: 9px 14px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 28%, var(--vp-c-divider));
  background: color-mix(in srgb, var(--vp-c-brand-soft) 55%, var(--vp-c-bg-soft));
  font-size: 13.5px;
  line-height: 1.5;
}

.ms-blog-live-hint-label {
  flex-shrink: 0;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-blog-live-hint-text {
  color: var(--vp-c-text-1);
}

.ms-blog-live-figure :deep(.ves-root) {
  margin: 0;
}

.ms-blog-live-caption {
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
  text-align: center;
}
</style>
