// SPDX-License-Identifier: AGPL-3.0-or-later

import "@modelscript/design-tokens/components.css";
import "@modelscript/design-tokens/tokens.css";
import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme";
import BlogIndex from "./components/BlogIndex.vue";
import ModelScriptArtifact from "./components/ModelScriptArtifact.vue";
import Layout from "./Layout.vue";
import "./style.css";

export default {
  extends: DefaultTheme,
  Layout,
  enhanceApp({ app }) {
    app.component("BlogIndex", BlogIndex);
    app.component("ModelScriptArtifact", ModelScriptArtifact);
  },
} satisfies Theme;
