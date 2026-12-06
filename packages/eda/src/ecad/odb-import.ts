// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ODB++ v8.1 Archive Importer (Directory / POSIX USTAR TAR) &
 * Cross-Format IPC-2581 Parity Checker.
 */

import type { LayerStackup, PCBLayout, PadDefinition, TraceSegment, ViaDefinition } from "./gerber.js";
import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "./netlist.js";

export interface OdbMatrixLayer {
  row: number;
  name: string;
  type: string;
  context: string;
  polarity: string;
}

export interface OdbImportMetadata {
  jobName: string;
  stepName: string;
  units: "MM" | "INCH";
  matrixLayers: OdbMatrixLayer[];
}

export interface OdbImportResult {
  layout: PCBLayout;
  metadata: OdbImportMetadata;
  warnings: string[];
}

export interface CrossFormatParityReport {
  matches: boolean;
  odbCounts: { layers: number; components: number; nets: number; traces: number; pads: number };
  ipcCounts: { layers: number; components: number; nets: number; traces: number; pads: number };
  missingInOdbComponents: string[];
  missingInIpcComponents: string[];
  differences: string[];
}

// ── POSIX USTAR Unpacker ────────────────────────────────────────────────

export function extractUstarArchive(tarBytes: Uint8Array): Record<string, string> {
  const files: Record<string, string> = {};
  const decoder = new TextDecoder();
  let offset = 0;

  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
    const prefix = decoder.decode(header.subarray(345, 500)).replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeStr = decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim();
    const size = Number.parseInt(sizeStr || "0", 8);
    const typeFlag = String.fromCharCode(header[156] ?? 48);

    offset += 512;
    if (Number.isFinite(size) && size >= 0 && offset + size <= tarBytes.length) {
      if (typeFlag === "0" || typeFlag === "\0") {
        files[fullName] = decoder.decode(tarBytes.subarray(offset, offset + size));
      }
      const padded = Math.ceil(size / 512) * 512;
      offset += padded;
    } else {
      break;
    }
  }

  return files;
}

// ── ODB++ Feature & Metadata Parsers ────────────────────────────────────

function parseOdbSymbolWidthMm(
  symbolName: string,
  unitScale: number,
): {
  shape: PadDefinition["shape"];
  width: number;
  height: number;
} {
  const s = symbolName.trim().toLowerCase();
  let m = /^round(\d+(?:\.\d+)?)/.exec(s);
  if (m) {
    const d = (Number(m[1]) / 1000) * unitScale;
    return { shape: "circle", width: d, height: d };
  }
  m = /^r(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)/.exec(s);
  if (m) {
    return {
      shape: "rect",
      width: (Number(m[1]) / 1000) * unitScale,
      height: (Number(m[2]) / 1000) * unitScale,
    };
  }
  m = /^oval(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)/.exec(s);
  if (m) {
    return {
      shape: "roundrect",
      width: (Number(m[1]) / 1000) * unitScale,
      height: (Number(m[2]) / 1000) * unitScale,
    };
  }
  m = /^rect(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)/.exec(s);
  if (m) {
    return {
      shape: "oval",
      width: (Number(m[1]) / 1000) * unitScale,
      height: (Number(m[2]) / 1000) * unitScale,
    };
  }
  return { shape: "circle", width: 0.25, height: 0.25 };
}

function mapOdbLayerToCanonical(name: string): string {
  const low = name.toLowerCase();
  if (low.includes("top_copper") || low === "top" || low === "f.cu") return "TopCopper";
  if (low.includes("bottom_copper") || low === "bottom" || low === "b.cu") return "BottomCopper";
  if (low.includes("outline")) return "BoardOutline";
  return name;
}

function parseMatrix(text: string): OdbMatrixLayer[] {
  const layers: OdbMatrixLayer[] = [];
  const blocks = text.split(/LAYER\s*\{/i).slice(1);
  for (const blk of blocks) {
    const body = blk.split("}")[0] ?? "";
    const props: Record<string, string> = {};
    for (const line of body.split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq > 0) props[line.slice(0, eq).trim().toUpperCase()] = line.slice(eq + 1).trim();
    }
    if (props["NAME"]) {
      layers.push({
        row: Number(props["ROW"] ?? layers.length + 1),
        name: props["NAME"]!,
        type: props["TYPE"] ?? "SIGNAL",
        context: props["CONTEXT"] ?? "BOARD",
        polarity: props["POLARITY"] ?? "POSITIVE",
      });
    }
  }
  return layers;
}

function parseFeatures(text: string, canonicalLayer: string): { traces: TraceSegment[]; pads: PadDefinition[] } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let unitScale = 1; // MM -> 1, INCH -> 25.4
  const symbols = new Map<string, string>();
  const traces: TraceSegment[] = [];
  const pads: PadDefinition[] = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("UNITS=")) {
      unitScale = line.includes("INCH") ? 25.4 : 1;
      continue;
    }
    const symMatch = /^\$(\d+)\s+(\S+)/.exec(line);
    if (symMatch) {
      symbols.set(`$${symMatch[1]}`, symMatch[2]!);
      continue;
    }
    if (line.startsWith("L ")) {
      const parts = line.split(/\s+/);
      const xs = Number(parts[1]) * unitScale;
      const ys = Number(parts[2]) * unitScale;
      const xe = Number(parts[3]) * unitScale;
      const ye = Number(parts[4]) * unitScale;
      const symName = symbols.get(parts[5] ?? "") ?? "round200";
      const geom = parseOdbSymbolWidthMm(symName, unitScale);
      traces.push({
        start: [xs, ys],
        end: [xe, ye],
        width: geom.width,
        layer: canonicalLayer,
        net: parts[7] && parts[7] !== "0" ? `NET_${parts[7]}` : "",
      });
    } else if (line.startsWith("P ")) {
      const parts = line.split(/\s+/);
      const x = Number(parts[1]) * unitScale;
      const y = Number(parts[2]) * unitScale;
      const symName = symbols.get(parts[3] ?? "") ?? "round400";
      const geom = parseOdbSymbolWidthMm(symName, unitScale);
      pads.push({
        center: [x, y],
        shape: geom.shape,
        width: geom.width,
        height: geom.height,
        drill: 0,
        layer: canonicalLayer,
        net: parts[7] && parts[7] !== "0" ? `NET_${parts[7]}` : "",
        component: "",
      });
    }
  }
  return { traces, pads };
}

export function importOdbFromFiles(files: Record<string, string | Uint8Array>): OdbImportResult {
  const decoder = new TextDecoder();
  const textFiles = new Map<string, string>();
  for (const [k, v] of Object.entries(files)) {
    const norm = k.replace(/\\/g, "/").replace(/^\.\//, "");
    textFiles.set(norm, typeof v === "string" ? v : decoder.decode(v));
  }

  const warnings: string[] = [];
  const infoText = textFiles.get("misc/info") ?? "";
  const jobMatch = /^JOB=(.+)$/m.exec(infoText);
  const stepMatch = /^STEP=(.+)$/m.exec(infoText);
  const unitsMatch = /^UNITS=(.+)$/m.exec(infoText);
  const jobName = jobMatch?.[1]?.trim() ?? "odb_job";
  const stepName = stepMatch?.[1]?.trim() ?? "pcb";
  const units = unitsMatch?.[1]?.trim().toUpperCase() === "INCH" ? "INCH" : "MM";

  const matrixText = textFiles.get("matrix/matrix") ?? "";
  const matrixLayers = matrixText ? parseMatrix(matrixText) : [];

  const traces: TraceSegment[] = [];
  const pads: PadDefinition[] = [];
  const vias: ViaDefinition[] = [];
  const outlinePoints: [number, number][] = [];

  for (const [path, content] of textFiles) {
    const featMatch = /^steps\/([^/]+)\/layers\/([^/]+)\/features$/i.exec(path);
    if (!featMatch) continue;
    const rawLayer = featMatch[2]!;
    const canonical = mapOdbLayerToCanonical(rawLayer);
    const parsed = parseFeatures(content, canonical);
    if (canonical === "BoardOutline") {
      for (const seg of parsed.traces) outlinePoints.push(seg.start);
    } else {
      traces.push(...parsed.traces);
      pads.push(...parsed.pads);
    }
  }

  // Parse EDA components
  const components: NetlistComponent[] = [];
  const edaEntry = Array.from(textFiles.entries()).find(([p]) => /^steps\/[^/]+\/eda\/data$/i.test(p));
  if (edaEntry) {
    let currentComp: NetlistComponent | null = null;
    for (const raw of edaEntry[1].replace(/\r\n/g, "\n").split("\n")) {
      const line = raw.trim();
      if (line.startsWith("CMP ")) {
        const parts = line.split(/\s+/);
        currentComp = {
          name: parts[1] ?? "U",
          pins: [],
          placement: {
            footprint: parts[2] ?? "SMD",
            x: Number(parts[3] ?? 0),
            y: Number(parts[4] ?? 0),
            angle: Number(parts[5] ?? 0),
            layer: (parts[6] ?? "TOP").toUpperCase() === "BOT" ? "BottomCopper" : "TopCopper",
          },
        };
        components.push(currentComp);
      } else if (line.startsWith("TOP_PIN ") && currentComp) {
        const parts = line.split(/\s+/);
        if (parts[1]) currentComp.pins.push(parts[1]);
      }
    }
  } else {
    warnings.push("ODB++ archive is missing steps/<step>/eda/data.");
  }

  // Parse CAD netlist
  const nets: Net[] = [];
  const netEntry = Array.from(textFiles.entries()).find(([p]) => /^steps\/[^/]+\/netlists\/cad\/netlist$/i.test(p));
  if (netEntry) {
    let currentNet: Net | null = null;
    for (const raw of netEntry[1].replace(/\r\n/g, "\n").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith("UNITS=")) continue;
      if (line.startsWith("$NET ")) {
        currentNet = { id: line.slice(5).trim(), pins: [] };
        nets.push(currentNet);
      } else if (currentNet) {
        const parts = line.split(/\s+/);
        if (parts.length >= 2) {
          const pin: NetlistPin = {
            component: parts[0]!,
            localName: parts[1]!,
            name: `${parts[0]}.${parts[1]}`,
          };
          currentNet.pins.push(pin);
        }
      }
    }
  }

  const stackup: LayerStackup[] = matrixLayers
    .filter(
      (l) => l.type === "SIGNAL" || l.type === "POWER_GROUND" || l.type === "SOLDER_MASK" || l.type === "SILK_SCREEN",
    )
    .map((l, idx) => ({
      name: mapOdbLayerToCanonical(l.name),
      type:
        l.type === "SIGNAL" || l.type === "POWER_GROUND"
          ? "CONDUCTOR"
          : l.type === "SOLDER_MASK"
            ? "SOLDERMASK"
            : "SILKSCREEN",
      sequence: idx + 1,
      side: l.name.toLowerCase().includes("bottom") ? "BOTTOM" : "TOP",
    }));

  const netlist: NetlistGraph = {
    nets,
    components,
    totalPins: components.reduce((s, c) => s + c.pins.length, 0),
    totalConnections: nets.reduce((s, n) => s + Math.max(0, n.pins.length - 1), 0),
  };

  return {
    layout: {
      traces,
      pads,
      vias,
      outline: outlinePoints.length >= 3 ? { vertices: outlinePoints } : null,
      netlist,
      ...(stackup.length > 0 ? { stackup } : {}),
    },
    metadata: { jobName, stepName, units, matrixLayers },
    warnings,
  };
}

export function importOdbFromTar(tarBytes: Uint8Array): OdbImportResult {
  return importOdbFromFiles(extractUstarArchive(tarBytes));
}

export function compareOdbAndIpc2581(odb: PCBLayout, ipc: PCBLayout): CrossFormatParityReport {
  const odbComps = new Set(odb.netlist.components.map((c) => c.name));
  const ipcComps = new Set(ipc.netlist.components.map((c) => c.name));
  const missingInOdbComponents = [...ipcComps].filter((c) => !odbComps.has(c)).sort();
  const missingInIpcComponents = [...odbComps].filter((c) => !ipcComps.has(c)).sort();

  const odbCounts = {
    layers: odb.stackup?.filter((s) => s.type === "CONDUCTOR").length ?? 0,
    components: odb.netlist.components.length,
    nets: odb.netlist.nets.length,
    traces: odb.traces.length,
    pads: odb.pads.length,
  };
  const ipcCounts = {
    layers: ipc.stackup?.filter((s) => s.type === "CONDUCTOR").length ?? 0,
    components: ipc.netlist.components.length,
    nets: ipc.netlist.nets.length,
    traces: ipc.traces.length,
    pads: ipc.pads.length,
  };

  const differences: string[] = [];
  if (missingInOdbComponents.length > 0) {
    differences.push(`Missing components in ODB++: ${missingInOdbComponents.join(", ")}`);
  }
  if (missingInIpcComponents.length > 0) {
    differences.push(`Missing components in IPC-2581: ${missingInIpcComponents.join(", ")}`);
  }
  if (odbCounts.nets !== ipcCounts.nets) {
    differences.push(`Net count mismatch: ODB++=${odbCounts.nets}, IPC-2581=${ipcCounts.nets}`);
  }
  if (odbCounts.traces !== ipcCounts.traces) {
    differences.push(`Trace count mismatch: ODB++=${odbCounts.traces}, IPC-2581=${ipcCounts.traces}`);
  }

  return {
    matches: differences.length === 0,
    odbCounts,
    ipcCounts,
    missingInOdbComponents,
    missingInIpcComponents,
    differences,
  };
}
