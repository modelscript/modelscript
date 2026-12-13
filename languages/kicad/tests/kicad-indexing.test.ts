// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { kicadLanguage } from "../src/language.js";

const SAMPLE_SCH = `(kicad_sch (version 20231120) (generator "eeschema")
  (lib_symbols
    (symbol "Connector:Conn_01x04"
      (symbol "Conn_01x04_1_1"
        (pin passive line (at 0 2.54 0) (length 2.54) (name "Pin_1") (number "1"))
        (pin passive line (at 0 0 0) (length 2.54) (name "Pin_2") (number "2"))
        (pin passive line (at 0 -2.54 0) (length 2.54) (name "Pin_3") (number "3"))
        (pin passive line (at 0 -5.08 0) (length 2.54) (name "Pin_4") (number "4"))
      )
    )
    (symbol "Device:Fuse"
      (symbol "Fuse_1_1"
        (pin passive line (at -5.08 0 0) (length 2.54) (name "1") (number "1"))
        (pin passive line (at 5.08 0 0) (length 2.54) (name "2") (number "2"))
      )
    )
  )

  (wire (pts (xy 100 97.46) (xy 110 97.46)))
  (wire (pts (xy 100 100) (xy 110 100)))
  (wire (pts (xy 100 102.54) (xy 110 102.54)))
  (wire (pts (xy 100 105.08) (xy 110 105.08)))
  (label "VBAT_KL15" (at 110 97.46 0))
  (label "GND" (at 110 100 0))
  (label "CAN_H" (at 110 102.54 0))
  (label "CAN_L" (at 110 105.08 0))

  (symbol (lib_id "Connector:Conn_01x04") (at 100 100 0)
    (property "Reference" "J1")
    (property "Value" "BMS_Main_Header")
    (property "Footprint" "Connector_Molex:Molex_NanoFit_1x04")
    (property "ASIL" "ASIL-D")
  )

  (wire (pts (xy 134.92 97.46) (xy 150 97.46)))
  (label "VBAT_KL15" (at 150 97.46 0))
  (symbol (lib_id "Device:Fuse") (at 140 97.46 0)
    (property "Reference" "F1")
    (property "Value" "15A")
    (property "ASIL" "ASIL-D")
  )

  (symbol (lib_id "Device:Fuse") (at 160 97.46 0)
    (property "Reference" "F2")
    (property "Value" "500 mA")
    (property "asil" "qm")
  )

  (symbol (lib_id "power:GND") (at 110 100 0)
    (property "Reference" "#PWR01")
    (property "Value" "GND")
  )
)`;

describe("KiCad Schematic Correspondence Indexing (@modelscript/kicad)", () => {
  it("indexes components, fuses, ASIL safety levels, resolved nets, and child Pin symbols", () => {
    const ws = new UnifiedWorkspace(kicadLanguage);
    ws.setDocument("bms_ecu.kicad_sch", SAMPLE_SCH);

    // Power symbols (#PWR*) are skipped
    assert.equal(ws.findSymbolsByName("#PWR01").length, 0);

    const j1 = ws.findSymbolsByName("J1")[0]!;
    assert.ok(j1);
    const j1Meta = j1.metadata as Record<string, unknown>;
    assert.equal(j1Meta["safetyLevel"], "ASIL-D");
    assert.deepEqual((j1Meta["nets"] as string[]).sort(), ["CAN_H", "CAN_L", "GND", "VBAT_KL15"]);

    const j1Pin3 = ws.findSymbolsByName("J1.3")[0]!;
    assert.ok(j1Pin3);
    assert.equal(j1Pin3.kind, "Pin");
    assert.equal(j1Pin3.ruleName, "Pin");
    const j1Pin3Meta = j1Pin3.metadata as Record<string, unknown>;
    assert.equal(j1Pin3Meta["connector"], "J1");
    assert.equal(j1Pin3Meta["pin"], "3");
    assert.equal(j1Pin3Meta["net"], "CAN_H");
    assert.equal(j1Pin3Meta["isPort"], true);
    assert.equal(j1Pin3Meta["role"], "connector_pin");
    assert.equal(j1Pin3Meta["safetyLevel"], "ASIL-D");

    const f1 = ws.findSymbolsByName("F1")[0]!;
    const f1Meta = f1.metadata as Record<string, unknown>;
    assert.equal(f1Meta["ratingA"], 15);
    assert.equal(f1Meta["role"], "protection_limiter");
    assert.deepEqual(f1Meta["sharedResources"], ["F1"]);
    assert.equal(f1Meta["safetyLevel"], "ASIL-D");
    assert.deepEqual(f1Meta["nets"], ["VBAT_KL15"]);

    const f2 = ws.findSymbolsByName("F2")[0]!;
    const f2Meta = f2.metadata as Record<string, unknown>;
    assert.equal(f2Meta["ratingA"], 0.5);
    assert.equal(f2Meta["safetyLevel"], "QM");
  });

  it("indexes hierarchical_label and global_label ports for multi-sheet schematic connectivity", () => {
    const sheetSch = `
      (kicad_sch
        (version 20231120)
        (hierarchical_label "CELL_TEMP_BUS" (shape input) (at 100 100 0))
        (global_label "VBAT_KL15" (shape bidirectional) (at 120 100 0))
        (label "LOCAL_NET" (at 140 100 0))
      )
    `;

    const ws = new UnifiedWorkspace();
    ws.registerLanguage(kicadLanguage);
    ws.indexDocumentText("subsheet.kicad_sch", sheetSch);

    const hLabels = ws.findSymbolsByName("CELL_TEMP_BUS");
    assert.equal(hLabels.length, 1);
    const hMeta = hLabels[0]!.metadata as Record<string, unknown>;
    assert.equal(hLabels[0]!.kind, "Port");
    assert.equal(hMeta["net"], "CELL_TEMP_BUS");
    assert.equal(hMeta["isPort"], true);
    assert.equal(hMeta["role"], "hierarchical_port");

    const gLabels = ws.findSymbolsByName("VBAT_KL15");
    assert.equal(gLabels.length, 1);
    assert.equal((gLabels[0]!.metadata as Record<string, unknown>)["labelKind"], "global_label");

    // Sheet-local labels are not exported as inter-sheet hierarchical ports
    assert.equal(ws.findSymbolsByName("LOCAL_NET").length, 0);
  });
});
