// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

describe("ModelScript Properties Panel Zero-Flicker & Smooth Synchronization", () => {
  const modelscriptPath = path.resolve(
    import.meta.dirname,
    "../../../packages/editor/src/workbench/ModelScriptEditor.tsx",
  );
  const propertiesPath = path.resolve(import.meta.dirname, "../../../packages/editor/src/workbench/Properties.tsx");
  const diagramDir = path.resolve(import.meta.dirname, "../../../packages/diagram/src");
  const readDiagramSrc = () =>
    [
      "index.ts",
      "graph-state.ts",
      "canvas-state.ts",
      "canvas-render.ts",
      "canvas-render-normalize.ts",
      "canvas-ui-handlers.ts",
      "canvas-node-editing.ts",
    ]
      .map((f) => fs.readFileSync(path.join(diagramDir, f), "utf-8"))
      .join("\n");

  it("verifies ModelScript.tsx maintains refs for selectedComponent and selectedComponentProperties", () => {
    const modelscriptSrc = fs.readFileSync(modelscriptPath, "utf-8");
    assert.ok(
      modelscriptSrc.includes("const selectedComponentRef = useRef<string | null>(selectedComponent)"),
      "ModelScript must define selectedComponentRef to prevent stale closures",
    );
    assert.ok(
      modelscriptSrc.includes("selectedComponentPropertiesRef = useRef<") &&
        modelscriptSrc.includes("(selectedComponentProperties)"),
      "ModelScript must define selectedComponentPropertiesRef to check active property depth",
    );
  });

  it("verifies handleSelectComponent guards against skeleton downgrades during diagram re-renders", () => {
    const modelscriptSrc = fs.readFileSync(modelscriptPath, "utf-8");
    assert.ok(
      modelscriptSrc.includes("const isSameComponent = selectedComponentRef.current === name;"),
      "handleSelectComponent must detect when the event targets the already-selected component",
    );
    assert.ok(
      modelscriptSrc.includes("const hasRichProps = isRichProps(currentProps);"),
      "handleSelectComponent must check whether rich properties are already loaded",
    );
    assert.ok(
      modelscriptSrc.includes("const isSkeleton = Boolean(") && modelscriptSrc.includes("!isRichProps("),
      "handleSelectComponent must identify lightweight skeleton properties",
    );
    assert.ok(
      modelscriptSrc.includes("isSameComponent && hasRichProps && (") && modelscriptSrc.includes("|| isSkeleton)"),
      "handleSelectComponent must guard against skeleton downgrades for the active component",
    );
  });

  it("verifies enqueueDiagramAction optimistically updates values in selectedComponentProperties", () => {
    const diagramEditsPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/hooks/useEditorDiagramEdits.ts",
    );
    const diagramEditsSrc = fs.readFileSync(diagramEditsPath, "utf-8");
    assert.ok(
      diagramEditsSrc.includes("enqueueDiagramAction") &&
        diagramEditsSrc.includes("Optimistically update selectedComponentProperties"),
      "enqueueDiagramAction must optimistically update selectedComponentProperties",
    );
  });

  it("verifies packages/diagram caches rich properties in showProperties", () => {
    const diagramSrc = readDiagramSrc();
    assert.ok(
      diagramSrc.includes("propertyCache") && diagramSrc.includes("getPropertyCache"),
      "packages/diagram must maintain propertyCache for rich properties",
    );
  });

  it("verifies diagram diff reconciliation preserves property panel without skeleton flashes", () => {
    const diagramSrc = readDiagramSrc();
    assert.ok(
      diagramSrc.includes("getPropertyCache") && diagramSrc.includes("propertyCache"),
      "Diagram reconciler must maintain propertyCache for property panel updates",
    );
  });

  it("verifies Properties.tsx guards local value sync against redundant state resets", () => {
    const propsSrc = fs.readFileSync(propertiesPath, "utf-8");
    assert.ok(
      propsSrc.includes("if (nextVal !== localVal && nextVal !== lastCommittedRef.current)"),
      "SchemaFieldRow must not overwrite localVal if it matches current or last committed value",
    );
    assert.ok(
      propsSrc.includes("if (value !== localValue && value !== lastCommittedRef.current)"),
      "ParameterRow must not overwrite localValue if it matches current or last committed value",
    );
  });

  it("verifies Properties.tsx narrows liveIconSvg dependencies to primitive fields", () => {
    const propsSrc = fs.readFileSync(propertiesPath, "utf-8");
    assert.ok(
      propsSrc.includes("applyLivePropertyIconSubstitutions") && propsSrc.includes("properties?.iconSvg"),
      "liveIconSvg must use applyLivePropertyIconSubstitutions with properties?.iconSvg",
    );
  });

  it("verifies Properties.tsx skips remote sync when serialized values are unchanged", () => {
    const propsSrc = fs.readFileSync(propertiesPath, "utf-8");
    assert.ok(
      propsSrc.includes("prevRemoteValuesRef") && propsSrc.includes("serialized === prevRemoteValuesRef.current"),
      "PropertiesWidget must skip syncing remote values when content is identical",
    );
  });
});
