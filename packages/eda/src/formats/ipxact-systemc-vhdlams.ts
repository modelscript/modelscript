// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Extended Electrical, IC/SoC, Analog/Mixed-Signal & Power Electronics Formats:
 *  - IP-XACT (IEEE 1685) XML Parser, Serializer & Register-Map Auditor
 *  - SystemC (IEEE 1666) Structural & TLM-2.0 Extractor
 *  - VHDL-AMS (IEEE 1076.1) Terminal/Quantity/Simultaneous Equation Extractor
 *  - Eagle XML (.sch) & Altium ASCII Netlist Importers -> NetlistGraph
 *  - PLECS / PSIM Netlist Parser & Switching Converter Analytical Estimator
 */

import { unescapeXml } from "@modelscript/runtime";
import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "../ecad/netlist.js";

function extractXml(xml: string, tag: string): Array<{ attrs: Record<string, string>; body: string }> {
  let cleaned = xml;
  let prev: string;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, "");
  } while (cleaned !== prev);
  const out: Array<{ attrs: Record<string, string>; body: string }> = [];
  const re = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${tag}(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?${tag}>)`,
    "g",
  );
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

function firstText(xml: string, tag: string): string | undefined {
  const el = extractXml(xml, tag)[0];
  return el ? unescapeXml(el.body.trim()) : undefined;
}

// ── IP-XACT (IEEE 1685) ─────────────────────────────────────────────────

export interface IpXactField {
  name: string;
  bitOffset: number;
  bitWidth: number;
  access?: string;
}

export interface IpXactRegister {
  name: string;
  addressOffset: number;
  sizeBits: number;
  fields: IpXactField[];
}

export interface IpXactComponent {
  vendor: string;
  library: string;
  name: string;
  version: string;
  registers: IpXactRegister[];
}

export interface IpXactAuditIssue {
  severity: "error" | "warning";
  code: string;
  registerName: string;
  message: string;
}

function parseHexOrDec(val: string | undefined, fallback = 0): number {
  if (!val) return fallback;
  const s = val.trim();
  const n = s.startsWith("0x") || s.startsWith("0X") ? Number.parseInt(s.slice(2), 16) : Number(s);
  return Number.isFinite(n) ? n : fallback;
}

export function parseIpXact(xml: string): IpXactComponent {
  const vendor = firstText(xml, "vendor") ?? "vendor";
  const library = firstText(xml, "library") ?? "lib";
  const name = firstText(xml, "name") ?? "component";
  const version = firstText(xml, "version") ?? "1.0";

  const registers: IpXactRegister[] = extractXml(xml, "register").map((rEl) => {
    const rName = firstText(rEl.body, "name") ?? "REG";
    const addressOffset = parseHexOrDec(firstText(rEl.body, "addressOffset"), 0);
    const sizeBits = parseHexOrDec(firstText(rEl.body, "size"), 32);
    const fields: IpXactField[] = extractXml(rEl.body, "field").map((fEl) => {
      const acc = firstText(fEl.body, "access");
      return {
        name: firstText(fEl.body, "name") ?? "FIELD",
        bitOffset: parseHexOrDec(firstText(fEl.body, "bitOffset"), 0),
        bitWidth: parseHexOrDec(firstText(fEl.body, "bitWidth"), 1),
        ...(acc ? { access: acc } : {}),
      };
    });
    return { name: rName, addressOffset, sizeBits, fields };
  });

  return { vendor, library, name, version, registers };
}

export function serializeIpXact(comp: IpXactComponent): string {
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<ipxact:component xmlns:ipxact="http://www.accellera.org/XMLSchema/IPXACT/1685-2014">`,
    `  <ipxact:vendor>${comp.vendor}</ipxact:vendor>`,
    `  <ipxact:library>${comp.library}</ipxact:library>`,
    `  <ipxact:name>${comp.name}</ipxact:name>`,
    `  <ipxact:version>${comp.version}</ipxact:version>`,
    `  <ipxact:memoryMaps><ipxact:memoryMap><ipxact:name>MM</ipxact:name><ipxact:addressBlock><ipxact:name>AB</ipxact:name>`,
  ];
  for (const r of comp.registers) {
    lines.push(
      `    <ipxact:register>`,
      `      <ipxact:name>${r.name}</ipxact:name>`,
      `      <ipxact:addressOffset>0x${r.addressOffset.toString(16)}</ipxact:addressOffset>`,
      `      <ipxact:size>${r.sizeBits}</ipxact:size>`,
    );
    for (const f of r.fields) {
      lines.push(
        `      <ipxact:field><ipxact:name>${f.name}</ipxact:name><ipxact:bitOffset>${f.bitOffset}</ipxact:bitOffset><ipxact:bitWidth>${f.bitWidth}</ipxact:bitWidth>${f.access ? `<ipxact:access>${f.access}</ipxact:access>` : ""}</ipxact:field>`,
      );
    }
    lines.push(`    </ipxact:register>`);
  }
  lines.push(`  </ipxact:addressBlock></ipxact:memoryMap></ipxact:memoryMaps>`, `</ipxact:component>`);
  return lines.join("\n") + "\n";
}

export function auditIpXactRegisters(comp: IpXactComponent): { valid: boolean; issues: IpXactAuditIssue[] } {
  const issues: IpXactAuditIssue[] = [];
  const seenOffsets = new Map<number, string>();

  for (const r of comp.registers) {
    if (seenOffsets.has(r.addressOffset)) {
      issues.push({
        severity: "error",
        code: "IPXACT_DUP_OFFSET",
        registerName: r.name,
        message: `Register '${r.name}' shares offset 0x${r.addressOffset.toString(16)} with '${seenOffsets.get(r.addressOffset)}'.`,
      });
    }
    seenOffsets.set(r.addressOffset, r.name);

    const byteSize = Math.max(1, Math.ceil(r.sizeBits / 8));
    if (r.addressOffset % byteSize !== 0) {
      issues.push({
        severity: "warning",
        code: "IPXACT_UNALIGNED_OFFSET",
        registerName: r.name,
        message: `Register '${r.name}' offset 0x${r.addressOffset.toString(16)} is not aligned to ${byteSize} bytes.`,
      });
    }

    const usedBits = new Map<number, string>();
    for (const f of r.fields) {
      if (f.bitOffset + f.bitWidth > r.sizeBits) {
        issues.push({
          severity: "error",
          code: "IPXACT_FIELD_OUT_OF_RANGE",
          registerName: r.name,
          message: `Field '${f.name}' [${f.bitOffset + f.bitWidth - 1}:${f.bitOffset}] exceeds register size ${r.sizeBits}.`,
        });
      }
      for (let b = f.bitOffset; b < f.bitOffset + f.bitWidth; b++) {
        if (usedBits.has(b)) {
          issues.push({
            severity: "error",
            code: "IPXACT_OVERLAPPING_BITS",
            registerName: r.name,
            message: `Field '${f.name}' overlaps '${usedBits.get(b)}' at bit ${b} in '${r.name}'.`,
          });
          break;
        }
        usedBits.set(b, f.name);
      }
    }
  }
  return { valid: !issues.some((i) => i.severity === "error"), issues };
}

// ── SystemC (IEEE 1666) & VHDL-AMS (IEEE 1076.1) ────────────────────────

export interface SystemCModuleSummary {
  name: string;
  ports: Array<{ kind: "in" | "out" | "inout"; type: string; name: string }>;
  tlmSockets: Array<{ kind: "initiator" | "target"; name: string }>;
  processes: Array<{ kind: "SC_METHOD" | "SC_THREAD" | "SC_CTHREAD"; name: string }>;
}

export function parseSystemC(cppSource: string): SystemCModuleSummary[] {
  const clean = cppSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const modules: SystemCModuleSummary[] = [];
  const modRe = /\bSC_MODULE\s*\(\s*([A-Za-z_]\w*)\s*\)\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = modRe.exec(clean)) !== null) {
    let depth = 1;
    let i = m.index + m[0].length;
    const bodyStart = i;
    while (i < clean.length && depth > 0) {
      if (clean[i] === "{") depth++;
      else if (clean[i] === "}") depth--;
      i++;
    }
    const body = clean.slice(bodyStart, i - 1);
    const ports: SystemCModuleSummary["ports"] = [];
    const portRe = /\bsc_(in|out|inout)\s*<\s*([^>]+)\s*>\s+([A-Za-z_]\w*)\s*;/g;
    let pm: RegExpExecArray | null;
    while ((pm = portRe.exec(body)) !== null) {
      ports.push({ kind: pm[1] as "in" | "out" | "inout", type: pm[2]!.trim(), name: pm[3]! });
    }
    const tlmSockets: SystemCModuleSummary["tlmSockets"] = [];
    const sockRe = /\btlm_utils::simple_(initiator|target)_socket\s*<[^>]+>\s+([A-Za-z_]\w*)\s*;/g;
    let sm: RegExpExecArray | null;
    while ((sm = sockRe.exec(body)) !== null) {
      tlmSockets.push({ kind: sm[1] as "initiator" | "target", name: sm[2]! });
    }
    const processes: SystemCModuleSummary["processes"] = [];
    const procRe = /\b(SC_METHOD|SC_THREAD|SC_CTHREAD)\s*\(\s*([A-Za-z_]\w*)\s*\)/g;
    let prm: RegExpExecArray | null;
    while ((prm = procRe.exec(body)) !== null) {
      processes.push({ kind: prm[1] as "SC_METHOD" | "SC_THREAD" | "SC_CTHREAD", name: prm[2]! });
    }
    modules.push({ name: m[1]!, ports, tlmSockets, processes });
  }
  return modules;
}

export interface VhdlAmsEntitySummary {
  entityName: string;
  terminals: Array<{ name: string; nature: string }>;
  quantities: Array<{ names: string[]; natureOrType: string; across?: string; through?: string }>;
  simultaneousEquations: string[];
}

export function parseVhdlAms(source: string): VhdlAmsEntitySummary {
  const clean = source.replace(/--.*$/gm, "");
  const entM = /\bentity\s+([A-Za-z_]\w*)\s+is\b([\s\S]*?)\bend\s+(?:entity\s+)?\1?\s*;/i.exec(clean);
  const entityName = entM?.[1] ?? "unnamed";
  const entBody = entM?.[2] ?? "";

  const terminals: VhdlAmsEntitySummary["terminals"] = [];
  const termRe = /\bterminal\s+([A-Za-z_][\w,\s]*)\s*:\s*([A-Za-z_]\w*)/gi;
  let tm: RegExpExecArray | null;
  while ((tm = termRe.exec(entBody)) !== null) {
    for (const n of tm[1]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      terminals.push({ name: n, nature: tm[2]! });
    }
  }

  const quantities: VhdlAmsEntitySummary["quantities"] = [];
  const qtyRe =
    /\bquantity\s+([A-Za-z_][\w,\s]*)\s+(?:across\s+([A-Za-z_][\w,\s]*)\s+through\s+([A-Za-z_]\w*)|:\s*([A-Za-z_]\w*))/gi;
  let qm: RegExpExecArray | null;
  while ((qm = qtyRe.exec(clean)) !== null) {
    if (qm[2]) {
      quantities.push({
        names: [qm[1]!.trim(), qm[2].trim()],
        natureOrType: "real",
        across: qm[1]!.trim(),
        through: qm[2].trim(),
      });
    } else {
      quantities.push({
        names: qm[1]!
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        natureOrType: qm[4] ?? "real",
      });
    }
  }

  const simultaneousEquations: string[] = [];
  const eqRe = /^\s*([^;\n]*==[^;\n]*);/gm;
  let em: RegExpExecArray | null;
  while ((em = eqRe.exec(clean)) !== null) simultaneousEquations.push(em[1]!.trim());

  return { entityName, terminals, quantities, simultaneousEquations };
}

// ── Eagle XML & Altium ASCII Netlists ───────────────────────────────────

export function parseEagleSchNetlist(xml: string): NetlistGraph {
  const components: NetlistComponent[] = [];
  const compPinMap = new Map<string, Set<string>>();

  for (const part of extractXml(xml, "part")) {
    const name = part.attrs["name"] ?? "";
    if (!name) continue;
    compPinMap.set(name, new Set());
    components.push({
      name,
      pins: [],
      placement: part.attrs["deviceset"]
        ? { footprint: part.attrs["deviceset"], layer: "TopCopper", x: 0, y: 0, angle: 0 }
        : null,
    });
  }

  const nets: Net[] = [];
  for (const netEl of extractXml(xml, "net")) {
    const id = netEl.attrs["name"] ?? "NET";
    const pins: NetlistPin[] = [];
    for (const pinref of extractXml(netEl.body, "pinref")) {
      const comp = pinref.attrs["part"] ?? "";
      const localName = pinref.attrs["pin"] ?? "";
      if (comp && localName) {
        pins.push({ name: `${comp}.${localName}`, component: comp, localName });
        compPinMap.get(comp)?.add(localName);
      }
    }
    nets.push({ id, pins });
  }

  for (const c of components) {
    c.pins = [...(compPinMap.get(c.name) ?? [])];
  }

  return {
    nets,
    components,
    totalPins: components.reduce((s, c) => s + c.pins.length, 0),
    totalConnections: nets.reduce((s, n) => s + Math.max(0, n.pins.length - 1), 0),
  };
}

export function parseAltiumAsciiNetlist(text: string): NetlistGraph {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim());
  const components: NetlistComponent[] = [];
  const compMap = new Map<string, NetlistComponent>();
  const nets: Net[] = [];
  let inNet = false;
  let currentNet: Net | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "[") {
      const refdes = lines[i + 1] ?? "";
      const footprint = lines[i + 2] ?? null;
      if (refdes) {
        const comp: NetlistComponent = {
          name: refdes,
          pins: [],
          placement: footprint ? { footprint, layer: "TopCopper", x: 0, y: 0, angle: 0 } : null,
        };
        components.push(comp);
        compMap.set(refdes, comp);
      }
      while (i < lines.length && lines[i] !== "]") i++;
      continue;
    }
    if (line === "(") {
      inNet = true;
      const netName = lines[i + 1] ?? `NET_${nets.length + 1}`;
      currentNet = { id: netName, pins: [] };
      nets.push(currentNet);
      i++;
      continue;
    }
    if (line === ")") {
      inNet = false;
      currentNet = null;
      continue;
    }
    if (inNet && currentNet && line.includes("-")) {
      const [comp, pin] = line.split("-", 2);
      if (comp && pin) {
        currentNet.pins.push({ name: `${comp}.${pin}`, component: comp, localName: pin });
        const cObj = compMap.get(comp);
        if (cObj && !cObj.pins.includes(pin)) cObj.pins.push(pin);
      }
    }
  }

  return {
    nets,
    components,
    totalPins: components.reduce((s, c) => s + c.pins.length, 0),
    totalConnections: nets.reduce((s, n) => s + Math.max(0, n.pins.length - 1), 0),
  };
}

// ── PLECS / PSIM Power Electronics Converter Analyzer ───────────────────

export function parsePlecsNetlist(xmlOrText: string): {
  components: Array<{ name: string; type: string; params: Record<string, string> }>;
  connections: Array<{ from: string; to: string }>;
} {
  const components = extractXml(xmlOrText, "Component").map((c) => {
    const params: Record<string, string> = {};
    for (const p of extractXml(c.body, "Parameter")) {
      if (p.attrs["Name"]) params[p.attrs["Name"]!] = p.attrs["Value"] ?? p.body.trim();
    }
    return { name: c.attrs["Name"] ?? "", type: c.attrs["Type"] ?? "Component", params };
  });
  const connections = extractXml(xmlOrText, "Connection").map((c) => ({
    from: c.attrs["SrcComponent"] ?? c.attrs["From"] ?? "",
    to: c.attrs["DstComponent"] ?? c.attrs["To"] ?? "",
  }));
  return { components, connections };
}

export function analyzeSwitchingConverter(params: {
  topology: "buck" | "boost" | "buck-boost";
  vinV: number;
  dutyCycle: number;
  switchingFreqHz: number;
  inductanceH: number;
  capacitanceF: number;
  loadResistanceOhm: number;
}): {
  voutV: number;
  iLoadA: number;
  inductorRippleA: number;
  capacitorRippleV: number;
  mode: "CCM" | "DCM";
} {
  const D = Math.max(0.01, Math.min(0.98, params.dutyCycle));
  const fs = params.switchingFreqHz;
  const L = params.inductanceH;
  const C = params.capacitanceF;
  const R = params.loadResistanceOhm;

  let voutV: number;
  let inductorRippleA: number;
  let iInductorAvgA: number;
  let capacitorRippleV: number;

  if (params.topology === "buck") {
    voutV = params.vinV * D;
    const iLoad = voutV / R;
    inductorRippleA = ((params.vinV - voutV) * D) / (L * fs);
    iInductorAvgA = iLoad;
    capacitorRippleV = inductorRippleA / (8 * fs * C);
  } else if (params.topology === "boost") {
    voutV = params.vinV / (1 - D);
    const iLoad = voutV / R;
    inductorRippleA = (params.vinV * D) / (L * fs);
    iInductorAvgA = iLoad / (1 - D);
    capacitorRippleV = (iLoad * D) / (fs * C);
  } else {
    voutV = (params.vinV * D) / (1 - D);
    const iLoad = voutV / R;
    inductorRippleA = (params.vinV * D) / (L * fs);
    iInductorAvgA = iLoad / (1 - D);
    capacitorRippleV = (iLoad * D) / (fs * C);
  }

  const mode = iInductorAvgA >= 0.5 * inductorRippleA ? "CCM" : "DCM";
  return {
    voutV,
    iLoadA: voutV / R,
    inductorRippleA,
    capacitorRippleV,
    mode,
  };
}
