// SPDX-License-Identifier: AGPL-3.0-or-later

import { edifToDigitalIr } from "../ir/extract-edif.js";
import { verilogToDigitalIr } from "../ir/extract-verilog.js";
import { vhdlToDigitalIr } from "../ir/extract-vhdl.js";
import type { DigitalCell, DigitalCellKind, DigitalDesign, DigitalModule, DigitalPort } from "../ir/types.js";

export interface SchematicDiagramOptions {
  /** Module name to render (defaults to `design.topModule`). */
  moduleName?: string | undefined;
  /** Optional list of critical-path net or cell IDs to highlight in crimson. */
  criticalPathIds?: readonly string[] | undefined;
}

export interface EdaDiagramNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex?: number | undefined;
  label?: string | undefined;
  ports?: {
    items: Array<{
      id: string;
      group: "in" | "out";
      args: { x: number; y: number };
    }>;
  };
  markup?: unknown;
  data?: Record<string, unknown> | undefined;
}

export interface EdaDiagramEdge {
  id: string;
  source: { cell: string; port?: string | undefined } | string;
  target: { cell: string; port?: string | undefined } | string;
  label?: string | undefined;
  attrs?: Record<string, unknown> | undefined;
}

export interface EdaDiagramData {
  nodes: EdaDiagramNode[];
  edges: EdaDiagramEdge[];
  metadata?: Record<string, unknown> | undefined;
}

function escapeXml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function cellColors(kind: DigitalCellKind, isCritical: boolean): { fill: string; stroke: string; badge: string } {
  if (isCritical) return { fill: "#2a1215", stroke: "#ef4444", badge: "#fca5a5" };
  switch (kind) {
    case "dff":
      return { fill: "#172554", stroke: "#60a5fa", badge: "#93c5fd" };
    case "mux":
      return { fill: "#2e1065", stroke: "#a855f7", badge: "#d8b4fe" };
    case "alu":
      return { fill: "#0f291e", stroke: "#10b981", badge: "#6ee7b7" };
    case "submodule":
      return { fill: "#1e1b4b", stroke: "#818cf8", badge: "#c7d2fe" };
    case "passive":
      return { fill: "#27272a", stroke: "#f59e0b", badge: "#fcd34d" };
    case "process":
      return { fill: "#0c2438", stroke: "#38bdf8", badge: "#bae6fd" };
    default:
      return { fill: "#0f172a", stroke: "#64748b", badge: "#cbd5e1" };
  }
}

function buildCellNode(cell: DigitalCell, x: number, y: number, isCritical: boolean): EdaDiagramNode {
  const pinRows = Math.max(cell.inputs.length, cell.outputs.length, 1);
  const width = cell.kind === "submodule" ? 190 : 164;
  const height = Math.max(58, 28 + pinRows * 16);
  const { fill, stroke, badge } = cellColors(cell.kind, isCritical);
  const titleText = cell.name.length > 20 ? `${cell.name.slice(0, 18)}…` : cell.name;
  const kindBadge = cell.moduleType ? cell.moduleType.toUpperCase() : cell.kind.toUpperCase();

  const portItems: Array<{ id: string; group: "in" | "out"; args: { x: number; y: number } }> = [];
  const pinChildren: unknown[] = [];

  cell.inputs.forEach((p, idx) => {
    const py = 28 + idx * 15;
    portItems.push({ id: `in_${p.pin}`, group: "in", args: { x: 0, y: py } });
    pinChildren.push(
      { tagName: "circle", attrs: { cx: 0, cy: py, r: 3.5, fill: "#38bdf8", stroke: "#0f172a", "stroke-width": 1 } },
      {
        tagName: "text",
        textContent: escapeXml(p.pin.slice(0, 8)),
        attrs: { x: 8, y: py + 3.5, fill: "#94a3b8", "font-size": 9.5, "font-family": "monospace" },
      },
    );
  });

  cell.outputs.forEach((p, idx) => {
    const py = 28 + idx * 15;
    portItems.push({ id: `out_${p.pin}`, group: "out", args: { x: width, y: py } });
    pinChildren.push(
      {
        tagName: "circle",
        attrs: { cx: width, cy: py, r: 3.5, fill: "#34d399", stroke: "#0f172a", "stroke-width": 1 },
      },
      {
        tagName: "text",
        textContent: escapeXml(p.pin.slice(0, 8)),
        attrs: {
          x: width - 8,
          y: py + 3.5,
          "text-anchor": "end",
          fill: "#94a3b8",
          "font-size": 9.5,
          "font-family": "monospace",
        },
      },
    );
  });

  // Clock triangle glyph for DFF cells
  const dffGlyph =
    cell.kind === "dff"
      ? [
          {
            tagName: "polygon",
            attrs: {
              points: `0,${height - 14} 9,${height - 9} 0,${height - 4}`,
              fill: "none",
              stroke: "#60a5fa",
              "stroke-width": 1.2,
            },
          },
        ]
      : [];

  return {
    id: cell.id,
    x,
    y,
    width,
    height,
    zIndex: 2,
    ports: { items: portItems },
    markup: {
      tagName: "svg",
      attrs: { width, height, viewBox: `0 0 ${width} ${height}` },
      children: [
        {
          tagName: "rect",
          attrs: {
            x: 0,
            y: 0,
            width,
            height,
            rx: cell.kind === "submodule" ? 4 : 7,
            ry: cell.kind === "submodule" ? 4 : 7,
            fill,
            stroke,
            "stroke-width": cell.kind === "submodule" ? 2 : 1.4,
          },
        },
        {
          tagName: "text",
          textContent: escapeXml(titleText),
          attrs: {
            x: 10,
            y: 16,
            fill: "#f8fafc",
            "font-size": 11.5,
            "font-weight": 600,
            "font-family": "Inter, system-ui, sans-serif",
          },
        },
        {
          tagName: "text",
          textContent: escapeXml(kindBadge.slice(0, 12)),
          attrs: {
            x: width - 8,
            y: 15,
            "text-anchor": "end",
            fill: badge,
            "font-size": 9,
            "font-weight": 700,
            "font-family": "monospace",
          },
        },
        ...dffGlyph,
        ...pinChildren,
      ],
    },
    data: {
      kind: "eda-cell",
      cellKind: cell.kind,
      moduleType: cell.moduleType,
      sourceSpan: cell.span,
      drillDownTarget: cell.kind === "submodule" ? cell.moduleType : undefined,
    },
  };
}

function buildPortNode(port: DigitalPort, x: number, y: number): EdaDiagramNode {
  const width = 128;
  const height = 34;
  const isIn = port.direction === "input";
  const busLabel = port.width > 1 ? `[${port.width - 1}:0]` : "";
  const label = `${port.name}${busLabel}`;

  return {
    id: `port_${port.direction}_${port.name}`,
    x,
    y,
    width,
    height,
    zIndex: 2,
    ports: {
      items: [
        {
          id: isIn ? "out" : "in",
          group: isIn ? "out" : "in",
          args: { x: isIn ? width : 0, y: height / 2 },
        },
      ],
    },
    markup: {
      tagName: "svg",
      attrs: { width, height, viewBox: `0 0 ${width} ${height}` },
      children: [
        {
          tagName: "polygon",
          attrs: {
            points: isIn
              ? `0,2 ${width - 12},2 ${width},${height / 2} ${width - 12},${height - 2} 0,${height - 2}`
              : `12,2 ${width},2 ${width},${height - 2} 12,${height - 2} 0,${height / 2}`,
            fill: isIn ? "#0f293a" : "#1f1b38",
            stroke: isIn ? "#38bdf8" : "#a855f7",
            "stroke-width": 1.3,
          },
        },
        {
          tagName: "text",
          textContent: escapeXml(label.slice(0, 16)),
          attrs: {
            x: isIn ? 10 : 18,
            y: 21,
            fill: "#f1f5f9",
            "font-size": 11,
            "font-weight": 600,
            "font-family": "monospace",
          },
        },
      ],
    },
    data: {
      kind: "eda-port",
      direction: port.direction,
      width: port.width,
      sourceSpan: port.span,
    },
  };
}

function computeCellLayers(mod: DigitalModule): Map<string, number> {
  const driverByNet = new Map<string, string>();
  for (const c of mod.cells) {
    for (const out of c.outputs) {
      driverByNet.set(out.net, c.id);
    }
  }

  const levelCache = new Map<string, number>();
  const visiting = new Set<string>();
  const cellMap = new Map(mod.cells.map((c) => [c.id, c]));

  const getLevel = (id: string): number => {
    const cached = levelCache.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const c = cellMap.get(id);
    let lvl = 1;
    if (c) {
      for (const inp of c.inputs) {
        const drv = driverByNet.get(inp.net);
        if (drv && drv !== id) {
          lvl = Math.max(lvl, getLevel(drv) + 1);
        }
      }
    }
    visiting.delete(id);
    levelCache.set(id, lvl);
    return lvl;
  };

  for (const c of mod.cells) getLevel(c.id);
  return levelCache;
}

/**
 * Projects a Unified Digital IR design into a 2D RTL/Gate Schematic `@modelscript/diagram` payload.
 */
export function buildSchematicDiagramData(design: DigitalDesign, options?: SchematicDiagramOptions): EdaDiagramData {
  const mod =
    (options?.moduleName ? design.modules.find((m) => m.name === options.moduleName) : undefined) ??
    design.modules.find((m) => m.name === design.topModule) ??
    design.modules[0];

  if (!mod) {
    return { nodes: [], edges: [], metadata: { readOnly: true, dialect: design.sourceLanguage, view: "schematic" } };
  }

  const criticalSet = new Set(options?.criticalPathIds ?? []);
  const nodes: EdaDiagramNode[] = [];
  const edges: EdaDiagramEdge[] = [];

  const inputs = mod.ports.filter((p) => p.direction === "input");
  const outputs = mod.ports.filter((p) => p.direction !== "input");

  inputs.forEach((p, idx) => {
    nodes.push(buildPortNode(p, 40, 50 + idx * 54));
  });

  const cellLayers = computeCellLayers(mod);
  const cellsByLayer = new Map<number, DigitalCell[]>();
  let maxLayer = 1;
  for (const c of mod.cells) {
    const lvl = cellLayers.get(c.id) ?? 1;
    if (lvl > maxLayer) maxLayer = lvl;
    const arr = cellsByLayer.get(lvl) ?? [];
    arr.push(c);
    cellsByLayer.set(lvl, arr);
  }

  const colSpacing = 240;
  for (let lvl = 1; lvl <= maxLayer; lvl++) {
    const colCells = cellsByLayer.get(lvl) ?? [];
    let yCursor = 50;
    for (const c of colCells) {
      const node = buildCellNode(c, 40 + lvl * colSpacing, yCursor, criticalSet.has(c.id));
      nodes.push(node);
      yCursor += node.height + 28;
    }
  }

  const outX = 40 + (maxLayer + 1) * colSpacing;
  outputs.forEach((p, idx) => {
    nodes.push(buildPortNode(p, outX, 50 + idx * 54));
  });

  // Build net-level connectivity edges
  const netSources = new Map<string, Array<{ cell: string; port?: string | undefined }>>();
  for (const p of inputs) {
    netSources.set(p.name, [{ cell: `port_${p.direction}_${p.name}`, port: "out" }]);
  }
  for (const c of mod.cells) {
    for (const out of c.outputs) {
      const list = netSources.get(out.net) ?? [];
      list.push({ cell: c.id, port: `out_${out.pin}` });
      netSources.set(out.net, list);
    }
  }

  const netWidth = new Map<string, number>();
  for (const p of mod.ports) netWidth.set(p.name, p.width);
  for (const n of mod.nets) netWidth.set(n.name, n.width);

  let edgeIdx = 0;
  const connectTarget = (net: string, tgtCell: string, tgtPort: string) => {
    const srcs = netSources.get(net);
    if (!srcs || srcs.length === 0) return;
    const src = srcs[0]!;
    if (src.cell === tgtCell) return;
    const w = netWidth.get(net) ?? 1;
    const isCrit = criticalSet.has(net) || criticalSet.has(tgtCell);
    edges.push({
      id: `eda_edge_${edgeIdx++}`,
      source: src,
      target: { cell: tgtCell, port: tgtPort },
      label: w > 1 ? `${net}[${w - 1}:0]` : net,
      attrs: isCrit ? { line: { stroke: "#ef4444", strokeWidth: 2.2 } } : undefined,
    });
  };

  for (const c of mod.cells) {
    for (const inp of c.inputs) {
      connectTarget(inp.net, c.id, `in_${inp.pin}`);
    }
  }
  for (const p of outputs) {
    connectTarget(p.name, `port_${p.direction}_${p.name}`, "in");
  }

  return {
    nodes,
    edges,
    metadata: {
      readOnly: true,
      dialect: design.sourceLanguage,
      view: "schematic",
      moduleName: mod.name,
      portCount: mod.ports.length,
      cellCount: mod.cells.length,
      fsmCount: mod.fsms.length,
    },
  };
}

export function buildEdaSchematicFromSource(
  source: string,
  dialect: "verilog" | "vhdl" | "edif",
  options?: SchematicDiagramOptions,
): EdaDiagramData {
  const design =
    dialect === "verilog"
      ? verilogToDigitalIr(source)
      : dialect === "vhdl"
        ? vhdlToDigitalIr(source)
        : edifToDigitalIr(source);
  return buildSchematicDiagramData(design, options);
}
