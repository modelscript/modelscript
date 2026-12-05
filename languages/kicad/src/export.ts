// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — KiCad 8 `.kicad_pcb` Exporter.
 *
 * Emits a standards-compliant KiCad 8 S-expression `.kicad_pcb` file from
 * ModelScript's canonical `PCBLayout`, enabling round-trip workflows with
 * Modelica, SPICE, IPC-2581, and `@modelscript/cad`.
 */

import type { PCBLayout } from "@modelscript/eda/ecad";
import { canonicalLayerToKiCad } from "./cad-bridge.js";
import type { KiCadLibPin, KiCadSchematic } from "./types.js";

export interface KiCadExportOptions {
  version?: string;
  generator?: string;
}

function quote(str: string): string {
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * Generates a deterministic RFC 4122 UUID v4-formatted string (`8-4-4-4-12` hex)
 * from an arbitrary string seed using 4-lane FNV-1a + Murmur3 finalizer mixing.
 */
export function deterministicUuid(seed: string): string {
  const bytes = new Uint8Array(16);
  for (let lane = 0; lane < 4; lane++) {
    let h = (0x811c9dc5 ^ (lane * 0x9e3779b9)) >>> 0;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i) + lane * 31;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b) >>> 0;
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35) >>> 0;
    h ^= h >>> 16;
    const off = lane * 4;
    bytes[off] = (h >>> 24) & 0xff;
    bytes[off + 1] = (h >>> 16) & 0xff;
    bytes[off + 2] = (h >>> 8) & 0xff;
    bytes[off + 3] = h & 0xff;
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function boardToLocalPad(fpAt: [number, number], fpRotDeg: number, padBoard: [number, number]): [number, number] {
  const dx = padBoard[0] - fpAt[0];
  const dy = padBoard[1] - fpAt[1];
  const rad = (fpRotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [dx * cos - dy * sin, dx * sin + dy * cos];
}

/**
 * Serializes a canonical `PCBLayout` into a KiCad 8 `.kicad_pcb` S-expression string.
 */
export function exportToKiCadPcb(layout: PCBLayout, options?: KiCadExportOptions): string {
  const version = options?.version ?? "20240108";
  const generator = options?.generator ?? "modelscript";

  const stackupThickness = (layout.stackup ?? []).reduce((sum, sl) => sum + (sl.thicknessMm ?? 0), 0);
  const boardThickness = stackupThickness > 0 ? stackupThickness : 1.6;

  const lines: string[] = [];
  lines.push(`(kicad_pcb`);
  lines.push(`  (version ${version})`);
  lines.push(`  (generator ${quote(generator)})`);
  lines.push(`  (general (thickness ${fmt(boardThickness)}))`);
  lines.push(`  (paper "A4")`);

  // Collect all copper layers referenced by stackup, traces, arcs, zones, or pads
  const copperLayers = new Set<string>(["F.Cu", "B.Cu"]);
  for (const sl of layout.stackup ?? []) {
    if (sl.type === "CONDUCTOR") copperLayers.add(canonicalLayerToKiCad(sl.name));
  }
  for (const t of layout.traces) copperLayers.add(canonicalLayerToKiCad(t.layer));
  for (const a of layout.arcs ?? []) copperLayers.add(canonicalLayerToKiCad(a.layer));
  for (const z of layout.zones ?? []) copperLayers.add(canonicalLayerToKiCad(z.layer));
  for (const p of layout.pads) {
    const kl = canonicalLayerToKiCad(p.layer);
    if (kl === "F.Cu" || kl === "B.Cu" || /^In\d+\.Cu$/.test(kl)) copperLayers.add(kl);
  }
  for (const v of layout.vias) {
    for (const l of v.layers ?? []) {
      const kl = canonicalLayerToKiCad(l);
      if (kl === "F.Cu" || kl === "B.Cu" || /^In\d+\.Cu$/.test(kl)) copperLayers.add(kl);
    }
  }
  const innerLayers = [...copperLayers].filter((l) => l !== "F.Cu" && l !== "B.Cu").sort();

  // Layers
  lines.push(`  (layers`);
  lines.push(`    (0 "F.Cu" signal)`);
  let nextInnerId = 1;
  for (const inner of innerLayers) {
    const inMatch = /^In(\d+)\.Cu$/.exec(inner);
    const id = inMatch ? Number.parseInt(inMatch[1]!, 10) : nextInnerId;
    nextInnerId = Math.max(nextInnerId + 1, id + 1);
    lines.push(`    (${id} ${quote(inner)} signal)`);
  }
  lines.push(`    (31 "B.Cu" signal)`);
  lines.push(`    (36 "B.SilkS" user "B.Silkscreen")`);
  lines.push(`    (37 "F.SilkS" user "F.Silkscreen")`);
  lines.push(`    (38 "B.Mask" user)`);
  lines.push(`    (39 "F.Mask" user)`);
  lines.push(`    (44 "Edge.Cuts" user)`);
  lines.push(`  )`);

  // Setup & Stackup
  if (layout.stackup && layout.stackup.length > 0) {
    lines.push(`  (setup`);
    lines.push(`    (stackup`);
    for (const sl of layout.stackup) {
      const kName = canonicalLayerToKiCad(sl.name);
      const kType = sl.type === "CONDUCTOR" ? "copper" : sl.type === "DIELECTRIC" ? "core" : sl.type.toLowerCase();
      lines.push(`      (layer ${quote(kName)}`);
      lines.push(`        (type ${quote(kType)})`);
      if (sl.thicknessMm !== undefined) lines.push(`        (thickness ${fmt(sl.thicknessMm)})`);
      if (sl.material) lines.push(`        (material ${quote(sl.material)})`);
      if (sl.dielectricConstant !== undefined) lines.push(`        (epsilon_r ${fmt(sl.dielectricConstant)})`);
      if (sl.lossTangent !== undefined) lines.push(`        (loss_tangent ${fmt(sl.lossTangent)})`);
      lines.push(`      )`);
    }
    lines.push(`    )`);
    lines.push(`  )`);
  }

  // Build net ID table (0 is always unconnected "")
  const netIdMap = new Map<string, number>();
  netIdMap.set("", 0);
  lines.push(`  (net 0 "")`);
  let nextNetId = 1;
  const registerNet = (name: string): number => {
    if (!name) return 0;
    const existing = netIdMap.get(name);
    if (existing !== undefined) return existing;
    const id = nextNetId++;
    netIdMap.set(name, id);
    lines.push(`  (net ${id} ${quote(name)})`);
    return id;
  };
  for (const n of layout.netlist.nets) registerNet(n.id);
  for (const t of layout.traces) registerNet(t.net);
  for (const p of layout.pads) registerNet(p.net);
  for (const v of layout.vias) registerNet(v.net);
  for (const z of layout.zones ?? []) registerNet(z.net);

  // Group pads by component
  const padsByComp = new Map<string, typeof layout.pads>();
  for (const pad of layout.pads) {
    const list = padsByComp.get(pad.component) ?? [];
    list.push(pad);
    padsByComp.set(pad.component, list);
  }

  // Footprints
  for (let fpIdx = 0; fpIdx < layout.netlist.components.length; fpIdx++) {
    const comp = layout.netlist.components[fpIdx]!;
    const pl = comp.placement;
    const fx = pl?.x ?? 0;
    const fy = pl?.y ?? 0;
    const frot = pl?.angle ?? 0;
    const flayer = canonicalLayerToKiCad(pl?.layer ?? "TopCopper");
    const libId = pl?.footprint ?? "ModelScript:Generic";
    const bomEntry = layout.bom?.[comp.name];
    const fpUuid = deterministicUuid(`fp:${fpIdx}:${comp.name}:${libId}`);

    lines.push(`  (footprint ${quote(libId)}`);
    lines.push(`    (layer ${quote(flayer)})`);
    lines.push(`    (uuid ${quote(fpUuid)})`);
    lines.push(`    (at ${fmt(fx)} ${fmt(fy)}${frot !== 0 ? ` ${fmt(frot)}` : ""})`);
    const silkLayer = flayer === "B.Cu" ? "B.SilkS" : "F.SilkS";
    lines.push(
      `    (property "Reference" ${quote(comp.name)} (at ${fmt(fx)} ${fmt(fy)}) (layer ${quote(silkLayer)}) (effects (font (size 1 1) (thickness 0.15))))`,
    );
    lines.push(
      `    (property "Value" ${quote(bomEntry?.value ?? comp.name)} (at ${fmt(fx)} ${fmt(fy)}) (layer ${quote(silkLayer)}) (effects (font (size 1 1) (thickness 0.15))))`,
    );
    if (bomEntry?.mpn) lines.push(`    (property "MPN" ${quote(bomEntry.mpn)})`);
    const compPads = padsByComp.get(comp.name) ?? [];
    if (bomEntry?.dnp) {
      const fpAttr = compPads.some((p) => p.drill > 0) ? "thru_hole" : "smd";
      lines.push(`    (attr ${fpAttr} dnp)`);
    }

    for (let idx = 0; idx < compPads.length; idx++) {
      const p = compPads[idx]!;
      const pinNum = comp.pins[idx] ?? String(idx + 1);
      const localAt = boardToLocalPad([fx, fy], frot, p.center);
      const padType = p.drill > 0 ? (p.plated === false ? "np_thru_hole" : "thru_hole") : "smd";
      const kLayer = canonicalLayerToKiCad(p.layer);
      const pLayers = p.drill > 0 ? `"*.Cu" "*.Mask"` : quote(kLayer);
      const netId = registerNet(p.net);
      const drillPart =
        p.drillWidth !== undefined && p.drillHeight !== undefined && Math.abs(p.drillWidth - p.drillHeight) > 1e-4
          ? ` (drill oval ${fmt(p.drillWidth)} ${fmt(p.drillHeight)})`
          : p.drill > 0
            ? ` (drill ${fmt(p.drill)})`
            : "";
      const rotPart = p.rotation !== undefined ? ` ${fmt(p.rotation)}` : "";
      const rratioPart = p.shape === "roundrect" ? " (roundrect_rratio 0.25)" : "";
      const padUuid = deterministicUuid(`pad:${comp.name}:${pinNum}:${idx}`);
      lines.push(
        `    (pad ${quote(pinNum)} ${padType} ${p.shape} (at ${fmt(localAt[0])} ${fmt(localAt[1])}${rotPart}) (size ${fmt(p.width)} ${fmt(p.height)})${drillPart} (layers ${pLayers})${rratioPart} (net ${netId} ${quote(p.net)}) (uuid ${quote(padUuid)}))`,
      );
    }
    lines.push(`  )`);
  }

  // Board Outline & Interior Cutout Holes (Edge.Cuts gr_line segments)
  const emitEdgeLoop = (verts: readonly [number, number][]) => {
    if (verts.length < 3) return;
    for (let i = 0; i < verts.length; i++) {
      const a = verts[i]!;
      const b = verts[(i + 1) % verts.length]!;
      lines.push(
        `  (gr_line (start ${fmt(a[0])} ${fmt(a[1])}) (end ${fmt(b[0])} ${fmt(b[1])}) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))`,
      );
    }
  };
  if (layout.outline) {
    emitEdgeLoop(layout.outline.vertices);
    for (const hole of layout.outline.holes ?? []) {
      emitEdgeLoop(hole);
    }
  }

  // Board Silkscreen / Mask Graphic Lines, Polygons, and Texts
  for (const gl of layout.graphicLines ?? []) {
    lines.push(
      `  (gr_line (start ${fmt(gl.start[0])} ${fmt(gl.start[1])}) (end ${fmt(gl.end[0])} ${fmt(gl.end[1])}) (stroke (width ${fmt(gl.width)}) (type solid)) (layer ${quote(canonicalLayerToKiCad(gl.layer))}))`,
    );
  }
  for (const gp of layout.graphicPolys ?? []) {
    if (gp.vertices.length < 3) continue;
    const pts = gp.vertices.map(([x, y]) => `(xy ${fmt(x)} ${fmt(y)})`).join(" ");
    lines.push(
      `  (gr_poly (pts ${pts}) (stroke (width 0.15) (type solid)) (fill ${gp.filled ? "yes" : "none"}) (layer ${quote(canonicalLayerToKiCad(gp.layer))}))`,
    );
  }
  for (const gt of layout.graphicTexts ?? []) {
    const rot = gt.rotation ?? 0;
    const justifyParts: string[] = [];
    if (gt.justify && gt.justify !== "center") justifyParts.push(gt.justify);
    if (gt.mirrored) justifyParts.push("mirror");
    const justifyStr = justifyParts.length > 0 ? ` (justify ${justifyParts.join(" ")})` : "";
    lines.push(
      `  (gr_text ${quote(gt.text)} (at ${fmt(gt.at[0])} ${fmt(gt.at[1])} ${fmt(rot)}) (layer ${quote(canonicalLayerToKiCad(gt.layer))}) (effects (font (size ${fmt(gt.charHeightMm)} ${fmt(gt.charHeightMm)}) (thickness ${fmt(gt.strokeWidthMm)}))${justifyStr}))`,
    );
  }

  // Segments
  for (let i = 0; i < layout.traces.length; i++) {
    const t = layout.traces[i]!;
    const netId = registerNet(t.net);
    const uuid = deterministicUuid(`seg:${i}:${t.start[0]},${t.start[1]}->${t.end[0]},${t.end[1]}:${t.layer}:${netId}`);
    lines.push(
      `  (segment (start ${fmt(t.start[0])} ${fmt(t.start[1])}) (end ${fmt(t.end[0])} ${fmt(t.end[1])}) (width ${fmt(t.width)}) (layer ${quote(canonicalLayerToKiCad(t.layer))}) (net ${netId}) (uuid ${quote(uuid)}))`,
    );
  }

  // Arcs
  const arcs = layout.arcs ?? [];
  for (let i = 0; i < arcs.length; i++) {
    const a = arcs[i]!;
    const netId = registerNet(a.net);
    const uuid = deterministicUuid(`arc:${i}:${a.start[0]},${a.start[1]}->${a.end[0]},${a.end[1]}:${a.layer}:${netId}`);
    lines.push(
      `  (arc (start ${fmt(a.start[0])} ${fmt(a.start[1])}) (mid ${fmt(a.mid[0])} ${fmt(a.mid[1])}) (end ${fmt(a.end[0])} ${fmt(a.end[1])}) (width ${fmt(a.width)}) (layer ${quote(canonicalLayerToKiCad(a.layer))}) (net ${netId}) (uuid ${quote(uuid)}))`,
    );
  }

  // Vias
  for (let i = 0; i < layout.vias.length; i++) {
    const v = layout.vias[i]!;
    const netId = registerNet(v.net);
    const outer = v.drill + 2 * v.annularRing;
    const vLayers =
      v.layers && v.layers.length >= 2
        ? `${quote(canonicalLayerToKiCad(v.layers[0]))} ${quote(canonicalLayerToKiCad(v.layers[1]))}`
        : `"F.Cu" "B.Cu"`;
    const uuid = deterministicUuid(`via:${i}:${v.center[0]},${v.center[1]}:${v.drill}:${netId}`);
    lines.push(
      `  (via (at ${fmt(v.center[0])} ${fmt(v.center[1])}) (size ${fmt(outer)}) (drill ${fmt(v.drill)}) (layers ${vLayers}) (net ${netId}) (uuid ${quote(uuid)}))`,
    );
  }

  // Copper Zones
  const zones = layout.zones ?? [];
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i]!;
    const netId = registerNet(z.net);
    const uuid = deterministicUuid(`zone:${i}:${z.net}:${z.layer}:${z.vertices.length}`);
    lines.push(
      `  (zone (net ${netId}) (net_name ${quote(z.net)}) (layer ${quote(canonicalLayerToKiCad(z.layer))}) (uuid ${quote(uuid)})`,
    );
    if (z.clearance !== undefined) {
      lines.push(`    (connect_pads (clearance ${fmt(z.clearance)}))`);
    }
    lines.push(`    (polygon (pts ${z.vertices.map(([x, y]) => `(xy ${fmt(x)} ${fmt(y)})`).join(" ")}))`);
    for (const poly of z.filledPolygons ?? []) {
      if (poly.length >= 3) {
        lines.push(
          `    (filled_polygon (layer ${quote(canonicalLayerToKiCad(z.layer))}) (pts ${poly.map(([x, y]) => `(xy ${fmt(x)} ${fmt(y)})`).join(" ")}))`,
        );
      }
    }
    lines.push(`  )`);
  }

  lines.push(`)`);
  return lines.join("\n");
}

interface ExportableSheetPin {
  name: string;
  direction?: string;
  at?: [number, number];
}

interface ExportableSheetInstance {
  project: string;
  path: string;
  page?: string;
}

interface ExportableSheet {
  sheetName?: string;
  name?: string;
  sheetFile?: string;
  file?: string;
  at?: [number, number];
  size?: [number, number];
  pins?: ExportableSheetPin[];
  instances?: ExportableSheetInstance[];
}

/**
 * Serializes a parsed or synthesized `KiCadSchematic` into a KiCad 8
 * `.kicad_sch` S-expression string suitable for round-trip parsing.
 */
export function exportToKiCadSchematic(sch: KiCadSchematic, options?: KiCadExportOptions): string {
  const version = options?.version ?? (sch.version || "20231120");
  const generator = options?.generator ?? (sch.generator || "modelscript");
  const schUuid = deterministicUuid(`kicad_sch:${version}:${generator}:${sch.symbols.length}:${sch.wires.length}`);

  const lines: string[] = [];
  lines.push(`(kicad_sch`);
  lines.push(`  (version ${version})`);
  lines.push(`  (generator ${quote(generator)})`);
  lines.push(`  (uuid ${quote(schUuid)})`);
  lines.push(`  (paper "A4")`);

  // lib_symbols
  lines.push(`  (lib_symbols`);
  for (const [libId, libSym] of Object.entries(sch.libSymbols)) {
    lines.push(`    (symbol ${quote(libId)}`);
    if (libSym.isPower) {
      lines.push(`      (power)`);
    }
    if (libSym.extends) {
      lines.push(`      (extends ${quote(libSym.extends)})`);
    }
    const colonIdx = libId.indexOf(":");
    const baseName = colonIdx >= 0 ? libId.slice(colonIdx + 1) : libId;
    const pinGroups = new Map<string, KiCadLibPin[]>();
    for (const pin of libSym.pins) {
      const key = `${pin.unit ?? 0}_${pin.convert ?? 1}`;
      let group = pinGroups.get(key);
      if (!group) {
        group = [];
        pinGroups.set(key, group);
      }
      group.push(pin);
    }
    for (const [suffix, pins] of pinGroups) {
      lines.push(`      (symbol ${quote(`${baseName}_${suffix}`)}`);
      for (const pin of pins) {
        lines.push(
          `        (pin ${pin.electricalType} line (at ${fmt(pin.at[0])} ${fmt(pin.at[1])} ${fmt(pin.rotation)}) (length 2.54)`,
        );
        lines.push(`          (name ${quote(pin.name)} (effects (font (size 1.27 1.27))))`);
        lines.push(`          (number ${quote(pin.number)} (effects (font (size 1.27 1.27))))`);
        lines.push(`        )`);
      }
      lines.push(`      )`);
    }
    lines.push(`    )`);
  }
  lines.push(`  )`);

  // Wires
  for (let i = 0; i < sch.wires.length; i++) {
    const w = sch.wires[i]!;
    const uuid = deterministicUuid(`wire:${i}:${w.start[0]},${w.start[1]}->${w.end[0]},${w.end[1]}`);
    lines.push(
      `  (wire (pts (xy ${fmt(w.start[0])} ${fmt(w.start[1])}) (xy ${fmt(w.end[0])} ${fmt(w.end[1])})) (stroke (width 0) (type default)) (uuid ${quote(uuid)}))`,
    );
  }

  // Buses
  const buses = sch.buses ?? [];
  for (let i = 0; i < buses.length; i++) {
    const b = buses[i]!;
    const uuid = deterministicUuid(`bus:${i}:${b.start[0]},${b.start[1]}->${b.end[0]},${b.end[1]}`);
    lines.push(
      `  (bus (pts (xy ${fmt(b.start[0])} ${fmt(b.start[1])}) (xy ${fmt(b.end[0])} ${fmt(b.end[1])})) (stroke (width 0) (type default)) (uuid ${quote(uuid)}))`,
    );
  }

  // Bus entries
  const busEntries = sch.busEntries ?? [];
  for (let i = 0; i < busEntries.length; i++) {
    const be = busEntries[i]!;
    const uuid = deterministicUuid(`bus_entry:${i}:${be.at[0]},${be.at[1]}:${be.size[0]},${be.size[1]}`);
    lines.push(
      `  (bus_entry (at ${fmt(be.at[0])} ${fmt(be.at[1])}) (size ${fmt(be.size[0])} ${fmt(be.size[1])}) (stroke (width 0) (type default)) (uuid ${quote(uuid)}))`,
    );
  }

  // Bus aliases
  for (const ba of sch.busAliases ?? []) {
    const members = ba.members.map((m) => quote(m)).join(" ");
    lines.push(`  (bus_alias ${quote(ba.name)}${members ? ` (members ${members})` : " (members)"})`);
  }

  // Junctions
  for (let i = 0; i < sch.junctions.length; i++) {
    const j = sch.junctions[i]!;
    const uuid = deterministicUuid(`junction:${i}:${j.at[0]},${j.at[1]}`);
    lines.push(`  (junction (at ${fmt(j.at[0])} ${fmt(j.at[1])}) (diameter 0) (color 0 0 0 0) (uuid ${quote(uuid)}))`);
  }

  // No-connect markers
  for (let i = 0; i < sch.noConnects.length; i++) {
    const nc = sch.noConnects[i]!;
    const uuid = deterministicUuid(`nc:${i}:${nc.at[0]},${nc.at[1]}`);
    lines.push(`  (no_connect (at ${fmt(nc.at[0])} ${fmt(nc.at[1])}) (uuid ${quote(uuid)}))`);
  }

  // Labels (local, global, hierarchical)
  for (let i = 0; i < sch.labels.length; i++) {
    const lbl = sch.labels[i]!;
    const uuid = deterministicUuid(`lbl:${i}:${lbl.kind}:${lbl.name}:${lbl.at[0]},${lbl.at[1]}`);
    lines.push(
      `  (${lbl.kind} ${quote(lbl.name)} (at ${fmt(lbl.at[0])} ${fmt(lbl.at[1])} 0) (effects (font (size 1.27 1.27))) (uuid ${quote(uuid)}))`,
    );
  }

  // Symbol instances
  for (let i = 0; i < sch.symbols.length; i++) {
    const sym = sch.symbols[i]!;
    const symUuid = deterministicUuid(`sym:${i}:${sym.libId}:${sym.refDes}:${sym.at[0]},${sym.at[1]}`);
    const sx = fmt(sym.at[0]);
    const sy = fmt(sym.at[1]);
    lines.push(`  (symbol`);
    lines.push(`    (lib_id ${quote(sym.libId)})`);
    lines.push(`    (at ${sx} ${sy} ${fmt(sym.rotation)})`);
    if (sym.mirror === "x" || sym.mirror === "y") {
      lines.push(`    (mirror ${sym.mirror})`);
    }
    if (sym.unit !== undefined) lines.push(`    (unit ${sym.unit})`);
    if (sym.convert !== undefined) lines.push(`    (convert ${sym.convert})`);
    if (sym.inBom !== undefined) lines.push(`    (in_bom ${sym.inBom ? "yes" : "no"})`);
    if (sym.onBoard !== undefined) lines.push(`    (on_board ${sym.onBoard ? "yes" : "no"})`);
    if (sym.dnp !== undefined) lines.push(`    (dnp ${sym.dnp ? "yes" : "no"})`);
    lines.push(`    (uuid ${quote(symUuid)})`);
    lines.push(`    (property "Reference" ${quote(sym.refDes)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27))))`);
    lines.push(`    (property "Value" ${quote(sym.value)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27))))`);
    if (sym.footprint !== undefined) {
      lines.push(
        `    (property "Footprint" ${quote(sym.footprint)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
      );
    }
    if (sym.simDevice !== undefined) {
      lines.push(
        `    (property "Sim.Device" ${quote(sym.simDevice)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
      );
    }
    if (sym.simParams !== undefined) {
      lines.push(
        `    (property "Sim.Params" ${quote(sym.simParams)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
      );
    }
    if (sym.simPins !== undefined) {
      lines.push(
        `    (property "Sim.Pins" ${quote(sym.simPins)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
      );
    }
    if (sym.simLibrary !== undefined) {
      lines.push(
        `    (property "Sim.Library" ${quote(sym.simLibrary)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
      );
    }
    if (sym.simName !== undefined) {
      lines.push(
        `    (property "Sim.Name" ${quote(sym.simName)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
      );
    }
    if (sym.simType !== undefined) {
      lines.push(
        `    (property "Sim.Type" ${quote(sym.simType)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
      );
    }
    const extraProps = (sym as unknown as Record<string, unknown>)["properties"];
    if (extraProps && typeof extraProps === "object" && !Array.isArray(extraProps)) {
      const reserved = new Set([
        "reference",
        "value",
        "footprint",
        "sim.device",
        "sim.params",
        "sim.pins",
        "sim.library",
        "sim.name",
        "sim.type",
      ]);
      for (const [k, v] of Object.entries(extraProps as Record<string, unknown>)) {
        if (typeof v === "string" && !reserved.has(k.toLowerCase())) {
          lines.push(
            `    (property ${quote(k)} ${quote(v)} (at ${sx} ${sy} 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
          );
        }
      }
    }
    for (const p of sym.pins) {
      const pUuid = deterministicUuid(`sympin:${symUuid}:${p.number}`);
      lines.push(`    (pin ${quote(p.number)} (uuid ${quote(pUuid)}))`);
    }
    if (sym.instances && sym.instances.length > 0) {
      const byProject = new Map<string, typeof sym.instances>();
      for (const inst of sym.instances) {
        let arr = byProject.get(inst.project);
        if (!arr) {
          arr = [];
          byProject.set(inst.project, arr);
        }
        arr.push(inst);
      }
      lines.push(`    (instances`);
      for (const [proj, entries] of byProject) {
        lines.push(`      (project ${quote(proj)}`);
        for (const entry of entries) {
          lines.push(`        (path ${quote(entry.path)}`);
          lines.push(`          (reference ${quote(entry.reference)})`);
          if (entry.unit !== undefined) lines.push(`          (unit ${entry.unit})`);
          lines.push(`        )`);
        }
        lines.push(`      )`);
      }
      lines.push(`    )`);
    }
    lines.push(`  )`);
  }

  // Hierarchical sheets (when present on schematic object)
  const sheets = (sch as unknown as { sheets?: ExportableSheet[] }).sheets;
  if (Array.isArray(sheets)) {
    for (let i = 0; i < sheets.length; i++) {
      const sh = sheets[i]!;
      const shAt = sh.at ?? [0, 0];
      const shSize = sh.size ?? [25.4, 25.4];
      const sheetName = sh.sheetName ?? sh.name ?? `Sheet${i + 1}`;
      const sheetFile = sh.sheetFile ?? sh.file ?? "";
      const shUuid = deterministicUuid(`sheet:${i}:${sheetName}:${sheetFile}`);
      lines.push(`  (sheet (at ${fmt(shAt[0])} ${fmt(shAt[1])}) (size ${fmt(shSize[0])} ${fmt(shSize[1])})`);
      lines.push(`    (stroke (width 0.1524) (type solid))`);
      lines.push(`    (fill (color 0 0 0 0.0000))`);
      lines.push(`    (uuid ${quote(shUuid)})`);
      lines.push(
        `    (property "Sheetname" ${quote(sheetName)} (at ${fmt(shAt[0])} ${fmt(shAt[1])} 0) (effects (font (size 1.27 1.27))))`,
      );
      lines.push(
        `    (property "Sheetfile" ${quote(sheetFile)} (at ${fmt(shAt[0])} ${fmt(shAt[1])} 0) (effects (font (size 1.27 1.27))))`,
      );
      for (let pi = 0; pi < (sh.pins ?? []).length; pi++) {
        const pin = sh.pins![pi]!;
        const pAt = pin.at ?? shAt;
        const pUuid = deterministicUuid(`sheetpin:${shUuid}:${pi}:${pin.name}`);
        lines.push(
          `    (pin ${quote(pin.name)} ${pin.direction ?? "bidirectional"} (at ${fmt(pAt[0])} ${fmt(pAt[1])} 0) (effects (font (size 1.27 1.27))) (uuid ${quote(pUuid)}))`,
        );
      }
      if (sh.instances && sh.instances.length > 0) {
        const byProject = new Map<string, ExportableSheetInstance[]>();
        for (const inst of sh.instances) {
          let arr = byProject.get(inst.project);
          if (!arr) {
            arr = [];
            byProject.set(inst.project, arr);
          }
          arr.push(inst);
        }
        lines.push(`    (instances`);
        for (const [proj, entries] of byProject) {
          lines.push(`      (project ${quote(proj)}`);
          for (const entry of entries) {
            lines.push(`        (path ${quote(entry.path)}`);
            if (entry.page !== undefined) lines.push(`          (page ${quote(entry.page)})`);
            lines.push(`        )`);
          }
          lines.push(`      )`);
        }
        lines.push(`    )`);
      }
      lines.push(`  )`);
    }
  }

  // ERC exclusions
  if (sch.ercExclusions && sch.ercExclusions.length > 0) {
    lines.push(`  (erc_exclusions ${sch.ercExclusions.map((ex) => quote(ex)).join(" ")})`);
  }

  lines.push(`)`);
  return lines.join("\n");
}
