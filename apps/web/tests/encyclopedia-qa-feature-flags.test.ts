// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_FRONTEND_FLAGS } from "../src/FeatureFlagContext.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Encyclopedia & Q&A Feature Flag Gating", () => {
  it("verifies encyclopedia and qa_portal flags are disabled by default in DEFAULT_FRONTEND_FLAGS", () => {
    assert.strictEqual(DEFAULT_FRONTEND_FLAGS.encyclopedia, false, "encyclopedia must be false by default");
    assert.strictEqual(DEFAULT_FRONTEND_FLAGS.qa_portal, false, "qa_portal must be false by default");
  });

  it("verifies Sidebar.tsx conditionally renders Encyclopedia and Q&A links", () => {
    const sidebarPath = path.resolve(__dirname, "../src/components/Sidebar.tsx");
    const content = fs.readFileSync(sidebarPath, "utf-8");

    assert.ok(
      content.includes('const hasEncyclopedia = useFeatureFlag("encyclopedia");'),
      "Sidebar.tsx must check hasEncyclopedia using encyclopedia feature flag",
    );
    assert.ok(
      content.includes('const hasQa = useFeatureFlag("qa_portal");'),
      "Sidebar.tsx must check hasQa using qa_portal feature flag",
    );
    assert.ok(
      content.includes("if (hasEncyclopedia)") &&
        content.includes('registryLinks.push({ to: "/wiki", icon: BookIcon, label: "Encyclopedia" });'),
      "Sidebar.tsx must only push /wiki when hasEncyclopedia is true",
    );
    assert.ok(
      content.includes("if (hasQa)") &&
        content.includes('registryLinks.push({ to: "/qa", icon: CommentDiscussionIcon, label: "Q&A" });'),
      "Sidebar.tsx must only push /qa when hasQa is true",
    );
  });

  it("verifies App.tsx routes /wiki and /qa conditionally", () => {
    const appPath = path.resolve(__dirname, "../src/App.tsx");
    const content = fs.readFileSync(appPath, "utf-8");

    assert.ok(
      content.includes('const hasEncyclopedia = useFeatureFlag("encyclopedia");'),
      "App.tsx must evaluate encyclopedia flag",
    );
    assert.ok(content.includes('const hasQa = useFeatureFlag("qa_portal");'), "App.tsx must evaluate qa_portal flag");
    assert.ok(
      content.includes('path="/wiki"') &&
        content.includes('path="/wiki/:domain/:slug"') &&
        content.includes("hasEncyclopedia ? <WikiArticlePage /> : <Navigate to={fallbackPath} replace />"),
      "App.tsx must gate /wiki routes behind hasEncyclopedia",
    );
    assert.ok(
      content.includes('path="/qa"') &&
        content.includes('path="/qa/:id"') &&
        content.includes("hasQa ? <QaPortalPage /> : <Navigate to={fallbackPath} replace />") &&
        content.includes("hasQa ? <QaThreadPage /> : <Navigate to={fallbackPath} replace />"),
      "App.tsx must gate /qa routes behind hasQa",
    );
  });

  it("verifies CommandPalette.tsx gates Encyclopedia and Q&A navigation and completions", () => {
    const palettePath = path.resolve(__dirname, "../src/components/CommandPalette.tsx");
    const content = fs.readFileSync(palettePath, "utf-8");

    assert.ok(
      content.includes('const hasEncyclopedia = useFeatureFlag("encyclopedia");'),
      "CommandPalette.tsx must evaluate encyclopedia flag",
    );
    assert.ok(
      content.includes('const hasQa = useFeatureFlag("qa_portal");'),
      "CommandPalette.tsx must evaluate qa_portal flag",
    );
    assert.ok(
      content.includes("wikiArticles: hasEncyclopedia ? res.wikiArticles || [] : []") &&
        content.includes("qaThreads: hasQa ? res.qaThreads || [] : []"),
      "CommandPalette.tsx must gate search completions behind hasEncyclopedia and hasQa",
    );
  });

  it("verifies DevFlagsModal.tsx registers metadata for encyclopedia and qa_portal", () => {
    const devFlagsPath = path.resolve(__dirname, "../src/components/DevFlagsModal.tsx");
    const content = fs.readFileSync(devFlagsPath, "utf-8");

    assert.ok(content.includes("encyclopedia: {"), "DevFlagsModal must define encyclopedia metadata");
    assert.ok(content.includes("qa_portal: {"), "DevFlagsModal must define qa_portal metadata");
  });
});
