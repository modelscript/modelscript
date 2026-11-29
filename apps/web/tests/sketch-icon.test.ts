// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DraftingTriangleIcon,
  EditorIcon,
  EditorSketchIcon,
  PenIcon,
  SketchIcon,
} from "../src/components/icons/EditorSketchIcon";

describe("ModelScript Sketch Blueprint Icon & Routing Architecture", () => {
  it("verifies public/editor-sketch.svg contains authentic blueprint drafting geometry", () => {
    const svgPath = path.resolve(import.meta.dirname, "../public/editor-sketch.svg");
    assert.ok(fs.existsSync(svgPath), "public/editor-sketch.svg must exist");
    const svgContent = fs.readFileSync(svgPath, "utf-8");

    // Dimensions and canvas
    assert.ok(svgContent.includes('viewBox="0 0 48 48"'), "SVG must use 48x48 coordinate viewBox");
    assert.ok(svgContent.includes("blueprintBg"), "Must define deep blueprint linear gradient");
    assert.ok(svgContent.includes("blueprintGlow"), "Must define blueprint radial glow gradient");

    // Blueprint gridlines
    assert.ok(svgContent.includes('<line x1="8" y1="4"'), "Must include vertical drafting gridlines");
    assert.ok(svgContent.includes('<line x1="4" y1="8"'), "Must include horizontal drafting gridlines");

    // Technical registration corner marks
    assert.ok(svgContent.includes("M 4 8 L 7 8"), "Must include top-left registration corner mark");

    // Axonometric / isometric engineering block
    assert.ok(svgContent.includes('points="22,13 33,19 22,25 11,19"'), "Must render isometric top face");
    assert.ok(svgContent.includes('points="11,19 22,25 22,37 11,31"'), "Must render isometric left face");
    assert.ok(svgContent.includes('points="22,25 33,19 33,31 22,37"'), "Must render isometric right face");

    // Cylindrical bore with center crosshair
    assert.ok(svgContent.includes('<ellipse cx="22" cy="19"'), "Must render cylindrical bore on top face");

    // Hidden projection lines (dashed)
    assert.ok(svgContent.includes('stroke-dasharray="2 1.5"'), "Must include dashed hidden projection lines");

    // Dimension witness lines
    assert.ok(svgContent.includes('line x1="10" y1="19" x2="6.5" y2="19"'), "Must include extension witness line");
    assert.ok(svgContent.includes('line x1="7.5" y1="19" x2="7.5" y2="31"'), "Must include dimension line");

    // Drafting pencil / technical stylus
    assert.ok(svgContent.includes('id="drafting-stylus"'), "Must contain drafting stylus element");
    assert.ok(svgContent.includes("pencilSpark"), "Must render active drawing spark/glow at stylus point");
  });

  it("renders EditorSketchIcon React component with blueprint mode by default", () => {
    const html = renderToStaticMarkup(React.createElement(EditorSketchIcon, { size: 32 }));

    assert.ok(html.includes('width="32"'), "Should apply requested size width");
    assert.ok(html.includes('height="32"'), "Should apply requested size height");
    assert.ok(html.includes('viewBox="0 0 48 48"'), "Blueprint variant should have 48x48 viewBox");
    assert.ok(html.includes("drafting-stylus"), "Should include drafting stylus in blueprint mode");
    assert.ok(html.includes("editor-sketch-icon"), "Should apply default CSS class");
  });

  it("renders EditorSketchIcon React component with crisp outline mode", () => {
    const html = renderToStaticMarkup(
      React.createElement(EditorSketchIcon, {
        size: 20,
        variant: "outline",
        color: "#38bdf8",
      }),
    );

    assert.ok(html.includes('width="20"'), "Should apply size 20");
    assert.ok(html.includes('viewBox="0 0 24 24"'), "Outline variant should have 24x24 viewBox");
    assert.ok(html.includes('points="11,6 16.5,9 11,12 5.5,9"'), "Should render compact isometric block");
    assert.ok(html.includes('<line x1="16.5" y1="14.5" x2="20.5" y2="10.5"'), "Should render stylus drafting line");
  });

  it("renders EditorSketchIcon React component with crisp drafting triangle mode", () => {
    const html = renderToStaticMarkup(
      React.createElement(EditorSketchIcon, {
        size: 16,
        variant: "triangle",
        color: "#ffffff",
      }),
    );

    assert.ok(html.includes('width="16"'), "Should apply size 16");
    assert.ok(html.includes('viewBox="0 0 24 24"'), "Triangle variant should have 24x24 viewBox");
    assert.ok(html.includes('d="M3 21h18L3 3v18z"'), "Should render outer set square right triangle");
    assert.ok(html.includes('d="M7 17h6L7 11v6z"'), "Should render inner set square cutout");
    assert.ok(html.includes("editor-sketch-triangle"), "Should include editor-sketch-triangle CSS class");

    const helperHtml = renderToStaticMarkup(
      React.createElement(DraftingTriangleIcon, {
        size: 18,
      }),
    );
    assert.ok(helperHtml.includes('d="M3 21h18L3 3v18z"'), "DraftingTriangleIcon helper must render triangle geometry");
  });

  it("renders EditorSketchIcon React component with pen mode and exports PenIcon / EditorIcon", () => {
    const html = renderToStaticMarkup(
      React.createElement(EditorSketchIcon, {
        size: 16,
        variant: "pen",
      }),
    );

    assert.ok(html.includes('width="16"'), "Should apply size 16");
    assert.ok(html.includes('viewBox="0 0 24 24"'), "Pen variant should have 24x24 viewBox");
    assert.ok(html.includes("editor-sketch-pen"), "Should include editor-sketch-pen CSS class");

    const helperHtml = renderToStaticMarkup(
      React.createElement(PenIcon, {
        size: 18,
      }),
    );
    assert.ok(helperHtml.includes("editor-sketch-pen"), "PenIcon helper must render pen geometry");
    assert.strictEqual(EditorIcon, PenIcon, "EditorIcon must be an alias for PenIcon");
  });

  it("exports SketchIcon as an alias for EditorSketchIcon", () => {
    assert.strictEqual(SketchIcon, EditorSketchIcon, "SketchIcon must be an exact alias of EditorSketchIcon");
  });

  it("verifies Caddyfile serves editor, studio, and registry subdomains without legacy redirect blocks", () => {
    const caddyPath = path.resolve(import.meta.dirname, "../../../config/Caddyfile");
    const caddySrc = fs.readFileSync(caddyPath, "utf-8");

    assert.ok(
      !caddySrc.includes("modelscript.modelscript.org {"),
      "Caddyfile must not define legacy modelscript.modelscript.org server block",
    );
    assert.ok(
      !caddySrc.includes("ide.modelscript.org {"),
      "Caddyfile must not define legacy ide.modelscript.org server block",
    );
    assert.ok(caddySrc.includes("{$EDITOR_DOMAIN:http://editor.localhost}"), "Caddyfile must serve EDITOR_DOMAIN");
    assert.ok(caddySrc.includes("{$STUDIO_DOMAIN:http://studio.localhost}"), "Caddyfile must serve STUDIO_DOMAIN");
    assert.ok(
      caddySrc.includes("{$REGISTRY_DOMAIN:http://registry.localhost}"),
      "Caddyfile must serve REGISTRY_DOMAIN",
    );
  });

  it("verifies App.tsx mounts /editor and /studio", () => {
    const appPath = path.resolve(import.meta.dirname, "../src/App.tsx");
    const appSrc = fs.readFileSync(appPath, "utf-8");

    assert.ok(
      appSrc.includes('<Route path="/editor" element={<ModelScriptEditorPage />} />'),
      "App.tsx must route /editor to ModelScriptEditorPage",
    );
    assert.ok(
      appSrc.includes('<Route path="/embed/editor" element={<EmbedModelScriptEditorPage />} />'),
      "App.tsx must route /embed/editor to EmbedModelScriptEditorPage",
    );
    assert.ok(
      appSrc.includes('<Route path="/studio" element={hasIde ? <IdeWorkspacePage /> : <IdeFallbackNavigate />} />'),
      "App.tsx must route /studio to IdeWorkspacePage",
    );
    assert.ok(
      appSrc.includes('<Route path="/ide" element={<PreserveParamsNavigate to="/studio" />} />'),
      "App.tsx must redirect /ide to /studio",
    );
  });

  it("verifies Sidebar.tsx integrates EditorIcon in split button pointing to /editor and omits redundant top-left icon", () => {
    const sidebarPath = path.resolve(import.meta.dirname, "../src/components/Sidebar.tsx");
    const sidebarSrc = fs.readFileSync(sidebarPath, "utf-8");

    assert.ok(sidebarSrc.includes('to="/editor"'), "Sidebar.tsx must link editor button to /editor");
    assert.ok(
      sidebarSrc.includes("EditorIcon") || sidebarSrc.includes("EditorSketchIcon"),
      "Sidebar.tsx must render EditorIcon or EditorSketchIcon",
    );
    assert.ok(sidebarSrc.includes('title="ModelScript"'), "Sidebar.tsx editor button must have title='ModelScript'");
    assert.ok(
      !sidebarSrc.includes("<BrandSketchLink") && !sidebarSrc.includes("<BrandModelScriptLink"),
      "Sidebar.tsx must not render redundant BrandSketchLink in brand row",
    );
  });

  it("verifies post components and artifact card viewers use DraftingTriangleIcon and 'ModelScript' label", () => {
    // CardFooter.tsx
    const cardFooterPath = path.resolve(import.meta.dirname, "../src/components/artifacts/card/CardFooter.tsx");
    const cardFooterSrc = fs.readFileSync(cardFooterPath, "utf-8");
    assert.ok(cardFooterSrc.includes("DraftingTriangleIcon"), "CardFooter must import and render DraftingTriangleIcon");
    assert.ok(
      cardFooterSrc.includes('aria-label="Open in ModelScript"'),
      "CardFooter must have aria-label='Open in ModelScript'",
    );
    assert.ok(
      cardFooterSrc.includes('data-tip={"ModelScript\\nEdit and run in the browser"}'),
      "CardFooter must have ModelScript tooltip",
    );

    // ModelicaCodeViewer.tsx
    const codeViewerPath = path.resolve(import.meta.dirname, "../src/components/artifacts/ModelicaCodeViewer.tsx");
    const codeViewerSrc = fs.readFileSync(codeViewerPath, "utf-8");
    assert.ok(
      codeViewerSrc.includes("leadingVisual={DraftingTriangleIcon}"),
      "ModelicaCodeViewer must use DraftingTriangleIcon",
    );
    assert.ok(codeViewerSrc.includes("Open in ModelScript"), "ModelicaCodeViewer must say 'Open in ModelScript'");
    assert.ok(codeViewerSrc.includes("navigate(`/editor"), "ModelicaCodeViewer must navigate to /editor");

    // ModelicaDiagramViewer.tsx
    const diagViewerPath = path.resolve(import.meta.dirname, "../src/components/artifacts/ModelicaDiagramViewer.tsx");
    const diagViewerSrc = fs.readFileSync(diagViewerPath, "utf-8");
    assert.ok(
      diagViewerSrc.includes("leadingVisual={DraftingTriangleIcon}"),
      "ModelicaDiagramViewer must use DraftingTriangleIcon",
    );
    assert.ok(diagViewerSrc.includes("return `/editor"), "ModelicaDiagramViewer must return /editor in getForkUrl");

    // PostBodyContent.tsx
    const postBodyPath = path.resolve(import.meta.dirname, "../src/components/post/PostBodyContent.tsx");
    const postBodySrc = fs.readFileSync(postBodyPath, "utf-8");
    assert.ok(postBodySrc.includes("<DraftingTriangleIcon"), "PostBodyContent must render DraftingTriangleIcon");
    assert.ok(postBodySrc.includes("Open in ModelScript"), "PostBodyContent must say 'Open in ModelScript'");

    // PostMarkdownContent.tsx
    const postMdPath = path.resolve(import.meta.dirname, "../src/components/post/PostMarkdownContent.tsx");
    const postMdSrc = fs.readFileSync(postMdPath, "utf-8");
    assert.ok(postMdSrc.includes("Open in ModelScript"), "PostMarkdownContent must say 'Open in ModelScript'");
    assert.ok(postMdSrc.includes("navigate(`/editor#m="), "PostMarkdownContent must navigate to /editor");

    // PostActionMenu.tsx
    const postActionPath = path.resolve(import.meta.dirname, "../src/components/post/PostActionMenu.tsx");
    const postActionSrc = fs.readFileSync(postActionPath, "utf-8");
    assert.ok(
      postActionSrc.includes("<DraftingTriangleIcon size={16} /> Edit in ModelScript / VS Code"),
      "PostActionMenu must say ModelScript / VS Code",
    );

    // Polyglot and specialized viewers
    const specializedViewers = [
      "CadStepViewer.tsx",
      "CfdConfigViewer.tsx",
      "Easy5Viewer.tsx",
      "FeaDeckViewer.tsx",
      "FmuViewer.tsx",
      "FortranViewer.tsx",
      "GensysViewer.tsx",
      "GtSuiteViewer.tsx",
      "OlgaFlowViewer.tsx",
      "Owl2Viewer.tsx",
      "PipelineLpsViewer.tsx",
      "PolyglotArtifactViewer.tsx",
      "PscadViewer.tsx",
      "PsoutViewer.tsx",
      "PsseSldViewer.tsx",
      "QifViewer.tsx",
      "ReqifViewer.tsx",
      "RocetsViewer.tsx",
      "SimaViewer.tsx",
      "SimpackViewer.tsx",
      "SspViewer.tsx",
      "SysmlViewer.tsx",
    ];

    for (const viewerFile of specializedViewers) {
      const viewerPath = path.resolve(import.meta.dirname, "../src/components/artifacts", viewerFile);
      if (!fs.existsSync(viewerPath)) continue;
      const viewerSrc = fs.readFileSync(viewerPath, "utf-8");
      assert.ok(viewerSrc.includes("DraftingTriangleIcon"), `${viewerFile} must import and use DraftingTriangleIcon`);
      assert.ok(!viewerSrc.includes("Open in Sketch"), `${viewerFile} must not contain 'Open in Sketch'`);
    }
  });
});
