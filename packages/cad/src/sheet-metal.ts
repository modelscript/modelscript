// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Sheet Metal Bend Allowance, Unfolding & Flat Pattern DXF/SVG Export.
 */

export type SheetMetalEdgeSide = "north" | "south" | "east" | "west";

export interface SheetMetalFlangeSpec {
  readonly id: string;
  readonly side: SheetMetalEdgeSide;
  readonly length: number;
  readonly angleDeg: number;
  readonly bendRadius: number;
  readonly direction: "up" | "down";
}

export interface SheetMetalBendLine {
  readonly flangeId: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly angleDeg: number;
  readonly radius: number;
  readonly bendAllowance: number;
  readonly direction: "up" | "down";
}

export interface SheetMetalFlatPattern {
  readonly thickness: number;
  readonly kFactor: number;
  readonly baseWidth: number;
  readonly baseHeight: number;
  readonly totalWidth: number;
  readonly totalHeight: number;
  readonly outerPolygons: readonly (readonly (readonly [number, number])[])[];
  readonly bendLines: readonly SheetMetalBendLine[];
}

/**
 * Standard K-factor Bend Allowance formula:
 * $BA = \frac{\pi}{180} \cdot |\theta| \cdot (R + K \cdot t)$
 */
export function computeBendAllowance(angleDeg: number, bendRadius: number, thickness: number, kFactor = 0.44): number {
  const rad = (Math.abs(angleDeg) * Math.PI) / 180;
  return rad * (Math.max(0, bendRadius) + Math.max(0, kFactor) * Math.max(0.01, thickness));
}

/** Outside-setback Bend Deduction: $BD = 2 (R + t) \tan(|\theta| / 2) - BA$. */
export function computeBendDeduction(angleDeg: number, bendRadius: number, thickness: number, kFactor = 0.44): number {
  const halfRad = ((Math.abs(angleDeg) * Math.PI) / 180) * 0.5;
  const ossb = (Math.max(0, bendRadius) + Math.max(0.01, thickness)) * Math.tan(halfRad);
  const ba = computeBendAllowance(angleDeg, bendRadius, thickness, kFactor);
  return 2 * ossb - ba;
}

/**
 * Unfolds a base rectangular flange plus up to 4 edge flanges into a flat blank
 * with bend allowance extensions and annotated bend lines.
 */
export function unfoldSheetMetalToFlatPattern(
  baseWidth: number,
  baseHeight: number,
  thickness: number,
  flanges: readonly SheetMetalFlangeSpec[],
  kFactor = 0.44,
): SheetMetalFlatPattern {
  const hw = baseWidth * 0.5;
  const hh = baseHeight * 0.5;

  let minX = -hw;
  let maxX = hw;
  let minY = -hh;
  let maxY = hh;

  const polygons: [number, number][][] = [
    [
      [-hw, -hh],
      [hw, -hh],
      [hw, hh],
      [-hw, hh],
    ],
  ];
  const bendLines: SheetMetalBendLine[] = [];

  for (const f of flanges) {
    const ba = computeBendAllowance(f.angleDeg, f.bendRadius, thickness, kFactor);
    const flatExt = Math.max(0, f.length) + ba;
    if (f.side === "north") {
      bendLines.push({
        flangeId: f.id,
        x1: -hw,
        y1: hh,
        x2: hw,
        y2: hh,
        angleDeg: f.angleDeg,
        radius: f.bendRadius,
        bendAllowance: ba,
        direction: f.direction,
      });
      polygons.push([
        [-hw, hh],
        [hw, hh],
        [hw, hh + flatExt],
        [-hw, hh + flatExt],
      ]);
      maxY = Math.max(maxY, hh + flatExt);
    } else if (f.side === "south") {
      bendLines.push({
        flangeId: f.id,
        x1: -hw,
        y1: -hh,
        x2: hw,
        y2: -hh,
        angleDeg: f.angleDeg,
        radius: f.bendRadius,
        bendAllowance: ba,
        direction: f.direction,
      });
      polygons.push([
        [-hw, -hh - flatExt],
        [hw, -hh - flatExt],
        [hw, -hh],
        [-hw, -hh],
      ]);
      minY = Math.min(minY, -hh - flatExt);
    } else if (f.side === "east") {
      bendLines.push({
        flangeId: f.id,
        x1: hw,
        y1: -hh,
        x2: hw,
        y2: hh,
        angleDeg: f.angleDeg,
        radius: f.bendRadius,
        bendAllowance: ba,
        direction: f.direction,
      });
      polygons.push([
        [hw, -hh],
        [hw + flatExt, -hh],
        [hw + flatExt, hh],
        [hw, hh],
      ]);
      maxX = Math.max(maxX, hw + flatExt);
    } else if (f.side === "west") {
      bendLines.push({
        flangeId: f.id,
        x1: -hw,
        y1: -hh,
        x2: -hw,
        y2: hh,
        angleDeg: f.angleDeg,
        radius: f.bendRadius,
        bendAllowance: ba,
        direction: f.direction,
      });
      polygons.push([
        [-hw - flatExt, -hh],
        [-hw, -hh],
        [-hw, hh],
        [-hw - flatExt, hh],
      ]);
      minX = Math.min(minX, -hw - flatExt);
    }
  }

  return {
    thickness,
    kFactor,
    baseWidth,
    baseHeight,
    totalWidth: maxX - minX,
    totalHeight: maxY - minY,
    outerPolygons: polygons,
    bendLines,
  };
}

export function exportFlatPatternToSvg(pattern: SheetMetalFlatPattern): string {
  const pad = 10;
  const w = pattern.totalWidth + pad * 2;
  const h = pattern.totalHeight + pad * 2;
  const minX = -w * 0.5;
  const minY = -h * 0.5;
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX.toFixed(2)} ${minY.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)}">`,
  ];
  for (const poly of pattern.outerPolygons) {
    const pts = poly.map(([x, y]) => `${x.toFixed(2)},${(-y).toFixed(2)}`).join(" ");
    lines.push(`  <polygon points="${pts}" fill="none" stroke="#0f172a" stroke-width="0.6" />`);
  }
  for (const bl of pattern.bendLines) {
    const col = bl.direction === "up" ? "#16a34a" : "#dc2626";
    lines.push(
      `  <line x1="${bl.x1.toFixed(2)}" y1="${(-bl.y1).toFixed(2)}" x2="${bl.x2.toFixed(2)}" y2="${(-bl.y2).toFixed(2)}" stroke="${col}" stroke-width="0.5" stroke-dasharray="3,1.5" />`,
    );
  }
  lines.push("</svg>");
  return lines.join("\n");
}

export function exportFlatPatternToDxf(pattern: SheetMetalFlatPattern): string {
  const out = ["0", "SECTION", "2", "ENTITIES"];
  for (const poly of pattern.outerPolygons) {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      out.push(
        "0",
        "LINE",
        "8",
        "CUT",
        "10",
        a[0].toFixed(4),
        "20",
        a[1].toFixed(4),
        "30",
        "0",
        "11",
        b[0].toFixed(4),
        "21",
        b[1].toFixed(4),
        "31",
        "0",
      );
    }
  }
  for (const bl of pattern.bendLines) {
    out.push(
      "0",
      "LINE",
      "8",
      `BEND_${bl.direction.toUpperCase()}`,
      "10",
      bl.x1.toFixed(4),
      "20",
      bl.y1.toFixed(4),
      "30",
      "0",
      "11",
      bl.x2.toFixed(4),
      "21",
      bl.y2.toFixed(4),
      "31",
      "0",
    );
  }
  out.push("0", "ENDSEC", "0", "EOF");
  return out.join("\n");
}
