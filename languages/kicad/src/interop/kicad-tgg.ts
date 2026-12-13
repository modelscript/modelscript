// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Triple Graph Grammar (TGG) Digital Thread, Forward ECO & Blast Radius.
 *
 * Bridges KiCad `.kicad_sch` schematics, `.kicad_pcb` boards, Modelica DAE parameters,
 * and MCAD/STEP courtyard & mounting-hole anchors into a bidirectional correspondence thread,
 * provides schematic-to-board Engineering Change Order (ECO) delta + application, and computes
 * incremental cross-domain blast radius reports.
 */

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";
import { normalizeTggLanguageId, TggSymbolProjectionTable, type ChangedFile } from "@modelscript/runtime";
import { parseEngineeringValue } from "../dae/dae-lower.js";
import { extractSchematicNetlist } from "../schematic-netlist.js";
import type { KiCadBoard, KiCadFootprint, KiCadPad, KiCadSchematic, KiCadSymbolInstance } from "../types.js";

export interface KiCadTggLink {
  id: string;
  kind: "sch_to_pcb_component" | "sch_to_pcb_net" | "pcb_to_modelica" | "pcb_to_mcad";
  sourceDomain: string;
  sourceId: string;
  targetDomain: string;
  targetId: string;
  attributes: Record<string, string | number | boolean>;
}

export interface KiCadMcadAnchor {
  ref: string;
  kind: "footprint_courtyard" | "mounting_hole" | "board_outline";
  bboxMm: [number, number, number, number];
  layer: string;
}

export interface KiCadDigitalThread {
  links: KiCadTggLink[];
  unlinkedSchematicRefs: string[];
  unlinkedBoardRefs: string[];
  modelicaBindings: string[];
  mcadAnchors: KiCadMcadAnchor[];
  projectionTable?: TggSymbolProjectionTable;
}

export interface KiCadEcoPlan {
  addFootprints: Array<{ refDes: string; value: string; footprint: string }>;
  removeFootprints: string[];
  updateValues: Array<{ refDes: string; from: string; to: string }>;
  updateFootprints: Array<{ refDes: string; from: string; to: string }>;
  netChanges: Array<{ refDes: string; pad: string; fromNet: string; toNet: string }>;
}

export interface KiCadBlastRadiusReport {
  changedRefs: string[];
  changedNets: string[];
  impactedModelicaBindings: string[];
  impactedMcadAnchors: string[];
  impactedTggLinkIds: string[];
  recommendedChecks: string[];
  affectedFiles: ChangedFile[];
}

const CANONICAL_CHECKS = ["consistency", "drc", "parasitics", "si-pi", "mcad-clearance"] as const;

const SI_FALLBACK_SUFFIX: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  µ: 1e-6,
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  Meg: 1e6,
  MEG: 1e6,
  G: 1e9,
  T: 1e12,
};

const KICAD_TGG_RULES = [
  tggRule({
    name: "KiCadSchematicToPcbComponent",
    sourceLang: "kicad_sch",
    targetLang: "kicad_pcb",
    priority: 20,
    source: ($, v) => $["kicad_symbol"]?.({ name: v("refDes"), value: v("val"), footprint: v("fp") }),
    target: ($, v) => $["kicad_footprint"]?.({ name: v("refDes"), value: v("val"), libId: v("fp") }),
    where: (v) => [
      tggEq(v("refDes"), v("refDes")),
      tggEq(v("val"), v("val")),
      tggEq(v("fp"), v("fp")),
      tggComplement(["at", "rotation", "layer", "pads"]),
    ],
  }),
  tggRule({
    name: "KiCadSchematicToPcbNet",
    sourceLang: "kicad_sch",
    targetLang: "kicad_pcb",
    priority: 15,
    source: ($, v) => $["kicad_net"]?.({ name: v("netName") }),
    target: ($, v) => $["kicad_net"]?.({ name: v("netName") }),
    where: (v) => [tggEq(v("netName"), v("netName"))],
  }),
  tggRule({
    name: "KiCadPcbToModelicaComponent",
    sourceLang: "kicad",
    targetLang: "modelica",
    priority: 15,
    source: ($, v) => $["kicad_footprint"]?.({ name: v("refDes"), value: v("val") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("refDes"),
        typeSpecifier: "Modelica.Electrical.Analog.Basic.Resistor",
        defaultValue: v("val"),
      }),
    where: (v) => [
      tggEq(v("refDes"), v("refDes")),
      tggEq(v("val"), v("val")),
      tggReconcilePhysics(v("val"), v("val"), { min: 0, max: 1e12 }),
      tggComplement(["libId", "at", "layer"]),
    ],
  }),
  tggRule({
    name: "KiCadPcbToMcadAnchor",
    sourceLang: "kicad",
    targetLang: "step",
    priority: 10,
    source: ($, v) => $["kicad_footprint"]?.({ name: v("refDes"), layer: v("layer") }),
    target: ($, v) => $["StepEntity"]?.({ name: v("refDes") }),
    where: (v) => [tggEq(v("refDes"), v("refDes")), tggComplement(["courtyardBbox", "models3d"])],
  }),
  tggRule({
    name: "KiCadConnectorToHarnessConnector",
    sourceLang: "kicad",
    targetLang: "wireviz",
    priority: 15,
    source: ($, v) => $["kicad_footprint"]?.({ name: v("refDes"), value: v("val"), libId: v("fp") }),
    target: ($, v) => $["HarnessConnector"]?.({ designator: v("refDes"), type: v("fp"), value: v("val") }),
    where: (v) => [
      tggEq(v("refDes"), v("refDes")),
      tggEq(v("fp"), v("fp")),
      tggEq(v("val"), v("val")),
      tggComplement(["at", "rotation", "layer", "pads"]),
    ],
  }),
  tggRule({
    name: "KiCadPinToHarnessCavity",
    sourceLang: "kicad",
    targetLang: "wireviz",
    priority: 12,
    source: ($, v) => $["kicad_pad"]?.({ number: v("pinNum"), net: v("netName") }),
    target: ($, v) => $["HarnessCavity"]?.({ pin: v("pinNum"), signal: v("netName") }),
    where: (v) => [
      tggEq(v("pinNum"), v("pinNum")),
      tggEq(v("netName"), v("netName")),
      tggComplement(["at", "size", "drill", "layers"]),
    ],
  }),
  tggRule({
    name: "KiCadFuseToHarnessWire",
    sourceLang: "kicad",
    targetLang: "wireviz",
    priority: 10,
    source: ($, v) => $["kicad_symbol"]?.({ name: v("refDes"), value: v("rating"), footprint: v("fp") }),
    target: ($, v) => $["HarnessWire"]?.({ label: v("refDes"), gaugeOrRating: v("rating") }),
    where: (v) => [
      tggEq(v("refDes"), v("refDes")),
      tggEq(v("rating"), v("rating")),
      tggComplement(["footprint", "at", "unit", "pins"]),
    ],
  }),
];

const KICAD_POLYGLOT_CONFIG: PolyglotConfig = {
  languages: ["kicad_sch", "kicad_pcb", "modelica", "step", "wireviz"],
  rules: KICAD_TGG_RULES,
  typeMaps: {
    modelica: {
      R: "Modelica.Electrical.Analog.Basic.Resistor",
      C: "Modelica.Electrical.Analog.Basic.Capacitor",
      L: "Modelica.Electrical.Analog.Basic.Inductor",
      V: "Modelica.Electrical.Analog.Sources.ConstantVoltage",
      I: "Modelica.Electrical.Analog.Sources.ConstantCurrent",
    },
  },
};

function createKiCadProjectionTable(): TggSymbolProjectionTable {
  const table = new TggSymbolProjectionTable();
  table.registerPolyglotConfig("kicad", KICAD_POLYGLOT_CONFIG);
  return table;
}

function normalizeNetName(name: string): string {
  const stripped = name.replace(/^\/+/, "").trim();
  return stripped.replace(/^(Net-\(.+-)Pad([^)]+\))$/, "$1$2");
}

function isPowerSymbol(sch: KiCadSchematic, sym: KiCadSymbolInstance): boolean {
  if (sch.libSymbols[sym.libId]?.isPower) return true;
  return sym.refDes.startsWith("#PWR") || sym.refDes.startsWith("#FLG") || sym.libId.startsWith("power:");
}

function groupSchematicByRef(sch: KiCadSchematic): Map<string, KiCadSymbolInstance[]> {
  const byRef = new Map<string, KiCadSymbolInstance[]>();
  for (const sym of sch.symbols) {
    if (isPowerSymbol(sch, sym) || !sym.refDes || sym.onBoard === false) continue;
    let group = byRef.get(sym.refDes);
    if (!group) {
      group = [];
      byRef.set(sym.refDes, group);
    }
    group.push(sym);
  }
  return byRef;
}

function classifyPassiveKind(refDes: string, fpLibId?: string, sym?: KiCadSymbolInstance): "R" | "C" | "L" | null {
  const sim = sym?.simDevice?.trim().toUpperCase();
  if (sim === "R" || sim === "C" || sim === "L") return sim;

  const symLib = sym?.libId.toLowerCase() ?? "";
  if (symLib.endsWith(":r") || symLib.includes("device:r_")) return "R";
  if (symLib.endsWith(":c") || symLib.includes("device:c_")) return "C";
  if (symLib.endsWith(":l") || symLib.includes("device:l_")) return "L";

  if (/^R(?:\d|_|$)/i.test(refDes)) return "R";
  if (/^C(?:\d|_|$)/i.test(refDes)) return "C";
  if (/^L(?:\d|_|$)/i.test(refDes)) return "L";

  const fpLib = fpLibId?.toLowerCase() ?? "";
  if (fpLib.includes("resistor_")) return "R";
  if (fpLib.includes("capacitor_")) return "C";
  if (fpLib.includes("inductor_")) return "L";
  return null;
}

function parseValueWithFallback(raw: string): number | null {
  const direct = parseEngineeringValue(raw);
  if (direct !== null) return direct;

  const trimmed = raw
    .trim()
    .replace(/(?:Ohms|ohms|Ω|ω|Ohm|ohm|Farads|farads|Henrys|henrys|F|H)$/i, "")
    .trim();
  if (!trimmed) return null;

  const m = /^(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(Meg|MEG|[fpnuµmkKMGT])?$/.exec(trimmed);
  if (!m) return null;
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num)) return null;
  const scale = m[2] ? (SI_FALLBACK_SUFFIX[m[2]] ?? 1) : 1;
  return num * scale;
}

function computePadBbox(pad: KiCadPad): [number, number, number, number] {
  const w = Math.max(pad.size[0], pad.drill, 0.2);
  const h = Math.max(pad.size[1], pad.drill, 0.2);
  const rad = (pad.rotation * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const halfX = (w * cos + h * sin) / 2;
  const halfY = (w * sin + h * cos) / 2;
  return [pad.boardPos[0] - halfX, pad.boardPos[1] - halfY, pad.boardPos[0] + halfX, pad.boardPos[1] + halfY];
}

function computeFootprintCourtyardBbox(fp: KiCadFootprint): [number, number, number, number] {
  if (fp.courtyardBbox) {
    return [fp.courtyardBbox[0], fp.courtyardBbox[1], fp.courtyardBbox[2], fp.courtyardBbox[3]];
  }
  if (fp.pads.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pad of fp.pads) {
      const [pMinX, pMinY, pMaxX, pMaxY] = computePadBbox(pad);
      if (pMinX < minX) minX = pMinX;
      if (pMinY < minY) minY = pMinY;
      if (pMaxX > maxX) maxX = pMaxX;
      if (pMaxY > maxY) maxY = pMaxY;
    }
    return [minX, minY, maxX, maxY];
  }
  if (fp.bodySizeMm) {
    const hw = fp.bodySizeMm[0] / 2;
    const hh = fp.bodySizeMm[1] / 2;
    return [fp.at[0] - hw, fp.at[1] - hh, fp.at[0] + hw, fp.at[1] + hh];
  }
  return [fp.at[0] - 0.5, fp.at[1] - 0.5, fp.at[0] + 0.5, fp.at[1] + 0.5];
}

function computePolygonBbox(pts: ReadonlyArray<readonly [number, number]>): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function extractBoardNetIndex(board: KiCadBoard): Map<string, { rawName: string; netId: number; padCount: number }> {
  const map = new Map<string, { rawName: string; netId: number; padCount: number }>();

  const touch = (rawName: string, netId: number, padDelta: number) => {
    const norm = normalizeNetName(rawName);
    if (!norm) return;
    const existing = map.get(norm);
    if (existing) {
      existing.padCount += padDelta;
      if (existing.netId === 0 && netId > 0) existing.netId = netId;
    } else {
      map.set(norm, { rawName, netId, padCount: padDelta });
    }
  };

  for (const net of board.nets) {
    if (net.name) touch(net.name, net.id, 0);
  }
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (pad.netName) touch(pad.netName, pad.netId, 1);
    }
  }
  for (const seg of board.segments) {
    if (seg.netName) touch(seg.netName, seg.netId, 0);
  }
  for (const via of board.vias) {
    if (via.netName) touch(via.netName, via.netId, 0);
  }
  for (const zone of board.zones) {
    if (zone.netName) touch(zone.netName, zone.netId, 0);
  }

  return map;
}

/**
 * Builds cross-domain TGG correspondences connecting KiCad schematic symbols/nets,
 * PCB footprints/nets, Modelica electrical parameters (`R`, `C`, `L`), and MCAD
 * courtyard / mounting-hole / board-outline anchors.
 */
export function buildKiCadTggCorrespondences(input: {
  schematic?: KiCadSchematic | undefined;
  board?: KiCadBoard | undefined;
  modelicaPrefix?: string | undefined;
}): KiCadDigitalThread {
  const links: KiCadTggLink[] = [];
  const unlinkedSchematicRefs: string[] = [];
  const unlinkedBoardRefs: string[] = [];
  const modelicaBindings: string[] = [];
  const mcadAnchors: KiCadMcadAnchor[] = [];

  const prefix = input.modelicaPrefix?.trim() || "Board";
  const schDomain = normalizeTggLanguageId("kicad_sch") || "kicad_sch";
  const pcbDomain = normalizeTggLanguageId("kicad_pcb") || "kicad_pcb";
  const modelicaDomain = normalizeTggLanguageId("modelica") || "modelica";
  const mcadDomain = normalizeTggLanguageId("mcad") || "mcad";

  const schByRef = input.schematic ? groupSchematicByRef(input.schematic) : new Map<string, KiCadSymbolInstance[]>();
  const fpByRef = new Map<string, KiCadFootprint>();
  if (input.board) {
    for (const fp of input.board.footprints) {
      if (fp.refDes) fpByRef.set(fp.refDes, fp);
    }
  }

  if (input.schematic && input.board) {
    for (const [refDes, units] of schByRef) {
      const sym = units[0]!;
      const fp = fpByRef.get(refDes);
      if (fp) {
        links.push({
          id: `sch_to_pcb_component:${refDes}`,
          kind: "sch_to_pcb_component",
          sourceDomain: schDomain,
          sourceId: refDes,
          targetDomain: pcbDomain,
          targetId: refDes,
          attributes: {
            refDes,
            value: fp.value || sym.value,
            footprint: fp.libId || sym.footprint || "",
            layer: fp.layer,
            schematicLibId: sym.libId,
            valueMatch: !sym.value || !fp.value || sym.value === fp.value,
            footprintMatch: !sym.footprint || !fp.libId || sym.footprint === fp.libId,
          },
        });
      } else {
        unlinkedSchematicRefs.push(refDes);
      }
    }

    for (const fp of input.board.footprints) {
      if (fp.refDes && !schByRef.has(fp.refDes)) {
        unlinkedBoardRefs.push(fp.refDes);
      }
    }

    const schNet = extractSchematicNetlist(input.schematic);
    const pcbNetMap = extractBoardNetIndex(input.board);
    const seenNormNets = new Set<string>();

    for (const net of schNet.netlist.nets) {
      const norm = normalizeNetName(net.id);
      if (!norm || seenNormNets.has(norm)) continue;
      const pcbEntry = pcbNetMap.get(norm);
      if (!pcbEntry) continue;
      seenNormNets.add(norm);
      links.push({
        id: `sch_to_pcb_net:${norm}`,
        kind: "sch_to_pcb_net",
        sourceDomain: schDomain,
        sourceId: net.id,
        targetDomain: pcbDomain,
        targetId: pcbEntry.rawName,
        attributes: {
          normalizedNet: norm,
          netId: pcbEntry.netId,
          schematicPins: net.pins.length,
          pcbPads: pcbEntry.padCount,
        },
      });
    }
  } else if (input.schematic) {
    for (const refDes of schByRef.keys()) {
      unlinkedSchematicRefs.push(refDes);
    }
  } else if (input.board) {
    for (const fp of input.board.footprints) {
      if (fp.refDes) unlinkedBoardRefs.push(fp.refDes);
    }
  }

  if (input.board) {
    for (const fp of input.board.footprints) {
      const ref = fp.refDes || fp.libId;
      if (!ref) continue;
      const sym = fp.refDes ? schByRef.get(fp.refDes)?.[0] : undefined;

      // Project passive R / C / L values to Modelica parameter bindings
      const kind = classifyPassiveKind(ref, fp.libId, sym);
      if (kind !== null) {
        const rawValue = fp.value || sym?.value || "";
        const siValue = parseValueWithFallback(rawValue);
        if (siValue !== null) {
          const binding = `${prefix}.${ref}.${kind}`;
          modelicaBindings.push(binding);
          links.push({
            id: `pcb_to_modelica:${ref}`,
            kind: "pcb_to_modelica",
            sourceDomain: pcbDomain,
            sourceId: ref,
            targetDomain: modelicaDomain,
            targetId: binding,
            attributes: {
              refDes: ref,
              parameter: kind,
              rawValue,
              siValue,
              unit: kind === "R" ? "Ohm" : kind === "C" ? "F" : "H",
            },
          });
        }
      }

      // Extract footprint courtyard (or pad bbox) MCAD anchor
      const courtyardBbox = computeFootprintCourtyardBbox(fp);
      mcadAnchors.push({
        ref,
        kind: "footprint_courtyard",
        bboxMm: courtyardBbox,
        layer: fp.layer,
      });
      links.push({
        id: `pcb_to_mcad:courtyard:${ref}`,
        kind: "pcb_to_mcad",
        sourceDomain: pcbDomain,
        sourceId: ref,
        targetDomain: mcadDomain,
        targetId: `${mcadDomain}:${ref}`,
        attributes: {
          anchorKind: "footprint_courtyard",
          refDes: ref,
          layer: fp.layer,
          minX: courtyardBbox[0],
          minY: courtyardBbox[1],
          maxX: courtyardBbox[2],
          maxY: courtyardBbox[3],
        },
      });

      // Extract non-plated through-hole mounting holes
      for (let padIdx = 0; padIdx < fp.pads.length; padIdx++) {
        const pad = fp.pads[padIdx]!;
        if (pad.padType !== "np_thru_hole") continue;
        const holeId = `${ref}#${pad.number || String(padIdx + 1)}`;
        const holeBbox = computePadBbox(pad);
        const holeLayer = pad.layers[0] ?? fp.layer;
        mcadAnchors.push({
          ref: holeId,
          kind: "mounting_hole",
          bboxMm: holeBbox,
          layer: holeLayer,
        });
        links.push({
          id: `pcb_to_mcad:hole:${holeId}`,
          kind: "pcb_to_mcad",
          sourceDomain: pcbDomain,
          sourceId: holeId,
          targetDomain: mcadDomain,
          targetId: `${mcadDomain}:${holeId}`,
          attributes: {
            anchorKind: "mounting_hole",
            refDes: ref,
            padNumber: pad.number || String(padIdx + 1),
            drillMm: pad.drill,
            layer: holeLayer,
            minX: holeBbox[0],
            minY: holeBbox[1],
            maxX: holeBbox[2],
            maxY: holeBbox[3],
          },
        });
      }
    }

    if (input.board.outline.length >= 3) {
      const outlineBbox = computePolygonBbox(input.board.outline);
      mcadAnchors.push({
        ref: "BOARD_OUTLINE",
        kind: "board_outline",
        bboxMm: outlineBbox,
        layer: "Edge.Cuts",
      });
      links.push({
        id: "pcb_to_mcad:outline:BOARD_OUTLINE",
        kind: "pcb_to_mcad",
        sourceDomain: pcbDomain,
        sourceId: "BOARD_OUTLINE",
        targetDomain: mcadDomain,
        targetId: `${mcadDomain}:BOARD_OUTLINE`,
        attributes: {
          anchorKind: "board_outline",
          layer: "Edge.Cuts",
          vertexCount: input.board.outline.length,
          minX: outlineBbox[0],
          minY: outlineBbox[1],
          maxX: outlineBbox[2],
          maxY: outlineBbox[3],
        },
      });
    }
  }

  const projectionTable = createKiCadProjectionTable();

  return {
    links,
    unlinkedSchematicRefs,
    unlinkedBoardRefs,
    modelicaBindings,
    mcadAnchors,
    projectionTable,
  };
}

/**
 * Computes a forward Engineering Change Order (ECO) delta from a KiCad schematic
 * to its paired PCB layout, matching `verifySchematicPcbConsistency` semantics.
 */
export function computeKiCadSchematicToBoardEco(sch: KiCadSchematic, board: KiCadBoard): KiCadEcoPlan {
  const addFootprints: KiCadEcoPlan["addFootprints"] = [];
  const removeFootprints: string[] = [];
  const updateValues: KiCadEcoPlan["updateValues"] = [];
  const updateFootprints: KiCadEcoPlan["updateFootprints"] = [];
  const netChanges: KiCadEcoPlan["netChanges"] = [];

  const schNet = extractSchematicNetlist(sch);
  const netPinCount = new Map<string, number>();
  for (const n of schNet.netlist.nets) {
    netPinCount.set(n.id, n.pins.length);
  }

  const fpByRef = new Map<string, KiCadFootprint>();
  for (const fp of board.footprints) {
    if (fp.refDes) fpByRef.set(fp.refDes, fp);
  }

  const schByRef = groupSchematicByRef(sch);

  for (const [refDes, units] of schByRef) {
    const sym = units[0]!;
    const fp = fpByRef.get(refDes);
    if (!fp) {
      addFootprints.push({
        refDes,
        value: sym.value,
        footprint: sym.footprint ?? "",
      });

      const seenPins = new Set<string>();
      for (const unit of units) {
        for (const pin of unit.pins) {
          if (seenPins.has(pin.number)) continue;
          seenPins.add(pin.number);
          const schNetName = schNet.pinNetMap.get(`${refDes}.${pin.number}`);
          if (!schNetName) continue;
          const isConnectedInSch = (netPinCount.get(schNetName) ?? 0) >= 2 || !schNetName.startsWith("Net-(");
          if (isConnectedInSch) {
            netChanges.push({
              refDes,
              pad: pin.number,
              fromNet: "",
              toNet: schNetName,
            });
          }
        }
      }
      continue;
    }

    if (sym.value && fp.value !== sym.value) {
      updateValues.push({
        refDes,
        from: fp.value,
        to: sym.value,
      });
    }

    if (sym.footprint && fp.libId !== sym.footprint) {
      updateFootprints.push({
        refDes,
        from: fp.libId,
        to: sym.footprint,
      });
    }

    for (const pad of fp.pads) {
      const schNetName = schNet.pinNetMap.get(`${refDes}.${pad.number}`);
      if (!schNetName) continue;
      const isConnectedInSch = (netPinCount.get(schNetName) ?? 0) >= 2 || !schNetName.startsWith("Net-(");
      if (!pad.netName) {
        if (isConnectedInSch) {
          netChanges.push({
            refDes,
            pad: pad.number,
            fromNet: "",
            toNet: schNetName,
          });
        }
      } else if (normalizeNetName(schNetName) !== normalizeNetName(pad.netName)) {
        netChanges.push({
          refDes,
          pad: pad.number,
          fromNet: pad.netName,
          toNet: schNetName,
        });
      }
    }
  }

  for (const fp of board.footprints) {
    if (fp.refDes && !schByRef.has(fp.refDes)) {
      removeFootprints.push(fp.refDes);
    }
  }

  return {
    addFootprints,
    removeFootprints,
    updateValues,
    updateFootprints,
    netChanges,
  };
}

function clonePad(pad: KiCadPad): KiCadPad {
  return {
    ...pad,
    at: [pad.at[0], pad.at[1]],
    boardPos: [pad.boardPos[0], pad.boardPos[1]],
    size: [pad.size[0], pad.size[1]],
    layers: [...pad.layers],
    ...(pad.drillSize ? { drillSize: [pad.drillSize[0], pad.drillSize[1]] } : {}),
  };
}

function cloneFootprint(fp: KiCadFootprint): KiCadFootprint {
  return {
    ...fp,
    at: [fp.at[0], fp.at[1]],
    pads: fp.pads.map(clonePad),
    ...(fp.bodySizeMm ? { bodySizeMm: [fp.bodySizeMm[0], fp.bodySizeMm[1]] } : {}),
    ...(fp.courtyardBbox
      ? { courtyardBbox: [fp.courtyardBbox[0], fp.courtyardBbox[1], fp.courtyardBbox[2], fp.courtyardBbox[3]] }
      : {}),
    ...(fp.fabPolygon ? { fabPolygon: fp.fabPolygon.map((pt) => [pt[0], pt[1]] as [number, number]) } : {}),
    ...(fp.models3d
      ? {
          models3d: fp.models3d.map((m) => ({
            ...m,
            offsetMm: [m.offsetMm[0], m.offsetMm[1], m.offsetMm[2]],
            scale: [m.scale[0], m.scale[1], m.scale[2]],
            rotateDeg: [m.rotateDeg[0], m.rotateDeg[1], m.rotateDeg[2]],
          })),
        }
      : {}),
  };
}

function cloneBoard(board: KiCadBoard): KiCadBoard {
  return {
    ...board,
    layers: board.layers.map((l) => ({ ...l })),
    stackup: board.stackup.map((s) => ({ ...s })),
    nets: board.nets.map((n) => ({ ...n })),
    footprints: board.footprints.map(cloneFootprint),
    segments: board.segments.map((s) => ({
      ...s,
      start: [s.start[0], s.start[1]],
      end: [s.end[0], s.end[1]],
    })),
    arcs: board.arcs.map((a) => ({
      ...a,
      start: [a.start[0], a.start[1]],
      mid: [a.mid[0], a.mid[1]],
      end: [a.end[0], a.end[1]],
    })),
    vias: board.vias.map((v) => ({
      ...v,
      at: [v.at[0], v.at[1]],
      layers: [...v.layers],
    })),
    zones: board.zones.map((z) => ({
      ...z,
      vertices: z.vertices.map((pt) => [pt[0], pt[1]] as [number, number]),
      ...(z.filledPolygons
        ? {
            filledPolygons: z.filledPolygons.map((fp) => ({
              layer: fp.layer,
              vertices: fp.vertices.map((pt) => [pt[0], pt[1]] as [number, number]),
            })),
          }
        : {}),
    })),
    ...(board.keepoutZones
      ? {
          keepoutZones: board.keepoutZones.map((kz) => ({
            ...kz,
            layers: [...kz.layers],
            vertices: kz.vertices.map((pt) => [pt[0], pt[1]] as [number, number]),
          })),
        }
      : {}),
    outline: board.outline.map((pt) => [pt[0], pt[1]] as [number, number]),
    ...(board.outlineHoles
      ? {
          outlineHoles: board.outlineHoles.map((hole) => hole.map((pt) => [pt[0], pt[1]] as [number, number])),
        }
      : {}),
    ...(board.graphicLines
      ? {
          graphicLines: board.graphicLines.map((gl) => ({
            ...gl,
            start: [gl.start[0], gl.start[1]],
            end: [gl.end[0], gl.end[1]],
          })),
        }
      : {}),
    ...(board.graphicPolys
      ? {
          graphicPolys: board.graphicPolys.map((gp) => ({
            ...gp,
            vertices: gp.vertices.map((pt) => [pt[0], pt[1]] as [number, number]),
          })),
        }
      : {}),
    ...(board.graphicTexts
      ? {
          graphicTexts: board.graphicTexts.map((gt) => ({
            ...gt,
            at: [gt.at[0], gt.at[1]],
          })),
        }
      : {}),
    diagnostics: board.diagnostics.map((d) => ({ ...d })),
  };
}

function findNonOverlappingPosition(
  existingBboxes: ReadonlyArray<[number, number, number, number]>,
  outline: ReadonlyArray<readonly [number, number]>,
): [number, number] {
  const halfW = 1.8;
  const halfH = 1.2;
  const stepX = 6;
  const stepY = 5;

  let startX = 10;
  let startY = 10;
  if (outline.length >= 3) {
    const [oMinX, oMinY] = computePolygonBbox(outline);
    startX = oMinX + 5;
    startY = oMinY + 5;
  } else if (existingBboxes.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    for (const b of existingBboxes) {
      if (b[0] < minX) minX = b[0];
      if (b[1] < minY) minY = b[1];
    }
    startX = Math.floor(minX);
    startY = Math.floor(minY);
  }

  for (let row = 0; row < 64; row++) {
    for (let col = 0; col < 12; col++) {
      const cx = startX + col * stepX;
      const cy = startY + row * stepY;
      const overlaps = existingBboxes.some(
        (b) => !(cx + halfW <= b[0] || cx - halfW >= b[2] || cy + halfH <= b[1] || cy - halfH >= b[3]),
      );
      if (!overlaps) return [cx, cy];
    }
  }
  return [startX + existingBboxes.length * stepX, startY];
}

function makeStubPad(
  padNumber: string,
  fpAt: [number, number],
  localAt: [number, number],
  netId: number,
  netName: string,
): KiCadPad {
  return {
    number: padNumber,
    padType: "smd",
    shape: "rect",
    at: [localAt[0], localAt[1]],
    boardPos: [fpAt[0] + localAt[0], fpAt[1] + localAt[1]],
    rotation: 0,
    size: [0.9, 0.9],
    drill: 0,
    layers: ["F.Cu", "F.Paste", "F.Mask"],
    netId,
    netName,
  };
}

/**
 * Applies a forward `KiCadEcoPlan` to a cloned `KiCadBoard`, adding missing footprints
 * at non-overlapping grid positions with default pad stubs, removing orphan footprints,
 * reconciling values/footprints, and updating pad nets.
 */
export function applyKiCadEcoToBoard(board: KiCadBoard, eco: KiCadEcoPlan): KiCadBoard {
  const next = cloneBoard(board);

  const netIdByName = new Map<string, number>();
  const netIdByNorm = new Map<string, number>();
  let maxNetId = 0;
  for (const n of next.nets) {
    if (n.id > maxNetId) maxNetId = n.id;
    netIdByName.set(n.name, n.id);
    const norm = normalizeNetName(n.name);
    if (norm && !netIdByNorm.has(norm)) netIdByNorm.set(norm, n.id);
  }
  if (!netIdByName.has("")) {
    next.nets.unshift({ id: 0, name: "" });
    netIdByName.set("", 0);
  }

  const ensureNetId = (netName: string): number => {
    if (!netName) return 0;
    const exact = netIdByName.get(netName);
    if (exact !== undefined) return exact;
    const norm = normalizeNetName(netName);
    const byNorm = norm ? netIdByNorm.get(norm) : undefined;
    if (byNorm !== undefined) return byNorm;
    const id = ++maxNetId;
    next.nets.push({ id, name: netName });
    netIdByName.set(netName, id);
    if (norm) netIdByNorm.set(norm, id);
    return id;
  };

  // 1. Remove orphan footprints
  if (eco.removeFootprints.length > 0) {
    const removeSet = new Set(eco.removeFootprints);
    next.footprints = next.footprints.filter((fp) => !removeSet.has(fp.refDes));
  }

  const fpByRef = new Map<string, KiCadFootprint>();
  for (const fp of next.footprints) {
    if (fp.refDes) fpByRef.set(fp.refDes, fp);
  }

  // 2. Update values
  for (const upd of eco.updateValues) {
    const fp = fpByRef.get(upd.refDes);
    if (fp) fp.value = upd.to;
  }

  // 3. Update footprints
  for (const upd of eco.updateFootprints) {
    const fp = fpByRef.get(upd.refDes);
    if (fp) fp.libId = upd.to;
  }

  // 4. Add missing footprints at non-overlapping grid positions with default pad stubs
  const existingBboxes = next.footprints.map((fp) => computeFootprintCourtyardBbox(fp));
  const netChangesByRef = new Map<string, Array<{ pad: string; toNet: string }>>();
  for (const nc of eco.netChanges) {
    let list = netChangesByRef.get(nc.refDes);
    if (!list) {
      list = [];
      netChangesByRef.set(nc.refDes, list);
    }
    list.push({ pad: nc.pad, toNet: nc.toNet });
  }

  for (const add of eco.addFootprints) {
    if (fpByRef.has(add.refDes)) continue;
    const pos = findNonOverlappingPosition(existingBboxes, next.outline);
    const pendingNets = netChangesByRef.get(add.refDes) ?? [];
    const padNumbers = ["1", "2"];
    for (const p of pendingNets) {
      if (!padNumbers.includes(p.pad)) padNumbers.push(p.pad);
    }

    const pads: KiCadPad[] = padNumbers.map((padNum, idx) => {
      const localX = padNumbers.length === 2 ? (idx === 0 ? -0.8 : 0.8) : -0.8 + idx * 1.6;
      return makeStubPad(padNum, pos, [localX, 0], 0, "");
    });

    const newFp: KiCadFootprint = {
      libId: add.footprint || "ModelScript:Generic",
      refDes: add.refDes,
      value: add.value,
      layer: "F.Cu",
      at: pos,
      rotation: 0,
      pads,
      courtyardBbox: [pos[0] - 1.5, pos[1] - 0.8, pos[0] + 1.5, pos[1] + 0.8],
    };

    next.footprints.push(newFp);
    fpByRef.set(add.refDes, newFp);
    existingBboxes.push(computeFootprintCourtyardBbox(newFp));
  }

  // 5. Apply pad-level net changes
  for (const nc of eco.netChanges) {
    const fp = fpByRef.get(nc.refDes);
    if (!fp) continue;
    const netId = ensureNetId(nc.toNet);
    const existingPad = fp.pads.find((p) => p.number === nc.pad);
    if (existingPad) {
      existingPad.netName = nc.toNet;
      existingPad.netId = netId;
    } else {
      const idx = fp.pads.length;
      const localX = -0.8 + idx * 1.6;
      fp.pads.push(makeStubPad(nc.pad, fp.at, [localX, 0], netId, nc.toNet));
    }
  }

  return next;
}

function bboxEqual(
  a: readonly [number, number, number, number] | undefined,
  b: readonly [number, number, number, number] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function padsGeometrySignature(pads: readonly KiCadPad[]): string {
  return pads
    .map(
      (p) =>
        `${p.number}:${p.padType}:${p.shape}:${p.at[0]},${p.at[1]}:${p.boardPos[0]},${p.boardPos[1]}:${p.size[0]},${p.size[1]}:${p.drill}:${p.rotation}`,
    )
    .join("|");
}

function copperNetSignatures(board: KiCadBoard): Map<string, string[]> {
  const byNet = new Map<string, string[]>();
  const push = (netName: string, entry: string) => {
    const norm = normalizeNetName(netName) || netName;
    if (!norm) return;
    let list = byNet.get(norm);
    if (!list) {
      list = [];
      byNet.set(norm, list);
    }
    list.push(entry);
  };

  for (const s of board.segments) {
    push(
      s.netName || `net#${s.netId}`,
      `seg:${s.layer}:${s.width}:${s.start[0]},${s.start[1]}->${s.end[0]},${s.end[1]}`,
    );
  }
  for (const a of board.arcs) {
    push(
      a.netName || `net#${a.netId}`,
      `arc:${a.layer}:${a.width}:${a.start[0]},${a.start[1]}-${a.mid[0]},${a.mid[1]}-${a.end[0]},${a.end[1]}`,
    );
  }
  for (const v of board.vias) {
    push(v.netName || `net#${v.netId}`, `via:${v.at[0]},${v.at[1]}:${v.size}:${v.drill}:${v.layers.join(",")}`);
  }
  for (const z of board.zones) {
    push(z.netName || `net#${z.netId}`, `zone:${z.layer}:${z.vertices.map((pt) => `${pt[0]},${pt[1]}`).join(";")}`);
  }

  for (const list of byNet.values()) {
    list.sort();
  }
  return byNet;
}

function outlineSignature(outline: ReadonlyArray<readonly [number, number]>): string {
  return outline.map((pt) => `${pt[0]},${pt[1]}`).join(";");
}

function anchorMatchesRef(anchorRef: string, refDes: string): boolean {
  return (
    anchorRef === refDes ||
    anchorRef.startsWith(`${refDes}#`) ||
    anchorRef.startsWith(`${refDes}:`) ||
    anchorRef.startsWith(`${refDes}.`)
  );
}

/**
 * Computes the cross-domain blast radius of a PCB edit (`before` -> `after`)
 * over a `KiCadDigitalThread`, listing changed components/nets, impacted TGG links,
 * stale Modelica bindings, impacted MCAD anchors, and recommended verification checks.
 */
export function computeKiCadBlastRadius(
  before: KiCadBoard,
  after: KiCadBoard,
  thread: KiCadDigitalThread,
  changedFiles?: ChangedFile[],
): KiCadBlastRadiusReport {
  const changedRefsSet = new Set<string>();
  const valueChangedRefs = new Set<string>();
  const placementChangedRefs = new Set<string>();
  const footprintChangedRefs = new Set<string>();
  const addedOrRemovedRefs = new Set<string>();
  const padNetChangedRefs = new Set<string>();
  const changedNetsSet = new Set<string>();

  const beforeFpMap = new Map<string, KiCadFootprint>();
  for (const fp of before.footprints) {
    const key = fp.refDes || fp.libId;
    if (key) beforeFpMap.set(key, fp);
  }
  const afterFpMap = new Map<string, KiCadFootprint>();
  for (const fp of after.footprints) {
    const key = fp.refDes || fp.libId;
    if (key) afterFpMap.set(key, fp);
  }

  for (const [ref, bFp] of beforeFpMap) {
    const aFp = afterFpMap.get(ref);
    if (!aFp) {
      changedRefsSet.add(ref);
      addedOrRemovedRefs.add(ref);
      for (const pad of bFp.pads) {
        if (pad.netName) changedNetsSet.add(pad.netName);
      }
      continue;
    }

    if (bFp.value !== aFp.value) {
      changedRefsSet.add(ref);
      valueChangedRefs.add(ref);
    }

    if (bFp.libId !== aFp.libId) {
      changedRefsSet.add(ref);
      footprintChangedRefs.add(ref);
    }

    const placementChanged =
      bFp.at[0] !== aFp.at[0] ||
      bFp.at[1] !== aFp.at[1] ||
      bFp.rotation !== aFp.rotation ||
      bFp.layer !== aFp.layer ||
      !bboxEqual(bFp.courtyardBbox, aFp.courtyardBbox) ||
      padsGeometrySignature(bFp.pads) !== padsGeometrySignature(aFp.pads);
    if (placementChanged) {
      changedRefsSet.add(ref);
      placementChangedRefs.add(ref);
    }

    const bPadNets = new Map<string, string>();
    for (const p of bFp.pads) bPadNets.set(p.number, p.netName);
    const aPadNets = new Map<string, string>();
    for (const p of aFp.pads) aPadNets.set(p.number, p.netName);

    const allPadNums = new Set([...bPadNets.keys(), ...aPadNets.keys()]);
    for (const num of allPadNums) {
      const bn = bPadNets.get(num) ?? "";
      const an = aPadNets.get(num) ?? "";
      if (normalizeNetName(bn) !== normalizeNetName(an)) {
        changedRefsSet.add(ref);
        padNetChangedRefs.add(ref);
        if (bn) changedNetsSet.add(bn);
        if (an) changedNetsSet.add(an);
      }
    }
  }

  for (const [ref, aFp] of afterFpMap) {
    if (!beforeFpMap.has(ref)) {
      changedRefsSet.add(ref);
      addedOrRemovedRefs.add(ref);
      for (const pad of aFp.pads) {
        if (pad.netName) changedNetsSet.add(pad.netName);
      }
    }
  }

  // Diff copper traces, arcs, vias, and zones by net
  const beforeCopper = copperNetSignatures(before);
  const afterCopper = copperNetSignatures(after);
  const allCopperNets = new Set([...beforeCopper.keys(), ...afterCopper.keys()]);
  let copperChanged = false;
  for (const net of allCopperNets) {
    const bSigs = beforeCopper.get(net) ?? [];
    const aSigs = afterCopper.get(net) ?? [];
    if (bSigs.length !== aSigs.length || bSigs.some((s, i) => s !== aSigs[i])) {
      copperChanged = true;
      changedNetsSet.add(net);
    }
  }

  // Diff explicit board nets table
  const beforeNetNames = new Set(before.nets.filter((n) => n.name).map((n) => normalizeNetName(n.name)));
  const afterNetNames = new Set(after.nets.filter((n) => n.name).map((n) => normalizeNetName(n.name)));
  let netListChanged = false;
  for (const n of beforeNetNames) {
    if (!afterNetNames.has(n)) {
      netListChanged = true;
      changedNetsSet.add(n);
    }
  }
  for (const n of afterNetNames) {
    if (!beforeNetNames.has(n)) {
      netListChanged = true;
      changedNetsSet.add(n);
    }
  }

  const outlineChanged = outlineSignature(before.outline) !== outlineSignature(after.outline);

  const changedNormNets = new Set<string>();
  for (const n of changedNetsSet) {
    changedNormNets.add(normalizeNetName(n));
  }

  const electricalRefs = new Set<string>([
    ...valueChangedRefs,
    ...addedOrRemovedRefs,
    ...footprintChangedRefs,
    ...padNetChangedRefs,
  ]);
  const mechanicalRefs = new Set<string>([...placementChangedRefs, ...footprintChangedRefs, ...addedOrRemovedRefs]);

  const impactedTggLinkIds: string[] = [];
  const impactedModelicaSet = new Set<string>();
  const impactedMcadSet = new Set<string>();

  for (const link of thread.links) {
    let impacted = false;
    if (link.kind === "sch_to_pcb_component") {
      if (changedRefsSet.has(link.sourceId) || changedRefsSet.has(link.targetId)) {
        impacted = true;
      }
    } else if (link.kind === "sch_to_pcb_net") {
      const attrNorm = typeof link.attributes["normalizedNet"] === "string" ? link.attributes["normalizedNet"] : "";
      if (
        changedNetsSet.has(link.sourceId) ||
        changedNetsSet.has(link.targetId) ||
        changedNormNets.has(normalizeNetName(link.sourceId)) ||
        changedNormNets.has(normalizeNetName(link.targetId)) ||
        (attrNorm !== "" && changedNormNets.has(attrNorm))
      ) {
        impacted = true;
      }
    } else if (link.kind === "pcb_to_modelica") {
      if (electricalRefs.has(link.sourceId)) {
        impacted = true;
        impactedModelicaSet.add(link.targetId);
      }
    } else if (link.kind === "pcb_to_mcad") {
      const attrRef = typeof link.attributes["refDes"] === "string" ? link.attributes["refDes"] : link.sourceId;
      if (link.sourceId === "BOARD_OUTLINE") {
        if (outlineChanged) {
          impacted = true;
          impactedMcadSet.add("BOARD_OUTLINE");
        }
      } else if (mechanicalRefs.has(attrRef) || mechanicalRefs.has(link.sourceId)) {
        impacted = true;
        impactedMcadSet.add(link.sourceId);
      }
    }

    if (impacted) {
      impactedTggLinkIds.push(link.id);
    }
  }

  // Also sweep thread.mcadAnchors directly in case anchors were provided outside links
  for (const anchor of thread.mcadAnchors) {
    if (anchor.ref === "BOARD_OUTLINE") {
      if (outlineChanged) impactedMcadSet.add("BOARD_OUTLINE");
      continue;
    }
    for (const ref of mechanicalRefs) {
      if (anchorMatchesRef(anchor.ref, ref)) {
        impactedMcadSet.add(anchor.ref);
      }
    }
  }

  const checkNeeded = new Set<string>();
  if (
    valueChangedRefs.size > 0 ||
    footprintChangedRefs.size > 0 ||
    addedOrRemovedRefs.size > 0 ||
    padNetChangedRefs.size > 0 ||
    netListChanged
  ) {
    checkNeeded.add("consistency");
  }
  if (
    placementChangedRefs.size > 0 ||
    footprintChangedRefs.size > 0 ||
    addedOrRemovedRefs.size > 0 ||
    copperChanged ||
    outlineChanged
  ) {
    checkNeeded.add("drc");
  }
  if (copperChanged || padNetChangedRefs.size > 0 || placementChangedRefs.size > 0) {
    checkNeeded.add("parasitics");
  }
  if (copperChanged || padNetChangedRefs.size > 0 || valueChangedRefs.size > 0 || addedOrRemovedRefs.size > 0) {
    checkNeeded.add("si-pi");
  }
  if (placementChangedRefs.size > 0 || footprintChangedRefs.size > 0 || addedOrRemovedRefs.size > 0 || outlineChanged) {
    checkNeeded.add("mcad-clearance");
  }

  const recommendedChecks = CANONICAL_CHECKS.filter((c) => checkNeeded.has(c));

  const hasBoardChanges = changedRefsSet.size > 0 || changedNetsSet.size > 0 || outlineChanged;
  const affectedFiles: ChangedFile[] = changedFiles
    ? [...changedFiles]
    : hasBoardChanges
      ? [{ path: "board.kicad_pcb", changeType: "modified" }]
      : [];

  return {
    changedRefs: [...changedRefsSet],
    changedNets: [...changedNetsSet],
    impactedModelicaBindings: [...impactedModelicaSet],
    impactedMcadAnchors: [...impactedMcadSet],
    impactedTggLinkIds,
    recommendedChecks,
    affectedFiles,
  };
}
