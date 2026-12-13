// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — 3D Isometric Terrain + SWMM Stormwater Network & HGL Renderer.
 *
 * Renders an interactive 3D terrain mesh from node rim elevations (with optional
 * satellite/street basemap tint), subsurface manhole shafts, storage basins,
 * 3D conduits/weirs/orifices/pumps, and vertical Hydraulic Grade Line (HGL) depth stems.
 */

import type { GeoMapConfig } from "./geo-map-config.js";
import { getCapacityColor, type SwmmModelLike } from "./swmm-diagram-builder.js";

export interface Swmm3dNodeLike {
  id: string;
  elevation: number;
  maxDepth: number;
  depth?: number | undefined;
  overflow?: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  kind: "JUNC" | "STOR" | "OUT";
}

export interface Swmm3dLinkLike {
  id: string;
  inletNode: string;
  outletNode: string;
  capacityFraction?: number | undefined;
  kind: "CONDUIT" | "WEIR" | "ORIFICE" | "PUMP";
}

export interface Swmm3dModelLike extends SwmmModelLike {
  storage?: Map<string, { id: string; elevation: number; maxDepth: number; x?: number; y?: number }> | undefined;
  weirs?: Map<string, { id: string; inletNode: string; outletNode: string }> | undefined;
  orifices?: Map<string, { id: string; inletNode: string; outletNode: string }> | undefined;
  pumps?: Map<string, { id: string; inletNode: string; outletNode: string }> | undefined;
  coordinates?:
    Map<string, { nodeId: string; x: number; y: number }> | Array<{ nodeId: string; x: number; y: number }> | undefined;
  nodeDepths?: Record<string, number> | undefined;
  conduitCapacities?: Record<string, number> | undefined;
}

export interface Swmm3dRenderOptions {
  theme?: "dark" | "light" | undefined;
  width?: number | undefined;
  height?: number | undefined;
  geoMapConfig?: GeoMapConfig | undefined;
}

export function renderSwmm3dTerrainSvg(model: Swmm3dModelLike, options?: Swmm3dRenderOptions): string {
  const isDark = (options?.theme ?? "dark") === "dark";
  const width = options?.width ?? 1000;
  const height = options?.height ?? 650;

  const junctions = Array.isArray(model.junctions) ? model.junctions : Array.from(model.junctions.values());
  const outfalls = Array.isArray(model.outfalls) ? model.outfalls : Array.from(model.outfalls.values());
  const storages = model.storage ? Array.from(model.storage.values()) : [];
  const conduits = Array.isArray(model.conduits) ? model.conduits : Array.from(model.conduits.values());

  const coordMap = new Map<string, { x: number; y: number }>();
  if (model.coordinates) {
    const entries = Array.isArray(model.coordinates) ? model.coordinates : Array.from(model.coordinates.values());
    for (const c of entries) {
      coordMap.set(c.nodeId.toLowerCase(), { x: c.x, y: c.y });
    }
  }

  const allNodes: Swmm3dNodeLike[] = [
    ...junctions.map((j, i) => {
      const c = coordMap.get(j.id.toLowerCase());
      return {
        id: j.id,
        x: j.x ?? c?.x ?? (i % 6) * 120,
        y: j.y ?? c?.y ?? Math.floor(i / 6) * 120,
        elevation: j.elevation,
        maxDepth: j.maxDepth > 0 ? j.maxDepth : 2.5,
        depth: model.nodeDepths?.[j.id] ?? j.initDepth ?? 0.3,
        kind: "JUNC" as const,
      };
    }),
    ...storages.map((s, i) => {
      const c = coordMap.get(s.id.toLowerCase());
      return {
        id: s.id,
        x: s.x ?? c?.x ?? 240 + i * 120,
        y: s.y ?? c?.y ?? 140,
        elevation: s.elevation,
        maxDepth: s.maxDepth > 0 ? s.maxDepth : 3.5,
        depth: model.nodeDepths?.[s.id] ?? 0.5,
        kind: "STOR" as const,
      };
    }),
    ...outfalls.map((o, i) => {
      const c = coordMap.get(o.id.toLowerCase());
      return {
        id: o.id,
        x: o.x ?? c?.x ?? 500 + i * 100,
        y: o.y ?? c?.y ?? 260,
        elevation: o.elevation,
        maxDepth: 2.0,
        depth: model.nodeDepths?.[o.id] ?? o.stage ?? 0.2,
        kind: "OUT" as const,
      };
    }),
  ];

  if (allNodes.length === 0) return "";

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;

  for (const n of allNodes) {
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    const rim = n.elevation + n.maxDepth;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (n.elevation < minZ) minZ = n.elevation;
    if (rim > maxZ) maxZ = rim;
  }

  const spanX = Math.max(10, maxX - minX);
  const spanY = Math.max(10, maxY - minY);
  const spanZ = Math.max(5, maxZ - minZ);

  const project3D = (x: number, y: number, z: number) => {
    const nx = (x - minX) / spanX - 0.5;
    const ny = (y - minY) / spanY - 0.5;
    const nz = (z - minZ) / spanZ;
    const sx = width * 0.5 + (nx - ny) * (width * 0.38);
    const sy = height * 0.65 - (nx + ny) * (height * 0.22) - nz * (height * 0.28);
    return { sx, sy };
  };

  // Ground surface DEM mesh interpolated from node rim elevations
  const gridN = allNodes.length > 80 ? 10 : 14;
  const gridPts: Array<Array<{ sx: number; sy: number }>> = [];
  for (let gx = 0; gx <= gridN; gx++) {
    const row: Array<{ sx: number; sy: number }> = [];
    for (let gy = 0; gy <= gridN; gy++) {
      const wx = minX + (gx / gridN) * spanX;
      const wy = minY + (gy / gridN) * spanY;
      let wSum = 0;
      let zSum = 0;
      for (const n of allNodes) {
        const dx = wx - (n.x ?? 0);
        const dy = wy - (n.y ?? 0);
        const w = 1 / (dx * dx + dy * dy + 1e-3);
        wSum += w;
        zSum += w * (n.elevation + n.maxDepth);
      }
      const wz = wSum > 0 ? zSum / wSum : minZ;
      row.push(project3D(wx, wy, wz));
    }
    gridPts.push(row);
  }

  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const textCol = isDark ? "#e2e8f0" : "#0f172a";
  const isSatellite = options?.geoMapConfig?.mode !== "offline-vector" && options?.geoMapConfig?.style === "satellite";
  const terrainFill = isSatellite
    ? isDark
      ? "rgba(22,101,52,0.18)"
      : "rgba(34,197,94,0.14)"
    : isDark
      ? "rgba(30,41,59,0.35)"
      : "rgba(203,213,225,0.38)";
  const terrainStroke = isDark ? "rgba(148,163,184,0.20)" : "rgba(100,116,139,0.25)";

  const svgTerrain: string[] = [];
  for (let gx = 0; gx < gridN; gx++) {
    for (let gy = 0; gy < gridN; gy++) {
      const p00 = gridPts[gx]![gy]!;
      const p10 = gridPts[gx + 1]![gy]!;
      const p11 = gridPts[gx + 1]![gy + 1]!;
      const p01 = gridPts[gx]![gy + 1]!;
      svgTerrain.push(
        `<polygon points="${p00.sx.toFixed(1)},${p00.sy.toFixed(1)} ${p10.sx.toFixed(1)},${p10.sy.toFixed(1)} ${p11.sx.toFixed(1)},${p11.sy.toFixed(1)} ${p01.sx.toFixed(1)},${p01.sy.toFixed(1)}" fill="${terrainFill}" stroke="${terrainStroke}" stroke-width="0.7" />`,
      );
    }
  }

  const nodeProj = new Map<
    string,
    {
      sx: number;
      sy: number;
      rimY: number;
      hglY: number;
      isFlooded: boolean;
      kind: Swmm3dNodeLike["kind"];
      id: string;
    }
  >();

  for (const n of allNodes) {
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    const pInv = project3D(x, y, n.elevation);
    const pRim = project3D(x, y, n.elevation + n.maxDepth);
    const d = n.depth ?? 0;
    const pHgl = project3D(x, y, n.elevation + d);
    nodeProj.set(n.id.toLowerCase(), {
      sx: pInv.sx,
      sy: pInv.sy,
      rimY: pRim.sy,
      hglY: pHgl.sy,
      isFlooded: d > n.maxDepth,
      kind: n.kind,
      id: n.id,
    });
  }

  const allLinks: Swmm3dLinkLike[] = [
    ...conduits.map((c) => ({
      id: c.id,
      inletNode: c.inletNode ?? c.fromNode ?? "",
      outletNode: c.outletNode ?? c.toNode ?? "",
      capacityFraction: model.conduitCapacities?.[c.id] ?? c.capacityFraction,
      kind: "CONDUIT" as const,
    })),
    ...(model.weirs ? Array.from(model.weirs.values()).map((w) => ({ ...w, kind: "WEIR" as const })) : []),
    ...(model.orifices ? Array.from(model.orifices.values()).map((o) => ({ ...o, kind: "ORIFICE" as const })) : []),
    ...(model.pumps ? Array.from(model.pumps.values()).map((p) => ({ ...p, kind: "PUMP" as const })) : []),
  ];

  const svgLinks: string[] = [];
  for (const link of allLinks) {
    const a = nodeProj.get(link.inletNode.toLowerCase());
    const b = nodeProj.get(link.outletNode.toLowerCase());
    if (!a || !b) continue;
    const color =
      link.kind === "WEIR"
        ? "#f59e0b"
        : link.kind === "ORIFICE"
          ? "#a855f7"
          : link.kind === "PUMP"
            ? "#ec4899"
            : getCapacityColor(link.capacityFraction);
    const sw = link.kind === "CONDUIT" ? 2.6 : 2.0;
    svgLinks.push(
      `<line x1="${a.sx.toFixed(1)}" y1="${a.sy.toFixed(1)}" x2="${b.sx.toFixed(1)}" y2="${b.sy.toFixed(1)}" stroke="${color}" stroke-width="${sw}" opacity="0.9" />`,
    );
  }

  const svgNodes: string[] = [];
  for (const [, np] of nodeProj) {
    // Manhole shaft from invert to rim
    svgNodes.push(
      `<line x1="${np.sx.toFixed(1)}" y1="${np.sy.toFixed(1)}" x2="${np.sx.toFixed(1)}" y2="${np.rimY.toFixed(1)}" stroke="${isDark ? "#64748b" : "#94a3b8"}" stroke-width="1.4" stroke-dasharray="2,2" />`,
    );
    // HGL water column
    const hglCol = np.isFlooded ? "#ef4444" : "#38bdf8";
    svgNodes.push(
      `<line x1="${(np.sx + 2).toFixed(1)}" y1="${np.sy.toFixed(1)}" x2="${(np.sx + 2).toFixed(1)}" y2="${np.hglY.toFixed(1)}" stroke="${hglCol}" stroke-width="3" opacity="0.85" />`,
    );
    if (np.kind === "STOR") {
      svgNodes.push(
        `<rect x="${(np.sx - 7).toFixed(1)}" y="${(np.sy - 5).toFixed(1)}" width="14" height="10" rx="2" fill="#0ea5e9" stroke="#ffffff" stroke-width="1.2" />`,
      );
    } else if (np.kind === "OUT") {
      svgNodes.push(
        `<polygon points="${np.sx.toFixed(1)},${(np.sy - 6).toFixed(1)} ${(np.sx + 6).toFixed(1)},${(np.sy + 5).toFixed(1)} ${(np.sx - 6).toFixed(1)},${(np.sy + 5).toFixed(1)}" fill="#10b981" stroke="#ffffff" stroke-width="1.2" />`,
      );
    } else {
      svgNodes.push(
        `<circle cx="${np.sx.toFixed(1)}" cy="${np.sy.toFixed(1)}" r="4" fill="${np.isFlooded ? "#ef4444" : "#38bdf8"}" stroke="#ffffff" stroke-width="1" />`,
      );
    }
    svgNodes.push(
      `<text x="${(np.sx + 7).toFixed(1)}" y="${(np.rimY - 3).toFixed(1)}" fill="${textCol}" font-size="9.5" font-family="ui-monospace,monospace">${np.id}</text>`,
    );
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="100%" style="background:${bg};display:block;">
  <text x="18" y="26" fill="${textCol}" font-size="13" font-weight="600" font-family="system-ui,sans-serif">${model.title || "SWMM 3D Terrain & Subsurface Drainage Network"}</text>
  <g id="swmm-3d-terrain">${svgTerrain.join("\n")}</g>
  <g id="swmm-3d-links">${svgLinks.join("\n")}</g>
  <g id="swmm-3d-nodes">${svgNodes.join("\n")}</g>
</svg>`;
}
