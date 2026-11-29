<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { LANGUAGE_BADGE_DATA } from "@modelscript/editor/workbench/util/language-badge-data";
import { computed } from "vue";

const props = withDefaults(
  defineProps<{
    lang: string;
    ext?: string;
    size?: number;
  }>(),
  {
    ext: undefined,
    size: 18,
  },
);

function fontSizeForExt(ext: string): number {
  const len = ext.length;
  if (len <= 1) return 7.5;
  if (len === 2) return 6.8;
  if (len === 3) return 5.4;
  if (len === 4) return 4.4;
  return 3.7;
}

const badge = computed(() => {
  const slug = props.lang.trim().toLowerCase();
  const entry = LANGUAGE_BADGE_DATA[slug];
  if (entry) return entry;

  let fallbackExt = "FILE";
  if (props.ext) {
    const first = props.ext.split(",")[0]?.trim() ?? "";
    const cleaned = first.replace(/^\.+/, "").replace(/[^a-z0-9]/gi, "").toUpperCase();
    if (cleaned.length >= 1 && cleaned.length <= 5) {
      fallbackExt = cleaned;
    }
  }
  return {
    ext: fallbackExt,
    light: "#64748B",
    dark: "#94A3B8",
  };
});

const fontSize = computed(() => fontSizeForExt(badge.value.ext));
</script>

<template>
  <span
    class="ms-lang-file-icon"
    :data-language-icon="lang"
    :data-language-ext="badge.ext"
    :style="{
      width: `${size}px`,
      height: `${size}px`,
      minWidth: `${size}px`,
      minHeight: `${size}px`,
    }"
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      :width="size"
      :height="size"
      fill="none"
      aria-hidden="true"
    >
      <rect x="0.75" y="2.25" width="14.5" height="11.5" rx="2.5" :fill="badge.light" />
      <text
        x="8"
        y="8.2"
        text-anchor="middle"
        dominant-baseline="central"
        font-family="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
        font-weight="700"
        :font-size="fontSize"
        fill="#ffffff"
      >
        {{ badge.ext }}
      </text>
    </svg>
  </span>
</template>

<style scoped>
.ms-lang-file-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  line-height: 0;
}
</style>
