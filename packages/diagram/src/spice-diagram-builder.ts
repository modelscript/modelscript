// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — SPICE Analog & Mixed-Signal Circuit Schematic Builder.
 *
 * Translates SPICE netlists (.cir, .sp, .spice) into:
 * 1. Interactive AntV X6 graph model with electrical node terminals and net connections.
 * 2. Standalone, IEEE/IEC-standard vector SVG schematics with electronic glyphs (R, C, L, D, BJT, MOSFET, Sources, Ground).
 */

import {
  bjtGlyph,
  capacitorGlyph,
  currentSourceGlyph,
  diodeGlyph,
  groundGlyph,
  inductorGlyph,
  markupToSvg,
  mosfetGlyph,
  resistorGlyph,
  voltageSourceGlyph,
} from "./glyphs.js";
import { computeSolderDots, type EdgePath } from "./solder-dots.js";

export interface SpiceComponentLike {
  name: string;
  kind: string; // "R" | "C" | "L" | "D" | "Q" | "M" | "V" | "I" | "X" | etc.
  nodes: string[];
  value?: number | undefined;
  model?: string | undefined;
  params?: Map<string, number | string> | Record<string, number | string> | undefined;
}

export interface SpiceCircuitLike {
  title?: string | undefined;
  components: SpiceComponentLike[];
  subcircuits?: unknown[] | Map<string, unknown> | undefined;
}

export interface SpiceDiagramPort {
  id: string;
  group?: string | undefined;
  args?: { x?: number | undefined; y?: number | undefined } | undefined;
}

export interface SpiceDiagramCell {
  id: string;
  shape: string;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  label?: string | undefined;
  source?: { cell: string; port?: string } | { x: number; y: number } | undefined;
  target?: { cell: string; port?: string } | { x: number; y: number } | undefined;
  vertices?: { x: number; y: number }[] | undefined;
  ports?: { items: SpiceDiagramPort[] } | undefined;
  attrs?: Record<string, unknown> | undefined;
  data?: Record<string, unknown> | undefined;
}

export interface SpiceDiagramGraph {
  title: string;
  cells: SpiceDiagramCell[];
}

/**
 * Format component electrical engineering value with metric prefix.
 */
export function formatSpiceValue(val: number | undefined, kind: string): string {
  if (val === undefined || isNaN(val)) return "";
  const abs = Math.abs(val);
  const unit =
    kind === "R" ? "Ω" : kind === "C" ? "F" : kind === "L" ? "H" : kind === "V" ? "V" : kind === "I" ? "A" : "";

  if (abs >= 1e6) return `${(val / 1e6).toPrecision(3)}M${unit}`;
  if (abs >= 1e3) return `${(val / 1e3).toPrecision(3)}k${unit}`;
  if (abs >= 1) return `${val.toPrecision(3)}${unit}`;
  if (abs >= 1e-3) return `${(val * 1e3).toPrecision(3)}m${unit}`;
  if (abs >= 1e-6) return `${(val * 1e6).toPrecision(3)}µ${unit}`;
  if (abs >= 1e-9) return `${(val * 1e9).toPrecision(3)}n${unit}`;
  if (abs >= 1e-12) return `${(val * 1e12).toPrecision(3)}p${unit}`;
  return `${val}${unit}`;
}

/**
 * Returns symbol badge and electrical designation for component kind.
 */
function getComponentGlyph(kind: string): { symbol: string; badge: string; color: string } {
  switch (kind) {
    case "R":
      return { symbol: "─╱╲╱╲─", badge: "RES", color: "#38bdf8" };
    case "C":
      return { symbol: "─││─", badge: "CAP", color: "#818cf8" };
    case "L":
      return { symbol: "─ᴖᴖᴖ─", badge: "IND", color: "#34d399" };
    case "D":
      return { symbol: "─▷|─", badge: "DIODE", color: "#f43f5e" };
    case "Q":
      return { symbol: "BJT", badge: "BJT", color: "#fb923c" };
    case "M":
      return { symbol: "MOS", badge: "MOSFET", color: "#a855f7" };
    case "V":
      return { symbol: "⊝ V ⊕", badge: "VSRC", color: "#eab308" };
    case "I":
      return { symbol: "─→ I ─", badge: "ISRC", color: "#facc15" };
    case "X":
      return { symbol: "[ SUBCKT ]", badge: "SUBCKT", color: "#c084fc" };
    case "GND":
      return { symbol: "⏚", badge: "GND", color: "#10b981" };
    default:
      return { symbol: kind, badge: kind, color: "#94a3b8" };
  }
}

type PortSide = "top" | "bottom" | "left" | "right";

interface PlacedSpicePin {
  compName: string;
  pinIndex: number;
  compX: number;
  compY: number;
  compWidth: number;
  compHeight: number;
  row: number;
  worldX: number;
  worldY: number;
  side: PortSide;
}

function isGroundNetName(netName: string): boolean {
  return netName === "0" || netName.toLowerCase() === "gnd";
}

function buildComponentPorts(
  nodes: string[],
  width: number,
  height: number,
): { items: SpiceDiagramPort[]; sides: PortSide[] } {
  const items: SpiceDiagramPort[] = [];
  const sides: PortSide[] = [];

  if (nodes.length === 2) {
    const n0Gnd = isGroundNetName(nodes[0]!);
    const n1Gnd = isGroundNetName(nodes[1]!);
    if (n1Gnd && !n0Gnd) {
      items.push({ id: "pin_0", group: "top", args: { x: width / 2, y: 0 } });
      items.push({ id: "pin_1", group: "bottom", args: { x: width / 2, y: height } });
      sides.push("top", "bottom");
      return { items, sides };
    }
    if (n0Gnd && !n1Gnd) {
      items.push({ id: "pin_0", group: "bottom", args: { x: width / 2, y: height } });
      items.push({ id: "pin_1", group: "top", args: { x: width / 2, y: 0 } });
      sides.push("bottom", "top");
      return { items, sides };
    }
    items.push({ id: "pin_0", group: "left", args: { x: 0, y: height / 2 } });
    items.push({ id: "pin_1", group: "right", args: { x: width, y: height / 2 } });
    sides.push("left", "right");
    return { items, sides };
  }

  const leftCount = Math.ceil(nodes.length / 2);
  const rightCount = nodes.length - leftCount;
  for (let i = 0; i < nodes.length; i++) {
    if (isGroundNetName(nodes[i]!) && nodes.length >= 3) {
      items.push({ id: `pin_${i}`, group: "bottom", args: { x: width / 2, y: height } });
      sides.push("bottom");
    } else if (i < leftCount) {
      const y = ((i + 1) / (leftCount + 1)) * height;
      items.push({ id: `pin_${i}`, group: "left", args: { x: 0, y } });
      sides.push("left");
    } else {
      const rIdx = i - leftCount;
      const y = ((rIdx + 1) / (rightCount + 1)) * height;
      items.push({ id: `pin_${i}`, group: "right", args: { x: width, y } });
      sides.push("right");
    }
  }
  return { items, sides };
}

function assignRailLane(lanes: Array<Array<{ minX: number; maxX: number }>>, minX: number, maxX: number): number {
  const paddedMin = minX - 24;
  const paddedMax = maxX + 24;
  for (let idx = 0; idx < lanes.length; idx++) {
    const lane = lanes[idx]!;
    const collides = lane.some((seg) => !(paddedMax < seg.minX || paddedMin > seg.maxX));
    if (!collides) {
      lane.push({ minX: paddedMin, maxX: paddedMax });
      return idx;
    }
  }
  lanes.push([{ minX: paddedMin, maxX: paddedMax }]);
  return lanes.length - 1;
}

function buildSignalWireVertices(a: PlacedSpicePin, b: PlacedSpicePin, railY: number): { x: number; y: number }[] {
  if (a.row !== b.row) {
    const midY = Math.round((a.compY + a.compHeight + b.compY) / 2);
    return [
      { x: a.worldX, y: midY },
      { x: b.worldX, y: midY },
    ];
  }

  const leftPin = a.worldX <= b.worldX ? a : b;
  const rightPin = a.worldX <= b.worldX ? b : a;
  const gapMidX = Math.round((leftPin.compX + leftPin.compWidth + rightPin.compX) / 2);

  if (a.side === "top" && b.side === "left") {
    return [
      { x: a.worldX, y: railY },
      { x: gapMidX, y: railY },
      { x: gapMidX, y: b.worldY },
    ];
  }
  if (a.side === "right" && b.side === "top") {
    return [
      { x: gapMidX, y: a.worldY },
      { x: gapMidX, y: railY },
      { x: b.worldX, y: railY },
    ];
  }
  if (a.side === "top" && b.side === "top") {
    return [
      { x: a.worldX, y: railY },
      { x: b.worldX, y: railY },
    ];
  }
  if (a.side === "right" && b.side === "left" && Math.abs(b.worldX - a.worldX) >= 56) {
    const stubOutX = a.worldX + 24;
    const stubInX = b.worldX - 24;
    return [
      { x: stubOutX, y: a.worldY },
      { x: stubOutX, y: railY },
      { x: stubInX, y: railY },
      { x: stubInX, y: b.worldY },
    ];
  }

  const tapAX = a.side === "right" ? a.worldX + 22 : a.side === "left" ? a.worldX - 22 : a.worldX;
  const tapBX = b.side === "left" ? b.worldX - 22 : b.side === "right" ? b.worldX + 22 : b.worldX;
  return [
    ...(a.side === "left" || a.side === "right" ? [{ x: tapAX, y: a.worldY }] : []),
    { x: tapAX, y: railY },
    { x: tapBX, y: railY },
    ...(b.side === "left" || b.side === "right" ? [{ x: tapBX, y: b.worldY }] : []),
  ];
}

/**
 * Builds an interactive AntV X6 diagram graph for a SPICE circuit.
 */
export function buildSpiceDiagram(circuit: SpiceCircuitLike): SpiceDiagramGraph {
  const title = circuit.title?.trim() || "SPICE Netlist Schematic";
  const cells: SpiceDiagramCell[] = [];

  // Auto-layout coordinates with generous horizontal & vertical padding for net labels and GND drops
  const startX = 100;
  let curX = startX;
  let curY = 120;
  let row = 0;
  const gapX = 104;
  const gapY = 140;
  const compPinMap = new Map<string, PlacedSpicePin>();

  // 1. Place components with explicit electrical terminal ports
  for (const comp of circuit.components) {
    const width = comp.kind === "X" ? 120 : 96;
    const height = 66;

    if (curX > startX && curX + width > 1080) {
      curX = startX;
      curY += height + gapY;
      row++;
    }

    const { items: portItems, sides } = buildComponentPorts(comp.nodes, width, height);
    const { symbol, badge, color } = getComponentGlyph(comp.kind);
    const valStr = formatSpiceValue(comp.value, comp.kind) || comp.model || "";

    for (let p = 0; p < comp.nodes.length; p++) {
      const port = portItems[p]!;
      const side = sides[p] ?? "bottom";
      compPinMap.set(`${comp.name}:${p}`, {
        compName: comp.name,
        pinIndex: p,
        compX: curX,
        compY: curY,
        compWidth: width,
        compHeight: height,
        row,
        worldX: curX + (port.args?.x ?? width / 2),
        worldY: curY + (port.args?.y ?? height / 2),
        side,
      });
    }

    cells.push({
      id: `comp_${comp.name}`,
      shape: "rect",
      x: curX,
      y: curY,
      width,
      height,
      label: `${comp.name}\n${valStr}`,
      ports: { items: portItems },
      attrs: {
        body: {
          fill: "#111827",
          stroke: color,
          strokeWidth: 2,
          rx: 4,
          ry: 4,
        },
        label: {
          fill: "#f9fafb",
          fontSize: 10,
          fontFamily: "JetBrains Mono, Menlo, monospace",
          textAnchor: "middle",
        },
      },
      data: {
        name: comp.name,
        kind: comp.kind,
        nodes: comp.nodes,
        badge,
        symbol,
        value: comp.value,
      },
    });

    curX += width + gapX;
  }

  // 2. Group component pins by net
  const netToComponents = new Map<string, PlacedSpicePin[]>();
  for (const comp of circuit.components) {
    for (let p = 0; p < comp.nodes.length; p++) {
      const net = comp.nodes[p]!;
      const placed = compPinMap.get(`${comp.name}:${p}`);
      if (!placed) continue;
      if (!netToComponents.has(net)) netToComponents.set(net, []);
      netToComponents.get(net)!.push(placed);
    }
  }

  // Track max bottom Y across all component rectangles for clean GND drop clearance
  let maxCompBottom = 186;
  for (const cell of cells) {
    if (cell.y !== undefined && cell.height !== undefined) {
      maxCompBottom = Math.max(maxCompBottom, cell.y + cell.height);
    }
  }

  let wireIdx = 1;
  const rowLanes = new Map<number, Array<Array<{ minX: number; maxX: number }>>>();
  let gndIdx = 0;

  for (const [netName, pins] of netToComponents.entries()) {
    const isGround = isGroundNetName(netName);

    if (isGround) {
      if (pins.length === 0) continue;
      // Place dedicated GND reference symbol with generous vertical drop clearance below components
      const gndId = netName === "0" ? "gnd_0" : `gnd_${netName.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      const gndW = 84;
      const gndH = 32;
      const gndDropOffset = 48 + gndIdx * 68;
      const gndRailY = maxCompBottom + gndDropOffset;
      const gndY = gndRailY + 26;
      const avgPinX = pins.reduce((acc, p) => acc + p.worldX, 0) / pins.length;
      const gndX = Math.round(avgPinX - gndW / 2);
      const gndTopX = gndX + gndW / 2;
      const gndLabel = netName === "0" ? "GND (0)" : `GND (${netName})`;
      gndIdx++;

      cells.push({
        id: gndId,
        shape: "rect",
        x: gndX,
        y: gndY,
        width: gndW,
        height: gndH,
        label: gndLabel,
        ports: {
          items: [{ id: "pin_0", group: "top", args: { x: gndW / 2, y: 0 } }],
        },
        attrs: {
          body: {
            fill: "#0f172a",
            stroke: "#10b981",
            strokeWidth: 2,
            rx: 4,
            ry: 4,
          },
          label: {
            fill: "#f9fafb",
            fontSize: 10,
            fontFamily: "JetBrains Mono, Menlo, monospace",
            textAnchor: "middle",
          },
        },
        data: {
          name: gndLabel,
          kind: "GND",
          net: netName,
          isGround: true,
          badge: "GND",
          symbol: "⏚",
        },
      });

      const sortedPins = [...pins].sort((a, b) => a.worldX - b.worldX);
      for (const pin of sortedPins) {
        const vertices: { x: number; y: number }[] = [];
        if (pin.side === "left" || pin.side === "right") {
          const exitX = pin.side === "left" ? pin.worldX - 20 : pin.worldX + 20;
          vertices.push({ x: exitX, y: pin.worldY }, { x: exitX, y: gndRailY });
        } else {
          vertices.push({ x: pin.worldX, y: gndRailY });
        }
        if (Math.abs((vertices[vertices.length - 1]?.x ?? pin.worldX) - gndTopX) > 0.5) {
          vertices.push({ x: gndTopX, y: gndRailY });
        }

        cells.push({
          id: `wire_${wireIdx++}`,
          shape: "edge",
          source: { cell: `comp_${pin.compName}`, port: `pin_${pin.pinIndex}` },
          target: { cell: gndId, port: "pin_0" },
          vertices,
          attrs: {
            line: {
              stroke: "#10b981",
              strokeWidth: 1.8,
            },
          },
          data: {
            net: netName,
            isGround: true,
          },
        });
      }
      continue;
    }

    if (pins.length < 2) continue; // Unconnected single pin

    // Sort signal pins left-to-right so bus wires chain cleanly without crossing back over components
    const sorted = [...pins].sort((a, b) => a.row - b.row || a.worldX - b.worldX || a.worldY - b.worldY);
    for (let j = 1; j < sorted.length; j++) {
      const srcPin = sorted[j - 1]!;
      const tgtPin = sorted[j]!;
      const rowKey = Math.min(srcPin.row, tgtPin.row);
      if (!rowLanes.has(rowKey)) rowLanes.set(rowKey, []);
      const laneIdx = assignRailLane(
        rowLanes.get(rowKey)!,
        Math.min(srcPin.worldX, tgtPin.worldX),
        Math.max(srcPin.worldX, tgtPin.worldX),
      );
      const baseTopY = Math.min(srcPin.compY, tgtPin.compY);
      const railY = baseTopY - 44 - laneIdx * 24;
      const vertices = buildSignalWireVertices(srcPin, tgtPin, railY);

      cells.push({
        id: `wire_${wireIdx++}`,
        shape: "edge",
        source: { cell: `comp_${srcPin.compName}`, port: `pin_${srcPin.pinIndex}` },
        target: { cell: `comp_${tgtPin.compName}`, port: `pin_${tgtPin.pinIndex}` },
        vertices,
        // Label the primary segment of each net once to avoid stacked duplicate net badges
        ...(j === 1 ? { label: `net_${netName}` } : {}),
        attrs: {
          line: {
            stroke: "#60a5fa",
            strokeWidth: 1.8,
          },
        },
        data: {
          net: netName,
          isGround: false,
        },
      });
    }
  }

  return { title, cells };
}

function resolveSpiceNodePort(
  node: SpiceDiagramCell,
  portId: string | undefined,
  fallbackX: number,
  fallbackY: number,
): { x: number; y: number } {
  const nx = node.x ?? 0;
  const ny = node.y ?? 0;
  if (portId && node.ports?.items) {
    const pt = node.ports.items.find((p) => p.id === portId);
    if (pt?.args) {
      return {
        x: nx + (pt.args.x ?? (node.width ?? 96) / 2),
        y: ny + (pt.args.y ?? (node.height ?? 66) / 2),
      };
    }
  }
  return { x: fallbackX, y: fallbackY };
}

/**
 * Renders a SPICE circuit into a standalone, dark-mode SVG schematic.
 */
export function renderSpiceSvg(circuit: SpiceCircuitLike): string {
  const diag = buildSpiceDiagram(circuit);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const cell of diag.cells) {
    if (cell.x !== undefined && cell.y !== undefined) {
      minX = Math.min(minX, cell.x);
      minY = Math.min(minY, cell.y);
      maxX = Math.max(maxX, cell.x + (cell.width ?? 96));
      maxY = Math.max(maxY, cell.y + (cell.height ?? 66));
    }
    if (cell.vertices) {
      for (const v of cell.vertices) {
        minX = Math.min(minX, v.x);
        minY = Math.min(minY, v.y);
        maxX = Math.max(maxX, v.x);
        maxY = Math.max(maxY, v.y);
      }
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 600;
  }

  const padding = 60;
  const width = Math.max(800, maxX - minX + padding * 2);
  const height = Math.max(600, maxY - minY + padding * 2);
  const viewBox = `${minX - padding} ${minY - padding} ${width} ${height}`;

  const nodeMap = new Map<string, SpiceDiagramCell>();
  for (const cell of diag.cells) {
    if (cell.x !== undefined) nodeMap.set(cell.id, cell);
  }

  let svg = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  svg += `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${width}" height="${height}" style="background-color: #0b0f19; font-family: JetBrains Mono, Menlo, monospace;">\n`;
  svg += `  <defs>\n`;
  svg += `    <filter id="spice-glow" x="-20%" y="-20%" width="140%" height="140%">\n`;
  svg += `      <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#60a5fa" flood-opacity="0.2" />\n`;
  svg += `    </filter>\n`;
  svg += `  </defs>\n\n`;

  // Title
  svg += `  <text x="${minX}" y="${minY - 24}" fill="#f9fafb" font-size="15" font-weight="700">${diag.title} — SPICE Circuit Schematic</text>\n\n`;

  // Pre-calculate port points for solder dot avoidance (only internal multi-wire junctions get dots)
  const portPoints: { x: number; y: number }[] = [];
  for (const cell of diag.cells) {
    if (cell.x !== undefined && cell.y !== undefined) {
      const w = cell.width ?? 96;
      const h = cell.height ?? 66;
      if (cell.ports?.items && cell.ports.items.length > 0) {
        for (const pt of cell.ports.items) {
          portPoints.push({
            x: cell.x + (pt.args?.x ?? w / 2),
            y: cell.y + (pt.args?.y ?? h / 2),
          });
        }
      } else {
        const cx = cell.x + w / 2;
        portPoints.push({ x: cx, y: cell.y });
        portPoints.push({ x: cx, y: cell.y + h });
      }
    }
  }

  const edgePaths: EdgePath[] = [];
  const edgeRenderData: {
    id: string;
    pathD: string;
    stroke: string;
    label?: string | undefined;
    labelPos?: { x: number; y: number } | undefined;
  }[] = [];

  for (const cell of diag.cells) {
    if (cell.shape === "edge" && cell.source && cell.target) {
      const srcId = typeof cell.source === "object" && "cell" in cell.source ? cell.source.cell : null;
      const tgtId = typeof cell.target === "object" && "cell" in cell.target ? cell.target.cell : null;
      if (!srcId || !tgtId) continue;

      const srcNode = nodeMap.get(srcId);
      const tgtNode = nodeMap.get(tgtId);
      if (!srcNode || !tgtNode) continue;

      const srcPort = typeof cell.source === "object" && "port" in cell.source ? cell.source.port : undefined;
      const tgtPort = typeof cell.target === "object" && "port" in cell.target ? cell.target.port : undefined;

      const p1 = resolveSpiceNodePort(
        srcNode,
        srcPort,
        (srcNode.x ?? 0) + (srcNode.width ?? 96) / 2,
        (srcNode.y ?? 0) + (srcNode.height ?? 66),
      );
      const p2 = resolveSpiceNodePort(tgtNode, tgtPort, (tgtNode.x ?? 0) + (tgtNode.width ?? 96) / 2, tgtNode.y ?? 0);

      const stroke = cell.data?.["isGround"] ? "#10b981" : "#60a5fa";
      const pts: { x: number; y: number }[] =
        cell.vertices && cell.vertices.length > 0
          ? [p1, ...cell.vertices, p2]
          : [p1, { x: p1.x, y: (p1.y + p2.y) / 2 }, { x: p2.x, y: (p1.y + p2.y) / 2 }, p2];
      const pathD = pts.map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x} ${pt.y}`).join(" ");
      const labelPos = cell.label ? pts[Math.floor(pts.length / 2)] : undefined;

      edgeRenderData.push({
        id: cell.id,
        pathD,
        stroke,
        ...(cell.label ? { label: cell.label, labelPos } : {}),
      });
      edgePaths.push({
        id: cell.id,
        points: pts,
        color: stroke,
        netId: (cell.data?.["net"] as string) ?? undefined,
      });
    }
  }

  // Draw Net Wires Layer
  svg += `  <g id="spice-wires-layer">\n`;
  for (const edge of edgeRenderData) {
    svg += `    <path id="${edge.id}" d="${edge.pathD}" fill="none" stroke="${edge.stroke}" stroke-width="1.8" opacity="0.85" />\n`;
    if (edge.label && edge.labelPos) {
      const badgeW = edge.label.length * 6.5 + 14;
      svg += `    <rect x="${edge.labelPos.x - badgeW / 2}" y="${edge.labelPos.y - 16}" width="${badgeW}" height="16" rx="4" fill="#0f172a" stroke="#334155" stroke-width="1" />\n`;
      svg += `    <text x="${edge.labelPos.x}" y="${edge.labelPos.y - 5}" fill="#e2e8f0" font-size="9.5" text-anchor="middle">${edge.label}</text>\n`;
    }
  }

  // Topological solder dots: only placed where 3+ conductor segments meet (branches/junctions)
  const solderDots = computeSolderDots(edgePaths, { portPoints, cellSize: 20, tolerance: 3 });
  for (const dot of solderDots) {
    svg += `    <circle cx="${dot.x}" cy="${dot.y}" r="3" fill="${dot.color}" />\n`;
  }
  svg += `  </g>\n\n`;

  // Draw Components Layer
  svg += `  <g id="spice-components-layer">\n`;
  for (const cell of diag.cells) {
    if (cell.x !== undefined && cell.y !== undefined) {
      const w = cell.width ?? 96;
      const h = cell.height ?? 66;
      const cx = cell.x + w / 2;
      const cy = cell.y + h / 2;
      const name = (cell.data?.["name"] as string) || cell.label || "";
      const kind = (cell.data?.["kind"] as string) || "R";
      const badge = (cell.data?.["badge"] as string) || "";
      const symbol = (cell.data?.["symbol"] as string) || kind;
      const { color } = getComponentGlyph(kind);

      let glyphSvg = "";
      switch (kind) {
        case "R":
          glyphSvg = markupToSvg(resistorGlyph({ stroke: color }));
          break;
        case "C":
          glyphSvg = markupToSvg(capacitorGlyph({ stroke: color }));
          break;
        case "L":
          glyphSvg = markupToSvg(inductorGlyph({ stroke: color }));
          break;
        case "D":
          glyphSvg = markupToSvg(diodeGlyph({ stroke: color }));
          break;
        case "V":
          glyphSvg = markupToSvg(voltageSourceGlyph({ stroke: color }));
          break;
        case "I":
          glyphSvg = markupToSvg(currentSourceGlyph({ stroke: color }));
          break;
        case "Q":
          glyphSvg = markupToSvg(bjtGlyph({ stroke: color }));
          break;
        case "M":
          glyphSvg = markupToSvg(mosfetGlyph({ stroke: color }));
          break;
        case "GND":
          glyphSvg = markupToSvg(groundGlyph({ stroke: color }));
          break;
        default:
          break;
      }

      svg += `    <g id="${cell.id}" filter="url(#spice-glow)">\n`;
      if (kind === "GND") {
        svg += `      <rect x="${cell.x}" y="${cell.y}" width="${w}" height="${h}" rx="5" fill="#064e3b" stroke="${color}" stroke-width="1.8" />\n`;
        svg += `      <g transform="translate(${cx}, ${cell.y + 4}) scale(0.7)">\n        ${glyphSvg}\n      </g>\n`;
        svg += `      <text x="${cx}" y="${cell.y + h - 5}" fill="#ecfdf5" font-size="9.5" font-weight="700" text-anchor="middle">${name}</text>\n`;
      } else {
        svg += `      <rect x="${cell.x}" y="${cell.y}" width="${w}" height="${h}" rx="5" fill="#111827" stroke="${color}" stroke-width="1.8" />\n`;

        // Badge top left
        svg += `      <rect x="${cell.x + 5}" y="${cell.y + 5}" width="28" height="12" rx="2" fill="${color}" fill-opacity="0.2" />\n`;
        svg += `      <text x="${cell.x + 19}" y="${cell.y + 14}" fill="${color}" font-size="7.5" font-weight="700" text-anchor="middle">${badge}</text>\n`;

        // Name
        svg += `      <text x="${cx}" y="${cell.y + 18}" fill="#f9fafb" font-size="10.5" font-weight="700" text-anchor="middle">${name}</text>\n`;

        // Vector glyph or fallback symbol
        if (glyphSvg) {
          svg += `      <g transform="translate(${cx}, ${cy - 24}) scale(0.65)" transform-origin="0 37.5">\n        ${glyphSvg}\n      </g>\n`;
        } else {
          svg += `      <text x="${cx}" y="${cy + 6}" fill="${color}" font-size="10" font-weight="600" text-anchor="middle">${symbol}</text>\n`;
        }

        // Value below
        const valStr = formatSpiceValue(cell.data?.["value"] as number | undefined, kind);
        if (valStr) {
          svg += `      <text x="${cx}" y="${cell.y + h - 6}" fill="#9ca3af" font-size="8.5" text-anchor="middle">${valStr}</text>\n`;
        }
      }

      // Terminal pin dots
      if (cell.ports?.items && cell.ports.items.length > 0) {
        for (const pt of cell.ports.items) {
          const px = cell.x + (pt.args?.x ?? w / 2);
          const py = cell.y + (pt.args?.y ?? h / 2);
          svg += `      <circle cx="${px}" cy="${py}" r="2.5" fill="${color}" />\n`;
        }
      } else {
        svg += `      <circle cx="${cx}" cy="${cell.y}" r="2.5" fill="${color}" />\n`;
        svg += `      <circle cx="${cx}" cy="${cell.y + h}" r="2.5" fill="${color}" />\n`;
      }
      svg += `    </g>\n`;
    }
  }
  svg += `  </g>\n`;

  svg += `</svg>\n`;
  return svg;
}
