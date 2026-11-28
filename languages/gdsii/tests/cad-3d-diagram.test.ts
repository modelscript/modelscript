// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { extractGdsiiCadComponents } from "../src/cad/index.js";
import { buildGdsiiDiagramData } from "../src/diagram/index.js";
import { encodeGdsiiBinary } from "../src/parser/binary-stream.js";
import { encodeGdsiiBinaryEnvelope, parseGdsii, parseGdsiiAscii } from "../src/parser/index.js";
import type { GdsiiLibrary } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRAM_4X4_PATH = path.resolve(__dirname, "../examples/05-sram-4x4-subarray/sram_4x4.gds");

describe("GDSII Editor 3D CAD Extraction, 2D Diagram & Binary Envelope", () => {
  it("round-trips binary GDSII bytes through # GDSII_BINARY_BASE64 editor envelopes", () => {
    const asciiLib = parseGdsiiAscii(fs.readFileSync(SRAM_4X4_PATH, "utf-8"));
    const bin = encodeGdsiiBinary(asciiLib);
    const envelope = encodeGdsiiBinaryEnvelope(bin, "sram_4x4.gds");
    assert.ok(envelope.startsWith("# GDSII_BINARY_BASE64 (sram_4x4.gds)"));

    const decoded = parseGdsii(envelope);
    assert.equal(decoded.name, asciiLib.name);
    assert.equal(decoded.structures.length, asciiLib.structures.length);
  });

  it("extracts merged per-layer 3D CadComponents with valid triangulated meshes and substrate", () => {
    const text = fs.readFileSync(SRAM_4X4_PATH, "utf-8");
    const comps = extractGdsiiCadComponents(text);

    assert.ok(comps.length >= 6, `Expected substrate + >=5 layers, got ${comps.length}`);
    assert.equal(comps[0]!.shapeType, "gdsii_substrate");
    assert.equal(comps[0]!.name, "Silicon_Substrate");

    const layerComps = comps.slice(1);
    assert.ok(layerComps.every((c) => c.shapeType === "gdsii_layer"));

    for (const comp of comps) {
      const { vertices, indices, normals } = comp.proceduralMesh;
      assert.ok(vertices.length >= 9);
      assert.equal(vertices.length, normals.length);
      assert.equal(indices.length % 3, 0);
      const vCount = vertices.length / 3;
      for (const idx of indices) {
        assert.ok(idx >= 0 && idx < vCount, `Index ${idx} out of bounds [0, ${vCount})`);
      }
      for (const v of vertices) {
        assert.ok(Number.isFinite(v));
      }
      for (const n of normals) {
        assert.ok(Number.isFinite(n));
      }
    }
  });

  it("triangulates concave L-shaped polygons cleanly during 3D extrusion", () => {
    const concaveLib: GdsiiLibrary = {
      version: 600,
      name: "CONCAVE_TEST",
      units: { dbUnitInUserUnits: 1e-3, dbUnitInMeters: 1e-9 },
      structures: [
        {
          name: "L_SHAPE",
          elements: [
            {
              kind: "boundary",
              layer: 5,
              datatype: 0,
              xy: [
                { x: 0, y: 0 },
                { x: 1000, y: 0 },
                { x: 1000, y: 300 },
                { x: 300, y: 300 },
                { x: 300, y: 1000 },
                { x: 0, y: 1000 },
                { x: 0, y: 0 },
              ],
            },
          ],
        },
      ],
    };

    const comps = extractGdsiiCadComponents(concaveLib);
    const metal1 = comps.find((c) => c.name === "L5_METAL1");
    assert.ok(metal1);
    // 6-vertex polygon: top cap (4 tris = 12 indices) + bottom cap (4 tris = 12) + 6 side quads (12 tris = 36) = 60 indices
    assert.equal(metal1.proceduralMesh.indices.length, 60);
  });

  it("builds 2D DiagramData with embedded die-shot PNG, layer stack legend, and cell hierarchy", () => {
    const text = fs.readFileSync(SRAM_4X4_PATH, "utf-8");
    const diagram = buildGdsiiDiagramData(text, { dieImageSize: 256 });

    const dieNode = diagram.nodes.find((n) => n.id === "gdsii_die_shot");
    assert.ok(dieNode);
    const markupJson = JSON.stringify(dieNode.markup);
    assert.ok(markupJson.includes("data:image/png;base64,"));

    const layerNodes = diagram.nodes.filter((n) => n.id.startsWith("gdsii_layer_"));
    assert.ok(layerNodes.length >= 5);

    const structNodes = diagram.nodes.filter((n) => n.id.startsWith("gdsii_struct_"));
    assert.equal(structNodes.length, 3);
    assert.ok(diagram.edges.length >= 2);
  });
});
