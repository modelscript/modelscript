// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Constraint-Aware Board Auto-Placer Integration.
 *
 * Bridges KiCad `.kicad_pcb` S-expression boards (`KiCadBoard`) to
 * `@modelscript/eda`'s constraint-aware auto-placer (`autoplaceExistingLayout`),
 * updating footprint placements, pad board coordinates, and re-serializing
 * standards-compliant `.kicad_pcb` S-expressions while preserving board nets,
 * stackup, keepout zones, and graphics.
 */

import {
  autoplaceExistingLayout,
  type AutoplaceOptions,
  type AutoplaceResult,
  type KeepoutRegion,
  type PCBLayout,
} from "@modelscript/eda/ecad";
import { kicadBoardToPcbLayout, kicadLayerToCanonical } from "../cad-bridge.js";
import { exportToKiCadPcb } from "../export.js";
import { parseKiCadBoard } from "../parser/kicad-parser.js";
import type { KiCadBoard, KiCadFootprint, KiCadPad } from "../types.js";

export interface AutoplaceBoardResult {
  kicadSexpr: string;
  pcb: KiCadBoard;
  report: AutoplaceResult;
}

function buildKeepoutsForLayout(board: KiCadBoard): KeepoutRegion[] {
  const out: KeepoutRegion[] = [];
  for (const kz of board.keepoutZones ?? []) {
    if (kz.vertices.length < 3) continue;
    const layers = kz.layers.length > 0 ? kz.layers : [kz.layer];
    for (const l of layers) {
      out.push({
        layer: kicadLayerToCanonical(l),
        vertices: kz.vertices,
        noTracks: kz.noTracks,
        noVias: kz.noVias,
        noCopperPour: kz.noCopperPour,
        noComponents: kz.noFootprints,
      });
    }
  }
  return out;
}

function normalizeDeg(deg: number): number {
  const m = ((deg % 360) + 360) % 360;
  return Math.abs(m - 360) < 1e-6 || Math.abs(m) < 1e-6 ? 0 : Math.round(m * 1e6) / 1e6;
}

function transformPadToBoard(fpAt: [number, number], fpRotDeg: number, padAt: [number, number]): [number, number] {
  const rad = (-fpRotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = padAt[0] * cos - padAt[1] * sin;
  const ry = padAt[0] * sin + padAt[1] * cos;
  return [Math.round((fpAt[0] + rx) * 1e6) / 1e6, Math.round((fpAt[1] + ry) * 1e6) / 1e6];
}

/**
 * Auto-places footprints on a KiCad `.kicad_pcb` board (either S-expression string
 * or parsed `KiCadBoard`) using `@modelscript/eda`'s constraint-aware auto-placer.
 */
export function autoplaceKiCadBoard(source: string | KiCadBoard, options?: AutoplaceOptions): AutoplaceBoardResult {
  const parsedBoard = typeof source === "string" ? parseKiCadBoard(source) : source;

  const baseLayout: PCBLayout = kicadBoardToPcbLayout(parsedBoard);
  const keepouts = buildKeepoutsForLayout(parsedBoard);
  if (keepouts.length > 0) {
    baseLayout.keepouts = [...(baseLayout.keepouts ?? []), ...keepouts];
  }

  const report = autoplaceExistingLayout(baseLayout, options);

  const compByName = new Map(report.layout.netlist.components.map((c) => [c.name, c]));
  const updatedFootprints: KiCadFootprint[] = parsedBoard.footprints.map((fp, idx) => {
    const matched =
      report.layout.netlist.components.length === parsedBoard.footprints.length
        ? report.layout.netlist.components[idx]
        : compByName.get(fp.refDes);

    const pl = matched?.placement;
    if (!pl) return fp;

    const nextAt: [number, number] = [pl.x, pl.y];
    const nextRot = pl.angle;
    const deltaRot = normalizeDeg(nextRot - fp.rotation);

    const updatedPads: KiCadPad[] = fp.pads.map((pad) => ({
      ...pad,
      boardPos: transformPadToBoard(nextAt, nextRot, pad.at),
      rotation: deltaRot !== 0 ? normalizeDeg(pad.rotation + deltaRot) : pad.rotation,
    }));

    const bomEntry = matched ? report.layout.bom?.[matched.name] : undefined;
    return {
      ...fp,
      at: nextAt,
      rotation: nextRot,
      pads: updatedPads,
      ...(bomEntry?.fabPolygon ? { fabPolygon: bomEntry.fabPolygon } : {}),
    };
  });

  const preserveTraces = options?.preserveTraces === true;
  const pcb: KiCadBoard = {
    ...parsedBoard,
    footprints: updatedFootprints,
    segments: preserveTraces ? [...parsedBoard.segments] : [],
    arcs: preserveTraces ? [...parsedBoard.arcs] : [],
    vias: preserveTraces ? [...parsedBoard.vias] : [],
  };

  const kicadSexpr = exportToKiCadPcb(report.layout, {
    ...(parsedBoard.version ? { version: parsedBoard.version } : {}),
    ...(parsedBoard.generator ? { generator: parsedBoard.generator } : {}),
  });

  return {
    kicadSexpr,
    pcb,
    report,
  };
}
