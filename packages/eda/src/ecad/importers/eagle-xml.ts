// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Clean-room Autodesk Eagle XML (.brd / .sch) Importer.
 *
 * Parses Eagle v6+ XML board and schematic files without external XML
 * dependencies and emits ModelScript's canonical `PCBLayout`, `NetlistGraph`,
 * and schematic netlist structures compatible with `runDRC` and
 * `generateManufacturingFiles`.
 */

import { unescapeXml } from "@modelscript/runtime";
import type {
  BoardOutline,
  BomEntry,
  CopperZone,
  PCBLayout,
  PadDefinition,
  PcbGraphicLine,
  PcbGraphicText,
  TraceArc,
  TraceSegment,
  ViaDefinition,
} from "../gerber.js";
import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "../netlist.js";

// ── Public Types ──

export interface EagleImportResult {
  layout: PCBLayout;
  warnings: string[];
  stats: {
    packages: number;
    elements: number;
    signals: number;
    wires: number;
    vias: number;
  };
}

export interface EagleSchematicImportResult {
  components: Array<{ name: string; value: string; footprint: string }>;
  nets: Array<{ name: string; pins: string[] }>;
  warnings: string[];
}

// ── Lightweight Clean-Room XML Parser ──

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function parseXmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(raw)) !== null) {
    const key = m[1]!;
    const val = m[2] !== undefined ? m[2] : (m[3] ?? "");
    attrs[key] = unescapeXml(val);
  }
  return attrs;
}

function parseXmlDocument(xml: string, warnings: string[]): XmlNode | null {
  const root: XmlNode = { tag: "__root__", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      const tail = xml.slice(i).trim();
      if (tail.length > 0) {
        const cur = stack[stack.length - 1]!;
        cur.text = cur.text ? `${cur.text} ${unescapeXml(tail)}` : unescapeXml(tail);
      }
      break;
    }

    if (lt > i) {
      const chunk = xml.slice(i, lt).trim();
      if (chunk.length > 0) {
        const cur = stack[stack.length - 1]!;
        cur.text = cur.text ? `${cur.text} ${unescapeXml(chunk)}` : unescapeXml(chunk);
      }
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end >= 0 ? end + 3 : len;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const data = end >= 0 ? xml.slice(lt + 9, end) : xml.slice(lt + 9);
      const cur = stack[stack.length - 1]!;
      cur.text = cur.text ? `${cur.text}${data}` : data;
      i = end >= 0 ? end + 3 : len;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end >= 0 ? end + 2 : len;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      i = end >= 0 ? end + 1 : len;
      continue;
    }

    // Scan tag until unquoted '>'
    let quote: string | null = null;
    let gt = -1;
    for (let j = lt + 1; j < len; j++) {
      const ch = xml[j]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = j;
        break;
      }
    }
    if (gt < 0) {
      warnings.push("Unterminated XML tag encountered.");
      break;
    }

    const inside = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (inside.length === 0) continue;

    if (inside.startsWith("/")) {
      const closeTag = inside.slice(1).trim();
      if (stack.length > 1 && stack[stack.length - 1]!.tag === closeTag) {
        stack.pop();
      } else {
        let matchIdx = -1;
        for (let k = stack.length - 1; k >= 1; k--) {
          if (stack[k]!.tag === closeTag) {
            matchIdx = k;
            break;
          }
        }
        if (matchIdx >= 1) {
          warnings.push(`Unclosed Eagle XML element <${stack[stack.length - 1]!.tag}> before </${closeTag}>.`);
          stack.length = matchIdx;
        } else {
          warnings.push(`Unexpected closing Eagle XML tag </${closeTag}>.`);
        }
      }
      continue;
    }

    const isSelfClosing = inside.endsWith("/");
    const body = isSelfClosing ? inside.slice(0, -1).trim() : inside;
    const spaceIdx = body.search(/\s/);
    const rawTag = spaceIdx >= 0 ? body.slice(0, spaceIdx) : body;
    const rawAttrs = spaceIdx >= 0 ? body.slice(spaceIdx + 1) : "";
    const colonIdx = rawTag.indexOf(":");
    const tag = colonIdx >= 0 ? rawTag.slice(colonIdx + 1) : rawTag;

    const node: XmlNode = {
      tag,
      attrs: parseXmlAttributes(rawAttrs),
      children: [],
      text: "",
    };
    stack[stack.length - 1]!.children.push(node);
    if (!isSelfClosing) {
      stack.push(node);
    }
  }

  return root.children[0] ?? null;
}

function attr(node: XmlNode | undefined, key: string): string | undefined {
  return node?.attrs[key];
}

function findChild(node: XmlNode | undefined, tag: string): XmlNode | undefined {
  return node?.children.find((c) => c.tag === tag);
}

function findChildren(node: XmlNode | undefined, tag: string): XmlNode[] {
  return node ? node.children.filter((c) => c.tag === tag) : [];
}

function findDescendant(node: XmlNode | undefined, tag: string): XmlNode | undefined {
  if (!node) return undefined;
  if (node.tag === tag) return node;
  for (const child of node.children) {
    const found = findDescendant(child, tag);
    if (found) return found;
  }
  return undefined;
}

function parseNum(raw: string | undefined, fallback = 0): number {
  if (raw === undefined) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

// ── Eagle Layer & Rotation Helpers ──

function mapEagleLayer(layerId: string | undefined, layerNames: Map<string, string>): string {
  const id = (layerId ?? "1").trim();
  if (id === "1") return "TopCopper";
  if (id === "16") return "BottomCopper";
  if (id === "21") return "TopSilkscreen";
  if (id === "22") return "BottomSilkscreen";
  if (id === "20") return "BoardOutline";

  const num = Number.parseInt(id, 10);
  if (Number.isInteger(num) && String(num) === id && num >= 2 && num <= 15) {
    return `Inner${num}`;
  }
  return layerNames.get(id) ?? `Layer${id}`;
}

function mirrorEagleLayerId(layerId: string): string {
  if (layerId === "1") return "16";
  if (layerId === "16") return "1";
  if (layerId === "21") return "22";
  if (layerId === "22") return "21";
  if (layerId === "25") return "26";
  if (layerId === "26") return "25";
  if (layerId === "27") return "28";
  if (layerId === "28") return "27";
  return layerId;
}

interface ParsedEagleRot {
  mirrored: boolean;
  spin: boolean;
  angle: number;
}

function parseEagleRot(rotAttr: string | undefined): ParsedEagleRot {
  if (!rotAttr) return { mirrored: false, spin: false, angle: 0 };
  const upper = rotAttr.trim().toUpperCase();
  const mirrored = upper.includes("M");
  const spin = upper.includes("S");
  const match = /R(-?\d+(?:\.\d+)?)/.exec(upper);
  const rawAngle = match ? Number.parseFloat(match[1]!) : 0;
  const angle = Number.isFinite(rawAngle) ? ((rawAngle % 360) + 360) % 360 : 0;
  return { mirrored, spin, angle };
}

function transformPackagePoint(lx: number, ly: number, ex: number, ey: number, rot: ParsedEagleRot): [number, number] {
  const mx = rot.mirrored ? -lx : lx;
  const rad = (rot.angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [round6(ex + mx * cos - ly * sin), round6(ey + mx * sin + ly * cos)];
}

function computeArcMidpoint(x1: number, y1: number, x2: number, y2: number, curveDeg: number): [number, number] {
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-9 || Math.abs(curveDeg) < 1e-6) {
    return [round6(mx), round6(my)];
  }
  const halfAngle = (curveDeg * Math.PI) / 360;
  const sagitta = chord * 0.5 * Math.tan(halfAngle * 0.5);
  // Perpendicular to chord: positive curve sweeps CCW, so sagitta points right of (dx, dy)
  const nx = dy / chord;
  const ny = -dx / chord;
  return [round6(mx + nx * sagitta), round6(my + ny * sagitta)];
}

function sampleEagleWirePoints(x1: number, y1: number, x2: number, y2: number, curveDeg: number): [number, number][] {
  if (Math.abs(curveDeg) < 1e-3) {
    return [
      [x1, y1],
      [x2, y2],
    ];
  }
  const dx = x2 - x1;
  const dy = y2 - y1;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-9) return [[x1, y1]];

  const sweepRad = (curveDeg * Math.PI) / 180;
  const radius = Math.abs(chord / (2 * Math.sin(sweepRad * 0.5)));
  const h = Math.sqrt(Math.max(0, radius * radius - (chord * 0.5) ** 2));
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  // Center offset perpendicular to chord
  const sign = sweepRad > 0 ? 1 : -1;
  const perpX = (-dy / chord) * sign;
  const perpY = (dx / chord) * sign;
  const flip = Math.abs(sweepRad) > Math.PI ? -1 : 1;
  const cx = mx + perpX * h * flip;
  const cy = my + perpY * h * flip;

  const startAngle = Math.atan2(y1 - cy, x1 - cx);
  const steps = Math.max(4, Math.min(32, Math.ceil(Math.abs(curveDeg) / 15)));
  const pts: [number, number][] = [];
  for (let s = 0; s <= steps; s++) {
    const a = startAngle + (sweepRad * s) / steps;
    pts.push([round6(cx + radius * Math.cos(a)), round6(cy + radius * Math.sin(a))]);
  }
  return pts;
}

function polygonAreaAbs(verts: [number, number][]): number {
  let area = 0;
  const n = verts.length;
  for (let i = 0; i < n; i++) {
    const a = verts[i]!;
    const b = verts[(i + 1) % n]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(area) * 0.5;
}

function pointsClose(a: [number, number], b: [number, number], eps = 1e-3): boolean {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) <= eps;
}

function chainPolylinesToLoops(polylines: [number, number][][]): [number, number][][] {
  const remaining = polylines.filter((p) => p.length >= 2).map((p) => [...p]);
  const loops: [number, number][][] = [];

  while (remaining.length > 0) {
    const chain = remaining.shift()!;
    let extended = true;
    while (extended) {
      extended = false;
      const head = chain[0]!;
      const tail = chain[chain.length - 1]!;
      if (chain.length >= 3 && pointsClose(head, tail)) break;

      for (let idx = 0; idx < remaining.length; idx++) {
        const seg = remaining[idx]!;
        const sStart = seg[0]!;
        const sEnd = seg[seg.length - 1]!;
        if (pointsClose(tail, sStart)) {
          chain.push(...seg.slice(1));
          remaining.splice(idx, 1);
          extended = true;
          break;
        }
        if (pointsClose(tail, sEnd)) {
          chain.push(...[...seg].reverse().slice(1));
          remaining.splice(idx, 1);
          extended = true;
          break;
        }
        if (pointsClose(head, sEnd)) {
          chain.unshift(...seg.slice(0, -1));
          remaining.splice(idx, 1);
          extended = true;
          break;
        }
        if (pointsClose(head, sStart)) {
          chain.unshift(...[...seg].reverse().slice(0, -1));
          remaining.splice(idx, 1);
          extended = true;
          break;
        }
      }
    }

    if (chain.length >= 2 && pointsClose(chain[0]!, chain[chain.length - 1]!)) {
      chain.pop();
    }
    if (chain.length >= 3) {
      loops.push(chain);
    }
  }

  loops.sort((a, b) => polygonAreaAbs(b) - polygonAreaAbs(a));
  return loops;
}

// ── Package Primitive Intermediate Representation ──

interface EaglePkgSmd {
  name: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  layer: string;
  rot: ParsedEagleRot;
  roundness: number;
}

interface EaglePkgPad {
  name: string;
  x: number;
  y: number;
  drill: number;
  diameter: number;
  shape: string;
  rot: ParsedEagleRot;
}

interface EaglePkgWire {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
  layer: string;
}

interface EaglePkgDef {
  smds: EaglePkgSmd[];
  pads: EaglePkgPad[];
  wires: EaglePkgWire[];
  pinNames: string[];
}

function mapEagleThruPadShape(rawShape: string | undefined): PadDefinition["shape"] {
  const s = (rawShape ?? "round").trim().toLowerCase();
  if (s === "square") return "rect";
  if (s === "long" || s === "offset") return "oval";
  return "circle";
}

function applyPadOrientation(
  width: number,
  height: number,
  totalRotDeg: number,
  shape: PadDefinition["shape"],
): { width: number; height: number; rotation?: number } {
  const norm = ((totalRotDeg % 360) + 360) % 360;
  if (Math.abs((norm % 180) - 90) < 1e-3) {
    return { width: height, height: width };
  }
  if (Math.abs(norm) < 1e-3 || Math.abs(norm - 180) < 1e-3 || shape === "circle") {
    return { width, height };
  }
  return { width, height, rotation: norm };
}

// ── Board Importer ──

/**
 * Parse an Autodesk Eagle XML board file (`.brd`) into a canonical `PCBLayout`.
 */
export function parseEagleBoardXml(xmlSource: string): EagleImportResult {
  const warnings: string[] = [];
  const root = parseXmlDocument(xmlSource, warnings);
  const boardNode = findDescendant(root ?? undefined, "board");

  if (!boardNode) {
    warnings.push("No <board> element found in Eagle XML document.");
    return {
      layout: {
        traces: [],
        pads: [],
        vias: [],
        outline: null,
        netlist: { nets: [], components: [], totalPins: 0, totalConnections: 0 },
      },
      warnings,
      stats: { packages: 0, elements: 0, signals: 0, wires: 0, vias: 0 },
    };
  }

  // 1. Parse <layers>
  const layerNames = new Map<string, string>();
  const drawingNode = findDescendant(root ?? undefined, "drawing");
  const layersNode = findChild(drawingNode, "layers") ?? findChild(boardNode, "layers");
  for (const lyr of findChildren(layersNode, "layer")) {
    const num = attr(lyr, "number");
    const name = attr(lyr, "name");
    if (num && name) layerNames.set(num, name);
  }

  // 2. Parse <libraries><library><packages><package>
  const packagesByLibKey = new Map<string, EaglePkgDef>();
  const packagesByName = new Map<string, EaglePkgDef>();
  let packageCount = 0;

  const librariesNode = findChild(boardNode, "libraries");
  for (const lib of findChildren(librariesNode, "library")) {
    const libName = attr(lib, "name") ?? "";
    const pkgsNode = findChild(lib, "packages");
    for (const pkg of findChildren(pkgsNode, "package")) {
      const pkgName = attr(pkg, "name");
      if (!pkgName) continue;
      packageCount++;

      const smds: EaglePkgSmd[] = [];
      const pads: EaglePkgPad[] = [];
      const wires: EaglePkgWire[] = [];
      const pinNames: string[] = [];

      for (const smd of findChildren(pkg, "smd")) {
        const name = attr(smd, "name") ?? "";
        if (name) pinNames.push(name);
        smds.push({
          name,
          x: parseNum(attr(smd, "x")),
          y: parseNum(attr(smd, "y")),
          dx: parseNum(attr(smd, "dx"), 0.5),
          dy: parseNum(attr(smd, "dy"), 0.5),
          layer: attr(smd, "layer") ?? "1",
          rot: parseEagleRot(attr(smd, "rot")),
          roundness: parseNum(attr(smd, "roundness"), 0),
        });
      }

      for (const pad of findChildren(pkg, "pad")) {
        const name = attr(pad, "name") ?? "";
        if (name) pinNames.push(name);
        const drill = parseNum(attr(pad, "drill"), 0.8);
        const rawDia = parseNum(attr(pad, "diameter"), 0);
        const diameter = rawDia > drill ? rawDia : round6(drill + 0.5);
        pads.push({
          name,
          x: parseNum(attr(pad, "x")),
          y: parseNum(attr(pad, "y")),
          drill,
          diameter,
          shape: attr(pad, "shape") ?? "round",
          rot: parseEagleRot(attr(pad, "rot")),
        });
      }

      for (const wire of findChildren(pkg, "wire")) {
        wires.push({
          x1: parseNum(attr(wire, "x1")),
          y1: parseNum(attr(wire, "y1")),
          x2: parseNum(attr(wire, "x2")),
          y2: parseNum(attr(wire, "y2")),
          width: parseNum(attr(wire, "width"), 0.15),
          layer: attr(wire, "layer") ?? "21",
        });
      }

      const def: EaglePkgDef = { smds, pads, wires, pinNames };
      packagesByLibKey.set(`${libName}:${pkgName}`, def);
      if (!packagesByName.has(pkgName)) {
        packagesByName.set(pkgName, def);
      }
    }
  }

  // 3. Parse <plain> (outline on layer 20, silkscreen on layers 21/22, holes)
  const plainNode = findChild(boardNode, "plain");
  const outlinePolylines: [number, number][][] = [];
  const graphicLines: PcbGraphicLine[] = [];
  const graphicTexts: PcbGraphicText[] = [];
  const boardHolePads: PadDefinition[] = [];

  for (const wire of findChildren(plainNode, "wire")) {
    const lyr = attr(wire, "layer") ?? "";
    const x1 = parseNum(attr(wire, "x1"));
    const y1 = parseNum(attr(wire, "y1"));
    const x2 = parseNum(attr(wire, "x2"));
    const y2 = parseNum(attr(wire, "y2"));
    const width = parseNum(attr(wire, "width"), 0.15);
    const curve = parseNum(attr(wire, "curve"), 0);

    if (lyr === "20") {
      outlinePolylines.push(sampleEagleWirePoints(x1, y1, x2, y2, curve));
    } else if (lyr === "21" || lyr === "22") {
      graphicLines.push({
        start: [x1, y1],
        end: [x2, y2],
        width,
        layer: mapEagleLayer(lyr, layerNames),
      });
    }
  }

  for (const poly of findChildren(plainNode, "polygon")) {
    if (attr(poly, "layer") === "20") {
      const verts: [number, number][] = findChildren(poly, "vertex").map((v) => [
        parseNum(attr(v, "x")),
        parseNum(attr(v, "y")),
      ]);
      if (verts.length >= 3) {
        outlinePolylines.push([...verts, verts[0]!]);
      }
    }
  }

  for (const textNode of findChildren(plainNode, "text")) {
    const lyr = attr(textNode, "layer") ?? "";
    if (lyr !== "21" && lyr !== "22") continue;
    const textVal = textNode.text.trim();
    if (!textVal) continue;
    const rot = parseEagleRot(attr(textNode, "rot"));
    const size = parseNum(attr(textNode, "size"), 1.0);
    const ratio = parseNum(attr(textNode, "ratio"), 12);
    const gt: PcbGraphicText = {
      text: textVal,
      at: [parseNum(attr(textNode, "x")), parseNum(attr(textNode, "y"))],
      charHeightMm: size,
      strokeWidthMm: round6((size * ratio) / 100),
      layer: mapEagleLayer(lyr, layerNames),
    };
    if (rot.angle !== 0) gt.rotation = rot.angle;
    if (rot.mirrored) gt.mirrored = true;
    graphicTexts.push(gt);
  }

  for (const hole of findChildren(plainNode, "hole")) {
    const drill = parseNum(attr(hole, "drill"), 1.0);
    boardHolePads.push({
      center: [parseNum(attr(hole, "x")), parseNum(attr(hole, "y"))],
      shape: "circle",
      width: drill,
      height: drill,
      drill,
      plated: false,
      layer: "TopCopper",
      layers: ["TopCopper", "BottomCopper"],
      net: "",
      component: "BOARD_HOLE",
    });
  }

  const outlineLoops = chainPolylinesToLoops(outlinePolylines);
  let outline: BoardOutline | null = null;
  if (outlineLoops.length > 0) {
    outline = { vertices: outlineLoops[0]! };
    if (outlineLoops.length > 1) {
      outline.holes = outlineLoops.slice(1);
    }
  }

  // 4. Parse <signals> first to collect pad-to-net mapping before materializing element pads
  const signalsNode = findChild(boardNode, "signals");
  const padNetMap = new Map<string, string>();
  const nets: Net[] = [];
  const discoveredCompPins = new Map<string, Set<string>>();
  const traces: TraceSegment[] = [];
  const arcs: TraceArc[] = [];
  const vias: ViaDefinition[] = [];
  const zones: CopperZone[] = [];
  let signalCount = 0;
  let wireCount = 0;
  let viaCount = 0;
  let totalNetPins = 0;

  for (const sig of findChildren(signalsNode, "signal")) {
    const sigName = attr(sig, "name");
    if (!sigName) continue;
    signalCount++;

    const netPins: NetlistPin[] = [];
    for (const cref of findChildren(sig, "contactref")) {
      const elem = attr(cref, "element");
      const pad = attr(cref, "pad");
      if (!elem || !pad) continue;
      const fullPin = `${elem}.${pad}`;
      padNetMap.set(fullPin, sigName);
      netPins.push({ name: fullPin, component: elem, localName: pad });
      totalNetPins++;
      let pinSet = discoveredCompPins.get(elem);
      if (!pinSet) {
        pinSet = new Set();
        discoveredCompPins.set(elem, pinSet);
      }
      pinSet.add(pad);
    }
    nets.push({ id: sigName, pins: netPins });

    for (const wire of findChildren(sig, "wire")) {
      const lyrRaw = attr(wire, "layer") ?? "1";
      if (lyrRaw === "19") continue; // Skip Eagle Unrouted airwires
      wireCount++;
      const x1 = parseNum(attr(wire, "x1"));
      const y1 = parseNum(attr(wire, "y1"));
      const x2 = parseNum(attr(wire, "x2"));
      const y2 = parseNum(attr(wire, "y2"));
      const width = parseNum(attr(wire, "width"), 0.25);
      const layer = mapEagleLayer(lyrRaw, layerNames);
      const curve = parseNum(attr(wire, "curve"), 0);

      if (Math.abs(curve) > 1e-3) {
        arcs.push({
          start: [x1, y1],
          mid: computeArcMidpoint(x1, y1, x2, y2, curve),
          end: [x2, y2],
          width,
          layer,
          net: sigName,
        });
      } else {
        traces.push({
          start: [x1, y1],
          end: [x2, y2],
          width,
          layer,
          net: sigName,
        });
      }
    }

    for (const via of findChildren(sig, "via")) {
      viaCount++;
      const drill = parseNum(attr(via, "drill"), 0.35);
      const rawDia = parseNum(attr(via, "diameter"), 0);
      const annularRing = rawDia > drill ? round6((rawDia - drill) * 0.5) : 0.15;
      const extent = attr(via, "extent");
      const viaDef: ViaDefinition = {
        center: [parseNum(attr(via, "x")), parseNum(attr(via, "y"))],
        drill,
        annularRing,
        net: sigName,
      };
      if (extent) {
        const parts = extent.split("-").map((s) => s.trim());
        if (parts.length === 2 && parts[0] && parts[1]) {
          viaDef.layers = [mapEagleLayer(parts[0], layerNames), mapEagleLayer(parts[1], layerNames)];
        }
      }
      vias.push(viaDef);
    }

    for (const poly of findChildren(sig, "polygon")) {
      const vertices: [number, number][] = findChildren(poly, "vertex").map((v) => [
        parseNum(attr(v, "x")),
        parseNum(attr(v, "y")),
      ]);
      if (vertices.length < 3) continue;
      const isolate = parseNum(attr(poly, "isolate"), 0);
      const zone: CopperZone = {
        net: sigName,
        layer: mapEagleLayer(attr(poly, "layer") ?? "1", layerNames),
        vertices,
      };
      if (isolate > 0) zone.clearance = isolate;
      zones.push(zone);
    }
  }

  // 5. Parse <elements> and instantiate pads, silkscreen lines, components, BOM
  const elementsNode = findChild(boardNode, "elements");
  const pads: PadDefinition[] = [...boardHolePads];
  const components: NetlistComponent[] = [];
  const bom: Record<string, BomEntry> = {};
  const uniqueCompPins = new Set<string>();
  let elementCount = 0;

  for (const elem of findChildren(elementsNode, "element")) {
    const name = attr(elem, "name");
    if (!name) continue;
    elementCount++;

    const libName = attr(elem, "library") ?? "";
    const pkgName = attr(elem, "package") ?? "";
    const value = attr(elem, "value") ?? "";
    const ex = parseNum(attr(elem, "x"));
    const ey = parseNum(attr(elem, "y"));
    const rot = parseEagleRot(attr(elem, "rot"));
    const compLayer = rot.mirrored ? "BottomCopper" : "TopCopper";

    const pkgDef = packagesByLibKey.get(`${libName}:${pkgName}`) ?? packagesByName.get(pkgName);
    if (!pkgDef) {
      warnings.push(`Package '${libName}:${pkgName}' for element '${name}' not found in <libraries>.`);
    }

    const pinSet = new Set<string>(pkgDef?.pinNames ?? []);
    const signalPins = discoveredCompPins.get(name);
    if (signalPins) {
      for (const p of signalPins) pinSet.add(p);
    }
    for (const p of pinSet) {
      uniqueCompPins.add(`${name}.${p}`);
    }

    components.push({
      name,
      pins: [...pinSet],
      placement: {
        footprint: pkgName || null,
        layer: compLayer,
        x: ex,
        y: ey,
        angle: rot.angle,
      },
    });

    const bomEntry: BomEntry = { refDes: name };
    if (pkgName) bomEntry.footprint = pkgName;
    if (value) bomEntry.value = value;
    bom[name] = bomEntry;

    if (!pkgDef) continue;

    for (const smd of pkgDef.smds) {
      const center = transformPackagePoint(smd.x, smd.y, ex, ey, rot);
      const effectiveLayerId = rot.mirrored ? mirrorEagleLayerId(smd.layer) : smd.layer;
      const layer = mapEagleLayer(effectiveLayerId, layerNames);
      const totalRot = rot.mirrored ? rot.angle - smd.rot.angle : rot.angle + smd.rot.angle;
      const shape: PadDefinition["shape"] = smd.roundness > 0 ? "roundrect" : "rect";
      const oriented = applyPadOrientation(smd.dx, smd.dy, totalRot, shape);
      const net = padNetMap.get(`${name}.${smd.name}`) ?? "";

      const padDef: PadDefinition = {
        center,
        shape,
        width: oriented.width,
        height: oriented.height,
        drill: 0,
        layer,
        net,
        component: name,
      };
      if (oriented.rotation !== undefined) padDef.rotation = oriented.rotation;
      if (smd.roundness > 0) padDef.chamferRatio = Math.min(0.5, smd.roundness / 200);
      pads.push(padDef);
    }

    for (const tpad of pkgDef.pads) {
      const center = transformPackagePoint(tpad.x, tpad.y, ex, ey, rot);
      const shape = mapEagleThruPadShape(tpad.shape);
      const baseWidth = shape === "oval" ? round6(tpad.diameter * 2) : tpad.diameter;
      const baseHeight = tpad.diameter;
      const totalRot = rot.mirrored ? rot.angle - tpad.rot.angle : rot.angle + tpad.rot.angle;
      const oriented = applyPadOrientation(baseWidth, baseHeight, totalRot, shape);
      const net = padNetMap.get(`${name}.${tpad.name}`) ?? "";

      const padDef: PadDefinition = {
        center,
        shape,
        width: oriented.width,
        height: oriented.height,
        drill: tpad.drill,
        plated: true,
        layer: compLayer,
        layers: ["TopCopper", "BottomCopper"],
        net,
        component: name,
      };
      if (oriented.rotation !== undefined) padDef.rotation = oriented.rotation;
      pads.push(padDef);
    }

    for (const pw of pkgDef.wires) {
      const effectiveLayerId = rot.mirrored ? mirrorEagleLayerId(pw.layer) : pw.layer;
      if (effectiveLayerId !== "21" && effectiveLayerId !== "22") continue;
      graphicLines.push({
        start: transformPackagePoint(pw.x1, pw.y1, ex, ey, rot),
        end: transformPackagePoint(pw.x2, pw.y2, ex, ey, rot),
        width: pw.width,
        layer: mapEagleLayer(effectiveLayerId, layerNames),
      });
    }
  }

  const netlist: NetlistGraph = {
    nets,
    components,
    totalPins: Math.max(uniqueCompPins.size, totalNetPins),
    totalConnections: nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0),
  };

  const layout: PCBLayout = {
    traces,
    pads,
    vias,
    outline,
    netlist,
  };
  if (arcs.length > 0) layout.arcs = arcs;
  if (zones.length > 0) layout.zones = zones;
  if (Object.keys(bom).length > 0) layout.bom = bom;
  if (graphicLines.length > 0) layout.graphicLines = graphicLines;
  if (graphicTexts.length > 0) layout.graphicTexts = graphicTexts;

  return {
    layout,
    warnings,
    stats: {
      packages: packageCount,
      elements: elementCount,
      signals: signalCount,
      wires: wireCount,
      vias: viaCount,
    },
  };
}

// ── Schematic Importer ──

/**
 * Parse an Autodesk Eagle XML schematic file (`.sch`) into component and net summaries.
 */
export function parseEagleSchematicXml(xmlSource: string): EagleSchematicImportResult {
  const warnings: string[] = [];
  const root = parseXmlDocument(xmlSource, warnings);
  const schNode = findDescendant(root ?? undefined, "schematic");

  if (!schNode) {
    warnings.push("No <schematic> element found in Eagle XML document.");
    return { components: [], nets: [], warnings };
  }

  // Build deviceset/device -> package lookup from <libraries>
  const devicePackageMap = new Map<string, string>();
  const librariesNode = findChild(schNode, "libraries");
  for (const lib of findChildren(librariesNode, "library")) {
    const libName = attr(lib, "name") ?? "";
    const devicesetsNode = findChild(lib, "devicesets");
    for (const ds of findChildren(devicesetsNode, "deviceset")) {
      const dsName = attr(ds, "name") ?? "";
      const devicesNode = findChild(ds, "devices");
      for (const dev of findChildren(devicesNode, "device")) {
        const devName = attr(dev, "name") ?? "";
        const pkg = attr(dev, "package") ?? "";
        if (pkg) {
          devicePackageMap.set(`${libName}:${dsName}:${devName}`, pkg);
        }
      }
    }
  }

  // Parse <parts><part>
  const components: Array<{ name: string; value: string; footprint: string }> = [];
  const partsNode = findChild(schNode, "parts");
  for (const part of findChildren(partsNode, "part")) {
    const name = attr(part, "name");
    if (!name) continue;
    const libName = attr(part, "library") ?? "";
    const dsName = attr(part, "deviceset") ?? "";
    const devName = attr(part, "device") ?? "";
    const value = attr(part, "value") ?? dsName;
    const footprint =
      devicePackageMap.get(`${libName}:${dsName}:${devName}`) ??
      devicePackageMap.get(`${libName}:${dsName}:`) ??
      (devName || dsName);
    components.push({ name, value, footprint });
  }

  // Parse <sheets><sheet><nets><net> with <segment><pinref>
  const netPinMap = new Map<string, Set<string>>();
  const sheetsNode = findChild(schNode, "sheets");
  for (const sheet of findChildren(sheetsNode, "sheet")) {
    const netsNode = findChild(sheet, "nets");
    for (const netNode of findChildren(netsNode, "net")) {
      const netName = attr(netNode, "name");
      if (!netName) continue;
      let pinSet = netPinMap.get(netName);
      if (!pinSet) {
        pinSet = new Set<string>();
        netPinMap.set(netName, pinSet);
      }
      for (const seg of findChildren(netNode, "segment")) {
        for (const pinref of findChildren(seg, "pinref")) {
          const part = attr(pinref, "part");
          const pin = attr(pinref, "pin");
          if (part && pin) {
            pinSet.add(`${part}.${pin}`);
          }
        }
      }
    }
  }

  const nets = [...netPinMap.entries()].map(([name, pinSet]) => ({
    name,
    pins: [...pinSet],
  }));

  return { components, nets, warnings };
}
