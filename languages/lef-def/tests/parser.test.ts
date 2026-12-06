// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseLefDef } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/lef-def — Cleanroom Parser", () => {
  it("parses Example 1 (inv.lef) units, metal1 layer, and INVX1 macro with pins", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-inv-cell", "inv.lef"), "utf8");
    const program = parseLefDef(src, "inv.lef");

    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.format, "lef");
    assert.strictEqual(program.version, "5.8");
    assert.strictEqual(program.units?.databaseMicrons, 1000);
    assert.strictEqual(program.hasEndLibrary, true);

    assert.strictEqual(program.layers.length, 1);
    const layer = program.layers[0];
    assert.ok(layer);
    assert.strictEqual(layer.name, "metal1");
    assert.strictEqual(layer.type, "ROUTING");
    assert.strictEqual(layer.width, 0.14);
    assert.strictEqual(layer.pitch, 0.28);
    assert.strictEqual(layer.hasEnd, true);

    assert.strictEqual(program.macros.length, 1);
    const macro = program.macros[0];
    assert.ok(macro);
    assert.strictEqual(macro.name, "INVX1");
    assert.strictEqual(macro.className, "CORE");
    assert.deepStrictEqual(macro.size, { width: 0.56, height: 2.8 });
    assert.strictEqual(macro.hasEnd, true);
    assert.strictEqual(macro.pins.length, 2);
    assert.strictEqual(macro.pins[0]?.name, "A");
    assert.strictEqual(macro.pins[0]?.direction, "INPUT");
    assert.strictEqual(macro.pins[1]?.name, "Y");
    assert.strictEqual(macro.pins[1]?.direction, "OUTPUT");
  });

  it("parses Example 2 (chip.def) design, die area, components, and nets", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-top-floorplan", "chip.def"), "utf8");
    const program = parseLefDef(src, "chip.def");

    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.format, "def");
    assert.strictEqual(program.version, "5.8");
    assert.strictEqual(program.designName, "mini_alu");
    assert.strictEqual(program.units?.distanceMicrons, 1000);
    assert.deepStrictEqual(program.dieArea, [
      { x: 0, y: 0 },
      { x: 50000, y: 50000 },
    ]);

    assert.strictEqual(program.componentsDeclaredCount, 2);
    assert.strictEqual(program.componentsHasEnd, true);
    assert.strictEqual(program.components.length, 2);
    assert.strictEqual(program.components[0]?.instanceName, "u0");
    assert.strictEqual(program.components[0]?.macroName, "INVX1");
    assert.strictEqual(program.components[0]?.placementStatus, "PLACED");
    assert.deepStrictEqual(program.components[0]?.location, { x: 1000, y: 2000 });
    assert.strictEqual(program.components[0]?.orientation, "N");

    assert.strictEqual(program.netsDeclaredCount, 1);
    assert.strictEqual(program.netsHasEnd, true);
    assert.strictEqual(program.nets.length, 1);
    assert.strictEqual(program.nets[0]?.name, "n_mid");
    assert.strictEqual(program.nets[0]?.connections.length, 2);
    assert.strictEqual(program.nets[0]?.connections[0]?.instanceName, "u0");
    assert.strictEqual(program.nets[0]?.connections[0]?.pinName, "Y");
    assert.strictEqual(program.hasEndDesign, true);
  });

  it("parses VIA, SITE, OBS, and DEF PINS blocks accurately", () => {
    const src = `
      VERSION 5.8 ;
      SITE core
        CLASS CORE ;
        SYMMETRY Y ;
        SIZE 0.28 BY 2.80 ;
      END core
      VIA via12 DEFAULT
        LAYER metal1 ;
          RECT -0.07 -0.07 0.07 0.07 ;
      END via12
      MACRO BUFX2
        CLASS CORE ;
        SIZE 0.84 BY 2.80 ;
        OBS
          LAYER metal1 ;
            RECT 0.1 0.1 0.7 2.7 ;
        END
      END BUFX2
      END LIBRARY
    `;
    const program = parseLefDef(src, "cells.lef");
    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.sites.length, 1);
    assert.strictEqual(program.sites[0]?.name, "core");
    assert.deepStrictEqual(program.sites[0]?.size, { width: 0.28, height: 2.8 });
    assert.strictEqual(program.vias.length, 1);
    assert.strictEqual(program.vias[0]?.isDefault, true);
    assert.strictEqual(program.vias[0]?.layers[0]?.rects.length, 1);
    assert.strictEqual(program.macros[0]?.obs.length, 1);
  });
});
