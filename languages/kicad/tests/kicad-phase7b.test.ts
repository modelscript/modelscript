// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEFAULT_DESIGN_RULES, runDRC } from "@modelscript/eda/ecad";
import { pairwiseNetKey } from "@modelscript/eda/ecad/engine/drc";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  hydrateSchematicLibSymbols,
  loadKiCadFootprintFromFile,
  loadKiCadSymbolLibraryFromFile,
  parseKiCadLibTable,
  resolveKiCadLibUri,
} from "../src/lib-table.js";
import { lintKiCadBoard, lintKiCadSchematic } from "../src/lints/index.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";
import { evaluateKiCadDruCondition, parseKiCadDru, resolveKiCadDruPairwiseClearance } from "../src/project.js";
import { extractSchematicNetlist } from "../src/schematic-netlist.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const tempDirs: string[] = [];

function makeWorkspaceTempDir(): string {
  const dir = fs.mkdtempSync(path.join(__dirname, ".tmp-phase7b-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@modelscript/kicad — Phase 7B (Lib Hydration, Pairwise DRU/DRC, Silkscreen & Mask Bridge, K3009/K5003)", () => {
  it("resolves KiCad library URI variables from explicit vars and process.env", () => {
    const prevEnv = process.env["KICAD8_SYMBOL_DIR"];
    process.env["KICAD8_SYMBOL_DIR"] = "/opt/kicad8/symbols";
    try {
      assert.strictEqual(
        resolveKiCadLibUri("${KIPRJMOD}/libs/custom.kicad_sym", { KIPRJMOD: "/proj/board1" }),
        "/proj/board1/libs/custom.kicad_sym",
      );
      assert.strictEqual(
        resolveKiCadLibUri("${KICAD8_SYMBOL_DIR}/Device.kicad_sym"),
        "/opt/kicad8/symbols/Device.kicad_sym",
      );
      // Explicit vars override process.env
      assert.strictEqual(
        resolveKiCadLibUri("${KICAD8_SYMBOL_DIR}/Device.kicad_sym", { KICAD8_SYMBOL_DIR: "/override/syms" }),
        "/override/syms/Device.kicad_sym",
      );
      assert.strictEqual(
        resolveKiCadLibUri("${KICAD7_FOOTPRINT_DIR}/R.pretty", { KICAD7_FOOTPRINT_DIR: "/k7/fp" }),
        "/k7/fp/R.pretty",
      );
      assert.strictEqual(
        resolveKiCadLibUri("${CUSTOM_LIB_ROOT}/${SUB}.kicad_sym", { CUSTOM_LIB_ROOT: "/libs", SUB: "Analog" }),
        "/libs/Analog.kicad_sym",
      );
      assert.strictEqual(resolveKiCadLibUri("${UNSET_VAR}/foo.kicad_sym"), "${UNSET_VAR}/foo.kicad_sym");
    } finally {
      if (prevEnv === undefined) delete process.env["KICAD8_SYMBOL_DIR"];
      else process.env["KICAD8_SYMBOL_DIR"] = prevEnv;
    }
  });

  it("loads .kicad_sym / .kicad_mod safely and hydrates schematic symbols for netlisting & ERC", () => {
    const tmpDir = makeWorkspaceTempDir();
    const symPath = path.join(tmpDir, "CustomLib.kicad_sym");
    const modPath = path.join(tmpDir, "R_Custom.kicad_mod");

    assert.deepStrictEqual(loadKiCadSymbolLibraryFromFile(path.join(tmpDir, "missing.kicad_sym")), []);
    assert.strictEqual(loadKiCadFootprintFromFile(path.join(tmpDir, "missing.kicad_mod")), null);

    fs.writeFileSync(
      symPath,
      `(kicad_symbol_lib (version 20231120) (generator "kicad_symbol_editor")
        (symbol "MyDriver"
          (symbol "MyDriver_1_1"
            (pin output line (at -5.08 0 0) (length 2.54) (name "OUT" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
          )
        )
        (symbol "MyLoad"
          (symbol "MyLoad_1_1"
            (pin input line (at -5.08 0 0) (length 2.54) (name "IN" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
            (pin passive line (at 5.08 0 180) (length 2.54) (name "GND" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
          )
        )
      )`,
      "utf8",
    );

    fs.writeFileSync(
      modPath,
      `(footprint "Custom:R_Custom" (layer "F.Cu")
        (property "Reference" "R1")
        (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
        (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
      )`,
      "utf8",
    );

    const loadedSyms = loadKiCadSymbolLibraryFromFile(symPath);
    assert.strictEqual(loadedSyms.length, 2);
    const loadedFp = loadKiCadFootprintFromFile(modPath);
    assert(loadedFp);
    assert.strictEqual(loadedFp.libId, "Custom:R_Custom");
    assert.strictEqual(loadedFp.pads.length, 2);

    const libTable = parseKiCadLibTable(`(sym_lib_table
      (version 7)
      (lib (name "CustomLib")(type "KiCad")(uri "\${KIPRJMOD}/CustomLib.kicad_sym")(options "")(descr ""))
    )`);

    // Schematic references CustomLib:MyDriver and CustomLib:MyLoad without embedded lib_symbols
    // U1 at (100, 100) -> pin 1 at (100 - 5.08, 100) = (94.92, 100)
    // U2 at (120, 100) -> pin 1 at (120 - 5.08, 100) = (114.92, 100), pin 2 at (125.08, 100)
    const rawSch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (generator "eeschema")
      (symbol (lib_id "CustomLib:MyDriver") (at 100 100 0) (unit 1)
        (property "Reference" "U1") (property "Value" "DRV")
      )
      (symbol (lib_id "CustomLib:MyLoad") (at 120 100 0) (unit 1)
        (property "Reference" "U2") (property "Value" "LOAD")
      )
      (wire (pts (xy 94.92 100) (xy 114.92 100)))
    )`);

    // Before hydration: unresolved K2003 and no pins
    assert(lintKiCadSchematic(rawSch).some((d) => d.code === "K2003"));
    assert.strictEqual(rawSch.symbols[0]!.pins.length, 0);

    const hydrated = hydrateSchematicLibSymbols(rawSch, libTable, { KIPRJMOD: tmpDir });
    assert(hydrated.libSymbols["CustomLib:MyDriver"]);
    assert(hydrated.libSymbols["CustomLib:MyLoad"]);
    assert.strictEqual(hydrated.symbols[0]!.pins.length, 1);
    assert.strictEqual(hydrated.symbols[1]!.pins.length, 2);
    assert(Math.abs(hydrated.symbols[0]!.pins[0]!.sheetPos[0] - 94.92) < 1e-6);
    assert(Math.abs(hydrated.symbols[1]!.pins[0]!.sheetPos[0] - 114.92) < 1e-6);

    const { netlist, pinNetMap } = extractSchematicNetlist(hydrated);
    assert.strictEqual(pinNetMap.get("U1.1"), pinNetMap.get("U2.1"));
    assert(netlist.nets.some((n) => n.pins.some((p) => p.name === "U1.1") && n.pins.some((p) => p.name === "U2.1")));

    const erc = lintKiCadSchematic(hydrated);
    assert(!erc.some((d) => d.code === "K2003"), "Hydrated symbols must not report K2003");
    // U2.2 is passive and left unconnected -> ERC should detect K3002 on U2.2
    assert(erc.some((d) => d.code === "K3002" && d.message.includes("U2.2")));
  });

  it("evaluates pairwise DRU conditions with ctxB and resolves symmetric clearance & severity", () => {
    assert.strictEqual(
      evaluateKiCadDruCondition(
        "A.NetClass == 'HV' && B.NetClass == 'LV'",
        { netClass: "HV", layer: "F.Cu" },
        { netClass: "LV", layer: "F.Cu" },
      ),
      true,
    );
    assert.strictEqual(
      evaluateKiCadDruCondition(
        "A.NetClass == 'HV' && B.NetClass == 'LV'",
        { netClass: "LV", layer: "F.Cu" },
        { netClass: "HV", layer: "F.Cu" },
      ),
      false,
    );
    assert.strictEqual(
      evaluateKiCadDruCondition(
        "A.insideArea('BGA') && B.inArea('HV_ZONE')",
        { netClass: "SIG", areas: ["BGA"] },
        { netClass: "HV", areas: ["HV_ZONE"] },
      ),
      true,
    );
    // Single-context backward compatibility
    assert.strictEqual(evaluateKiCadDruCondition("B.NetClass == 'HV'", { netClass: "HV" }), true);

    const dru = parseKiCadDru(`(version 1)
      (rule "Ignored Huge Clearance"
        (severity ignore)
        (condition "A.NetClass == 'HV' && B.NetClass == 'LV'")
        (constraint clearance (min 5.0mm))
      )
      (rule "HV to LV Creepage"
        (severity warning)
        (condition "A.NetClass == 'HV' && B.NetClass == 'LV'")
        (constraint clearance (min 1.25mm))
      )
      (rule "HV to HV Clearance"
        (severity error)
        (condition "A.NetClass == 'HV' && B.NetClass == 'HV'")
        (constraint clearance (min 0.6mm))
      )
    `);

    // Symmetric matching regardless of A/B argument order
    const ab = resolveKiCadDruPairwiseClearance(dru, { netClass: "HV" }, { netClass: "LV" }, 0.2);
    const ba = resolveKiCadDruPairwiseClearance(dru, { netClass: "LV" }, { netClass: "HV" }, 0.2);
    assert.strictEqual(ab.clearanceMm, 1.25);
    assert.strictEqual(ab.severity, "warning");
    assert.strictEqual(ab.ruleName, "HV to LV Creepage");
    assert.deepStrictEqual(ba, ab);

    // Non-matching pair falls back to base clearance
    const nomatch = resolveKiCadDruPairwiseClearance(dru, { netClass: "Default" }, { netClass: "LV" }, 0.2);
    assert.strictEqual(nomatch.clearanceMm, 0.2);
    assert.strictEqual(nomatch.ruleName, undefined);
  });

  it("enforces pairwiseClearances, silkscreenSegments, and solderMaskMinBridgeMm in runDRC", () => {
    assert.strictEqual(pairwiseNetKey("LV", "HV"), "HV|LV");
    assert.strictEqual(pairwiseNetKey("HV", "LV"), "HV|LV");

    // 1. Pairwise clearances on trace-to-trace, trace-to-pad, and pad-to-pad
    const pairwiseClearances = new Map<string, number>([[pairwiseNetKey("HV", "LV"), 0.8]]);
    const clrRes = runDRC({
      traces: [
        {
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
          ],
          width: 0.2,
          layer: "TopCopper",
          netId: "HV",
          selected: false,
        },
        {
          points: [
            { x: 0, y: 0.6 },
            { x: 10, y: 0.6 },
          ],
          width: 0.2,
          layer: "TopCopper",
          netId: "LV",
          selected: false,
        }, // 0.4mm < 0.8mm
      ],
      pads: [
        {
          center: { x: 20, y: 0 },
          width: 1.0,
          height: 1.0,
          shape: "rect",
          layer: "TopCopper",
          netId: "HV",
          component: "R1",
          pinName: "1",
          selected: false,
        },
        {
          center: { x: 21.5, y: 0 }, // 0.5mm edge gap < 0.8mm
          width: 1.0,
          height: 1.0,
          shape: "rect",
          layer: "TopCopper",
          netId: "LV",
          component: "R2",
          pinName: "1",
          selected: false,
        },
      ],
      vias: [],
      boardOutline: [],
      rules: DEFAULT_DESIGN_RULES,
      expectedNets: new Map(),
      pairwiseClearances,
    });
    const clrViolations = clrRes.violations.filter((v) => v.rule === "copper-clearance");
    assert.strictEqual(clrViolations.length, 2);

    // 2. Silkscreen-over-pad & solder-mask-bridge checks
    const fabRes = runDRC({
      traces: [],
      pads: [
        {
          center: { x: 0, y: 0 },
          width: 0.6,
          height: 1.0,
          shape: "rect",
          layer: "TopCopper",
          netId: "N1",
          component: "U1",
          pinName: "1",
          selected: false,
        },
        {
          // Edge distance = 0.8 - 0.6 = 0.20mm; default 2 * 0.05 = 0.10mm -> bridge = 0.10mm (< 0.12mm)
          center: { x: 0.8, y: 0 },
          width: 0.6,
          height: 1.0,
          shape: "rect",
          layer: "TopCopper",
          netId: "N2",
          component: "U1",
          pinName: "2",
          selected: false,
        },
        {
          // Non-plated hole: must not trigger silkscreen-over-pad
          center: { x: 10, y: 0 },
          width: 1.0,
          height: 1.0,
          shape: "circle",
          layer: "TopCopper",
          netId: "",
          component: "H1",
          pinName: "1",
          selected: false,
          type: "np_thru",
        },
        {
          // Bottom SMD pad: must not trigger TopSilkscreen segment
          center: { x: 20, y: 0 },
          width: 1.0,
          height: 1.0,
          shape: "rect",
          layer: "BottomCopper",
          netId: "N3",
          component: "R9",
          pinName: "1",
          selected: false,
        },
      ],
      vias: [],
      boardOutline: [],
      rules: DEFAULT_DESIGN_RULES,
      expectedNets: new Map(),
      silkscreenSegments: [
        { layer: "TopSilkscreen", start: { x: -2, y: 0 }, end: { x: 0, y: 0 }, width: 0.15 }, // hits U1.1
        { layer: "TopSilkscreen", start: { x: 9, y: 0 }, end: { x: 11, y: 0 }, width: 0.15 }, // over np_thru H1.1 -> ignored
        { layer: "TopSilkscreen", start: { x: 19, y: 0 }, end: { x: 21, y: 0 }, width: 0.15 }, // opposite side of R9.1 -> ignored
      ],
      solderMaskMinBridgeMm: 0.12,
    });

    const silkViolations = fabRes.violations.filter((v) => v.rule === "silkscreen-over-pad");
    assert.strictEqual(silkViolations.length, 1);
    assert.strictEqual(silkViolations[0]!.severity, "warning");
    assert(silkViolations[0]!.affectedObjects.includes("U1"));

    const maskViolations = fabRes.violations.filter((v) => v.rule === "solder-mask-bridge");
    assert.strictEqual(maskViolations.length, 1);
    assert.strictEqual(maskViolations[0]!.severity, "warning");
  });

  it("emits K3009 for incomplete multi-unit symbols and K5003 for unpoured copper zones", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (generator "eeschema")
      (lib_symbols
        (symbol "Logic:DualGate"
          (symbol "DualGate_1_1"
            (pin input line (at -5.08 0 0) (length 2.54) (name "A1" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
          )
          (symbol "DualGate_2_1"
            (pin input line (at -5.08 0 0) (length 2.54) (name "A2" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
          )
        )
      )
      (symbol (lib_id "Logic:DualGate") (at 50 50 0) (unit 1)
        (property "Reference" "U1") (property "Value" "74HC00")
      )
      (symbol (lib_id "Logic:DualGate") (at 80 50 0) (unit 1)
        (property "Reference" "U2") (property "Value" "74HC00")
      )
      (symbol (lib_id "Logic:DualGate") (at 80 70 0) (unit 2)
        (property "Reference" "U2") (property "Value" "74HC00")
      )
    )`);

    const schDiags = lintKiCadSchematic(sch);
    const k3009 = schDiags.filter((d) => d.code === "K3009");
    assert.strictEqual(k3009.length, 1);
    assert.strictEqual(k3009[0]!.severity, "warning");
    assert(k3009[0]!.message.includes("U1"));

    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (net 2 "VCC")
      (gr_rect (start 0 0) (end 50 50) (layer "Edge.Cuts"))
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (polygon (pts (xy 2 2) (xy 20 2) (xy 20 20) (xy 2 20)))
      )
      (zone (net 2) (net_name "VCC") (layer "B.Cu")
        (polygon (pts (xy 25 2) (xy 45 2) (xy 45 20) (xy 25 20)))
        (filled_polygon (layer "B.Cu") (pts (xy 25 2) (xy 45 2) (xy 45 20) (xy 25 20)))
      )
    )`);

    const boardDiags = lintKiCadBoard(board);
    const k5003 = boardDiags.filter((d) => d.code === "K5003");
    assert.strictEqual(k5003.length, 1);
    assert.strictEqual(k5003[0]!.severity, "warning");
    assert(k5003[0]!.message.includes("GND"));
  });
});
