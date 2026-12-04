<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useData } from "vitepress";
import { computed, ref, watch } from "vue";
import languagesData from "../data/languages.generated.json";
import { loadLanguageExample, type LanguageExampleItem } from "../util/example-loader";
import VerificationEditorStage from "./VerificationEditorStage.vue";

const props = defineProps<{
  slug?: string;
}>();

const { page } = useData();

const KNOWN_LANGUAGE_SLUGS = new Set<string>(
  (languagesData as Array<{ slug: string }>).map((entry) => entry.slug),
);

const currentSlug = computed<string>(() => {
  const candidate = (() => {
    if (props.slug) return props.slug;
    const rel = page.value.relativePath ?? "";
    if (!rel.startsWith("languages/")) return "";
    return rel.replace(/^languages\//, "").replace(/\.md$/, "");
  })();
  return KNOWN_LANGUAGE_SLUGS.has(candidate) ? candidate : "";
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
  <VerificationEditorStage
    v-if="currentSlug"
    :language-slug="currentSlug"
    :example="example"
    :reset-key="currentSlug"
    card-class="lang-example-card"
    compact
  />
</template>
