// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Static Verification & ECAD Lint Rules (K1xxx–K5xxx).
 */

import { KiCadErrorCode } from "../errors.js";
import { extractSheetRefs } from "../hierarchy.js";
import { extractBoardParasitics } from "../parasitics.js";
import { extractSchematicNetlist } from "../schematic-netlist.js";
import type { KiCadBoard, KiCadDiagnostic, KiCadSchematic } from "../types.js";

export function lintKiCadBoard(board: KiCadBoard): KiCadDiagnostic[] {
  const diags: KiCadDiagnostic[] = [...board.diagnostics];

  // K2001: Duplicate reference designators
  const seenRefs = new Set<string>();
  for (const fp of board.footprints) {
    if (!fp.refDes) {
      const diag: KiCadDiagnostic = {
        code: "K4001",
        severity: "warning",
        message: `Footprint '${fp.libId}' is missing a Reference designator.`,
      };
      if (fp.span) diag.span = fp.span;
      diags.push(diag);
      continue;
    }
    if (seenRefs.has(fp.refDes)) {
      const diag: KiCadDiagnostic = {
        code: "K2001",
        severity: "error",
        message: `Duplicate reference designator '${fp.refDes}' on PCB.`,
      };
      if (fp.span) diag.span = fp.span;
      diags.push(diag);
    }
    seenRefs.add(fp.refDes);
  }

  // K4002: Segments, arcs, zones, and pads referencing undeclared net IDs
  const declaredNets = new Set(board.nets.map((n) => n.id));
  declaredNets.add(0);
  for (const seg of board.segments) {
    if (!declaredNets.has(seg.netId)) {
      const diag: KiCadDiagnostic = {
        code: "K4002",
        severity: "error",
        message: `Copper segment on '${seg.layer}' references undeclared net ID '${seg.netId}'.`,
      };
      if (seg.span) diag.span = seg.span;
      diags.push(diag);
    }
  }
  for (const arc of board.arcs) {
    if (!declaredNets.has(arc.netId)) {
      const diag: KiCadDiagnostic = {
        code: "K4002",
        severity: "error",
        message: `Copper arc on '${arc.layer}' references undeclared net ID '${arc.netId}'.`,
      };
      if (arc.span) diag.span = arc.span;
      diags.push(diag);
    }
  }
  for (const via of board.vias) {
    if (!declaredNets.has(via.netId)) {
      const diag: KiCadDiagnostic = {
        code: "K4002",
        severity: "error",
        message: `Via at (${via.at[0]}, ${via.at[1]}) references undeclared net ID '${via.netId}'.`,
      };
      if (via.span) diag.span = via.span;
      diags.push(diag);
    }
  }
  for (const zone of board.zones) {
    if (!declaredNets.has(zone.netId)) {
      const diag: KiCadDiagnostic = {
        code: "K4002",
        severity: "error",
        message: `Copper zone on '${zone.layer}' references undeclared net ID '${zone.netId}'.`,
      };
      if (zone.span) diag.span = zone.span;
      diags.push(diag);
    }
  }
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (!declaredNets.has(pad.netId)) {
        const diag: KiCadDiagnostic = {
          code: "K4002",
          severity: "error",
          message: `Pad '${fp.refDes || fp.libId}.${pad.number}' references undeclared net ID '${pad.netId}'.`,
        };
        if (fp.span) diag.span = fp.span;
        diags.push(diag);
      }
    }
  }

  // K5001: Missing board outline on Edge.Cuts
  if (board.outline.length < 3) {
    diags.push({
      code: "K5001",
      severity: "warning",
      message: "Board is missing a closed outline on layer 'Edge.Cuts'.",
    });
  }

  // K5003: Unpoured copper zones (outline >= 3 vertices with zero filled polygons)
  for (const zone of board.zones) {
    if (
      zone.layer.endsWith(".Cu") &&
      zone.vertices.length >= 3 &&
      (!zone.filledPolygons || zone.filledPolygons.length === 0)
    ) {
      const diag: KiCadDiagnostic = {
        code: KiCadErrorCode.UNPOURED_COPPER_ZONE.code,
        severity: KiCadErrorCode.UNPOURED_COPPER_ZONE.severity,
        message: KiCadErrorCode.UNPOURED_COPPER_ZONE.message(zone.netName || String(zone.netId), zone.layer),
      };
      if (zone.span) diag.span = zone.span;
      diags.push(diag);
    }
  }

  return diags;
}

function samePos(a: [number, number], b: [number, number], eps = 0.02): boolean {
  return Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps;
}

/**
 * Runs Electrical Rules Check (ERC) lints on a parsed KiCad `.kicad_sch` schematic.
 */
export function lintKiCadSchematic(
  sch: KiCadSchematic,
  options?: { checkGrid?: boolean; gridMm?: number },
): KiCadDiagnostic[] {
  const diags: KiCadDiagnostic[] = [...sch.diagnostics];
  const seenRefs = new Set<string>();
  const multiUnitTracking = new Map<
    string,
    { libId: string; placedUnits: Set<number>; span?: KiCadDiagnostic["span"] }
  >();

  for (const sym of sch.symbols) {
    const isPower = sym.refDes.startsWith("#PWR") || sym.refDes.startsWith("#FLG") || sym.libId.startsWith("power:");

    // K2003: Unresolved lib_id
    if (sym.libId && !sch.libSymbols[sym.libId]) {
      const diag: KiCadDiagnostic = {
        code: "K2003",
        severity: "error",
        message: `Symbol '${sym.refDes || sym.libId}' references lib_id '${sym.libId}' which is not defined in lib_symbols.`,
      };
      if (sym.span) diag.span = sym.span;
      diags.push(diag);
    }

    if (isPower) continue;

    // K2002 / K2004: Duplicate or unannotated schematic reference designator
    if (sym.refDes) {
      if (sym.refDes.includes("?")) {
        const diag: KiCadDiagnostic = {
          code: "K2004",
          severity: "warning",
          message: `Component '${sym.refDes}' is unannotated.`,
        };
        if (sym.span) diag.span = sym.span;
        diags.push(diag);
      }
      const refUnitKey = `${sym.refDes}#${sym.unit ?? 1}`;
      if (seenRefs.has(refUnitKey)) {
        const diag: KiCadDiagnostic = {
          code: "K2002",
          severity: "error",
          message: `Duplicate schematic reference designator '${sym.refDes}'.`,
        };
        if (sym.span) diag.span = sym.span;
        diags.push(diag);
      }
      seenRefs.add(refUnitKey);

      if (!sym.refDes.includes("?") && sym.libId) {
        let tracker = multiUnitTracking.get(sym.refDes);
        if (!tracker) {
          tracker = { libId: sym.libId, placedUnits: new Set<number>() };
          if (sym.span) tracker.span = sym.span;
          multiUnitTracking.set(sym.refDes, tracker);
        }
        tracker.placedUnits.add(sym.unit ?? 1);
      }
    }

    // K4003: Missing value
    if (!sym.value) {
      const diag: KiCadDiagnostic = {
        code: "K4003",
        severity: "warning",
        message: `Component '${sym.refDes || sym.libId}' is missing a Value property.`,
      };
      if (sym.span) diag.span = sym.span;
      diags.push(diag);
    }
  }

  const { netlist, pinDetails, powerFlagNets } = extractSchematicNetlist(sch);
  const netPinCount = new Map<string, number>();
  for (const net of netlist.nets) {
    netPinCount.set(net.id, net.pins.length);
  }

  // Group pin details by resolved net for ERC conflict & power-drive checks
  const pinsByNet = new Map<string, typeof pinDetails>();
  for (const pd of pinDetails) {
    if (!pd.netName) continue;
    let list = pinsByNet.get(pd.netName);
    if (!list) {
      list = [];
      pinsByNet.set(pd.netName, list);
    }
    list.push(pd);
  }

  const DRIVER_PIN_TYPES = new Set([
    "output",
    "bidirectional",
    "tri_state",
    "passive",
    "open_collector",
    "open_emitter",
    "power_out",
    "unspecified",
  ]);

  for (const [netName, pins] of pinsByNet) {
    // K3001: Output-to-output conflict
    const drivers = pins.filter(
      (p) => !p.isPowerSymbol && (p.electricalType === "output" || p.electricalType === "power_out"),
    );
    if (drivers.length >= 2) {
      diags.push({
        code: "K3001",
        severity: "error",
        message: `ERC output conflict on net '${netName}': multiple output pins (${drivers.map((d) => `${d.component}.${d.pinNumber}`).join(", ")}) connected together.`,
      });
    }

    // K3004: Incompatible pin-type matrix conflicts (output vs open_collector/open_emitter/tri_state, power_out vs open_collector/open_emitter)
    const nonPowerPins = pins.filter((p) => !p.isPowerSymbol);
    const conflictPairs: string[] = [];
    for (let i = 0; i < nonPowerPins.length; i++) {
      for (let j = i + 1; j < nonPowerPins.length; j++) {
        const a = nonPowerPins[i]!;
        const b = nonPowerPins[j]!;
        const pair = [a.electricalType, b.electricalType].sort().join("+");
        if (
          pair === "open_collector+output" ||
          pair === "open_emitter+output" ||
          pair === "output+tri_state" ||
          pair === "open_collector+power_out" ||
          pair === "open_emitter+power_out"
        ) {
          conflictPairs.push(
            `${a.component}.${a.pinNumber} (${a.electricalType}) vs ${b.component}.${b.pinNumber} (${b.electricalType})`,
          );
        }
      }
    }
    if (conflictPairs.length > 0) {
      diags.push({
        code: "K3004",
        severity: "error",
        message: `ERC pin conflict on net '${netName}': incompatible pins (${conflictPairs.join("; ")}) connected together.`,
      });
    }

    // K3005: Undriven input pin on a connected net (>= 2 non-power pins)
    const hasPowerSymbol = pins.some((p) => p.isPowerSymbol);
    if (nonPowerPins.length >= 2 && !hasPowerSymbol) {
      const inputPins = nonPowerPins.filter((p) => p.electricalType === "input");
      if (inputPins.length > 0 && !nonPowerPins.some((p) => DRIVER_PIN_TYPES.has(p.electricalType))) {
        diags.push({
          code: "K3005",
          severity: "warning",
          message: `ERC input pin '${inputPins[0]!.component}.${inputPins[0]!.pinNumber}' on net '${netName}' has no driver.`,
        });
      }
    }

    // K3003: Undriven power_in pin
    const powerInputs = pins.filter((p) => !p.isPowerSymbol && p.electricalType === "power_in");
    if (powerInputs.length > 0 && !powerFlagNets.has(netName)) {
      const hasPowerSource = pins.some((p) => p.electricalType === "power_out");
      if (!hasPowerSource) {
        diags.push({
          code: "K3003",
          severity: "warning",
          message: `ERC power pin '${powerInputs[0]!.component}.${powerInputs[0]!.pinNumber}' on net '${netName}' is not driven by a power_out pin or PWR_FLAG.`,
        });
      }
    }
  }

  // K3002 & K3006: Unconnected non-power pins without a no_connect marker, and no_connect markers on connected pins
  for (const pd of pinDetails) {
    if (pd.isPowerSymbol || pd.electricalType === "no_connect" || pd.electricalType === "free") continue;
    const isMarkedNc = sch.noConnects.some((nc) => samePos(nc.at, pd.sheetPos));
    const netCount = netPinCount.get(pd.netName) ?? 0;
    const hasPowerOnNet = (pinsByNet.get(pd.netName) ?? []).some((p) => p.isPowerSymbol);
    if (isMarkedNc) {
      if (netCount >= 2 || hasPowerOnNet) {
        diags.push({
          code: "K3006",
          severity: "warning",
          message: `ERC no_connect marker on '${pd.component}.${pd.pinNumber}' is connected to net '${pd.netName}'.`,
        });
      }
      continue;
    }
    if (netCount <= 1 && !hasPowerOnNet) {
      diags.push({
        code: "K3002",
        severity: "warning",
        message: `ERC unconnected pin '${pd.component}.${pd.pinNumber}' (${pd.pinName}).`,
      });
    }
  }

  // K3007: Off-grid schematic pins and wire endpoints (opt-in via options.checkGrid)
  if (options?.checkGrid) {
    const gridMm = options.gridMm && options.gridMm > 0 ? options.gridMm : 1.27;
    const isCoordOffGrid = (coord: number): boolean =>
      Math.abs(coord / gridMm - Math.round(coord / gridMm)) * gridMm > 0.02;
    const isPointOffGrid = (pt: [number, number]): boolean => isCoordOffGrid(pt[0]) || isCoordOffGrid(pt[1]);

    for (const sym of sch.symbols) {
      for (const pin of sym.pins) {
        if (isPointOffGrid(pin.sheetPos)) {
          const target = `${sym.refDes || sym.libId}.${pin.number} (${pin.sheetPos[0]}, ${pin.sheetPos[1]})`;
          const diag: KiCadDiagnostic = {
            code: KiCadErrorCode.ERC_OFF_GRID.code,
            severity: KiCadErrorCode.ERC_OFF_GRID.severity,
            message: KiCadErrorCode.ERC_OFF_GRID.message(target, gridMm),
          };
          if (sym.span) diag.span = sym.span;
          diags.push(diag);
        }
      }
    }

    for (const wire of sch.wires) {
      if (isPointOffGrid(wire.start)) {
        diags.push({
          code: KiCadErrorCode.ERC_OFF_GRID.code,
          severity: KiCadErrorCode.ERC_OFF_GRID.severity,
          message: KiCadErrorCode.ERC_OFF_GRID.message(`wire start (${wire.start[0]}, ${wire.start[1]})`, gridMm),
        });
      }
      if (isPointOffGrid(wire.end)) {
        diags.push({
          code: KiCadErrorCode.ERC_OFF_GRID.code,
          severity: KiCadErrorCode.ERC_OFF_GRID.severity,
          message: KiCadErrorCode.ERC_OFF_GRID.message(`wire end (${wire.end[0]}, ${wire.end[1]})`, gridMm),
        });
      }
    }
  }

  // K3009: Incomplete multi-unit symbol instances
  for (const [refDes, tracker] of multiUnitTracking) {
    const libDef = sch.libSymbols[tracker.libId];
    if (!libDef) continue;
    const definedUnits = new Set<number>();
    for (const pin of libDef.pins) {
      if (pin.unit !== undefined && pin.unit > 0) {
        definedUnits.add(pin.unit);
      }
    }
    if (definedUnits.size < 2) continue;
    const missingUnits = Array.from(definedUnits)
      .filter((u) => !tracker.placedUnits.has(u))
      .sort((a, b) => a - b);
    if (missingUnits.length > 0 && tracker.placedUnits.size < definedUnits.size) {
      const presentStr = Array.from(tracker.placedUnits)
        .sort((a, b) => a - b)
        .join(", ");
      const expectedStr = Array.from(definedUnits)
        .sort((a, b) => a - b)
        .join(", ");
      const diag: KiCadDiagnostic = {
        code: KiCadErrorCode.INCOMPLETE_MULTI_UNIT.code,
        severity: KiCadErrorCode.INCOMPLETE_MULTI_UNIT.severity,
        message: KiCadErrorCode.INCOMPLETE_MULTI_UNIT.message(refDes, tracker.libId, presentStr, expectedStr),
      };
      if (tracker.span) diag.span = tracker.span;
      diags.push(diag);
    }
  }

  if (sch.ercExclusions && sch.ercExclusions.length > 0) {
    const exclusions = sch.ercExclusions;
    return diags.filter((d) => !exclusions.some((ex) => ex === d.code || d.message.includes(ex)));
  }

  return diags;
}

/**
 * Checks differential-pair routed trace length skew on a `KiCadBoard` (`K5002`).
 * Automatically pairs `_P`/`_N`, `+`/`-`, and `_DP`/`_DN` nets.
 */
export function checkKiCadDiffPairSkew(board: KiCadBoard, maxSkewMm = 0.5): KiCadDiagnostic[] {
  const diags: KiCadDiagnostic[] = [];
  const report = extractBoardParasitics(board);
  const netByUpper = new Map<string, { name: string; lengthMm: number }>();
  for (const [netName, sum] of Object.entries(report.nets)) {
    if (netName && netName !== "__UNASSIGNED__") {
      netByUpper.set(netName.toUpperCase(), { name: netName, lengthMm: sum.totalLengthMm });
    }
  }

  const seenPairs = new Set<string>();
  const suffixes: ReadonlyArray<[string, string]> = [
    ["_P", "_N"],
    ["_DP", "_DN"],
    ["+", "-"],
  ];

  for (const [upperP, entryP] of netByUpper) {
    for (const [posSuf, negSuf] of suffixes) {
      if (!upperP.endsWith(posSuf)) continue;
      const base = upperP.slice(0, upperP.length - posSuf.length);
      if (!base || seenPairs.has(base)) continue;
      const entryN = netByUpper.get(`${base}${negSuf}`);
      if (!entryN) continue;
      seenPairs.add(base);
      const skewMm = Math.abs(entryP.lengthMm - entryN.lengthMm);
      if (skewMm > maxSkewMm) {
        diags.push({
          code: KiCadErrorCode.DIFF_PAIR_SKEW.code,
          severity: KiCadErrorCode.DIFF_PAIR_SKEW.severity,
          message: KiCadErrorCode.DIFF_PAIR_SKEW.message(
            entryP.name.slice(0, entryP.name.length - posSuf.length),
            skewMm,
            maxSkewMm,
          ),
        });
      }
    }
  }

  return diags;
}

/**
 * Verifies parent-to-child hierarchical sheet pin / `hierarchical_label` parity (K3008).
 */
export function lintKiCadHierarchy(
  rootSource: string,
  rootSch: KiCadSchematic,
  subSheets: Record<string, KiCadSchematic>,
): KiCadDiagnostic[] {
  const diags: KiCadDiagnostic[] = [...rootSch.diagnostics];
  const sheetRefs = extractSheetRefs(rootSource);

  for (const ref of sheetRefs) {
    const childSch = subSheets[ref.sheetFile];
    if (!childSch) continue;

    const childHLabels = new Set(childSch.labels.filter((l) => l.kind === "hierarchical_label").map((l) => l.name));
    const sheetPinNames = new Set(ref.pins.map((p) => p.name));

    for (const pin of ref.pins) {
      if (!childHLabels.has(pin.name)) {
        diags.push({
          code: KiCadErrorCode.ERC_UNMATCHED_SHEET_PIN.code,
          severity: KiCadErrorCode.ERC_UNMATCHED_SHEET_PIN.severity,
          message: KiCadErrorCode.ERC_UNMATCHED_SHEET_PIN.message(ref.sheetName, pin.name, ref.sheetFile),
        });
      }
    }

    for (const labelName of childHLabels) {
      if (!sheetPinNames.has(labelName)) {
        diags.push({
          code: KiCadErrorCode.ERC_UNMATCHED_SHEET_PIN.code,
          severity: KiCadErrorCode.ERC_UNMATCHED_SHEET_PIN.severity,
          message: `Sheet '${ref.sheetName}' is missing a pin for hierarchical_label '${labelName}' in '${ref.sheetFile}'.`,
        });
      }
    }
  }

  return diags;
}
