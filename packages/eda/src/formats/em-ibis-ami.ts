// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 3D Full-Wave Electromagnetics (openEMS FDTD XML) & SerDes Signal Integrity (IBIS-AMI):
 *  - openEMS XML parser, serializer & 3D Courant-Friedrichs-Lewy (CFL) + lambda/10 checker
 *  - IBIS-AMI (.ami) S-expression parser, compliance validator & CTLE frequency response evaluator
 */

import { escapeXml, unescapeXml } from "@modelscript/runtime";

const C_VACUUM = 299_792_458; // m/s

// ── 1. openEMS 3D FDTD XML ──────────────────────────────────────────────

export interface OpenEmsProperty {
  kind: "Metal" | "Material" | "Excitation" | "DumpBox" | string;
  name: string;
  attrs: Record<string, string>;
}

export interface OpenEmsSimulation {
  numberOfTimesteps: number;
  endCriteria: number;
  f0Hz: number;
  fcHz: number;
  timestepSec?: number;
  deltaUnitMeters: number;
  xLines: number[];
  yLines: number[];
  zLines: number[];
  boundaryCond: [string, string, string, string, string, string];
  properties: OpenEmsProperty[];
}

export interface OpenEmsCflValidation {
  valid: boolean;
  minCellMeters: [number, number, number];
  cflMaxTimestepSec: number;
  lambdaMinMeters: number;
  cellsPerLambdaMin: number;
  issues: Array<{ severity: "error" | "warning"; code: string; message: string }>;
}

function parseXmlTags(xml: string, tag: string): Array<{ attrs: Record<string, string>; body: string }> {
  let cleaned = xml;
  let prev: string;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, "");
  } while (cleaned !== prev);
  const out: Array<{ attrs: Record<string, string>; body: string }> = [];
  const re = new RegExp(`<${tag}(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const attrs: Record<string, string> = {};
    const attrRe = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(m[1] ?? "")) !== null) attrs[am[1]!] = unescapeXml(am[2] ?? am[3] ?? "");
    out.push({ attrs, body: m[2] ?? "" });
  }
  return out;
}

function parseLineCoords(body: string): number[] {
  return body
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter(Number.isFinite);
}

export function parseOpenEmsXml(xml: string): OpenEmsSimulation {
  const fdtd = parseXmlTags(xml, "FDTD")[0];
  const exc = parseXmlTags(xml, "Excitation")[0];
  const grid = parseXmlTags(xml, "RectilinearGrid")[0];
  const bcEl = parseXmlTags(xml, "BoundaryCond")[0];

  const xText = parseXmlTags(grid?.body ?? xml, "XLines")[0]?.body ?? "";
  const yText = parseXmlTags(grid?.body ?? xml, "YLines")[0]?.body ?? "";
  const zText = parseXmlTags(grid?.body ?? xml, "ZLines")[0]?.body ?? "";

  const propsXml = parseXmlTags(xml, "Properties")[0]?.body ?? xml;
  const properties: OpenEmsProperty[] = [];
  for (const kind of ["Metal", "Material", "Excitation", "DumpBox"] as const) {
    for (const el of parseXmlTags(propsXml, kind)) {
      properties.push({
        kind,
        name: el.attrs["Name"] ?? kind,
        attrs: el.attrs,
      });
    }
  }

  const dtRaw = fdtd?.attrs["Timestep"];
  return {
    numberOfTimesteps: Number(fdtd?.attrs["NumberOfTimesteps"] ?? 10000),
    endCriteria: Number(fdtd?.attrs["endCriteria"] ?? 1e-5),
    f0Hz: Number(exc?.attrs["f0"] ?? 2.4e9),
    fcHz: Number(exc?.attrs["fc"] ?? 1e9),
    ...(dtRaw !== undefined && Number.isFinite(Number(dtRaw)) ? { timestepSec: Number(dtRaw) } : {}),
    deltaUnitMeters: Number(grid?.attrs["DeltaUnit"] ?? 1e-3),
    xLines: parseLineCoords(xText),
    yLines: parseLineCoords(yText),
    zLines: parseLineCoords(zText),
    boundaryCond: [
      bcEl?.attrs["xmin"] ?? "PML_8",
      bcEl?.attrs["xmax"] ?? "PML_8",
      bcEl?.attrs["ymin"] ?? "PML_8",
      bcEl?.attrs["ymax"] ?? "PML_8",
      bcEl?.attrs["zmin"] ?? "PML_8",
      bcEl?.attrs["zmax"] ?? "PML_8",
    ],
    properties,
  };
}

export function serializeOpenEmsXml(sim: OpenEmsSimulation): string {
  const dtAttr = sim.timestepSec !== undefined ? ` Timestep="${sim.timestepSec}"` : "";
  const propLines = sim.properties
    .map((p) => {
      const attrs = Object.entries({ Name: p.name, ...p.attrs })
        .map(([k, v]) => `${k}="${escapeXml(v)}"`)
        .join(" ");
      return `      <${p.kind} ${attrs} />`;
    })
    .join("\n");

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<openEMS>`,
    `  <FDTD NumberOfTimesteps="${sim.numberOfTimesteps}" endCriteria="${sim.endCriteria}"${dtAttr}>`,
    `    <Excitation Type="0" f0="${sim.f0Hz}" fc="${sim.fcHz}" />`,
    `    <BoundaryCond xmin="${sim.boundaryCond[0]}" xmax="${sim.boundaryCond[1]}" ymin="${sim.boundaryCond[2]}" ymax="${sim.boundaryCond[3]}" zmin="${sim.boundaryCond[4]}" zmax="${sim.boundaryCond[5]}" />`,
    `  </FDTD>`,
    `  <ContinuousStructure CoordSystem="0">`,
    `    <Properties>`,
    propLines,
    `    </Properties>`,
    `    <RectilinearGrid DeltaUnit="${sim.deltaUnitMeters}" CoordSystem="0">`,
    `      <XLines>${sim.xLines.join(",")}</XLines>`,
    `      <YLines>${sim.yLines.join(",")}</YLines>`,
    `      <ZLines>${sim.zLines.join(",")}</ZLines>`,
    `    </RectilinearGrid>`,
    `  </ContinuousStructure>`,
    `</openEMS>`,
    "",
  ].join("\n");
}

function minPositiveStep(lines: readonly number[], unitScale: number): number {
  let minD = Infinity;
  for (let i = 1; i < lines.length; i++) {
    const d = Math.abs(lines[i]! - lines[i - 1]!) * unitScale;
    if (d > 0) minD = Math.min(minD, d);
  }
  return Number.isFinite(minD) ? minD : 0;
}

export function validateOpenEmsCfl(sim: OpenEmsSimulation): OpenEmsCflValidation {
  const issues: OpenEmsCflValidation["issues"] = [];
  const dx = minPositiveStep(sim.xLines, sim.deltaUnitMeters);
  const dy = minPositiveStep(sim.yLines, sim.deltaUnitMeters);
  const dz = minPositiveStep(sim.zLines, sim.deltaUnitMeters);
  const maxStep = Math.max(
    ...[sim.xLines, sim.yLines, sim.zLines].map((arr) => {
      let mx = 0;
      for (let i = 1; i < arr.length; i++) mx = Math.max(mx, Math.abs(arr[i]! - arr[i - 1]!) * sim.deltaUnitMeters);
      return mx;
    }),
  );

  if (dx <= 0 || dy <= 0 || dz <= 0) {
    issues.push({
      severity: "error",
      code: "OPENEMS_INVALID_GRID",
      message: "All X/Y/Z rectilinear grid axes require at least 2 distinct lines.",
    });
  }

  const invSq = (dx > 0 ? 1 / (dx * dx) : 0) + (dy > 0 ? 1 / (dy * dy) : 0) + (dz > 0 ? 1 / (dz * dz) : 0);
  const cflMaxTimestepSec = invSq > 0 ? 1 / (C_VACUUM * Math.sqrt(invSq)) : 0;

  if (sim.timestepSec !== undefined && cflMaxTimestepSec > 0 && sim.timestepSec > cflMaxTimestepSec) {
    issues.push({
      severity: "error",
      code: "OPENEMS_CFL_VIOLATION",
      message: `Timestep ${sim.timestepSec.toExponential(3)} s exceeds 3D CFL limit ${cflMaxTimestepSec.toExponential(3)} s.`,
    });
  }

  const fMax = Math.max(1, sim.f0Hz + sim.fcHz);
  const lambdaMinMeters = C_VACUUM / fMax;
  const cellsPerLambdaMin = maxStep > 0 ? lambdaMinMeters / maxStep : 0;
  if (cellsPerLambdaMin > 0 && cellsPerLambdaMin < 10) {
    issues.push({
      severity: "warning",
      code: "OPENEMS_COARSE_MESH",
      message: `Mesh provides ${cellsPerLambdaMin.toFixed(1)} cells/lambda_min (< 10 recommended at f_max=${(fMax / 1e9).toFixed(2)} GHz).`,
    });
  }

  return {
    valid: !issues.some((i) => i.severity === "error"),
    minCellMeters: [dx, dy, dz],
    cflMaxTimestepSec,
    lambdaMinMeters,
    cellsPerLambdaMin,
    issues,
  };
}

// ── 2. IBIS-AMI (.ami S-Expression) ─────────────────────────────────────

export interface AmiNode {
  name: string;
  values: Array<string | number | boolean>;
  children: AmiNode[];
}

export interface IbisAmiModel {
  rootName: string;
  reservedParameters: Record<string, string | number | boolean>;
  modelSpecific: AmiNode[];
}

function tokenizeAmi(text: string): string[] {
  const cleaned = text.replace(/\|.*$/gm, "");
  const tokens: string[] = [];
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '"') {
      let s = "";
      i++;
      while (i < cleaned.length && cleaned[i] !== '"') {
        s += cleaned[i];
        i++;
      }
      i++;
      tokens.push(`"${s}"`);
      continue;
    }
    const start = i;
    while (i < cleaned.length && !/[\s()]/.test(cleaned[i]!)) i++;
    tokens.push(cleaned.slice(start, i));
  }
  return tokens;
}

function parseAmiAtom(tok: string): string | number | boolean {
  if (tok.startsWith('"') && tok.endsWith('"')) return tok.slice(1, -1);
  if (tok === "True") return true;
  if (tok === "False") return false;
  const n = Number(tok);
  return Number.isFinite(n) && tok !== "" ? n : tok;
}

function parseAmiSexpr(tokens: string[], cursor: { idx: number }): AmiNode {
  if (tokens[cursor.idx] !== "(") throw new Error("Expected '(' in IBIS-AMI file.");
  cursor.idx++;
  const name = tokens[cursor.idx++] ?? "";
  const values: Array<string | number | boolean> = [];
  const children: AmiNode[] = [];
  while (cursor.idx < tokens.length && tokens[cursor.idx] !== ")") {
    if (tokens[cursor.idx] === "(") {
      children.push(parseAmiSexpr(tokens, cursor));
    } else {
      values.push(parseAmiAtom(tokens[cursor.idx++]!));
    }
  }
  cursor.idx++; // ')'
  return { name, values, children };
}

export function parseIbisAmi(text: string): IbisAmiModel {
  const tokens = tokenizeAmi(text);
  const root = parseAmiSexpr(tokens, { idx: 0 });
  const reservedNode = root.children.find((c) => c.name === "Reserved_Parameters");
  const specificNode = root.children.find((c) => c.name === "Model_Specific");

  const reservedParameters: Record<string, string | number | boolean> = {};
  for (const ch of reservedNode?.children ?? []) {
    const valNode = ch.children.find((n) => n.name === "Value" || n.name === "Default");
    if (valNode && valNode.values[0] !== undefined) {
      reservedParameters[ch.name] = valNode.values[0]!;
    } else if (ch.values[0] !== undefined) {
      reservedParameters[ch.name] = ch.values[0]!;
    }
  }

  return {
    rootName: root.name,
    reservedParameters,
    modelSpecific: specificNode?.children ?? [],
  };
}

export function validateIbisAmi(model: IbisAmiModel): {
  valid: boolean;
  issues: Array<{ severity: "error" | "warning"; code: string; message: string }>;
} {
  const issues: Array<{ severity: "error" | "warning"; code: string; message: string }> = [];
  for (const req of ["AMI_Version", "Init_Returns_Impulse", "GetWave_Exists"]) {
    if (model.reservedParameters[req] === undefined) {
      issues.push({
        severity: "error",
        code: "AMI_MISSING_RESERVED",
        message: `Missing Reserved_Parameters entry '${req}'.`,
      });
    }
  }
  return { valid: !issues.some((i) => i.severity === "error"), issues };
}

/**
 * Evaluates a 1-zero / 2-pole SerDes CTLE transfer function:
 *   H(s) = dcGain * (1 + s/wz) / ((1 + s/wp1)*(1 + s/wp2))
 */
export function evaluateAmiCtleResponse(
  params: { dcGainLinear: number; fzHz: number; fp1Hz: number; fp2Hz: number },
  frequenciesHz: readonly number[],
): Array<{ freqHz: number; magDb: number; phaseDeg: number }> {
  const wz = 2 * Math.PI * params.fzHz;
  const wp1 = 2 * Math.PI * params.fp1Hz;
  const wp2 = 2 * Math.PI * params.fp2Hz;

  return frequenciesHz.map((f) => {
    const w = 2 * Math.PI * f;
    const mag = params.dcGainLinear * (Math.hypot(1, w / wz) / (Math.hypot(1, w / wp1) * Math.hypot(1, w / wp2)));
    const phaseRad = Math.atan2(w / wz, 1) - Math.atan2(w / wp1, 1) - Math.atan2(w / wp2, 1);
    return {
      freqHz: f,
      magDb: 20 * Math.log10(Math.max(1e-12, mag)),
      phaseDeg: (phaseRad * 180) / Math.PI,
    };
  });
}
