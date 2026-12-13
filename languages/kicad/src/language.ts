// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Language Definition & Registration.
 */

import { IOF_IRIS, language, PHYSICAL_DOMAIN_IRIS } from "@modelscript/dsl";
import { kicadGrammar } from "./grammar/kicad-grammar.js";
import { canIndexKiCadFile, indexKiCadFile } from "./indexing.js";
import { registerBuiltInKiCadLibrarySync } from "./stdlib/kicad-std-lib.js";

export const kicadLanguage = language({
  ontology: {
    classes: {
      SymbolInstance: IOF_IRIS.Component,
      Footprint: IOF_IRIS.Component,
      KiCadSchematic: IOF_IRIS.Assembly,
      KiCadBoard: IOF_IRIS.Assembly,
      Net: IOF_IRIS.SystemInterface,
    },
    ports: {
      Pin: { portClass: IOF_IRIS.Pin, physicalDomain: PHYSICAL_DOMAIN_IRIS.ElectricalPort },
      Pad: { portClass: IOF_IRIS.Pin, physicalDomain: PHYSICAL_DOMAIN_IRIS.ElectricalPort },
    },
  },
  name: "kicad",
  fileExtensions: [".kicad_pcb", ".kicad_sch", ".kicad_sym", ".kicad_mod"],
  maturity: "beta",
  indexing: {
    indexFile: indexKiCadFile,
    canIndex: canIndexKiCadFile,
  },
  word: kicadGrammar.word,
  extras: kicadGrammar.extras,
  lsp: {
    fileExtensions: [".kicad_pcb", ".kicad_sch", ".kicad_sym", ".kicad_mod"],
    folding: ["SExpr"],
    outline: ["SExpr"],
  },
  rules: kicadGrammar.rules,
  ui: {
    toolbarButtons: [
      {
        id: "kicadRunDrc",
        label: "Run PCB DRC / ERC",
        shortLabel: "DRC/ERC",
        tooltip: "Run Design Rule Checks on .kicad_pcb or Electrical Rules Checks on .kicad_sch",
        icon: "shield-check",
        views: ["diagram", "code"],
        targets: ["editor", "vscode"],
        placement: "primary",
        order: 10,
        actionId: "kicad_run_drc",
      },
      {
        id: "kicadParasitics",
        label: "Extract Trace RLGC & Z0",
        shortLabel: "Parasitics",
        tooltip: "Compute microstrip/stripline impedance, lumped RLGC, and IPC-2221 ampacity",
        icon: "pulse",
        views: ["diagram", "code"],
        targets: ["editor", "vscode"],
        placement: "primary",
        order: 20,
        actionId: "kicad_extract_parasitics",
      },
      {
        id: "kicadExportIpc2581",
        label: "Export IPC-2581C / IDX",
        shortLabel: "IPC-2581",
        tooltip: "Export board to IPC-2581C manufacturing XML or IDX v4.0 ECAD-MCAD exchange",
        icon: "export",
        views: ["*"],
        targets: ["editor", "vscode"],
        placement: "overflow",
        order: 30,
        actionId: "kicad_export_ipc2581",
      },
    ],
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInKiCadLibrarySync();
