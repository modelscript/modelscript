// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useMemo, useState } from "react";
import { InspectorTabs } from "./InspectorTabs.js";

export interface ThermoFluidInspectorProps {
  code: string;
  lines: string[];
  colorMode: "dark" | "light";
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
}

export interface FluidNode {
  id: string;
  kind: "junction" | "reservoir" | "tank" | "outfall" | "well";
  elevationM: number;
  demandLps: number;
  headM: number;
  line: number;
}

export interface FluidConduit {
  id: string;
  from: string;
  to: string;
  lengthM: number;
  diameterM: number;
  roughness: number;
  velocityMs: number;
  reynolds: number;
  regime: "Laminar" | "Transitional" | "Turbulent";
  headLossM: number;
  hglStartM: number;
  hglEndM: number;
  line: number;
}

export interface ThermoFluidSummary {
  nodes: FluidNode[];
  conduits: FluidConduit[];
  totalLengthM: number;
  totalHeadLossM: number;
  netMassDemandLps: number;
}

function computeDarcyFrictionFactor(re: number, diameterM: number, roughness: number): number {
  const safeDiam = Math.max(diameterM, 1e-4);
  const epsM = Math.max(1e-6, roughness > 1 ? 0.00015 * (130 / roughness) : roughness);
  if (re < 1e-6) {
    const term = epsM / (3.7 * safeDiam);
    const logVal = Math.log10(Math.max(term, 1e-9));
    return Math.max(0.01, 0.25 / (logVal * logVal));
  }
  if (re < 2300) {
    return Math.min(64, 64 / Math.max(re, 1));
  }
  const term = epsM / (3.7 * safeDiam) + 5.74 / Math.pow(re, 0.9);
  const logVal = Math.log10(Math.max(term, 1e-9));
  return Math.max(0.005, 0.25 / (logVal * logVal));
}

function solveDenseLinearSystem(A: Float64Array, b: Float64Array, n: number): Float64Array {
  const x = new Float64Array(n);
  if (n === 0) return x;

  // Gauss-Seidel fallback for very large networks
  if (n > 250) {
    for (let sweep = 0; sweep < 60; sweep++) {
      for (let i = 0; i < n; i++) {
        let sum = b[i]!;
        const rowOffset = i * n;
        for (let j = 0; j < n; j++) {
          if (j !== i) sum -= A[rowOffset + j]! * x[j]!;
        }
        const diag = A[rowOffset + i]!;
        if (Math.abs(diag) > 1e-15) {
          x[i] = sum / diag;
        }
      }
    }
    return x;
  }

  const M = new Float64Array(A);
  const rhs = new Float64Array(b);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotVal = Math.abs(M[col * n + col]!);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(M[row * n + col]!);
      if (val > pivotVal) {
        pivotVal = val;
        pivotRow = row;
      }
    }
    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = M[col * n + k]!;
        M[col * n + k] = M[pivotRow * n + k]!;
        M[pivotRow * n + k] = tmp;
      }
      const tmpRhs = rhs[col]!;
      rhs[col] = rhs[pivotRow]!;
      rhs[pivotRow] = tmpRhs;
    }
    const diag = M[col * n + col]!;
    if (Math.abs(diag) < 1e-15) continue;
    for (let row = col + 1; row < n; row++) {
      const factor = M[row * n + col]! / diag;
      if (factor === 0) continue;
      for (let k = col; k < n; k++) {
        M[row * n + k] = M[row * n + k]! - factor * M[col * n + k]!;
      }
      rhs[row] = rhs[row]! - factor * rhs[col]!;
    }
  }

  for (let i = n - 1; i >= 0; i--) {
    let sum = rhs[i]!;
    for (let j = i + 1; j < n; j++) {
      sum -= M[i * n + j]! * x[j]!;
    }
    const diag = M[i * n + i]!;
    x[i] = Math.abs(diag) > 1e-15 ? sum / diag : 0;
  }
  return x;
}

export function analyzeThermoFluidNetwork(_code: string, lines: string[]): ThermoFluidSummary {
  const nodeMap = new Map<string, FluidNode>();
  const conduits: FluidConduit[] = [];

  let section = "";
  const kinematicViscosity = 1.004e-6; // water m²/s at 20°C
  const g = 9.80665;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("//") || trimmed.startsWith("!")) continue;

    const secM = /^\[([A-Za-z_]+)\]/.exec(trimmed);
    if (secM) {
      section = secM[1]!.toUpperCase();
      continue;
    }

    // EPANET / SWMM tabular sections
    if (section === "JUNCTIONS") {
      const cols = trimmed.split(/\s+/);
      if (cols.length >= 2) {
        const id = cols[0]!;
        const elev = Number(cols[1]) || 0;
        const demand = Number(cols[2]) || 0;
        nodeMap.set(id, { id, kind: "junction", elevationM: elev, demandLps: demand, headM: elev, line: i + 1 });
      }
      continue;
    }
    if (section === "RESERVOIRS" || section === "TANKS" || section === "OUTFALLS") {
      const cols = trimmed.split(/\s+/);
      if (cols.length >= 2) {
        const id = cols[0]!;
        const head = Number(cols[1]) || 0;
        const initLvl = section === "TANKS" ? Number(cols[2]) || 0 : 0;
        nodeMap.set(id, {
          id,
          kind: section === "RESERVOIRS" ? "reservoir" : section === "TANKS" ? "tank" : "outfall",
          elevationM: head,
          demandLps: 0,
          headM: head + initLvl,
          line: i + 1,
        });
      }
      continue;
    }
    if (section === "PIPES" || section === "CONDUITS") {
      const cols = trimmed.split(/\s+/);
      if (cols.length >= 5) {
        const id = cols[0]!;
        const from = cols[1]!;
        const to = cols[2]!;
        const lengthM = Math.max(1, Number(cols[3]) || 100);
        // EPANET pipe diameter is in mm when > 5, SWMM conduit geom1 is in m
        const rawDiam = Number(cols[4]) || 200;
        const diameterM = section === "PIPES" && rawDiam > 5 ? rawDiam / 1000 : Math.max(0.02, rawDiam);
        const roughness = Number(cols[5]) || (section === "PIPES" ? 120 : 0.013);
        conduits.push({
          id,
          from,
          to,
          lengthM,
          diameterM,
          roughness,
          velocityMs: 0,
          reynolds: 0,
          regime: "Turbulent",
          headLossM: 0,
          hglStartM: 0,
          hglEndM: 0,
          line: i + 1,
        });
      }
      continue;
    }

    // OLGA / LPS / GT-SUITE keyword-value lines: PIPE / BRANCH LABEL=..., DIAMETER=..., LENGTH=...
    if (/^(?:PIPE|BRANCH|FLOWPATH)\b/i.test(trimmed)) {
      const id =
        /\b(?:LABEL|NAME|ID)\s*=\s*["']?([^"',\s]+)/i.exec(trimmed)?.[1] ??
        trimmed.split(/[\s,]+/)[1] ??
        `Pipe_${conduits.length + 1}`;
      const lengthM = Number(/\bLENGTH\s*=\s*([0-9.eE+-]+)\s*(?:KM)?/i.exec(trimmed)?.[1] ?? 500);
      const isKm = /\bLENGTH\s*=\s*[0-9.eE+-]+\s*KM\b/i.test(trimmed);
      const diamRaw = Number(/\bDIAMETER\s*=\s*([0-9.eE+-]+)/i.exec(trimmed)?.[1] ?? 0.25);
      const rough = Number(/\bROUGHNESS\s*=\s*([0-9.eE+-]+)/i.exec(trimmed)?.[1] ?? 4.5e-5);
      const elev = Number(/\bELEVATION\s*=\s*([0-9.eE+-]+)/i.exec(trimmed)?.[1] ?? 0);
      const from = /\bFROM\s*=\s*["']?([^"',\s]+)/i.exec(trimmed)?.[1] ?? `Inlet_${conduits.length + 1}`;
      const to = /\bTO\s*=\s*["']?([^"',\s]+)/i.exec(trimmed)?.[1] ?? `Outlet_${conduits.length + 1}`;
      if (!nodeMap.has(from)) {
        nodeMap.set(from, {
          id: from,
          kind: "junction",
          elevationM: elev,
          demandLps: 0,
          headM: elev,
          line: i + 1,
        });
      }
      if (!nodeMap.has(to)) {
        nodeMap.set(to, { id: to, kind: "junction", elevationM: elev, demandLps: 0, headM: elev, line: i + 1 });
      }
      conduits.push({
        id,
        from,
        to,
        lengthM: isKm ? lengthM * 1000 : lengthM,
        diameterM: diamRaw > 5 ? diamRaw / 1000 : Math.max(0.02, diamRaw),
        roughness: rough,
        velocityMs: 0,
        reynolds: 0,
        regime: "Turbulent",
        headLossM: 0,
        hglStartM: 0,
        hglEndM: 0,
        line: i + 1,
      });
    }
  }

  // Ensure every conduit endpoint exists in nodeMap
  for (const c of conduits) {
    if (!nodeMap.has(c.from)) {
      nodeMap.set(c.from, {
        id: c.from,
        kind: "junction",
        elevationM: 0,
        demandLps: 0,
        headM: 0,
        line: c.line,
      });
    }
    if (!nodeMap.has(c.to)) {
      nodeMap.set(c.to, {
        id: c.to,
        kind: "junction",
        elevationM: 0,
        demandLps: 0,
        headM: 0,
        line: c.line,
      });
    }
  }

  // Identify boundary fixed-head nodes (reservoirs, tanks, outfalls).
  // Also pin one reference node in any connected component lacking a boundary node so the Jacobian stays nonsingular.
  const fixedNodeIds = new Set<string>();
  for (const n of nodeMap.values()) {
    if (n.kind === "reservoir" || n.kind === "tank" || n.kind === "outfall") {
      fixedNodeIds.add(n.id);
    }
  }

  const adj = new Map<string, string[]>();
  for (const id of nodeMap.keys()) adj.set(id, []);
  for (const c of conduits) {
    adj.get(c.from)!.push(c.to);
    adj.get(c.to)!.push(c.from);
  }
  const visited = new Set<string>();
  for (const id of nodeMap.keys()) {
    if (visited.has(id)) continue;
    const comp: string[] = [];
    const queue = [id];
    visited.add(id);
    let hasFixed = false;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      if (fixedNodeIds.has(cur)) hasFixed = true;
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    if (!hasFixed && comp.length > 0) {
      fixedNodeIds.add(comp[0]!);
    }
  }

  const fixedHeads = Array.from(fixedNodeIds).map((id) => nodeMap.get(id)!.headM);
  const refHead =
    fixedHeads.length > 0
      ? fixedHeads.reduce((a, b) => a + b, 0) / fixedHeads.length
      : Math.max(...Array.from(nodeMap.values()).map((n) => n.elevationM), 0);

  const headById = new Map<string, number>();
  const unknownIds: string[] = [];
  const unknownIndex = new Map<string, number>();
  for (const n of nodeMap.values()) {
    if (fixedNodeIds.has(n.id)) {
      headById.set(n.id, n.headM);
    } else {
      unknownIndex.set(n.id, unknownIds.length);
      unknownIds.push(n.id);
      headById.set(n.id, refHead);
    }
  }

  const m = unknownIds.length;
  const qPipe = new Float64Array(conduits.length);
  const rPipe = new Float64Array(conduits.length);
  const fPipe = new Float64Array(conduits.length);

  const evaluateContinuity = (
    heads: Map<string, number>,
    usePrevFlows: boolean,
    updateState: boolean,
  ): { r: Float64Array; J: Float64Array } => {
    const r = new Float64Array(m);
    const J = new Float64Array(m * m);

    for (let i = 0; i < m; i++) {
      const node = nodeMap.get(unknownIds[i]!)!;
      r[i] = node.demandLps / 1000;
    }

    for (let k = 0; k < conduits.length; k++) {
      const c = conduits[k]!;
      const area = (Math.PI * c.diameterM * c.diameterM) / 4;
      const hFrom = heads.get(c.from)!;
      const hTo = heads.get(c.to)!;
      const dh = hFrom - hTo;
      const absDh = Math.abs(dh);

      const rePrev = usePrevFlows
        ? ((Math.abs(qPipe[k]!) / Math.max(area, 1e-8)) * c.diameterM) / kinematicViscosity
        : 0;
      const f = computeDarcyFrictionFactor(rePrev, c.diameterM, c.roughness);
      const R = Math.max(1e-12, (f * (c.lengthM / c.diameterM)) / (2 * g * area * area));

      const q = (dh >= 0 ? 1 : -1) * Math.sqrt(absDh / R);
      if (updateState) {
        fPipe[k] = f;
        rPipe[k] = R;
        qPipe[k] = q;
      }
      const G = 1 / (2 * Math.sqrt(R * Math.max(absDh, 1e-5)));

      const uIdx = unknownIndex.get(c.from);
      const vIdx = unknownIndex.get(c.to);
      if (uIdx !== undefined) {
        r[uIdx] = r[uIdx]! + q;
        J[uIdx * m + uIdx] = J[uIdx * m + uIdx]! + G;
      }
      if (vIdx !== undefined) {
        r[vIdx] = r[vIdx]! - q;
        J[vIdx * m + vIdx] = J[vIdx * m + vIdx]! + G;
      }
      if (uIdx !== undefined && vIdx !== undefined) {
        J[uIdx * m + vIdx] = J[uIdx * m + vIdx]! - G;
        J[vIdx * m + uIdx] = J[vIdx * m + uIdx]! - G;
      }
    }

    for (let i = 0; i < m; i++) {
      J[i * m + i] = J[i * m + i]! + 1e-12;
    }

    return { r, J };
  };

  // 25 damped Newton-Raphson iterations on nodal continuity
  if (m > 0 && conduits.length > 0) {
    for (let iter = 0; iter < 25; iter++) {
      const { r, J } = evaluateContinuity(headById, iter > 0, true);
      let normSq = 0;
      let maxAbsRes = 0;
      for (let i = 0; i < m; i++) {
        const val = Math.abs(r[i]!);
        normSq += val * val;
        if (val > maxAbsRes) maxAbsRes = val;
      }
      if (maxAbsRes < 1e-8) break;

      const negR = new Float64Array(m);
      for (let i = 0; i < m; i++) negR[i] = -r[i]!;
      const delta = solveDenseLinearSystem(J, negR, m);

      // Backtracking damping to ensure monotonic residual reduction
      let accepted = false;
      for (const alpha of [0.85, 0.5, 0.25, 0.1]) {
        const candidate = new Map(headById);
        for (let i = 0; i < m; i++) {
          const id = unknownIds[i]!;
          candidate.set(id, headById.get(id)! + alpha * delta[i]!);
        }
        const candEval = evaluateContinuity(candidate, true, false);
        let candNormSq = 0;
        for (let i = 0; i < m; i++) {
          candNormSq += candEval.r[i]! * candEval.r[i]!;
        }
        if (candNormSq <= normSq || alpha === 0.1) {
          for (let i = 0; i < m; i++) {
            const id = unknownIds[i]!;
            headById.set(id, candidate.get(id)!);
          }
          accepted = true;
          break;
        }
      }
      if (!accepted) break;
    }
  }

  // Write converged nodal piezometric heads and conduit hydraulics
  for (const n of nodeMap.values()) {
    n.headM = Number((headById.get(n.id) ?? n.headM).toFixed(3));
  }

  for (let k = 0; k < conduits.length; k++) {
    const c = conduits[k]!;
    const area = (Math.PI * c.diameterM * c.diameterM) / 4;
    const hStart = headById.get(c.from) ?? 0;
    const hEnd = headById.get(c.to) ?? 0;
    const dh = hStart - hEnd;
    const absDh = Math.abs(dh);

    // Refine friction factor and flow at converged head difference
    let v = 0;
    let re = 0;
    let f = computeDarcyFrictionFactor(0, c.diameterM, c.roughness);
    for (let pass = 0; pass < 3; pass++) {
      const R = Math.max(1e-12, (f * (c.lengthM / c.diameterM)) / (2 * g * area * area));
      const q = Math.sqrt(absDh / R);
      v = q / Math.max(area, 1e-8);
      re = (v * c.diameterM) / kinematicViscosity;
      f = re < 1e-6 ? 0 : computeDarcyFrictionFactor(re, c.diameterM, c.roughness);
    }
    const hf = f * (c.lengthM / c.diameterM) * ((v * v) / (2 * g));

    c.velocityMs = Number(v.toFixed(2));
    c.reynolds = Math.round(re);
    c.regime = re < 2300 ? "Laminar" : re < 4000 ? "Transitional" : "Turbulent";
    c.headLossM = Number((absDh > 0 ? hf : 0).toFixed(2));
    c.hglStartM = Number(hStart.toFixed(2));
    c.hglEndM = Number(hEnd.toFixed(2));
  }

  return {
    nodes: Array.from(nodeMap.values()),
    conduits,
    totalLengthM: Number(conduits.reduce((a, c) => a + c.lengthM, 0).toFixed(1)),
    totalHeadLossM: Number(conduits.reduce((a, c) => a + c.headLossM, 0).toFixed(2)),
    netMassDemandLps: Number(
      Array.from(nodeMap.values())
        .reduce((a, n) => a + n.demandLps, 0)
        .toFixed(2),
    ),
  };
}

export const ThermoFluidInspector: React.FC<ThermoFluidInspectorProps> = ({ code, lines, colorMode, onRevealLine }) => {
  const isDark = colorMode === "dark";
  const [subView, setSubView] = useState<"hgl" | "reynolds" | "nodes">("hgl");

  const borderCol = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)";
  const cardBg = isDark ? "rgba(30, 30, 34, 0.75)" : "rgba(255, 255, 255, 0.9)";
  const textPrimary = isDark ? "#e6edf3" : "#1f2328";
  const textMuted = isDark ? "#8b949e" : "#59636e";
  const statusPassFg = isDark ? "var(--ms-status-pass-fg, #34d399)" : "var(--ms-status-pass-fg, #047857)";
  const statusFailFg = isDark ? "var(--ms-status-fail-fg, #fb7185)" : "var(--ms-status-fail-fg, #be123c)";

  const { nodes, conduits, totalLengthM, totalHeadLossM, netMassDemandLps } = useMemo(
    () => analyzeThermoFluidNetwork(code, lines),
    [code, lines],
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 13 }}>
      <InspectorTabs
        ariaLabel="Thermo-fluid inspector views"
        value={subView}
        onChange={(id) => setSubView(id as typeof subView)}
        tabs={[
          { id: "hgl", label: `Hydraulic Grade Line (${conduits.length} conduits)` },
          { id: "reynolds", label: `Darcy-Weisbach & Reynolds Regime` },
          { id: "nodes", label: `Nodal Continuity & Heads (${nodes.length} nodes)` },
        ]}
      />

      {subView === "hgl" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 8 }}>
            Hydraulic Grade Line (HGL) & Friction Head Loss (∑ L = {totalLengthM} m, ∑ h_f = {totalHeadLossM} m)
          </div>
          {conduits.length === 0 ? (
            <div style={{ fontSize: 12, color: textMuted }}>
              No pipes, conduits, or wellbore flowpaths found in the active document.
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, fontFamily: "monospace" }}>
                <thead>
                  <tr style={{ borderBottom: `1px solid ${borderCol}`, color: textMuted, textAlign: "left" }}>
                    <th style={{ padding: "6px 8px" }}>Conduit</th>
                    <th style={{ padding: "6px 8px" }}>From → To</th>
                    <th style={{ padding: "6px 8px" }}>L (m)</th>
                    <th style={{ padding: "6px 8px" }}>D (m)</th>
                    <th style={{ padding: "6px 8px" }}>HGL In → Out (m)</th>
                    <th style={{ padding: "6px 8px" }}>Head Loss Δh_f</th>
                  </tr>
                </thead>
                <tbody>
                  {conduits.map((c) => (
                    <tr
                      key={c.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => onRevealLine?.(c.line, c.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onRevealLine?.(c.line, c.id);
                        }
                      }}
                      style={{ borderBottom: `1px solid ${borderCol}`, cursor: "pointer" }}
                    >
                      <td
                        style={{ padding: "6px 8px", fontWeight: 700, color: "var(--fgColor-accent, var(--ms-brand))" }}
                      >
                        {c.id}
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        {c.from} → {c.to}
                      </td>
                      <td style={{ padding: "6px 8px" }}>{c.lengthM}</td>
                      <td style={{ padding: "6px 8px" }}>{c.diameterM.toFixed(3)}</td>
                      <td style={{ padding: "6px 8px" }}>
                        {c.hglStartM} → {c.hglEndM}
                      </td>
                      <td style={{ padding: "6px 8px", color: statusPassFg, fontWeight: 600 }}>−{c.headLossM} m</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {subView === "reynolds" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 8 }}>
            Velocity, Reynolds Number (Re = v·D/ν) & Erosion Velocity Audit
          </div>
          {conduits.length === 0 ? (
            <div style={{ fontSize: 12, color: textMuted }}>No conduits available for Reynolds regime calculation.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {conduits.map((c) => (
                <div
                  key={c.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onRevealLine?.(c.line, c.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onRevealLine?.(c.line, c.id);
                    }
                  }}
                  style={{
                    padding: "8px 10px",
                    borderRadius: 6,
                    border: `1px solid ${borderCol}`,
                    cursor: "pointer",
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 12,
                    fontFamily: "monospace",
                  }}
                >
                  <span style={{ fontWeight: 700, color: textPrimary }}>{c.id}</span>
                  <span>v = {c.velocityMs} m/s</span>
                  <span>Re = {c.reynolds.toLocaleString()}</span>
                  <span style={{ color: c.velocityMs > 4.0 ? statusFailFg : statusPassFg, fontWeight: 700 }}>
                    {c.regime} {c.velocityMs > 4.0 ? "⚠ High Velocity" : "✓"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subView === "nodes" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 8 }}>
            Nodal Elevation, Piezometric Head & Net Demand (∑ Q_demand = {netMassDemandLps} L/s)
          </div>
          {nodes.length === 0 ? (
            <div style={{ fontSize: 12, color: textMuted }}>No hydraulic junctions, tanks, or reservoirs parsed.</div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, fontFamily: "monospace" }}>
                <thead>
                  <tr style={{ borderBottom: `1px solid ${borderCol}`, color: textMuted, textAlign: "left" }}>
                    <th style={{ padding: "6px 8px" }}>Node</th>
                    <th style={{ padding: "6px 8px" }}>Type</th>
                    <th style={{ padding: "6px 8px" }}>Elevation z (m)</th>
                    <th style={{ padding: "6px 8px" }}>Head H (m)</th>
                    <th style={{ padding: "6px 8px" }}>Demand (L/s)</th>
                  </tr>
                </thead>
                <tbody>
                  {nodes.map((n) => (
                    <tr
                      key={n.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => onRevealLine?.(n.line, n.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onRevealLine?.(n.line, n.id);
                        }
                      }}
                      style={{ borderBottom: `1px solid ${borderCol}`, cursor: "pointer" }}
                    >
                      <td
                        style={{ padding: "6px 8px", fontWeight: 700, color: "var(--fgColor-accent, var(--ms-brand))" }}
                      >
                        {n.id}
                      </td>
                      <td style={{ padding: "6px 8px" }}>{n.kind}</td>
                      <td style={{ padding: "6px 8px" }}>{n.elevationM}</td>
                      <td style={{ padding: "6px 8px", color: statusPassFg }}>{n.headM.toFixed(2)}</td>
                      <td style={{ padding: "6px 8px" }}>{n.demandLps}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
