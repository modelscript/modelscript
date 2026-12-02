// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — ECAD 3D/VR Signoff Overlays & Layer-Peel Engine.
 *
 * Aggregates DRC violations, 3D full-wave via stub-resonance EM hazards,
 * high-speed SI/timing constraint violations, and supply-chain BOM risks into
 * Three.js Y-up 3D overlay pins aligned 1:1 with `buildPcb3dScene`, and
 * provides non-mutating vertical layer-peel explosion for 3D PCBA meshes.
 */

import { DEFAULT_DESIGN_RULES, runDRC, type DRCPad, type PCBLayout } from "@modelscript/cad/ecad";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import { evaluateHighSpeedConstraints, type HighSpeedConstraintSet } from "./constraints.js";
import { analyzeBoardHighSpeedVias } from "./em/via-3d-em.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import { enrichBoardBomSync, type SupplyChainRiskCode, type SupplyChainRiskFlag } from "./supply-chain.js";
import type { KiCadBoard, KiCadFootprint } from "./types.js";

export type EcadVrOverlayKind = "drc" | "via_em" | "constraint" | "supply_chain" | "cross_probe";

export interface EcadVrOverlayPin {
  id: string;
  position: [number, number, number];
  label: string;
  title: string;
  subtitle: string;
  detail: string;
  severity: "error" | "warning" | "info";
  kind: EcadVrOverlayKind;
  refDes?: string | undefined;
  netName?: string | undefined;
  layer?: string | undefined;
  color: string;
}

export interface EcadVrOverlayOptions {
  nyquistGHz?: number | undefined;
  includeDrc?: boolean | undefined;
  includeViaEm?: boolean | undefined;
  includeSupplyChain?: boolean | undefined;
  constraints?: HighSpeedConstraintSet | undefined;
  maxPins?: number | undefined;
}

export interface EcadVrOverlayReport {
  pins: EcadVrOverlayPin[];
  counts: { drc: number; viaEm: number; constraint: number; supplyChain: number };
  boardCenterMm: [number, number];
  boardThicknessMm: number;
}

interface BoardBoundsMm {
  width: number;
  height: number;
  cx: number;
  cy: number;
}

const DEFAULT_TARGET_SPAN_UNITS = 24;

const QUALIFYING_SUPPLY_RISK_CODES: ReadonlySet<SupplyChainRiskCode> = new Set<SupplyChainRiskCode>([
  "obsolete_part",
  "nrnd_part",
  "out_of_stock",
  "unmatched_part",
]);

const SEVERITY_RANK: Readonly<Record<EcadVrOverlayPin["severity"], number>> = {
  error: 0,
  warning: 1,
  info: 2,
};

function computeBoardBoundsMm(layout: PCBLayout): BoardBoundsMm {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const include = (x: number, y: number, pad = 0): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - pad < minX) minX = x - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y - pad < minY) minY = y - pad;
    if (y + pad > maxY) maxY = y + pad;
  };

  if (layout.outline && layout.outline.vertices.length >= 3) {
    for (const [x, y] of layout.outline.vertices) include(x, y);
  } else {
    for (const p of layout.pads) include(p.center[0], p.center[1], Math.max(p.width, p.height) + 3);
    for (const t of layout.traces) {
      include(t.start[0], t.start[1], t.width + 2);
      include(t.end[0], t.end[1], t.width + 2);
    }
    for (const c of layout.netlist.components) {
      if (c.placement) include(c.placement.x, c.placement.y, 6);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 100;
    minY = 0;
    maxY = 60;
  }

  const width = Math.max(10, maxX - minX);
  const height = Math.max(10, maxY - minY);
  return {
    width,
    height,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
  };
}

function computeBoardThicknessMm(board: KiCadBoard): number {
  if (board.stackup.length === 0) return 1.6;

  const isCopper = (name: string, type: string): boolean => {
    const t = type.toLowerCase();
    return t.includes("copper") || t.includes("conductor") || name.endsWith(".Cu");
  };
  const isDielectric = (type: string): boolean => {
    const t = type.toLowerCase();
    return t.includes("core") || t.includes("prepreg") || t.includes("dielectric");
  };

  let firstCu = -1;
  let lastCu = -1;
  for (let i = 0; i < board.stackup.length; i++) {
    const sl = board.stackup[i]!;
    if (isCopper(sl.name, sl.type)) {
      if (firstCu < 0) firstCu = i;
      lastCu = i;
    }
  }

  let total = 0;
  if (firstCu >= 0 && lastCu >= firstCu) {
    for (let i = firstCu; i <= lastCu; i++) {
      const sl = board.stackup[i]!;
      total += sl.thicknessMm ?? (isDielectric(sl.type) ? 0.2 : 0.035);
    }
  } else {
    for (const sl of board.stackup) {
      total += sl.thicknessMm ?? 0.2;
    }
  }

  return total > 0 ? total : 1.6;
}

function isBottomLayerName(layer: string | undefined): boolean {
  if (!layer) return false;
  const l = layer.toLowerCase();
  return l.includes("bottom") || l === "b.cu" || l === "b.mask" || l === "b.silks" || l === "b.silkscreen";
}

function toWorldPosition(
  xMm: number,
  yMm: number,
  zHeightMm: number,
  bounds: BoardBoundsMm,
  scale: number,
): [number, number, number] {
  const safeX = Number.isFinite(xMm) ? xMm : bounds.cx;
  const safeY = Number.isFinite(yMm) ? yMm : bounds.cy;
  const safeZ = Number.isFinite(zHeightMm) ? zHeightMm : 0;
  return [(safeX - bounds.cx) * scale, safeZ * scale, (safeY - bounds.cy) * scale];
}

function surfaceLiftMm(boardThicknessMm: number, layer: string | undefined, extraMm = 0.5): number {
  const half = boardThicknessMm * 0.5 + extraMm;
  return isBottomLayerName(layer) ? -half : half;
}

function buildDrcPins(
  board: KiCadBoard,
  layout: PCBLayout,
  bounds: BoardBoundsMm,
  scale: number,
  boardThicknessMm: number,
): EcadVrOverlayPin[] {
  const expectedNets = new Map<string, string[]>();
  for (const net of layout.netlist.nets) {
    expectedNets.set(
      net.id,
      net.pins.map((p) => p.name),
    );
  }

  const padPinNumbers: string[] = [];
  const fpPosByRef = new Map<string, [number, number]>();
  const seenRefs = new Set<string>();
  let anonCounter = 1;
  for (const fp of board.footprints) {
    let ref = fp.refDes || fp.libId || `FP_${anonCounter}`;
    if (ref === "REF**" || seenRefs.has(ref)) {
      while (seenRefs.has(`${ref === "REF**" ? "MH" : ref}_${anonCounter}`)) anonCounter++;
      ref = `${ref === "REF**" ? "MH" : ref}_${anonCounter++}`;
    }
    seenRefs.add(ref);
    fpPosByRef.set(ref, [fp.at[0], fp.at[1]]);
    for (const pad of fp.pads) {
      padPinNumbers.push(pad.number);
    }
  }

  const drcPads: DRCPad[] = layout.pads.map((p, idx) => ({
    center: { x: p.center[0], y: p.center[1] },
    width: p.width,
    height: p.height,
    shape: p.shape,
    layer: p.layer,
    netId: p.net,
    component: p.component,
    pinName: padPinNumbers[idx] ?? `${idx + 1}`,
    selected: false,
    ...(p.layers !== undefined ? { layers: p.layers } : {}),
    ...(p.plated !== undefined ? { plated: p.plated } : {}),
  }));

  const drc = runDRC({
    traces: layout.traces.map((t) => ({
      points: [
        { x: t.start[0], y: t.start[1] },
        { x: t.end[0], y: t.end[1] },
      ],
      width: t.width,
      layer: t.layer,
      netId: t.net,
      selected: false,
    })),
    pads: drcPads,
    vias: layout.vias.map((v) => ({
      center: { x: v.center[0], y: v.center[1] },
      outerRadius: v.drill * 0.5 + v.annularRing,
      drillRadius: v.drill * 0.5,
      netId: v.net,
      selected: false,
    })),
    boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
    rules: DEFAULT_DESIGN_RULES,
    expectedNets,
  });

  const padPosByPinKey = new Map<string, [number, number]>();
  for (const p of drcPads) {
    padPosByPinKey.set(`${p.component}.${p.pinName}`, [p.center.x, p.center.y]);
  }

  return drc.violations.map((v, idx) => {
    let xMm = v.position.x;
    let yMm = v.position.y;
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm) || (v.rule === "unconnected-net" && xMm === 0 && yMm === 0)) {
      const firstObj = v.affectedObjects[0];
      const pinPos = firstObj ? padPosByPinKey.get(firstObj) : undefined;
      const fpPos = firstObj ? fpPosByRef.get(firstObj) : undefined;
      const fallback = pinPos ?? fpPos;
      if (fallback) {
        xMm = fallback[0];
        yMm = fallback[1];
      } else {
        xMm = bounds.cx;
        yMm = bounds.cy;
      }
    }

    const firstObj = v.affectedObjects[0];
    const refDes = firstObj && fpPosByRef.has(firstObj) ? firstObj : undefined;
    const netName = firstObj && expectedNets.has(firstObj) ? firstObj : undefined;
    const color = v.severity === "error" ? "#ef4444" : v.severity === "warning" ? "#f59e0b" : "#3b82f6";

    return {
      id: `drc-${v.id || idx}`,
      position: toWorldPosition(xMm, yMm, surfaceLiftMm(boardThicknessMm, undefined, 0.45), bounds, scale),
      label: v.rule,
      title: `DRC: ${v.rule}`,
      subtitle: v.affectedObjects.length > 0 ? v.affectedObjects.join(", ") : "Board layout",
      detail: v.message,
      severity: v.severity,
      kind: "drc",
      ...(refDes !== undefined ? { refDes } : {}),
      ...(netName !== undefined ? { netName } : {}),
      color,
    };
  });
}

function buildViaEmPins(
  board: KiCadBoard,
  nyquistGHz: number | undefined,
  bounds: BoardBoundsMm,
  scale: number,
  boardThicknessMm: number,
): EcadVrOverlayPin[] {
  const report = analyzeBoardHighSpeedVias(board, nyquistGHz !== undefined ? { nyquistGHz } : {});
  return report.criticalVias.map((via, idx) => {
    const sev: EcadVrOverlayPin["severity"] = via.backdrillRecommended || via.s21AtNyquistDb < -3 ? "error" : "warning";
    const resStr = via.stubResonanceGHz !== null ? ` · fres ${via.stubResonanceGHz.toFixed(1)} GHz` : "";
    return {
      id: `via-em-${idx}-${via.netName}`,
      position: toWorldPosition(
        via.position[0],
        via.position[1],
        surfaceLiftMm(boardThicknessMm, via.startLayer, 0.55),
        bounds,
        scale,
      ),
      label: `Via Stub ${via.stubLengthMm.toFixed(2)}mm`,
      title: via.backdrillRecommended ? `Backdrill Recommended (${via.netName})` : `Via EM Risk (${via.netName})`,
      subtitle: `${via.startLayer} -> ${via.endLayer} · stub ${via.stubLengthMm.toFixed(2)} mm${resStr}`,
      detail: via.riskReason ?? `S21=${via.s21AtNyquistDb.toFixed(2)} dB @ ${report.nyquistGHz} GHz`,
      severity: sev,
      kind: "via_em",
      netName: via.netName,
      layer: via.startLayer,
      color: "#ec4899",
    };
  });
}

function resolveConstraintTargetLocationMm(
  board: KiCadBoard,
  target: string,
  constraints: HighSpeedConstraintSet,
  fallback: BoardBoundsMm,
): { xMm: number; yMm: number; layer?: string | undefined } {
  const candidateNets: string[] = [target];
  if (target.includes("/")) {
    for (const part of target.split("/")) {
      if (part) candidateNets.push(part);
    }
  }
  for (const mg of constraints.matchGroups ?? []) {
    if (mg.name === target) {
      for (const n of mg.nets) {
        if (n && !n.includes("*")) candidateNets.push(n);
      }
    }
  }

  for (const netName of candidateNets) {
    for (const fp of board.footprints) {
      for (const pad of fp.pads) {
        if (pad.netName === netName) {
          const padLayer = pad.layers.find((l) => l.endsWith(".Cu")) ?? fp.layer;
          return { xMm: pad.boardPos[0], yMm: pad.boardPos[1], layer: padLayer };
        }
      }
    }
    for (const seg of board.segments) {
      if (seg.netName === netName) {
        return {
          xMm: (seg.start[0] + seg.end[0]) * 0.5,
          yMm: (seg.start[1] + seg.end[1]) * 0.5,
          layer: seg.layer,
        };
      }
    }
    for (const arc of board.arcs) {
      if (arc.netName === netName) {
        return { xMm: arc.mid[0], yMm: arc.mid[1], layer: arc.layer };
      }
    }
    for (const via of board.vias) {
      if (via.netName === netName) {
        return { xMm: via.at[0], yMm: via.at[1], layer: via.layers[0] };
      }
    }
  }

  return { xMm: fallback.cx, yMm: fallback.cy };
}

function buildConstraintPins(
  board: KiCadBoard,
  constraints: HighSpeedConstraintSet,
  bounds: BoardBoundsMm,
  scale: number,
  boardThicknessMm: number,
): EcadVrOverlayPin[] {
  const audit = evaluateHighSpeedConstraints(board, constraints);
  return audit.violations.map((v, idx) => {
    const loc = resolveConstraintTargetLocationMm(board, v.target, constraints, bounds);
    return {
      id: `constraint-${idx}-${v.rule}`,
      position: toWorldPosition(loc.xMm, loc.yMm, surfaceLiftMm(boardThicknessMm, loc.layer, 0.6), bounds, scale),
      label: `${v.rule}: ${v.target}`,
      title: `Constraint Violation (${v.category})`,
      subtitle: `${v.target} · limit ${v.limit}`,
      detail: v.message,
      severity: v.severity,
      kind: "constraint",
      netName: v.target,
      ...(loc.layer !== undefined ? { layer: loc.layer } : {}),
      color: "#f97316",
    };
  });
}

function buildSupplyChainPins(
  board: KiCadBoard,
  bounds: BoardBoundsMm,
  scale: number,
  boardThicknessMm: number,
): EcadVrOverlayPin[] {
  const supply = enrichBoardBomSync(board);
  const fpByRef = new Map<string, KiCadFootprint>();
  for (const fp of board.footprints) {
    if (fp.refDes && !fpByRef.has(fp.refDes)) {
      fpByRef.set(fp.refDes, fp);
    }
  }

  const risksByRef = new Map<string, SupplyChainRiskFlag[]>();
  for (const risk of supply.risks) {
    if (!QUALIFYING_SUPPLY_RISK_CODES.has(risk.code)) continue;
    for (const refDes of risk.refDesList) {
      let arr = risksByRef.get(refDes);
      if (!arr) {
        arr = [];
        risksByRef.set(refDes, arr);
      }
      arr.push(risk);
    }
  }

  const pins: EcadVrOverlayPin[] = [];
  for (const [refDes, refRisks] of risksByRef) {
    const fp = fpByRef.get(refDes);
    const xMm = fp ? fp.at[0] : bounds.cx;
    const yMm = fp ? fp.at[1] : bounds.cy;
    const layer = fp?.layer;
    const primary = refRisks.reduce((best, cur) =>
      SEVERITY_RANK[cur.severity] < SEVERITY_RANK[best.severity] ? cur : best,
    );
    const hasError = refRisks.some((r) => r.severity === "error");
    const severity: EcadVrOverlayPin["severity"] = hasError ? "error" : "warning";
    const color = severity === "error" ? "#ef4444" : "#eab308";
    const codes = refRisks.map((r) => r.code).join(", ");
    const mpnPart = primary.mpn ? ` (${primary.mpn})` : "";

    pins.push({
      id: `supply-chain-${refDes}-${primary.code}`,
      position: toWorldPosition(xMm, yMm, surfaceLiftMm(boardThicknessMm, layer, 0.7), bounds, scale),
      label: `${refDes}: ${primary.code}`,
      title: `Supply Chain Risk: ${refDes}${mpnPart}`,
      subtitle: `${codes}${fp?.value ? ` · ${fp.value}` : ""}`,
      detail: refRisks.map((r) => r.message).join(" "),
      severity,
      kind: "supply_chain",
      refDes,
      ...(layer !== undefined ? { layer } : {}),
      color,
    });
  }

  return pins;
}

/**
 * Aggregates DRC, 3D full-wave via EM, high-speed SI/timing constraints, and
 * supply-chain BOM risks into Three.js Y-up 3D overlay pins aligned 1:1 with
 * `buildPcb3dScene` world coordinates.
 */
export function buildKiCadVrSignoffOverlays(
  boardOrSource: KiCadBoard | string,
  options?: EcadVrOverlayOptions,
): EcadVrOverlayReport {
  const board = typeof boardOrSource === "string" ? parseKiCadBoard(boardOrSource) : boardOrSource;
  const layout = kicadBoardToPcbLayout(board);
  const bounds = computeBoardBoundsMm(layout);
  const maxSpan = Math.max(bounds.width, bounds.height, 10);
  const scale = DEFAULT_TARGET_SPAN_UNITS / maxSpan;
  const boardThicknessMm = computeBoardThicknessMm(board);

  const collected: EcadVrOverlayPin[] = [];

  if (options?.includeDrc !== false) {
    collected.push(...buildDrcPins(board, layout, bounds, scale, boardThicknessMm));
  }
  if (options?.includeViaEm !== false) {
    collected.push(...buildViaEmPins(board, options?.nyquistGHz, bounds, scale, boardThicknessMm));
  }
  if (options?.constraints !== undefined) {
    collected.push(...buildConstraintPins(board, options.constraints, bounds, scale, boardThicknessMm));
  }
  if (options?.includeSupplyChain !== false) {
    collected.push(...buildSupplyChainPins(board, bounds, scale, boardThicknessMm));
  }

  collected.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  const pins =
    options?.maxPins !== undefined && Number.isFinite(options.maxPins)
      ? collected.slice(0, Math.max(0, Math.floor(options.maxPins)))
      : collected;

  const counts = { drc: 0, viaEm: 0, constraint: 0, supplyChain: 0 };
  for (const pin of pins) {
    if (pin.kind === "drc") counts.drc++;
    else if (pin.kind === "via_em") counts.viaEm++;
    else if (pin.kind === "constraint") counts.constraint++;
    else if (pin.kind === "supply_chain") counts.supplyChain++;
  }

  return {
    pins,
    counts,
    boardCenterMm: [bounds.cx, bounds.cy],
    boardThicknessMm,
  };
}

function classifyLayerPeelFactor(componentName: string): number {
  const lower = componentName.toLowerCase();

  // Bottom layers (must precede generic silk/mask/pad/trace checks)
  const isBottom =
    lower.includes("bottom") ||
    lower.startsWith("bot") ||
    lower.includes("_bot") ||
    lower.startsWith("b.") ||
    lower.startsWith("b_");
  if (isBottom) {
    if (lower.includes("silk")) return -1.5;
    if (lower.includes("mask")) return -1.25;
    if (lower.includes("pad")) return -1.15;
    if (lower.includes("trace") || lower.includes("copper") || lower === "b.cu") return -1.0;
    return -2.0;
  }

  // Reference datum: substrate / FR4 core / neutral soldermask core
  if (lower.includes("substrate") || lower.includes("core") || lower.includes("fr4") || lower === "soldermask") {
    return 0;
  }

  // Inner copper planes (fractional shifts strictly between Substrate=0 and Top=1)
  const innerMatch = lower.match(/(?:inner(?:_?copper)?|in)(\d+)/);
  if (innerMatch) {
    const idx = Math.max(1, Number.parseInt(innerMatch[1]!, 10));
    return Math.max(0.15, 0.75 - (idx - 1) * 0.2);
  }
  if (lower.includes("inner")) {
    return 0.5;
  }

  // Top copper traces
  if (lower.includes("toptrace") || lower.includes("traces_top") || lower.includes("topcopper") || lower === "f.cu") {
    return 1.0;
  }

  // Top pads & plated leads/vias
  if (lower.includes("pad") || lower.includes("via") || lower.includes("enig_gold")) {
    return 1.25;
  }

  // Top silkscreen & solder mask
  if (lower.includes("silk") || lower.includes("mask") || lower.startsWith("f.")) {
    return 1.5;
  }

  // Top copper fallback
  if (lower.includes("top") || lower.includes("copper") || lower.includes("thermal_ir_")) {
    return 1.0;
  }

  // SMD/THT component bodies & external 3D models
  return 2.0;
}

/**
 * Applies a non-mutating vertical Y-axis layer-peel explosion to procedural 3D
 * PCBA meshes (`buildPcb3dScene` components), keeping Substrate/Core as the `0`
 * datum while separating bottom layers downward and inner/top/component layers upward.
 */
export function applyLayerPeelTo3dComponents<
  T extends { name: string; proceduralMesh?: { vertices: Float32Array | number[] } | undefined },
>(components: readonly T[], layerPeelMm: number): T[] {
  if (!Number.isFinite(layerPeelMm) || layerPeelMm <= 0) {
    return [...components];
  }

  return components.map((comp) => {
    if (!comp.proceduralMesh) {
      return comp;
    }
    const shift = classifyLayerPeelFactor(comp.name) * layerPeelMm;
    const srcVerts = comp.proceduralMesh.vertices;
    const clonedVerts = srcVerts instanceof Float32Array ? new Float32Array(srcVerts) : [...srcVerts];

    if (shift !== 0) {
      for (let i = 1; i < clonedVerts.length; i += 3) {
        clonedVerts[i] = (clonedVerts[i] ?? 0) + shift;
      }
    }

    return {
      ...comp,
      proceduralMesh: {
        ...comp.proceduralMesh,
        vertices: clonedVerts,
      },
    };
  });
}
