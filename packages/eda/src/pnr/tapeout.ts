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
import { computeSky130PinAccessMap, routePlacedDesign, type RoutingResult } from "./cts-route.js";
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

function repairSky130TopMetalHolesAndArea(topElements: GdsiiElement[]): void {
  interface Box2D {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }

  const targetLayers: ReadonlyArray<{ layer: number; minHoleArea: number; minArea: number; minSpace: number }> = [
    { layer: 68, minHoleArea: 145_000, minArea: 84_000, minSpace: 145 },
    { layer: 69, minHoleArea: 145_000, minArea: 69_000, minSpace: 145 },
    { layer: 70, minHoleArea: 0, minArea: 242_000, minSpace: 310 },
    { layer: 71, minHoleArea: 0, minArea: 242_000, minSpace: 310 },
    { layer: 72, minHoleArea: 0, minArea: 4_020_000, minSpace: 1620 },
  ];

  const byLayer = new Map<number, Box2D[]>();
  for (const cfg of targetLayers) byLayer.set(cfg.layer, []);

  for (let ei = 0; ei < topElements.length; ei++) {
    const el = topElements[ei]!;
    if (el.kind !== "boundary" && el.kind !== "path") continue;
    if (el.datatype !== 20) continue;
    const list = byLayer.get(el.layer);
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
    const boxes = byLayer.get(cfg.layer)!;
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
        datatype: 20,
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
            if (cx0 - sp < o.x1 && cx1 + sp > o.x0 && cy0 - sp < o.y1 && cy1 + sp > o.y0) {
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
      }
      return false;
    };

    for (const [compRoot, idxs] of comps) {
      if (idxs.length === 1) {
        const b = boxes[idxs[0]!]!;
        const area = (b.x1 - b.x0) * (b.y1 - b.y0);
        if (area < cfg.minArea) {
          tryPadIslandToMinArea(compRoot, [b], cfg.minArea - area);
        }
        continue;
      }

      if (idxs.length > 2500) continue; // Guard against massive PDN rail polygon explosion

      const xsRaw: number[] = [];
      const ysRaw: number[] = [];
      for (let i = 0; i < idxs.length; i++) {
        const b = boxes[idxs[i]!]!;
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
      if (nx <= 0 || ny <= 0) continue;

      // Pad by 1 empty cell on all 4 sides so outside flood fill reaches all exterior holes
      const gw = nx + 2;
      const gh = ny + 2;
      const occ = new Uint8Array(gw * gh);
      const xMap = new Map<number, number>();
      for (let i = 0; i < xs.length; i++) xMap.set(xs[i]!, i);
      const yMap = new Map<number, number>();
      for (let i = 0; i < ys.length; i++) yMap.set(ys[i]!, i);

      for (let k = 0; k < idxs.length; k++) {
        const b = boxes[idxs[k]!]!;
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
      if (unionArea < cfg.minArea) {
        const islandBoxes: Box2D[] = [];
        for (let i = 0; i < idxs.length; i++) islandBoxes.push(boxes[idxs[i]!]!);
        tryPadIslandToMinArea(compRoot, islandBoxes, cfg.minArea - unionArea);
      }

      if (cfg.minHoleArea <= 0 || idxs.length < 3) continue;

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
          while (hHead < hTail) {
            const cur = q[hHead++]!;
            const cx = cur % gw;
            const cy = (cur / gw) | 0;
            holeArea += (xs[cx]! - xs[cx - 1]!) * (ys[cy]! - ys[cy - 1]!);
            const nbrs = [cur - 1, cur + 1, cur - gw, cur + gw];
            for (const ni of nbrs) {
              if (occ[ni] === 0 && vis[ni] === 0) {
                vis[ni] = 1;
                q[hTail++] = ni;
              }
            }
          }
          if (holeArea < cfg.minHoleArea) {
            for (let hi = 0; hi < hTail; hi++) {
              const cur = q[hi]!;
              const cx = cur % gw;
              const cy = (cur / gw) | 0;
              emitBox(xs[cx - 1]!, ys[cy - 1]!, xs[cx]!, ys[cy]!);
            }
          }
        }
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
    }
  }

  // 2. Sparse vertical VDD/GND Metal4 power straps across core (aligned to reserved track columns).
  // In `"classic"` / `"vintage-nmos"` tech profiles, emit only the two perimeter rails so PLA & datapath remain unobstructed.
  const pitchSnap = placement.siteWidthDb ?? SITE_WIDTH_DB;
  const rowH = placement.rowHeightDb ?? ROW_HEIGHT_DB;
  const isSky130Native = mapLayer(5).layer === 68;
  const strapSnap = isSky130Native ? pitchSnap * 2 : pitchSnap;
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
    topElements.push({
      kind: "path",
      layer: m4Mapped.layer,
      datatype: m4Mapped.datatype,
      pathtype: 2,
      width: 400,
      xy: [
        { x: sx, y: placement.coreY0Db },
        { x: sx, y: placement.coreY0Db + placement.coreHeightDb },
      ],
    });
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
    if (layerMap) {
      const m = mapLayer(wire.layer);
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
  const emittedViaKeys = isSky130Native ? new Set<string>() : null;
  const sky130ViasByNetLayer = isSky130Native ? new Map<string, Array<{ x: number; y: number }>>() : null;
  for (let vi = 0; vi < routing.vias.length; vi++) {
    const via = routing.vias[vi]!;
    if (isSky130Native) {
      const vKey = `${via.viaLayer}:${via.xDb}:${via.yDb}`;
      if (emittedViaKeys!.has(vKey)) continue;
      emittedViaKeys!.add(vKey);
      const coordKey = `${via.xDb},${via.yDb}`;
      const isStackedM3 = via2Coords!.has(coordKey) && via3Coords!.has(coordKey);
      emitSky130ViaWithEnclosures(topElements, via.viaLayer, via.xDb, via.yDb, false, isStackedM3);
      const nlKey = `${via.net}:${via.viaLayer}`;
      let arr = sky130ViasByNetLayer!.get(nlKey);
      if (!arr) {
        arr = [];
        sky130ViasByNetLayer!.set(nlKey, arr);
      }
      arr.push({ x: via.xDb, y: via.yDb });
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

  // Bridge same-net adjacent Sky130 via pads (<= 680nm) to prevent 80nm/90nm notches (m1.2/m2.2/m3.2/m4.2)
  if (sky130ViasByNetLayer) {
    const pushMetalRect = (layer: number, x0: number, y0: number, x1: number, y1: number): void => {
      topElements.push({
        kind: "boundary",
        layer,
        datatype: 20,
        xy: [
          { x: x0, y: y0 },
          { x: x1, y: y0 },
          { x: x1, y: y1 },
          { x: x0, y: y1 },
          { x: x0, y: y0 },
        ],
      });
    };
    for (const [nlKey, pts] of sky130ViasByNetLayer) {
      if (pts.length < 2) continue;
      const viaLayer = Number(nlKey.slice(nlKey.lastIndexOf(":") + 1));
      const bridges: Array<{ layer: number; hx: number; hy: number }> =
        viaLayer === 6
          ? [
              { layer: 68, hx: 130, hy: 160 },
              { layer: 69, hx: 130, hy: 160 },
            ]
          : viaLayer === 8
            ? [
                { layer: 69, hx: 185, hy: 145 },
                { layer: 70, hx: 190, hy: 190 },
              ]
            : viaLayer === 14
              ? [{ layer: 72, hx: 800, hy: 800 }]
              : [
                  { layer: 70, hx: 190, hy: 190 },
                  { layer: 71, hx: 190, hy: 190 },
                ];
      const maxBridgeDist = viaLayer === 14 ? 1840 : 680;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i]!;
        for (let j = i + 1; j < pts.length; j++) {
          const b = pts[j]!;
          const dx = Math.abs(a.x - b.x);
          const dy = Math.abs(a.y - b.y);
          if ((dx === 0 && dy > 0 && dy <= maxBridgeDist) || (dy === 0 && dx > 0 && dx <= maxBridgeDist)) {
            for (const br of bridges) {
              pushMetalRect(
                br.layer,
                Math.min(a.x, b.x) - br.hx,
                Math.min(a.y, b.y) - br.hy,
                Math.max(a.x, b.x) + br.hx,
                Math.max(a.y, b.y) + br.hy,
              );
            }
          }
        }
      }
    }
  }

  // 5. Standard-cell SREF instances, Sky130 mcon pin-landing vias (with ct.2 spacing guard & met1 enclosure), well-tap cells & fillers
  const sky130PinAccess = isSky130Native ? computeSky130PinAccessMap(placement, pitchSnap) : null;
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
        topElements.push({
          kind: "path",
          layer: 68,
          datatype: 20,
          pathtype: 2,
          width: 160,
          xy: [
            { x: cx, y: cy },
            { x: cx, y: ty },
            { x: tx, y: ty },
          ],
        });
      } else {
        // Horizontal first: widen mcon pad horizontally to tx+-80 so the vertical turn at tx forms zero notch
        pushM1Box(Math.min(cx - 115, tx - 80), cy - 145, Math.max(cx + 115, tx + 80), cy + 145);
        topElements.push({
          kind: "path",
          layer: 68,
          datatype: 20,
          pathtype: 2,
          width: 160,
          xy: [
            { x: cx, y: cy },
            { x: tx, y: cy },
            { x: tx, y: ty },
          ],
        });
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
          );
        }
        void net;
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

  if (isSky130Native) {
    repairSky130TopMetalHolesAndArea(topElements);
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
