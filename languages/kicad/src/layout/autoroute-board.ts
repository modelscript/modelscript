// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Multi-Layer PathFinder Autorouter Integration.
 *
 * Bridges KiCad `.kicad_pcb` S-expression boards (`KiCadBoard`) to
 * `@modelscript/cad`'s PathFinder multi-layer autorouter (`autoroutePcbLayout`),
 * emitting standards-compliant `(segment ...)` and `(via ...)` S-expressions
 * while preserving original board net IDs, footprints, keepouts, and graphics.
 */

import type { KeepoutRegion, PCBLayout } from "@modelscript/eda/ecad";
import {
  autoroutePcbLayout,
  type AutorouteOptions,
  type AutorouteReport,
} from "@modelscript/eda/ecad/engine/autorouter";
import { canonicalLayerToKiCad, kicadBoardToPcbLayout, kicadLayerToCanonical } from "../cad-bridge.js";
import { deterministicUuid, exportToKiCadPcb } from "../export.js";
import { parseKiCadBoard } from "../parser/kicad-parser.js";
import type { KiCadBoard, KiCadNet, KiCadSegment, KiCadVia } from "../types.js";

export interface AutorouteBoardOptions extends Partial<AutorouteOptions> {
  /** Skip nets that already have routed segments or arcs on the board (default false). */
  skipRoutedNets?: boolean | undefined;
}

export interface AutorouteBoardResult {
  kicadSexpr: string;
  pcb: KiCadBoard;
  report: AutorouteReport;
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function quote(str: string): string {
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function extractBoardCopperLayers(board: KiCadBoard): string[] {
  const layers: string[] = [];
  const seen = new Set<string>();

  const pushLayer = (raw: string) => {
    const canon = kicadLayerToCanonical(raw);
    if (!seen.has(canon)) {
      seen.add(canon);
      layers.push(canon);
    }
  };

  for (const l of board.layers) {
    if (l.type === "signal" || l.type === "power" || l.type === "mixed" || /^(F|B|In\d+)\.Cu$/i.test(l.name)) {
      pushLayer(l.name);
    }
  }
  if (layers.length === 0) {
    for (const s of board.stackup) {
      if (s.type.toLowerCase().includes("copper")) {
        pushLayer(s.name);
      }
    }
  }
  if (layers.length === 0) {
    return ["TopCopper", "BottomCopper"];
  }
  return layers;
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

/**
 * Autoroutes a KiCad `.kicad_pcb` board (either S-expression string or parsed `KiCadBoard`)
 * using the multi-layer PathFinder negotiated-congestion autorouter.
 */
export function autorouteKiCadBoard(
  source: string | KiCadBoard,
  options?: AutorouteBoardOptions,
): AutorouteBoardResult {
  const isStringSource = typeof source === "string";
  const parsedBoard = isStringSource ? parseKiCadBoard(source) : source;

  const baseLayout: PCBLayout = kicadBoardToPcbLayout(parsedBoard);
  const keepouts = buildKeepoutsForLayout(parsedBoard);
  if (keepouts.length > 0) {
    baseLayout.keepouts = [...(baseLayout.keepouts ?? []), ...keepouts];
  }

  // Resolve target layers in canonical form so they align with kicadBoardToPcbLayout pads
  const canonicalLayers =
    options?.layers && options.layers.length > 0
      ? options.layers.map(kicadLayerToCanonical)
      : extractBoardCopperLayers(parsedBoard);

  // Determine netFilter when skipRoutedNets is enabled
  let effectiveNetFilter = options?.netFilter;
  if (options?.skipRoutedNets) {
    const alreadyRouted = new Set<string>();
    for (const seg of parsedBoard.segments) {
      if (seg.netName) alreadyRouted.add(seg.netName);
    }
    for (const arc of parsedBoard.arcs) {
      if (arc.netName) alreadyRouted.add(arc.netName);
    }

    const candidateNets = new Set<string>();
    for (const p of baseLayout.pads) {
      if (p.net && !alreadyRouted.has(p.net)) {
        candidateNets.add(p.net);
      }
    }
    if (effectiveNetFilter) {
      const allowed = new Set(effectiveNetFilter);
      effectiveNetFilter = [...candidateNets].filter((n) => allowed.has(n));
    } else {
      effectiveNetFilter = [...candidateNets];
    }
  }

  const autorouteOpts: Partial<AutorouteOptions> = {
    ...options,
    layers: canonicalLayers,
    ...(effectiveNetFilter !== undefined ? { netFilter: effectiveNetFilter } : {}),
  };

  const { layout: routedLayout, report } = autoroutePcbLayout(baseLayout, autorouteOpts);

  // Preserve original net IDs when mapping back to KiCadBoard / S-expression
  const preserveExisting = options?.preserveExistingTracks !== false;
  const existingTraceCount = preserveExisting ? baseLayout.traces.length : 0;
  const existingViaCount = preserveExisting ? baseLayout.vias.length : 0;

  const updatedNets: KiCadNet[] = parsedBoard.nets.map((n) => ({ ...n }));
  const netIdByName = new Map<string, number>();
  let maxNetId = 0;
  for (const n of updatedNets) {
    if (n.id > maxNetId) maxNetId = n.id;
    if (n.name && !netIdByName.has(n.name)) {
      netIdByName.set(n.name, n.id);
    }
  }
  netIdByName.set("", 0);

  const newlyAddedNets: KiCadNet[] = [];
  const ensureNetId = (netName: string): number => {
    if (!netName) return 0;
    const existing = netIdByName.get(netName);
    if (existing !== undefined) return existing;
    const id = ++maxNetId;
    const entry: KiCadNet = { id, name: netName };
    updatedNets.push(entry);
    newlyAddedNets.push(entry);
    netIdByName.set(netName, id);
    return id;
  };

  const newTraces = routedLayout.traces.slice(existingTraceCount);
  const newVias = routedLayout.vias.slice(existingViaCount);

  const addedSegments: KiCadSegment[] = newTraces.map((t) => ({
    start: [t.start[0], t.start[1]],
    end: [t.end[0], t.end[1]],
    width: t.width,
    layer: canonicalLayerToKiCad(t.layer),
    netId: ensureNetId(t.net),
    netName: t.net,
  }));

  const addedVias: KiCadVia[] = newVias.map((v) => ({
    at: [v.center[0], v.center[1]],
    size: v.drill + 2 * v.annularRing,
    drill: v.drill,
    layers:
      v.layers && v.layers.length >= 2
        ? [canonicalLayerToKiCad(v.layers[0]), canonicalLayerToKiCad(v.layers[1])]
        : ["F.Cu", "B.Cu"],
    netId: ensureNetId(v.net),
    netName: v.net,
  }));

  const updatedSegments: KiCadSegment[] = preserveExisting
    ? [...parsedBoard.segments, ...addedSegments]
    : addedSegments;
  const updatedVias: KiCadVia[] = preserveExisting ? [...parsedBoard.vias, ...addedVias] : addedVias;

  const pcb: KiCadBoard = {
    ...parsedBoard,
    nets: updatedNets,
    segments: updatedSegments,
    vias: updatedVias,
  };

  let kicadSexpr: string;
  const hasParseErrors = parsedBoard.diagnostics.some((d) => d.severity === "error");
  const closeIdx = isStringSource ? source.lastIndexOf(")") : -1;

  if (isStringSource && preserveExisting && !hasParseErrors && closeIdx >= 0) {
    const insertions: string[] = [];
    for (const n of newlyAddedNets) {
      insertions.push(`  (net ${n.id} ${quote(n.name)})`);
    }
    for (let i = 0; i < addedSegments.length; i++) {
      const s = addedSegments[i]!;
      const uuid = deterministicUuid(
        `autoroute-seg:${i}:${s.start[0]},${s.start[1]}->${s.end[0]},${s.end[1]}:${s.layer}:${s.netId}`,
      );
      insertions.push(
        `  (segment (start ${fmt(s.start[0])} ${fmt(s.start[1])}) (end ${fmt(s.end[0])} ${fmt(s.end[1])}) (width ${fmt(s.width)}) (layer ${quote(s.layer)}) (net ${s.netId}) (uuid ${quote(uuid)}))`,
      );
    }
    for (let i = 0; i < addedVias.length; i++) {
      const v = addedVias[i]!;
      const vLayers = v.layers.length >= 2 ? `${quote(v.layers[0]!)} ${quote(v.layers[1]!)}` : `"F.Cu" "B.Cu"`;
      const uuid = deterministicUuid(`autoroute-via:${i}:${v.at[0]},${v.at[1]}:${v.drill}:${v.netId}`);
      insertions.push(
        `  (via (at ${fmt(v.at[0])} ${fmt(v.at[1])}) (size ${fmt(v.size)}) (drill ${fmt(v.drill)}) (layers ${vLayers}) (net ${v.netId}) (uuid ${quote(uuid)}))`,
      );
    }

    if (insertions.length === 0) {
      kicadSexpr = source;
    } else {
      const prefix = source.slice(0, closeIdx).replace(/\s+$/, "");
      const suffix = source.slice(closeIdx);
      kicadSexpr = `${prefix}\n${insertions.join("\n")}\n${suffix}`;
    }
  } else {
    kicadSexpr = exportToKiCadPcb(routedLayout, {
      ...(parsedBoard.version ? { version: parsedBoard.version } : {}),
      ...(parsedBoard.generator ? { generator: parsedBoard.generator } : {}),
    });
  }

  return {
    kicadSexpr,
    pcb,
    report,
  };
}
