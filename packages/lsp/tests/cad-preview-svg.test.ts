// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderCadComponentsToIsoSvg } from "../src/handlers/cadPreviewSvg.js";
import { cadComponentsCache, diagramPreviewSvgCache, registerDiagramHandlers } from "../src/handlers/diagramHandler.js";

function makeUnitBoxMesh(): { vertices: number[]; indices: number[] } {
  const vertices = [
    -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, -0.5, -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, 0.5,
    -0.5, 0.5, 0.5,
  ];
  const indices = [
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
  ];
  return { vertices, indices };
}

describe("CAD 3D Isometric Preview SVG Renderer", () => {
  it("returns null for empty or non-renderable component lists", () => {
    assert.equal(renderCadComponentsToIsoSvg([]), null);
    assert.equal(renderCadComponentsToIsoSvg([{ name: "empty", proceduralMesh: { vertices: [] } }]), null);
  });

  it("renders Z-up baked OpenSCAD components and skips ghost solids", () => {
    const box = makeUnitBoxMesh();
    const svg = renderCadComponentsToIsoSvg(
      [
        {
          name: "flange_1",
          cad: { uri: "scad://flange_1", position: [10, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
          proceduralMesh: {
            vertices: box.vertices,
            indices: box.indices,
            color: [0.2, 0.6, 0.9, 1],
          },
          sourceMetadata: { primitiveType: "cube" },
        },
        {
          name: "cut_ghost_2",
          cad: { uri: "scad://ghost/cut_ghost_2", position: [0, 0, 0] },
          proceduralMesh: {
            vertices: box.vertices,
            indices: box.indices,
            color: [1, 0, 0, 0.1],
          },
          sourceMetadata: { primitiveType: "cube" },
        },
      ],
      { isDark: true, isYUp: false },
    );

    assert.ok(svg, "Expected non-null 3D SVG");
    assert.ok(svg.includes("<svg "), "Expected <svg root");
    assert.ok(svg.includes('viewBox="0 0 280 156"'), "Expected canonical preview viewBox");
    assert.ok(svg.includes('fill="#0d131f"'), "Expected dark background rect");
    const polyCount = (svg.match(/<polygon /g) ?? []).length;
    assert.equal(polyCount, 12, "Expected 12 triangles for the single non-ghost box");
  });

  it("renders Y-up Modelica MultiBody components with lengthDirection/widthDirection and 255-scale color", () => {
    const box = makeUnitBoxMesh();
    const svg = renderCadComponentsToIsoSvg(
      [
        {
          name: "upperArm",
          cad: 'CAD(uri="procedural://msl/box", position={0, 0.35, 0}, scale={0.55, 0.12, 0.12})',
          proceduralMesh: {
            vertices: box.vertices,
            indices: box.indices,
            color: [220, 62, 6, 255],
          },
          defaults: {
            r: [0, 0.35, 0],
            length: 0.55,
            width: 0.12,
            height: 0.12,
            lengthDirection: [0.7, 0.7, 0],
            widthDirection: [-0.7, 0.7, 0],
            color: [220, 62, 6],
          },
        },
      ],
      { isDark: false, isYUp: true },
    );

    assert.ok(svg, "Expected non-null MultiBody 3D SVG");
    assert.ok(svg.includes('fill="#f8fafc"'), "Expected light background rect");
    assert.ok(svg.includes("<polygon "), "Expected shaded triangles");
  });

  it("prefers 3D preview when prefer3d=true and CAD components exist, otherwise falls back to 2D diagram", async () => {
    diagramPreviewSvgCache.clear();
    cadComponentsCache.clear();

    const box = makeUnitBoxMesh();
    const handlers = new Map<string, (params: any) => Promise<any>>();
    const mockContext: any = {
      connection: {
        onRequest: (method: string, fn: (params: any) => Promise<any>) => {
          handlers.set(method, fn);
        },
        console: { warn: () => {}, error: () => {} },
      },
      parserService: {
        ensureLanguageParserLoaded: async () => {},
        getParser: () => null,
      },
      workspaceManager: {
        getWorkspaceIndex: () => null,
        getHandlerForUri: () => null,
      },
      validationService: {
        lastIndexedText: new Map(),
      },
      documentManager: {
        documents: new Map(),
        documentTrees: new Map(),
      },
      diagramService: {
        handleGetDiagramData: async () => ({
          nodes: [
            { id: "R1", label: "R1", x: 20, y: 20, width: 40, height: 24 },
            { id: "C1", label: "C1", x: 110, y: 20, width: 40, height: 24 },
          ],
          edges: [{ id: "e1", source: { cell: "R1" }, target: { cell: "C1" } }],
        }),
        getDiagramDispatch: () => ({}),
      },
    };

    registerDiagramHandlers(mockContext);

    // Pre-populate cadComponentsCache for the 3D item to simulate a CAD-capable language handler
    const uri3d = "file:///__template_preview_arm__/arm.scad";
    const text3d = "cube([10, 10, 10]);";
    cadComponentsCache.set(uri3d, {
      version: `idx:${text3d.length}:${(() => {
        let h = 5381;
        for (let i = 0; i < text3d.length; i++) h = ((h << 5) + h + text3d.charCodeAt(i)) | 0;
        return h >>> 0;
      })()}`,
      data: [
        {
          name: "cube_1",
          cad: { uri: "scad://cube_1", position: [0, 0, 0] },
          proceduralMesh: { vertices: box.vertices, indices: box.indices, color: [0.3, 0.7, 0.9, 1] },
          sourceMetadata: { primitiveType: "cube" },
        },
      ],
    });

    const previewHandler = handlers.get("modelscript/getDiagramPreviewSvgs");
    assert.ok(previewHandler, "Expected getDiagramPreviewSvgs handler");

    const res = await previewHandler({
      isDark: true,
      items: [
        { id: "has_both", uri: uri3d, languageId: "scad", documentText: text3d, prefer3d: true },
        {
          id: "only_2d",
          uri: "file:///__template_preview_rc__/rc.mo",
          languageId: "modelica",
          documentText: "model RC end RC;",
          prefer3d: true,
        },
      ],
    });

    assert.ok(res.previews.has_both, "Expected preview for 3D+2D item");
    assert.equal(res.previews.has_both.is3d, true, "Expected 3D preview to be preferred when CAD components exist");
    assert.ok(res.previews.has_both.svg.includes("<polygon "), "Expected 3D polygon SVG");

    assert.ok(res.previews.only_2d, "Expected fallback 2D preview when no CAD components exist");
    assert.equal(res.previews.only_2d.is3d, undefined, "Expected 2D fallback without is3d flag");
    assert.equal(res.previews.only_2d.nodeCount, 2);
  });
});
