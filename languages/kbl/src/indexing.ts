// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import { parseXmlWithWasmParser, type XmlDocument, type XmlElement } from "@modelscript/dsl/xml";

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

function normalizeGaugeMm2(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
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

function normalizeLengthM(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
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

function normalizeSafetyLevel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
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

function localName(name: string): string {
  const idx = name.indexOf(":");
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function getAttr(el: XmlElement, names: string[]): string | undefined {
  for (const attr of el.attributes) {
    const ln = localName(attr.name).toLowerCase();
    for (const target of names) {
      if (ln === target.toLowerCase()) return attr.value.trim();
    }
  }
  return undefined;
}

function findChild(el: XmlElement, tagNames: string[]): XmlElement | undefined {
  const lowered = new Set(tagNames.map((t) => t.toLowerCase()));
  for (const child of el.children) {
    if (lowered.has(localName(child.name).toLowerCase())) return child;
  }
  return undefined;
}

function collectDescendants(el: XmlElement, tagNames: string[]): XmlElement[] {
  const lowered = new Set(tagNames.map((t) => t.toLowerCase()));
  const result: XmlElement[] = [];
  const visit = (node: XmlElement) => {
    for (const child of node.children) {
      if (lowered.has(localName(child.name).toLowerCase())) {
        result.push(child);
      }
      visit(child);
    }
  };
  visit(el);
  return result;
}

function readChildText(el: XmlElement, tagNames: string[]): string | undefined {
  const child = findChild(el, tagNames);
  if (!child) return undefined;
  const t = child.text.trim();
  return t || undefined;
}

function readQuantityValue(el: XmlElement, containerTags: string[]): string | undefined {
  const container = findChild(el, containerTags);
  if (!container) return undefined;
  const valComp = readChildText(container, ["Value_component", "Value"]);
  const unitComp = readChildText(container, ["Unit_component", "Unit"]);
  if (valComp) {
    return unitComp ? `${valComp} ${unitComp}` : valComp;
  }
  const nestedVal = findChild(container, ["Length_value", "Cross_section_area", "Value"]);
  if (nestedVal) {
    const nv = readChildText(nestedVal, ["Value_component", "Value"]) ?? nestedVal.text.trim();
    const nu = readChildText(nestedVal, ["Unit_component", "Unit"]);
    if (nv) return nu ? `${nv} ${nu}` : nv;
  }
  const t = container.text.trim();
  return t || undefined;
}

function isSpliceHint(name: string, housingType?: string): boolean {
  if (housingType && /splice/i.test(housingType)) return true;
  return /^(?:SP\d+|SP[_-]|SPLICE)/i.test(name);
}

interface KblConnectorInfo {
  xmlId?: string | undefined;
  name: string;
  isSplice: boolean;
  partNumber?: string | undefined;
  safetyLevel?: string | undefined;
  el: XmlElement;
  cavities: KblCavityInfo[];
}

interface KblCavityInfo {
  xmlId?: string | undefined;
  connectorName: string;
  pin: string;
  net?: string | undefined;
  safetyLevel?: string | undefined;
  el: XmlElement;
}

interface KblWireInfo {
  xmlId?: string | undefined;
  name: string;
  gaugeMm2?: number | undefined;
  ampacityA?: number | undefined;
  lengthM?: number | undefined;
  net?: string | undefined;
  safetyLevel?: string | undefined;
  sharedResources: Set<string>;
  endpoints: string[];
  el: XmlElement;
}

/**
 * Predicate returning true if a document should be indexed by the KBL XML indexer.
 */
export function canIndexKbl(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".kbl")) return true;
  if (text && (lower.endsWith(".xml") || !lower.includes("."))) {
    return /<(?:[a-zA-Z0-9_-]+:)?KBL_container\b/.test(text);
  }
  return false;
}

/**
 * Indexes a KBL (VDA 4964) XML harness document using `@modelscript/dsl/xml` lossless CST spans.
 */
export function indexKblDocument(ctx: DslIndexFileContext): void {
  try {
    const doc: XmlDocument = parseXmlWithWasmParser(ctx.text);
    const root = doc.root;
    if (!root) return;

    const harnessEl = findChild(root, ["Harness"]) ?? root;
    const harnessName =
      readChildText(harnessEl, ["Id", "Name", "Short_name"]) ??
      getAttr(harnessEl, ["name", "id"]) ??
      (ctx.uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.kbl$/i, "") ||
        "KblHarness");

    const rootId = ctx.addSymbol(
      harnessName,
      "Package",
      null,
      root.start,
      root.end,
      { format: "kbl" },
      { ruleName: "KblHarness", namePath: harnessName },
    );

    // Master definitions lookup tables (Part ID -> properties)
    const masterHousings = new Map<
      string,
      { partNumber?: string | undefined; isSplice: boolean; cavityNumById: Map<string, string> }
    >();
    for (const ch of collectDescendants(root, ["Connector_housing", "Splice"])) {
      const id = getAttr(ch, ["id"]);
      if (!id) continue;
      const partNumber = readChildText(ch, ["Part_number", "Short_name", "Id"]);
      const housingType = readChildText(ch, ["Housing_type", "Type"]) ?? getAttr(ch, ["type"]);
      const isSplice = localName(ch.name).toLowerCase() === "splice" || isSpliceHint(partNumber ?? id, housingType);
      const cavityNumById = new Map<string, string>();
      for (const cav of collectDescendants(ch, ["Cavity"])) {
        const cavId = getAttr(cav, ["id"]);
        const cavNum = readChildText(cav, ["Cavity_number", "Pin", "Id"]) ?? getAttr(cav, ["pin", "number", "id"]);
        if (cavId && cavNum) cavityNumById.set(cavId, cavNum);
      }
      masterHousings.set(id, { partNumber, isSplice, cavityNumById });
    }

    const masterWires = new Map<string, { gaugeMm2?: number | undefined }>();
    for (const mw of collectDescendants(root, ["Wire"])) {
      const id = getAttr(mw, ["id"]);
      if (!id) continue;
      const rawGauge =
        readQuantityValue(mw, ["Cross_section_area", "Cross_section", "Gauge"]) ??
        getAttr(mw, ["gauge", "crossSectionArea"]);
      const gaugeMm2 = normalizeGaugeMm2(rawGauge);
      masterWires.set(id, { gaugeMm2 });
    }

    const signalSafetyByName = new Map<string, string>();
    for (const sigEl of collectDescendants(root, ["Signal"])) {
      const sigName = readChildText(sigEl, ["Id", "Signal_name", "Name"]) ?? getAttr(sigEl, ["name", "id"]);
      const lvl = normalizeSafetyLevel(
        readChildText(sigEl, ["Safety_level", "Asil"]) ?? getAttr(sigEl, ["asil", "safetyLevel"]),
      );
      if (sigName && lvl) signalSafetyByName.set(sigName, lvl);
    }

    // Collect ConnectorOccurrence & Splice occurrences
    const connectors: KblConnectorInfo[] = [];
    const connectorByRef = new Map<string, KblConnectorInfo>();
    const cavityByRef = new Map<string, KblCavityInfo>();

    const occElements = [
      ...collectDescendants(root, ["Connector_occurrence"]),
      ...collectDescendants(root, ["Splice_occurrence"]),
    ];

    for (const occ of occElements) {
      const xmlId = getAttr(occ, ["id"]);
      const name =
        readChildText(occ, ["Id", "Name", "Short_name"]) ?? getAttr(occ, ["name", "id"]) ?? xmlId ?? "Connector";
      const partRef = readChildText(occ, ["Part", "Connector_housing"]) ?? getAttr(occ, ["part"]);
      const master = partRef ? masterHousings.get(partRef) : undefined;
      const housingType = readChildText(occ, ["Housing_type", "Type"]) ?? getAttr(occ, ["type"]);
      const isSplice =
        localName(occ.name).toLowerCase() === "splice_occurrence" ||
        Boolean(master?.isSplice) ||
        isSpliceHint(name, housingType);
      const safetyLevel = normalizeSafetyLevel(
        readChildText(occ, ["Safety_level", "Asil"]) ?? getAttr(occ, ["asil", "safetyLevel"]),
      );

      const cavities: KblCavityInfo[] = [];
      const cavEls = collectDescendants(occ, ["Contact_point", "Cavity_occurrence", "Cavity"]);
      for (let i = 0; i < cavEls.length; i++) {
        const cavEl = cavEls[i]!;
        const cavXmlId = getAttr(cavEl, ["id"]);
        const assocCavRef = readChildText(cavEl, ["Associated_cavity", "Cavity"]);
        const pin =
          readChildText(cavEl, ["Cavity_number", "Pin", "Id"]) ??
          getAttr(cavEl, ["pin", "number", "cavity"]) ??
          (assocCavRef ? master?.cavityNumById.get(assocCavRef) : undefined) ??
          String(i + 1);
        const net =
          readChildText(cavEl, ["Signal_name", "Signal", "Net", "Net_name"]) ?? getAttr(cavEl, ["net", "signal"]);
        const cavSafety =
          normalizeSafetyLevel(
            readChildText(cavEl, ["Safety_level", "Asil"]) ?? getAttr(cavEl, ["asil", "safetyLevel"]),
          ) ??
          (net ? signalSafetyByName.get(net) : undefined) ??
          safetyLevel;

        const cavInfo: KblCavityInfo = {
          xmlId: cavXmlId,
          connectorName: name,
          pin,
          net,
          safetyLevel: cavSafety,
          el: cavEl,
        };
        cavities.push(cavInfo);
        if (cavXmlId) cavityByRef.set(cavXmlId, cavInfo);
        cavityByRef.set(`${name}.${pin}`, cavInfo);
      }

      const info: KblConnectorInfo = {
        xmlId,
        name,
        isSplice,
        partNumber: master?.partNumber ?? partRef,
        safetyLevel,
        el: occ,
        cavities,
      };
      connectors.push(info);
      if (xmlId) connectorByRef.set(xmlId, info);
      connectorByRef.set(name, info);
    }

    // Collect WireOccurrence elements
    const wires: KblWireInfo[] = [];
    const wireByRef = new Map<string, KblWireInfo>();
    const wireEls = collectDescendants(root, ["Wire_occurrence", "General_wire_occurrence"]);
    for (const wEl of wireEls) {
      const xmlId = getAttr(wEl, ["id"]);
      const name = readChildText(wEl, ["Id", "Wire_number", "Name"]) ?? getAttr(wEl, ["name", "id"]) ?? xmlId ?? "Wire";
      const partRef = readChildText(wEl, ["Part", "Wire"]) ?? getAttr(wEl, ["part"]);
      const master = partRef ? masterWires.get(partRef) : undefined;

      const rawGauge =
        readQuantityValue(wEl, ["Cross_section_area", "Cross_section", "Gauge"]) ??
        getAttr(wEl, ["gauge", "crossSectionArea"]);
      const gaugeMm2 = normalizeGaugeMm2(rawGauge) ?? master?.gaugeMm2;
      const ampacityA = gaugeMm2 !== undefined ? computeCopperAmpacity85C(gaugeMm2) : undefined;

      const rawLength =
        readQuantityValue(wEl, ["Length_information", "Length_value", "Length"]) ?? getAttr(wEl, ["length"]);
      const lengthM = normalizeLengthM(rawLength);

      const net = readChildText(wEl, ["Signal_name", "Signal", "Net", "Net_name"]) ?? getAttr(wEl, ["net", "signal"]);
      const safetyLevel =
        normalizeSafetyLevel(readChildText(wEl, ["Safety_level", "Asil"]) ?? getAttr(wEl, ["asil", "safetyLevel"])) ??
        (net ? signalSafetyByName.get(net) : undefined);

      const sharedResources = new Set<string>();
      const explicitSplice = readChildText(wEl, ["Splice", "Splice_occurrence"]) ?? getAttr(wEl, ["splice"]);
      if (explicitSplice) {
        const spConn = connectorByRef.get(explicitSplice);
        sharedResources.add(spConn ? spConn.name : explicitSplice);
      }

      const endpoints: string[] = [];
      const fromRef = getAttr(wEl, ["from"]) ?? readChildText(wEl, ["From"]);
      const toRef = getAttr(wEl, ["to"]) ?? readChildText(wEl, ["To"]);
      if (fromRef) endpoints.push(fromRef);
      if (toRef) endpoints.push(toRef);

      const wireInfo: KblWireInfo = {
        xmlId,
        name,
        gaugeMm2,
        ampacityA,
        lengthM,
        net,
        safetyLevel,
        sharedResources,
        endpoints,
        el: wEl,
      };
      wires.push(wireInfo);
      if (xmlId) wireByRef.set(xmlId, wireInfo);
      wireByRef.set(name, wireInfo);
    }

    // Resolve <Connection> elements linking wires to extremities (cavities/connectors/splices)
    for (const connEl of collectDescendants(root, ["Connection"])) {
      const wireRef = readChildText(connEl, ["Wire", "Wire_occurrence"]) ?? getAttr(connEl, ["wire"]);
      if (!wireRef) continue;
      const wire = wireByRef.get(wireRef);
      if (!wire) continue;

      for (const ext of collectDescendants(connEl, ["Extremity"])) {
        const cpRef =
          readChildText(ext, ["Contact_point", "Cavity_occurrence", "Splice_occurrence", "Connector_occurrence"]) ??
          getAttr(ext, ["contactPoint", "ref", "target"]);
        if (cpRef) wire.endpoints.push(cpRef);
      }
    }

    // Resolve endpoints -> splice sharedResources, safetyLevel fallback, net fallback
    for (const wire of wires) {
      let inferredNet: string | undefined;
      let inferredSafety: string | undefined;
      for (const ep of wire.endpoints) {
        const cav = cavityByRef.get(ep);
        const epConnName = cav?.connectorName ?? ep.split(".")[0];
        const conn = connectorByRef.get(ep) ?? (epConnName ? connectorByRef.get(epConnName) : undefined);

        if (conn?.isSplice) {
          wire.sharedResources.add(conn.name);
        } else if (epConnName && isSpliceHint(epConnName)) {
          wire.sharedResources.add(epConnName);
        }

        if (!inferredNet && cav?.net) inferredNet = cav.net;
        if (!inferredSafety && cav?.safetyLevel) inferredSafety = cav.safetyLevel;
        if (!inferredSafety && conn?.safetyLevel) inferredSafety = conn.safetyLevel;
      }
      if (!wire.net && inferredNet) wire.net = inferredNet;
      if (!wire.safetyLevel && inferredSafety) wire.safetyLevel = inferredSafety;
    }

    // Emit ConnectorOccurrence / Splice and Cavity symbols
    for (const conn of connectors) {
      const kind = conn.isSplice ? "Splice" : "ConnectorOccurrence";
      const connId = ctx.addSymbol(
        conn.name,
        kind,
        rootId,
        conn.el.start,
        conn.el.end,
        {
          ...(conn.partNumber ? { partNumber: conn.partNumber } : {}),
          ...(conn.safetyLevel ? { safetyLevel: conn.safetyLevel } : {}),
          ...(conn.isSplice ? { role: "shared_resource" } : {}),
        },
        {
          ruleName: kind,
          namePath: `${harnessName}.${conn.name}`,
        },
      );

      for (const cav of conn.cavities) {
        ctx.addSymbol(
          `${conn.name}.${cav.pin}`,
          "Cavity",
          connId,
          cav.el.start,
          cav.el.end,
          {
            connector: conn.name,
            pin: cav.pin,
            ...(cav.net ? { net: cav.net } : {}),
            ...(cav.safetyLevel ? { safetyLevel: cav.safetyLevel } : {}),
            isPort: true,
          },
          {
            ruleName: "Cavity",
            namePath: `${harnessName}.${conn.name}.${cav.pin}`,
          },
        );
      }
    }

    // Emit WireOccurrence symbols
    for (const wire of wires) {
      const sharedResources = Array.from(wire.sharedResources);
      ctx.addSymbol(
        wire.name,
        "WireOccurrence",
        rootId,
        wire.el.start,
        wire.el.end,
        {
          ...(wire.ampacityA !== undefined ? { ampacityA: wire.ampacityA } : {}),
          ...(wire.gaugeMm2 !== undefined ? { gaugeMm2: wire.gaugeMm2 } : {}),
          ...(wire.lengthM !== undefined ? { lengthM: wire.lengthM } : {}),
          ...(wire.net ? { net: wire.net } : {}),
          ...(wire.safetyLevel ? { safetyLevel: wire.safetyLevel } : {}),
          ...(sharedResources.length > 0 ? { sharedResources } : {}),
        },
        {
          ruleName: "WireOccurrence",
          namePath: `${harnessName}.${wire.name}`,
        },
      );
    }

    ctx.setParsedModel({
      harnessName,
      connectors,
      wires,
    });
  } catch {
    // Ignore parse failures during background workspace indexing
  }
}
