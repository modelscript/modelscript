// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 2D Multi-Layer Diagram Builder for `@modelscript/gdsii`.
 *
 * Projects a GDSII library onto `@modelscript/diagram`'s native canvas model:
 * - Primary optical die-shot image node (photorealistic PNG raster embedded via data URL)
 * - Right-hand CMOS / PDK layer-stack legend cards sorted top-to-bottom
 * - Bottom cell-hierarchy graph (`SREF` / `AREF` instantiations) when multiple structures exist
 */

import { inferTopStructure } from "../cad/index.js";
import { parseGdsii } from "../parser/index.js";
import { gdsiiToDieShotDataUrl, renderGdsiiDieShot, resolveOpticalLayerMaterial } from "../render/die-shot.js";
import { rgbaToPngDataUrl } from "../render/png.js";
import type { GdsiiLibrary } from "../types.js";

export interface GdsiiDiagramOptions {
  /** Top structure name to render. Defaults to inferred root structure. */
  topStructure?: string | undefined;
  /** Resolution of the embedded die-shot raster (default: 768). */
  dieImageSize?: number | undefined;
  /** Rendering style for the die-shot node (default: "optical-microscope"). */
  style?: "optical-microscope" | "iridescent" | "darkfield" | "sem" | "vintage-nmos" | undefined;
}

export interface GdsiiDiagramNode {
  id: string;
  shape?: string | undefined;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex?: number | undefined;
  label?: string | undefined;
  markup?: unknown;
  attrs?: Record<string, unknown> | undefined;
  data?: Record<string, unknown> | undefined;
}

export interface GdsiiDiagramEdge {
  id: string;
  source: string;
  target: string;
  label?: string | undefined;
  attrs?: Record<string, unknown> | undefined;
}

export interface GdsiiDiagramData {
  nodes: GdsiiDiagramNode[];
  edges: GdsiiDiagramEdge[];
  metadata?: Record<string, unknown> | undefined;
}

function rgbToHex(rgb: readonly [number, number, number]): string {
  const toHex = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

/**
 * Builds a `@modelscript/diagram`-compatible 2D multi-layer die-shot + layer-stack +
 * cell-hierarchy diagram for a GDSII library (text, binary, or parsed AST).
 */
export function buildGdsiiDiagramData(
  input: string | Uint8Array | GdsiiLibrary,
  options?: GdsiiDiagramOptions,
): GdsiiDiagramData {
  const library = typeof input === "string" || input instanceof Uint8Array ? parseGdsii(input) : input;
  const topStructure = options?.topStructure ?? inferTopStructure(library) ?? library.name ?? "TOP";
  const imgSize = Math.max(128, Math.min(1024, options?.dieImageSize ?? 768));

  const rendered = renderGdsiiDieShot(library, {
    topStructure,
    width: imgSize,
    height: imgSize,
    style: options?.style ?? "optical-microscope",
  });
  const dataUrl =
    rendered.rgba.length > 0
      ? rgbaToPngDataUrl(rendered.rgba, rendered.width, rendered.height)
      : gdsiiToDieShotDataUrl(library, { topStructure, width: imgSize, height: imgSize });

  const bboxLabel = rendered.bboxUm
    ? `${rendered.bboxUm.width.toFixed(1)} × ${rendered.bboxUm.height.toFixed(1)} μm`
    : "Empty layout";

  const nodes: GdsiiDiagramNode[] = [
    {
      id: "gdsii_die_shot",
      x: 40,
      y: 40,
      width: 640,
      height: 640,
      zIndex: 1,
      markup: {
        tagName: "svg",
        attrs: { width: 640, height: 640, viewBox: "0 0 640 640" },
        children: [
          {
            tagName: "rect",
            attrs: {
              x: 0,
              y: 0,
              width: 640,
              height: 640,
              rx: 10,
              ry: 10,
              fill: "#0b1120",
              stroke: "#334155",
              "stroke-width": 1.5,
            },
          },
          {
            tagName: "text",
            textContent: `${topStructure}  •  ${bboxLabel}  •  ${rendered.polygonCount.toLocaleString()} polygons`,
            attrs: {
              x: 16,
              y: 26,
              fill: "#e2e8f0",
              "font-size": 13,
              "font-weight": 600,
              "font-family": "Inter, system-ui, sans-serif",
            },
          },
          {
            tagName: "image",
            attrs: {
              href: dataUrl,
              x: 12,
              y: 40,
              width: 616,
              height: 588,
              preserveAspectRatio: "xMidYMid meet",
            },
          },
        ],
      },
      data: {
        kind: "gdsii-die-shot",
        topStructure,
        polygonCount: rendered.polygonCount,
        bboxUm: rendered.bboxUm,
      },
    },
  ];

  // Layer stack legend cards sorted top-to-bottom (highest Z first)
  const layerMaterials = rendered.layersRendered
    .map((layer) => resolveOpticalLayerMaterial(layer))
    .sort((a, b) => b.zMinUm - a.zMinUm || b.layer - a.layer);

  const maxLegend = Math.min(layerMaterials.length, 16);
  for (let i = 0; i < maxLegend; i++) {
    const mat = layerMaterials[i]!;
    const hex = rgbToHex(mat.baseRgb);
    const y = 40 + i * 52;
    nodes.push({
      id: `gdsii_layer_${mat.layer}`,
      x: 716,
      y,
      width: 248,
      height: 44,
      zIndex: 2,
      markup: {
        tagName: "svg",
        attrs: { width: 248, height: 44, viewBox: "0 0 248 44" },
        children: [
          {
            tagName: "rect",
            attrs: {
              x: 0,
              y: 0,
              width: 248,
              height: 44,
              rx: 6,
              ry: 6,
              fill: "#0f172a",
              stroke: "#334155",
              "stroke-width": 1,
            },
          },
          {
            tagName: "rect",
            attrs: {
              x: 10,
              y: 10,
              width: 24,
              height: 24,
              rx: 4,
              ry: 4,
              fill: hex,
              stroke: "#e2e8f0",
              "stroke-width": 0.75,
            },
          },
          {
            tagName: "text",
            textContent: `L${mat.layer}  ${mat.name}`,
            attrs: {
              x: 44,
              y: 19,
              fill: "#f1f5f9",
              "font-size": 12,
              "font-weight": 600,
              "font-family": "Inter, system-ui, sans-serif",
            },
          },
          {
            tagName: "text",
            textContent: `z: ${mat.zMinUm.toFixed(2)}–${(mat.zMinUm + mat.thicknessUm).toFixed(2)} μm`,
            attrs: {
              x: 44,
              y: 34,
              fill: "#94a3b8",
              "font-size": 10.5,
              "font-family": "Inter, system-ui, sans-serif",
            },
          },
        ],
      },
      data: {
        kind: "gdsii-layer",
        layer: mat.layer,
        name: mat.name,
        zMinUm: mat.zMinUm,
        thicknessUm: mat.thicknessUm,
      },
    });
  }

  // Cell hierarchy nodes & edges when library defines multiple structures
  const edges: GdsiiDiagramEdge[] = [];
  if (library.structures.length > 1) {
    const maxStructs = Math.min(library.structures.length, 24);
    for (let i = 0; i < maxStructs; i++) {
      const s = library.structures[i]!;
      const col = i % 4;
      const row = Math.floor(i / 4);
      const sx = 40 + col * 165;
      const sy = 716 + row * 78;
      const isTop = s.name === topStructure;
      nodes.push({
        id: `gdsii_struct_${s.name}`,
        x: sx,
        y: sy,
        width: 150,
        height: 54,
        zIndex: 2,
        markup: {
          tagName: "svg",
          attrs: { width: 150, height: 54, viewBox: "0 0 150 54" },
          children: [
            {
              tagName: "rect",
              attrs: {
                x: 0,
                y: 0,
                width: 150,
                height: 54,
                rx: 6,
                ry: 6,
                fill: isTop ? "#172554" : "#0f172a",
                stroke: isTop ? "#60a5fa" : "#475569",
                "stroke-width": isTop ? 1.5 : 1,
              },
            },
            {
              tagName: "text",
              textContent: s.name.length > 18 ? `${s.name.slice(0, 16)}…` : s.name,
              attrs: {
                x: 10,
                y: 23,
                fill: "#f8fafc",
                "font-size": 11.5,
                "font-weight": 600,
                "font-family": "Inter, system-ui, sans-serif",
              },
            },
            {
              tagName: "text",
              textContent: `${s.elements.length} elements`,
              attrs: {
                x: 10,
                y: 40,
                fill: "#94a3b8",
                "font-size": 10,
                "font-family": "Inter, system-ui, sans-serif",
              },
            },
          ],
        },
        data: { kind: "gdsii-structure", structure: s.name },
      });
    }

    const shownNames = new Set(library.structures.slice(0, maxStructs).map((s) => s.name));
    let edgeIdx = 0;
    for (let i = 0; i < maxStructs; i++) {
      const s = library.structures[i]!;
      const counts = new Map<string, number>();
      for (const el of s.elements) {
        if (el.kind === "sref" && shownNames.has(el.sname)) {
          counts.set(el.sname, (counts.get(el.sname) ?? 0) + 1);
        } else if (el.kind === "aref" && shownNames.has(el.sname)) {
          counts.set(el.sname, (counts.get(el.sname) ?? 0) + el.columns * el.rows);
        }
      }
      for (const [target, count] of counts) {
        edges.push({
          id: `gdsii_ref_${edgeIdx++}`,
          source: `gdsii_struct_${s.name}`,
          target: `gdsii_struct_${target}`,
          label: `${count}×`,
        });
      }
    }
  }

  return {
    nodes,
    edges,
    metadata: {
      readOnly: true,
      dialect: "gdsii",
      topStructure,
      layerCount: rendered.layersRendered.length,
      polygonCount: rendered.polygonCount,
      bboxUm: rendered.bboxUm,
    },
  };
}
