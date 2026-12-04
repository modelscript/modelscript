// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Software orthographic isometric SVG renderer for CAD / MultiBody component assemblies.
 * Produces compact, theme-aware `<svg>` thumbnails for the New Model / Open Model galleries
 * without requiring a browser WebGL context.
 */

export interface CadPreviewSvgOptions {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly isDark?: boolean | undefined;
  readonly isYUp?: boolean | undefined;
  readonly maxTriangles?: number | undefined;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface ProjectedTri {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  depth: number;
  fill: string;
  stroke: string;
}

interface ComponentEntry {
  name?: string;
  cad?:
    | string
    | {
        uri?: string;
        position?: unknown;
        rotation?: unknown;
        scale?: unknown;
      };
  proceduralMesh?: {
    vertices?: ArrayLike<number>;
    indices?: ArrayLike<number>;
    color?: ArrayLike<number>;
  };
  defaults?: Record<string, unknown>;
  sourceMetadata?: Record<string, unknown>;
}

function asVec3(raw: unknown, fallback: [number, number, number]): [number, number, number] {
  if (!Array.isArray(raw) || raw.length < 3) return fallback;
  const x = Number(raw[0]);
  const y = Number(raw[1]);
  const z = Number(raw[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return fallback;
  return [x, y, z];
}

function parseCadStringVec3(cadStr: string, key: string): [number, number, number] | null {
  const re = new RegExp(`${key}\\s*=\\s*\\{([^}]+)\\}`);
  const match = re.exec(cadStr);
  if (!match?.[1]) return null;
  const parts = match[1].split(",").map((s) => Number(s.trim()));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return [parts[0]!, parts[1]!, parts[2]!];
}

function parseCadUri(cad: ComponentEntry["cad"]): string {
  if (!cad) return "";
  if (typeof cad === "string") {
    const match = /uri\s*=\s*"([^"]*)"/.exec(cad);
    return match?.[1] ?? "";
  }
  return typeof cad.uri === "string" ? cad.uri : "";
}

function resolveColorRgb(comp: ComponentEntry): { rgb: [number, number, number]; alpha: number } {
  const raw =
    (comp.proceduralMesh?.color && comp.proceduralMesh.color.length >= 3 ? comp.proceduralMesh.color : null) ??
    (Array.isArray(comp.defaults?.["color"]) && (comp.defaults["color"] as unknown[]).length >= 3
      ? (comp.defaults["color"] as ArrayLike<number>)
      : null);

  if (!raw) {
    return { rgb: [96, 165, 250], alpha: 1 };
  }

  const r0 = Number(raw[0]);
  const g0 = Number(raw[1]);
  const b0 = Number(raw[2]);
  const a0 = raw.length >= 4 ? Number(raw[3]) : 1;
  if (!Number.isFinite(r0) || !Number.isFinite(g0) || !Number.isFinite(b0)) {
    return { rgb: [96, 165, 250], alpha: 1 };
  }

  const is255 = r0 > 1 || g0 > 1 || b0 > 1;
  const scale = is255 ? 1 : 255;
  const clamp255 = (v: number): number => Math.max(0, Math.min(255, Math.round(v * scale)));
  const alpha = Number.isFinite(a0) ? (a0 > 1 ? Math.min(1, a0 / 255) : Math.max(0, a0)) : 1;
  return { rgb: [clamp255(r0), clamp255(g0), clamp255(b0)], alpha };
}

function normalizeVec(v: Vec3, fallback: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len < 1e-9) return fallback;
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function rotateEulerXYZ(x: number, y: number, z: number, rx: number, ry: number, rz: number): [number, number, number] {
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const y1 = y * cx - z * sx;
  const z1 = y * sx + z * cx;

  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const x2 = x * cy + z1 * sy;
  const z2 = -x * sy + z1 * cy;

  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  const x3 = x2 * cz - y1 * sz;
  const y3 = x2 * sz + y1 * cz;

  return [x3, y3, z2];
}

function buildComponentTransform(
  comp: ComponentEntry,
): (lx: number, ly: number, lz: number) => [number, number, number] {
  const cadUri = parseCadUri(comp.cad);
  const cadObj = typeof comp.cad === "object" && comp.cad !== null ? comp.cad : undefined;
  const cadStr = typeof comp.cad === "string" ? comp.cad : undefined;
  const defaults = comp.defaults;

  const pos = (defaults?.["position"] ? asVec3(defaults["position"], [0, 0, 0]) : null) ??
    (defaults?.["r"] ? asVec3(defaults["r"], [0, 0, 0]) : null) ??
    (cadObj?.position ? asVec3(cadObj.position, [0, 0, 0]) : null) ??
    (cadStr ? parseCadStringVec3(cadStr, "position") : null) ?? [0, 0, 0];

  const isBakedScad = Boolean((cadUri.startsWith("scad://") || comp.sourceMetadata !== undefined) && !defaults);
  if (isBakedScad) {
    const [px, py, pz] = pos;
    return (lx, ly, lz) => [lx + px, ly + py, lz + pz];
  }

  let scale: [number, number, number] = [1, 1, 1];
  if (defaults?.["scale"]) {
    scale = asVec3(defaults["scale"], [1, 1, 1]);
  } else if (
    typeof defaults?.["length"] === "number" ||
    typeof defaults?.["width"] === "number" ||
    typeof defaults?.["height"] === "number"
  ) {
    const sx = typeof defaults["length"] === "number" && Number.isFinite(defaults["length"]) ? defaults["length"] : 1;
    const sy = typeof defaults["width"] === "number" && Number.isFinite(defaults["width"]) ? defaults["width"] : 1;
    const sz = typeof defaults["height"] === "number" && Number.isFinite(defaults["height"]) ? defaults["height"] : sy;
    scale = [sx, sy, sz];
  } else if (cadObj?.scale) {
    scale = asVec3(cadObj.scale, [1, 1, 1]);
  } else if (cadStr) {
    scale = parseCadStringVec3(cadStr, "scale") ?? [1, 1, 1];
  }

  const [sx, sy, sz] = scale;
  const [px, py, pz] = pos;

  if (Array.isArray(defaults?.["lengthDirection"]) && Array.isArray(defaults?.["widthDirection"])) {
    const ld = asVec3(defaults["lengthDirection"], [1, 0, 0]);
    const wd = asVec3(defaults["widthDirection"], [0, 1, 0]);
    const eX = normalizeVec({ x: ld[0], y: ld[1], z: ld[2] }, { x: 1, y: 0, z: 0 });
    const dot = wd[0] * eX.x + wd[1] * eX.y + wd[2] * eX.z;
    const eYRaw = { x: wd[0] - dot * eX.x, y: wd[1] - dot * eX.y, z: wd[2] - dot * eX.z };
    const eYFallback = Math.abs(eX.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
    const eY = normalizeVec(eYRaw, eYFallback);
    const eZ = normalizeVec(cross(eX, eY), { x: 0, y: 0, z: 1 });
    return (lx, ly, lz) => {
      const vx = lx * sx;
      const vy = ly * sy;
      const vz = lz * sz;
      return [
        px + vx * eX.x + vy * eY.x + vz * eZ.x,
        py + vx * eX.y + vy * eY.y + vz * eZ.y,
        pz + vx * eX.z + vy * eY.z + vz * eZ.z,
      ];
    };
  }

  const rot =
    (defaults?.["rotation"] ? asVec3(defaults["rotation"], [0, 0, 0]) : null) ??
    (cadObj?.rotation ? asVec3(cadObj.rotation, [0, 0, 0]) : null);

  if (rot && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0)) {
    const [rx, ry, rz] = rot;
    return (lx, ly, lz) => {
      const [wx, wy, wz] = rotateEulerXYZ(lx * sx, ly * sy, lz * sz, rx, ry, rz);
      return [wx + px, wy + py, wz + pz];
    };
  }

  return (lx, ly, lz) => [lx * sx + px, ly * sy + py, lz * sz + pz];
}

function getIsoBasis(isYUp: boolean): { right: Vec3; up: Vec3; forward: Vec3 } {
  if (isYUp) {
    // Y-up isometric camera from (+1, +0.78, +1) looking toward origin
    const forward = normalizeVec({ x: 1, y: 0.78, z: 1 }, { x: 0.58, y: 0.45, z: 0.68 });
    // right = normalize(worldUp(0,1,0) x forward) = normalize(forward.z, 0, -forward.x)
    const right = normalizeVec({ x: forward.z, y: 0, z: -forward.x }, { x: 1, y: 0, z: 0 });
    const up = normalizeVec(cross(forward, right), { x: 0, y: 1, z: 0 });
    return { right, up, forward };
  }
  // Z-up isometric camera from (+1, -1, +0.85) looking toward origin
  const forward = normalizeVec({ x: 1, y: -1, z: 0.85 }, { x: 0.6, y: -0.6, z: 0.5 });
  const right = normalizeVec({ x: -forward.y, y: forward.x, z: 0 }, { x: 1, y: 0, z: 0 });
  const up = normalizeVec(cross(forward, right), { x: 0, y: 0, z: 1 });
  return { right, up, forward };
}

function shadeRgb(rgb: [number, number, number], intensity: number, isDark: boolean): { fill: string; stroke: string } {
  const clamped = Math.max(0.28, Math.min(1.08, intensity));
  const r = Math.min(255, Math.round(rgb[0] * clamped));
  const g = Math.min(255, Math.round(rgb[1] * clamped));
  const b = Math.min(255, Math.round(rgb[2] * clamped));
  const strokeFactor = isDark ? 0.58 : 0.72;
  const sr = Math.round(r * strokeFactor);
  const sg = Math.round(g * strokeFactor);
  const sb = Math.round(b * strokeFactor);
  return {
    fill: `rgb(${r},${g},${b})`,
    stroke: `rgb(${sr},${sg},${sb})`,
  };
}

/**
 * Renders an array of CAD/MultiBody components into an isometric orthographic SVG thumbnail.
 * Returns `null` when no component carries renderable triangle geometry.
 */
export function renderCadComponentsToIsoSvg(
  components: readonly unknown[],
  options: CadPreviewSvgOptions = {},
): string | null {
  if (!Array.isArray(components) || components.length === 0) return null;

  const width = options.width ?? 280;
  const height = options.height ?? 156;
  const isDark = options.isDark ?? false;
  const isYUp = options.isYUp ?? false;
  const maxTriangles = options.maxTriangles ?? 1400;

  interface MeshEntry {
    comp: ComponentEntry;
    verts: ArrayLike<number>;
    indices: ArrayLike<number> | null;
    triCount: number;
    rgb: [number, number, number];
    transform: (x: number, y: number, z: number) => [number, number, number];
  }

  const meshes: MeshEntry[] = [];
  let totalRawTris = 0;

  for (const rawComp of components) {
    if (!rawComp || typeof rawComp !== "object") continue;
    const comp = rawComp as ComponentEntry;
    const cadUri = parseCadUri(comp.cad);
    if (cadUri.startsWith("scad://ghost/") || comp.name?.includes("_ghost_")) {
      continue;
    }
    const pm = comp.proceduralMesh;
    const verts = pm?.vertices;
    if (!verts || verts.length < 9) continue;

    const { rgb, alpha } = resolveColorRgb(comp);
    if (alpha < 0.2) continue;

    const indices = pm.indices && pm.indices.length >= 3 ? pm.indices : null;
    const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(verts.length / 9);
    if (triCount <= 0) continue;

    meshes.push({
      comp,
      verts,
      indices,
      triCount,
      rgb,
      transform: buildComponentTransform(comp),
    });
    totalRawTris += triCount;
  }

  if (meshes.length === 0 || totalRawTris === 0) return null;

  const stride = Math.max(1, Math.ceil(totalRawTris / maxTriangles));
  const basis = getIsoBasis(isYUp);

  // Two-light setup in view space: upper-left key + soft rim/fill
  const keyLight = normalizeVec({ x: -0.4, y: 0.6, z: 0.7 }, { x: 0, y: 0.6, z: 0.8 });
  const fillLight = normalizeVec({ x: 0.65, y: -0.2, z: 0.72 }, { x: 0.5, y: 0, z: 0.8 });

  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;

  const projected: ProjectedTri[] = [];

  for (const m of meshes) {
    const { verts, indices, triCount, rgb, transform } = m;
    for (let t = 0; t < triCount; t += stride) {
      let i0: number;
      let i1: number;
      let i2: number;
      if (indices) {
        i0 = indices[t * 3]! * 3;
        i1 = indices[t * 3 + 1]! * 3;
        i2 = indices[t * 3 + 2]! * 3;
      } else {
        i0 = t * 9;
        i1 = t * 9 + 3;
        i2 = t * 9 + 6;
      }

      if (i0 + 2 >= verts.length || i1 + 2 >= verts.length || i2 + 2 >= verts.length) continue;

      const w0 = transform(verts[i0]!, verts[i0 + 1]!, verts[i0 + 2]!);
      const w1 = transform(verts[i1]!, verts[i1 + 1]!, verts[i1 + 2]!);
      const w2 = transform(verts[i2]!, verts[i2 + 1]!, verts[i2 + 2]!);

      if (
        !Number.isFinite(w0[0]) ||
        !Number.isFinite(w0[1]) ||
        !Number.isFinite(w0[2]) ||
        !Number.isFinite(w1[0]) ||
        !Number.isFinite(w1[1]) ||
        !Number.isFinite(w1[2]) ||
        !Number.isFinite(w2[0]) ||
        !Number.isFinite(w2[1]) ||
        !Number.isFinite(w2[2])
      ) {
        continue;
      }

      const project = (p: [number, number, number]): [number, number, number] => [
        p[0] * basis.right.x + p[1] * basis.right.y + p[2] * basis.right.z,
        p[0] * basis.up.x + p[1] * basis.up.y + p[2] * basis.up.z,
        p[0] * basis.forward.x + p[1] * basis.forward.y + p[2] * basis.forward.z,
      ];

      const p0 = project(w0);
      const p1 = project(w1);
      const p2 = project(w2);

      // View-space face normal
      const e1x = p1[0] - p0[0];
      const e1y = p1[1] - p0[1];
      const e1z = p1[2] - p0[2];
      const e2x = p2[0] - p0[0];
      const e2y = p2[1] - p0[1];
      const e2z = p2[2] - p0[2];

      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen < 1e-12) continue;

      const unx = nx / nLen;
      const uny = ny / nLen;
      const unz = nz / nLen;

      // Skip degenerate edge-on slivers while keeping two-sided shading for open meshes
      const effNz = Math.abs(unz);
      if (effNz < 1e-4 && unx === 0 && uny === 0) continue;

      const flip = unz < 0 ? -1 : 1;
      const fnx = unx * flip;
      const fny = uny * flip;
      const fnz = unz * flip;

      const keyDot = Math.max(0, fnx * keyLight.x + fny * keyLight.y + fnz * keyLight.z);
      const fillDot = Math.max(0, fnx * fillLight.x + fny * fillLight.y + fnz * fillLight.z);
      const intensity = 0.34 + 0.56 * keyDot + 0.2 * fillDot;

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

      const { fill, stroke } = shadeRgb(rgb, intensity, isDark);
      projected.push({
        x0: p0[0],
        y0: p0[1],
        x1: p1[0],
        y1: p1[1],
        x2: p2[0],
        y2: p2[1],
        depth: (p0[2] + p1[2] + p2[2]) / 3,
        fill,
        stroke,
      });
    }
  }

  if (projected.length === 0 || !Number.isFinite(minU) || !Number.isFinite(minV)) {
    return null;
  }

  // Painter's algorithm: draw farthest triangles first
  projected.sort((a, b) => a.depth - b.depth);

  const spanU = Math.max(1e-6, maxU - minU);
  const spanV = Math.max(1e-6, maxV - minV);
  const midU = (minU + maxU) * 0.5;
  const midV = (minV + maxV) * 0.5;
  const padX = 16;
  const padY = 12;
  const availW = Math.max(1, width - padX * 2);
  const availH = Math.max(1, height - padY * 2);
  const scale = Math.min(availW / spanU, availH / spanV);
  const cx = width * 0.5;
  const cy = height * 0.5;

  const toSx = (u: number): string => (cx + (u - midU) * scale).toFixed(1);
  const toSy = (v: number): string => (cy - (v - midV) * scale).toFixed(1);

  const bg = isDark ? "#0d131f" : "#f8fafc";
  const polys = projected
    .map(
      (tri) =>
        `<polygon points="${toSx(tri.x0)},${toSy(tri.y0)} ${toSx(tri.x1)},${toSy(tri.y1)} ${toSx(tri.x2)},${toSy(tri.y2)}" fill="${tri.fill}" stroke="${tri.stroke}" stroke-width="0.35" stroke-linejoin="round"/>`,
    )
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="100%" preserveAspectRatio="xMidYMid meet"><rect width="${width}" height="${height}" fill="${bg}"/>${polys}</svg>`;
}
