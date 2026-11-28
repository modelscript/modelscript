// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RoutingResult } from "../pnr/cts-route.js";
import type { PlacementResult } from "../pnr/floorplan-place.js";

export interface SpefCapacitor {
  node: string;
  capFf: number;
}

export interface SpefResistor {
  nodeA: string;
  nodeB: string;
  resOhm: number;
}

export interface SpefNet {
  name: string;
  totalCapFf: number;
  capacitors: SpefCapacitor[];
  resistors: SpefResistor[];
}

export interface SpefDesign {
  designName: string;
  timeUnitNs: number;
  capUnitFf: number;
  resUnitOhm: number;
  nets: Record<string, SpefNet>;
}

// Cleanroom 180nm layer RC constants (sheet R in Ohm/sq, total C in fF/um)
const LAYER_SHEET_R_OHM_SQ: Record<number, number> = {
  5: 0.08,
  7: 0.055,
  9: 0.035,
  11: 0.025,
};
const LAYER_CAP_FF_PER_UM: Record<number, number> = {
  5: 0.14,
  7: 0.11,
  9: 0.09,
  11: 0.075,
};

/**
 * Exports extracted lumped/distributed RC parasitics from a routed design into IEEE 1481 SPEF.
 */
export function exportSpef(routing: RoutingResult, placement: PlacementResult): string {
  const lines: string[] = [];
  lines.push('*SPEF "IEEE 1481-1998"');
  lines.push(`*DESIGN "${placement.netlist.moduleName || "TOP"}"`);
  lines.push('*DATE "2026-11-28"');
  lines.push('*VENDOR "ModelScript EDA"');
  lines.push('*PROGRAM "msx-eda"');
  lines.push("*T_UNIT 1.0 NS");
  lines.push("*C_UNIT 1.0 FF");
  lines.push("*R_UNIT 1.0 OHM");
  lines.push("*L_UNIT 1.0 HENRY");
  lines.push("");

  const wiresByNet = new Map<string, typeof routing.wires>();
  for (const w of routing.wires) {
    const arr = wiresByNet.get(w.net) ?? [];
    arr.push(w);
    wiresByNet.set(w.net, arr);
  }
  const viasByNet = new Map<string, number>();
  for (const v of routing.vias) {
    viasByNet.set(v.net, (viasByNet.get(v.net) ?? 0) + 1);
  }

  for (const [net, segs] of wiresByNet) {
    let totalR = 0;
    let totalC = 0;
    for (const seg of segs) {
      let lenDb = 0;
      for (let i = 1; i < seg.points.length; i++) {
        const a = seg.points[i - 1]!;
        const b = seg.points[i]!;
        lenDb += Math.hypot(b.x - a.x, b.y - a.y);
      }
      const lenUm = lenDb * 1e-3;
      const wUm = Math.max(0.18, seg.widthDb * 1e-3);
      const rSq = LAYER_SHEET_R_OHM_SQ[seg.layer] ?? 0.06;
      const cPerUm = LAYER_CAP_FF_PER_UM[seg.layer] ?? 0.11;
      totalR += rSq * (lenUm / wUm);
      totalC += cPerUm * lenUm;
    }
    const viaCnt = viasByNet.get(net) ?? 0;
    totalR += viaCnt * 3.5; // 3.5 Ohm per via cut
    totalC = Math.max(0.5, totalC);

    lines.push(`*D_NET ${net} ${totalC.toFixed(4)}`);
    lines.push("*CAP");
    lines.push(`1 ${net}:1 ${(totalC * 0.5).toFixed(4)}`);
    lines.push(`2 ${net}:2 ${(totalC * 0.5).toFixed(4)}`);
    lines.push("*RES");
    lines.push(`1 ${net}:1 ${net}:2 ${Math.max(0.1, totalR).toFixed(4)}`);
    lines.push("*END");
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Parses an IEEE 1481 SPEF file into `SpefDesign`.
 */
export function parseSpef(text: string): SpefDesign {
  const designM = /\*DESIGN\s+"([^"]+)"/.exec(text);
  const nets: Record<string, SpefNet> = {};

  const netRe = /\*D_NET\s+(\S+)\s+([0-9.eE+-]+)([\s\S]*?)\*END\b/g;
  let nm: RegExpExecArray | null;
  while ((nm = netRe.exec(text)) !== null) {
    const name = nm[1]!;
    const totalCapFf = Number.parseFloat(nm[2]!) || 0;
    const body = nm[3]!;
    const capacitors: SpefCapacitor[] = [];
    const resistors: SpefResistor[] = [];

    let section: "cap" | "res" | "" = "";
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("*CAP")) {
        section = "cap";
        continue;
      }
      if (line.startsWith("*RES")) {
        section = "res";
        continue;
      }
      if (line.startsWith("*")) {
        section = "";
        continue;
      }
      const toks = line.split(/\s+/);
      if (section === "cap" && toks.length >= 3) {
        capacitors.push({ node: toks[1]!, capFf: Number.parseFloat(toks[2]!) || 0 });
      } else if (section === "res" && toks.length >= 4) {
        resistors.push({ nodeA: toks[1]!, nodeB: toks[2]!, resOhm: Number.parseFloat(toks[3]!) || 0 });
      }
    }

    nets[name] = { name, totalCapFf, capacitors, resistors };
  }

  return {
    designName: designM?.[1] ?? "TOP",
    timeUnitNs: 1,
    capUnitFf: 1,
    resUnitOhm: 1,
    nets,
  };
}

/**
 * Computes first-order Elmore RC delay in nanoseconds (`0.69 * R * C * 1e-6`).
 */
export function computeSpefElmoreDelayNs(net: SpefNet): number {
  const totalR = net.resistors.reduce((acc, r) => acc + r.resOhm, 0);
  const totalC = net.totalCapFf > 0 ? net.totalCapFf : net.capacitors.reduce((acc, c) => acc + c.capFf, 0);
  // Ohm * fF = 1e-15 s = 1e-6 ns
  return 0.69 * totalR * totalC * 1e-6;
}
