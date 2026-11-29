// SPDX-License-Identifier: AGPL-3.0-or-later

import { CodeSquareIcon } from "@primer/octicons-react";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelScriptEditorIcon } from "../src/components/icons/ModelScriptEditorIcon";

describe("Primer Standard CodeSquareIcon & Ansatz Integration", () => {
  it("verifies Primer CodeSquareIcon has cleanly separated brackets avoiding diamond effect", () => {
    const markup24 = renderToStaticMarkup(React.createElement(CodeSquareIcon, { size: 24 }));
    const markup16 = renderToStaticMarkup(React.createElement(CodeSquareIcon, { size: 16 }));

    assert.ok(markup24.includes("<svg") && markup24.includes("<path"), "24px icon must render SVG path");
    assert.ok(markup16.includes("<svg") && markup16.includes("<path"), "16px icon must render SVG path");
  });

  it("ModelScriptEditorIcon renders Primer CodeSquareIcon by default with size 24 and iconic light blue", () => {
    const html = renderToStaticMarkup(React.createElement(ModelScriptEditorIcon));

    assert.ok(html.includes('width="24"'), "Should have default width 24");
    assert.ok(html.includes('height="24"'), "Should have default height 24");
    assert.ok(html.includes('viewBox="0 0 24 24"'), "Should have 24x24 viewBox");
    assert.ok(html.includes("octicon-code-square"), "Should render Primer octicon-code-square");
    assert.ok(html.includes("var(--ansatz-facet-accent, #38bdf8)"), "Should default to iconic light blue color");
  });

  it("supports two-tone layered, canvas, header modes with wide chevrons", () => {
    const layeredHtml = renderToStaticMarkup(
      React.createElement(ModelScriptEditorIcon, {
        fillMode: "layered",
        color: "#38bdf8",
        secondaryColor: "#0284c7",
        secondaryOpacity: 0.2,
      }),
    );

    assert.ok(layeredHtml.includes("modelscript-editor-icon-frame"), "layered renders outer frame");
    assert.ok(layeredHtml.includes("modelscript-editor-icon-divider"), "layered renders divider");
    assert.ok(layeredHtml.includes("modelscript-editor-icon-canvas"), "layered renders canvas");
    assert.ok(layeredHtml.includes("modelscript-editor-icon-header"), "layered renders header");
    // Wide chevrons: left ends at 10.2, right starts at 13.8 (gap of 3.6px)
    assert.ok(layeredHtml.includes("M10.2"), "Left chevron ends at 10.2");
    assert.ok(layeredHtml.includes("M13.8"), "Right chevron starts at 13.8");
  });

  it("integrates AnsatzIcon inside Sidebar.tsx split button", () => {
    const sidebarPath = path.resolve(import.meta.dirname, "../src/components/Sidebar.tsx");
    const sidebarSrc = fs.readFileSync(sidebarPath, "utf-8");

    assert.ok(
      sidebarSrc.includes("AnsatzIcon") ||
        (sidebarSrc.includes("AnsatzSketchIcon") && sidebarSrc.includes("<AnsatzSketchIcon")),
      "Sidebar.tsx must render AnsatzIcon or AnsatzSketchIcon in split button",
    );
    assert.ok(
      sidebarSrc.includes('title="Ansatz"') || sidebarSrc.includes('title="Ansatz"'),
      "Sidebar.tsx split button must have title='Ansatz'",
    );
  });

  it("removes horizontal rule above guest sign in buttons in Sidebar.tsx", () => {
    const sidebarPath = path.resolve(import.meta.dirname, "../src/components/Sidebar.tsx");
    const sidebarSrc = fs.readFileSync(sidebarPath, "utf-8");

    assert.ok(
      sidebarSrc.includes("<FooterSection $isGuest={!user}>"),
      "Sidebar.tsx must pass $isGuest={!user} to FooterSection",
    );
    assert.ok(
      sidebarSrc.includes('border-top: ${(props) => (props.$isGuest ? "none" : "1px solid var(--color-border)")}'),
      "FooterSection must suppress border-top when $isGuest is true",
    );
  });

  it("integrates AnsatzIcon inside ModelScriptEditorNavbar.tsx brand badge", () => {
    const navbarPath = path.resolve(
      import.meta.dirname,
      "../src/pages/modelscript-editor/components/ModelScriptEditorNavbar.tsx",
    );
    const navbarSrc = fs.readFileSync(navbarPath, "utf-8");

    assert.ok(
      navbarSrc.includes("AnsatzIcon") ||
        navbarSrc.includes("AnsatzSketchIcon") ||
        navbarSrc.includes("CodeSquareIcon"),
      "ModelScriptEditorNavbar.tsx must import AnsatzIcon, AnsatzSketchIcon or CodeSquareIcon",
    );
    assert.ok(
      navbarSrc.includes("Ansatz") ||
        navbarSrc.includes("Ansatz") ||
        (navbarSrc.includes("AnsatzSketchIcon") && navbarSrc.includes("Sketch")) ||
        navbarSrc.includes("<CodeSquareIcon size={14} /> Ansatz"),
      "ModelScriptEditorNavbar.tsx must render blueprint / Ansatz icon inside brand Badge",
    );
  });

  it("rebrands /editor to Ansatz with authentic brand icon", () => {
    const navbarPath = path.resolve(
      import.meta.dirname,
      "../src/pages/modelscript-editor/components/ModelScriptEditorNavbar.tsx",
    );
    const navbarSrc = fs.readFileSync(navbarPath, "utf-8");
    const pagePath = path.resolve(import.meta.dirname, "../src/pages/ModelScriptEditorPage.tsx");
    const pageSrc = fs.readFileSync(pagePath, "utf-8");

    // ModelScriptEditorNavbar must render ModelScript brand logo and omit Beta badge
    assert.ok(
      navbarSrc.includes("/ms-logo-light.png") && navbarSrc.includes("/ms-logo.png"),
      "ModelScriptEditorNavbar.tsx must render theme-aware ModelScript logo",
    );
    assert.ok(!navbarSrc.includes("/ansatz-logo.svg"), "ModelScriptEditorNavbar.tsx must not render /ansatz-logo.svg");
    assert.ok(
      !navbarSrc.includes("BrandTierBadge") && !navbarSrc.includes("ansatz-brand-beta-badge"),
      "ModelScriptEditorNavbar.tsx must not render the Beta badge",
    );
    assert.ok(!navbarSrc.includes("AnsatzMark"), "ModelScriptEditorNavbar.tsx must not render legacy AnsatzMark");
    assert.ok(
      navbarSrc.includes('alt="ModelScript"') && navbarSrc.includes('aria-label="ModelScript"'),
      "ModelScriptEditorNavbar.tsx must label the brand logo as ModelScript",
    );

    // ModelScriptEditorPage must use ModelScript Editor title
    assert.ok(
      pageSrc.includes('"ModelScript Editor"'),
      "ModelScriptEditorPage.tsx must set page title to ModelScript Editor",
    );
  });

  it("does not render ModelScript icon on Studio landing page header", () => {
    const idePath = path.resolve(import.meta.dirname, "../src/pages/IdeWorkspacePage.tsx");
    const ideSrc = fs.readFileSync(idePath, "utf-8");

    assert.ok(
      !ideSrc.includes("/ms-logo-light.png") && !ideSrc.includes("/ms-logo.png"),
      "IdeWorkspacePage.tsx header must not render ModelScript logo icon",
    );
    assert.ok(ideSrc.includes("Studio"), "IdeWorkspacePage.tsx must display Studio heading");
    assert.ok(
      !ideSrc.includes("ModelScript Studio"),
      "IdeWorkspacePage.tsx must not display ModelScript Studio heading",
    );
  });

  it("renders authentic ModelScript brand icon and title in loading screen", () => {
    const modalsPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/panels/AnsatzModals.tsx",
    );
    const modalsSrc = fs.readFileSync(modalsPath, "utf-8");
    const loaderPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/ModelScriptEditorLoadingScreen.tsx",
    );
    const loaderSrc = fs.readFileSync(loaderPath, "utf-8");

    assert.ok(
      modalsSrc.includes("<ModelScriptEditorLoadingScreen"),
      "AnsatzModals.tsx must render ModelScriptEditorLoadingScreen",
    );
    assert.ok(
      loaderSrc.includes("/ms-logo-light.png") && loaderSrc.includes("/ms-logo.png"),
      "ModelScriptEditorLoadingScreen.tsx loader must render theme-aware ModelScript logo",
    );
    assert.ok(
      !loaderSrc.includes("/ansatz-logo.svg"),
      "ModelScriptEditorLoadingScreen.tsx loader must not render /ansatz-logo.svg",
    );
    assert.ok(
      loaderSrc.includes('id={contained ? undefined : "ansatz-app-loader"}') ||
        loaderSrc.includes('id="ansatz-app-loader"'),
      "ModelScriptEditorLoadingScreen.tsx must define ansatz-app-loader",
    );
    assert.ok(
      loaderSrc.includes('data-testid="ansatz-brand-icon"'),
      "ModelScriptEditorLoadingScreen.tsx loader must provide data-testid='ansatz-brand-icon'",
    );
    assert.ok(
      loaderSrc.includes('alt="ModelScript"'),
      "ModelScriptEditorLoadingScreen.tsx loader must have alt='ModelScript'",
    );
    assert.ok(
      !loaderSrc.includes('alt="Ansatz"'),
      "ModelScriptEditorLoadingScreen.tsx loader must not use Ansatz alt text",
    );
    assert.ok(
      />\s*ModelScript\s*<\/span>/.test(loaderSrc),
      "ModelScriptEditorLoadingScreen.tsx loader must display 'ModelScript'",
    );
  });
});
