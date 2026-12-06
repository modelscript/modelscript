// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — Engineering Domain SVG Builders for:
 *   1. OpenSees Structural Frames (undeformed + scaled deformed mesh, supports, loads)
 *   2. LandXML Horizontal Alignments (centerline lines/curves, station ticks, north arrow)
 *   3. IEEE 1801 UPF Power Domains (domain containers, switches, isolation/level-shifters)
 */

import { escapeXml } from "./utils/xml.js";

// ── 1. OpenSees Structural Frame SVG ────────────────────────────────────

export interface OpenSeesFrameModelLike {
  nodes: ReadonlyArray<{ tag: number; coords: readonly number[] }>;
  fixes: ReadonlyArray<{ nodeTag: number; dofs: readonly number[] }>;
  elements: ReadonlyArray<{ tag: number; type: string; nodes: readonly number[] }>;
  patterns?: ReadonlyArray<{ loads: ReadonlyArray<{ nodeTag: number; forces: readonly number[] }> }>;
}

export interface OpenSeesStaticResultLike {
  displacements: Record<number, readonly number[]>;
  elementForces?: ReadonlyArray<{ elementTag: number; axialForce: number }>;
  maxDisplacement: number;
}

export function buildOpenSeesFrameSvg(
  model: OpenSeesFrameModelLike,
  result?: OpenSeesStaticResultLike,
  opts?: { width?: number; height?: number; deformationScale?: number; title?: string },
): string {
  const width = opts?.width ?? 640;
  const height = opts?.height ?? 420;
  const pad = 56;
  const nodeMap = new Map(model.nodes.map((n) => [n.tag, n]));

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of model.nodes) {
    const x = n.coords[0] ?? 0;
    const y = n.coords[1] ?? 0;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const spanX = Math.max(1e-3, maxX - minX);
  const spanY = Math.max(1e-3, maxY - minY);
  const scale = Math.min((width - 2 * pad) / spanX, (height - 2 * pad) / spanY);
  const tx = (x: number) => pad + (x - minX) * scale;
  const ty = (y: number) => height - pad - (y - minY) * scale;

  const autoDefScale =
    result && result.maxDisplacement > 1e-12 ? (0.12 * Math.max(spanX, spanY)) / result.maxDisplacement : 0;
  const defScale = opts?.deformationScale ?? autoDefScale;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#0f172a" />`,
    `<text x="16" y="26" fill="#e2e8f0" font-family="monospace" font-size="14" font-weight="bold">${escapeXml(opts?.title ?? "OpenSees Structural Model")}</text>`,
  ];

  // Undeformed members
  const forceMap = new Map(result?.elementForces?.map((e) => [e.elementTag, e.axialForce]) ?? []);
  for (const el of model.elements) {
    const nI = nodeMap.get(el.nodes[0]!);
    const nJ = nodeMap.get(el.nodes[1]!);
    if (!nI || !nJ) continue;
    const x1 = tx(nI.coords[0] ?? 0);
    const y1 = ty(nI.coords[1] ?? 0);
    const x2 = tx(nJ.coords[0] ?? 0);
    const y2 = ty(nJ.coords[1] ?? 0);
    const af = forceMap.get(el.tag);
    const stroke = af === undefined ? "#64748b" : af > 0 ? "#38bdf8" : af < 0 ? "#f87171" : "#94a3b8";
    parts.push(
      `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${stroke}" stroke-width="3" ${result ? 'stroke-dasharray="4 3" opacity="0.55"' : ""} />`,
    );

    if (result && defScale > 0) {
      const dI = result.displacements[nI.tag] ?? [0, 0];
      const dJ = result.displacements[nJ.tag] ?? [0, 0];
      const dx1 = tx((nI.coords[0] ?? 0) + (dI[0] ?? 0) * defScale);
      const dy1 = ty((nI.coords[1] ?? 0) + (dI[1] ?? 0) * defScale);
      const dx2 = tx((nJ.coords[0] ?? 0) + (dJ[0] ?? 0) * defScale);
      const dy2 = ty((nJ.coords[1] ?? 0) + (dJ[1] ?? 0) * defScale);
      parts.push(
        `<line x1="${dx1.toFixed(1)}" y1="${dy1.toFixed(1)}" x2="${dx2.toFixed(1)}" y2="${dy2.toFixed(1)}" stroke="#22d3ee" stroke-width="3" />`,
      );
    }
  }

  // Supports
  for (const f of model.fixes) {
    const n = nodeMap.get(f.nodeTag);
    if (!n) continue;
    const x = tx(n.coords[0] ?? 0);
    const y = ty(n.coords[1] ?? 0);
    parts.push(
      `<polygon points="${x.toFixed(1)},${y.toFixed(1)} ${(x - 8).toFixed(1)},${(y + 12).toFixed(1)} ${(x + 8).toFixed(1)},${(y + 12).toFixed(1)}" fill="#f59e0b" />`,
    );
  }

  // Nodal loads
  for (const p of model.patterns ?? []) {
    for (const l of p.loads) {
      const n = nodeMap.get(l.nodeTag);
      if (!n) continue;
      const x = tx(n.coords[0] ?? 0);
      const y = ty(n.coords[1] ?? 0);
      const fx = l.forces[0] ?? 0;
      const fy = l.forces[1] ?? 0;
      const mag = Math.hypot(fx, fy);
      if (mag > 0) {
        const ux = (fx / mag) * 26;
        const uy = -(fy / mag) * 26;
        parts.push(
          `<line x1="${(x - ux).toFixed(1)}" y1="${(y - uy).toFixed(1)}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#fbbf24" stroke-width="2.5" />`,
        );
      }
    }
  }

  // Nodes
  for (const n of model.nodes) {
    const x = tx(n.coords[0] ?? 0);
    const y = ty(n.coords[1] ?? 0);
    parts.push(
      `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4.5" fill="#f8fafc" stroke="#0284c7" stroke-width="1.5" />`,
    );
  }

  parts.push("</svg>");
  return parts.join("\n");
}

// ── 2. LandXML Horizontal Alignment SVG ─────────────────────────────────

export interface LandXmlAlignmentLike {
  name: string;
  staStart: number;
  coordGeom: ReadonlyArray<{
    kind: "Line" | "Curve" | "Spiral";
    start: readonly [number, number];
    end: readonly [number, number];
    center?: readonly [number, number];
    radius?: number;
    rot?: "cw" | "ccw";
  }>;
}

export function buildLandXmlAlignmentSvg(
  alignment: LandXmlAlignmentLike,
  opts?: { width?: number; height?: number },
): string {
  const width = opts?.width ?? 640;
  const height = opts?.height ?? 400;
  const pad = 48;

  let minE = Infinity;
  let maxE = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  for (const g of alignment.coordGeom) {
    for (const pt of [g.start, g.end]) {
      minN = Math.min(minN, pt[0]);
      maxN = Math.max(maxN, pt[0]);
      minE = Math.min(minE, pt[1]);
      maxE = Math.max(maxE, pt[1]);
    }
  }
  const scale = Math.min(
    (width - 2 * pad) / Math.max(1e-3, maxE - minE),
    (height - 2 * pad) / Math.max(1e-3, maxN - minN),
  );
  const tx = (e: number) => pad + (e - minE) * scale;
  const ty = (n: number) => height - pad - (n - minN) * scale;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#0f172a" />`,
    `<text x="16" y="26" fill="#e2e8f0" font-family="monospace" font-size="14" font-weight="bold">Alignment: ${escapeXml(alignment.name)} (Sta ${alignment.staStart})</text>`,
  ];

  for (const g of alignment.coordGeom) {
    const x1 = tx(g.start[1]);
    const y1 = ty(g.start[0]);
    const x2 = tx(g.end[1]);
    const y2 = ty(g.end[0]);
    if (g.kind === "Curve" && g.radius) {
      const rPx = g.radius * scale;
      const sweep = g.rot === "ccw" ? 0 : 1;
      parts.push(
        `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rPx.toFixed(1)} ${rPx.toFixed(1)} 0 0 ${sweep} ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="#38bdf8" stroke-width="3" />`,
      );
    } else {
      parts.push(
        `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#34d399" stroke-width="3" />`,
      );
    }
    parts.push(`<circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="4" fill="#fbbf24" />`);
    parts.push(`<circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="4" fill="#fbbf24" />`);
  }

  parts.push("</svg>");
  return parts.join("\n");
}

// ── 3. IEEE 1801 UPF Power Domain Architecture SVG ───────────────────────

export interface UpfPowerIntentLike {
  domains: ReadonlyArray<{
    name: string;
    primaryPowerNet?: string;
    switchable?: boolean;
    nominalVoltage?: number;
  }>;
  isolations: ReadonlyArray<{ name: string; domain: string }>;
  levelShifters: ReadonlyArray<{ name: string; domain: string }>;
}

export interface UpfCrossingLike {
  sourceDomain: string;
  sinkDomain: string;
  signal: string;
}

export function buildUpfPowerDomainSvg(
  intent: UpfPowerIntentLike,
  crossings: readonly UpfCrossingLike[] = [],
  opts?: { width?: number; height?: number },
): string {
  const n = Math.max(1, intent.domains.length);
  const width = opts?.width ?? Math.max(520, n * 210 + 60);
  const height = opts?.height ?? 300;
  const boxW = 170;
  const boxH = 140;
  const gap = 36;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#0f172a" />`,
    `<text x="16" y="26" fill="#e2e8f0" font-family="monospace" font-size="14" font-weight="bold">IEEE 1801 UPF Power Domain Architecture</text>`,
  ];

  const centers = new Map<string, [number, number]>();
  intent.domains.forEach((d, idx) => {
    const x = 32 + idx * (boxW + gap);
    const y = 64;
    centers.set(d.name, [x + boxW / 2, y + boxH / 2]);
    const border = d.switchable ? "#f59e0b" : "#38bdf8";
    const voltLabel = d.nominalVoltage !== undefined ? `${d.nominalVoltage}V` : (d.primaryPowerNet ?? "VDD");
    const hasIso = intent.isolations.some((i) => i.domain === d.name);
    const hasLs = intent.levelShifters.some((l) => l.domain === d.name);
    parts.push(
      `<rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="8" fill="#1e293b" stroke="${border}" stroke-width="2.5" ${d.switchable ? 'stroke-dasharray="6 3"' : ""} />`,
      `<text x="${x + 12}" y="${y + 24}" fill="#f8fafc" font-family="monospace" font-size="13" font-weight="bold">${escapeXml(d.name)}</text>`,
      `<text x="${x + 12}" y="${y + 44}" fill="#94a3b8" font-family="monospace" font-size="11">${escapeXml(voltLabel)} ${d.switchable ? "(Switchable)" : "(AON)"}</text>`,
      `<text x="${x + 12}" y="${y + 74}" fill="#34d399" font-family="monospace" font-size="11">ISO: ${hasIso ? "YES" : "NO"} | LS: ${hasLs ? "YES" : "NO"}</text>`,
    );
  });

  crossings.forEach((c, idx) => {
    const p1 = centers.get(c.sourceDomain);
    const p2 = centers.get(c.sinkDomain);
    if (!p1 || !p2) return;
    const y = 232 + idx * 22;
    parts.push(
      `<line x1="${p1[0]}" y1="${y}" x2="${p2[0]}" y2="${y}" stroke="#c084fc" stroke-width="2" />`,
      `<text x="${Math.min(p1[0], p2[0]) + 10}" y="${y - 5}" fill="#e9d5ff" font-family="monospace" font-size="11">${escapeXml(c.signal)} (${escapeXml(c.sourceDomain)} -> ${escapeXml(c.sinkDomain)})</text>`,
    );
  });

  parts.push("</svg>");
  return parts.join("\n");
}
