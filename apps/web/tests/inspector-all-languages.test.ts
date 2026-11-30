// SPDX-License-Identifier: AGPL-3.0-or-later

import { discoverWorkspaceLanguages } from "@modelscript/ide-packager";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getLanguageInfo } from "../../../packages/editor/src/workbench/constants.js";
import { PolyglotDomainPanel } from "../../../packages/editor/src/workbench/panels/PolyglotDomainPanel.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const languagesDir = path.resolve(repoRoot, "languages");

describe("Inspector Discovery Guard & All-Languages Render Smoke", () => {
  it("discovers at least 58 editor/modelscript UI panels from workspace languages", async () => {
    const discovered = await discoverWorkspaceLanguages(languagesDir);
    const editorPanels = discovered.ui.panels.filter(
      (panel) => panel.targets.includes("editor") || panel.targets.includes("modelscript"),
    );
    assert.ok(
      editorPanels.length >= 58,
      `Expected at least 58 discovered panels targeting "editor" or "modelscript", got ${editorPanels.length}`,
    );
  });

  it("renders PolyglotDomainPanel without throwing for every language package in languages/*", () => {
    const languageIds = fs
      .readdirSync(languagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(languagesDir, entry.name, "package.json")))
      .map((entry) => entry.name)
      .sort();

    assert.ok(
      languageIds.length >= 170,
      `Expected at least 170 language packages in languages/*, found ${languageIds.length}`,
    );

    for (const langId of languageIds) {
      const info = getLanguageInfo(langId);
      const rawDefault = info?.id === langId ? info.defaultCode : "";
      const code = rawDefault && rawDefault.trim().length > 0 ? rawDefault : `// ${langId} sample\n`;

      let html = "";
      assert.doesNotThrow(() => {
        html = renderToStaticMarkup(
          React.createElement(PolyglotDomainPanel, {
            dialect: langId,
            code,
            colorMode: "dark",
            isVisible: true,
          }),
        );
      }, `PolyglotDomainPanel threw while rendering dialect "${langId}"`);

      assert.ok(html.length > 0, `Expected non-empty HTML output for dialect "${langId}"`);
    }
  });
});
