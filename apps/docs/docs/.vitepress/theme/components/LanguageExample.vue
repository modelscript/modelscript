<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useData } from "vitepress";
import { computed, ref, watch } from "vue";
import { loadLanguageExample, type LanguageExampleItem } from "../util/example-loader";
import DocsWorkbenchBlock from "./DocsWorkbenchBlock.vue";

const props = defineProps<{
  slug?: string;
}>();

const { page } = useData();

const currentSlug = computed<string>(() => {
  if (props.slug) return props.slug;
  const rel = page.value.relativePath ?? "";
  if (!rel.startsWith("languages/")) return "";
  const base = rel.replace(/^languages\//, "").replace(/\.md$/, "");
  return base === "overview" ? "" : base;
});

const example = ref<LanguageExampleItem | undefined>(undefined);

watch(
  currentSlug,
  async (slug, _prev, onCleanup) => {
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    if (!slug) {
      example.value = undefined;
      return;
    }
    const loaded = await loadLanguageExample(slug);
    if (!cancelled) {
      example.value = loaded;
    }
  },
  { immediate: true },
);
</script>

<template>
  <DocsWorkbenchBlock
    v-if="example"
    :code="example.code"
    :dialect="example.slug"
    :filename="example.filename"
    :title="example.title"
    :description="example.description"
    :highlighted-lines="example.highlightedLines"
    :permalink-token="example.permalinkToken"
    :preview-svg-dark="example.svgDark"
    :preview-svg-light="example.svgLight"
    :preview-view-label="example.viewLabel"
    :companion-files="example.companionFiles"
    :editor-key="`lang-ex-${example.slug}`"
    badge="Live Example"
    height="560px"
    initial-view="split"
    card-class="lang-example-card"
  />
</template>
