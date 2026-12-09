// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

describe("ModelScript Editor UX & Stability Regressions", () => {
  const webRoot = path.resolve(import.meta.dirname, "../src");
  const repoRoot = path.resolve(import.meta.dirname, "../../..");

  it("ModelScriptEditorPage handleKeyDown guards e.target before accessing classList", () => {
    const src = fs.readFileSync(path.join(webRoot, "pages/ModelScriptEditorPage.tsx"), "utf-8");
    assert.ok(
      src.includes("const target = e.target instanceof HTMLElement ? e.target : null;"),
      "ModelScriptEditorPage handleKeyDown must guard e.target instanceof HTMLElement before classList access",
    );
  });

  it("Tree.tsx calls clearPlacement on onDragEnd instead of dispatching window Escape", () => {
    const treeSrc = fs.readFileSync(path.join(repoRoot, "packages/editor/src/workbench/Tree.tsx"), "utf-8");
    const diagramSrc = fs.readFileSync(path.join(repoRoot, "packages/editor/src/workbench/Diagram.tsx"), "utf-8");

    assert.ok(treeSrc.includes("clearPlacement()"), "Tree.tsx onDragEnd must call clearPlacement()");
    assert.ok(
      !treeSrc.includes("startPlacement("),
      "Tree.tsx must not start a duplicate canvas placement ghost alongside setDragPreview in ModelScript Editor",
    );
    assert.ok(
      !treeSrc.includes('new KeyboardEvent("keydown", { key: "Escape" })'),
      "Tree.tsx must not dispatch synthetic window Escape KeyboardEvent on drag end",
    );
    assert.ok(
      diagramSrc.includes("clearPlacement();"),
      "Diagram.tsx onDrop must call clearPlacement() before creating drop placeholder",
    );
  });

  it("Libraries panel, ComponentList, Properties, and AddLibraryModal handle Primer night colorMode & explicit colorMode", () => {
    const treeSrc = fs.readFileSync(path.join(repoRoot, "packages/editor/src/workbench/Tree.tsx"), "utf-8");
    const compListSrc = fs.readFileSync(
      path.join(repoRoot, "packages/editor/src/workbench/ComponentList.tsx"),
      "utf-8",
    );
    const propsSrc = fs.readFileSync(path.join(repoRoot, "packages/editor/src/workbench/Properties.tsx"), "utf-8");
    const addLibSrc = fs.readFileSync(
      path.join(repoRoot, "packages/editor/src/workbench/AddLibraryModal.tsx"),
      "utf-8",
    );

    for (const [name, src] of [
      ["Tree.tsx", treeSrc],
      ["ComponentList.tsx", compListSrc],
      ["Properties.tsx", propsSrc],
      ["AddLibraryModal.tsx", addLibSrc],
    ] as const) {
      assert.ok(
        src.includes('=== "night"'),
        `${name} must recognize Primer colorMode/resolvedColorMode === "night" for dark mode icons`,
      );
    }
    assert.ok(
      treeSrc.includes("setDragPreview(e, iconSvg, cleanCompositeName, isDark)"),
      "Tree.tsx must pass isDark to setDragPreview",
    );
  });

  it("EditorLeftSidebar vertically stacks Libraries above Components on desktop and passes colorMode", () => {
    const sidebarSrc = fs.readFileSync(
      path.join(repoRoot, "packages/editor/src/workbench/panels/EditorLeftSidebar.tsx"),
      "utf-8",
    );

    assert.ok(
      !sidebarSrc.includes("desktopTab"),
      "EditorLeftSidebar must not gate desktop Libraries/Components behind tabs",
    );
    assert.ok(
      sidebarSrc.includes(
        'const showLibrariesSection = isNarrow ? mobileSection === "libraries" : !showResultsView && !isCaeRailMode;',
      ),
      "Libraries section must always be shown on desktop when not showing simulation results",
    );
    assert.ok(
      sidebarSrc.includes(
        'const showComponentsSection = isNarrow ? mobileSection === "components" : !showResultsView && !isCaeRailMode;',
      ),
      "Components section must always be shown on desktop when not showing simulation results",
    );
    assert.ok(
      sidebarSrc.includes("<TreeWidget") && sidebarSrc.includes("colorMode={_colorMode}"),
      "EditorLeftSidebar must pass colorMode={_colorMode} to TreeWidget",
    );
    assert.ok(
      sidebarSrc.includes("<ComponentList") && sidebarSrc.includes("colorMode={_colorMode}"),
      "EditorLeftSidebar must pass colorMode={_colorMode} to ComponentList",
    );
  });

  it("Diagram backend avoids eager full-workspace indexing on diagram edits", () => {
    const diagramServiceSrc = fs.readFileSync(
      path.join(repoRoot, "packages/lsp/src/services/diagram-service.ts"),
      "utf-8",
    );
    const diagramBackendSrc = fs.readFileSync(
      path.join(repoRoot, "packages/lsp/src/diagram/generic-dsl-diagram-backend.ts"),
      "utf-8",
    );

    assert.ok(
      !diagramServiceSrc.includes("getIndex?.({ eager: true })"),
      "diagram-service.ts must not pass { eager: true } in diagram backend getUnifiedIndex",
    );
    assert.ok(
      diagramBackendSrc.includes('case "addComponent":') || diagramBackendSrc.includes('a.type === "addComponent"'),
      "generic-dsl-diagram-backend.ts must handle addComponent actions lazily",
    );
  });

  it("tessellateStepSource attributes shell faces per MANIFOLD_SOLID_BREP and skips inner hole polygon fill", () => {
    const stepSrc = fs.readFileSync(
      path.join(repoRoot, "packages/editor/src/workbench/hooks/step-tessellation.ts"),
      "utf-8",
    );
    assert.ok(stepSrc.includes("CLOSED_SHELL") && stepSrc.includes("solidMeshes"));
    assert.ok(stepSrc.includes("hasExplicitOuter && entry && !entry.isOuter"));
  });

  it("tessellateStepSource tessellates curved STEP surfaces (CYLINDRICAL_SURFACE, SPHERICAL_SURFACE) and holed plates", async () => {
    const { box, cylinder, sphere, compileToStep, subtract, translate } = await import("@modelscript/cad");
    const { tessellateStepSource } = await import("../../../packages/editor/src/workbench/hooks/useEditorEngine.ts");

    const holed = subtract(
      box({ width: 20, height: 15, depth: 8, name: "Plate" }),
      translate(cylinder({ radius: 3, height: 10, name: "Hole" }), [2, 0, 0]),
    );
    const holedStep = compileToStep(holed, "HoledPlate");
    const holedRes = tessellateStepSource(holedStep);
    assert.ok(holedRes.components.length >= 1, "Expected tessellated component for holed STEP plate");
    const holedVtk = new TextDecoder().decode(holedRes.vtkBuffer);
    assert.ok(holedVtk.includes("NumberOfPolys="), "Expected VTK output with tessellated triangles");
    const cellMatch = /NumberOfPolys="(\d+)"/.exec(holedVtk);
    assert.ok(
      Number(cellMatch?.[1] ?? 0) >= 40,
      `Expected >=40 triangles with curved bore sleeve, got ${cellMatch?.[1]}`,
    );

    const sphStep = compileToStep(sphere({ radius: 10, name: "Ball" }), "SpherePart");
    const sphRes = tessellateStepSource(sphStep);
    assert.ok(sphRes.components.length === 1, "Expected 1 component for STEP sphere");
    const sphVtk = new TextDecoder().decode(sphRes.vtkBuffer);
    const sphCells = Number(/NumberOfPolys="(\d+)"/.exec(sphVtk)?.[1] ?? 0);
    assert.ok(sphCells >= 100, `Expected smooth sphere tessellation >=100 triangles, got ${sphCells}`);
  });

  it("tessellateScadSource evaluates nested difference/intersection/rotate CSG trees via ManifoldWorker", async (t) => {
    const engineMod = (await import("../../../packages/editor/src/workbench/hooks/useEditorEngine.ts")) as Record<
      string,
      unknown
    >;
    const tessellateScadSource = engineMod.tessellateScadSource as
      ((src: string) => { components: Array<{ cad?: { uri?: string } }>; vtkBuffer: Uint8Array }) | undefined;
    if (typeof tessellateScadSource !== "function") {
      t.skip("tessellateScadSource moved out of useEditorEngine.ts");
      return;
    }

    const solidCube = tessellateScadSource("cube([20, 20, 10], center=true);");
    const holedCube = tessellateScadSource(`
      difference() {
        cube([20, 20, 10], center=true);
        rotate([0, 0, 15]) cylinder(h=14, r=4, center=true, $fn=20);
      }
    `);

    assert.strictEqual(solidCube.components.length, 1);
    assert.strictEqual(holedCube.components.length, 1);
    assert.ok(holedCube.components[0]?.cad?.uri?.startsWith("data:model/gltf-binary;base64,"));

    const solidCells = Number(/NumberOfPolys="(\d+)"/.exec(new TextDecoder().decode(solidCube.vtkBuffer))?.[1] ?? 0);
    const holedCells = Number(/NumberOfPolys="(\d+)"/.exec(new TextDecoder().decode(holedCube.vtkBuffer))?.[1] ?? 0);
    assert.strictEqual(solidCells, 12, "Single cube should have 12 triangles");
    assert.ok(
      holedCells > solidCells + 20,
      `Subtracted cylinder bore should produce CSG borehole mesh (>32 tris), got ${holedCells}`,
    );
  });

  it("ModelScript unifies .layout sidecar undo/redo with diagram Undo/Redo and clears spatial cooldown", () => {
    const modelscriptSrc = fs.readFileSync(
      path.join(repoRoot, "packages/editor/src/workbench/ModelScriptEditor.tsx"),
      "utf-8",
    );
    const paneSrc = fs.readFileSync(
      path.join(repoRoot, "packages/editor/src/workbench/panels/EditorVisualizerPane.tsx"),
      "utf-8",
    );
    assert.ok(modelscriptSrc.includes("sidecarHistoryRef"), "ModelScript.tsx must track sidecarHistoryRef stack");
    assert.ok(
      modelscriptSrc.includes("persistSidecarToProjectFiles"),
      "ModelScript.tsx must mirror sidecar changes into projectFiles",
    );
    assert.ok(
      modelscriptSrc.includes('.endsWith(".layout")'),
      "ModelScript.tsx must skip compiling .layout sidecars as model sources",
    );
    assert.ok(modelscriptSrc.includes("onDiagramUndo"), "ModelScript.tsx must wire onDiagramUndo");
    assert.ok(modelscriptSrc.includes("onDiagramRedo"), "ModelScript.tsx must wire onDiagramRedo");
    assert.ok(
      paneSrc.includes("onDiagramUndo"),
      "EditorVisualizerPane must consult onDiagramUndo before Monaco trigger",
    );
    assert.ok(
      paneSrc.includes("onDiagramRedo"),
      "EditorVisualizerPane must consult onDiagramRedo before Monaco trigger",
    );
  });
});
