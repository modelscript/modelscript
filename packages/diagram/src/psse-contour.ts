// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Interpolated Voltage Contour Field (IDW + Marching Squares Isolines)
 * for PSS/E 2D Single-Line Diagrams.
 */

export interface VoltageContourBusPoint {
  x: number;
  y: number;
  vm: number;
}

export interface VoltageContourBounds {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

export interface VoltageContourField {
  cols: number;
  rows: number;
  minX: number;
  minY: number;
  cellW: number;
  cellH: number;
  /** Interpolated p.u. voltage at each grid vertex `(rows + 1) * (cols + 1)`. */
  values: Float64Array;
  /** Influence weight [0..1] at each grid vertex `(rows + 1) * (cols + 1)`. */
  weights: Float64Array;
  minVm: number;
  maxVm: number;
}

export interface IsoContourPath {
  level: number;
  color: string;
  pathD: string;
  labelPos: { x: number; y: number } | null;
}

export interface VoltageContourOptions {
  cols?: number | undefined;
  rows?: number | undefined;
  power?: number | undefined;
  levels?: number[] | undefined;
  clipPathId?: string | undefined;
  isLight?: boolean | undefined;
}

const DEFAULT_LEVELS = [0.95, 0.97, 1.0, 1.03, 1.05];

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Maps a solved bus voltage (p.u.) to an engineering contour color.
 */
export function voltageContourColor(vm: number): string {
  if (vm < 0.92 || vm > 1.08) return "#ef4444"; // Severe violation (red)
  if (vm < 0.95 || vm > 1.05) return "#f97316"; // Violation (orange-red)
  if (vm < 0.97 || vm > 1.03) return "#f59e0b"; // Marginal (amber)
  if (vm >= 0.985 && vm <= 1.015) return "#0ea5e9"; // Tightly nominal (cyan-blue)
  return "#10b981"; // Healthy nominal band (emerald)
}

/**
 * Builds an Inverse Distance Weighted (IDW) voltage contour field over `bounds`.
 */
export function buildVoltageContourField(
  buses: readonly VoltageContourBusPoint[],
  bounds: VoltageContourBounds,
  opts?: VoltageContourOptions,
): VoltageContourField | null {
  const validBuses = buses.filter(
    (b) => Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.vm) && b.vm > 0,
  );
  if (validBuses.length === 0 || bounds.width <= 0 || bounds.height <= 0) {
    return null;
  }

  const cols = clamp(Math.round(opts?.cols ?? 44), 8, 64);
  const rows = clamp(Math.round(opts?.rows ?? 32), 8, 48);
  const power = opts?.power ?? 2;

  const cellW = bounds.width / cols;
  const cellH = bounds.height / rows;
  const vCols = cols + 1;
  const vRows = rows + 1;
  const totalVerts = vCols * vRows;

  const values = new Float64Array(totalVerts);
  const weights = new Float64Array(totalVerts);

  // Estimate characteristic bus spacing so influence radius scales naturally with network density
  let maxInfluenceR = Math.max(180, Math.min(bounds.width, bounds.height) * 0.24);
  if (validBuses.length >= 2) {
    let sumNearest = 0;
    for (let i = 0; i < validBuses.length; i++) {
      const a = validBuses[i]!;
      let minD2 = Infinity;
      for (let j = 0; j < validBuses.length; j++) {
        if (i === j) continue;
        const b = validBuses[j]!;
        const d2 = (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y);
        if (d2 > 1e-4 && d2 < minD2) minD2 = d2;
      }
      if (Number.isFinite(minD2)) sumNearest += Math.sqrt(minD2);
    }
    const avgNearest = sumNearest / validBuses.length;
    if (avgNearest > 0) {
      maxInfluenceR = clamp(avgNearest * 1.6, 150, Math.max(bounds.width, bounds.height) * 0.35);
    }
  }
  const sigma2 = 2 * (maxInfluenceR * 0.55) * (maxInfluenceR * 0.55);

  let minVm = Infinity;
  let maxVm = -Infinity;
  for (const b of validBuses) {
    if (b.vm < minVm) minVm = b.vm;
    if (b.vm > maxVm) maxVm = b.vm;
  }

  for (let r = 0; r < vRows; r++) {
    const py = bounds.minY + r * cellH;
    for (let c = 0; c < vCols; c++) {
      const px = bounds.minX + c * cellW;
      const idx = r * vCols + c;

      let num = 0;
      let den = 0;
      let minD2 = Infinity;
      let exactVm: number | null = null;

      for (let k = 0; k < validBuses.length; k++) {
        const b = validBuses[k]!;
        const dx = px - b.x;
        const dy = py - b.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < minD2) minD2 = d2;
        if (d2 < 1e-6) {
          exactVm = b.vm;
          break;
        }
        const w = power === 2 ? 1 / d2 : 1 / Math.pow(Math.sqrt(d2), power);
        num += w * b.vm;
        den += w;
      }

      const vm = exactVm !== null ? exactVm : den > 0 ? num / den : validBuses[0]!.vm;
      const falloff = Math.exp(-minD2 / sigma2);
      values[idx] = vm;
      weights[idx] = falloff;
    }
  }

  return {
    cols,
    rows,
    minX: bounds.minX,
    minY: bounds.minY,
    cellW,
    cellH,
    values,
    weights,
    minVm,
    maxVm,
  };
}

function interpEdge(
  x1: number,
  y1: number,
  v1: number,
  x2: number,
  y2: number,
  v2: number,
  level: number,
): [number, number] {
  const dv = v2 - v1;
  const t = Math.abs(dv) < 1e-9 ? 0.5 : clamp((level - v1) / dv, 0, 1);
  return [x1 + t * (x2 - x1), y1 + t * (y2 - y1)];
}

/**
 * Extracts Marching-Squares isolines from a `VoltageContourField`.
 */
export function extractIsoContours(
  field: VoltageContourField,
  levels: readonly number[] = DEFAULT_LEVELS,
): IsoContourPath[] {
  if (field.maxVm - field.minVm < 1e-4) {
    return [];
  }

  const vCols = field.cols + 1;
  const results: IsoContourPath[] = [];

  for (const level of levels) {
    if (level <= field.minVm + 1e-4 || level >= field.maxVm - 1e-4) {
      continue;
    }

    const segments: Array<[[number, number], [number, number]]> = [];

    for (let r = 0; r < field.rows; r++) {
      const y0 = field.minY + r * field.cellH;
      const y1 = y0 + field.cellH;
      for (let c = 0; c < field.cols; c++) {
        const iTL = r * vCols + c;
        const iTR = iTL + 1;
        const iBL = (r + 1) * vCols + c;
        const iBR = iBL + 1;

        // Skip contours in completely uninfluenced empty regions
        const avgW = (field.weights[iTL]! + field.weights[iTR]! + field.weights[iBL]! + field.weights[iBR]!) * 0.25;
        if (avgW < 0.14) continue;

        const vTL = field.values[iTL]!;
        const vTR = field.values[iTR]!;
        const vBR = field.values[iBR]!;
        const vBL = field.values[iBL]!;

        let mask = 0;
        if (vTL >= level) mask |= 8;
        if (vTR >= level) mask |= 4;
        if (vBR >= level) mask |= 2;
        if (vBL >= level) mask |= 1;

        if (mask === 0 || mask === 15) continue;

        const x0 = field.minX + c * field.cellW;
        const x1 = x0 + field.cellW;

        const top = (): [number, number] => interpEdge(x0, y0, vTL, x1, y0, vTR, level);
        const right = (): [number, number] => interpEdge(x1, y0, vTR, x1, y1, vBR, level);
        const bottom = (): [number, number] => interpEdge(x0, y1, vBL, x1, y1, vBR, level);
        const left = (): [number, number] => interpEdge(x0, y0, vTL, x0, y1, vBL, level);

        switch (mask) {
          case 1:
          case 14:
            segments.push([left(), bottom()]);
            break;
          case 2:
          case 13:
            segments.push([bottom(), right()]);
            break;
          case 3:
          case 12:
            segments.push([left(), right()]);
            break;
          case 4:
          case 11:
            segments.push([top(), right()]);
            break;
          case 5: {
            const center = (vTL + vTR + vBR + vBL) * 0.25;
            if (center >= level) {
              segments.push([left(), top()]);
              segments.push([bottom(), right()]);
            } else {
              segments.push([left(), bottom()]);
              segments.push([top(), right()]);
            }
            break;
          }
          case 6:
          case 9:
            segments.push([top(), bottom()]);
            break;
          case 7:
          case 8:
            segments.push([left(), top()]);
            break;
          case 10: {
            const center = (vTL + vTR + vBR + vBL) * 0.25;
            if (center >= level) {
              segments.push([top(), right()]);
              segments.push([left(), bottom()]);
            } else {
              segments.push([left(), top()]);
              segments.push([bottom(), right()]);
            }
            break;
          }
        }
      }
    }

    if (segments.length === 0) continue;

    // Chain connected segments into continuous polylines for cleaner dashed rendering
    const used = new Uint8Array(segments.length);
    const keyOf = (pt: [number, number]): string => `${Math.round(pt[0] * 10)}:${Math.round(pt[1] * 10)}`;
    const adj = new Map<string, number[]>();
    for (let i = 0; i < segments.length; i++) {
      const [a, b] = segments[i]!;
      for (const k of [keyOf(a), keyOf(b)]) {
        let list = adj.get(k);
        if (!list) {
          list = [];
          adj.set(k, list);
        }
        list.push(i);
      }
    }

    const polylines: Array<Array<[number, number]>> = [];
    for (let i = 0; i < segments.length; i++) {
      if (used[i]) continue;
      used[i] = 1;
      const [sA, sB] = segments[i]!;
      const chain: Array<[number, number]> = [sA, sB];

      // Extend forward
      while (true) {
        const tailKey = keyOf(chain[chain.length - 1]!);
        const candidates = adj.get(tailKey) ?? [];
        const nextIdx = candidates.find((idx) => !used[idx]);
        if (nextIdx === undefined) break;
        used[nextIdx] = 1;
        const [nA, nB] = segments[nextIdx]!;
        chain.push(keyOf(nA) === tailKey ? nB : nA);
      }
      // Extend backward
      while (true) {
        const headKey = keyOf(chain[0]!);
        const candidates = adj.get(headKey) ?? [];
        const prevIdx = candidates.find((idx) => !used[idx]);
        if (prevIdx === undefined) break;
        used[prevIdx] = 1;
        const [pA, pB] = segments[prevIdx]!;
        chain.unshift(keyOf(pA) === headKey ? pB : pA);
      }

      polylines.push(chain);
    }

    const pathParts: string[] = [];
    let bestChain: Array<[number, number]> | null = null;
    for (const poly of polylines) {
      if (poly.length < 2) continue;
      if (!bestChain || poly.length > bestChain.length) bestChain = poly;
      pathParts.push(
        `M ${poly[0]![0].toFixed(1)} ${poly[0]![1].toFixed(1)} ` +
          poly
            .slice(1)
            .map((p) => `L ${p[0].toFixed(1)} ${p[1].toFixed(1)}`)
            .join(" "),
      );
    }

    if (pathParts.length === 0) continue;
    const midPt = bestChain && bestChain.length >= 2 ? bestChain[Math.floor(bestChain.length / 2)]! : null;

    results.push({
      level,
      color: voltageContourColor(level),
      pathD: pathParts.join(" "),
      labelPos: midPt ? { x: midPt[0], y: midPt[1] } : null,
    });
  }

  return results;
}

/**
 * Renders an SVG `<g id="sld-voltage-heatmap-layer">` with smooth IDW contour bands
 * and Marching-Squares isolines.
 */
export function renderVoltageContourSvg(
  buses: readonly VoltageContourBusPoint[],
  bounds: VoltageContourBounds,
  opts?: VoltageContourOptions,
): string {
  const field = buildVoltageContourField(buses, bounds, opts);
  if (!field) return "";

  const isLight = Boolean(opts?.isLight);
  const clipAttr = opts?.clipPathId ? ` clip-path="url(#${opts.clipPathId})"` : "";
  const vCols = field.cols + 1;
  const maxOpacity = isLight ? 0.24 : 0.28;

  let svg = `  <g id="sld-voltage-heatmap-layer" pointer-events="none"${clipAttr}>\n`;
  svg += `    <g filter="url(#sld-contour-blur)">\n`;

  // Overlap cells by 1px to avoid subpixel seams before Gaussian blur
  const drawW = (field.cellW + 1.2).toFixed(1);
  const drawH = (field.cellH + 1.2).toFixed(1);

  for (let r = 0; r < field.rows; r++) {
    const cy = (field.minY + r * field.cellH).toFixed(1);
    for (let c = 0; c < field.cols; c++) {
      const iTL = r * vCols + c;
      const iTR = iTL + 1;
      const iBL = (r + 1) * vCols + c;
      const iBR = iBL + 1;

      const avgW = (field.weights[iTL]! + field.weights[iTR]! + field.weights[iBL]! + field.weights[iBR]!) * 0.25;
      if (avgW < 0.06) continue;

      const avgVm = (field.values[iTL]! + field.values[iTR]! + field.values[iBL]! + field.values[iBR]!) * 0.25;
      const color = voltageContourColor(avgVm);
      const opacity = clamp(avgW * maxOpacity, 0.02, maxOpacity).toFixed(3);
      const cx = (field.minX + c * field.cellW).toFixed(1);

      svg += `      <rect x="${cx}" y="${cy}" width="${drawW}" height="${drawH}" fill="${color}" fill-opacity="${opacity}" />\n`;
    }
  }
  svg += `    </g>\n`;

  const isoContours = extractIsoContours(field, opts?.levels ?? DEFAULT_LEVELS);
  const labelBg = isLight ? "rgba(255,255,255,0.82)" : "rgba(15,23,42,0.78)";
  for (const iso of isoContours) {
    svg += `    <path d="${iso.pathD}" fill="none" stroke="${iso.color}" stroke-width="1.2" stroke-dasharray="5 4" opacity="0.58" />\n`;
    if (iso.labelPos) {
      const lx = iso.labelPos.x.toFixed(1);
      const labelTxt = `${iso.level.toFixed(2)} pu`;
      svg += `    <rect x="${(iso.labelPos.x - 21).toFixed(1)}" y="${(iso.labelPos.y - 7).toFixed(1)}" width="42" height="13" rx="3" fill="${labelBg}" opacity="0.85" />\n`;
      svg += `    <text x="${lx}" y="${(iso.labelPos.y + 3).toFixed(1)}" text-anchor="middle" fill="${iso.color}" font-family="Inter, system-ui, sans-serif" font-size="8" font-weight="600" style="font-variant-numeric:tabular-nums;" opacity="0.9">${labelTxt}</text>\n`;
    }
  }

  svg += `  </g>\n`;
  return svg;
}
