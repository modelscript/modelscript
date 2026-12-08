---
layout: home
markdownStyles: false
title: "ModelScript — democratizing digital engineering and trustworthy Physical AI"
titleTemplate: false
description: Democratizing digital engineering and trustworthy Physical AI — from requirements to hardware. Open-source, clean-room WebAssembly toolchain, {{metrics.theoryOracles}}-oracle formal verifier, and RLVR + dataset engine across {{metrics.engineeringLanguages}} engineering formats — in your browser, CLI, RL training cluster, or air-gapped sovereign enclave.
ogAlt: "ModelScript — democratizing digital engineering and trustworthy Physical AI"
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

<HomePhysicalAi />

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

<HomeCta />
