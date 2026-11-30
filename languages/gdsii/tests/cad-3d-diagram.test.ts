// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { extractGdsiiCadComponents, extractGdsiiCadScene, extractGdsiiCameraTour } from "../src/cad/index.js";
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

  it("generates a Pentium-style bottom-up per-layer continuous corridor flythrough tour", () => {
    const text = fs.readFileSync(SRAM_4X4_PATH, "utf-8");
    const scene = extractGdsiiCadScene(text);
    const tour = extractGdsiiCameraTour(text);

    assert.ok(scene.tour);
    assert.ok(tour);
    assert.equal(tour.id, scene.tour.id);
    assert.equal(tour.sourceFormat, "gdsii");
    assert.equal(tour.loop, true);
    assert.ok(tour.stops.length >= 10, `Expected >= 10 corridor tour stops, got ${tour.stops.length}`);

    assert.equal(tour.stops[0]!.id, "gdsii-die-overview");
    assert.equal(tour.stops[tour.stops.length - 1]!.id, "gdsii-reverse-orbit");

    const entryStops = tour.stops.filter((s) => s.id.startsWith("gdsii-layer-") && s.id.endsWith("-entry"));
    const midStops = tour.stops.filter((s) => s.id.startsWith("gdsii-layer-") && s.id.endsWith("-mid"));
    const exitStops = tour.stops.filter((s) => s.id.startsWith("gdsii-layer-") && s.id.endsWith("-exit"));
    assert.equal(entryStops.length, 5);
    assert.equal(midStops.length, 5);
    assert.equal(exitStops.length, 5);

    // First featured layer peels back upper metal layers while top metal shows full stack
    const firstEntry = entryStops[0]!;
    assert.ok(firstEntry.partVisibility, "First layer pass should peel back upper layers");
    assert.equal(firstEntry.partVisibility["L7_METAL2"], "hidden");
    assert.equal(firstEntry.partVisibility["Silicon_Substrate"], undefined);
    const lastEntry = entryStops[entryStops.length - 1]!;
    assert.equal(lastEntry.highlightComponent, "L7_METAL2");
    assert.equal(lastEntry.partVisibility, undefined);

    // All corridor waypoints run continuously (holdSec === 0) from end to end
    for (let i = 0; i < entryStops.length; i++) {
      const en = entryStops[i]!;
      const md = midStops[i]!;
      const ex = exitStops[i]!;
      assert.equal(en.holdSec, 0);
      assert.equal(md.holdSec, 0);
      assert.equal(ex.holdSec, 0);
      assert.equal(md.easing, "linear");
      const travelSpan = Math.hypot(ex.position[0] - en.position[0], ex.position[2] - en.position[2]);
      assert.ok(travelSpan > 15, `Expected end-to-end die traversal > 15 units, got ${travelSpan}`);
    }

    for (const stop of tour.stops) {
      assert.ok(stop.label.length > 0);
      assert.ok(stop.durationSec > 0);
      for (const coord of [...stop.position, ...stop.target]) {
        assert.ok(Number.isFinite(coord), `Non-finite tour coordinate in stop ${stop.id}`);
      }
    }
  });
});
