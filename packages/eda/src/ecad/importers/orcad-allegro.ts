// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Clean-room Cadence OrCAD Capture (.dsn / EDIF / PST / CIS netlist)
 * & Allegro PCB (.txt / .brd_extract Extracta / SKILL ASCII report) Importers.
 *
 * Converts OrCAD schematics/netlists and Allegro Extracta ASCII board reports
 * into ModelScript's canonical `PCBLayout`, `NetlistGraph`, and schematic
 * summaries compatible with `runDRC` and `generateManufacturingFiles`.
 */

import type {
  BoardOutline,
  BomEntry,
  CopperZone,
  PCBLayout,
  PadDefinition,
  PcbGraphicLine,
  TraceSegment,
  ViaDefinition,
} from "../gerber.js";
import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "../netlist.js";
import { parseOleCfb, type OleCfbArchive } from "./ole-cfb.js";

// ── Public Types ──

export interface OrCadSchematicImportResult {
  components: Array<{ refDes: string; value: string; footprint: string; pins: string[] }>;
  nets: Array<{ name: string; pins: Array<{ component: string; pin: string }> }>;
  warnings: string[];
}

export interface AllegroImportResult {
  layout: PCBLayout;
  warnings: string[];
  stats: {
    components: number;
    pads: number;
    tracks: number;
    vias: number;
    nets: number;
  };
}

// ── Shared Helpers ──

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

function hasOleMagic(bytes: Uint8Array): boolean {
  if (bytes.length < OLE_MAGIC.length) return false;
  for (let i = 0; i < OLE_MAGIC.length; i++) {
    if (bytes[i] !== OLE_MAGIC[i]) return false;
  }
  return true;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

// ── S-Expression Parser (EDIF & OrCAD/KiCad Capture Netlist) ──

interface SExprNode {
  head?: string;
  items: (SExprNode | string)[];
}

function parseSExpr(src: string): SExprNode | null {
  const stack: SExprNode[] = [];
  let root: SExprNode | null = null;
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i++;
      continue;
    }
    if (c === 40) {
      const node: SExprNode = { items: [] };
      if (stack.length > 0) stack[stack.length - 1]!.items.push(node);
      else root = node;
      stack.push(node);
      i++;
      continue;
    }
    if (c === 41) {
      stack.pop();
      i++;
      continue;
    }
    let tok = "";
    if (c === 34) {
      i++;
      while (i < n && src.charCodeAt(i) !== 34) {
        if (src.charCodeAt(i) === 92 && i + 1 < n) {
          i++;
        }
        tok += src[i]!;
        i++;
      }
      if (i < n) i++;
    } else {
      const start = i;
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 40 || ch === 41) break;
        i++;
      }
      tok = src.slice(start, i);
    }
    const top = stack[stack.length - 1];
    if (top) {
      if (top.head === undefined) top.head = tok.toLowerCase();
      else top.items.push(tok);
    }
  }
  return root;
}

function findChildren(node: SExprNode | null | undefined, head: string): SExprNode[] {
  if (!node) return [];
  const out: SExprNode[] = [];
  for (const item of node.items) {
    if (typeof item !== "string" && item.head === head) out.push(item);
  }
  return out;
}

function findChild(node: SExprNode | null | undefined, head: string): SExprNode | undefined {
  if (!node) return undefined;
  for (const item of node.items) {
    if (typeof item !== "string" && item.head === head) return item;
  }
  return undefined;
}

function findAllDeep(node: SExprNode | null | undefined, head: string, out: SExprNode[] = []): SExprNode[] {
  if (!node) return out;
  for (const item of node.items) {
    if (typeof item !== "string") {
      if (item.head === head) out.push(item);
      findAllDeep(item, head, out);
    }
  }
  return out;
}

function atomAt(node: SExprNode | undefined, idx = 0): string {
  const item = node?.items[idx];
  return typeof item === "string" ? item : "";
}

function edifNameOf(node: SExprNode | undefined): string {
  const first = node?.items[0];
  if (typeof first === "string") return first;
  if (first && first.head === "rename") {
    const renamed = first.items[1] ?? first.items[0];
    return typeof renamed === "string" ? renamed : "";
  }
  return "";
}

// ── OrCAD Schematic Importer ──

interface OrCadCompBuilder {
  refDes: string;
  value: string;
  footprint: string;
  pins: Set<string>;
}

function buildOrCadResult(
  compMap: Map<string, OrCadCompBuilder>,
  netMap: Map<string, Array<{ component: string; pin: string }>>,
  warnings: string[],
): OrCadSchematicImportResult {
  const components = [...compMap.values()].map((c) => ({
    refDes: c.refDes,
    value: c.value,
    footprint: c.footprint,
    pins: [...c.pins],
  }));
  const nets = [...netMap.entries()].map(([name, pins]) => ({ name, pins }));
  return { components, nets, warnings };
}

function addNetPin(
  compMap: Map<string, OrCadCompBuilder>,
  netMap: Map<string, Array<{ component: string; pin: string }>>,
  netName: string,
  component: string,
  pin: string,
): void {
  if (!netName || !component) return;
  let comp = compMap.get(component);
  if (!comp) {
    comp = { refDes: component, value: "", footprint: "", pins: new Set() };
    compMap.set(component, comp);
  }
  if (pin) comp.pins.add(pin);

  let netPins = netMap.get(netName);
  if (!netPins) {
    netPins = [];
    netMap.set(netName, netPins);
  }
  if (!netPins.some((p) => p.component === component && p.pin === pin)) {
    netPins.push({ component, pin });
  }
}

function parseOrCadExportSExpr(root: SExprNode, warnings: string[]): OrCadSchematicImportResult {
  const compMap = new Map<string, OrCadCompBuilder>();
  const netMap = new Map<string, Array<{ component: string; pin: string }>>();

  const compsSection = findChild(root, "components") ?? root;
  for (const compNode of findAllDeep(compsSection, "comp")) {
    const refDes = atomAt(compNode, 0) || atomAt(findChild(compNode, "ref"), 0);
    if (!refDes) continue;
    const value = atomAt(findChild(compNode, "value"), 0);
    const footprint = atomAt(findChild(compNode, "footprint"), 0);
    const pins = new Set<string>();

    // Optional inline pin list if present
    for (const pinNode of findChildren(compNode, "pin")) {
      const pNum = atomAt(pinNode, 0);
      if (pNum) pins.add(pNum);
    }

    const existing = compMap.get(refDes);
    if (existing) {
      if (value && !existing.value) existing.value = value;
      if (footprint && !existing.footprint) existing.footprint = footprint;
      for (const p of pins) existing.pins.add(p);
    } else {
      compMap.set(refDes, { refDes, value, footprint, pins });
    }
  }

  const netsSection = findChild(root, "nets") ?? root;
  for (const netNode of findAllDeep(netsSection, "net")) {
    const netName =
      atomAt(findChild(netNode, "name"), 0) || atomAt(netNode, 0) || atomAt(findChild(netNode, "code"), 0);
    if (!netName) continue;
    if (!netMap.has(netName)) netMap.set(netName, []);

    for (const nodeEntry of findChildren(netNode, "node")) {
      const compRef = atomAt(findChild(nodeEntry, "ref"), 0);
      const pinRef = atomAt(findChild(nodeEntry, "pin"), 0);
      if (compRef) {
        addNetPin(compMap, netMap, netName, compRef, pinRef);
      }
    }
  }

  return buildOrCadResult(compMap, netMap, warnings);
}

function parseOrCadEdif(root: SExprNode, warnings: string[]): OrCadSchematicImportResult {
  const compMap = new Map<string, OrCadCompBuilder>();
  const netMap = new Map<string, Array<{ component: string; pin: string }>>();

  for (const inst of findAllDeep(root, "instance")) {
    const refDes = edifNameOf(inst);
    if (!refDes) continue;
    const cellRef = findAllDeep(inst, "cellref")[0];
    let footprint = cellRef ? edifNameOf(cellRef) : "";
    let value = "";

    for (const prop of findChildren(inst, "property")) {
      const pName = edifNameOf(prop).toUpperCase();
      const strNode = findChild(prop, "string");
      const pVal = atomAt(strNode, 0) || atomAt(prop, 1);
      if (!pVal) continue;
      if (pName === "VALUE" || pName === "PART_VALUE") value = pVal;
      else if (pName === "PCB_FOOTPRINT" || pName === "FOOTPRINT" || pName === "JEDEC_TYPE") {
        footprint = pVal;
      }
    }

    compMap.set(refDes, { refDes, value, footprint, pins: new Set() });
  }

  for (const netNode of findAllDeep(root, "net")) {
    const netName = edifNameOf(netNode);
    if (!netName) continue;
    if (!netMap.has(netName)) netMap.set(netName, []);
    for (const portRef of findAllDeep(netNode, "portref")) {
      const pinName = edifNameOf(portRef);
      const instRef = findChild(portRef, "instanceref");
      const compName = edifNameOf(instRef);
      if (compName) {
        addNetPin(compMap, netMap, netName, compName, pinName);
      }
    }
  }

  return buildOrCadResult(compMap, netMap, warnings);
}

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1);
  }
  return t;
}

function tokenizePreservingQuotes(s: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (i >= s.length) break;
    const ch = s[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      const start = i;
      while (i < s.length && s[i] !== quote) i++;
      tokens.push(s.slice(start, i));
      if (i < s.length) i++;
    } else {
      const start = i;
      while (i < s.length && !/\s/.test(s[i]!)) i++;
      tokens.push(s.slice(start, i));
    }
  }
  return tokens;
}

function parseOrCadPstText(text: string, warnings: string[]): OrCadSchematicImportResult {
  const compMap = new Map<string, OrCadCompBuilder>();
  const netMap = new Map<string, Array<{ component: string; pin: string }>>();

  // Collapse Telesis / OrCAD comma-continuation lines
  const rawLines = text.split(/\r?\n/);
  const logicalLines: string[] = [];
  let accum = "";
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line || line.startsWith("{") || line.startsWith("#")) continue;
    const combined = accum ? `${accum} ${line}` : line;
    if (combined.endsWith(",")) {
      accum = combined.slice(0, -1).trim();
    } else {
      logicalLines.push(combined);
      accum = "";
    }
  }
  if (accum) logicalLines.push(accum);

  let section: "none" | "packages" | "nets" | "pstxnet" = "none";
  let activeNet = "";
  let activePart = "";

  for (const line of logicalLines) {
    const upper = line.toUpperCase();
    if (upper === "$PACKAGES") {
      section = "packages";
      continue;
    }
    if (upper === "$NETS") {
      section = "nets";
      continue;
    }
    if (upper === "$END") {
      section = "none";
      continue;
    }

    // Cadence pstxnet.dat / pstxprt.dat directives
    if (upper.startsWith("NET_NAME")) {
      section = "pstxnet";
      const rest = line.slice(8).trim();
      if (rest) {
        activeNet = stripQuotes(rest);
        if (activeNet && !netMap.has(activeNet)) netMap.set(activeNet, []);
      } else {
        activeNet = "__EXPECT_NET_NAME__";
      }
      continue;
    }
    if (activeNet === "__EXPECT_NET_NAME__") {
      activeNet = stripQuotes(line);
      if (activeNet && !netMap.has(activeNet)) netMap.set(activeNet, []);
      continue;
    }
    if (upper.startsWith("NODE_NAME")) {
      const toks = tokenizePreservingQuotes(line.slice(9));
      if (activeNet && toks.length >= 2) {
        addNetPin(compMap, netMap, activeNet, toks[0]!, toks[1]!);
      }
      continue;
    }
    if (upper.startsWith("PART_NAME")) {
      const toks = tokenizePreservingQuotes(line.slice(9));
      if (toks[0]) {
        activePart = toks[0];
        if (!compMap.has(activePart)) {
          compMap.set(activePart, { refDes: activePart, value: "", footprint: "", pins: new Set() });
        }
      }
      continue;
    }
    if (activePart && (upper.startsWith("JEDEC_TYPE") || upper.startsWith("VALUE"))) {
      const colonIdx = line.indexOf(":");
      const val = stripQuotes(
        (colonIdx >= 0 ? line.slice(colonIdx + 1) : line.replace(/^(?:JEDEC_TYPE|VALUE)\s*/i, "")).replace(/;$/, ""),
      );
      const comp = compMap.get(activePart);
      if (comp && val) {
        if (upper.startsWith("JEDEC_TYPE")) comp.footprint = val;
        else comp.value = val;
      }
      continue;
    }

    if (section === "packages") {
      const semiIdx = line.indexOf(";");
      if (semiIdx < 0) continue;
      const lhs = line.slice(0, semiIdx).trim();
      const rhs = line.slice(semiIdx + 1).trim();

      let footprint = "";
      let value = "";
      const bangIdx = lhs.indexOf("!");
      if (bangIdx >= 0) {
        const beforeBang = tokenizePreservingQuotes(lhs.slice(0, bangIdx));
        const afterBang = tokenizePreservingQuotes(lhs.slice(bangIdx + 1));
        footprint = beforeBang[0] ?? afterBang[0] ?? "";
        value = beforeBang[1] ?? afterBang[1] ?? (beforeBang[0] ? (afterBang[0] ?? "") : "");
      } else {
        const toks = tokenizePreservingQuotes(lhs);
        footprint = toks[0] ?? "";
        value = toks[1] ?? "";
      }

      const refTokens = tokenizePreservingQuotes(rhs);
      for (const refDes of refTokens) {
        if (!refDes) continue;
        const existing = compMap.get(refDes);
        if (existing) {
          if (value && !existing.value) existing.value = value;
          if (footprint && !existing.footprint) existing.footprint = footprint;
        } else {
          compMap.set(refDes, { refDes, value, footprint, pins: new Set() });
        }
      }
    } else if (section === "nets") {
      const semiIdx = line.indexOf(";");
      if (semiIdx < 0) continue;
      const netName = stripQuotes(line.slice(0, semiIdx));
      if (!netName) continue;
      if (!netMap.has(netName)) netMap.set(netName, []);
      const pinTokens = tokenizePreservingQuotes(line.slice(semiIdx + 1));
      for (const tok of pinTokens) {
        const dotIdx = tok.indexOf(".");
        if (dotIdx > 0) {
          addNetPin(compMap, netMap, netName, tok.slice(0, dotIdx), tok.slice(dotIdx + 1));
        }
      }
    }
  }

  return buildOrCadResult(compMap, netMap, warnings);
}

const ORCAD_INTERNAL_CLASS_NAMES = new Set([
  "CSchematic",
  "CPage",
  "CPartInst",
  "CPlacedSymbol",
  "CWire",
  "CWireSegment",
  "CNet",
  "CPackage",
  "CPin",
  "CPort",
  "CGraphicInst",
  "CTitleBlock",
  "Root Entry",
]);

function extractStringsFromBinaryBuffer(bytes: Uint8Array): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const pushStr = (s: string): void => {
    const trimmed = s.trim();
    if (trimmed.length === 0 || ORCAD_INTERNAL_CLASS_NAMES.has(trimmed)) return;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      found.push(trimmed);
    }
  };

  // Scan printable ASCII runs (>= 1 char terminated by NUL or non-printable)
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i]!;
    if (b >= 0x20 && b <= 0x7e) {
      const start = i;
      while (i < bytes.length && bytes[i]! >= 0x20 && bytes[i]! <= 0x7e) i++;
      const str = UTF8_DECODER.decode(bytes.subarray(start, i));
      if (str.length >= 2 || /^[RCLUQDJPXYFKMT0-9]$/.test(str)) {
        pushStr(str);
      }
    } else {
      i++;
    }
  }

  // Scan UTF-16LE runs (ASCII char + 0x00 byte)
  let j = 0;
  while (j + 1 < bytes.length) {
    const lo = bytes[j]!;
    const hi = bytes[j + 1]!;
    if (hi === 0 && lo >= 0x20 && lo <= 0x7e) {
      let s = "";
      while (j + 1 < bytes.length && bytes[j + 1] === 0 && bytes[j]! >= 0x20 && bytes[j]! <= 0x7e) {
        s += String.fromCharCode(bytes[j]!);
        j += 2;
      }
      if (s.length >= 2) pushStr(s);
    } else {
      j++;
    }
  }

  return found;
}

function extractLengthPrefixedOrderedStrings(bytes: Uint8Array): string[] {
  const strings: string[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = 0;

  while (i < bytes.length) {
    // Check u16 LE length-prefixed ASCII string (standard OrCAD Capture .dsn string encoding)
    if (i + 2 < bytes.length) {
      const len16 = view.getUint16(i, true);
      if (len16 >= 1 && len16 <= 128 && i + 2 + len16 <= bytes.length) {
        let allAscii = true;
        for (let k = 0; k < len16; k++) {
          const c = bytes[i + 2 + k]!;
          if (c < 0x20 || c > 0x7e) {
            allAscii = false;
            break;
          }
        }
        if (allAscii) {
          strings.push(UTF8_DECODER.decode(bytes.subarray(i + 2, i + 2 + len16)));
          i += 2 + len16;
          continue;
        }
      }
    }
    // Check null-terminated ASCII run
    if (bytes[i]! >= 0x20 && bytes[i]! <= 0x7e) {
      const start = i;
      while (i < bytes.length && bytes[i]! >= 0x20 && bytes[i]! <= 0x7e) i++;
      const s = UTF8_DECODER.decode(bytes.subarray(start, i));
      if (s.length >= 1) strings.push(s);
    } else {
      i++;
    }
  }
  return strings;
}

function parseOrCadDsnOleArchive(archive: OleCfbArchive, warnings: string[]): OrCadSchematicImportResult {
  const compMap = new Map<string, OrCadCompBuilder>();
  const netMap = new Map<string, Array<{ component: string; pin: string }>>();

  // First check if any stream contains embedded ASCII netlist text
  for (const payload of archive.streams.values()) {
    const text = UTF8_DECODER.decode(payload);
    if (text.includes("(export ") || text.includes("(edif ") || text.includes("$PACKAGES") || text.includes("$NETS")) {
      const parsed = importOrCadSchematic(text);
      if (parsed.components.length > 0 || parsed.nets.length > 0) {
        return parsed;
      }
    }
  }

  // Extract structured metadata from OrCAD .dsn binary OLE streams
  const knownFootprintsFromPackages = new Set<string>();
  for (const [streamPath, payload] of archive.streams.entries()) {
    const lowerPath = streamPath.toLowerCase();
    if (lowerPath.startsWith("packages/") || lowerPath.includes("/packages/")) {
      const pkgName = streamPath.split("/").pop() ?? "";
      if (pkgName) knownFootprintsFromPackages.add(pkgName);
    }

    const text = UTF8_DECODER.decode(payload);
    // Support pipe/key-value encoded metadata inside binary .dsn streams
    if (text.includes("|") && text.includes("=")) {
      const lines = text.split(/\r?\n|\0/).filter((l) => l.includes("="));
      for (const line of lines) {
        const fields: Record<string, string> = {};
        for (const part of line.split("|")) {
          const eq = part.indexOf("=");
          if (eq > 0) {
            fields[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim();
          }
        }
        const refDes = fields["REFDES"] ?? fields["REFERENCE"] ?? fields["COMP"];
        if (refDes) {
          const existing = compMap.get(refDes) ?? {
            refDes,
            value: "",
            footprint: "",
            pins: new Set<string>(),
          };
          if (fields["VALUE"]) existing.value = fields["VALUE"];
          if (fields["FOOTPRINT"]) existing.footprint = fields["FOOTPRINT"];
          if (fields["PINS"]) {
            for (const p of fields["PINS"].split(",")) {
              if (p.trim()) existing.pins.add(p.trim());
            }
          }
          compMap.set(refDes, existing);
        }
        const netName = fields["NET"] ?? fields["NETNAME"];
        if (netName) {
          if (!netMap.has(netName)) netMap.set(netName, []);
          const pinsRaw = fields["NODES"] ?? fields["PINS"];
          if (pinsRaw) {
            for (const tok of pinsRaw.split(/[\s,]+/)) {
              const dot = tok.indexOf(".");
              if (dot > 0) {
                addNetPin(compMap, netMap, netName, tok.slice(0, dot), tok.slice(dot + 1));
              }
            }
          }
        }
      }
      continue;
    }

    // Parse OrCAD Capture binary property sequences (`Reference`, `Value`, `PCB Footprint`, `NetName`, etc.)
    const ordered = extractLengthPrefixedOrderedStrings(payload);
    let currentComp: OrCadCompBuilder | null = null;
    for (let idx = 0; idx < ordered.length; idx++) {
      const tok = ordered[idx]!;
      if (ORCAD_INTERNAL_CLASS_NAMES.has(tok)) continue;

      const lowerTok = tok.toLowerCase();
      const nextTok = ordered[idx + 1] ?? "";
      if (
        (lowerTok === "reference" || lowerTok === "part reference" || lowerTok === "refdes") &&
        nextTok &&
        !ORCAD_INTERNAL_CLASS_NAMES.has(nextTok)
      ) {
        currentComp = compMap.get(nextTok) ?? {
          refDes: nextTok,
          value: "",
          footprint: "",
          pins: new Set<string>(),
        };
        compMap.set(nextTok, currentComp);
        idx++;
        continue;
      }
      if (
        (lowerTok === "value" || lowerTok === "part value") &&
        currentComp &&
        nextTok &&
        !ORCAD_INTERNAL_CLASS_NAMES.has(nextTok)
      ) {
        currentComp.value = nextTok;
        idx++;
        continue;
      }
      if (
        (lowerTok === "pcb footprint" || lowerTok === "footprint") &&
        currentComp &&
        nextTok &&
        !ORCAD_INTERNAL_CLASS_NAMES.has(nextTok)
      ) {
        currentComp.footprint = nextTok;
        idx++;
        continue;
      }
      if ((lowerTok === "net" || lowerTok === "netname" || lowerTok === "net name") && nextTok) {
        if (!netMap.has(nextTok)) netMap.set(nextTok, []);
        idx++;
        continue;
      }
      if (lowerTok === "pin" && currentComp && nextTok) {
        currentComp.pins.add(nextTok);
        idx++;
        continue;
      }
      // Match `COMP.PIN` tokens inside net/wire streams
      const pinConnMatch = /^([A-Z]{1,4}\d+)\.([A-Za-z0-9_]+)$/.exec(tok);
      if (pinConnMatch) {
        const compRef = pinConnMatch[1]!;
        const pinNum = pinConnMatch[2]!;
        const comp = compMap.get(compRef) ?? {
          refDes: compRef,
          value: "",
          footprint: "",
          pins: new Set<string>(),
        };
        comp.pins.add(pinNum);
        compMap.set(compRef, comp);
      }
    }

    // Fallback scan for UTF-16LE / ASCII tokens if no explicit property pairs were found
    if (compMap.size === 0 && (lowerPath.includes("page") || lowerPath.includes("schematic"))) {
      const strs = extractStringsFromBinaryBuffer(payload);
      for (const s of strs) {
        if (/^[RCLUQDJPXY]\d+$/.test(s) && !compMap.has(s)) {
          compMap.set(s, { refDes: s, value: "", footprint: "", pins: new Set() });
        } else if (/^(?:VCC|VDD|VSS|GND|3V3|5V|1V8|SDA|SCL|MOSI|MISO|CLK|RESET|N\d+)$/i.test(s)) {
          if (!netMap.has(s)) netMap.set(s, []);
        }
      }
    }
  }

  // Attach single package footprint heuristic if components lack footprints and package stream exists
  if (knownFootprintsFromPackages.size === 1) {
    const [onlyPkg] = [...knownFootprintsFromPackages];
    for (const c of compMap.values()) {
      if (!c.footprint && onlyPkg) c.footprint = onlyPkg;
    }
  }

  if (compMap.size === 0 && netMap.size === 0) {
    warnings.push("No OrCAD schematic components or nets extracted from binary .dsn OLE container.");
  }

  return buildOrCadResult(compMap, netMap, warnings);
}

/**
 * Import an OrCAD Capture schematic/netlist from either ASCII text
 * (OrCAD `(export ...)` / EDIF 2 0 0 / `$PACKAGES` & `$NETS` PST netlist)
 * or a binary `.dsn` OLE/CFB container.
 */
export function importOrCadSchematic(input: Uint8Array | string): OrCadSchematicImportResult {
  const warnings: string[] = [];

  if (input instanceof Uint8Array) {
    if (hasOleMagic(input)) {
      try {
        const archive = parseOleCfb(input);
        return parseOrCadDsnOleArchive(archive, warnings);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to parse binary OrCAD .dsn OLE/CFB container: ${msg}`);
        return { components: [], nets: [], warnings };
      }
    }
    return importOrCadSchematic(UTF8_DECODER.decode(input));
  }

  const trimmed = input.trim();
  if (!trimmed) {
    warnings.push("Empty OrCAD schematic/netlist input.");
    return { components: [], nets: [], warnings };
  }

  if (trimmed.startsWith("(")) {
    const root = parseSExpr(trimmed);
    if (root?.head === "edif") {
      return parseOrCadEdif(root, warnings);
    }
    if (root?.head === "export" || root?.head === "netlist") {
      return parseOrCadExportSExpr(root, warnings);
    }
    if (root) {
      return parseOrCadExportSExpr(root, warnings);
    }
  }

  if (
    trimmed.includes("$PACKAGES") ||
    trimmed.includes("$NETS") ||
    trimmed.includes("NET_NAME") ||
    trimmed.includes("PART_NAME")
  ) {
    return parseOrCadPstText(trimmed, warnings);
  }

  warnings.push("Unrecognized OrCAD schematic/netlist format.");
  return { components: [], nets: [], warnings };
}

// ── Cadence Allegro Extracta ASCII Board Importer ──

type AllegroUnit = "mil" | "mm" | "micron" | "inch";

function parseAllegroUnitToken(raw: string | undefined): AllegroUnit | undefined {
  if (!raw) return undefined;
  const u = raw.trim().toUpperCase();
  if (u === "MIL" || u === "MILS") return "mil";
  if (u === "MM" || u === "MILLIMETER" || u === "MILLIMETERS") return "mm";
  if (u === "MICRON" || u === "MICRONS" || u === "UM") return "micron";
  if (u === "INCH" || u === "INCHES" || u === "IN") return "inch";
  return undefined;
}

function parseAllegroLength(raw: string | undefined, fallbackMm: number, defaultUnit: AllegroUnit): number {
  if (raw === undefined) return fallbackMm;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return fallbackMm;
  const match = /^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(mm|mils?|um|microns?|in|inch)?$/.exec(trimmed);
  if (!match) return fallbackMm;
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num)) return fallbackMm;
  const suffix = match[2];
  const unit: AllegroUnit =
    suffix === "mm"
      ? "mm"
      : suffix === "mil" || suffix === "mils"
        ? "mil"
        : suffix === "um" || suffix === "micron" || suffix === "microns"
          ? "micron"
          : suffix === "in" || suffix === "inch"
            ? "inch"
            : defaultUnit;
  if (unit === "mm") return round6(num);
  if (unit === "mil") return round6(num * 0.0254);
  if (unit === "micron") return round6(num * 0.001);
  return round6(num * 25.4);
}

function parseAllegroNum(raw: string | undefined, fallback = 0): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseFloat(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

function mapAllegroLayer(rawLayer: string | undefined): string {
  const norm = (rawLayer ?? "TOP")
    .trim()
    .toUpperCase()
    .replace(/^ETCH\//, "")
    .replace(/^VIA CLASS\//, "")
    .replace(/^PIN\//, "")
    .replace(/[\s_-]+/g, "");

  if (norm === "TOP" || norm === "L1" || norm === "LAYER1") return "TopCopper";
  if (norm === "BOTTOM" || norm === "BOT") return "BottomCopper";
  const innerMatch = /^(?:INNER|INTERNAL|INT|IN|MID|PLANE|PWR|SIGNAL)(\d+)$/.exec(norm);
  if (innerMatch) return `InnerCopper${innerMatch[1]!}`;
  if (norm.includes("INNER")) {
    const digits = /(\d+)/.exec(norm);
    return `InnerCopper${digits ? digits[1]! : "1"}`;
  }
  if (norm.includes("OUTLINE") || norm === "BOARDGEOMETRY" || norm === "BOARD") {
    return "BoardOutline";
  }
  if (norm.includes("SILKSCREENTOP") || norm === "TOPSILKSCREEN" || norm === "SST") {
    return "TopSilkscreen";
  }
  if (norm.includes("SILKSCREENBOTTOM") || norm === "BOTTOMSILKSCREEN" || norm === "SSB") {
    return "BottomSilkscreen";
  }
  if (norm.includes("SOLDERMASKTOP")) return "TopSolderMask";
  if (norm.includes("SOLDERMASKBOTTOM")) return "BottomSolderMask";
  return rawLayer?.trim() || "TopCopper";
}

function isCopperLayer(layer: string): boolean {
  return layer === "TopCopper" || layer === "BottomCopper" || layer.startsWith("InnerCopper");
}

function mapAllegroPadShape(rawShape: string | undefined): PadDefinition["shape"] {
  const s = (rawShape ?? "CIRCLE")
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, "");
  if (s === "RECT" || s === "RECTANGLE" || s === "SQUARE" || s === "OBLONGX" || s === "OBLONGY") {
    return "rect";
  }
  if (s === "ROUNDEDRECT" || s === "ROUNDRECT" || s === "ROUNDEDRECTANGLE") return "roundrect";
  if (s === "OVAL" || s === "OBLONG" || s === "SLOT") return "oval";
  return "circle";
}

function splitDelimitedFields(line: string): string[] {
  if (line.includes("!")) {
    const parts = line.split("!");
    // Strip trailing empty element if line ends with `!`
    if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
    return parts.map((p) => p.trim());
  }
  if (line.includes("|")) {
    return line.split("|").map((p) => p.trim());
  }
  if (line.includes("\t")) {
    return line.split("\t").map((p) => p.trim());
  }
  return line.split(",").map((p) => p.trim());
}

function parseKeyValTokens(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  const tokens = line.includes("!") ? line.split("!") : tokenizePreservingQuotes(line);
  for (const tok of tokens) {
    const trimmed = tok.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toUpperCase();
    const val = stripQuotes(trimmed.slice(eqIdx + 1).trim());
    out[key] = val;
  }
  return out;
}

function chainOutlineSegments(
  segments: Array<{ start: [number, number]; end: [number, number] }>,
): BoardOutline | null {
  if (segments.length < 3) return null;
  const remaining = segments.map((s) => ({ ...s }));
  const first = remaining.shift()!;
  const vertices: [number, number][] = [first.start, first.end];
  const epsSq = 1e-6;
  const distSq = (a: [number, number], b: [number, number]): number => {
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    return dx * dx + dy * dy;
  };

  while (remaining.length > 0) {
    const tail = vertices[vertices.length - 1]!;
    let hit = -1;
    let rev = false;
    for (let i = 0; i < remaining.length; i++) {
      const s = remaining[i]!;
      if (distSq(tail, s.start) <= epsSq) {
        hit = i;
        rev = false;
        break;
      }
      if (distSq(tail, s.end) <= epsSq) {
        hit = i;
        rev = true;
        break;
      }
    }
    if (hit < 0) break;
    const [seg] = remaining.splice(hit, 1);
    const nextPt = rev ? seg!.start : seg!.end;
    if (distSq(nextPt, vertices[0]!) <= epsSq) break;
    vertices.push(nextPt);
  }
  return vertices.length >= 3 ? { vertices } : null;
}

/**
 * Import a Cadence Allegro PCB Extracta ASCII report / SKILL-extracted table
 * (`.txt` / `.brd_extract`) into a canonical `PCBLayout` and summary stats.
 */
export function importAllegroBoard(source: string): AllegroImportResult {
  const warnings: string[] = [];
  const trimmed = source.trim();

  if (!trimmed) {
    warnings.push("Empty Allegro Extracta board input.");
    return {
      layout: {
        traces: [],
        pads: [],
        vias: [],
        outline: null,
        netlist: { nets: [], components: [], totalPins: 0, totalConnections: 0 },
      },
      warnings,
      stats: { components: 0, pads: 0, tracks: 0, vias: 0, nets: 0 },
    };
  }

  let docUnit: AllegroUnit = "mm";
  let activeColumns: string[] = [];
  let activeNet = "";
  let activeClass = "";

  interface RawAllegroRow {
    tag: string;
    fields: Record<string, string>;
    unit: AllegroUnit;
    contextNet: string;
    contextClass: string;
  }

  const rows: RawAllegroRow[] = [];
  const lines = source.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;

    // Unit directives: `U!MIL!`, `UNITS=MM`, `UNITS: MIL`
    if (/^U!/i.test(line)) {
      const parts = splitDelimitedFields(line.slice(2));
      for (const p of parts) {
        const parsed = parseAllegroUnitToken(p);
        if (parsed) docUnit = parsed;
      }
      continue;
    }
    const unitDecl = /^UNITS\s*[:=]\s*([A-Za-z]+)/i.exec(line);
    if (unitDecl) {
      const parsed = parseAllegroUnitToken(unitDecl[1]);
      if (parsed) docUnit = parsed;
      continue;
    }

    // Allegro Extracta header lines: `J!...` and `A!...`
    if (/^J!/i.test(line)) {
      const afterJ = line.slice(2);
      if (afterJ.includes("=")) {
        const kv = parseKeyValTokens(afterJ);
        const u = parseAllegroUnitToken(kv["UNITS"] ?? kv["DESIGN_UNITS"]);
        if (u) docUnit = u;
        if (Object.keys(kv).length > 0) {
          rows.push({
            tag: "J",
            fields: kv,
            unit: docUnit,
            contextNet: activeNet,
            contextClass: activeClass,
          });
        }
      } else {
        const parts = splitDelimitedFields(afterJ);
        for (const p of parts) {
          const parsed = parseAllegroUnitToken(p);
          if (parsed) docUnit = parsed;
        }
      }
      continue;
    }

    if (/^A!/i.test(line)) {
      activeColumns = splitDelimitedFields(line.slice(2)).map((c) => c.toUpperCase());
      continue;
    }

    if (/^S!/i.test(line)) {
      const values = splitDelimitedFields(line.slice(2));
      const fields: Record<string, string> = {};
      if (activeColumns.length > 0) {
        for (let i = 0; i < activeColumns.length; i++) {
          const col = activeColumns[i]!;
          if (col && values[i] !== undefined) {
            fields[col] = stripQuotes(values[i]!);
          }
        }
      } else if (line.includes("=")) {
        Object.assign(fields, parseKeyValTokens(line.slice(2)));
      }
      const rowUnit = parseAllegroUnitToken(fields["DESIGN_UNITS"] ?? fields["UNITS"]) ?? docUnit;
      rows.push({
        tag: "S",
        fields,
        unit: rowUnit,
        contextNet: activeNet,
        contextClass: activeClass,
      });
      continue;
    }

    // Section / SKILL tags: `!NET_NAME`, `!COMP`, `!PIN`, `!SEG`, `!VIA`, `!BOARD_OUTLINE`
    if (line.startsWith("!")) {
      const body = line.slice(1).trim();
      const upperBody = body.toUpperCase();
      if (upperBody.startsWith("NET_NAME")) {
        const eqIdx = body.indexOf("=");
        const val = eqIdx >= 0 ? body.slice(eqIdx + 1).trim() : body.slice(8).trim();
        activeNet = stripQuotes(val);
        continue;
      }
      if (upperBody.startsWith("CLASS")) {
        const eqIdx = body.indexOf("=");
        activeClass = stripQuotes(eqIdx >= 0 ? body.slice(eqIdx + 1).trim() : body.slice(5).trim());
        continue;
      }
      const spaceIdx = body.search(/[\s!]/);
      const tag = (spaceIdx >= 0 ? body.slice(0, spaceIdx) : body).toUpperCase();
      const rest = spaceIdx >= 0 ? body.slice(spaceIdx + 1) : "";
      const fields = parseKeyValTokens(rest);
      if (Object.keys(fields).length > 0) {
        rows.push({
          tag,
          fields,
          unit: docUnit,
          contextNet: activeNet,
          contextClass: activeClass,
        });
      }
      continue;
    }

    // Standalone key=value lines (`CLASS=ETCH ...`, `REFDES=R1 ...`, etc.)
    if (line.includes("=")) {
      const fields = parseKeyValTokens(line);
      if (Object.keys(fields).length > 0) {
        const u = parseAllegroUnitToken(fields["UNITS"] ?? fields["DESIGN_UNITS"]) ?? docUnit;
        rows.push({
          tag: fields["RECORD"]?.toUpperCase() ?? "",
          fields,
          unit: u,
          contextNet: activeNet,
          contextClass: activeClass,
        });
      }
    }
  }

  // Process extracted rows into canonical PCBLayout
  const compMap = new Map<string, NetlistComponent>();
  const compPinSets = new Map<string, Set<string>>();
  const bom: Record<string, BomEntry> = {};
  const netPinsMap = new Map<string, NetlistPin[]>();
  const netSeenPins = new Map<string, Set<string>>();

  const ensureNet = (netName: string): void => {
    if (!netName) return;
    if (!netPinsMap.has(netName)) {
      netPinsMap.set(netName, []);
      netSeenPins.set(netName, new Set());
    }
  };

  const ensureComp = (refDes: string): NetlistComponent => {
    let comp = compMap.get(refDes);
    if (!comp) {
      comp = { name: refDes, pins: [], placement: null };
      compMap.set(refDes, comp);
      compPinSets.set(refDes, new Set());
    }
    return comp;
  };

  const pads: PadDefinition[] = [];
  const traces: TraceSegment[] = [];
  const vias: ViaDefinition[] = [];
  const zones: CopperZone[] = [];
  const graphicLines: PcbGraphicLine[] = [];
  const outlineSegments: Array<{ start: [number, number]; end: [number, number] }> = [];
  const explicitOutlinePts: [number, number][] = [];
  let outline: BoardOutline | null = null;
  let trackCount = 0;

  for (const row of rows) {
    const f = row.fields;
    const u = row.unit;
    const cls = (f["CLASS"] ?? row.contextClass).toUpperCase();
    const subCls = (f["SUBCLASS"] ?? f["LAYER"] ?? "").toUpperCase();
    const netName = f["NET_NAME"] ?? f["NET"] ?? row.contextNet;
    if (netName) ensureNet(netName);

    // 1. Board outline records
    const isOutlineRow =
      row.tag === "BOARD_OUTLINE" ||
      f["BOARD_OUTLINE"] !== undefined ||
      (cls.includes("BOARD") && subCls.includes("OUTLINE")) ||
      subCls === "BOARD_OUTLINE" ||
      subCls === "DESIGN_OUTLINE";

    if (isOutlineRow) {
      // Explicit point sequence or polygon vertex list
      if (f["BOARD_OUTLINE"] && f["BOARD_OUTLINE"].includes(",")) {
        const pts = f["BOARD_OUTLINE"]
          .split(";")
          .map((pair) => pair.trim().split(/[\s,]+/))
          .filter((p) => p.length >= 2)
          .map((p) => [parseAllegroLength(p[0], 0, u), parseAllegroLength(p[1], 0, u)] as [number, number]);
        if (pts.length >= 3) outline = { vertices: pts };
        continue;
      }

      const x1Raw = f["SEG_START_X"] ?? f["GRAPHIC_DATA_1"] ?? f["X1"];
      const y1Raw = f["SEG_START_Y"] ?? f["GRAPHIC_DATA_2"] ?? f["Y1"];
      const x2Raw = f["SEG_END_X"] ?? f["GRAPHIC_DATA_3"] ?? f["X2"];
      const y2Raw = f["SEG_END_Y"] ?? f["GRAPHIC_DATA_4"] ?? f["Y2"];
      if (x1Raw !== undefined && y1Raw !== undefined && x2Raw !== undefined && y2Raw !== undefined) {
        outlineSegments.push({
          start: [parseAllegroLength(x1Raw, 0, u), parseAllegroLength(y1Raw, 0, u)],
          end: [parseAllegroLength(x2Raw, 0, u), parseAllegroLength(y2Raw, 0, u)],
        });
        continue;
      }

      const vxRaw = f["X"] ?? f["VX"];
      const vyRaw = f["Y"] ?? f["VY"];
      if (vxRaw !== undefined && vyRaw !== undefined) {
        explicitOutlinePts.push([parseAllegroLength(vxRaw, 0, u), parseAllegroLength(vyRaw, 0, u)]);
        continue;
      }
    }

    // 2. Component placement (`!COMP` or `SYM_X`/`SYM_Y` or `COMP_DEVICE_TYPE`)
    const refDes = f["REFDES"] ?? f["COMP_REFDES"];
    if (
      refDes &&
      (row.tag === "COMP" ||
        f["SYM_X"] !== undefined ||
        f["SYM_Y"] !== undefined ||
        f["COMP_DEVICE_TYPE"] !== undefined ||
        f["COMP_PACKAGE"] !== undefined)
    ) {
      const comp = ensureComp(refDes);
      const footprint = f["COMP_PACKAGE"] ?? f["PACKAGE"] ?? f["COMP_DEVICE_TYPE"] ?? f["FOOTPRINT"] ?? "";
      const value = f["COMP_VALUE"] ?? f["VALUE"] ?? f["COMP_DEVICE_TYPE"] ?? "";
      const mirrored = f["SYM_MIRROR"]?.toUpperCase() === "YES" || f["SYM_MIRROR"]?.toUpperCase() === "TRUE";
      const layer = f["SYM_LAYER"] ? mapAllegroLayer(f["SYM_LAYER"]) : mirrored ? "BottomCopper" : "TopCopper";
      const x = parseAllegroLength(f["SYM_X"] ?? f["COMP_X"], 0, u);
      const y = parseAllegroLength(f["SYM_Y"] ?? f["COMP_Y"], 0, u);
      const angle = parseAllegroNum(f["SYM_ROTATE"] ?? f["ROTATION"], 0);

      comp.placement = {
        footprint: footprint || null,
        layer,
        x,
        y,
        angle,
      };
      const bomEntry: BomEntry = { refDes };
      if (footprint) bomEntry.footprint = footprint;
      if (value) bomEntry.value = value;
      bom[refDes] = bomEntry;
    }

    // 3. Via records (`VIA_X`/`VIA_Y` or `VIA` tag/class)
    const isViaRow =
      row.tag === "VIA" ||
      cls === "VIA" ||
      cls === "VIA CLASS" ||
      (f["VIA_X"] !== undefined && f["VIA_Y"] !== undefined);
    if (isViaRow) {
      const vx = parseAllegroLength(f["VIA_X"] ?? f["X"], 0, u);
      const vy = parseAllegroLength(f["VIA_Y"] ?? f["Y"], 0, u);
      const drill = parseAllegroLength(f["VIA_DRILL"] ?? f["DRILL_DIAMETER"] ?? f["HOLE_DIAMETER"], 0.3, u);
      const padDia = parseAllegroLength(f["VIA_PAD_DIAMETER"] ?? f["PAD_DIAMETER"] ?? f["PAD_WIDTH"], drill + 0.3, u);
      const annularRing = padDia > drill ? round6((padDia - drill) * 0.5) : 0.15;
      const viaDef: ViaDefinition = {
        center: [vx, vy],
        drill,
        annularRing,
        net: netName,
      };
      if (f["START_LAYER"] && f["END_LAYER"]) {
        viaDef.layers = [mapAllegroLayer(f["START_LAYER"]), mapAllegroLayer(f["END_LAYER"])];
      }
      vias.push(viaDef);
      continue;
    }

    // 4. Pin / Pad records
    const isPinRow = row.tag === "PIN" || cls === "PIN" || (f["PIN_X"] !== undefined && f["PIN_Y"] !== undefined);
    if (isPinRow) {
      const compName = refDes || "BOARD";
      ensureComp(compName);
      const pinName = f["PIN_NUMBER"] ?? f["PIN_NAME"] ?? f["PIN"] ?? String(pads.length + 1);
      const px = parseAllegroLength(f["PIN_X"] ?? f["X"], 0, u);
      const py = parseAllegroLength(f["PIN_Y"] ?? f["Y"], 0, u);
      const width = parseAllegroLength(f["PAD_WIDTH"] ?? f["PAD_SIZE_X"] ?? f["WIDTH"], 1.0, u);
      const height = parseAllegroLength(f["PAD_HEIGHT"] ?? f["PAD_SIZE_Y"] ?? f["HEIGHT"], width, u);
      const drill = parseAllegroLength(f["DRILL_DIAMETER"] ?? f["HOLE_DIAMETER"], 0, u);
      const shape = mapAllegroPadShape(f["PAD_SHAPE"] ?? f["PAD_TYPE"]);
      const rot = parseAllegroNum(f["PIN_ROTATION"] ?? f["ROTATION"], 0);
      const rawLayer = f["START_LAYER"] ?? (subCls || compMap.get(compName)?.placement?.layer || "TOP");
      const layer = mapAllegroLayer(rawLayer);
      const isPth = drill > 0 || (Boolean(f["END_LAYER"]) && f["END_LAYER"] !== f["START_LAYER"]);

      const padDef: PadDefinition = {
        center: [px, py],
        shape,
        width,
        height,
        drill,
        layer: isCopperLayer(layer) ? layer : "TopCopper",
        net: netName,
        component: compName,
      };
      if (Math.abs(rot) > 1e-3 && shape !== "circle") padDef.rotation = rot;
      if (isPth) {
        padDef.layers = [
          f["START_LAYER"] ? mapAllegroLayer(f["START_LAYER"]) : "TopCopper",
          f["END_LAYER"] ? mapAllegroLayer(f["END_LAYER"]) : "BottomCopper",
        ];
        padDef.plated = f["PLATED"]?.toUpperCase() === "NO" ? false : true;
      }
      pads.push(padDef);

      compPinSets.get(compName)?.add(pinName);
      if (netName) {
        const fullPin = `${compName}.${pinName}`;
        const seen = netSeenPins.get(netName)!;
        if (!seen.has(fullPin)) {
          seen.add(fullPin);
          netPinsMap.get(netName)!.push({ name: fullPin, component: compName, localName: pinName });
        }
      }
      continue;
    }

    // 5. Etch trace segments (`CLASS=ETCH`, `SEG_START_X/Y`, `SEG_END_X/Y`)
    const hasSegCoords =
      (f["SEG_START_X"] !== undefined &&
        f["SEG_START_Y"] !== undefined &&
        f["SEG_END_X"] !== undefined &&
        f["SEG_END_Y"] !== undefined) ||
      (f["X1"] !== undefined && f["Y1"] !== undefined && f["X2"] !== undefined && f["Y2"] !== undefined);

    if (hasSegCoords) {
      const x1 = parseAllegroLength(f["SEG_START_X"] ?? f["X1"], 0, u);
      const y1 = parseAllegroLength(f["SEG_START_Y"] ?? f["Y1"], 0, u);
      const x2 = parseAllegroLength(f["SEG_END_X"] ?? f["X2"], 0, u);
      const y2 = parseAllegroLength(f["SEG_END_Y"] ?? f["Y2"], 0, u);
      const width = parseAllegroLength(f["SEG_WIDTH"] ?? f["LINE_WIDTH"] ?? f["WIDTH"], 0.25, u);
      const layer = mapAllegroLayer(subCls || "TOP");

      if (layer === "BoardOutline") {
        outlineSegments.push({ start: [x1, y1], end: [x2, y2] });
      } else if (layer === "TopSilkscreen" || layer === "BottomSilkscreen") {
        graphicLines.push({ start: [x1, y1], end: [x2, y2], width, layer });
      } else if (cls === "ETCH" || cls === "" || isCopperLayer(layer)) {
        trackCount++;
        traces.push({
          start: [x1, y1],
          end: [x2, y2],
          width,
          layer: isCopperLayer(layer) ? layer : "TopCopper",
          net: netName,
        });
      }
      continue;
    }

    // 6. Copper zones / shapes
    if (cls === "ETCH" && f["VERTICES"]) {
      const verts = f["VERTICES"]
        .split(";")
        .map((pair) => pair.trim().split(/[\s,]+/))
        .filter((p) => p.length >= 2)
        .map((p) => [parseAllegroLength(p[0], 0, u), parseAllegroLength(p[1], 0, u)] as [number, number]);
      if (verts.length >= 3) {
        const layer = mapAllegroLayer(subCls || "TOP");
        if (isCopperLayer(layer)) {
          zones.push({ net: netName, layer, vertices: verts });
        }
      }
    }
  }

  if (!outline) {
    if (explicitOutlinePts.length >= 3) {
      outline = { vertices: explicitOutlinePts };
    } else if (outlineSegments.length >= 3) {
      outline = chainOutlineSegments(outlineSegments);
    }
  }

  // Finalize NetlistGraph
  const components: NetlistComponent[] = [];
  let totalUniquePins = 0;
  for (const [name, comp] of compMap.entries()) {
    const pins = [...(compPinSets.get(name) ?? [])];
    comp.pins = pins;
    totalUniquePins += pins.length;
    components.push(comp);
  }

  const nets: Net[] = [...netPinsMap.entries()].map(([id, pins]) => ({ id, pins }));
  const netlist: NetlistGraph = {
    nets,
    components,
    totalPins: totalUniquePins,
    totalConnections: nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0),
  };

  const layout: PCBLayout = {
    traces,
    pads,
    vias,
    outline,
    netlist,
  };
  if (zones.length > 0) layout.zones = zones;
  if (graphicLines.length > 0) layout.graphicLines = graphicLines;
  if (Object.keys(bom).length > 0) layout.bom = bom;

  if (components.length === 0 && pads.length === 0 && traces.length === 0 && vias.length === 0 && nets.length === 0) {
    warnings.push("No Allegro board records parsed from Extracta ASCII input.");
  }

  return {
    layout,
    warnings,
    stats: {
      components: components.length,
      pads: pads.length,
      tracks: trackCount,
      vias: vias.length,
      nets: nets.length,
    },
  };
}
