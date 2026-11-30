// SPDX-License-Identifier: AGPL-3.0-or-later

// ── Deterministic Headless SVG Spatial Density Rasterizer & SSIM Scorer ──────

export const VISUAL_SIMILARITY_GRID_SIZE = 64;
const GRID_SIZE = VISUAL_SIMILARITY_GRID_SIZE;
const PIXEL_COUNT = GRID_SIZE * GRID_SIZE;

export type Mat2D = readonly [number, number, number, number, number, number];
export type Rgba = readonly [number, number, number, number];

export interface RasterCanvas {
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  density: Float32Array;
  vbX: number;
  vbY: number;
  vbW: number;
  vbH: number;
}

export interface ParsedSubpath {
  points: [number, number][];
  closed: boolean;
}

const IDENTITY_MAT: Mat2D = [1, 0, 0, 1, 0, 0];

function mulMat(m1: Mat2D, m2: Mat2D): Mat2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMat(m: Mat2D, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function parseTransform(attr: string | undefined): Mat2D {
  if (!attr) return IDENTITY_MAT;
  let result = IDENTITY_MAT;
  const cmdRegex = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = cmdRegex.exec(attr)) !== null) {
    const fn = match[1]!.toLowerCase();
    const nums = match[2]!
      .trim()
      .split(/[\s,]+/)
      .filter((s) => s.length > 0)
      .map(Number);
    if (nums.some((n) => !Number.isFinite(n))) continue;
    let m: Mat2D = IDENTITY_MAT;
    if (fn === "translate") {
      m = [1, 0, 0, 1, nums[0] ?? 0, nums[1] ?? 0];
    } else if (fn === "scale") {
      const sx = nums[0] ?? 1;
      const sy = nums.length >= 2 ? nums[1]! : sx;
      m = [sx, 0, 0, sy, 0, 0];
    } else if (fn === "rotate") {
      const rad = ((nums[0] ?? 0) * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      if (nums.length >= 3) {
        const cx = nums[1]!;
        const cy = nums[2]!;
        m = mulMat(mulMat([1, 0, 0, 1, cx, cy], [c, s, -s, c, 0, 0]), [1, 0, 0, 1, -cx, -cy]);
      } else {
        m = [c, s, -s, c, 0, 0];
      }
    } else if (fn === "skewx") {
      m = [1, 0, Math.tan(((nums[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
    } else if (fn === "skewy") {
      m = [1, Math.tan(((nums[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
    } else if (fn === "matrix" && nums.length >= 6) {
      m = [nums[0]!, nums[1]!, nums[2]!, nums[3]!, nums[4]!, nums[5]!];
    }
    result = mulMat(result, m);
  }
  return result;
}

const NAMED_COLORS: Record<string, Rgba> = {
  black: [0, 0, 0, 1],
  white: [1, 1, 1, 1],
  red: [1, 0, 0, 1],
  green: [0, 128 / 255, 0, 1],
  blue: [0, 0, 1, 1],
  yellow: [1, 1, 0, 1],
  cyan: [0, 1, 1, 1],
  magenta: [1, 0, 1, 1],
  gray: [0.5, 0.5, 0.5, 1],
  grey: [0.5, 0.5, 0.5, 1],
  orange: [1, 165 / 255, 0, 1],
  purple: [128 / 255, 0, 128 / 255, 1],
};

function parseColor(raw: string | undefined, defsColors: Map<string, Rgba>): Rgba | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (s === "none" || s === "transparent") return [0, 0, 0, 0];
  if (s === "currentcolor") return [0, 0, 0, 1];
  if (NAMED_COLORS[s]) return NAMED_COLORS[s]!;
  if (s.startsWith("url(#")) {
    const id = raw.trim().slice(5, -1);
    return defsColors.get(id) ?? [0.5, 0.5, 0.5, 1];
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(s);
  if (rgbMatch) {
    return [
      Math.max(0, Math.min(1, Number(rgbMatch[1]) / 255)),
      Math.max(0, Math.min(1, Number(rgbMatch[2]) / 255)),
      Math.max(0, Math.min(1, Number(rgbMatch[3]) / 255)),
      rgbMatch[4] !== undefined ? Math.max(0, Math.min(1, Number(rgbMatch[4]))) : 1,
    ];
  }
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0]! + hex[0]!, 16) / 255,
        parseInt(hex[1]! + hex[1]!, 16) / 255,
        parseInt(hex[2]! + hex[2]!, 16) / 255,
        1,
      ];
    }
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
        1,
      ];
    }
  }
  return null;
}

export function parseSvgAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]!] = m[2] ?? m[3] ?? "";
  }
  return attrs;
}

function extractDefsColors(svg: string): Map<string, Rgba> {
  const map = new Map<string, Rgba>();
  const gradRe = /<(linearGradient|radialGradient|pattern)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = gradRe.exec(svg)) !== null) {
    const attrs = parseSvgAttributes(m[2]!);
    const id = attrs["id"];
    if (!id) continue;
    const body = m[3]!;
    const colorMatches = Array.from(body.matchAll(/(?:stop-color|fill|stroke)\s*=\s*"([^"]+)"/gi));
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let count = 0;
    for (const cm of colorMatches) {
      const c = parseColor(cm[1], map);
      if (c && c[3] > 0) {
        sr += c[0];
        sg += c[1];
        sb += c[2];
        count++;
      }
    }
    if (count > 0) {
      map.set(id, [sr / count, sg / count, sb / count, 1]);
    }
  }
  return map;
}

function createCanvas(vbX: number, vbY: number, vbW: number, vbH: number): RasterCanvas {
  const r = new Float32Array(PIXEL_COUNT).fill(1);
  const g = new Float32Array(PIXEL_COUNT).fill(1);
  const b = new Float32Array(PIXEL_COUNT).fill(1);
  const density = new Float32Array(PIXEL_COUNT).fill(0);
  return { r, g, b, density, vbX, vbY, vbW: vbW || 200, vbH: vbH || 200 };
}

function worldToGrid(canvas: RasterCanvas, wx: number, wy: number): [number, number] {
  return [((wx - canvas.vbX) / canvas.vbW) * (GRID_SIZE - 1), ((wy - canvas.vbY) / canvas.vbH) * (GRID_SIZE - 1)];
}

function blendPixel(canvas: RasterCanvas, px: number, py: number, color: Rgba): void {
  if (px < 0 || px >= GRID_SIZE || py < 0 || py >= GRID_SIZE) return;
  const alpha = color[3];
  if (alpha <= 0) return;
  const idx = py * GRID_SIZE + px;
  canvas.r[idx] = canvas.r[idx]! * (1 - alpha) + color[0] * alpha;
  canvas.g[idx] = canvas.g[idx]! * (1 - alpha) + color[1] * alpha;
  canvas.b[idx] = canvas.b[idx]! * (1 - alpha) + color[2] * alpha;
  canvas.density[idx] = Math.min(1, canvas.density[idx]! + alpha * (1 - canvas.density[idx]!));
}

function rasterizeSegment(
  canvas: RasterCanvas,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  strokePx: number,
  color: Rgba,
): void {
  if (color[3] <= 0) return;
  const radius = Math.max(0.55, strokePx * 0.5);
  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - radius));
  const maxX = Math.min(GRID_SIZE - 1, Math.ceil(Math.max(x0, x1) + radius));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - radius));
  const maxY = Math.min(GRID_SIZE - 1, Math.ceil(Math.max(y0, y1) + radius));
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lenSq = dx * dx + dy * dy;
  const radSq = radius * radius;

  for (let py = minY; py <= maxY; py++) {
    for (let px = minX; px <= maxX; px++) {
      let t = 0;
      if (lenSq > 1e-8) {
        t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / lenSq));
      }
      const cx = x0 + t * dx;
      const cy = y0 + t * dy;
      const dSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
      if (dSq <= radSq) {
        blendPixel(canvas, px, py, color);
      }
    }
  }
}

function rasterizePolygon(
  canvas: RasterCanvas,
  polyGridPts: readonly [number, number][],
  fill: Rgba | null,
  stroke: Rgba | null,
  strokePx: number,
  closeStroke: boolean,
): void {
  if (polyGridPts.length === 0) return;

  if (fill && fill[3] > 0 && polyGridPts.length >= 3) {
    let minX = GRID_SIZE - 1;
    let maxX = 0;
    let minY = GRID_SIZE - 1;
    let maxY = 0;
    for (const [x, y] of polyGridPts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const ix0 = Math.max(0, Math.floor(minX));
    const ix1 = Math.min(GRID_SIZE - 1, Math.ceil(maxX));
    const iy0 = Math.max(0, Math.floor(minY));
    const iy1 = Math.min(GRID_SIZE - 1, Math.ceil(maxY));

    for (let py = iy0; py <= iy1; py++) {
      const sy = py + 0.001;
      for (let px = ix0; px <= ix1; px++) {
        const sx = px + 0.001;
        let inside = false;
        for (let i = 0, j = polyGridPts.length - 1; i < polyGridPts.length; j = i++) {
          const [xi, yi] = polyGridPts[i]!;
          const [xj, yj] = polyGridPts[j]!;
          const intersect = yi > sy !== yj > sy && sx < ((xj - xi) * (sy - yi)) / (yj - yi + 1e-12) + xi;
          if (intersect) inside = !inside;
        }
        if (inside) {
          blendPixel(canvas, px, py, fill);
        }
      }
    }
  }

  if (stroke && stroke[3] > 0) {
    for (let i = 0; i < polyGridPts.length - 1; i++) {
      const [x0, y0] = polyGridPts[i]!;
      const [x1, y1] = polyGridPts[i + 1]!;
      rasterizeSegment(canvas, x0, y0, x1, y1, strokePx, stroke);
    }
    if (closeStroke && polyGridPts.length >= 3) {
      const [x0, y0] = polyGridPts[polyGridPts.length - 1]!;
      const [x1, y1] = polyGridPts[0]!;
      rasterizeSegment(canvas, x0, y0, x1, y1, strokePx, stroke);
    }
  }
}

function parsePointsList(raw: string | undefined): [number, number][] {
  if (!raw) return [];
  const nums = raw
    .trim()
    .split(/[\s,]+/)
    .filter((s) => s.length > 0)
    .map(Number);
  const pts: [number, number][] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) {
      pts.push([nums[i]!, nums[i + 1]!]);
    }
  }
  return pts;
}

function tessellateSvgPath(d: string): ParsedSubpath[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];
  const subpaths: ParsedSubpath[] = [];
  let current: ParsedSubpath | null = null;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCpX = 0;
  let lastCpY = 0;
  let lastCmd = "";
  let idx = 0;

  const isCmd = (tok: string | undefined) => Boolean(tok && /^[a-zA-Z]$/.test(tok));
  const nextNum = () => Number(tokens[idx++] ?? 0);

  while (idx < tokens.length) {
    let cmd = tokens[idx]!;
    if (isCmd(cmd)) {
      idx++;
    } else {
      cmd = lastCmd === "M" ? "L" : lastCmd === "m" ? "l" : lastCmd;
    }

    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();

    if (upper === "M") {
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      current = { points: [[x, y]], closed: false };
      subpaths.push(current);
      cx = sx = x;
      cy = sy = y;
      lastCmd = cmd;
      while (idx < tokens.length && !isCmd(tokens[idx])) {
        const lx = nextNum() + (rel ? cx : 0);
        const ly = nextNum() + (rel ? cy : 0);
        current.points.push([lx, ly]);
        cx = lx;
        cy = ly;
      }
    } else if (upper === "L") {
      if (!current) {
        current = { points: [[cx, cy]], closed: false };
        subpaths.push(current);
      }
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      current.points.push([x, y]);
      cx = x;
      cy = y;
      lastCmd = cmd;
    } else if (upper === "H") {
      if (!current) {
        current = { points: [[cx, cy]], closed: false };
        subpaths.push(current);
      }
      const x = nextNum() + (rel ? cx : 0);
      current.points.push([x, cy]);
      cx = x;
      lastCmd = cmd;
    } else if (upper === "V") {
      if (!current) {
        current = { points: [[cx, cy]], closed: false };
        subpaths.push(current);
      }
      const y = nextNum() + (rel ? cy : 0);
      current.points.push([cx, y]);
      cy = y;
      lastCmd = cmd;
    } else if (upper === "C") {
      if (!current) {
        current = { points: [[cx, cy]], closed: false };
        subpaths.push(current);
      }
      const x1 = nextNum() + (rel ? cx : 0);
      const y1 = nextNum() + (rel ? cy : 0);
      const x2 = nextNum() + (rel ? cx : 0);
      const y2 = nextNum() + (rel ? cy : 0);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      const steps = 8;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        current.points.push([
          mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x,
          mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y,
        ]);
      }
      lastCpX = x2;
      lastCpY = y2;
      cx = x;
      cy = y;
      lastCmd = cmd;
    } else if (upper === "S") {
      if (!current) {
        current = { points: [[cx, cy]], closed: false };
        subpaths.push(current);
      }
      const x1 = lastCmd.toUpperCase() === "C" || lastCmd.toUpperCase() === "S" ? 2 * cx - lastCpX : cx;
      const y1 = lastCmd.toUpperCase() === "C" || lastCmd.toUpperCase() === "S" ? 2 * cy - lastCpY : cy;
      const x2 = nextNum() + (rel ? cx : 0);
      const y2 = nextNum() + (rel ? cy : 0);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      const steps = 8;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        current.points.push([
          mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x,
          mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y,
        ]);
      }
      lastCpX = x2;
      lastCpY = y2;
      cx = x;
      cy = y;
      lastCmd = cmd;
    } else if (upper === "Q") {
      if (!current) {
        current = { points: [[cx, cy]], closed: false };
        subpaths.push(current);
      }
      const x1 = nextNum() + (rel ? cx : 0);
      const y1 = nextNum() + (rel ? cy : 0);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      const steps = 8;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        current.points.push([mt * mt * cx + 2 * mt * t * x1 + t * t * x, mt * mt * cy + 2 * mt * t * y1 + t * t * y]);
      }
      lastCpX = x1;
      lastCpY = y1;
      cx = x;
      cy = y;
      lastCmd = cmd;
    } else if (upper === "T") {
      if (!current) {
        current = { points: [[cx, cy]], closed: false };
        subpaths.push(current);
      }
      const x1 = lastCmd.toUpperCase() === "Q" || lastCmd.toUpperCase() === "T" ? 2 * cx - lastCpX : cx;
      const y1 = lastCmd.toUpperCase() === "Q" || lastCmd.toUpperCase() === "T" ? 2 * cy - lastCpY : cy;
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      const steps = 8;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        current.points.push([mt * mt * cx + 2 * mt * t * x1 + t * t * x, mt * mt * cy + 2 * mt * t * y1 + t * t * y]);
      }
      lastCpX = x1;
      lastCpY = y1;
      cx = x;
      cy = y;
      lastCmd = cmd;
    } else if (upper === "A") {
      if (!current) {
        current = { points: [[cx, cy]], closed: false };
        subpaths.push(current);
      }
      let rx = Math.abs(nextNum());
      let ry = Math.abs(nextNum());
      const xAxisRot = (nextNum() * Math.PI) / 180;
      const largeArc = nextNum() !== 0;
      const sweep = nextNum() !== 0;
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);

      if (rx > 1e-6 && ry > 1e-6 && (Math.abs(x - cx) > 1e-6 || Math.abs(y - cy) > 1e-6)) {
        const cosPhi = Math.cos(xAxisRot);
        const sinPhi = Math.sin(xAxisRot);
        const dx2 = (cx - x) * 0.5;
        const dy2 = (cy - y) * 0.5;
        const x1p = cosPhi * dx2 + sinPhi * dy2;
        const y1p = -sinPhi * dx2 + cosPhi * dy2;

        const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
        if (lambda > 1) {
          const s = Math.sqrt(lambda);
          rx *= s;
          ry *= s;
        }
        const rx2 = rx * rx;
        const ry2 = ry * ry;
        const x1p2 = x1p * x1p;
        const y1p2 = y1p * y1p;
        const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
        const den = rx2 * y1p2 + ry2 * x1p2;
        const coef = (largeArc !== sweep ? 1 : -1) * Math.sqrt(den > 1e-12 ? num / den : 0);
        const cxp = (coef * rx * y1p) / ry;
        const cyp = (-coef * ry * x1p) / rx;

        const arcCx = cosPhi * cxp - sinPhi * cyp + (cx + x) * 0.5;
        const arcCy = sinPhi * cxp + cosPhi * cyp + (cy + y) * 0.5;

        const vecAng = (ux: number, uy: number, vx: number, vy: number) => {
          const dot = ux * vx + uy * vy;
          const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
          const ang = Math.acos(Math.max(-1, Math.min(1, len > 1e-12 ? dot / len : 1)));
          return ux * vy - uy * vx < 0 ? -ang : ang;
        };

        const theta1 = vecAng(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
        let dTheta = vecAng((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
        if (!sweep && dTheta > 0) dTheta -= 2 * Math.PI;
        if (sweep && dTheta < 0) dTheta += 2 * Math.PI;

        const steps = 16;
        for (let s = 1; s <= steps; s++) {
          const ang = theta1 + (s / steps) * dTheta;
          const pxp = rx * Math.cos(ang);
          const pyp = ry * Math.sin(ang);
          current.points.push([cosPhi * pxp - sinPhi * pyp + arcCx, sinPhi * pxp + cosPhi * pyp + arcCy]);
        }
      } else {
        current.points.push([x, y]);
      }
      cx = x;
      cy = y;
      lastCmd = cmd;
    } else if (upper === "Z") {
      if (current) {
        current.closed = true;
      }
      cx = sx;
      cy = sy;
      lastCmd = cmd;
    } else {
      idx++;
    }
  }
  return subpaths;
}

/**
 * Rasterize an SVG string onto a deterministic 64x64 RGBA + ink-density grid.
 */
export function rasterizeSvgToGrid(svg: string): RasterCanvas {
  const svgTagMatch = /<svg\b([^>]*)>/i.exec(svg);
  const svgAttrs = parseSvgAttributes(svgTagMatch?.[1] ?? "");
  const vbNums = (svgAttrs["viewBox"] ?? "-100 -100 200 200")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const vbX = Number.isFinite(vbNums[0]) ? vbNums[0]! : -100;
  const vbY = Number.isFinite(vbNums[1]) ? vbNums[1]! : -100;
  const vbW = Number.isFinite(vbNums[2]) && vbNums[2]! > 0 ? vbNums[2]! : 200;
  const vbH = Number.isFinite(vbNums[3]) && vbNums[3]! > 0 ? vbNums[3]! : 200;

  const canvas = createCanvas(vbX, vbY, vbW, vbH);
  const defsColors = extractDefsColors(svg);

  interface StackFrame {
    tag: string;
    mat: Mat2D;
    fill: string | undefined;
    stroke: string | undefined;
    strokeWidth: number;
    opacity: number;
    hidden: boolean;
    skipSubtree: boolean;
  }

  const stack: StackFrame[] = [
    {
      tag: "root",
      mat: IDENTITY_MAT,
      fill: "rgb(0,0,0)",
      stroke: "none",
      strokeWidth: 1,
      opacity: 1,
      hidden: false,
      skipSubtree: false,
    },
  ];

  const SKIP_SUBTREE_TAGS = new Set([
    "defs",
    "lineargradient",
    "radialgradient",
    "pattern",
    "marker",
    "clippath",
    "mask",
    "title",
    "desc",
    "metadata",
  ]);

  const tagRe = /<(\/?)([a-zA-Z_:][\w:.-]*)([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(svg)) !== null) {
    const isClosing = m[1] === "/";
    const tag = m[2]!.toLowerCase();
    const attrStr = m[3] ?? "";
    const isSelfClosing = m[4] === "/";

    if (isClosing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const parent = stack[stack.length - 1]!;
    const attrs = parseSvgAttributes(attrStr);
    const mat = attrs["transform"] ? mulMat(parent.mat, parseTransform(attrs["transform"])) : parent.mat;
    const fillStr = attrs["fill"] ?? parent.fill;
    const strokeStr = attrs["stroke"] ?? parent.stroke;
    const swRaw = attrs["stroke-width"] !== undefined ? Number(attrs["stroke-width"]) : parent.strokeWidth;
    const strokeWidth = Number.isFinite(swRaw) && swRaw >= 0 ? swRaw : parent.strokeWidth;
    const opRaw = attrs["opacity"] !== undefined ? Number(attrs["opacity"]) : 1;
    const opacity = parent.opacity * (Number.isFinite(opRaw) ? Math.max(0, Math.min(1, opRaw)) : 1);
    const hidden = parent.hidden || attrs["visibility"] === "hidden" || attrs["display"] === "none" || opacity <= 0;
    const skipSubtree = parent.skipSubtree || SKIP_SUBTREE_TAGS.has(tag);

    if (!isSelfClosing) {
      stack.push({
        tag,
        mat,
        fill: fillStr,
        stroke: strokeStr,
        strokeWidth,
        opacity,
        hidden,
        skipSubtree,
      });
    }

    if (hidden || skipSubtree) continue;

    const rawFill = parseColor(fillStr, defsColors);
    const rawStroke = parseColor(strokeStr, defsColors);
    const fill: Rgba | null = rawFill ? [rawFill[0], rawFill[1], rawFill[2], rawFill[3] * opacity] : null;
    const stroke: Rgba | null = rawStroke ? [rawStroke[0], rawStroke[1], rawStroke[2], rawStroke[3] * opacity] : null;

    const matScale = Math.sqrt(Math.abs(mat[0] * mat[3] - mat[1] * mat[2])) || 1;
    const pxPerWorld = (GRID_SIZE - 1) / Math.max(vbW, vbH);
    const vectorEffectNonScaling = attrs["vector-effect"] === "non-scaling-stroke";
    const strokePx = Math.max(0.9, strokeWidth * (vectorEffectNonScaling ? 0.85 : matScale * pxPerWorld));

    const toGrid = (x: number, y: number): [number, number] => {
      const [wx, wy] = applyMat(mat, x, y);
      return worldToGrid(canvas, wx, wy);
    };

    if (tag === "rect") {
      const x = Number(attrs["x"] ?? 0);
      const y = Number(attrs["y"] ?? 0);
      const w = Number(attrs["width"] ?? 0);
      const h = Number(attrs["height"] ?? 0);
      if (w > 0 && h > 0) {
        const pts: [number, number][] = [toGrid(x, y), toGrid(x + w, y), toGrid(x + w, y + h), toGrid(x, y + h)];
        rasterizePolygon(canvas, pts, fill, stroke, strokePx, true);
      }
    } else if (tag === "circle") {
      const cx = Number(attrs["cx"] ?? 0);
      const cy = Number(attrs["cy"] ?? 0);
      const r = Number(attrs["r"] ?? 0);
      if (r > 0) {
        const segs = 28;
        const pts: [number, number][] = [];
        for (let i = 0; i < segs; i++) {
          const ang = (i / segs) * Math.PI * 2;
          pts.push(toGrid(cx + r * Math.cos(ang), cy + r * Math.sin(ang)));
        }
        rasterizePolygon(canvas, pts, fill, stroke, strokePx, true);
      }
    } else if (tag === "ellipse") {
      const cx = Number(attrs["cx"] ?? 0);
      const cy = Number(attrs["cy"] ?? 0);
      const rx = Number(attrs["rx"] ?? 0);
      const ry = Number(attrs["ry"] ?? 0);
      if (rx > 0 && ry > 0) {
        const segs = 28;
        const pts: [number, number][] = [];
        for (let i = 0; i < segs; i++) {
          const ang = (i / segs) * Math.PI * 2;
          pts.push(toGrid(cx + rx * Math.cos(ang), cy + ry * Math.sin(ang)));
        }
        rasterizePolygon(canvas, pts, fill, stroke, strokePx, true);
      }
    } else if (tag === "line") {
      const x1 = Number(attrs["x1"] ?? 0);
      const y1 = Number(attrs["y1"] ?? 0);
      const x2 = Number(attrs["x2"] ?? 0);
      const y2 = Number(attrs["y2"] ?? 0);
      if (stroke && stroke[3] > 0) {
        const [gx1, gy1] = toGrid(x1, y1);
        const [gx2, gy2] = toGrid(x2, y2);
        rasterizeSegment(canvas, gx1, gy1, gx2, gy2, strokePx, stroke);
      }
    } else if (tag === "polyline") {
      const pts = parsePointsList(attrs["points"]).map(([x, y]) => toGrid(x, y));
      rasterizePolygon(canvas, pts, fill, stroke, strokePx, false);
    } else if (tag === "polygon") {
      const pts = parsePointsList(attrs["points"]).map(([x, y]) => toGrid(x, y));
      rasterizePolygon(canvas, pts, fill, stroke, strokePx, true);
    } else if (tag === "path" && attrs["d"]) {
      const subpaths = tessellateSvgPath(attrs["d"]);
      for (const sp of subpaths) {
        const pts = sp.points.map(([x, y]) => toGrid(x, y));
        rasterizePolygon(canvas, pts, fill, stroke, strokePx, sp.closed);
      }
    }
  }

  return canvas;
}

/**
 * Deterministic spatial density rasterizer + active-window SSIM-like similarity scorer in [0, 1].
 */
export function computeSvgVisualSimilarity(svgA: string, svgB: string): number {
  if (svgA === svgB) return 1.0;

  const ca = rasterizeSvgToGrid(svgA);
  const cb = rasterizeSvgToGrid(svgB);

  let identicalPixels = true;
  for (let i = 0; i < PIXEL_COUNT; i++) {
    if (
      Math.abs(ca.r[i]! - cb.r[i]!) > 1e-6 ||
      Math.abs(ca.g[i]! - cb.g[i]!) > 1e-6 ||
      Math.abs(ca.b[i]! - cb.b[i]!) > 1e-6 ||
      Math.abs(ca.density[i]! - cb.density[i]!) > 1e-6
    ) {
      identicalPixels = false;
      break;
    }
  }
  if (identicalPixels) return 1.0;

  const channelsA = [ca.r, ca.g, ca.b, ca.density] as const;
  const channelsB = [cb.r, cb.g, cb.b, cb.density] as const;

  const winSize = 8;
  const stride = 4;
  const C1 = 0.0001;
  const C2 = 0.0009;

  let weightedScoreSum = 0;
  let totalInkWeight = 0;

  for (let wy = 0; wy <= GRID_SIZE - winSize; wy += stride) {
    for (let wx = 0; wx <= GRID_SIZE - winSize; wx += stride) {
      let inkA = 0;
      let inkB = 0;
      for (let dy = 0; dy < winSize; dy++) {
        const row = (wy + dy) * GRID_SIZE + wx;
        for (let dx = 0; dx < winSize; dx++) {
          inkA += ca.density[row + dx]!;
          inkB += cb.density[row + dx]!;
        }
      }
      const inkWeight = Math.max(inkA, inkB);
      if (inkWeight <= 0.25) continue;

      let winSsimSum = 0;
      let winSsimMin = 1;
      const n = winSize * winSize;

      for (let c = 0; c < 4; c++) {
        const arrA = channelsA[c]!;
        const arrB = channelsB[c]!;
        let sumA = 0;
        let sumB = 0;
        for (let dy = 0; dy < winSize; dy++) {
          const row = (wy + dy) * GRID_SIZE + wx;
          for (let dx = 0; dx < winSize; dx++) {
            sumA += arrA[row + dx]!;
            sumB += arrB[row + dx]!;
          }
        }
        const muA = sumA / n;
        const muB = sumB / n;

        let varA = 0;
        let varB = 0;
        let covAB = 0;
        for (let dy = 0; dy < winSize; dy++) {
          const row = (wy + dy) * GRID_SIZE + wx;
          for (let dx = 0; dx < winSize; dx++) {
            const da = arrA[row + dx]! - muA;
            const db = arrB[row + dx]! - muB;
            varA += da * da;
            varB += db * db;
            covAB += da * db;
          }
        }
        varA /= n;
        varB /= n;
        covAB /= n;

        const num = (2 * muA * muB + C1) * (2 * covAB + C2);
        const den = (muA * muA + muB * muB + C1) * (varA + varB + C2);
        const ssimC = Math.max(0, Math.min(1, den > 0 ? num / den : 1));
        winSsimSum += ssimC;
        if (ssimC < winSsimMin) winSsimMin = ssimC;
      }

      const winScore = 0.65 * (winSsimSum / 4) + 0.35 * winSsimMin;
      const w = Math.sqrt(inkWeight);
      weightedScoreSum += w * winScore;
      totalInkWeight += w;
    }
  }

  if (totalInkWeight <= 1e-6) return 1.0;
  return Math.max(0, Math.min(1, weightedScoreSum / totalInkWeight));
}
