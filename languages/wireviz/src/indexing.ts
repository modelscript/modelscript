// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import { isMap, isPair, isScalar, isSeq, parseDocument, type Node, type Pair, type YAMLMap } from "yaml";

const COPPER_85C_AMPACITY_TABLE: ReadonlyArray<readonly [number, number]> = [
  [0.25, 6],
  [0.35, 8],
  [0.5, 11],
  [0.75, 14],
  [1.0, 17],
  [1.5, 22],
  [2.5, 30],
  [4.0, 40],
  [6.0, 52],
];

/**
 * Computes 85 °C copper automotive wire ampacity (A) from cross-sectional area (mm²).
 */
export function computeCopperAmpacity85C(gaugeMm2: number): number {
  if (!Number.isFinite(gaugeMm2) || gaugeMm2 <= 0) return 0;
  const first = COPPER_85C_AMPACITY_TABLE[0]!;
  if (gaugeMm2 <= first[0]) {
    if (Math.abs(gaugeMm2 - first[0]) < 1e-6) return first[1];
    return Math.round(first[1] * (gaugeMm2 / first[0]) * 100) / 100;
  }
  const last = COPPER_85C_AMPACITY_TABLE[COPPER_85C_AMPACITY_TABLE.length - 1]!;
  if (gaugeMm2 >= last[0]) {
    if (Math.abs(gaugeMm2 - last[0]) < 1e-6) return last[1];
    return Math.round((last[1] + (gaugeMm2 - last[0]) * 8) * 100) / 100;
  }

  for (let i = 0; i < COPPER_85C_AMPACITY_TABLE.length; i++) {
    const [g, a] = COPPER_85C_AMPACITY_TABLE[i]!;
    if (Math.abs(gaugeMm2 - g) < 1e-6) return a;
    if (i + 1 < COPPER_85C_AMPACITY_TABLE.length) {
      const [gNext, aNext] = COPPER_85C_AMPACITY_TABLE[i + 1]!;
      if (gaugeMm2 > g && gaugeMm2 < gNext) {
        const t = (gaugeMm2 - g) / (gNext - g);
        return Math.round((a + t * (aNext - a)) * 100) / 100;
      }
    }
  }
  return last[1];
}

/**
 * Normalizes wire gauge specifications (`"0.35 mm2"`, `"22 AWG"`, `0.35`) to mm².
 */
export function normalizeGaugeMm2(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const awgMatch = /^(?:AWG\s*([+-]?\d+(?:\.\d+)?)|([+-]?\d+(?:\.\d+)?)\s*AWG)$/i.exec(trimmed);
  if (awgMatch) {
    const awgNum = Number.parseFloat(awgMatch[1] ?? awgMatch[2] ?? "");
    if (!Number.isFinite(awgNum)) return undefined;
    const mm2 = 0.012668 * Math.pow(92, (36 - awgNum) / 19.5);
    return Math.round(mm2 * 1000) / 1000;
  }

  const mm2Match = /^(\d+(?:\.\d+)?)\s*(?:mm2|mm\^2|mm²)?$/i.exec(trimmed);
  if (mm2Match) {
    const val = Number.parseFloat(mm2Match[1]!);
    return Number.isFinite(val) && val > 0 ? val : undefined;
  }
  return undefined;
}

/**
 * Normalizes wire length specifications (`"4.5 m"`, `"450 cm"`, `"4500 mm"`, `4.5`) to meters.
 */
export function normalizeLengthM(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const m = /^(\d+(?:\.\d+)?)\s*(km|m|cm|mm|ft|in)?$/i.exec(trimmed);
  if (!m) return undefined;
  const val = Number.parseFloat(m[1]!);
  if (!Number.isFinite(val) || val < 0) return undefined;
  const unit = (m[2] ?? "m").toLowerCase();
  switch (unit) {
    case "km":
      return val * 1000;
    case "m":
      return val;
    case "cm":
      return val / 100;
    case "mm":
      return val / 1000;
    case "ft":
      return Math.round(val * 0.3048 * 10000) / 10000;
    case "in":
      return Math.round(val * 0.0254 * 10000) / 10000;
    default:
      return val;
  }
}

/**
 * Normalizes ASIL / safety level tokens (`"ASIL D"`, `"asil-d"`, `"D"`, `"QM"`) to canonical form.
 */
export function normalizeSafetyLevel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return undefined;
  if (trimmed === "QM") return "QM";
  const asilMatch = /^ASIL[-_\s]*([ABCD])$/.exec(trimmed);
  if (asilMatch) return `ASIL-${asilMatch[1]}`;
  if (/^[ABCD]$/.test(trimmed)) return `ASIL-${trimmed}`;
  const silMatch = /^SIL[-_\s]*([1-4])$/.exec(trimmed);
  if (silMatch) return `SIL-${silMatch[1]}`;
  const dalMatch = /^DAL[-_\s]*([ABCD])$/.exec(trimmed);
  if (dalMatch) return `DAL-${dalMatch[1]}`;
  return trimmed;
}

interface AstSpan {
  startOffset: number;
  endOffset: number;
}

interface ParsedConnector {
  name: string;
  isSplice: boolean;
  type?: string | undefined;
  style?: string | undefined;
  safetyLevel?: string | undefined;
  pins: string[];
  pinSpans: Map<string, AstSpan>;
  pinLabels: Map<string, string>;
  pinAsils: Map<string, string>;
  startOffset: number;
  endOffset: number;
  nameStartOffset: number;
  nameEndOffset: number;
}

interface ParsedCable {
  name: string;
  wirecount: number;
  gaugeMm2?: number | undefined;
  ampacityA?: number | undefined;
  lengthM?: number | undefined;
  safetyLevel?: string | undefined;
  splice?: string | undefined;
  net?: string | undefined;
  colors: string[];
  wireLabels: string[];
  wireLabelSpans: Map<number, AstSpan>;
  wireAsils: Map<number, string>;
  startOffset: number;
  endOffset: number;
  nameStartOffset: number;
  nameEndOffset: number;
}

interface WireConnectionEndpoint {
  fromConn?: string | undefined;
  fromPin?: string | undefined;
  toConn?: string | undefined;
  toPin?: string | undefined;
  sharedResources: Set<string>;
}

function getNodeRange(node: Node | null | undefined, fallbackStart = 0, fallbackEnd = 0): AstSpan {
  const r = node?.range;
  if (r && r.length >= 2) {
    return { startOffset: r[0], endOffset: r[1] };
  }
  return { startOffset: fallbackStart, endOffset: fallbackEnd };
}

function getPairRange(pair: Pair<unknown, unknown>, fallbackStart = 0, fallbackEnd = 0): AstSpan {
  const kNode = isScalar(pair.key) || isMap(pair.key) || isSeq(pair.key) ? pair.key : null;
  const vNode = isScalar(pair.value) || isMap(pair.value) || isSeq(pair.value) ? pair.value : null;
  const startOffset = kNode?.range?.[0] ?? fallbackStart;
  const endOffset = vNode?.range?.[1] ?? kNode?.range?.[1] ?? fallbackEnd;
  return { startOffset, endOffset };
}

function scalarToString(node: unknown): string | undefined {
  if (isScalar(node)) {
    const val = node.value;
    if (val === null || val === undefined) return undefined;
    return String(val);
  }
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    return String(node);
  }
  return undefined;
}

function scalarToRaw(node: unknown): unknown {
  if (isScalar(node)) return node.value;
  return node;
}

function findMapPair(map: YAMLMap, keyName: string): Pair<unknown, unknown> | undefined {
  for (const item of map.items) {
    if (!isPair(item)) continue;
    const k = scalarToString(item.key);
    if (k === keyName) return item;
  }
  return undefined;
}

function readMapScalar(map: YAMLMap, keys: string[]): unknown {
  for (const k of keys) {
    const pair = findMapPair(map, k);
    if (pair) return scalarToRaw(pair.value);
  }
  return undefined;
}

function readSeqItems(node: unknown): Array<{ value: string; span: AstSpan }> {
  if (!isSeq(node)) return [];
  const out: Array<{ value: string; span: AstSpan }> = [];
  for (const item of node.items) {
    const str = scalarToString(item);
    if (str !== undefined) {
      const span = getNodeRange(item as Node);
      out.push({ value: str, span });
    }
  }
  return out;
}

function expandPinTokens(rawTokens: string[]): string[] {
  const out: string[] = [];
  for (const tok of rawTokens) {
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(tok.trim());
    if (rangeMatch) {
      const a = Number.parseInt(rangeMatch[1]!, 10);
      const b = Number.parseInt(rangeMatch[2]!, 10);
      if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(b - a) <= 256) {
        const step = a <= b ? 1 : -1;
        for (let p = a; step > 0 ? p <= b : p >= b; p += step) {
          out.push(String(p));
        }
        continue;
      }
    }
    const trimmed = tok.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function isSpliceNameOrProps(name: string, type?: string, style?: string, isSpliceFlag?: unknown): boolean {
  if (isSpliceFlag === true) return true;
  if (type && /splice/i.test(type)) return true;
  if (style && /splice/i.test(style)) return true;
  return /^(?:SP\d+|SP[_-]|SPLICE)/i.test(name);
}

interface ChainEntry {
  name: string;
  pins: string[];
}

function parseConnectionChainItem(node: unknown): ChainEntry | null {
  if (isScalar(node)) {
    const raw = scalarToString(node);
    if (!raw) return null;
    const colonIdx = raw.indexOf(":");
    if (colonIdx > 0) {
      return {
        name: raw.slice(0, colonIdx).trim(),
        pins: expandPinTokens(raw.slice(colonIdx + 1).split(",")),
      };
    }
    return { name: raw.trim(), pins: [] };
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const name = scalarToString(pair.key);
      if (!name) continue;
      const pins: string[] = [];
      if (isSeq(pair.value)) {
        for (const item of pair.value.items) {
          const s = scalarToString(item);
          if (s !== undefined) pins.push(...expandPinTokens([s]));
        }
      } else {
        const s = scalarToString(pair.value);
        if (s !== undefined) pins.push(...expandPinTokens(s.split(",")));
      }
      return { name: name.trim(), pins };
    }
  }
  return null;
}

function parseAsilMapOrSeq(node: unknown, indexKeys: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const k = scalarToString(pair.key);
      const lvl = normalizeSafetyLevel(scalarToRaw(pair.value));
      if (k && lvl) out.set(k.trim(), lvl);
    }
  } else if (isSeq(node)) {
    for (let i = 0; i < node.items.length; i++) {
      const lvl = normalizeSafetyLevel(scalarToRaw(node.items[i]));
      const key = indexKeys[i] ?? String(i + 1);
      if (lvl) out.set(key, lvl);
    }
  }
  return out;
}

/**
 * Predicate returning true if a document should be indexed by the WireViz YAML indexer.
 */
export function canIndexWireViz(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".wireviz.yml") || lower.endsWith(".wv.yml") || lower.endsWith(".wireviz.yaml")) {
    return true;
  }
  if (text && (lower.endsWith(".yml") || lower.endsWith(".yaml") || !lower.includes("."))) {
    return /^\s*connectors\s*:/m.test(text) && (/^\s*cables\s*:/m.test(text) || /^\s*connections\s*:/m.test(text));
  }
  return false;
}

/**
 * Indexes a WireViz YAML harness document into `UnifiedWorkspace` using `yaml.parseDocument` AST ranges.
 */
export function indexWireVizDocument(ctx: DslIndexFileContext): void {
  try {
    const doc = parseDocument(ctx.text);
    if (!isMap(doc.contents)) return;
    const rootMap = doc.contents;

    let harnessTitle =
      ctx.uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.(?:wireviz|wv)\.ya?ml$/i, "") || "WireVizHarness";
    const metaPair = findMapPair(rootMap, "metadata");
    if (metaPair && isMap(metaPair.value)) {
      const title = readMapScalar(metaPair.value, ["title", "name", "pn"]);
      if (typeof title === "string" && title.trim()) {
        harnessTitle = title.trim();
      }
    }

    const rootRange = getNodeRange(rootMap, 0, ctx.text.length);
    const rootId = ctx.addSymbol(
      harnessTitle,
      "Package",
      null,
      rootRange.startOffset,
      rootRange.endOffset,
      { format: "wireviz" },
      { ruleName: "Harness", namePath: harnessTitle },
    );

    const connectors = new Map<string, ParsedConnector>();
    const connectorsPair = findMapPair(rootMap, "connectors");
    if (connectorsPair && isMap(connectorsPair.value)) {
      for (const pair of connectorsPair.value.items) {
        if (!isPair(pair)) continue;
        const connName = scalarToString(pair.key);
        if (!connName) continue;
        const pairSpan = getPairRange(pair);
        const keyNode = isScalar(pair.key) ? pair.key : null;
        const keySpan = getNodeRange(keyNode, pairSpan.startOffset, pairSpan.startOffset + connName.length);
        const body = isMap(pair.value) ? pair.value : null;

        const type = body ? scalarToString(findMapPair(body, "type")?.value) : undefined;
        const style = body ? scalarToString(findMapPair(body, "style")?.value) : undefined;
        const isSpliceFlag = body ? readMapScalar(body, ["is_splice", "isSplice"]) : undefined;
        const isSplice = isSpliceNameOrProps(connName, type, style, isSpliceFlag);
        const safetyLevel = body
          ? normalizeSafetyLevel(readMapScalar(body, ["asil", "safety_level", "safetyLevel"]))
          : undefined;

        const pinsSeq = body ? readSeqItems(findMapPair(body, "pins")?.value) : [];
        const pinLabelsSeq = body ? readSeqItems(findMapPair(body, "pinlabels")?.value) : [];
        const rawPincount = body ? readMapScalar(body, ["pincount"]) : undefined;
        const pincount = typeof rawPincount === "number" && rawPincount > 0 ? rawPincount : 0;

        const pins: string[] = [];
        const pinSpans = new Map<string, AstSpan>();
        const pinLabels = new Map<string, string>();

        if (pinsSeq.length > 0) {
          for (let i = 0; i < pinsSeq.length; i++) {
            const p = pinsSeq[i]!;
            pins.push(p.value);
            pinSpans.set(p.value, p.span);
            const lbl = pinLabelsSeq[i];
            if (lbl && lbl.value.trim()) {
              pinLabels.set(p.value, lbl.value.trim());
            }
          }
        } else if (pinLabelsSeq.length > 0) {
          for (let i = 0; i < pinLabelsSeq.length; i++) {
            const pinStr = String(i + 1);
            const lbl = pinLabelsSeq[i]!;
            pins.push(pinStr);
            pinSpans.set(pinStr, lbl.span);
            if (lbl.value.trim()) {
              pinLabels.set(pinStr, lbl.value.trim());
            }
          }
        } else if (pincount > 0) {
          for (let i = 1; i <= pincount; i++) {
            pins.push(String(i));
          }
        }

        const pinAsilNode = body
          ? (findMapPair(body, "pin_asils")?.value ??
            findMapPair(body, "pinAsils")?.value ??
            findMapPair(body, "asils")?.value)
          : undefined;
        const pinAsils = parseAsilMapOrSeq(pinAsilNode, pins);

        connectors.set(connName, {
          name: connName,
          isSplice,
          type,
          style,
          safetyLevel,
          pins,
          pinSpans,
          pinLabels,
          pinAsils,
          startOffset: pairSpan.startOffset,
          endOffset: pairSpan.endOffset,
          nameStartOffset: keySpan.startOffset,
          nameEndOffset: keySpan.endOffset,
        });
      }
    }

    const cables = new Map<string, ParsedCable>();
    const cablesPair = findMapPair(rootMap, "cables");
    if (cablesPair && isMap(cablesPair.value)) {
      for (const pair of cablesPair.value.items) {
        if (!isPair(pair)) continue;
        const cableName = scalarToString(pair.key);
        if (!cableName) continue;
        const pairSpan = getPairRange(pair);
        const keyNode = isScalar(pair.key) ? pair.key : null;
        const keySpan = getNodeRange(keyNode, pairSpan.startOffset, pairSpan.startOffset + cableName.length);
        const body = isMap(pair.value) ? pair.value : null;

        const gaugeMm2 = body ? normalizeGaugeMm2(readMapScalar(body, ["gauge"])) : undefined;
        const ampacityA = gaugeMm2 !== undefined ? computeCopperAmpacity85C(gaugeMm2) : undefined;
        const lengthM = body ? normalizeLengthM(readMapScalar(body, ["length"])) : undefined;
        const safetyLevel = body
          ? normalizeSafetyLevel(readMapScalar(body, ["asil", "safety_level", "safetyLevel"]))
          : undefined;
        const splice = body ? scalarToString(findMapPair(body, "splice")?.value)?.trim() : undefined;
        const cableNet = body
          ? scalarToString(findMapPair(body, "net")?.value ?? findMapPair(body, "signal")?.value)?.trim()
          : undefined;

        const colorsSeq = body ? readSeqItems(findMapPair(body, "colors")?.value) : [];
        const labelsNode = body
          ? (findMapPair(body, "wirelabels")?.value ??
            findMapPair(body, "labels")?.value ??
            findMapPair(body, "nets")?.value)
          : undefined;
        const labelsSeq = readSeqItems(labelsNode);
        const rawWirecount = body ? readMapScalar(body, ["wirecount"]) : undefined;
        const explicitCount = typeof rawWirecount === "number" && rawWirecount > 0 ? rawWirecount : 0;
        const wirecount = Math.max(1, explicitCount, colorsSeq.length, labelsSeq.length);

        const colors = colorsSeq.map((c) => c.value);
        const wireLabels = labelsSeq.map((l) => l.value.trim());
        const wireLabelSpans = new Map<number, AstSpan>();
        for (let i = 0; i < labelsSeq.length; i++) {
          wireLabelSpans.set(i + 1, labelsSeq[i]!.span);
        }
        for (let i = 0; i < colorsSeq.length; i++) {
          if (!wireLabelSpans.has(i + 1)) {
            wireLabelSpans.set(i + 1, colorsSeq[i]!.span);
          }
        }

        const wireAsilNode = body
          ? (findMapPair(body, "wire_asils")?.value ??
            findMapPair(body, "wireAsils")?.value ??
            findMapPair(body, "asils")?.value)
          : undefined;
        const wireAsilKeys = Array.from({ length: wirecount }, (_, i) => String(i + 1));
        const rawWireAsils = parseAsilMapOrSeq(wireAsilNode, wireAsilKeys);
        const wireAsils = new Map<number, string>();
        for (const [k, v] of rawWireAsils.entries()) {
          const idx = Number.parseInt(k, 10);
          if (Number.isFinite(idx) && idx > 0) wireAsils.set(idx, v);
        }

        cables.set(cableName, {
          name: cableName,
          wirecount,
          gaugeMm2,
          ampacityA,
          lengthM,
          safetyLevel,
          splice,
          net: cableNet,
          colors,
          wireLabels,
          wireLabelSpans,
          wireAsils,
          startOffset: pairSpan.startOffset,
          endOffset: pairSpan.endOffset,
          nameStartOffset: keySpan.startOffset,
          nameEndOffset: keySpan.endOffset,
        });
      }
    }

    // Parse connections to wire up endpoints, splice sharedResources, and pin/wire net hints
    const wireLinks = new Map<string, WireConnectionEndpoint>();
    const connectionsPair = findMapPair(rootMap, "connections");
    if (connectionsPair && isSeq(connectionsPair.value)) {
      for (const connSeqNode of connectionsPair.value.items) {
        if (!isSeq(connSeqNode)) continue;
        const chain: ChainEntry[] = [];
        for (const item of connSeqNode.items) {
          const parsed = parseConnectionChainItem(item);
          if (parsed) chain.push(parsed);
        }
        if (chain.length < 2) continue;

        const chainSplices = new Set<string>();
        for (const entry of chain) {
          const cObj = connectors.get(entry.name);
          if (cObj?.isSplice || isSpliceNameOrProps(entry.name)) {
            chainSplices.add(entry.name);
          }
        }

        for (let i = 0; i < chain.length; i++) {
          const mid = chain[i]!;
          const cable = cables.get(mid.name);
          if (!cable) continue;

          const left = i > 0 ? chain[i - 1] : undefined;
          const right = i + 1 < chain.length ? chain[i + 1] : undefined;
          const count = Math.max(mid.pins.length, left?.pins.length ?? 0, right?.pins.length ?? 0, 1);

          for (let k = 0; k < count; k++) {
            const wireIdxStr = mid.pins[k] ?? String(k + 1);
            const wireIdx = Number.parseInt(wireIdxStr, 10) || k + 1;
            if (wireIdx > cable.wirecount) cable.wirecount = wireIdx;

            const fromConn = left?.name;
            const fromPin = left ? (left.pins[k] ?? left.pins[0]) : undefined;
            const toConn = right?.name;
            const toPin = right ? (right.pins[k] ?? right.pins[0]) : undefined;

            const key = `${cable.name}.${wireIdx}`;
            const link = wireLinks.get(key) ?? { sharedResources: new Set<string>() };
            if (fromConn && !link.fromConn) link.fromConn = fromConn;
            if (fromPin && !link.fromPin) link.fromPin = fromPin;
            if (toConn && !link.toConn) link.toConn = toConn;
            if (toPin && !link.toPin) link.toPin = toPin;
            for (const sp of chainSplices) {
              link.sharedResources.add(sp);
            }
            if (cable.splice) {
              link.sharedResources.add(cable.splice);
            }
            wireLinks.set(key, link);

            // Ensure referenced pins exist on non-splice connectors and cross-propagate net hints
            const wireNetHint = cable.wireLabels[wireIdx - 1] || cable.net;
            if (fromConn && fromPin) {
              const fc = connectors.get(fromConn);
              if (fc && !fc.isSplice && !fc.pins.includes(fromPin)) {
                fc.pins.push(fromPin);
              }
              if (fc && wireNetHint && !fc.pinLabels.has(fromPin)) {
                fc.pinLabels.set(fromPin, wireNetHint);
              }
            }
            if (toConn && toPin) {
              const tc = connectors.get(toConn);
              if (tc && !tc.isSplice && !tc.pins.includes(toPin)) {
                tc.pins.push(toPin);
              }
              if (tc && wireNetHint && !tc.pinLabels.has(toPin)) {
                tc.pinLabels.set(toPin, wireNetHint);
              }
            }
          }
        }
      }
    }

    // Emit Connectors, Splices, and Cavities
    for (const conn of connectors.values()) {
      const kind = conn.isSplice ? "Splice" : "Connector";
      const ruleName = conn.isSplice ? "HarnessSplice" : "HarnessConnector";
      const connId = ctx.addSymbol(
        conn.name,
        kind,
        rootId,
        conn.startOffset,
        conn.endOffset,
        {
          ...(conn.type ? { type: conn.type } : {}),
          ...(conn.style ? { style: conn.style } : {}),
          ...(conn.safetyLevel ? { safetyLevel: conn.safetyLevel } : {}),
          ...(conn.isSplice ? { role: "shared_resource" } : {}),
        },
        {
          ruleName,
          namePath: `${harnessTitle}.${conn.name}`,
          nameStartOffset: conn.nameStartOffset,
          nameEndOffset: conn.nameEndOffset,
        },
      );

      for (const pin of conn.pins) {
        const net = conn.pinLabels.get(pin);
        const safetyLevel = conn.pinAsils.get(pin) ?? conn.safetyLevel;
        const span = conn.pinSpans.get(pin) ?? { startOffset: conn.startOffset, endOffset: conn.endOffset };
        ctx.addSymbol(
          `${conn.name}.${pin}`,
          "Cavity",
          connId,
          span.startOffset,
          span.endOffset,
          {
            connector: conn.name,
            pin,
            ...(net ? { net } : {}),
            ...(safetyLevel ? { safetyLevel } : {}),
            isPort: true,
          },
          {
            ruleName: "HarnessCavity",
            namePath: `${harnessTitle}.${conn.name}.${pin}`,
          },
        );
      }
    }

    // Emit Cables & Wires
    for (const cable of cables.values()) {
      for (let idx = 1; idx <= cable.wirecount; idx++) {
        const wireName = `${cable.name}.${idx}`;
        const link = wireLinks.get(wireName);
        const fromConnObj = link?.fromConn ? connectors.get(link.fromConn) : undefined;
        const toConnObj = link?.toConn ? connectors.get(link.toConn) : undefined;

        const fromPinNet = link?.fromPin ? fromConnObj?.pinLabels.get(link.fromPin) : undefined;
        const toPinNet = link?.toPin ? toConnObj?.pinLabels.get(link.toPin) : undefined;
        const net = cable.wireLabels[idx - 1] || cable.net || fromPinNet || toPinNet;

        const fromPinAsil = link?.fromPin ? fromConnObj?.pinAsils.get(link.fromPin) : undefined;
        const toPinAsil = link?.toPin ? toConnObj?.pinAsils.get(link.toPin) : undefined;
        const safetyLevel =
          cable.wireAsils.get(idx) ??
          cable.safetyLevel ??
          fromPinAsil ??
          fromConnObj?.safetyLevel ??
          toPinAsil ??
          toConnObj?.safetyLevel;

        const sharedSet = new Set<string>(link?.sharedResources ?? []);
        if (cable.splice) sharedSet.add(cable.splice);
        if (link?.fromConn && (fromConnObj?.isSplice || isSpliceNameOrProps(link.fromConn))) {
          sharedSet.add(link.fromConn);
        }
        if (link?.toConn && (toConnObj?.isSplice || isSpliceNameOrProps(link.toConn))) {
          sharedSet.add(link.toConn);
        }
        const sharedResources = Array.from(sharedSet);

        const span = cable.wireLabelSpans.get(idx) ?? {
          startOffset: cable.startOffset,
          endOffset: cable.endOffset,
        };
        const color = cable.colors[idx - 1];

        ctx.addSymbol(
          wireName,
          "Wire",
          rootId,
          span.startOffset,
          span.endOffset,
          {
            cable: cable.name,
            wireIndex: idx,
            ...(cable.ampacityA !== undefined ? { ampacityA: cable.ampacityA } : {}),
            ...(cable.gaugeMm2 !== undefined ? { gaugeMm2: cable.gaugeMm2 } : {}),
            ...(cable.lengthM !== undefined ? { lengthM: cable.lengthM } : {}),
            ...(net ? { net } : {}),
            ...(safetyLevel ? { safetyLevel } : {}),
            ...(sharedResources.length > 0 ? { sharedResources } : {}),
            ...(color ? { color } : {}),
          },
          {
            ruleName: "HarnessWire",
            namePath: `${harnessTitle}.${wireName}`,
            nameStartOffset: cable.nameStartOffset,
            nameEndOffset: cable.nameEndOffset,
          },
        );
      }
    }

    ctx.setParsedModel({
      title: harnessTitle,
      connectors: Array.from(connectors.values()),
      cables: Array.from(cables.values()),
    });
  } catch {
    // Ignore parse errors during background workspace indexing
  }
}
