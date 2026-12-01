// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

describe("Sidebar Navigation Structure & Workbench Placement", () => {
  const sidebarPath = path.resolve(import.meta.dirname, "../src/components/Sidebar.tsx");
  const rightPanelPath = path.resolve(import.meta.dirname, "../src/components/RightPanel.tsx");
  const workbenchCtasPath = path.resolve(
    import.meta.dirname,
    "../src/components/right-panel/components/WorkbenchCtaButtons.tsx",
  );

  const sidebarContent = fs.readFileSync(sidebarPath, "utf-8");
  const rightPanelContent = fs.readFileSync(rightPanelPath, "utf-8");
  const workbenchCtasContent = fs.readFileSync(workbenchCtasPath, "utf-8");

  it("removes Documentation link from left side navigation", () => {
    assert.ok(
      !sidebarContent.includes('label: "Documentation"'),
      "Sidebar.tsx must not contain a Documentation navigation link",
    );
    assert.ok(
      !sidebarContent.includes("docsHref"),
      "Sidebar.tsx must not declare docsHref since documentation is removed from sidebar",
    );
  });

  it("removes Studio and ModelScript buttons from the left sidebar", () => {
    assert.ok(!sidebarContent.includes('label: "Studio"'), "Sidebar.tsx must not include Studio in registryLinks");
    assert.ok(
      !sidebarContent.includes('data-testid="sidebar-studio-button"'),
      "Sidebar.tsx must not render sidebar-studio-button",
    );
    assert.ok(
      !sidebarContent.includes('data-testid="sidebar-guest-studio-button"'),
      "Sidebar.tsx must not render sidebar-guest-studio-button",
    );
    assert.ok(
      !sidebarContent.includes('data-testid="sidebar-modelscript-button"'),
      "Sidebar.tsx must not render sidebar-modelscript-button",
    );
    assert.ok(
      !sidebarContent.includes('data-testid="sidebar-guest-modelscript-button"'),
      "Sidebar.tsx must not render sidebar-guest-modelscript-button",
    );
  });

  it("keeps the Post action button in the left sidebar for signed-in users", () => {
    assert.ok(
      sidebarContent.includes('data-testid="sidebar-post-button"'),
      "Sidebar.tsx must provide data-testid='sidebar-post-button' for the Post action",
    );
    assert.ok(sidebarContent.includes("onClick={onPostClick}"), "Sidebar.tsx Post button must invoke onPostClick");
    assert.ok(sidebarContent.includes("PlusIcon"), "Sidebar.tsx Post button must render PlusIcon");
  });

  it("removes horizontal rule above guest sign in buttons", () => {
    assert.ok(
      sidebarContent.includes("<FooterSection $isGuest={!user}>"),
      "Sidebar.tsx must pass $isGuest={!user} to FooterSection",
    );
    assert.ok(
      sidebarContent.includes('border-top: ${(props) => (props.$isGuest ? "none" : "1px solid var(--color-border)")}'),
      "FooterSection must not render a top border when $isGuest is true",
    );
  });

  it("renders ModelScript Editor and ModelScript Studio hero-styled buttons in the right sidebar below search", () => {
    const searchIdx = rightPanelContent.indexOf("<AiSearchHeader");
    const ctaIdx = rightPanelContent.indexOf("<WorkbenchCtaButtons");
    assert.ok(searchIdx !== -1, "RightPanel.tsx must render AiSearchHeader");
    assert.ok(ctaIdx !== -1, "RightPanel.tsx must render WorkbenchCtaButtons");
    assert.ok(searchIdx < ctaIdx, "WorkbenchCtaButtons must be rendered directly below AiSearchHeader");

    assert.ok(
      workbenchCtasContent.includes('to="/editor"') && workbenchCtasContent.includes("ModelScript Editor"),
      "WorkbenchCtaButtons must render ModelScript Editor button linking to /editor",
    );
    assert.ok(
      workbenchCtasContent.includes('to="/studio"') && workbenchCtasContent.includes("ModelScript Studio"),
      "WorkbenchCtaButtons must render ModelScript Studio button linking to /studio",
    );
    assert.ok(
      workbenchCtasContent.includes("linear-gradient(135deg, var(--ms-brand, #0e7490) 0%, #0284c7 52%, #4f46e5 100%)"),
      "ModelScript Editor button must match the docs hero primary gradient",
    );
  });
});
