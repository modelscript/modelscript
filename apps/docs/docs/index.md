---
layout: home
markdownStyles: false
title: ModelScript — The Open Computable Digital Thread for Engineering
titleTemplate: false
---

<script setup lang="ts">
import {
  isBenchmarksEnabled,
  isHomeAiAgentEnabled,
  isHomePolyglotSandboxEnabled,
  isHomeSemanticCoordinatorEnabled,
  isHomeTurbineShowcaseEnabled,
  isHomeWorkflowPairsEnabled,
} from "./.vitepress/theme/data/feature-flags";
</script>

<HomeHero />

<HomePolyglotSandbox v-if="isHomePolyglotSandboxEnabled" hero />

<HomeWhatsNew />

<HomeEnterpriseHpcShowcase />

<HpcRoiCalculator />

<HomeStats />

<HomeBenchmarks v-if="isBenchmarksEnabled" />

<HomeFormatStrip />

<HomeIndustries />

<HomeWorkflowPairs v-if="isHomeWorkflowPairsEnabled" />

<HomeSemanticCoordinator v-if="isHomeSemanticCoordinatorEnabled" />

<HomeTurbineShowcase v-if="isHomeTurbineShowcaseEnabled" />

<HomeThread />

<HomeAiAgent v-if="isHomeAiAgentEnabled" />

<HomeCapabilities />

<HomeSurfaces />

<HomeVsCode />

<HomeCta />
