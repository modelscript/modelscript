<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import UnifiedModelScriptBlock from "./UnifiedModelScriptBlock.vue";

const props = withDefaults(
  defineProps<{
    code?: string;
    dialect?: string;
    view?: string;
    anchor?: string;
    height?: string;
    title?: string;
    isMultiFile?: boolean;
    artifactId?: string;
    token?: string;
  }>(),
  {
    code: "",
    dialect: "modelica",
    view: "split",
    height: "520px",
    isMultiFile: false,
  },
);

const normalizedView = computed<"split" | "code" | "diagram" | "3d" | "simulation" | "inspector">(() => {
  const v = (props.view || "split").toLowerCase();
  if (v === "code" || v === "code-only") return "code";
  if (v === "3d" || v === "cad" || v === "cad-only") return "3d";
  if (v === "simulation" || v === "plot" || v === "plot-only") return "simulation";
  if (v === "inspector" || v === "studio") return "inspector";
  if (v === "diagram" || v === "diagram-only") return "diagram";
  return "split";
});
</script>

<template>
  <UnifiedModelScriptBlock
    :code="code"
    :dialect="dialect"
    :title="title || 'Interactive ModelScript Model'"
    :permalink-token="token"
    :height="height"
    :initial-view="normalizedView"
    :badge="dialect.toUpperCase()"
    :editor-key="`viewer-${dialect}-${title || ''}`"
  />
</template>
