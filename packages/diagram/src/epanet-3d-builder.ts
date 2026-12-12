// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — 3D Isometric Terrain + EPANET Network & HGL Renderer.
 *
 * Renders an interactive 3D terrain mesh from junction elevations (with optional
 * satellite/street basemap tint), 3D distribution pipes, elevated tanks, and
 * vertical Hydraulic Grade Line (HGL) pressure stems.
 */

import { getPressureColor, type EpanetModelLike } from "./epanet-diagram-builder.js";
import {
  computeGeoTileGrid,
  DEFAULT_GEO_MAP_CONFIG,
  inferBounds4326FromCoordinates,
  type GeoMapConfig,
} from "./geo-map-config.js";

export interface Epanet3dRenderOptions {
  theme?: "dark" | "light" | undefined;
  width?: number | undefined;
  height?: number | undefined;
  geoMapConfig?: GeoMapConfig | undefined;
}

export function renderEpanet3dTerrainSvg(model: EpanetModelLike, options?: Epanet3dRenderOptions): string {
  const isDark = (options?.theme ?? "dark") === "dark";
  const width = options?.width ?? 1000;
  const height = options?.height ?? 650;

  const junctions = Array.isArray(model.junctions) ? model.junctions : Array.from(model.junctions.values());
  const reservoirs = Array.isArray(model.reservoirs) ? model.reservoirs : Array.from(model.reservoirs.values());
  const tanks = Array.isArray(model.tanks) ? model.tanks : Array.from(model.tanks.values());
  const pipes = Array.isArray(model.pipes) ? model.pipes : Array.from(model.pipes.values());

  const coordMap = new Map<string, { x: number; y: number }>();
  for (const c of model.coordinates ?? []) {
    coordMap.set(c.nodeId.toLowerCase(), { x: c.x, y: c.y });
  }

  const allNodes = [
    ...reservoirs.map((r, i) => {
      const c = coordMap.get(r.id.toLowerCase());
      return {
        id: r.id,
        x: r.x ?? c?.x ?? -100,
        y: r.y ?? c?.y ?? i * 80,
        elev: r.totalHead,
        pressure: 0,
        kind: "RES",
      };
    }),
    ...tanks.map((t, i) => {
      const c = coordMap.get(t.id.toLowerCase());
      return {
        id: t.id,
        x: t.x ?? c?.x ?? 100,
        y: t.y ?? c?.y ?? i * 80,
        elev: t.elevation,
        pressure: t.initLevel,
        kind: "TANK",
      };
    }),
    ...junctions.map((j, i) => {
      const c = coordMap.get(j.id.toLowerCase());
      return {
        id: j.id,
        x: j.x ?? c?.x ?? (i % 10) * 80,
        y: j.y ?? c?.y ?? Math.floor(i / 10) * 80,
        elev: j.elevation,
        pressure: j.pressure ?? 20,
        kind: "JUNC",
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
    if (n.x < minX) minX = n.x;
    if (n.x > maxX) maxX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.y > maxY) maxY = n.y;
    if (n.elev < minZ) minZ = n.elev;
    if (n.elev > maxZ) maxZ = n.elev;
  }

  const spanX = Math.max(10, maxX - minX);
  const spanY = Math.max(10, maxY - minY);
  const spanZ = Math.max(10, maxZ - minZ);

  // Isometric 3D projection: u = (nx - ny), v = (nx + ny)*0.5 - nz
  const project3D = (x: number, y: number, z: number) => {
    const nx = (x - minX) / spanX - 0.5;
    const ny = (y - minY) / spanY - 0.5;
    const nz = (z - minZ) / spanZ;
    const sx = width * 0.5 + (nx - ny) * (width * 0.38);
    const sy = height * 0.62 - (nx + ny) * (height * 0.22) - nz * (height * 0.28);
    return { sx, sy };
  };

  // Terrain wireframe grid interpolated via IDW from node elevations
  const gridN = allNodes.length > 100 ? 10 : 14;
  const gridPts: Array<Array<{ sx: number; sy: number; z: number }>> = [];
  for (let gx = 0; gx <= gridN; gx++) {
    const row: Array<{ sx: number; sy: number; z: number }> = [];
    for (let gy = 0; gy <= gridN; gy++) {
      const wx = minX + (gx / gridN) * spanX;
      const wy = minY + (gy / gridN) * spanY;
      let wSum = 0;
      let zSum = 0;
      for (const n of allNodes) {
        const d2 = (wx - n.x) * (wx - n.x) + (wy - n.y) * (wy - n.y) + 1e-3;
        const w = 1 / d2;
        wSum += w;
        zSum += w * n.elev;
      }
      const wz = wSum > 0 ? zSum / wSum : minZ;
      const p = project3D(wx, wy, wz);
      row.push({ sx: p.sx, sy: p.sy, z: wz });
    }
    gridPts.push(row);
  }

  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const textCol = isDark ? "#e2e8f0" : "#0f172a";
  const isSatellite = options?.geoMapConfig?.mode !== "offline-vector" && options?.geoMapConfig?.style === "satellite";
  const terrainFill = isSatellite
    ? isDark
      ? "rgba(22,101,52,0.22)"
      : "rgba(34,197,94,0.16)"
    : isDark
      ? "rgba(30,41,59,0.45)"
      : "rgba(203,213,225,0.45)";
  const terrainStroke = isDark ? "rgba(148,163,184,0.22)" : "rgba(100,116,139,0.28)";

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
    { x: number; y: number; elev: number; sx: number; sy: number; hglY: number; pCol: string; kind: string }
  >();
  for (const n of allNodes) {
    const pGround = project3D(n.x, n.y, n.elev);
    const pHgl = project3D(n.x, n.y, n.elev + Math.max(0, n.pressure));
    nodeProj.set(n.id.toLowerCase(), {
      x: n.x,
      y: n.y,
      elev: n.elev,
      sx: pGround.sx,
      sy: pGround.sy,
      hglY: pHgl.sy,
      pCol: getPressureColor(n.pressure),
      kind: n.kind,
    });
  }

  const vertsByLink = new Map<string, Array<{ x: number; y: number }>>();
  for (const v of model.vertices ?? []) {
    const key = v.linkId.toLowerCase();
    let arr = vertsByLink.get(key);
    if (!arr) {
      arr = [];
      vertsByLink.set(key, arr);
    }
    arr.push({ x: v.x, y: v.y });
  }

  const pumpsList = Array.isArray(model.pumps) ? model.pumps : Array.from((model.pumps ?? []).values());
  const valvesList = Array.isArray(model.valves) ? model.valves : Array.from((model.valves ?? []).values());
  const allLinks = [
    ...pipes.map((p) => ({ id: p.id, node1: p.node1, node2: p.node2, color: "#38bdf8", width: 2 })),
    ...pumpsList.map((pu) => ({ id: pu.id, node1: pu.node1, node2: pu.node2, color: "#f59e0b", width: 2.4 })),
    ...valvesList.map((v) => ({ id: v.id, node1: v.node1, node2: v.node2, color: "#a855f7", width: 2.2 })),
  ];

  const svgPipes3d: string[] = [];
  for (const link of allLinks) {
    const a = nodeProj.get(link.node1.toLowerCase());
    const b = nodeProj.get(link.node2.toLowerCase());
    if (!a || !b) continue;
    const verts = vertsByLink.get(link.id.toLowerCase());
    if (verts && verts.length > 0) {
      const totalPts = verts.length + 1;
      const pts: string[] = [`${a.sx.toFixed(1)},${a.sy.toFixed(1)}`];
      for (let i = 0; i < verts.length; i++) {
        const t = (i + 1) / totalPts;
        const vz = a.elev + (b.elev - a.elev) * t;
        const pv = project3D(verts[i]!.x, verts[i]!.y, vz);
        pts.push(`${pv.sx.toFixed(1)},${pv.sy.toFixed(1)}`);
      }
      pts.push(`${b.sx.toFixed(1)},${b.sy.toFixed(1)}`);
      svgPipes3d.push(
        `<polyline points="${pts.join(" ")}" fill="none" stroke="${link.color}" stroke-width="${link.width}" opacity="0.85" stroke-linejoin="round" />`,
      );
    } else {
      svgPipes3d.push(
        `<line x1="${a.sx.toFixed(1)}" y1="${a.sy.toFixed(1)}" x2="${b.sx.toFixed(1)}" y2="${b.sy.toFixed(1)}" stroke="${link.color}" stroke-width="${link.width}" opacity="0.85" />`,
      );
    }
  }

  const svgStems: string[] = [];
  for (const n of allNodes) {
    const pt = nodeProj.get(n.id.toLowerCase())!;
    svgStems.push(
      `<line x1="${pt.sx.toFixed(1)}" y1="${pt.sy.toFixed(1)}" x2="${pt.sx.toFixed(1)}" y2="${pt.hglY.toFixed(1)}" stroke="${pt.pCol}" stroke-width="1.5" stroke-dasharray="2,2" opacity="0.7" />`,
    );
    const r = pt.kind === "JUNC" ? 3.5 : 7;
    svgStems.push(`<circle cx="${pt.sx.toFixed(1)}" cy="${pt.sy.toFixed(1)}" r="${r}" fill="${pt.pCol}" />`);
    svgStems.push(`<circle cx="${pt.sx.toFixed(1)}" cy="${pt.hglY.toFixed(1)}" r="2" fill="#facc15" />`);
  }

  const modeLabel = options?.geoMapConfig?.mode ?? "public-no-key";
  const cfg = options?.geoMapConfig ?? DEFAULT_GEO_MAP_CONFIG;
  let earthTilesGroup = "";
  if (cfg.mode !== "offline-vector") {
    const b4326 = inferBounds4326FromCoordinates(allNodes.map((n) => ({ x: n.x, y: n.y })));
    if (b4326) {
      const tiles = computeGeoTileGrid(b4326, 1, 1, cfg, 0);
      if (tiles.length > 0) {
        // Exact affine mapping from [0..1]x[0..1] (with y=0 north -> ny=1) onto isometric z=minZ ground plane:
        // nx = u - 0.5, ny = (1 - v) - 0.5 = 0.5 - v
        // sx = width*0.5 + (u - 0.5 - (0.5 - v)) * (width*0.38) = (width*0.38)*u + (width*0.38)*v + width*0.12
        // sy = height*0.62 - (u - 0.5 + 0.5 - v) * (height*0.22) = (-height*0.22)*u + (height*0.22)*v + height*0.62
        const a = (width * 0.38).toFixed(2);
        const b = (-height * 0.22).toFixed(2);
        const c = (width * 0.38).toFixed(2);
        const d = (height * 0.22).toFixed(2);
        const e = (width * 0.12).toFixed(2);
        const f = (height * 0.62).toFixed(2);
        const imgs = tiles
          .map(
            (t) =>
              `<image href="${t.url}" x="${t.x.toFixed(4)}" y="${t.y.toFixed(4)}" width="${t.width.toFixed(4)}" height="${t.height.toFixed(4)}" preserveAspectRatio="none" />`,
          )
          .join("");
        earthTilesGroup = `<g id="earth-basemap-3d" opacity="0.55" transform="matrix(${a} ${b} ${c} ${d} ${e} ${f})">${imgs}</g>`;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="100%" style="background:${bg};font-family:system-ui,sans-serif;">
    <text x="20" y="28" fill="${textCol}" font-size="14" font-weight="700">3D Terrain &amp; HGL Elevation View (${modeLabel})</text>
    <text x="20" y="46" fill="#94a3b8" font-size="11">Elevation: ${minZ.toFixed(1)}m – ${maxZ.toFixed(1)}m · Yellow dots = Hydraulic Grade Line (HGL)</text>
    ${earthTilesGroup}
    <g id="terrain-3d">${svgTerrain.join("\n")}</g>
    <g id="pipes-3d">${svgPipes3d.join("\n")}</g>
    <g id="hgl-stems">${svgStems.join("\n")}</g>
  </svg>`;
}
