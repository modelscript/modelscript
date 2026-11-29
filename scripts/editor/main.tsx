// SPDX-License-Identifier: AGPL-3.0-or-later

import "@modelscript/design-tokens/components.css";
import "@modelscript/design-tokens/tokens.css";
import React from "react";
import { createRoot } from "react-dom/client";
import "../../apps/web/src/index.css";
import { EditorApp } from "./editor-app.js";
import "./editor-styles.css";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <EditorApp />
    </React.StrictMode>,
  );
}
