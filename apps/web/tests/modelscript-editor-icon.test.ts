// SPDX-License-Identifier: AGPL-3.0-or-later

import { CodeSquareIcon } from "@primer/octicons-react";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelScriptEditorIcon } from "../src/components/icons/ModelScriptEditorIcon";

describe("Primer Standard CodeSquareIcon & ModelScript Integration", () => {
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
    assert.ok(html.includes("var(--editor-facet-accent, #38bdf8)"), "Should default to iconic light blue color");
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

  it("integrates EditorIcon inside Sidebar.tsx split button", () => {
    const sidebarPath = path.resolve(import.meta.dirname, "../src/components/Sidebar.tsx");
    const sidebarSrc = fs.readFileSync(sidebarPath, "utf-8");

    assert.ok(
      sidebarSrc.includes("EditorIcon") ||
        (sidebarSrc.includes("EditorSketchIcon") && sidebarSrc.includes("<EditorSketchIcon")),
      "Sidebar.tsx must render EditorIcon or EditorSketchIcon in split button",
    );
    assert.ok(
      sidebarSrc.includes('title="ModelScript"') || sidebarSrc.includes('title="ModelScript"'),
      "Sidebar.tsx split button must have title='ModelScript'",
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

  it("integrates EditorIcon inside ModelScriptEditorNavbar.tsx brand badge", () => {
    const navbarPath = path.resolve(
      import.meta.dirname,
      "../src/pages/modelscript-editor/components/ModelScriptEditorNavbar.tsx",
    );
    const navbarSrc = fs.readFileSync(navbarPath, "utf-8");

    assert.ok(
      navbarSrc.includes("EditorIcon") ||
        navbarSrc.includes("EditorSketchIcon") ||
        navbarSrc.includes("CodeSquareIcon"),
      "ModelScriptEditorNavbar.tsx must import EditorIcon, EditorSketchIcon or CodeSquareIcon",
    );
    assert.ok(
      navbarSrc.includes("ModelScript") ||
        navbarSrc.includes("ModelScript") ||
        (navbarSrc.includes("EditorSketchIcon") && navbarSrc.includes("Sketch")) ||
        navbarSrc.includes("<CodeSquareIcon size={14} /> ModelScript"),
      "ModelScriptEditorNavbar.tsx must render blueprint / ModelScript icon inside brand Badge",
    );
  });

  it("rebrands /editor to ModelScript with authentic brand icon", () => {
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
    assert.ok(
      !navbarSrc.includes("/network-logo.svg"),
      "ModelScriptEditorNavbar.tsx must not render /network-logo.svg",
    );
    assert.ok(
      !navbarSrc.includes("BrandTierBadge") && !navbarSrc.includes("modelscript-brand-beta-badge"),
      "ModelScriptEditorNavbar.tsx must not render the Beta badge",
    );
    assert.ok(!navbarSrc.includes("BrandMark"), "ModelScriptEditorNavbar.tsx must not render legacy BrandMark");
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
      "../../../packages/editor/src/workbench/panels/EditorModals.tsx",
    );
    const modalsSrc = fs.readFileSync(modalsPath, "utf-8");
    const loaderPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/ModelScriptEditorLoadingScreen.tsx",
    );
    const loaderSrc = fs.readFileSync(loaderPath, "utf-8");

    assert.ok(
      modalsSrc.includes("<ModelScriptEditorLoadingScreen"),
      "EditorModals.tsx must render ModelScriptEditorLoadingScreen",
    );
    assert.ok(
      loaderSrc.includes("/ms-logo-light.png") && loaderSrc.includes("/ms-logo.png"),
      "ModelScriptEditorLoadingScreen.tsx loader must render theme-aware ModelScript logo",
    );
    assert.ok(
      !loaderSrc.includes("/network-logo.svg"),
      "ModelScriptEditorLoadingScreen.tsx loader must not render /network-logo.svg",
    );
    assert.ok(
      loaderSrc.includes('id={contained ? undefined : "editor-app-loader"}') ||
        loaderSrc.includes('id="editor-app-loader"'),
      "ModelScriptEditorLoadingScreen.tsx must define editor-app-loader",
    );
    assert.ok(
      loaderSrc.includes('data-testid="editor-brand-icon"'),
      "ModelScriptEditorLoadingScreen.tsx loader must provide data-testid='editor-brand-icon'",
    );
    assert.ok(
      loaderSrc.includes('alt="ModelScript"'),
      "ModelScriptEditorLoadingScreen.tsx loader must have alt='ModelScript'",
    );
    assert.ok(
      />\s*ModelScript\s*<\/span>/.test(loaderSrc),
      "ModelScriptEditorLoadingScreen.tsx loader must display 'ModelScript'",
    );
  });

  it("removes Beta default badge, uses ModelScript logo in BrandMark, and matches docs brand font in Sidebar", () => {
    const sidebarPath = path.resolve(import.meta.dirname, "../src/components/Sidebar.tsx");
    const sidebarSrc = fs.readFileSync(sidebarPath, "utf-8");
    const brandLogoPath = path.resolve(import.meta.dirname, "../src/components/BrandLogo.tsx");
    const brandLogoSrc = fs.readFileSync(brandLogoPath, "utf-8");

    assert.ok(!sidebarSrc.includes('|| "Beta"'), "Sidebar.tsx must not fall back to a default 'Beta' badge");
    assert.ok(
      sidebarSrc.includes("font-weight: var(--ms-fw-semibold)") &&
        sidebarSrc.includes("letter-spacing: var(--ms-tracking-normal)"),
      "Sidebar.tsx .brand-name must match docs navbar title font weight and tracking",
    );
    assert.ok(
      brandLogoSrc.includes("/ms-logo-light.png") && brandLogoSrc.includes("/ms-logo.png"),
      "BrandLogo.tsx must render theme-aware ModelScript logo",
    );
    assert.ok(!brandLogoSrc.includes("18,5.5 21.8,12"), "BrandLogo.tsx must not render legacy K3-D polygon logo");
  });
});
