// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleApplyCadEdit } from "../src/handlers/cadEditHandler.js";
import type { LspContext } from "../src/lsp-context.js";

function makeMockContext(files: Record<string, { text: string; languageId: string }>): LspContext {
  return {
    documents: {
      get: (uri: string) => {
        const entry = files[uri];
        if (!entry) return undefined;
        return {
          uri,
          languageId: entry.languageId,
          getText: () => entry.text,
        };
      },
    },
    documentManager: {
      documentTrees: new Map(),
    },
    parserService: {
      ensureLanguageParserLoaded: async () => {},
      getParser: () => undefined,
    },
  } as unknown as LspContext;
}

describe("handleApplyCadEdit multi-language 3D gizmo writeback", () => {
  it("writes back Modelica MultiBody gizmo translation and returns lock on expression-driven params", async () => {
    const moSrc = `model Pendulum
  parameter Real L = 1.0;
  Modelica.Mechanics.MultiBody.Parts.BodyBox arm(r={0.5, 0, 0});
  Modelica.Mechanics.MultiBody.Parts.BodyBox lockedArm(r={L, 0, 0});
end Pendulum;`;
    const ctx = makeMockContext({ "file:///pendulum.mo": { text: moSrc, languageId: "modelica" } });

    const okRes = await handleApplyCadEdit(ctx, {
      uri: "file:///pendulum.mo",
      kind: "gizmo",
      payload: {
        componentName: "arm.shape",
        mode: "translate",
        delta: [0.25, 0, -0.5],
        newPosition: [0.75, 0, -0.5],
      },
    });
    assert.strictEqual(okRes.applied, true);
    assert.ok(okRes.updatedSource?.includes("arm(r={0.75, 0, -0.5});"));

    const lockedRes = await handleApplyCadEdit(ctx, {
      uri: "file:///pendulum.mo",
      kind: "gizmo",
      payload: {
        componentName: "lockedArm.shape",
        mode: "translate",
        delta: [0.1, 0, 0],
        newPosition: [1.1, 0, 0],
      },
    });
    assert.strictEqual(lockedRes.applied, false);
    assert.strictEqual(lockedRes.locked, true);
  });

  it("writes back OpenSCAD gizmo translation via ScadPatcher", async () => {
    const scadSrc = `translate([10, 0, 0]) cube([5, 5, 5]);\n`;
    const ctx = makeMockContext({ "file:///part.scad": { text: scadSrc, languageId: "scad" } });

    const res = await handleApplyCadEdit(ctx, {
      uri: "file:///part.scad",
      kind: "gizmo",
      payload: {
        componentName: "cube_1",
        mode: "translate",
        delta: [5, 2, 0],
        newPosition: [15, 2, 0],
        sourceMetadata: {
          translateRange: { startOffset: 0, endOffset: "translate([10, 0, 0])".length },
          primitiveStartOffset: "translate([10, 0, 0]) ".length,
          primitiveEndOffset: "translate([10, 0, 0]) cube([5, 5, 5]);".length,
        },
      },
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource?.includes("translate([15, 2, 0])"));
  });

  it("writes back URDF gizmo translation via @modelscript/urdf", async () => {
    const urdfSrc = `<robot name="bot">
  <link name="base_link"><visual><origin xyz="0 0 0" rpy="0 0 0"/><geometry><box size="1 1 1"/></geometry></visual></link>
</robot>`;
    const ctx = makeMockContext({ "file:///bot.urdf": { text: urdfSrc, languageId: "urdf" } });

    const res = await handleApplyCadEdit(ctx, {
      uri: "file:///bot.urdf",
      kind: "gizmo",
      payload: {
        componentName: "base_link#0",
        mode: "translate",
        delta: [1, 2, -3],
        newPosition: [1, 2, -3],
      },
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource?.includes('xyz="1 3 2"'));
  });

  it("writes back KiCad PCB footprint translation via @modelscript/kicad", async () => {
    const pcbSrc = `(kicad_pcb (version 20240108)
  (footprint "R_0603" (layer "F.Cu") (at 10 20 0) (property "Reference" "R1" (at 0 0 0)))
)`;
    const ctx = makeMockContext({ "file:///board.kicad_pcb": { text: pcbSrc, languageId: "kicad" } });

    const res = await handleApplyCadEdit(ctx, {
      uri: "file:///board.kicad_pcb",
      kind: "gizmo",
      payload: {
        componentName: "pcb_fp_R1",
        mode: "translate",
        delta: [2, 0, 3],
        newPosition: [12, 0, 23],
        sourceMetadata: { refdes: "R1", boardScale: 1 },
      },
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource?.includes("(at 12 23 0)"));
  });

  it("returns applied: false for unsupported read-only formats like STEP", async () => {
    const ctx = makeMockContext({ "file:///part.step": { text: "ISO-10303-21;", languageId: "step" } });
    const res = await handleApplyCadEdit(ctx, {
      uri: "file:///part.step",
      kind: "gizmo",
      payload: { componentName: "body", mode: "translate", delta: [1, 0, 0], newPosition: [1, 0, 0] },
    });
    assert.strictEqual(res.applied, false);
  });
});
