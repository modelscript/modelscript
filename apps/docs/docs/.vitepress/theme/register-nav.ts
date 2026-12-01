// SPDX-License-Identifier: AGPL-3.0-or-later

import type { App } from "vue";
import DocsMegaMenu from "./components/DocsMegaMenu.vue";
import IndustriesMegaMenu from "./components/IndustriesMegaMenu.vue";
import ModelScriptEditorNavPill from "./components/ModelScriptEditorNavPill.vue";
import MsIcon from "./components/MsIcon.vue";
import PlatformMegaMenu from "./components/PlatformMegaMenu.vue";
import "./navbar.css";

/**
 * Registers the shared global topbar components (mega menus, Editor pill CTA,
 * and icon primitive) used by both `apps/docs` and `apps/blog`.
 */
export function registerSharedNavComponents(app: App): void {
  app.component("MsIcon", MsIcon);
  app.component("IndustriesMegaMenu", IndustriesMegaMenu);
  app.component("PlatformMegaMenu", PlatformMegaMenu);
  app.component("DocsMegaMenu", DocsMegaMenu);
  app.component("ModelScriptEditorNavPill", ModelScriptEditorNavPill);
}
