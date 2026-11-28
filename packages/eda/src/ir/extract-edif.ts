// SPDX-License-Identifier: AGPL-3.0-or-later

import { flattenEdifNetlist, parseEdif, type EdifDocument } from "@modelscript/edif";
import type { DigitalCell, DigitalCellKind, DigitalDesign, DigitalNet, DigitalPort } from "./types.js";

function classifyEdifCellKind(cellName: string): DigitalCellKind {
  const upper = cellName.toUpperCase();
  if (upper.startsWith("NAND")) return "nand";
  if (upper.startsWith("AND")) return "and";
  if (upper.startsWith("NOR")) return "nor";
  if (upper.startsWith("OR")) return "or";
  if (upper.startsWith("XNOR")) return "xnor";
  if (upper.startsWith("XOR")) return "xor";
  if (upper.startsWith("INV") || upper === "NOT") return "not";
  if (upper.startsWith("BUF")) return "buf";
  if (upper.startsWith("DFF") || upper.startsWith("FF") || upper.startsWith("REG")) return "dff";
  if (upper.startsWith("MUX")) return "mux";
  if (upper === "RES" || upper === "CAP" || upper === "IND" || upper === "R" || upper === "C" || upper === "L") {
    return "passive";
  }
  return "submodule";
}

function mapEdifDir(dir?: string): "input" | "output" | "inout" {
  const u = (dir ?? "").toUpperCase();
  if (u === "INPUT") return "input";
  if (u === "OUTPUT") return "output";
  return "inout";
}

/**
 * Converts an EDIF 2.0.0 source string or parsed `EdifDocument` into Unified Digital IR.
 */
export function edifToDigitalIr(input: string | EdifDocument): DigitalDesign {
  const doc = typeof input === "string" ? parseEdif(input) : input;
  const flat = flattenEdifNetlist(doc);

  const ports: DigitalPort[] = flat.topPorts.map((p) => ({
    name: p.name,
    direction: mapEdifDir(p.direction),
    width: Math.max(1, p.width ?? 1),
    span: p.span
      ? { line: p.span.line, column: p.span.column, startOffset: p.span.startOffset, endOffset: p.span.endOffset }
      : undefined,
  }));

  const nets: DigitalNet[] = flat.nets.map((n) => ({
    name: n.name,
    kind: "wire",
    width: 1,
  }));

  const netPinDir = new Map<string, Map<string, string>>();
  for (const n of flat.nets) {
    for (const pin of n.pins) {
      if (pin.instanceName && pin.direction) {
        let m = netPinDir.get(pin.instanceName);
        if (!m) {
          m = new Map();
          netPinDir.set(pin.instanceName, m);
        }
        m.set(pin.portName, pin.direction);
      }
    }
  }

  const cells: DigitalCell[] = flat.instances.map((inst) => {
    const kind = classifyEdifCellKind(inst.cellName);
    const inputs: Array<{ pin: string; net: string }> = [];
    const outputs: Array<{ pin: string; net: string }> = [];
    const dirMap = netPinDir.get(inst.name);

    for (const [portName, netName] of Object.entries(inst.portToNet)) {
      const dir = (dirMap?.get(portName) ?? "").toUpperCase();
      if (dir === "OUTPUT" || (!dir && /^(Y|Q|QN|Z|OUT|N)$/i.test(portName))) {
        outputs.push({ pin: portName, net: netName });
      } else {
        inputs.push({ pin: portName, net: netName });
      }
    }

    return {
      id: `edif_${inst.name}`,
      name: inst.name,
      kind,
      moduleType: inst.cellName,
      inputs,
      outputs,
      label: `${inst.name}: ${inst.cellName}`,
    };
  });

  const topName = flat.topCellName || flat.designName || doc.name || "EDIF_TOP";
  return {
    topModule: topName,
    sourceLanguage: "edif",
    modules: [
      {
        name: topName,
        sourceLanguage: "edif",
        ports,
        nets,
        cells,
        fsms: [],
      },
    ],
  };
}
