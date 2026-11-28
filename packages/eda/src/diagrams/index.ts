// SPDX-License-Identifier: AGPL-3.0-or-later

import { edifToDigitalIr } from "../ir/extract-edif.js";
import { verilogToDigitalIr } from "../ir/extract-verilog.js";
import { vhdlToDigitalIr } from "../ir/extract-vhdl.js";
import type { DigitalSourceLanguage } from "../ir/types.js";
import { buildFsmDiagramData, type FsmDiagramOptions } from "./fsm.js";
import { buildSchematicDiagramData, type EdaDiagramData, type SchematicDiagramOptions } from "./schematic.js";

export { buildFsmDiagramData, type FsmDiagramOptions } from "./fsm.js";
export {
  buildEdaSchematicFromSource,
  buildSchematicDiagramData,
  type EdaDiagramData,
  type EdaDiagramEdge,
  type EdaDiagramNode,
  type SchematicDiagramOptions,
} from "./schematic.js";

/**
 * Unified LSP/Editor entry point: builds either an FSM state-transition diagram
 * (when `diagramType === "fsm"` and an FSM is present) or an RTL/gate schematic diagram.
 */
export function buildEdaDiagramData(
  source: string,
  dialect: DigitalSourceLanguage,
  diagramType?: string,
  options?: SchematicDiagramOptions & FsmDiagramOptions,
): EdaDiagramData {
  const design =
    dialect === "verilog"
      ? verilogToDigitalIr(source)
      : dialect === "vhdl"
        ? vhdlToDigitalIr(source)
        : edifToDigitalIr(source);

  const requested = (diagramType ?? "").toLowerCase();
  if (requested === "fsm") {
    const fsm = design.modules.flatMap((m) => m.fsms)[0];
    if (fsm) {
      return buildFsmDiagramData(fsm, options);
    }
  }

  return buildSchematicDiagramData(design, options);
}
