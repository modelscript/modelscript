// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  encodeGdsiiBinary,
  gdsiiToDieShotPng,
  lintGdsii,
  type GdsiiDiagnostic,
  type GdsiiDieStyle,
  type GdsiiElement,
  type GdsiiLayerDrcRule,
  type GdsiiLibrary,
  type GdsiiStructure,
} from "@modelscript/gdsii";
import { verifySynthesisEquivalence, type LecResult } from "../formal/lec.js";
import { TileIncrementalDrcEngine } from "../incremental/incremental-drc-3d.js";
import {
  detectRtlLanguage,
  synthesizeVerilogToGateNetlist,
  synthesizeVhdlToGateNetlist,
  type MappedGateNetlist,
  type SynthesisDiagnostic,
} from "../synth/synthesize.js";
import {
  computeSky130PinAccessMap,
  getCellInteriorM1Boxes,
  routePlacedDesign,
  type RoutingResult,
} from "./cts-route.js";
import { SKY130A_BEOL_RULES, type PdkBeolRules } from "./detailed-route.js";
import {
  getPlacedPinPosition,
  placeGateNetlist,
  type IoPinConstraint,
  type PlacementRegion,
  type PlacementResult,
} from "./floorplan-place.js";
import { CLEANROOM_STDCELLS, ROW_HEIGHT_DB, SITE_WIDTH_DB, type StdCellMacro } from "./stdcells.js";

export { CLEANROOM_DRC_RULES } from "./stdcells.js";

export interface TapeoutOptions {
  /** Source RTL language; auto-detected when omitted. */
  language?: "verilog" | "vhdl" | undefined;
  /** Optional top module name when multiple modules or extra files are provided. */
  topModule?: string | undefined;
  /** Additional Verilog/VHDL source strings for hierarchical multi-file synthesis. */
  extraSources?: readonly string[] | undefined;
  /** Standard-cell global placement solver (default: "auto" -> electrostatic when cells > 200). */
  placerMode?: "force" | "electrostatic" | "auto" | undefined;
  /** Target core row utilization [0.2..0.9] (default: 0.65). */
  utilization?: number | undefined;
  /** Target core aspect ratio width/height (default: 1.0). */
  aspectRatio?: number | undefined;
  /** Enable automatic decode `PLA_ROM` hard-macro inference from `casex` tables (default: true). */
  inferPla?: boolean | undefined;
  /** Enable automatic hierarchical floorplan regions & bit-slice alignment (default: true). */
  structuredFloorplan?: boolean | undefined;
  /** Explicit normalized placement regions overriding auto-derived floorplan zones. */
  regions?: readonly PlacementRegion[] | undefined;
  /** Align vector datapath cells by bit index into vertical columns or horizontal stripes (default: true when structured). */
  bitSliceAlignment?: boolean | undefined;
  /** Bit-slice lane orientation: `"horizontal"` (classic 8-stripe datapath) or `"vertical"` columns. */
  bitSliceAxis?: "horizontal" | "vertical" | undefined;
  /** Reserve open inter-region whitespace gutters for parallel bus routing (default: 2 rows when structured). */
  routingChannelRows?: number | undefined;
  /** Group multi-bit IO buses contiguously around the pad ring (default: true). */
  busGroupedIo?: boolean | undefined;
  /** Optional per-port or per-bus-root IO edge assignment constraints. */
  ioPinConstraints?: Record<string, IoPinConstraint> | undefined;
  /** Route multi-bit bus nets contiguously in bit order for parallel river-routing (default: true). */
  busBundledRouting?: boolean | undefined;
  /** Layer-stack / power-grid profile: `"modern"` (M1-M4), `"classic"` (low-M4), or `"vintage-nmos"` (M1-M2 planar + warm NMOS palette). */
  techProfile?: "modern" | "classic" | "vintage-nmos" | undefined;
  /** Emit a padless hard macro without outer seal ring or `IO_PAD` SREFs (for Tiny Tapeout / Caravel integration). */
  padlessMacro?: boolean | undefined;
  /** Run CDCL SAT Logic Equivalence Checking after synthesis (default: true). */
  verifyLec?: boolean | undefined;
  /** Render a photorealistic die-shot PNG alongside binary GDSII (default: false). */
  renderPng?: boolean | undefined;
  /** Die-shot optical style when `renderPng` is true (default: "optical-microscope"). */
  dieStyle?: GdsiiDieStyle | undefined;
  /** Die-shot resolution in pixels (default: 1024). */
  dieImageSize?: number | undefined;
}

export interface TapeoutResult {
  moduleName: string;
  netlist: MappedGateNetlist;
  lec: LecResult | null;
  placement: PlacementResult;
  routing: RoutingResult;
  library: GdsiiLibrary;
  gdsBytes: Uint8Array;
  drcDiagnostics: GdsiiDiagnostic[];
  synthesisDiagnostics: SynthesisDiagnostic[];
  diePng?: Uint8Array | undefined;
}

const cachedWireElement = new WeakMap<RoutingResult["wires"][number], GdsiiElement>();
const cachedViaElement = new WeakMap<RoutingResult["vias"][number], GdsiiElement>();

export type GdsRoutingLayerMap = Partial<Record<number, { layer: number; datatype: number }>>;

/**
 * Maps canonical cleanroom routing GDS layers (`5=M1`, `6=VIA1`, `7=M2`, `8=VIA2`,
 * `9=M3`, `10=VIA3`, `11=M4`, `12=PAD`) to native SkyWater SKY130A GDSII layer/datatype pairs.
 */
export const SKY130A_ROUTING_GDS_LAYER_MAP: GdsRoutingLayerMap = {
  5: { layer: 68, datatype: 20 }, // met1.drawing
  6: { layer: 68, datatype: 44 }, // via.drawing
  7: { layer: 69, datatype: 20 }, // met2.drawing
  8: { layer: 69, datatype: 44 }, // via2.drawing
  9: { layer: 70, datatype: 20 }, // met3.drawing
  10: { layer: 70, datatype: 44 }, // via3.drawing
  11: { layer: 71, datatype: 20 }, // met4.drawing
  12: { layer: 72, datatype: 20 }, // met5.drawing / pad
  13: { layer: 72, datatype: 20 }, // met5.drawing (overflow signal routing)
  14: { layer: 71, datatype: 44 }, // via4.drawing
};

function rectCenterBoundary(
  layer: number,
  cx: number,
  cy: number,
  halfX: number,
  halfY: number,
  datatype = 0,
): GdsiiElement {
  return {
    kind: "boundary",
    layer,
    datatype,
    xy: [
      { x: cx - halfX, y: cy - halfY },
      { x: cx + halfX, y: cy - halfY },
      { x: cx + halfX, y: cy + halfY },
      { x: cx - halfX, y: cy + halfY },
      { x: cx - halfX, y: cy - halfY },
    ],
  };
}

function viaCutBoundary(layer: number, cx: number, cy: number, half = 100, datatype = 0): GdsiiElement {
  return rectCenterBoundary(layer, cx, cy, half, half, datatype);
}

/**
 * Emits a SkyWater SKY130A foundry-compliant via cut with directional metal enclosure pads
 * on both lower and upper metal layers so `via.4a/via.5a`, `via2.4/via2.5`, `via3.4/via3.5`,
 * and minimum metal area (`m1.6`, `m2.6`, `m3.6`, `m4.4a`) rules are satisfied.
 */
function emitSky130ViaWithEnclosures(
  out: GdsiiElement[],
  canonViaLayer: number,
  cx: number,
  cy: number,
  isPdn = false,
  isStackedM3 = false,
): void {
  if (canonViaLayer === 6) {
    // via (68/44, 150x150nm): met1 260x320nm (+60nm X clearance on 460nm pitch), met2 260x320nm
    out.push(viaCutBoundary(68, cx, cy, 75, 44));
    out.push(rectCenterBoundary(68, cx, cy, 130, 160, 20));
    out.push(rectCenterBoundary(69, cx, cy, 130, 160, 20));
  } else if (canonViaLayer === 8) {
    // via2 (69/44, 200x200nm): met2 370x290nm (85nm X endcap meets via2.5/via2.4a, 45nm Y clears neighbor tracks)
    out.push(viaCutBoundary(69, cx, cy, 100, 44));
    out.push(rectCenterBoundary(69, cx, cy, 185, 145, 20));
    if (isPdn) {
      out.push(rectCenterBoundary(70, cx, cy, 200, 310, 20));
    } else {
      out.push(rectCenterBoundary(70, cx, cy, 190, 190, 20));
    }
  } else if (canonViaLayer === 14) {
    // via4 (71/44, 800x800nm): met4 1180x1180nm (via4.4=190nm), met5 1600x1600nm (m5.3=310nm)
    out.push(viaCutBoundary(71, cx, cy, 400, 44));
    out.push(rectCenterBoundary(71, cx, cy, 590, 590, 20));
    out.push(rectCenterBoundary(72, cx, cy, 800, 800, 20));
  } else {
    // via3 (70/44, 200x200nm): met3/met4 380x380nm signal / 640x380nm stacked M3 / 400x620nm PDN
    out.push(viaCutBoundary(70, cx, cy, 100, 44));
    if (isPdn) {
      out.push(rectCenterBoundary(70, cx, cy, 200, 310, 20));
      out.push(rectCenterBoundary(71, cx, cy, 200, 310, 20));
    } else {
      if (!isStackedM3) {
        out.push(rectCenterBoundary(70, cx, cy, 190, 190, 20));
      }
      out.push(rectCenterBoundary(71, cx, cy, 190, 190, 20));
    }
  }
}

const CANONICAL_BEOL_METALS = [5, 7, 9, 11, 13] as const;

/**
 * Emits a foundry-sized BEOL via cut with lower and upper metal enclosure pads
 * derived from `PdkBeolRules` for non-Sky130 foundry PDKs.
 */
function emitBeolViaWithEnclosures(
  out: GdsiiElement[],
  canonViaLayer: number,
  cx: number,
  cy: number,
  rules: PdkBeolRules,
  mapLayer: (canonLayer: number) => { layer: number; datatype: number },
): void {
  const viaRuleIndex: 0 | 1 | 2 | 3 = canonViaLayer === 6 ? 0 : canonViaLayer === 8 ? 1 : canonViaLayer === 10 ? 2 : 3;
  const vr = rules.vias[viaRuleIndex];
  const loMetalCanon = CANONICAL_BEOL_METALS[viaRuleIndex]!;
  const hiMetalCanon = CANONICAL_BEOL_METALS[viaRuleIndex + 1]!;
  const vMapped = mapLayer(canonViaLayer);
  const loMapped = mapLayer(loMetalCanon);
  const hiMapped = mapLayer(hiMetalCanon);
  out.push(viaCutBoundary(vMapped.layer, cx, cy, vr.cutHalfDb, vMapped.datatype));
  out.push(
    rectCenterBoundary(
      loMapped.layer,
      cx,
      cy,
      vr.gdsLowerHalfXDb ?? vr.lowerHalfXDb,
      vr.gdsLowerHalfYDb ?? vr.lowerHalfYDb,
      loMapped.datatype,
    ),
  );
  out.push(
    rectCenterBoundary(
      hiMapped.layer,
      cx,
      cy,
      vr.gdsUpperHalfXDb ?? vr.upperHalfXDb,
      vr.gdsUpperHalfYDb ?? vr.upperHalfYDb,
      hiMapped.datatype,
    ),
  );
}

interface NetMetalBox {
  layer: number;
  datatype: number;
  net: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function boxDistSq2D(
  ax0: number,
  ay0: number,
  ax1: number,
  ay1: number,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
): number {
  const dx = Math.max(0, ax0 - bx1, bx0 - ax1);
  const dy = Math.max(0, ay0 - by1, by0 - ay1);
  return dx * dx + dy * dy;
}

/**
 * PDK-generic spatial-hashed pass bridging same-net metal notches (`0 < gap < minSpaceDb`)
 * across routed wires, via enclosures, IO landing pads, and pin-access shapes while verifying
 * strict `>= minSpaceDb` Euclidean clearance from every foreign-net and `"__PDN__"` rectangle.
 */
function bridgeSameNetMetalNotches(
  topElements: GdsiiElement[],
  netMetalBoxes: NetMetalBox[],
  rules: PdkBeolRules,
  mapLayer: (canonLayer: number) => { layer: number; datatype: number },
): void {
  const byLayerDt = new Map<string, NetMetalBox[]>();
  for (let i = 0; i < netMetalBoxes.length; i++) {
    const b = netMetalBoxes[i]!;
    if (b.x1 <= b.x0 || b.y1 <= b.y0) continue;
    const key = `${b.layer}:${b.datatype}`;
    let arr = byLayerDt.get(key);
    if (!arr) {
      arr = [];
      byLayerDt.set(key, arr);
    }
    arr.push(b);
  }

  const bucketSize = 2000;
  const bucketKey = (gx: number, gy: number): number => ((gx + 16384) * 32768) ^ (gy + 16384);

  for (const m of rules.metals) {
    const mapped = mapLayer(m.canonicalLayer);
    const minSpace = m.minSpaceDb;
    const minWidth = m.widthDb;
    if (minSpace <= 0) continue;
    const boxes = byLayerDt.get(`${mapped.layer}:${mapped.datatype}`);
    if (!boxes || boxes.length < 2) continue;

    const minSpaceSq = minSpace * minSpace;
    const grid = new Map<number, number[]>();
    const insertToGrid = (idx: number, b: NetMetalBox): void => {
      const gx0 = Math.floor(b.x0 / bucketSize);
      const gx1 = Math.floor(b.x1 / bucketSize);
      const gy0 = Math.floor(b.y0 / bucketSize);
      const gy1 = Math.floor(b.y1 / bucketSize);
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const k = bucketKey(gx, gy);
          let arr = grid.get(k);
          if (!arr) {
            arr = [];
            grid.set(k, arr);
          }
          arr.push(idx);
        }
      }
    };
    for (let i = 0; i < boxes.length; i++) {
      insertToGrid(i, boxes[i]!);
    }

    let seenStamp = new Int32Array(Math.max(256, boxes.length * 2));
    let curStamp = 1;
    const nextStamp = (): number => {
      curStamp++;
      if (curStamp >= 0x7ffffff0) {
        seenStamp.fill(0);
        curStamp = 1;
      }
      return curStamp;
    };
    const ensureStampCap = (len: number): void => {
      if (len > seenStamp.length) {
        const next = new Int32Array(len * 2);
        next.set(seenStamp);
        seenStamp = next;
      }
    };

    const isForeignClearAndUncovered = (net: string, cx0: number, cy0: number, cx1: number, cy1: number): boolean => {
      const stamp = nextStamp();
      ensureStampCap(boxes.length);
      const gx0 = Math.floor((cx0 - minSpace) / bucketSize);
      const gx1 = Math.floor((cx1 + minSpace) / bucketSize);
      const gy0 = Math.floor((cy0 - minSpace) / bucketSize);
      const gy1 = Math.floor((cy1 + minSpace) / bucketSize);
      let covered = false;
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const arr = grid.get(bucketKey(gx, gy));
          if (!arr) continue;
          for (let k = 0; k < arr.length; k++) {
            const j = arr[k]!;
            if (seenStamp[j] === stamp) continue;
            seenStamp[j] = stamp;
            const o = boxes[j]!;
            if (o.net === net) {
              if (o.x0 <= cx0 && o.x1 >= cx1 && o.y0 <= cy0 && o.y1 >= cy1) {
                covered = true;
              }
              continue;
            }
            if (boxDistSq2D(cx0, cy0, cx1, cy1, o.x0, o.y0, o.x1, o.y1) < minSpaceSq) {
              return false;
            }
          }
        }
      }
      return !covered;
    };

    const emitBridge = (net: string, bx0: number, by0: number, bx1: number, by1: number): void => {
      if (bx1 <= bx0 || by1 <= by0) return;
      if (!isForeignClearAndUncovered(net, bx0, by0, bx1, by1)) return;
      topElements.push({
        kind: "boundary",
        layer: mapped.layer,
        datatype: mapped.datatype,
        xy: [
          { x: bx0, y: by0 },
          { x: bx1, y: by0 },
          { x: bx1, y: by1 },
          { x: bx0, y: by1 },
          { x: bx0, y: by0 },
        ],
      });
      const nb: NetMetalBox = {
        layer: mapped.layer,
        datatype: mapped.datatype,
        net,
        x0: bx0,
        y0: by0,
        x1: bx1,
        y1: by1,
      };
      const idx = boxes.length;
      boxes.push(nb);
      insertToGrid(idx, nb);
    };

    const expandSpanToMinWidth = (ov0: number, ov1: number, spanMin: number, spanMax: number): [number, number] => {
      if (ov1 - ov0 >= minWidth || spanMax - spanMin <= minWidth) {
        return ov1 - ov0 >= minWidth ? [ov0, ov1] : [spanMin, spanMax];
      }
      const mid = Math.round(((ov0 + ov1) * 0.5) / 5) * 5;
      let c0 = Math.max(spanMin, mid - Math.floor(minWidth * 0.5));
      let c1 = c0 + minWidth;
      if (c1 > spanMax) {
        c1 = spanMax;
        c0 = Math.max(spanMin, spanMax - minWidth);
      }
      return [c0, c1];
    };

    const initialCount = boxes.length;
    const maxTotalBoxes = initialCount * 3;
    const nbrBuf: number[] = [];
    for (let i = 0; i < boxes.length && boxes.length < maxTotalBoxes; i++) {
      const a = boxes[i]!;
      if (a.net === "__PDN__") continue;
      const stamp = nextStamp();
      ensureStampCap(boxes.length);
      nbrBuf.length = 0;
      const gx0 = Math.floor((a.x0 - minSpace) / bucketSize);
      const gx1 = Math.floor((a.x1 + minSpace) / bucketSize);
      const gy0 = Math.floor((a.y0 - minSpace) / bucketSize);
      const gy1 = Math.floor((a.y1 + minSpace) / bucketSize);
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const arr = grid.get(bucketKey(gx, gy));
          if (!arr) continue;
          for (let k = 0; k < arr.length; k++) {
            const j = arr[k]!;
            if (j <= i || seenStamp[j] === stamp) continue;
            seenStamp[j] = stamp;
            if (boxes[j]!.net === a.net) {
              nbrBuf.push(j);
            }
          }
        }
      }

      for (let ni = 0; ni < nbrBuf.length; ni++) {
        const b = boxes[nbrBuf[ni]!]!;
        const gapX = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
        const gapY = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
        if (gapX === 0 && gapY === 0) continue;
        if (gapX * gapX + gapY * gapY >= minSpaceSq) continue;

        if (gapX > 0 && gapY === 0) {
          const bx0 = Math.min(a.x1, b.x1);
          const bx1 = Math.max(a.x0, b.x0);
          const ovY0 = Math.max(a.y0, b.y0);
          const ovY1 = Math.min(a.y1, b.y1);
          const [by0, by1] = expandSpanToMinWidth(ovY0, ovY1, Math.min(a.y0, b.y0), Math.max(a.y1, b.y1));
          emitBridge(a.net, bx0, by0, bx1, by1);
        } else if (gapY > 0 && gapX === 0) {
          const by0 = Math.min(a.y1, b.y1);
          const by1 = Math.max(a.y0, b.y0);
          const ovX0 = Math.max(a.x0, b.x0);
          const ovX1 = Math.min(a.x1, b.x1);
          const [bx0, bx1] = expandSpanToMinWidth(ovX0, ovX1, Math.min(a.x0, b.x0), Math.max(a.x1, b.x1));
          emitBridge(a.net, bx0, by0, bx1, by1);
        } else {
          // Corner-to-corner diagonal same-net notch (`0 < gapX, gapY` with Euclidean dist < minSpace)
          const leftBox = a.x1 < b.x0 ? a : b;
          const rightBox = leftBox === a ? b : a;
          const botBox = a.y1 < b.y0 ? a : b;
          const topBox = botBox === a ? b : a;
          const ov = Math.round(minWidth * 0.5);
          let bx0 = Math.max(Math.min(a.x0, b.x0), leftBox.x1 - ov);
          let bx1 = Math.min(Math.max(a.x1, b.x1), rightBox.x0 + ov);
          let by0 = Math.max(Math.min(a.y0, b.y0), botBox.y1 - ov);
          let by1 = Math.min(Math.max(a.y1, b.y1), topBox.y0 + ov);
          if (bx0 - leftBox.x0 > 0 && bx0 - leftBox.x0 < minSpace) bx0 = leftBox.x0;
          if (rightBox.x1 - bx1 > 0 && rightBox.x1 - bx1 < minSpace) bx1 = rightBox.x1;
          if (by0 - botBox.y0 > 0 && by0 - botBox.y0 < minSpace) by0 = botBox.y0;
          if (topBox.y1 - by1 > 0 && topBox.y1 - by1 < minSpace) by1 = topBox.y1;
          emitBridge(a.net, bx0, by0, bx1, by1);
        }
      }
    }
  }
}

function repairTopMetalHolesAndArea(
  topElements: GdsiiElement[],
  rules: PdkBeolRules,
  mapLayer?: (canonLayer: number) => { layer: number; datatype: number },
  staticObstaclesByLayerDt?: ReadonlyMap<string, ReadonlyArray<{ x0: number; y0: number; x1: number; y1: number }>>,
): void {
  interface Box2D {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    isStatic?: boolean;
  }

  const targetLayers = rules.metals
    .filter((m) => m.minAreaDb2 > 0 || m.minHoleAreaDb2 > 0)
    .map((m) => {
      const mapped = mapLayer ? mapLayer(m.canonicalLayer) : { layer: m.gdsLayer, datatype: m.gdsDatatype };
      return {
        layer: mapped.layer,
        datatype: mapped.datatype,
        width: m.widthDb,
        preferHorizontal: m.canonicalLayer === 5 || m.canonicalLayer === 9 || m.canonicalLayer === 13,
        minHoleArea: m.minHoleAreaDb2,
        minArea: m.minAreaDb2,
        minSpace: m.minSpaceDb,
      };
    });
  if (targetLayers.length === 0) return;

  const byLayer = new Map<string, Box2D[]>();
  const dtByLayer = new Map<number, number[]>();
  for (const cfg of targetLayers) {
    const k = `${cfg.layer}:${cfg.datatype}`;
    if (!byLayer.has(k)) byLayer.set(k, []);
    const dts = dtByLayer.get(cfg.layer);
    if (dts) dts.push(cfg.datatype);
    else dtByLayer.set(cfg.layer, [cfg.datatype]);
  }

  for (let ei = 0; ei < topElements.length; ei++) {
    const el = topElements[ei]!;
    if (el.kind !== "boundary" && el.kind !== "path") continue;
    const dts = dtByLayer.get(el.layer);
    if (!dts || !dts.includes(el.datatype)) continue;
    const list = byLayer.get(`${el.layer}:${el.datatype}`);
    if (!list) continue;
    if (el.kind === "boundary" && el.xy.length >= 4) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const p of el.xy) {
        if (p.x < x0) x0 = p.x;
        if (p.x > x1) x1 = p.x;
        if (p.y < y0) y0 = p.y;
        if (p.y > y1) y1 = p.y;
      }
      if (x1 > x0 && y1 > y0) list.push({ x0, y0, x1, y1 });
    } else if (el.kind === "path" && el.xy.length >= 2) {
      const hw = Math.round((el.width ?? 0) * 0.5);
      const ext = el.pathtype === 2 ? hw : 0;
      for (let pi = 1; pi < el.xy.length; pi++) {
        const a = el.xy[pi - 1]!;
        const b = el.xy[pi]!;
        if (a.x === b.x) {
          list.push({
            x0: a.x - hw,
            y0: Math.min(a.y, b.y) - ext,
            x1: a.x + hw,
            y1: Math.max(a.y, b.y) + ext,
          });
        } else if (a.y === b.y) {
          list.push({
            x0: Math.min(a.x, b.x) - ext,
            y0: a.y - hw,
            x1: Math.max(a.x, b.x) + ext,
            y1: a.y + hw,
          });
        }
      }
    }
  }

  for (const cfg of targetLayers) {
    const layerKey = `${cfg.layer}:${cfg.datatype}`;
    const boxes = byLayer.get(layerKey)!;
    const staticObs = staticObstaclesByLayerDt?.get(layerKey);
    if (staticObs && staticObs.length > 0) {
      for (let si = 0; si < staticObs.length; si++) {
        const s = staticObs[si]!;
        boxes.push({ x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1, isStatic: true });
      }
    }
    const n = boxes.length;
    if (n === 0) continue;

    // Spatial hash union-find on touching/overlapping boxes
    const parent: number[] = new Array<number>(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (x: number): number => {
      while (parent[x]! !== x) {
        parent[x] = parent[parent[x]!]!;
        x = parent[x]!;
      }
      return x;
    };
    const unite = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const bucketSize = 2000;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const b = boxes[i]!;
      const gx0 = Math.floor(b.x0 / bucketSize);
      const gx1 = Math.floor(b.x1 / bucketSize);
      const gy0 = Math.floor(b.y0 / bucketSize);
      const gy1 = Math.floor(b.y1 / bucketSize);
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const key = `${gx},${gy}`;
          let arr = grid.get(key);
          if (!arr) {
            arr = [];
            grid.set(key, arr);
          } else {
            for (let k = 0; k < arr.length; k++) {
              const j = arr[k]!;
              const o = boxes[j]!;
              if (b.x0 <= o.x1 && b.x1 >= o.x0 && b.y0 <= o.y1 && b.y1 >= o.y0) {
                unite(i, j);
              }
            }
          }
          arr.push(i);
        }
      }
    }

    const comps = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      let arr = comps.get(r);
      if (!arr) {
        arr = [];
        comps.set(r, arr);
      }
      arr.push(i);
    }

    const emitBox = (x0: number, y0: number, x1: number, y1: number, compRoot?: number): void => {
      topElements.push({
        kind: "boundary",
        layer: cfg.layer,
        datatype: cfg.datatype,
        xy: [
          { x: x0, y: y0 },
          { x: x1, y: y0 },
          { x: x1, y: y1 },
          { x: x0, y: y1 },
          { x: x0, y: y0 },
        ],
      });
      if (compRoot !== undefined) {
        const idx = boxes.length;
        boxes.push({ x0, y0, x1, y1 });
        parent.push(compRoot);
        const gx0 = Math.floor(x0 / bucketSize);
        const gx1 = Math.floor(x1 / bucketSize);
        const gy0 = Math.floor(y0 / bucketSize);
        const gy1 = Math.floor(y1 / bucketSize);
        for (let gy = gy0; gy <= gy1; gy++) {
          for (let gx = gx0; gx <= gx1; gx++) {
            const key = `${gx},${gy}`;
            let arr = grid.get(key);
            if (!arr) {
              arr = [];
              grid.set(key, arr);
            }
            arr.push(idx);
          }
        }
      }
    };

    const clearForBox = (compRoot: number, cx0: number, cy0: number, cx1: number, cy1: number): boolean => {
      const sp = cfg.minSpace;
      const spSq = sp * sp;
      const gx0 = Math.floor((cx0 - sp) / bucketSize);
      const gx1 = Math.floor((cx1 + sp) / bucketSize);
      const gy0 = Math.floor((cy0 - sp) / bucketSize);
      const gy1 = Math.floor((cy1 + sp) / bucketSize);
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const arr = grid.get(`${gx},${gy}`);
          if (!arr) continue;
          for (let k = 0; k < arr.length; k++) {
            const j = arr[k]!;
            if (find(j) === compRoot) continue;
            const o = boxes[j]!;
            if (boxDistSq2D(cx0, cy0, cx1, cy1, o.x0, o.y0, o.x1, o.y1) < spSq) {
              return false;
            }
          }
        }
      }
      return true;
    };

    const tryPadIslandToMinArea = (compRoot: number, islandBoxes: Box2D[], deficit: number): boolean => {
      if (deficit <= 0) return true;
      const ordered = islandBoxes.slice().sort((a, b) => {
        const sa = Math.max(a.x1 - a.x0, a.y1 - a.y0);
        const sb = Math.max(b.x1 - b.x0, b.y1 - b.y0);
        return sb - sa;
      });
      for (let i = 0; i < ordered.length; i++) {
        const b = ordered[i]!;
        const w = b.x1 - b.x0;
        const h = b.y1 - b.y0;
        if (w <= 0 || h <= 0) continue;
        const needX = Math.ceil(deficit / h / 5) * 5;
        const halfX = Math.ceil((needX * 0.5) / 5) * 5;
        const needY = Math.ceil(deficit / w / 5) * 5;
        const halfY = Math.ceil((needY * 0.5) / 5) * 5;
        const needSq = Math.ceil(((Math.sqrt(w * h + deficit) - Math.min(w, h)) * 0.5) / 5) * 5;
        const cands: Array<[number, number, number, number]> =
          w >= h
            ? [
                [b.x0 - halfX, b.y0, b.x1 + halfX, b.y1],
                [b.x0, b.y0 - halfY, b.x1, b.y1 + halfY],
                [b.x0 - needSq, b.y0 - needSq, b.x1 + needSq, b.y1 + needSq],
                [b.x1 - 5, b.y0, b.x1 + needX, b.y1],
                [b.x0 - needX, b.y0, b.x0 + 5, b.y1],
                [b.x0, b.y1 - 5, b.x1, b.y1 + needY],
                [b.x0, b.y0 - needY, b.x1, b.y0 + 5],
              ]
            : [
                [b.x0, b.y0 - halfY, b.x1, b.y1 + halfY],
                [b.x0 - halfX, b.y0, b.x1 + halfX, b.y1],
                [b.x0 - needSq, b.y0 - needSq, b.x1 + needSq, b.y1 + needSq],
                [b.x0, b.y1 - 5, b.x1, b.y1 + needY],
                [b.x0, b.y0 - needY, b.x1, b.y0 + 5],
                [b.x1 - 5, b.y0, b.x1 + needX, b.y1],
                [b.x0 - needX, b.y0, b.x0 + 5, b.y1],
              ];
        for (const [cx0, cy0, cx1, cy1] of cands) {
          if (clearForBox(compRoot, cx0, cy0, cx1, cy1)) {
            emitBox(cx0, cy0, cx1, cy1, compRoot);
            return true;
          }
        }
        // Probe exact asymmetric extensions in -X/+X and -Y/+Y so tight channels still reach minArea
        const maxClearExtForBand = (
          dir: "l" | "r" | "d" | "u",
          band0: number,
          band1: number,
          maxProbe: number,
          overlap = 5,
        ): number => {
          let lo = 0;
          let hi = maxProbe;
          while (lo + 5 <= hi) {
            const step = Math.max(5, Math.floor(((hi - lo) * 0.5) / 5) * 5);
            const mid = Math.min(hi, lo + step);
            const ok =
              dir === "l"
                ? clearForBox(compRoot, b.x0 - mid, band0, b.x0 + overlap, band1)
                : dir === "r"
                  ? clearForBox(compRoot, b.x1 - overlap, band0, b.x1 + mid, band1)
                  : dir === "d"
                    ? clearForBox(compRoot, band0, b.y0 - mid, band1, b.y0 + overlap)
                    : clearForBox(compRoot, band0, b.y1 - overlap, band1, b.y1 + mid);
            if (ok) lo = mid;
            else hi = mid - 5;
          }
          return lo;
        };
        const extL = maxClearExtForBand("l", b.y0, b.y1, needX);
        const extR = maxClearExtForBand("r", b.y0, b.y1, needX);
        if (extL + extR >= needX) {
          const takeL = Math.min(extL, Math.ceil((needX - Math.min(extR, halfX)) / 5) * 5);
          const takeR = Math.min(extR, Math.ceil((needX - takeL) / 5) * 5);
          if (takeL + takeR >= needX) {
            if (takeL > 0 && clearForBox(compRoot, b.x0 - takeL, b.y0, b.x0 + 5, b.y1)) {
              emitBox(b.x0 - takeL, b.y0, b.x0 + 5, b.y1, compRoot);
            }
            if (takeR > 0 && clearForBox(compRoot, b.x1 - 5, b.y0, b.x1 + takeR, b.y1)) {
              emitBox(b.x1 - 5, b.y0, b.x1 + takeR, b.y1, compRoot);
            }
            return true;
          }
        }
        const extD = maxClearExtForBand("d", b.x0, b.x1, needY);
        const extU = maxClearExtForBand("u", b.x0, b.x1, needY);
        if (extD + extU >= needY) {
          const takeD = Math.min(extD, Math.ceil((needY - Math.min(extU, halfY)) / 5) * 5);
          const takeU = Math.min(extU, Math.ceil((needY - takeD) / 5) * 5);
          if (takeD + takeU >= needY) {
            if (takeD > 0 && clearForBox(compRoot, b.x0, b.y0 - takeD, b.x1, b.y0 + 5)) {
              emitBox(b.x0, b.y0 - takeD, b.x1, b.y0 + 5, compRoot);
            }
            if (takeU > 0 && clearForBox(compRoot, b.x0, b.y1 - 5, b.x1, b.y1 + takeU)) {
              emitBox(b.x0, b.y1 - 5, b.x1, b.y1 + takeU, compRoot);
            }
            return true;
          }
        }
        if (clearForBox(compRoot, b.x0 - extL, b.y0 - extD, b.x1 + extR, b.y1 + extU)) {
          const nw = b.x1 + extR - (b.x0 - extL);
          const nh = b.y1 + extU - (b.y0 - extD);
          if (nw * nh >= w * h + deficit) {
            emitBox(b.x0 - extL, b.y0 - extD, b.x1 + extR, b.y1 + extU, compRoot);
            return true;
          }
        }

        // Try narrow `cfg.width`-wide centered wing stubs (e.g., 280nm on GF180 / 300nm on Sky130 M3-M4)
        // when the full via-pad width is blocked by adjacent tracks.
        const tryHorizStub = (): boolean => {
          if (cfg.width <= 0 || h < cfg.width) return false;
          const cy = Math.round(((b.y0 + b.y1) * 0.5) / 5) * 5;
          let sy0 = Math.max(b.y0, Math.round((cy - cfg.width * 0.5) / 5) * 5);
          let sy1 = sy0 + cfg.width;
          if (sy1 > b.y1) {
            sy1 = b.y1;
            sy0 = b.y1 - cfg.width;
          }
          const sh = sy1 - sy0;
          if (sh <= 0) return false;
          const needStubX = Math.ceil(deficit / sh / 5) * 5;
          const halfStubX = Math.ceil((needStubX * 0.5) / 5) * 5;
          const sExtL = maxClearExtForBand("l", sy0, sy1, needStubX, 0);
          const sExtR = maxClearExtForBand("r", sy0, sy1, needStubX, 0);
          if (sExtR >= needStubX && clearForBox(compRoot, b.x1, sy0, b.x1 + needStubX, sy1)) {
            emitBox(b.x1, sy0, b.x1 + needStubX, sy1, compRoot);
            return true;
          }
          if (sExtL >= needStubX && clearForBox(compRoot, b.x0 - needStubX, sy0, b.x0, sy1)) {
            emitBox(b.x0 - needStubX, sy0, b.x0, sy1, compRoot);
            return true;
          }
          if (sExtL + sExtR >= needStubX) {
            const takeL = Math.min(sExtL, Math.ceil((needStubX - Math.min(sExtR, halfStubX)) / 5) * 5);
            const takeR = Math.min(sExtR, Math.ceil((needStubX - takeL) / 5) * 5);
            if (
              takeL + takeR >= needStubX &&
              (takeL === 0 || clearForBox(compRoot, b.x0 - takeL, sy0, b.x0, sy1)) &&
              (takeR === 0 || clearForBox(compRoot, b.x1, sy0, b.x1 + takeR, sy1))
            ) {
              if (takeL > 0) emitBox(b.x0 - takeL, sy0, b.x0, sy1, compRoot);
              if (takeR > 0) emitBox(b.x1, sy0, b.x1 + takeR, sy1, compRoot);
              return true;
            }
          }
          return false;
        };

        const tryVertStub = (): boolean => {
          if (cfg.width <= 0 || w < cfg.width) return false;
          const cx = Math.round(((b.x0 + b.x1) * 0.5) / 5) * 5;
          let sx0 = Math.max(b.x0, Math.round((cx - cfg.width * 0.5) / 5) * 5);
          let sx1 = sx0 + cfg.width;
          if (sx1 > b.x1) {
            sx1 = b.x1;
            sx0 = b.x1 - cfg.width;
          }
          const sw = sx1 - sx0;
          if (sw <= 0) return false;
          const needStubY = Math.ceil(deficit / sw / 5) * 5;
          const halfStubY = Math.ceil((needStubY * 0.5) / 5) * 5;
          const sExtD = maxClearExtForBand("d", sx0, sx1, needStubY, 0);
          const sExtU = maxClearExtForBand("u", sx0, sx1, needStubY, 0);
          if (sExtU >= needStubY && clearForBox(compRoot, sx0, b.y1, sx1, b.y1 + needStubY)) {
            emitBox(sx0, b.y1, sx1, b.y1 + needStubY, compRoot);
            return true;
          }
          if (sExtD >= needStubY && clearForBox(compRoot, sx0, b.y0 - needStubY, sx1, b.y0)) {
            emitBox(sx0, b.y0 - needStubY, sx1, b.y0, compRoot);
            return true;
          }
          if (sExtD + sExtU >= needStubY) {
            const takeD = Math.min(sExtD, Math.ceil((needStubY - Math.min(sExtU, halfStubY)) / 5) * 5);
            const takeU = Math.min(sExtU, Math.ceil((needStubY - takeD) / 5) * 5);
            if (
              takeD + takeU >= needStubY &&
              (takeD === 0 || clearForBox(compRoot, sx0, b.y0 - takeD, sx1, b.y0)) &&
              (takeU === 0 || clearForBox(compRoot, sx0, b.y1, sx1, b.y1 + takeU))
            ) {
              if (takeD > 0) emitBox(sx0, b.y0 - takeD, sx1, b.y0, compRoot);
              if (takeU > 0) emitBox(sx0, b.y1, sx1, b.y1 + takeU, compRoot);
              return true;
            }
          }
          return false;
        };

        if (cfg.preferHorizontal) {
          if (tryHorizStub() || tryVertStub()) return true;
        } else {
          if (tryVertStub() || tryHorizStub()) return true;
        }
      }
      return false;
    };

    const fillSmallHolesInWindow = (
      winBoxes: ReadonlyArray<Box2D>,
      coreX0?: number,
      coreY0?: number,
      coreX1?: number,
      coreY1?: number,
    ): number => {
      const xsRaw: number[] = [];
      const ysRaw: number[] = [];
      for (let i = 0; i < winBoxes.length; i++) {
        const b = winBoxes[i]!;
        xsRaw.push(b.x0, b.x1);
        ysRaw.push(b.y0, b.y1);
      }
      xsRaw.sort((a, b) => a - b);
      ysRaw.sort((a, b) => a - b);
      const xs: number[] = [xsRaw[0]!];
      for (let i = 1; i < xsRaw.length; i++) {
        if (xsRaw[i]! !== xsRaw[i - 1]!) xs.push(xsRaw[i]!);
      }
      const ys: number[] = [ysRaw[0]!];
      for (let i = 1; i < ysRaw.length; i++) {
        if (ysRaw[i]! !== ysRaw[i - 1]!) ys.push(ysRaw[i]!);
      }
      const nx = xs.length - 1;
      const ny = ys.length - 1;
      if (nx <= 0 || ny <= 0) return 0;

      // Pad by 1 empty cell on all 4 sides so outside flood fill reaches all exterior holes
      const gw = nx + 2;
      const gh = ny + 2;
      const occ = new Uint8Array(gw * gh);
      const xMap = new Map<number, number>();
      for (let i = 0; i < xs.length; i++) xMap.set(xs[i]!, i);
      const yMap = new Map<number, number>();
      for (let i = 0; i < ys.length; i++) yMap.set(ys[i]!, i);

      for (let k = 0; k < winBoxes.length; k++) {
        const b = winBoxes[k]!;
        const ix0 = xMap.get(b.x0)!;
        const ix1 = xMap.get(b.x1)!;
        const iy0 = yMap.get(b.y0)!;
        const iy1 = yMap.get(b.y1)!;
        for (let iy = iy0; iy < iy1; iy++) {
          const rowOff = (iy + 1) * gw + 1;
          for (let ix = ix0; ix < ix1; ix++) {
            occ[rowOff + ix] = 1;
          }
        }
      }

      let unionArea = 0;
      for (let iy = 0; iy < ny; iy++) {
        const dy = ys[iy + 1]! - ys[iy]!;
        const rowOff = (iy + 1) * gw + 1;
        for (let ix = 0; ix < nx; ix++) {
          if (occ[rowOff + ix] === 1) {
            unionArea += (xs[ix + 1]! - xs[ix]!) * dy;
          }
        }
      }

      if (cfg.minHoleArea <= 0 || winBoxes.length < 3) return unionArea;

      const vis = new Uint8Array(gw * gh);
      const q = new Int32Array(gw * gh);
      let qh = 0;
      let qt = 0;
      vis[0] = 1;
      q[qt++] = 0;
      while (qh < qt) {
        const cur = q[qh++]!;
        const cx = cur % gw;
        const cy = (cur / gw) | 0;
        if (cx > 0) {
          const ni = cur - 1;
          if (vis[ni] === 0 && occ[ni] === 0) {
            vis[ni] = 1;
            q[qt++] = ni;
          }
        }
        if (cx + 1 < gw) {
          const ni = cur + 1;
          if (vis[ni] === 0 && occ[ni] === 0) {
            vis[ni] = 1;
            q[qt++] = ni;
          }
        }
        if (cy > 0) {
          const ni = cur - gw;
          if (vis[ni] === 0 && occ[ni] === 0) {
            vis[ni] = 1;
            q[qt++] = ni;
          }
        }
        if (cy + 1 < gh) {
          const ni = cur + gw;
          if (vis[ni] === 0 && occ[ni] === 0) {
            vis[ni] = 1;
            q[qt++] = ni;
          }
        }
      }

      // Flood-fill each isolated interior hole component and fill if area < minHoleArea
      for (let iy = 1; iy <= ny; iy++) {
        for (let ix = 1; ix <= nx; ix++) {
          const start = iy * gw + ix;
          if (occ[start] !== 0 || vis[start] !== 0) continue;
          let hHead = 0;
          let hTail = 0;
          vis[start] = 1;
          q[hTail++] = start;
          let holeArea = 0;
          let hx0 = Infinity;
          let hy0 = Infinity;
          while (hHead < hTail) {
            const cur = q[hHead++]!;
            const cx = cur % gw;
            const cy = (cur / gw) | 0;
            const cellX0 = xs[cx - 1]!;
            const cellY0 = ys[cy - 1]!;
            if (cellX0 < hx0) hx0 = cellX0;
            if (cellY0 < hy0) hy0 = cellY0;
            holeArea += (xs[cx]! - cellX0) * (ys[cy]! - cellY0);
            const nbrs = [cur - 1, cur + 1, cur - gw, cur + gw];
            for (const ni of nbrs) {
              if (occ[ni] === 0 && vis[ni] === 0) {
                vis[ni] = 1;
                q[hTail++] = ni;
              }
            }
          }
          if (
            holeArea < cfg.minHoleArea &&
            (coreX0 === undefined || (hx0 >= coreX0 && hx0 < coreX1! && hy0 >= coreY0! && hy0 < coreY1!))
          ) {
            for (let hi = 0; hi < hTail; hi++) {
              const cur = q[hi]!;
              const cx = cur % gw;
              const cy = (cur / gw) | 0;
              emitBox(xs[cx - 1]!, ys[cy - 1]!, xs[cx]!, ys[cy]!);
            }
          }
        }
      }
      return unionArea;
    };

    for (const [compRoot, idxs] of comps) {
      if (idxs.some((idx) => boxes[idx]!.isStatic)) continue;

      if (idxs.length === 1) {
        const b = boxes[idxs[0]!]!;
        const area = (b.x1 - b.x0) * (b.y1 - b.y0);
        if (area < cfg.minArea) {
          tryPadIslandToMinArea(compRoot, [b], cfg.minArea - area);
        }
        continue;
      }

      if (idxs.length > 2500) {
        if (cfg.minHoleArea <= 0) continue;
        // Tiled enclosed-hole repair for large multi-thousand-polygon nets (e.g. clock H-trees)
        const tileStride = 8000;
        const tilePad = 2000;
        const activeTiles = new Set<string>();
        const tileGrid = new Map<string, Box2D[]>();
        for (let i = 0; i < idxs.length; i++) {
          const b = boxes[idxs[i]!]!;
          const tx0 = Math.floor((b.x0 - tilePad) / tileStride);
          const tx1 = Math.floor((b.x1 + tilePad) / tileStride);
          const ty0 = Math.floor((b.y0 - tilePad) / tileStride);
          const ty1 = Math.floor((b.y1 + tilePad) / tileStride);
          for (let ty = ty0; ty <= ty1; ty++) {
            for (let tx = tx0; tx <= tx1; tx++) {
              const tKey = `${tx},${ty}`;
              let tArr = tileGrid.get(tKey);
              if (!tArr) {
                tArr = [];
                tileGrid.set(tKey, tArr);
                activeTiles.add(tKey);
              }
              tArr.push(b);
            }
          }
        }
        for (const tKey of activeTiles) {
          const tBoxes = tileGrid.get(tKey)!;
          if (tBoxes.length < 3) continue;
          const comma = tKey.indexOf(",");
          const tx = Number(tKey.slice(0, comma));
          const ty = Number(tKey.slice(comma + 1));
          const cx0 = tx * tileStride;
          const cy0 = ty * tileStride;
          const cx1 = cx0 + tileStride;
          const cy1 = cy0 + tileStride;
          const wx0 = cx0 - tilePad;
          const wy0 = cy0 - tilePad;
          const wx1 = cx1 + tilePad;
          const wy1 = cy1 + tilePad;
          const clipped: Box2D[] = [];
          for (let bi = 0; bi < tBoxes.length; bi++) {
            const b = tBoxes[bi]!;
            const rx0 = Math.max(wx0, b.x0);
            const ry0 = Math.max(wy0, b.y0);
            const rx1 = Math.min(wx1, b.x1);
            const ry1 = Math.min(wy1, b.y1);
            if (rx1 > rx0 && ry1 > ry0) clipped.push({ x0: rx0, y0: ry0, x1: rx1, y1: ry1 });
          }
          if (clipped.length >= 3) {
            fillSmallHolesInWindow(clipped, cx0, cy0, cx1, cy1);
          }
        }
        continue;
      }

      const islandBoxes: Box2D[] = [];
      for (let i = 0; i < idxs.length; i++) islandBoxes.push(boxes[idxs[i]!]!);
      const unionArea = fillSmallHolesInWindow(islandBoxes);
      if (unionArea < cfg.minArea) {
        tryPadIslandToMinArea(compRoot, islandBoxes, cfg.minArea - unionArea);
      }
    }
  }
}

export interface AssembleTapeoutOptions {
  /** Override standard-cell GDSII macros (for example streamed from a foundry `.msgds` PDK). */
  cellMacros?: Partial<Record<string, StdCellMacro>> | undefined;
  /** Override filler GDSII structure name (default: `"FILL_X1"`). */
  fillerName?: string | undefined;
  /** Override IO pad GDSII structure name (default: `"IO_PAD"`). */
  ioPadName?: string | undefined;
  /** Database unit in meters (default: 1e-9 = 1 nm). */
  dbUnitInMeters?: number | undefined;
  /** Custom geometric DRC rules (defaults to `CLEANROOM_DRC_RULES`). */
  drcRules?: GdsiiLayerDrcRule[] | undefined;
  /** Synthesis diagnostics propagated from RTL elaboration. */
  synthesisDiagnostics?: SynthesisDiagnostic[] | undefined;
  /** Optional precomputed DRC diagnostics (e.g., from tile-incremental DRC engine). */
  precomputedDrcDiagnostics?: GdsiiDiagnostic[] | undefined;
  /** Optional mapping from canonical routing GDS layers (5..12) to foundry-native `(layer, datatype)` pairs (e.g. `SKY130A_ROUTING_GDS_LAYER_MAP`). */
  gdsLayerMap?: GdsRoutingLayerMap | undefined;
  /** Layer-stack / power-grid profile: `"modern"`, `"classic"`, or `"vintage-nmos"` (perimeter straps only). */
  techProfile?: "modern" | "classic" | "vintage-nmos" | undefined;
  /** Emit a padless hard macro without outer seal ring or `IO_PAD` SREFs (for Tiny Tapeout / Caravel integration). */
  padlessMacro?: boolean | undefined;
  /** Insert Sky130 antenna diodes (`sky130_fd_sc_hd__diode_2`) into available filler sites near long routed nets when present in `cellMacros`. */
  insertAntennaDiodes?: boolean | undefined;
  /** Override antenna diode cell macro name (default: `"sky130_fd_sc_hd__diode_2"`). */
  antennaDiodeName?: string | undefined;
  /** Optional PDK BEOL rule table controlling min-area and enclosed-hole metal repair. */
  beolRules?: PdkBeolRules | undefined;
  renderPng?: boolean | undefined;
  dieStyle?: GdsiiDieStyle | undefined;
  dieImageSize?: number | undefined;
}

/**
 * Assembles the hierarchical GDSII library, binary `.gds` bytes, DRC diagnostics,
 * and optional die-shot PNG from pre-placed and routed design data.
 */
export function assembleTapeoutFromPlacement(
  netlist: MappedGateNetlist,
  lec: LecResult | null,
  placement: PlacementResult,
  routing: RoutingResult,
  options?: AssembleTapeoutOptions,
): TapeoutResult {
  const fillerName = options?.fillerName ?? "FILL_X1";
  const ioPadName = options?.ioPadName ?? "IO_PAD";

  const padlessMacro = options?.padlessMacro === true;
  const usedCellMacros = new Map<string, GdsiiStructure>();
  if (!padlessMacro) {
    const rawIoPadStruct = options?.cellMacros?.[ioPadName]?.structure ?? CLEANROOM_STDCELLS.IO_PAD.structure;
    usedCellMacros.set(
      ioPadName,
      rawIoPadStruct.name === ioPadName ? rawIoPadStruct : { ...rawIoPadStruct, name: ioPadName },
    );
  }
  for (const c of placement.cells) {
    const rawCellStruct = options?.cellMacros?.[c.macro.name]?.structure ?? c.macro.structure;
    usedCellMacros.set(
      c.macro.name,
      rawCellStruct.name === c.macro.name ? rawCellStruct : { ...rawCellStruct, name: c.macro.name },
    );
  }
  if (placement.tapCells && placement.tapCells.length > 0) {
    for (const tap of placement.tapCells) {
      if (usedCellMacros.has(tap.name)) continue;
      const tapStruct = options?.cellMacros?.[tap.name]?.structure;
      if (tapStruct) {
        usedCellMacros.set(tap.name, tapStruct.name === tap.name ? tapStruct : { ...tapStruct, name: tap.name });
      }
    }
  }
  if (placement.fillers.length > 0) {
    const rawFillerStruct = options?.cellMacros?.[fillerName]?.structure ?? CLEANROOM_STDCELLS.FILL_X1.structure;
    usedCellMacros.set(
      fillerName,
      rawFillerStruct.name === fillerName ? rawFillerStruct : { ...rawFillerStruct, name: fillerName },
    );
    for (const multiFill of [
      "sky130_fd_sc_hd__fill_8",
      "sky130_fd_sc_hd__fill_4",
      "sky130_fd_sc_hd__fill_2",
      "sky130_fd_sc_hd__fill_1",
    ]) {
      const mStruct = options?.cellMacros?.[multiFill]?.structure;
      const hasRealPhysicalGeometry =
        mStruct !== undefined &&
        mStruct.elements.some((el) => (el.kind === "boundary" || el.kind === "path") && el.layer !== 5);
      if (mStruct && hasRealPhysicalGeometry && !usedCellMacros.has(multiFill)) {
        usedCellMacros.set(multiFill, mStruct.name === multiFill ? mStruct : { ...mStruct, name: multiFill });
      }
    }
  }
  const antennaDiodeName = options?.antennaDiodeName ?? "sky130_fd_sc_hd__diode_2";
  if (options?.insertAntennaDiodes && options?.cellMacros?.[antennaDiodeName]) {
    const dStruct = options.cellMacros[antennaDiodeName]!.structure;
    usedCellMacros.set(
      antennaDiodeName,
      dStruct.name === antennaDiodeName ? dStruct : { ...dStruct, name: antennaDiodeName },
    );
  }

  const layerMap = options?.gdsLayerMap;
  const mapLayer = (canonLayer: number): { layer: number; datatype: number } => {
    const mapped = layerMap?.[canonLayer];
    return mapped ? mapped : { layer: canonLayer, datatype: 0 };
  };

  const topElements: GdsiiElement[] = [];
  const pitchSnap = placement.siteWidthDb ?? SITE_WIDTH_DB;
  const rowH = placement.rowHeightDb ?? ROW_HEIGHT_DB;
  const isSky130Native = mapLayer(5).layer === 68;
  const activeBeolRules = options?.beolRules ?? (isSky130Native ? SKY130A_BEOL_RULES : undefined);
  const netMetalBoxes: NetMetalBox[] | null = activeBeolRules ? [] : null;
  const recordNetMetalBox = (
    layer: number,
    datatype: number,
    net: string,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): void => {
    if (!netMetalBoxes || x1 <= x0 || y1 <= y0) return;
    netMetalBoxes.push({ layer, datatype, net, x0, y0, x1, y1 });
  };
  const recordNetPathBoxes = (
    layer: number,
    datatype: number,
    net: string,
    width: number,
    pathtype: number,
    pts: ReadonlyArray<{ x: number; y: number }>,
  ): void => {
    if (!netMetalBoxes || pts.length < 2) return;
    const hw = Math.round(width * 0.5);
    const ext = pathtype === 2 ? hw : 0;
    for (let pi = 1; pi < pts.length; pi++) {
      const a = pts[pi - 1]!;
      const b = pts[pi]!;
      if (a.x === b.x) {
        recordNetMetalBox(layer, datatype, net, a.x - hw, Math.min(a.y, b.y) - ext, a.x + hw, Math.max(a.y, b.y) + ext);
      } else if (a.y === b.y) {
        recordNetMetalBox(layer, datatype, net, Math.min(a.x, b.x) - ext, a.y - hw, Math.max(a.x, b.x) + ext, a.y + hw);
      }
    }
  };
  const recordViaMetalEnclosure = (
    canonMetalLayer: number,
    net: string,
    cx: number,
    cy: number,
    hx: number,
    hy: number,
  ): void => {
    const mm = mapLayer(canonMetalLayer);
    recordNetMetalBox(mm.layer, mm.datatype, net, cx - hx, cy - hy, cx + hx, cy + hy);
  };

  // 1. Seal ring around die perimeter (Metal4, 4 clean 2-point orthogonal segments; omitted in padlessMacro mode)
  const m4Mapped = mapLayer(11);
  if (!padlessMacro) {
    const srMargin = 1000;
    const srX0 = srMargin;
    const srX1 = placement.dieWidthDb - srMargin;
    const srY0 = srMargin;
    const srY1 = placement.dieHeightDb - srMargin;
    const sealRingSegments: ReadonlyArray<[{ x: number; y: number }, { x: number; y: number }]> = [
      [
        { x: srX0, y: srY0 },
        { x: srX1, y: srY0 },
      ],
      [
        { x: srX1, y: srY0 },
        { x: srX1, y: srY1 },
      ],
      [
        { x: srX1, y: srY1 },
        { x: srX0, y: srY1 },
      ],
      [
        { x: srX0, y: srY1 },
        { x: srX0, y: srY0 },
      ],
    ];
    for (const [p0, p1] of sealRingSegments) {
      topElements.push({
        kind: "path",
        layer: m4Mapped.layer,
        datatype: m4Mapped.datatype,
        pathtype: 2,
        width: 600,
        xy: [p0, p1],
      });
      recordNetPathBoxes(m4Mapped.layer, m4Mapped.datatype, "__PDN__", 600, 2, [p0, p1]);
    }
  }

  // 2. Sparse vertical VDD/GND Metal4 power straps across core (aligned to reserved track columns).
  // In `"classic"` / `"vintage-nmos"` tech profiles, emit only the two perimeter rails so PLA & datapath remain unobstructed.
  const m4NativePitch = options?.beolRules?.metals[3]?.nativePitchDb;
  const strapSnap = isSky130Native
    ? m4NativePitch && m4NativePitch > pitchSnap
      ? m4NativePitch
      : pitchSnap * 2
    : pitchSnap;
  const numStraps =
    options?.techProfile === "classic" || options?.techProfile === "vintage-nmos"
      ? 2
      : Math.max(2, Math.floor(placement.coreWidthDb / 24000) + 1);
  const strapInset = isSky130Native ? strapSnap : 0;
  const minStrapX = Math.ceil((placement.coreX0Db + strapInset) / strapSnap) * strapSnap;
  const maxStrapX = Math.max(
    minStrapX,
    Math.floor((placement.coreX0Db + placement.coreWidthDb - strapInset) / strapSnap) * strapSnap,
  );
  for (let s = 0; s < numStraps; s++) {
    const rawSx = Math.round(placement.coreX0Db + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
    const sx = Math.max(minStrapX, Math.min(maxStrapX, Math.round(rawSx / strapSnap) * strapSnap));
    const strapPts = [
      { x: sx, y: placement.coreY0Db },
      { x: sx, y: placement.coreY0Db + placement.coreHeightDb },
    ];
    topElements.push({
      kind: "path",
      layer: m4Mapped.layer,
      datatype: m4Mapped.datatype,
      pathtype: 2,
      width: 400,
      xy: strapPts,
    });
    recordNetPathBoxes(m4Mapped.layer, m4Mapped.datatype, "__PDN__", 400, 2, strapPts);
    // In native Sky130 mode, alternate VGND/VPWR strap polarity & emit PDN via stacks only on matching-polarity rows
    if (isSky130Native) {
      const strapTopY = placement.coreY0Db + placement.coreHeightDb;
      topElements.push(rectCenterBoundary(71, sx, strapTopY - 200, 200, 200, 16));
      topElements.push({
        kind: "text",
        layer: 71,
        texttype: 5,
        xy: { x: sx, y: strapTopY - 200 },
        string: s % 2 === 0 ? "VGND" : "VPWR",
      });
      for (let r = 0; r <= placement.numRows; r++) {
        if (r % 2 !== s % 2) continue;
        const ry = placement.coreY0Db + r * rowH;
        emitSky130ViaWithEnclosures(topElements, 6, sx, ry, true);
        emitSky130ViaWithEnclosures(topElements, 8, sx, ry, true);
        emitSky130ViaWithEnclosures(topElements, 10, sx, ry, true);
        recordViaMetalEnclosure(5, "__PDN__", sx, ry, 130, 160);
        recordViaMetalEnclosure(7, "__PDN__", sx, ry, 130, 160);
        recordViaMetalEnclosure(7, "__PDN__", sx, ry, 185, 145);
        recordViaMetalEnclosure(9, "__PDN__", sx, ry, 200, 310);
        recordViaMetalEnclosure(11, "__PDN__", sx, ry, 200, 310);
      }
    }
  }

  // 3. Perimeter IO Pads + pin labels (in padlessMacro mode, keep perimeter pin labels and omit IO_PAD SREFs)
  const padTextLayer = mapLayer(12).layer;
  const m2TextLayer = mapLayer(7).layer;
  for (const io of placement.ioPins) {
    if (!padlessMacro) {
      topElements.push({
        kind: "sref",
        sname: ioPadName,
        xy: { x: io.padXDb, y: io.padYDb },
      });
      topElements.push({
        kind: "text",
        layer: padTextLayer,
        texttype: 0,
        xy: { x: io.padXDb + 3000, y: io.padYDb + 3000 },
        string: io.name,
      });
    }
    if (isSky130Native) {
      topElements.push(rectCenterBoundary(69, io.xDb, io.yDb, 135, 160, 20));
      recordNetMetalBox(69, 20, io.name, io.xDb - 135, io.yDb - 160, io.xDb + 135, io.yDb + 160);
      topElements.push(rectCenterBoundary(69, io.xDb, io.yDb, 80, 80, 16));
      topElements.push({
        kind: "text",
        layer: 69,
        texttype: 5,
        xy: { x: io.xDb, y: io.yDb },
        string: io.name,
      });
    } else {
      topElements.push({
        kind: "text",
        layer: m2TextLayer,
        texttype: 0,
        xy: { x: io.xDb, y: io.yDb },
        string: io.name,
      });
    }
  }

  // 4. Routed metal PATHs & VIA cuts (emitted before dense cell SREFs so capped 3D extraction preserves global routing)
  for (let wi = 0; wi < routing.wires.length; wi++) {
    const wire = routing.wires[wi]!;
    if (wire.points.length < 2) continue;
    const m = mapLayer(wire.layer);
    if (layerMap) {
      topElements.push({
        kind: "path",
        layer: m.layer,
        datatype: m.datatype,
        pathtype: 2,
        width: wire.widthDb,
        xy: wire.points,
      });
    } else {
      let el = cachedWireElement.get(wire);
      if (!el) {
        el = {
          kind: "path",
          layer: wire.layer,
          datatype: 0,
          pathtype: 2,
          width: wire.widthDb,
          xy: wire.points,
        };
        cachedWireElement.set(wire, el);
      }
      topElements.push(el);
    }
    recordNetPathBoxes(m.layer, m.datatype, wire.net, wire.widthDb, 2, wire.points);
  }
  const via2Coords = isSky130Native ? new Set<string>() : null;
  const via3Coords = isSky130Native ? new Set<string>() : null;
  if (via2Coords && via3Coords) {
    for (let vi = 0; vi < routing.vias.length; vi++) {
      const via = routing.vias[vi]!;
      if (via.viaLayer === 8) via2Coords.add(`${via.xDb},${via.yDb}`);
      else if (via.viaLayer === 10) via3Coords.add(`${via.xDb},${via.yDb}`);
    }
  }
  const emittedViaKeys = isSky130Native || activeBeolRules ? new Set<string>() : null;
  for (let vi = 0; vi < routing.vias.length; vi++) {
    const via = routing.vias[vi]!;
    if (isSky130Native) {
      const vKey = `${via.viaLayer}:${via.xDb}:${via.yDb}`;
      if (emittedViaKeys!.has(vKey)) continue;
      emittedViaKeys!.add(vKey);
      const coordKey = `${via.xDb},${via.yDb}`;
      const isStackedM3 = via2Coords!.has(coordKey) && via3Coords!.has(coordKey);
      emitSky130ViaWithEnclosures(topElements, via.viaLayer, via.xDb, via.yDb, false, isStackedM3);
      if (via.viaLayer === 6) {
        recordViaMetalEnclosure(5, via.net, via.xDb, via.yDb, 130, 160);
        recordViaMetalEnclosure(7, via.net, via.xDb, via.yDb, 130, 160);
      } else if (via.viaLayer === 8) {
        recordViaMetalEnclosure(7, via.net, via.xDb, via.yDb, 185, 145);
        recordViaMetalEnclosure(9, via.net, via.xDb, via.yDb, 190, 190);
      } else if (via.viaLayer === 14) {
        recordViaMetalEnclosure(11, via.net, via.xDb, via.yDb, 590, 590);
        recordViaMetalEnclosure(13, via.net, via.xDb, via.yDb, 800, 800);
      } else {
        if (!isStackedM3) {
          recordViaMetalEnclosure(9, via.net, via.xDb, via.yDb, 190, 190);
        }
        recordViaMetalEnclosure(11, via.net, via.xDb, via.yDb, 190, 190);
      }
    } else if (activeBeolRules) {
      const vKey = `${via.viaLayer}:${via.xDb}:${via.yDb}`;
      if (emittedViaKeys!.has(vKey)) continue;
      emittedViaKeys!.add(vKey);
      emitBeolViaWithEnclosures(topElements, via.viaLayer, via.xDb, via.yDb, activeBeolRules, mapLayer);
      const viaRuleIndex: 0 | 1 | 2 | 3 = via.viaLayer === 6 ? 0 : via.viaLayer === 8 ? 1 : via.viaLayer === 10 ? 2 : 3;
      const vr = activeBeolRules.vias[viaRuleIndex];
      recordViaMetalEnclosure(
        CANONICAL_BEOL_METALS[viaRuleIndex]!,
        via.net,
        via.xDb,
        via.yDb,
        vr.gdsLowerHalfXDb ?? vr.lowerHalfXDb,
        vr.gdsLowerHalfYDb ?? vr.lowerHalfYDb,
      );
      recordViaMetalEnclosure(
        CANONICAL_BEOL_METALS[viaRuleIndex + 1]!,
        via.net,
        via.xDb,
        via.yDb,
        vr.gdsUpperHalfXDb ?? vr.upperHalfXDb,
        vr.gdsUpperHalfYDb ?? vr.upperHalfYDb,
      );
    } else if (layerMap) {
      const m = mapLayer(via.viaLayer);
      topElements.push(viaCutBoundary(m.layer, via.xDb, via.yDb, 100, m.datatype));
    } else {
      let el = cachedViaElement.get(via);
      if (!el) {
        el = viaCutBoundary(via.viaLayer, via.xDb, via.yDb, 100);
        cachedViaElement.set(via, el);
      }
      topElements.push(el);
    }
  }

  // 5. Standard-cell SREF instances, Sky130 mcon pin-landing vias (with ct.2 spacing guard & met1 enclosure), well-tap cells & fillers
  const sky130PinAccess = isSky130Native
    ? (routing.sky130PinAccess ?? computeSky130PinAccessMap(placement, pitchSnap))
    : null;
  const netEndpointCount = isSky130Native ? new Map<string, number>() : null;
  if (netEndpointCount) {
    for (const io of placement.ioPins) {
      netEndpointCount.set(io.name, (netEndpointCount.get(io.name) ?? 0) + 1);
    }
    for (const cell of placement.cells) {
      for (const pin in cell.inputs) {
        const net = cell.inputs[pin]!;
        netEndpointCount.set(net, (netEndpointCount.get(net) ?? 0) + 1);
      }
      for (const pin in cell.outputs) {
        const net = cell.outputs[pin]!;
        netEndpointCount.set(net, (netEndpointCount.get(net) ?? 0) + 1);
      }
    }
  }
  const mconGrid = isSky130Native ? new Map<string, Array<{ x: number; y: number }>>() : null;
  const recordMconPos = (cx: number, cy: number): void => {
    if (!mconGrid) return;
    const key = `${Math.floor(cx / 400)},${Math.floor(cy / 400)}`;
    const arr = mconGrid.get(key);
    if (arr) arr.push({ x: cx, y: cy });
    else mconGrid.set(key, [{ x: cx, y: cy }]);
  };
  if (isSky130Native) {
    const internalMconCache = new Map<string, Array<{ cx: number; cy: number }>>();
    for (const [mName, struct] of usedCellMacros) {
      const pts: Array<{ cx: number; cy: number }> = [];
      for (const el of struct.elements) {
        if (el.kind === "boundary" && el.layer === 67 && el.datatype === 44 && el.xy.length >= 3) {
          let minX = Infinity;
          let maxX = -Infinity;
          let minY = Infinity;
          let maxY = -Infinity;
          for (const p of el.xy) {
            if (p.x < minX) minX = p.x;
            if (p.x > maxX) maxX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.y > maxY) maxY = p.y;
          }
          pts.push({ cx: Math.round((minX + maxX) * 0.5), cy: Math.round((minY + maxY) * 0.5) });
        }
      }
      internalMconCache.set(mName, pts);
    }
    for (const cell of placement.cells) {
      const internalPts = internalMconCache.get(cell.macro.name);
      if (!internalPts) continue;
      for (const pt of internalPts) {
        recordMconPos(cell.xDb + pt.cx, cell.reflectX ? cell.yDb - pt.cy : cell.yDb + pt.cy);
      }
    }
  }
  const canPlaceMcon = (cx: number, cy: number): boolean => {
    if (!mconGrid) return true;
    const bx = Math.floor(cx / 400);
    const by = Math.floor(cy / 400);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = mconGrid.get(`${bx + dx},${by + dy}`);
        if (!list) continue;
        for (const p of list) {
          const sx = Math.max(0, Math.abs(cx - p.x) - 170);
          const sy = Math.max(0, Math.abs(cy - p.y) - 170);
          if (sx * sx + sy * sy < 195 * 195) return false;
        }
      }
    }
    recordMconPos(cx, cy);
    return true;
  };
  const emitPinMcon = (
    mconX: number,
    mconY: number,
    viaX: number,
    viaY: number,
    skipMcon: boolean,
    net: string,
    verticalFirstHint?: boolean,
  ): void => {
    if (skipMcon) return;
    const cx = Math.round(mconX / 5) * 5;
    const cy = Math.round(mconY / 5) * 5;
    const tx = Math.round(viaX / 5) * 5;
    const ty = Math.round(viaY / 5) * 5;
    if (canPlaceMcon(cx, cy)) {
      topElements.push(viaCutBoundary(67, cx, cy, 85, 44));
    }
    const pushM1Box = (x0: number, y0: number, x1: number, y1: number): void => {
      topElements.push({
        kind: "boundary",
        layer: 68,
        datatype: 20,
        xy: [
          { x: x0, y: y0 },
          { x: x1, y: y0 },
          { x: x1, y: y1 },
          { x: x0, y: y1 },
          { x: x0, y: y0 },
        ],
      });
      recordNetMetalBox(68, 20, net, x0, y0, x1, y1);
    };
    const adx = Math.abs(cx - tx);
    const ady = Math.abs(cy - ty);
    if (adx < 385 && ady < 445) {
      if (adx >= 160 && ady >= 160) {
        // 2-bar L-union eliminates narrow overlap necks & notches without puffing empty diagonal corners into neighbor pins
        pushM1Box(tx - 130, Math.min(cy - 145, ty - 160), tx + 130, Math.max(cy + 145, ty + 160));
        pushM1Box(Math.min(cx - 115, tx - 130), cy - 145, Math.max(cx + 115, tx + 130), cy + 145);
      } else {
        pushM1Box(
          Math.min(cx - 115, tx - 130),
          Math.min(cy - 145, ty - 160),
          Math.max(cx + 115, tx + 130),
          Math.max(cy + 145, ty + 160),
        );
      }
    } else {
      const useVertFirst = verticalFirstHint ?? adx >= 385;
      if (useVertFirst) {
        // Vertical first: widen mcon pad vertically toward ty so the vertical path enters with zero corner notch
        pushM1Box(cx - 115, Math.min(cy - 145, ty - 80), cx + 115, Math.max(cy + 145, ty + 80));
        const pts = [
          { x: cx, y: cy },
          { x: cx, y: ty },
          { x: tx, y: ty },
        ];
        topElements.push({
          kind: "path",
          layer: 68,
          datatype: 20,
          pathtype: 2,
          width: 160,
          xy: pts,
        });
        recordNetPathBoxes(68, 20, net, 160, 2, pts);
      } else {
        // Horizontal first: widen mcon pad horizontally to tx+-80 so the vertical turn at tx forms zero notch
        pushM1Box(Math.min(cx - 115, tx - 80), cy - 145, Math.max(cx + 115, tx + 80), cy + 145);
        const pts = [
          { x: cx, y: cy },
          { x: tx, y: cy },
          { x: tx, y: ty },
        ];
        topElements.push({
          kind: "path",
          layer: 68,
          datatype: 20,
          pathtype: 2,
          width: 160,
          xy: pts,
        });
        recordNetPathBoxes(68, 20, net, 160, 2, pts);
      }
    }
  };
  for (const cell of placement.cells) {
    topElements.push({
      kind: "sref",
      sname: cell.macro.name,
      strans: cell.reflectX ? { reflectX: true } : undefined,
      xy: { x: cell.xDb, y: cell.yDb },
    });
    if (isSky130Native) {
      for (const pin in cell.inputs) {
        const net = cell.inputs[pin]!;
        const access = sky130PinAccess?.get(`${cell.id}:${pin}`);
        if (access) {
          emitPinMcon(
            access.mconXDb,
            access.mconYDb,
            access.viaXDb,
            access.viaYDb,
            access.skipMcon,
            net,
            access.verticalFirst,
          );
        } else {
          const pos = getPlacedPinPosition(cell, pin);
          emitPinMcon(
            pos.xDb,
            pos.yDb,
            Math.round(pos.xDb / pitchSnap) * pitchSnap,
            Math.round(pos.yDb / pitchSnap) * pitchSnap,
            false,
            net,
          );
        }
      }
      for (const pin in cell.outputs) {
        const net = cell.outputs[pin]!;
        if ((netEndpointCount?.get(net) ?? 0) < 2) continue;
        const access = sky130PinAccess?.get(`${cell.id}:${pin}`);
        if (access) {
          emitPinMcon(
            access.mconXDb,
            access.mconYDb,
            access.viaXDb,
            access.viaYDb,
            access.skipMcon,
            net,
            access.verticalFirst,
          );
        } else {
          const pos = getPlacedPinPosition(cell, pin);
          emitPinMcon(
            pos.xDb,
            pos.yDb,
            Math.round(pos.xDb / pitchSnap) * pitchSnap,
            Math.round(pos.yDb / pitchSnap) * pitchSnap,
            false,
            net,
          );
        }
      }
    }
  }
  if (placement.tapCells && placement.tapCells.length > 0) {
    for (const tap of placement.tapCells) {
      if (!usedCellMacros.has(tap.name)) continue;
      topElements.push({
        kind: "sref",
        sname: tap.name,
        strans: tap.reflectX ? { reflectX: true } : undefined,
        xy: { x: tap.xDb, y: tap.yDb },
      });
    }
  }
  // Emit contiguous filler runs (with greedy sky130_fd_sc_hd__fill_8/4/2/1 decomposition & optional diode_2 hooks)
  const fillers = placement.fillers;
  if (fillers.length > 0) {
    const fillerMacro = options?.cellMacros?.[fillerName] ?? CLEANROOM_STDCELLS.FILL_X1;
    const stepX = Math.max(10, fillerMacro.widthDb);
    const stepY = Math.max(100, fillerMacro.heightDb);
    const multiFillers: Array<{ sites: number; name: string }> = [];
    for (const [sites, mName] of [
      [8, "sky130_fd_sc_hd__fill_8"],
      [4, "sky130_fd_sc_hd__fill_4"],
      [2, "sky130_fd_sc_hd__fill_2"],
      [1, "sky130_fd_sc_hd__fill_1"],
    ] as const) {
      if (usedCellMacros.has(mName)) {
        const m = options?.cellMacros?.[mName];
        if (!m || Math.round(m.widthDb) === sites * stepX) {
          multiFillers.push({ sites, name: mName });
        }
      }
    }
    const useGreedySky130Fillers = multiFillers.some((f) => f.sites > 1);
    const diodeMacro = options?.insertAntennaDiodes ? options?.cellMacros?.[antennaDiodeName] : undefined;
    const diodeSites = diodeMacro ? Math.max(1, Math.round(diodeMacro.widthDb / stepX)) : 0;
    const consumedFiller = new Uint8Array(fillers.length);

    if (diodeMacro && diodeSites > 0) {
      const netWl = new Map<string, number>();
      for (const w of routing.wires) {
        let len = netWl.get(w.net) ?? 0;
        for (let pi = 1; pi < w.points.length; pi++) {
          len += Math.abs(w.points[pi]!.x - w.points[pi - 1]!.x) + Math.abs(w.points[pi]!.y - w.points[pi - 1]!.y);
        }
        netWl.set(w.net, len);
      }
      const longNetCount = [...netWl.values()].filter((len) => len >= 20_000).length;
      let diodesRemaining = Math.min(longNetCount, Math.max(1, Math.floor(fillers.length / (diodeSites * 8))));
      let idx = 0;
      while (idx < fillers.length && diodesRemaining > 0) {
        const f0 = fillers[idx]!;
        let runLen = 1;
        while (idx + runLen < fillers.length) {
          const fn = fillers[idx + runLen]!;
          if (fn.yDb === f0.yDb && fn.reflectX === f0.reflectX && fn.xDb === f0.xDb + runLen * stepX) {
            runLen++;
          } else {
            break;
          }
        }
        if (runLen >= diodeSites) {
          topElements.push({
            kind: "sref",
            sname: antennaDiodeName,
            strans: f0.reflectX ? { reflectX: true } : undefined,
            xy: { x: f0.xDb, y: f0.yDb },
          });
          for (let d = 0; d < diodeSites; d++) consumedFiller[idx + d] = 1;
          diodesRemaining--;
        }
        idx += runLen;
      }
    }

    let i = 0;
    while (i < fillers.length) {
      if (consumedFiller[i] === 1) {
        i++;
        continue;
      }
      const f0 = fillers[i]!;
      let runLen = 1;
      while (i + runLen < fillers.length && consumedFiller[i + runLen] === 0) {
        const fn = fillers[i + runLen]!;
        if (fn.yDb === f0.yDb && fn.reflectX === f0.reflectX && fn.xDb === f0.xDb + runLen * stepX) {
          runLen++;
        } else {
          break;
        }
      }
      if (useGreedySky130Fillers) {
        let rem = runLen;
        let curX = f0.xDb;
        for (const mf of multiFillers) {
          const count = Math.floor(rem / mf.sites);
          if (count <= 0) continue;
          const spanDb = mf.sites * stepX;
          if (count >= 2) {
            topElements.push({
              kind: "aref",
              sname: mf.name,
              strans: f0.reflectX ? { reflectX: true } : undefined,
              columns: count,
              rows: 1,
              xy: [
                { x: curX, y: f0.yDb },
                { x: curX + count * spanDb, y: f0.yDb },
                { x: curX, y: f0.yDb + stepY },
              ],
            });
          } else {
            topElements.push({
              kind: "sref",
              sname: mf.name,
              strans: f0.reflectX ? { reflectX: true } : undefined,
              xy: { x: curX, y: f0.yDb },
            });
          }
          curX += count * spanDb;
          rem -= count * mf.sites;
        }
        while (rem > 0) {
          topElements.push({
            kind: "sref",
            sname: fillerName,
            strans: f0.reflectX ? { reflectX: true } : undefined,
            xy: { x: curX, y: f0.yDb },
          });
          curX += stepX;
          rem--;
        }
      } else if (runLen >= 2) {
        topElements.push({
          kind: "aref",
          sname: fillerName,
          strans: f0.reflectX ? { reflectX: true } : undefined,
          columns: runLen,
          rows: 1,
          xy: [
            { x: f0.xDb, y: f0.yDb },
            { x: f0.xDb + runLen * stepX, y: f0.yDb },
            { x: f0.xDb, y: f0.yDb + stepY },
          ],
        });
      } else {
        topElements.push({
          kind: "sref",
          sname: fillerName,
          strans: f0.reflectX ? { reflectX: true } : undefined,
          xy: { x: f0.xDb, y: f0.yDb },
        });
      }
      i += runLen;
    }
  }

  if (activeBeolRules) {
    let staticObstacles: Map<string, Array<{ x0: number; y0: number; x1: number; y1: number }>> | undefined;
    if (isSky130Native && netMetalBoxes) {
      const m1Obs: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
      for (let r = 0; r <= placement.numRows; r++) {
        const ry = placement.coreY0Db + r * rowH;
        const rb = {
          x0: placement.coreX0Db,
          y0: ry - 245,
          x1: placement.coreX0Db + placement.coreWidthDb,
          y1: ry + 245,
        };
        m1Obs.push(rb);
        recordNetMetalBox(68, 20, "__PDN__", rb.x0, rb.y0, rb.x1, rb.y1);
      }
      const intM1Cache = new Map<string, Array<{ x0: number; y0: number; x1: number; y1: number }>>();
      for (const cell of placement.cells) {
        let localBoxes = intM1Cache.get(cell.macro.name);
        if (!localBoxes) {
          const struct = usedCellMacros.get(cell.macro.name) ?? cell.macro.structure;
          localBoxes = getCellInteriorM1Boxes(cell.macro.name, struct.elements, rowH);
          intM1Cache.set(cell.macro.name, localBoxes);
        }
        for (const b of localBoxes) {
          const wx0 = cell.xDb + b.x0;
          const wx1 = cell.xDb + b.x1;
          const wy0 = cell.reflectX ? cell.yDb - b.y1 : cell.yDb + b.y0;
          const wy1 = cell.reflectX ? cell.yDb - b.y0 : cell.yDb + b.y1;
          m1Obs.push({ x0: wx0, y0: wy0, x1: wx1, y1: wy1 });
          recordNetMetalBox(68, 20, "__PDN__", wx0, wy0, wx1, wy1);
        }
      }
      staticObstacles = new Map([["68:20", m1Obs]]);
    }
    if (netMetalBoxes) {
      bridgeSameNetMetalNotches(topElements, netMetalBoxes, activeBeolRules, mapLayer);
    }
    repairTopMetalHolesAndArea(topElements, activeBeolRules, mapLayer, staticObstacles);
  }

  const dbUnitInMeters = options?.dbUnitInMeters ?? 1e-9;
  const normalizedDbUnitInMeters = Number(dbUnitInMeters.toPrecision(6));
  const library: GdsiiLibrary = {
    version: 600,
    name: netlist.moduleName.slice(0, 32),
    units: {
      dbUnitInUserUnits: Number((normalizedDbUnitInMeters * 1e6).toPrecision(6)),
      dbUnitInMeters: normalizedDbUnitInMeters,
    },
    structures: [...usedCellMacros.values(), { name: netlist.moduleName || "TOP", elements: topElements }],
  };

  const gdsBytes = encodeGdsiiBinary(library);
  const drcDiagnostics =
    options?.precomputedDrcDiagnostics && !options?.drcRules
      ? options.precomputedDrcDiagnostics
      : !options?.drcRules
        ? new TileIncrementalDrcEngine().checkIncremental(placement, routing, {
            cellMacros: options?.cellMacros,
            fillerName,
            ioPadName,
            techProfile: options?.techProfile,
            padlessMacro: options?.padlessMacro,
          }).diagnostics
        : lintGdsii(library, {
            drcRules: options.drcRules,
          });

  let diePng: Uint8Array | undefined;
  if (options?.renderPng) {
    const imgSize = options.dieImageSize ?? 1024;
    const defaultStyle: GdsiiDieStyle = options.techProfile === "vintage-nmos" ? "vintage-nmos" : "optical-microscope";
    diePng = gdsiiToDieShotPng(library, {
      width: imgSize,
      height: imgSize,
      style: options.dieStyle ?? defaultStyle,
    });
  }

  return {
    moduleName: netlist.moduleName,
    netlist,
    lec,
    placement,
    routing,
    library,
    gdsBytes,
    drcDiagnostics,
    synthesisDiagnostics: options?.synthesisDiagnostics ? [...options.synthesisDiagnostics] : [],
    diePng,
  };
}

/**
 * Executes the complete cleanroom RTL-to-GDSII tapeout pipeline on Verilog or VHDL RTL:
 * Elaborate & AIG Synthesize -> SAT LEC -> Floorplan & Place -> CTS & M1-M4 Route ->
 * Binary GDSII Assembly -> Geometric DRC -> Optional Die-Shot PNG.
 */
export function runRtlToGdsiiTapeout(rtlSource: string, options?: TapeoutOptions): TapeoutResult {
  const lang = options?.language ?? detectRtlLanguage(rtlSource);
  const synthOpts = {
    topModule: options?.topModule,
    extraSources: options?.extraSources,
    inferPla: options?.inferPla,
  };
  const synthRes =
    lang === "vhdl"
      ? synthesizeVhdlToGateNetlist(rtlSource, options?.topModule, synthOpts)
      : synthesizeVerilogToGateNetlist(rtlSource, synthOpts);
  const { aig, netlist } = synthRes;
  const synthesisDiagnostics = (synthRes as { diagnostics?: SynthesisDiagnostic[] }).diagnostics ?? [];
  const lec = options?.verifyLec !== false ? verifySynthesisEquivalence(aig, netlist) : null;
  const placement = placeGateNetlist(netlist, {
    utilization: options?.utilization,
    aspectRatio: options?.aspectRatio,
    placerMode: options?.placerMode,
    structuredFloorplan: options?.structuredFloorplan,
    regions: options?.regions,
    bitSliceAlignment: options?.bitSliceAlignment,
    bitSliceAxis: options?.bitSliceAxis,
    routingChannelRows: options?.routingChannelRows,
    busGroupedIo: options?.busGroupedIo,
    ioPinConstraints: options?.ioPinConstraints,
  });
  const routing = routePlacedDesign(placement, {
    busBundledRouting: options?.busBundledRouting,
    techProfile: options?.techProfile,
    padlessMacro: options?.padlessMacro,
  });
  return assembleTapeoutFromPlacement(netlist, lec, placement, routing, {
    synthesisDiagnostics,
    techProfile: options?.techProfile,
    padlessMacro: options?.padlessMacro,
    renderPng: options?.renderPng,
    dieStyle: options?.dieStyle,
    dieImageSize: options?.dieImageSize,
  });
}
