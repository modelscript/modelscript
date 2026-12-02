// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Headless Multi-View Orthographic SVG Renderer & Mesh Quality Analyzer.
 *
 * Pure-TypeScript software renderer that projects a {@link ManifoldSurfaceMesh} into
 * canonical engineering views (isometric, front, back, left, right, top) with Lambertian
 * flat shading, painter's-algorithm depth sorting, and AABB dimension callouts.
 * Designed for headless MCP/agent visual self-critique loops without any browser or DOM dependency.
 */

import type { ManifoldSurfaceMesh } from "./manifold-worker.js";

export type OrthographicViewName = "iso" | "front" | "back" | "left" | "right" | "top";

export interface MeshQualityMetrics {
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly volume: number;
  readonly surfaceArea: number;
  readonly aabb: {
    readonly min: [number, number, number];
    readonly max: [number, number, number];
    readonly size: [number, number, number];
  };
  readonly boundaryEdgeCount: number;
  readonly nonManifoldEdgeCount: number;
  readonly isWatertight: boolean;
  readonly isManifold: boolean;
}

export interface OrthographicRenderOptions {
  readonly views?: readonly OrthographicViewName[] | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly showDimensions?: boolean | undefined;
  readonly backgroundColor?: string | undefined;
  readonly baseColor?: string | undefined;
  readonly strokeColor?: string | undefined;
}

export interface OrthographicRenderResult {
  readonly svg: string;
  readonly views: Record<string, string>;
  readonly metrics: MeshQualityMetrics;
}

interface Vec3Tuple {
  x: number;
  y: number;
  z: number;
}

interface ProjectedTriangle {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  depth: number;
  intensity: number;
}

const DEFAULT_VIEWS: readonly OrthographicViewName[] = ["iso", "front", "top", "right"];

function buildSpatialVertexMap(vertices: Float32Array): Int32Array {
  const vertCount = Math.floor(vertices.length / 3);
  const canonical = new Int32Array(vertCount);
  const seen = new Map<string, number>();
  let nextId = 0;

  for (let i = 0; i < vertCount; i++) {
    const x = Math.round((vertices[i * 3] ?? 0) * 1e4);
    const y = Math.round((vertices[i * 3 + 1] ?? 0) * 1e4);
    const z = Math.round((vertices[i * 3 + 2] ?? 0) * 1e4);
    const key = `${x},${y},${z}`;
    let id = seen.get(key);
    if (id === undefined) {
      id = nextId++;
      seen.set(key, id);
    }
    canonical[i] = id;
  }
  return canonical;
}

/**
 * Computes topological and geometric quality metrics for a {@link ManifoldSurfaceMesh}.
 * Uses spatial vertex welding (1e-4 tolerance) so meshes with split sharp normals
 * still evaluate topological boundary/manifold edge counts accurately.
 */
export function analyzeMeshQuality(mesh: ManifoldSurfaceMesh): MeshQualityMetrics {
  const { vertices, indices } = mesh;
  const vertexCount = Math.floor(vertices.length / 3);
  const triangleCount = Math.floor(indices.length / 3);

  if (vertexCount === 0 || triangleCount === 0) {
    return {
      vertexCount,
      triangleCount: 0,
      volume: 0,
      surfaceArea: 0,
      aabb: { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] },
      boundaryEdgeCount: 0,
      nonManifoldEdgeCount: 0,
      isWatertight: false,
      isManifold: true,
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < vertexCount; i++) {
    const x = vertices[i * 3]!;
    const y = vertices[i * 3 + 1]!;
    const z = vertices[i * 3 + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const canonical = buildSpatialVertexMap(vertices);
  const edgeCounts = new Map<string, number>();

  let signedVolume6 = 0;
  let surfaceArea = 0;

  for (let t = 0; t < triangleCount; t++) {
    const ia = indices[t * 3]!;
    const ib = indices[t * 3 + 1]!;
    const ic = indices[t * 3 + 2]!;

    const ax = vertices[ia * 3]!;
    const ay = vertices[ia * 3 + 1]!;
    const az = vertices[ia * 3 + 2]!;

    const bx = vertices[ib * 3]!;
    const by = vertices[ib * 3 + 1]!;
    const bz = vertices[ib * 3 + 2]!;

    const cx = vertices[ic * 3]!;
    const cy = vertices[ic * 3 + 1]!;
    const cz = vertices[ic * 3 + 2]!;

    // Signed tetrahedron volume * 6 = a . (b x c)
    const crossBCx = by * cz - bz * cy;
    const crossBCy = bz * cx - bx * cz;
    const crossBCz = bx * cy - by * cx;
    signedVolume6 += ax * crossBCx + ay * crossBCy + az * crossBCz;

    // Area = 0.5 * |(b - a) x (c - a)|
    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    surfaceArea += 0.5 * Math.hypot(nx, ny, nz);

    const ca = canonical[ia]!;
    const cb = canonical[ib]!;
    const cc = canonical[ic]!;
    const pairs: [number, number][] = [
      [ca, cb],
      [cb, cc],
      [cc, ca],
    ];
    for (const [u, v] of pairs) {
      if (u === v) continue;
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const key = `${lo}:${hi}`;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    }
  }

  let boundaryEdgeCount = 0;
  let nonManifoldEdgeCount = 0;
  for (const count of edgeCounts.values()) {
    if (count === 1) boundaryEdgeCount++;
    else if (count > 2) nonManifoldEdgeCount++;
  }

  return {
    vertexCount,
    triangleCount,
    volume: Math.abs(signedVolume6) / 6,
    surfaceArea,
    aabb: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size: [maxX - minX, maxY - minY, maxZ - minZ],
    },
    boundaryEdgeCount,
    nonManifoldEdgeCount,
    isWatertight: triangleCount > 0 && boundaryEdgeCount === 0 && nonManifoldEdgeCount === 0,
    isManifold: nonManifoldEdgeCount === 0,
  };
}

/**
 * Returns an orthonormal camera basis `(right, up, forward)` in Z-up CAD coordinates.
 * `forward` points toward the viewer.
 */
function getViewBasis(view: OrthographicViewName): {
  right: Vec3Tuple;
  up: Vec3Tuple;
  forward: Vec3Tuple;
  label: string;
} {
  switch (view) {
    case "front":
      return {
        right: { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        forward: { x: 0, y: -1, z: 0 },
        label: "FRONT (-Y)",
      };
    case "back":
      return {
        right: { x: -1, y: 0, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        forward: { x: 0, y: 1, z: 0 },
        label: "BACK (+Y)",
      };
    case "right":
      return {
        right: { x: 0, y: 1, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        forward: { x: 1, y: 0, z: 0 },
        label: "RIGHT (+X)",
      };
    case "left":
      return {
        right: { x: 0, y: -1, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        forward: { x: -1, y: 0, z: 0 },
        label: "LEFT (-X)",
      };
    case "top":
      return {
        right: { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        forward: { x: 0, y: 0, z: 1 },
        label: "TOP (+Z)",
      };
    case "iso":
    default: {
      // Classic CAD isometric from (+1, -1, +0.85)
      const fx = 1;
      const fy = -1;
      const fz = 0.85;
      const fLen = Math.hypot(fx, fy, fz);
      const forward = { x: fx / fLen, y: fy / fLen, z: fz / fLen };
      // right = normalize(worldUp(0,0,1) x forward) = normalize(-forward.y, forward.x, 0)
      const rx = -forward.y;
      const ry = forward.x;
      const rLen = Math.hypot(rx, ry) || 1;
      const right = { x: rx / rLen, y: ry / rLen, z: 0 };
      // up = forward x right
      const up = {
        x: forward.y * right.z - forward.z * right.y,
        y: forward.z * right.x - forward.x * right.z,
        z: forward.x * right.y - forward.y * right.x,
      };
      return { right, up, forward, label: "ISOMETRIC" };
    }
  }
}

function parseHexRgb(hex: string): [number, number, number] {
  const cleaned = hex.replace(/^#/, "");
  if (cleaned.length === 6) {
    const r = Number.parseInt(cleaned.slice(0, 2), 16);
    const g = Number.parseInt(cleaned.slice(2, 4), 16);
    const b = Number.parseInt(cleaned.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b];
    }
  }
  return [96, 165, 250];
}

function shadeColor(baseRgb: [number, number, number], intensity: number): string {
  const clamped = Math.max(0.18, Math.min(1.0, intensity));
  const r = Math.round(baseRgb[0] * clamped);
  const g = Math.round(baseRgb[1] * clamped);
  const b = Math.round(baseRgb[2] * clamped);
  return `rgb(${r},${g},${b})`;
}

function renderSingleViewInner(
  mesh: ManifoldSurfaceMesh,
  metrics: MeshQualityMetrics,
  view: OrthographicViewName,
  panelW: number,
  panelH: number,
  showDimensions: boolean,
  baseRgb: [number, number, number],
  strokeColor: string,
): string {
  const basis = getViewBasis(view);
  const { vertices, indices } = mesh;
  const cx = (metrics.aabb.min[0] + metrics.aabb.max[0]) * 0.5;
  const cy = (metrics.aabb.min[1] + metrics.aabb.max[1]) * 0.5;
  const cz = (metrics.aabb.min[2] + metrics.aabb.max[2]) * 0.5;

  const triCount = metrics.triangleCount;
  if (triCount === 0) {
    return `<text x="${panelW / 2}" y="${panelH / 2}" text-anchor="middle" fill="#94a3b8" font-family="monospace" font-size="12">Empty Mesh</text>`;
  }

  // Light direction in view space (upper-left key light)
  const lx = -0.35;
  const ly = 0.55;
  const lz = 0.75;
  const lLen = Math.hypot(lx, ly, lz);
  const lightDir = { x: lx / lLen, y: ly / lLen, z: lz / lLen };

  const projectPoint = (vx: number, vy: number, vz: number): [number, number, number] => {
    const dx = vx - cx;
    const dy = vy - cy;
    const dz = vz - cz;
    const px = dx * basis.right.x + dy * basis.right.y + dz * basis.right.z;
    const py = dx * basis.up.x + dy * basis.up.y + dz * basis.up.z;
    const pz = dx * basis.forward.x + dy * basis.forward.y + dz * basis.forward.z;
    return [px, py, pz];
  };

  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;

  const projected: ProjectedTriangle[] = [];
  const allowDoubleSided = !metrics.isWatertight;

  for (let t = 0; t < triCount; t++) {
    const ia = indices[t * 3]! * 3;
    const ib = indices[t * 3 + 1]! * 3;
    const ic = indices[t * 3 + 2]! * 3;

    const p0 = projectPoint(vertices[ia]!, vertices[ia + 1]!, vertices[ia + 2]!);
    const p1 = projectPoint(vertices[ib]!, vertices[ib + 1]!, vertices[ib + 2]!);
    const p2 = projectPoint(vertices[ic]!, vertices[ic + 1]!, vertices[ic + 2]!);

    if (p0[0] < minU) minU = p0[0];
    if (p0[0] > maxU) maxU = p0[0];
    if (p1[0] < minU) minU = p1[0];
    if (p1[0] > maxU) maxU = p1[0];
    if (p2[0] < minU) minU = p2[0];
    if (p2[0] > maxU) maxU = p2[0];

    if (p0[1] < minV) minV = p0[1];
    if (p0[1] > maxV) maxV = p0[1];
    if (p1[1] < minV) minV = p1[1];
    if (p1[1] > maxV) maxV = p1[1];
    if (p2[1] < minV) minV = p2[1];
    if (p2[1] > maxV) maxV = p2[1];

    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0];
    const vy = p2[1] - p0[1];
    const vz = p2[2] - p0[2];

    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-12) continue;

    // Backface cull when facing away from +forward
    if (nz <= 0 && !allowDoubleSided) continue;

    const sign = nz >= 0 ? 1 : -1;
    const invLen = sign / nLen;
    const ndotl = Math.max(0, nx * invLen * lightDir.x + ny * invLen * lightDir.y + nz * invLen * lightDir.z);
    const intensity = 0.28 + 0.72 * ndotl;

    projected.push({
      x0: p0[0],
      y0: p0[1],
      x1: p1[0],
      y1: p1[1],
      x2: p2[0],
      y2: p2[1],
      depth: (p0[2] + p1[2] + p2[2]) / 3,
      intensity,
    });
  }

  // Painter's sort back-to-front (smaller depth is further from viewer)
  projected.sort((a, b) => a.depth - b.depth);

  const spanU = Math.max(1e-6, maxU - minU);
  const spanV = Math.max(1e-6, maxV - minV);
  const padX = 24;
  const padTop = 28;
  const padBottom = showDimensions ? 28 : 16;
  const availW = Math.max(10, panelW - padX * 2);
  const availH = Math.max(10, panelH - padTop - padBottom);
  const scale = Math.min(availW / spanU, availH / spanV);

  const midU = (minU + maxU) * 0.5;
  const midV = (minV + maxV) * 0.5;
  const centerX = panelW * 0.5;
  const centerY = padTop + availH * 0.5;

  const toSx = (u: number): string => (centerX + (u - midU) * scale).toFixed(1);
  const toSy = (v: number): string => (centerY - (v - midV) * scale).toFixed(1);

  const parts: string[] = [];
  parts.push(
    `<text x="10" y="18" fill="#cbd5e1" font-family="monospace" font-size="11" font-weight="bold">${basis.label}</text>`,
  );

  for (const tri of projected) {
    const fill = shadeColor(baseRgb, tri.intensity);
    parts.push(
      `<polygon points="${toSx(tri.x0)},${toSy(tri.y0)} ${toSx(tri.x1)},${toSy(tri.y1)} ${toSx(tri.x2)},${toSy(tri.y2)}" fill="${fill}" stroke="${strokeColor}" stroke-width="0.45" stroke-linejoin="round"/>`,
    );
  }

  if (showDimensions) {
    const [sx, sy, sz] = metrics.aabb.size;
    parts.push(
      `<text x="${panelW / 2}" y="${panelH - 8}" text-anchor="middle" fill="#94a3b8" font-family="monospace" font-size="10">AABB: ${sx.toFixed(2)} x ${sy.toFixed(2)} x ${sz.toFixed(2)}</text>`,
    );
  }

  return parts.join("\n");
}

/**
 * Renders a {@link ManifoldSurfaceMesh} into a multi-view orthographic SVG contact sheet
 * plus per-view standalone SVGs and {@link MeshQualityMetrics}.
 */
export function renderMeshOrthographicSvg(
  mesh: ManifoldSurfaceMesh,
  options: OrthographicRenderOptions = {},
): OrthographicRenderResult {
  const views = options.views && options.views.length > 0 ? options.views : DEFAULT_VIEWS;
  const panelW = options.width ?? 360;
  const panelH = options.height ?? 300;
  const showDimensions = options.showDimensions ?? true;
  const bg = options.backgroundColor ?? "#0f172a";
  const baseRgb = parseHexRgb(options.baseColor ?? "#60a5fa");
  const strokeColor = options.strokeColor ?? "#1e293b";

  const metrics = analyzeMeshQuality(mesh);
  const perViewSvg: Record<string, string> = {};

  const cols = views.length === 1 ? 1 : 2;
  const rows = Math.ceil(views.length / cols);
  const totalW = cols * panelW;
  const totalH = rows * panelH;

  const sheetPanels: string[] = [];

  for (let i = 0; i < views.length; i++) {
    const viewName = views[i]!;
    const inner = renderSingleViewInner(mesh, metrics, viewName, panelW, panelH, showDimensions, baseRgb, strokeColor);
    perViewSvg[viewName] =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${panelW}" height="${panelH}" viewBox="0 0 ${panelW} ${panelH}">` +
      `<rect width="${panelW}" height="${panelH}" fill="${bg}"/>` +
      inner +
      `</svg>`;

    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * panelW;
    const oy = row * panelH;
    sheetPanels.push(
      `<g transform="translate(${ox},${oy})">` +
        `<rect x="0.5" y="0.5" width="${panelW - 1}" height="${panelH - 1}" fill="${bg}" stroke="#334155" stroke-width="1"/>` +
        inner +
        `</g>`,
    );
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">` +
    `<rect width="${totalW}" height="${totalH}" fill="${bg}"/>` +
    sheetPanels.join("\n") +
    `</svg>`;

  return { svg, views: perViewSvg, metrics };
}

/**
 * Exports a {@link ManifoldSurfaceMesh} to standard ASCII STL format.
 */
export function exportMeshToAsciiStl(mesh: ManifoldSurfaceMesh, solidName = "modelscript_solid"): string {
  const safeName = solidName.replace(/[^A-Za-z0-9_.-]/g, "_") || "modelscript_solid";
  const { vertices, indices } = mesh;
  const triCount = Math.floor(indices.length / 3);
  const lines: string[] = [`solid ${safeName}`];

  for (let t = 0; t < triCount; t++) {
    const ia = indices[t * 3]! * 3;
    const ib = indices[t * 3 + 1]! * 3;
    const ic = indices[t * 3 + 2]! * 3;

    const ax = vertices[ia]!;
    const ay = vertices[ia + 1]!;
    const az = vertices[ia + 2]!;
    const bx = vertices[ib]!;
    const by = vertices[ib + 1]!;
    const bz = vertices[ib + 2]!;
    const cx = vertices[ic]!;
    const cy = vertices[ic + 1]!;
    const cz = vertices[ic + 2]!;

    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = 0;
      ny = 0;
      nz = 1;
    }

    lines.push(`  facet normal ${nx.toExponential(6)} ${ny.toExponential(6)} ${nz.toExponential(6)}`);
    lines.push("    outer loop");
    lines.push(`      vertex ${ax.toExponential(6)} ${ay.toExponential(6)} ${az.toExponential(6)}`);
    lines.push(`      vertex ${bx.toExponential(6)} ${by.toExponential(6)} ${bz.toExponential(6)}`);
    lines.push(`      vertex ${cx.toExponential(6)} ${cy.toExponential(6)} ${cz.toExponential(6)}`);
    lines.push("    endloop");
    lines.push("  endfacet");
  }

  lines.push(`endsolid ${safeName}`);
  return lines.join("\n");
}
