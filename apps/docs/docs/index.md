---
layout: home
markdownStyles: false
title: ModelScript — One Toolchain for Every Engineering Model
titleTemplate: false
description: Open-source, web-native toolchain that parses, lints, simulates, and formally verifies {{metrics.languages}} engineering formats — Modelica, SysML v2, STEP, SPICE and more — in your browser, CLI, VS Code, or an air-gapped cluster.
---

<script setup lang="ts">
import {
  isBenchmarksEnabled,
  isHomeAiAgentEnabled,
  isHomePolyglotSandboxEnabled,
  isHomeSemanticCoordinatorEnabled,
  isHomeThreadEnabled,
  isHomeTurbineShowcaseEnabled,
  isHomeWorkflowPairsEnabled,
} from "./.vitepress/theme/data/feature-flags";
</script>

<!-- 1. What it is: one promise, one primary action, live product as the hero image -->

<HomeHero />

<HomeSandboxStage v-if="isHomePolyglotSandboxEnabled" />

<!-- 2. Proof -->

<HomeStats />

<HomeBenchmarks v-if="isBenchmarksEnabled" />

<!-- 3. How it works -->

<HomeThread v-if="isHomeThreadEnabled" />

<HomeWorkflowPairs v-if="isHomeWorkflowPairsEnabled" />

<HomeSemanticCoordinator v-if="isHomeSemanticCoordinatorEnabled" />

<HomeTurbineShowcase v-if="isHomeTurbineShowcaseEnabled" />

<HomeAiAgent v-if="isHomeAiAgentEnabled" />

<!-- 4. Does it support my world? -->

<HomeExplore />

<!-- 5. Where it runs -->

<HomeSurfaces />

<!-- 6. Enterprise & regulated teams (full showcase + ROI estimator live on /enterprise) -->

<HomeEnterpriseTeaser />

<!-- 7. Under the hood (for compiler and numerics experts) -->

<HomeCapabilities />

<!-- 8. Act -->

<HomeCta :show-start-panel="false" />
