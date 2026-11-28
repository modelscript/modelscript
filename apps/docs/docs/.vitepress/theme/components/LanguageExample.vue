<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useData } from "vitepress";
import { computed } from "vue";
import UnifiedModelScriptBlock from "./UnifiedModelScriptBlock.vue";

const props = defineProps<{
  slug?: string;
}>();

const { page, frontmatter } = useData();

interface LanguageExampleItem {
  slug: string;
  name: string;
  ext: string;
  filename: string;
  title: string;
  description: string;
  viewLabel: string;
  code: string;
  lineCount: number;
  highlightedLines?: string[];
  permalinkToken: string;
  svgDark: string;
  svgLight: string;
}

const currentSlug = computed<string>(() => {
  if (props.slug) return props.slug;
  const rel = page.value.relativePath ?? "";
  if (!rel.startsWith("languages/")) return "";
  const base = rel.replace(/^languages\//, "").replace(/\.md$/, "");
  return base === "overview" ? "" : base;
});

const example = computed<LanguageExampleItem | undefined>(() => {
  if (!currentSlug.value) return undefined;
  const injected = (frontmatter.value as { _example?: LanguageExampleItem })?._example;
  if (injected && injected.slug === currentSlug.value) return injected;
  return undefined;
});
</script>

<template>
  <UnifiedModelScriptBlock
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
    :editor-key="`lang-ex-${example.slug}`"
    badge="Live Example"
    height="560px"
    initial-view="split"
    card-class="lang-example-card"
  />
</template>
