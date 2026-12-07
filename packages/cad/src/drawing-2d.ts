// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Associative 2D Engineering Drawings (HLR Views, Auto-Dimensions, SVG/DXF/PDF).
 */

import type { ManifoldSurfaceMesh } from "./manifold-worker.js";
import type { BrepSubShapeTopology, Vec3 } from "./types.js";

export type DrawingViewKind = "front" | "top" | "right" | "iso" | "section";

export interface DrawingLine2D {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly layer: "visible" | "hidden" | "centerline" | "dimension";
}

export interface DrawingDimension2D {
  readonly id: string;
  readonly view: DrawingViewKind;
  readonly label: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly offset: number;
}

export interface ProjectedDrawingView {
  readonly kind: DrawingViewKind;
  readonly label: string;
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
  readonly lines: readonly DrawingLine2D[];
  readonly dimensions: readonly DrawingDimension2D[];
}

export interface DrawingSheet2D {
  readonly title: string;
  readonly scale: number;
  readonly sheetWidth: number;
  readonly sheetHeight: number;
  readonly views: readonly ProjectedDrawingView[];
  readonly boundingSize: Vec3;
}

export interface DrawingSheetOptions {
  readonly title?: string | undefined;
  readonly scale?: number | undefined;
  readonly views?: readonly DrawingViewKind[] | undefined;
  readonly includeHiddenLines?: boolean | undefined;
}

function projectPoint(p: Vec3, view: DrawingViewKind): { u: number; v: number; depth: number } {
  switch (view) {
    case "front":
      return { u: p[0], v: p[2], depth: p[1] };
    case "top":
      return { u: p[0], v: p[1], depth: p[2] };
    case "right":
      return { u: p[1], v: p[2], depth: p[0] };
    case "section":
      return { u: p[0], v: p[2], depth: p[1] };
    case "iso": {
      const cos30 = Math.cos(Math.PI / 6);
      const sin30 = 0.5;
      const u = (p[0] - p[1]) * cos30;
      const v = p[2] - (p[0] + p[1]) * sin30;
      const depth = p[0] + p[1] + p[2];
      return { u, v, depth };
    }
  }
}

function computeViewDirection(view: DrawingViewKind): Vec3 {
  switch (view) {
    case "front":
      return [0, 1, 0];
    case "top":
      return [0, 0, 1];
    case "right":
      return [1, 0, 0];
    case "section":
      return [0, 1, 0];
    case "iso": {
      const inv = 1 / Math.sqrt(3);
      return [inv, inv, inv];
    }
  }
}

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

/**
 * Generates an associative multi-view 2D engineering drawing sheet from a 3D mesh
 * and optional {@link BrepSubShapeTopology}.
 */
export function generateDrawingSheet2D(
  mesh: ManifoldSurfaceMesh,
  topo?: BrepSubShapeTopology | undefined,
  options?: DrawingSheetOptions | undefined,
): DrawingSheet2D {
  const title = options?.title ?? topo?.featureId ?? "ModelScript Drawing";
  const scale = options?.scale ?? 1;
  const viewKinds: readonly DrawingViewKind[] = options?.views ?? ["front", "top", "right", "iso"];
  const includeHidden = options?.includeHiddenLines ?? true;

  const verts = mesh.vertices;
  const indices = mesh.indices;

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < verts.length; i += 3) {
    const x = verts[i]!;
    const y = verts[i + 1]!;
    const z = verts[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const cx = Number.isFinite(minX) ? (minX + maxX) * 0.5 : 0;
  const cy = Number.isFinite(minY) ? (minY + maxY) * 0.5 : 0;
  const cz = Number.isFinite(minZ) ? (minZ + maxZ) * 0.5 : 0;
  const size: Vec3 = Number.isFinite(minX) ? [maxX - minX, maxY - minY, maxZ - minZ] : [0, 0, 0];

  // Collect sharp/crease & boundary edges by triangle normal dihedral
  interface TriEdgeInfo {
    a: number;
    b: number;
    normals: Vec3[];
  }
  const edgeMap = new Map<string, TriEdgeInfo>();
  const triNormals: Vec3[] = [];

  for (let t = 0; t + 2 < indices.length; t += 3) {
    const ia = indices[t]!;
    const ib = indices[t + 1]!;
    const ic = indices[t + 2]!;
    const ax = verts[ia * 3]!,
      ay = verts[ia * 3 + 1]!,
      az = verts[ia * 3 + 2]!;
    const bx = verts[ib * 3]!,
      by = verts[ib * 3 + 1]!,
      bz = verts[ib * 3 + 2]!;
    const d1x = bx - ax,
      d1y = by - ay,
      d1z = bz - az;
    const cx0 = verts[ic * 3]!,
      cy0 = verts[ic * 3 + 1]!,
      cz0 = verts[ic * 3 + 2]!;
    const d2x = cx0 - ax,
      d2y = cy0 - ay,
      d2z = cz0 - az;
    const nx = d1y * d2z - d1z * d2y;
    const ny = d1z * d2x - d1x * d2z;
    const nz = d1x * d2y - d1y * d2x;
    const nlen = Math.hypot(nx, ny, nz) || 1;
    const n: Vec3 = [nx / nlen, ny / nlen, nz / nlen];
    triNormals.push(n);

    for (const [u, v] of [
      [ia, ib],
      [ib, ic],
      [ic, ia],
    ] as const) {
      const k = edgeKey(u, v);
      let entry = edgeMap.get(k);
      if (!entry) {
        entry = { a: u, b: v, normals: [] };
        edgeMap.set(k, entry);
      }
      entry.normals.push(n);
    }
  }

  const sheetWidth = 420;
  const sheetHeight = 297;
  const cellSlots: Record<DrawingViewKind, { ox: number; oy: number }> = {
    front: { ox: 105, oy: 195 },
    top: { ox: 105, oy: 85 },
    right: { ox: 270, oy: 195 },
    iso: { ox: 270, oy: 85 },
    section: { ox: 345, oy: 195 },
  };

  const views: ProjectedDrawingView[] = [];

  for (const kind of viewKinds) {
    const viewDir = computeViewDirection(kind);
    const lines: DrawingLine2D[] = [];
    const dimensions: DrawingDimension2D[] = [];

    let uMin = Infinity,
      uMax = -Infinity,
      vMin = Infinity,
      vMax = -Infinity;

    for (const entry of edgeMap.values()) {
      const n0 = entry.normals[0]!;
      const n1 = entry.normals[1];
      const dot0 = n0[0] * viewDir[0] + n0[1] * viewDir[1] + n0[2] * viewDir[2];
      const dot1 = n1 ? n1[0] * viewDir[0] + n1[1] * viewDir[1] + n1[2] * viewDir[2] : -dot0;

      const dihedral = n1 ? n0[0] * n1[0] + n0[1] * n1[1] + n0[2] * n1[2] : 0;
      const isSharp = !n1 || dihedral < 0.94;
      const isSilhouette = n1 !== undefined && dot0 * dot1 <= 0;
      if (!isSharp && !isSilhouette) continue;

      const pa: Vec3 = [verts[entry.a * 3]! - cx, verts[entry.a * 3 + 1]! - cy, verts[entry.a * 3 + 2]! - cz];
      const pb: Vec3 = [verts[entry.b * 3]! - cx, verts[entry.b * 3 + 1]! - cy, verts[entry.b * 3 + 2]! - cz];
      const qa = projectPoint(pa, kind);
      const qb = projectPoint(pb, kind);

      const frontFacing = dot0 > -1e-4 || (n1 !== undefined && dot1 > -1e-4);
      if (!frontFacing && !includeHidden) continue;

      const x1 = qa.u * scale;
      const y1 = qa.v * scale;
      const x2 = qb.u * scale;
      const y2 = qb.v * scale;
      if (Math.min(x1, x2) < uMin) uMin = Math.min(x1, x2);
      if (Math.max(x1, x2) > uMax) uMax = Math.max(x1, x2);
      if (Math.min(y1, y2) < vMin) vMin = Math.min(y1, y2);
      if (Math.max(y1, y2) > vMax) vMax = Math.max(y1, y2);

      lines.push({
        x1,
        y1,
        x2,
        y2,
        layer: frontFacing ? "visible" : "hidden",
      });
    }

    if (!Number.isFinite(uMin)) {
      uMin = -10;
      uMax = 10;
      vMin = -10;
      vMax = 10;
    }

    const w = uMax - uMin;
    const h = vMax - vMin;

    // Auto overall width & height dimensions for orthogonal views
    if (kind !== "iso" && w > 1e-3 && h > 1e-3) {
      dimensions.push({
        id: `${kind}_width`,
        view: kind,
        label: `${(w / scale).toFixed(2)}`,
        x1: uMin,
        y1: vMin,
        x2: uMax,
        y2: vMin,
        offset: -12,
      });
      dimensions.push({
        id: `${kind}_height`,
        view: kind,
        label: `${(h / scale).toFixed(2)}`,
        x1: uMax,
        y1: vMin,
        x2: uMax,
        y2: vMax,
        offset: 12,
      });
    }

    // Centerlines for cylindrical holes/bosses
    if (topo) {
      for (const f of topo.faces) {
        if (f.surfaceKind === "cylinder" && f.radius) {
          const p = projectPoint([f.centroid[0] - cx, f.centroid[1] - cy, f.centroid[2] - cz], kind);
          const r = f.radius * scale;
          lines.push({
            x1: p.u * scale - r * 1.3,
            y1: p.v * scale,
            x2: p.u * scale + r * 1.3,
            y2: p.v * scale,
            layer: "centerline",
          });
          lines.push({
            x1: p.u * scale,
            y1: p.v * scale - r * 1.3,
            x2: p.u * scale,
            y2: p.v * scale + r * 1.3,
            layer: "centerline",
          });
        }
      }
    }

    const slot = cellSlots[kind];
    views.push({
      kind,
      label: kind.toUpperCase(),
      originX: slot.ox,
      originY: slot.oy,
      width: w,
      height: h,
      lines,
      dimensions,
    });
  }

  return {
    title,
    scale,
    sheetWidth,
    sheetHeight,
    views,
    boundingSize: size,
  };
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Exports a {@link DrawingSheet2D} to a scaled ISO/ANSI vector SVG sheet. */
export function exportDrawingToSvg(sheet: DrawingSheet2D): string {
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${sheet.sheetWidth} ${sheet.sheetHeight}" width="${sheet.sheetWidth}mm" height="${sheet.sheetHeight}mm">`,
    `  <rect x="0" y="0" width="${sheet.sheetWidth}" height="${sheet.sheetHeight}" fill="#ffffff" />`,
    `  <rect x="10" y="10" width="${sheet.sheetWidth - 20}" height="${sheet.sheetHeight - 20}" fill="none" stroke="#0f172a" stroke-width="0.7" />`,
    `  <rect x="${sheet.sheetWidth - 130}" y="${sheet.sheetHeight - 36}" width="120" height="26" fill="none" stroke="#0f172a" stroke-width="0.6" />`,
    `  <text x="${sheet.sheetWidth - 125}" y="${sheet.sheetHeight - 22}" font-family="sans-serif" font-size="6" font-weight="bold" fill="#0f172a">${escapeXml(sheet.title)}</text>`,
    `  <text x="${sheet.sheetWidth - 125}" y="${sheet.sheetHeight - 14}" font-family="monospace" font-size="4.5" fill="#334155">SCALE ${sheet.scale}:1 | BBOX ${sheet.boundingSize.map((v) => v.toFixed(1)).join("x")}</text>`,
  ];

  for (const view of sheet.views) {
    parts.push(`  <g transform="translate(${view.originX}, ${view.originY}) scale(1, -1)">`);
    for (const ln of view.lines) {
      const stroke =
        ln.layer === "visible"
          ? "#0f172a"
          : ln.layer === "hidden"
            ? "#64748b"
            : ln.layer === "centerline"
              ? "#dc2626"
              : "#0284c7";
      const dash =
        ln.layer === "hidden"
          ? ` stroke-dasharray="2.2,1.4"`
          : ln.layer === "centerline"
            ? ` stroke-dasharray="4,1.2,1,1.2"`
            : "";
      const width = ln.layer === "visible" ? 0.5 : 0.3;
      parts.push(
        `    <line x1="${ln.x1.toFixed(2)}" y1="${ln.y1.toFixed(2)}" x2="${ln.x2.toFixed(2)}" y2="${ln.y2.toFixed(2)}" stroke="${stroke}" stroke-width="${width}"${dash} />`,
      );
    }
    parts.push(`  </g>`);
    parts.push(
      `  <text x="${view.originX}" y="${view.originY + 34}" text-anchor="middle" font-family="sans-serif" font-size="5" fill="#475569">${escapeXml(view.label)}</text>`,
    );
    for (const dim of view.dimensions) {
      const dx1 = view.originX + dim.x1;
      const dy1 = view.originY - dim.y1 - dim.offset;
      const dx2 = view.originX + dim.x2;
      const dy2 = view.originY - dim.y2 - dim.offset;
      const mx = (dx1 + dx2) * 0.5;
      const my = (dy1 + dy2) * 0.5 - 2;
      parts.push(
        `  <line x1="${dx1.toFixed(2)}" y1="${dy1.toFixed(2)}" x2="${dx2.toFixed(2)}" y2="${dy2.toFixed(2)}" stroke="#0284c7" stroke-width="0.35" />`,
      );
      parts.push(
        `  <text x="${mx.toFixed(2)}" y="${my.toFixed(2)}" text-anchor="middle" font-family="monospace" font-size="4.2" fill="#0369a1">${escapeXml(dim.label)}</text>`,
      );
    }
  }

  parts.push(`</svg>`);
  return parts.join("\n");
}

/** Exports a {@link DrawingSheet2D} to valid ASCII R12/AC1009 DXF entities. */
export function exportDrawingToDxf(sheet: DrawingSheet2D): string {
  const out: string[] = [
    "0",
    "SECTION",
    "2",
    "HEADER",
    "9",
    "$ACADVER",
    "1",
    "AC1009",
    "0",
    "ENDSEC",
    "0",
    "SECTION",
    "2",
    "ENTITIES",
  ];

  for (const view of sheet.views) {
    for (const ln of view.lines) {
      out.push(
        "0",
        "LINE",
        "8",
        ln.layer.toUpperCase(),
        "10",
        (view.originX + ln.x1).toFixed(4),
        "20",
        (sheet.sheetHeight - (view.originY - ln.y1)).toFixed(4),
        "30",
        "0.0",
        "11",
        (view.originX + ln.x2).toFixed(4),
        "21",
        (sheet.sheetHeight - (view.originY - ln.y2)).toFixed(4),
        "31",
        "0.0",
      );
    }
  }

  out.push("0", "ENDSEC", "0", "EOF");
  return out.join("\n");
}

/** Exports a {@link DrawingSheet2D} as a valid single-page `%PDF-1.4` vector document. */
export function exportDrawingToPdf(sheet: DrawingSheet2D): string {
  const mmToPt = 72 / 25.4;
  const wPt = (sheet.sheetWidth * mmToPt).toFixed(2);
  const hPt = (sheet.sheetHeight * mmToPt).toFixed(2);
  const ops: string[] = ["0.5 w", "0 0 0 RG"];

  for (const view of sheet.views) {
    for (const ln of view.lines) {
      const x1 = ((view.originX + ln.x1) * mmToPt).toFixed(2);
      const y1 = ((sheet.sheetHeight - (view.originY - ln.y1)) * mmToPt).toFixed(2);
      const x2 = ((view.originX + ln.x2) * mmToPt).toFixed(2);
      const y2 = ((sheet.sheetHeight - (view.originY - ln.y2)) * mmToPt).toFixed(2);
      if (ln.layer === "hidden") ops.push("[3 2] 0 d");
      else if (ln.layer === "centerline") ops.push("[5 2 1 2] 0 d");
      else ops.push("[] 0 d");
      ops.push(`${x1} ${y1} m ${x2} ${y2} l S`);
    }
  }

  const stream = ops.join("\n");
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] /Contents 4 0 R >>\nendobj\n`,
    `4 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const obj of objs) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return pdf;
}
