// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Multi-Sheet Hierarchical Schematic Extractor.
 *
 * Parses `(sheet ...)` blocks with `(pin ...)` ports in parent `.kicad_sch`
 * files and merges parent + child sheets by binding parent sheet pins to
 * child `hierarchical_label` nets and unifying global/power nets across sheets.
 */

import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "@modelscript/eda/ecad";
import { parseKiCadSExpr } from "./parser/kicad-parser.js";
import { extractSchematicNetlist, type SchematicNetlistResult } from "./schematic-netlist.js";
import type { KiCadSchematic, SExprList } from "./types.js";

export interface KiCadSheetPin {
  name: string;
  direction: string;
  at: [number, number];
}

export interface KiCadSheetRef {
  sheetName: string;
  sheetFile: string;
  pins: KiCadSheetPin[];
}

function childLists(list: SExprList | undefined, head?: string): SExprList[] {
  if (!list) return [];
  const out: SExprList[] = [];
  for (const item of list.items) {
    if (item.kind === "list" && (head === undefined || item.head === head)) out.push(item);
  }
  return out;
}

function findList(list: SExprList | undefined, head: string): SExprList | undefined {
  return childLists(list, head)[0];
}

function atomAt(list: SExprList | undefined, idx: number): string | undefined {
  const it = list?.items[idx];
  return it && it.kind === "atom" ? it.value : undefined;
}

function numAt(list: SExprList | undefined, idx: number, fallback = 0): number {
  const raw = atomAt(list, idx);
  if (raw === undefined) return fallback;
  const v = Number.parseFloat(raw);
  return Number.isFinite(v) ? v : fallback;
}

/**
 * Extracts `(sheet ...)` sub-sheet references and their pins from raw `.kicad_sch` source.
 */
export function extractSheetRefs(source: string): KiCadSheetRef[] {
  const { roots } = parseKiCadSExpr(source);
  const root = roots.find((r) => r.head === "kicad_sch");
  if (!root) return [];

  const refs: KiCadSheetRef[] = [];
  for (const sh of childLists(root, "sheet")) {
    let sheetName = "";
    let sheetFile = "";
    for (const prop of childLists(sh, "property")) {
      const k = (atomAt(prop, 0) ?? "").toLowerCase();
      const v = atomAt(prop, 1) ?? "";
      if (k === "sheetname") sheetName = v;
      else if (k === "sheetfile") sheetFile = v;
    }
    const pins: KiCadSheetPin[] = childLists(sh, "pin").map((p) => {
      const atNode = findList(p, "at");
      return {
        name: atomAt(p, 0) ?? "",
        direction: atomAt(p, 1) ?? "bidirectional",
        at: [numAt(atNode, 0), numAt(atNode, 1)],
      };
    });
    if (sheetFile) refs.push({ sheetName: sheetName || sheetFile, sheetFile, pins });
  }
  return refs;
}

function ptKey(p: [number, number]): string {
  return `${Math.round(p[0] * 100)},${Math.round(p[1] * 100)}`;
}

function pointOnSegment(p: [number, number], a: [number, number], b: [number, number], eps = 0.02): boolean {
  const minX = Math.min(a[0], b[0]) - eps;
  const maxX = Math.max(a[0], b[0]) + eps;
  const minY = Math.min(a[1], b[1]) - eps;
  const maxY = Math.max(a[1], b[1]) + eps;
  if (p[0] < minX || p[0] > maxX || p[1] < minY || p[1] > maxY) return false;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < eps * eps) return Math.hypot(p[0] - a[0], p[1] - a[1]) <= eps;
  const cross = Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx);
  return cross / Math.sqrt(lenSq) <= eps;
}

function buildPointToNetResolver(
  sch: KiCadSchematic,
  netRes: SchematicNetlistResult,
  sheetRefs: KiCadSheetRef[],
): (pt: [number, number]) => string | undefined {
  const parent = new Map<string, string>();
  const ensure = (k: string): string => {
    if (!parent.has(k)) parent.set(k, k);
    return k;
  };
  const find = (k: string): string => {
    ensure(k);
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = k;
    while (c !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  for (const w of sch.wires) {
    union(ptKey(w.start), ptKey(w.end));
  }

  const candidatePoints: [number, number][] = [];
  for (const j of sch.junctions) candidatePoints.push(j.at);
  for (const lbl of sch.labels) candidatePoints.push(lbl.at);
  for (const sym of sch.symbols) {
    for (const pin of sym.pins) candidatePoints.push(pin.sheetPos);
  }
  for (const ref of sheetRefs) {
    for (const sp of ref.pins) candidatePoints.push(sp.at);
  }
  for (const pt of candidatePoints) {
    const k = ensure(ptKey(pt));
    for (const w of sch.wires) {
      if (pointOnSegment(pt, w.start, w.end)) {
        union(k, ptKey(w.start));
      }
    }
  }

  const labelFirstKey = new Map<string, string>();
  for (const lbl of sch.labels) {
    if (!lbl.name) continue;
    const k = ptKey(lbl.at);
    const prev = labelFirstKey.get(lbl.name);
    if (prev) union(prev, k);
    else labelFirstKey.set(lbl.name, k);
  }

  const powerFirstKey = new Map<string, string>();
  for (const sym of sch.symbols) {
    const isPower =
      sch.libSymbols[sym.libId]?.isPower ||
      sym.libId.startsWith("power:") ||
      sym.refDes.startsWith("#PWR") ||
      sym.refDes.startsWith("#FLG");
    if (!isPower) continue;
    if (sym.libId === "power:PWR_FLAG" || sym.value.toUpperCase() === "PWR_FLAG" || sym.refDes.startsWith("#FLG")) {
      continue;
    }
    const netName = sym.value || sym.libId.replace(/^power:/, "");
    if (!netName) continue;
    const k = ensure(ptKey(sym.pins[0]?.sheetPos ?? sym.at));
    const prev = powerFirstKey.get(netName);
    if (prev) union(prev, k);
    else powerFirstKey.set(netName, k);
  }

  const rootToNet = new Map<string, string>();
  for (const pd of netRes.pinDetails) {
    if (pd.netName) rootToNet.set(find(ptKey(pd.sheetPos)), pd.netName);
  }
  for (const [name, k] of labelFirstKey) {
    rootToNet.set(find(k), name);
  }
  for (const [name, k] of powerFirstKey) {
    rootToNet.set(find(k), name);
  }

  return (pt: [number, number]): string | undefined => {
    const direct = rootToNet.get(find(ptKey(pt)));
    if (direct) return direct;
    for (const w of sch.wires) {
      if (pointOnSegment(pt, w.start, w.end)) {
        const net = rootToNet.get(find(ptKey(w.start)));
        if (net) return net;
      }
    }
    return undefined;
  };
}

/**
 * Resolves a multi-sheet KiCad schematic hierarchy into a unified `NetlistGraph`.
 */
export function extractHierarchicalNetlist(
  rootSource: string,
  rootSch: KiCadSchematic,
  subSheets: Record<string, KiCadSchematic>,
  subSheetSources?: Record<string, string>,
): NetlistGraph {
  const rootNetRes = extractSchematicNetlist(rootSch);
  const rootSheetRefs = extractSheetRefs(rootSource);

  const components: NetlistComponent[] = [...rootNetRes.netlist.components];
  const mergedNets = new Map<string, NetlistPin[]>();

  for (const net of rootNetRes.netlist.nets) {
    mergedNets.set(net.id, [...net.pins]);
  }

  const rootResolvePoint = buildPointToNetResolver(rootSch, rootNetRes, rootSheetRefs);

  const mergeSubSheet = (
    ref: KiCadSheetRef,
    prefix: string,
    resolveParentNet: (pt: [number, number]) => string | undefined,
    visited: Set<string>,
  ): void => {
    if (visited.has(ref.sheetFile)) return;
    const childSch = subSheets[ref.sheetFile];
    if (!childSch) return;

    visited.add(ref.sheetFile);
    try {
      const childRes = extractSchematicNetlist(childSch);

      for (const c of childRes.netlist.components) {
        components.push({
          ...c,
          name: `${prefix}/${c.name}`,
        });
      }

      // Build mapping from child hierarchical_label name -> resolved parent net name
      const hierMap = new Map<string, string>();
      for (const sp of ref.pins) {
        const parentNet = resolveParentNet(sp.at) ?? sp.name;
        hierMap.set(sp.name, parentNet);
      }

      const globalNetNames = new Set(childSch.labels.filter((l) => l.kind === "global_label").map((l) => l.name));
      const powerNetNames = new Set(
        childSch.symbols
          .filter((s) => s.libId.startsWith("power:") || s.refDes.startsWith("#PWR"))
          .map((s) => s.value || s.libId.replace(/^power:/, "")),
      );

      const resolveChildNetName = (localNetId: string): string => {
        if (hierMap.has(localNetId)) return hierMap.get(localNetId)!;
        if (globalNetNames.has(localNetId) || powerNetNames.has(localNetId)) return localNetId;
        return `${prefix}/${localNetId}`;
      };

      for (const net of childRes.netlist.nets) {
        const targetNet = resolveChildNetName(net.id);
        const list = mergedNets.get(targetNet) ?? [];
        for (const p of net.pins) {
          list.push({
            name: `${prefix}/${p.component}.${p.localName}`,
            component: `${prefix}/${p.component}`,
            localName: p.localName,
          });
        }
        mergedNets.set(targetNet, list);
      }

      const childSource = subSheetSources?.[ref.sheetFile];
      if (childSource) {
        const nestedRefs = extractSheetRefs(childSource);
        if (nestedRefs.length > 0) {
          const childPointResolver = buildPointToNetResolver(childSch, childRes, nestedRefs);
          for (const nestedRef of nestedRefs) {
            const nestedPrefix = `${prefix}/${nestedRef.sheetName.replace(/[^A-Za-z0-9_]/g, "_")}`;
            mergeSubSheet(
              nestedRef,
              nestedPrefix,
              (pt) => {
                const rawNet = childPointResolver(pt);
                return rawNet ? resolveChildNetName(rawNet) : undefined;
              },
              visited,
            );
          }
        }
      }
    } finally {
      visited.delete(ref.sheetFile);
    }
  };

  const visited = new Set<string>();
  for (const ref of rootSheetRefs) {
    const prefix = ref.sheetName.replace(/[^A-Za-z0-9_]/g, "_");
    mergeSubSheet(ref, prefix, rootResolvePoint, visited);
  }

  const nets: Net[] = [];
  let totalPins = 0;
  for (const [id, pins] of mergedNets) {
    nets.push({ id, pins });
    totalPins += pins.length;
  }

  return {
    nets,
    components,
    totalPins,
    totalConnections: nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0),
  };
}
