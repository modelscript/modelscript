// SPDX-License-Identifier: AGPL-3.0-or-later

import "@fontsource/caveat/500.css";
import "@fontsource/caveat/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/jetbrains-mono/700.css";
import "@modelscript/design-tokens/components.css";
import "@modelscript/design-tokens/tokens.css";
import "katex/dist/katex.min.css";
import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme";
import { defineAsyncComponent } from "vue";
import BlogIndex from "./components/BlogIndex.vue";
import BlogLiveEditor from "./components/BlogLiveEditor.vue";
import HomeHero from "./components/HomeHero.vue";
import IndustriesIndex from "./components/IndustriesIndex.vue";
import IndustryPage from "./components/IndustryPage.vue";
import { initI18n } from "./i18n";
import Layout from "./Layout.vue";
import { registerSharedNavComponents } from "./register-nav";
import "./style.css";

if (typeof window !== "undefined") {
  initI18n();
}

// Suppress upstream THREE.Clock deprecation warning from @react-three/fiber without eagerly importing three.js
if (typeof window !== "undefined") {
  const win = window as unknown as { __threeClockWarningFilterInstalled__?: boolean };
  if (!win.__threeClockWarningFilterInstalled__) {
    win.__threeClockWarningFilterInstalled__ = true;
    const originalWarn = console.warn.bind(console);
    console.warn = (...args: unknown[]) => {
      if (
        typeof args[0] === "string" &&
        (args[0].includes("THREE.Clock: This module has been deprecated") ||
          args[0].includes("Clock: This module has been deprecated"))
      ) {
        return;
      }
      originalWarn(...args);
    };
  }
}

export default {
  extends: DefaultTheme,
  Layout,
  enhanceApp({ app }) {
    // Eagerly register lightweight global navbar / icon primitives
    registerSharedNavComponents(app);
    app.component("HomeHero", HomeHero);

    // Lazy-load page-specific and below-the-fold components so initial JS bundle stays lean
    app.component(
      "CliCommand",
      defineAsyncComponent(() => import("./components/CliCommand.vue")),
    );
    app.component(
      "LintRules",
      defineAsyncComponent(() => import("./components/LintRules.vue")),
    );
    app.component(
      "CapabilityMatrix",
      defineAsyncComponent(() => import("./components/CapabilityMatrix.vue")),
    );
    app.component(
      "LanguageExample",
      defineAsyncComponent(() => import("./components/LanguageExample.vue")),
    );
    app.component("BlogLiveEditor", BlogLiveEditor);
    app.component(
      "BlogRobotZonotope",
      defineAsyncComponent(() => import("./components/BlogRobotZonotope.vue")),
    );
    app.component(
      "BlogBltMatrix",
      defineAsyncComponent(() => import("./components/BlogBltMatrix.vue")),
    );
    app.component(
      "BlogDigitalThreadDiagram",
      defineAsyncComponent(() => import("./components/BlogDigitalThreadDiagram.vue")),
    );
    app.component(
      "BlogRlvrRollout",
      defineAsyncComponent(() => import("./components/BlogRlvrRollout.vue")),
    );
    app.component(
      "BlogSyriaGridParity",
      defineAsyncComponent(() => import("./components/BlogSyriaGridParity.vue")),
    );
    app.component(
      "BlogSyriaOmcParity",
      defineAsyncComponent(() => import("./components/BlogSyriaOmcParity.vue")),
    );
    app.component(
      "MsArchDiagram",
      defineAsyncComponent(() => import("./components/MsArchDiagram.vue")),
    );
    app.component(
      "BlogScalabilityChart",
      defineAsyncComponent(() => import("./components/BlogScalabilityChart.vue")),
    );
    app.component(
      "BlogCompatibilityMatrix",
      defineAsyncComponent(() => import("./components/BlogCompatibilityMatrix.vue")),
    );
    if (__FEATURE_FLAG_BENCHMARKS__) {
      app.component(
        "LanguageBenchmarks",
        defineAsyncComponent(() => import("./components/LanguageBenchmarks.vue")),
      );
    }
    app.component(
      "HomeSandboxStage",
      defineAsyncComponent(() => import("./components/HomeSandboxStage.vue")),
    );
    app.component(
      "HomeExplore",
      defineAsyncComponent(() => import("./components/HomeExplore.vue")),
    );
    app.component(
      "HomeEnterpriseTeaser",
      defineAsyncComponent(() => import("./components/HomeEnterpriseTeaser.vue")),
    );
    if (__FEATURE_FLAG_ENTERPRISE__) {
      app.component(
        "EnterpriseHero",
        defineAsyncComponent(() => import("./components/EnterpriseHero.vue")),
      );
      app.component(
        "HomeEnterpriseHpcShowcase",
        defineAsyncComponent(() => import("./components/HomeEnterpriseHpcShowcase.vue")),
      );
      app.component(
        "HpcRoiCalculator",
        defineAsyncComponent(() => import("./components/HpcRoiCalculator.vue")),
      );
    }
    app.component(
      "HomeStats",
      defineAsyncComponent(() => import("./components/HomeStats.vue")),
    );
    app.component(
      "HomePhysicalAi",
      defineAsyncComponent(() => import("./components/HomePhysicalAi.vue")),
    );
    if (__FEATURE_FLAG_BENCHMARKS__) {
      app.component(
        "HomeBenchmarks",
        defineAsyncComponent(() => import("./components/HomeBenchmarks.vue")),
      );
    }
    app.component(
      "HomeFormatStrip",
      defineAsyncComponent(() => import("./components/HomeFormatStrip.vue")),
    );
    app.component(
      "HomeIndustries",
      defineAsyncComponent(() => import("./components/HomeIndustries.vue")),
    );
    if (__FEATURE_FLAG_HOME_WORKFLOW_PAIRS__) {
      app.component(
        "HomeWorkflowPairs",
        defineAsyncComponent(() => import("./components/HomeWorkflowPairs.vue")),
      );
    }
    if (__FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR__) {
      app.component(
        "HomeSemanticCoordinator",
        defineAsyncComponent(() => import("./components/HomeSemanticCoordinator.vue")),
      );
    }
    if (__FEATURE_FLAG_HOME_POLYGLOT_SANDBOX__) {
      app.component(
        "HomePolyglotSandbox",
        defineAsyncComponent(() => import("./components/HomePolyglotSandbox.vue")),
      );
    }
    if (__FEATURE_FLAG_HOME_TURBINE_SHOWCASE__) {
      app.component(
        "HomeTurbineShowcase",
        defineAsyncComponent(() => import("./components/HomeTurbineShowcase.vue")),
      );
    }
    if (__FEATURE_FLAG_HOME_THREAD__) {
      app.component(
        "HomeThread",
        defineAsyncComponent(() => import("./components/HomeThread.vue")),
      );
    }
    if (__FEATURE_FLAG_HOME_AI_AGENT__) {
      app.component(
        "HomeAiAgent",
        defineAsyncComponent(() => import("./components/HomeAiAgent.vue")),
      );
    }
    app.component(
      "HomeCapabilities",
      defineAsyncComponent(() => import("./components/HomeCapabilities.vue")),
    );
    app.component(
      "HomeSurfaces",
      defineAsyncComponent(() => import("./components/HomeSurfaces.vue")),
    );
    if (__FEATURE_FLAG_HOME_EDITOR_INSTALL__) {
      app.component(
        "HomeVsCode",
        defineAsyncComponent(() => import("./components/HomeVsCode.vue")),
      );
    }
    app.component(
      "HomeCta",
      defineAsyncComponent(() => import("./components/HomeCta.vue")),
    );
    app.component("IndustriesIndex", IndustriesIndex);
    app.component("IndustryPage", IndustryPage);
    if (__FEATURE_FLAG_PRICING__) {
      app.component(
        "PricingPlans",
        defineAsyncComponent(() => import("./components/PricingPlans.vue")),
      );
    }
    app.component(
      "LanguageExplorer",
      defineAsyncComponent(() => import("./components/LanguageExplorer.vue")),
    );
    app.component(
      "MermaidBlock",
      defineAsyncComponent(() => import("./components/MermaidBlock.vue")),
    );
    app.component(
      "ModelScriptViewer",
      defineAsyncComponent(() => import("./components/ModelScriptViewer.vue")),
    );
    app.component(
      "WaitlistCapture",
      defineAsyncComponent(() => import("./components/WaitlistCapture.vue")),
    );
    app.component("BlogIndex", BlogIndex);
    app.component(
      "ModelScriptArtifact",
      defineAsyncComponent(() => import("./components/ModelScriptArtifact.vue")),
    );
  },
} satisfies Theme;
