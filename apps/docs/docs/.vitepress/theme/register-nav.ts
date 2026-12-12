// SPDX-License-Identifier: AGPL-3.0-or-later

import type { App } from "vue";
import DocsMegaMenu from "./components/DocsMegaMenu.vue";
import IndustriesMegaMenu from "./components/IndustriesMegaMenu.vue";
import LocaleSwitcher from "./components/LocaleSwitcher.vue";
import ModelScriptEditorNavPill from "./components/ModelScriptEditorNavPill.vue";
import MsIcon from "./components/MsIcon.vue";
import PlatformMegaMenu from "./components/PlatformMegaMenu.vue";
import "./navbar.css";

/**
 * Registers the global topbar components (mega menus, Editor pill CTA,
 * locale switcher, and icon primitive).
 */
export function registerSharedNavComponents(app: App): void {
  app.component("MsIcon", MsIcon);
  app.component("IndustriesMegaMenu", IndustriesMegaMenu);
  app.component("PlatformMegaMenu", PlatformMegaMenu);
  app.component("DocsMegaMenu", DocsMegaMenu);
  app.component("LocaleSwitcher", LocaleSwitcher);
  app.component("ModelScriptEditorNavPill", ModelScriptEditorNavPill);
}
