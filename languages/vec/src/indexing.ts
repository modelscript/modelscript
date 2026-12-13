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

function getXsiType(el: XmlElement): string | undefined {
  const raw = getAttr(el, ["type"]);
  return raw ? localName(raw) : undefined;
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

function resolveUnitSymbol(unitRef: string | undefined, unitSymbols: Map<string, string>): string | undefined {
  if (!unitRef) return undefined;
  return unitSymbols.get(unitRef) ?? unitRef;
}

function readVecQuantity(
  el: XmlElement,
  containerTags: string[],
  unitSymbols: Map<string, string>,
): string | undefined {
  const container = findChild(el, containerTags);
  if (!container) return undefined;

  const valComp = readChildText(container, ["ValueComponent", "Value_component", "Value"]);
  const unitComp = resolveUnitSymbol(
    readChildText(container, ["UnitComponent", "Unit_component", "Unit"]),
    unitSymbols,
  );
  if (valComp) {
    return unitComp ? `${valComp} ${unitComp}` : valComp;
  }

  const nested = findChild(container, ["LengthValue", "CrossSectionArea", "Value"]);
  if (nested) {
    const nv = readChildText(nested, ["ValueComponent", "Value_component", "Value"]) ?? nested.text.trim();
    const nu = resolveUnitSymbol(readChildText(nested, ["UnitComponent", "Unit_component", "Unit"]), unitSymbols);
    if (nv) return nu ? `${nv} ${nu}` : nv;
  }

  const t = container.text.trim();
  return t || undefined;
}

function isSpliceHint(name: string, roleType?: string): boolean {
  if (roleType && /splice/i.test(roleType)) return true;
  return /^(?:SP\d+|SP[_-]|SPLICE)/i.test(name);
}

interface VecConnectorInfo {
  xmlIds: string[];
  name: string;
  isSplice: boolean;
  specRef?: string | undefined;
  safetyLevel?: string | undefined;
  el: XmlElement;
  cavities: VecCavityInfo[];
}

interface VecCavityInfo {
  xmlIds: string[];
  connectorName: string;
  pin: string;
  net?: string | undefined;
  safetyLevel?: string | undefined;
  el: XmlElement;
}

interface VecWireInfo {
  xmlIds: string[];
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
 * Predicate returning true if a document should be indexed by the VEC XML indexer.
 */
export function canIndexVec(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".vec")) return true;
  if (text && (lower.endsWith(".xml") || !lower.includes("."))) {
    return /<(?:[a-zA-Z0-9_-]+:)?VecContent\b/.test(text);
  }
  return false;
}

/**
 * Indexes a VEC (VDA 4968) XML harness document using `@modelscript/dsl/xml` lossless CST spans.
 */
export function indexVecDocument(ctx: DslIndexFileContext): void {
  try {
    const doc: XmlDocument = parseXmlWithWasmParser(ctx.text);
    const root = doc.root;
    if (!root) return;

    const docVersionEl = findChild(root, ["DocumentVersion"]);
    const contentName =
      (docVersionEl ? readChildText(docVersionEl, ["DocumentNumber", "Identification", "Name"]) : undefined) ??
      readChildText(root, ["Identification", "Name"]) ??
      getAttr(root, ["name", "id"]) ??
      (ctx.uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.vec$/i, "") ||
        "VecContent");

    const rootId = ctx.addSymbol(
      contentName,
      "Package",
      null,
      root.start,
      root.end,
      { format: "vec" },
      { ruleName: "VecContent", namePath: contentName },
    );

    // Build unit symbol map from <Unit> elements
    const unitSymbols = new Map<string, string>();
    for (const uEl of collectDescendants(root, ["Unit"])) {
      const id = getAttr(uEl, ["id"]);
      if (!id) continue;
      const sym = readChildText(uEl, ["Symbol"]);
      if (sym) {
        unitSymbols.set(id, sym);
        continue;
      }
      const prefix = readChildText(uEl, ["SiPrefix"])?.toLowerCase();
      const siName = readChildText(uEl, ["SiUnitName"])?.toLowerCase();
      const exp = readChildText(uEl, ["Exponent"]);
      if (siName === "metre" || siName === "meter") {
        const base = prefix === "milli" ? "mm" : prefix === "centi" ? "cm" : prefix === "kilo" ? "km" : "m";
        unitSymbols.set(id, exp === "2" ? `${base}2` : base);
      }
    }

    // Index Signals & Nets for ASIL / net-name lookup
    const signalById = new Map<string, { name: string; safetyLevel?: string | undefined }>();
    for (const sigEl of collectDescendants(root, ["Signal"])) {
      const id = getAttr(sigEl, ["id"]);
      const name = readChildText(sigEl, ["Identification", "Name"]) ?? getAttr(sigEl, ["name", "id"]);
      const safetyLevel = normalizeSafetyLevel(
        readChildText(sigEl, ["AsilLevel", "SafetyLevel", "Asil"]) ?? getAttr(sigEl, ["asil", "safetyLevel"]),
      );
      if (id && name) signalById.set(id, { name, safetyLevel });
      if (name && safetyLevel) signalById.set(name, { name, safetyLevel });
    }

    // Index WireSpecifications & CoreSpecifications
    const wireSpecGaugeById = new Map<string, number>();
    for (const specEl of collectDescendants(root, ["Specification", "WireSpecification", "CoreSpecification"])) {
      const id = getAttr(specEl, ["id"]);
      const xsi = getXsiType(specEl);
      if (localName(specEl.name) === "Specification" && xsi !== "WireSpecification" && xsi !== "CoreSpecification") {
        continue;
      }
      const rawGauge =
        readVecQuantity(specEl, ["CrossSectionArea", "Cross_section_area", "Gauge"], unitSymbols) ??
        getAttr(specEl, ["gauge", "crossSectionArea"]);
      const gaugeMm2 = normalizeGaugeMm2(rawGauge);
      if (id && gaugeMm2 !== undefined) {
        wireSpecGaugeById.set(id, gaugeMm2);
      }
      for (const coreEl of collectDescendants(specEl, ["CoreSpecification", "WireElementSpecification"])) {
        const coreId = getAttr(coreEl, ["id"]);
        const cGauge = normalizeGaugeMm2(
          readVecQuantity(coreEl, ["CrossSectionArea", "Gauge"], unitSymbols) ??
            getAttr(coreEl, ["gauge", "crossSectionArea"]),
        );
        if (coreId && cGauge !== undefined) wireSpecGaugeById.set(coreId, cGauge);
        if (id && cGauge !== undefined && !wireSpecGaugeById.has(id)) wireSpecGaugeById.set(id, cGauge);
      }
    }

    // Index ConnectorHousingSpecification cavity number lookup
    const cavityNumberById = new Map<string, string>();
    for (const cavSpec of collectDescendants(root, ["Cavity", "Slot"])) {
      const id = getAttr(cavSpec, ["id"]);
      const num =
        readChildText(cavSpec, ["CavityNumber", "Identification", "Pin"]) ?? getAttr(cavSpec, ["pin", "number"]);
      if (id && num) cavityNumberById.set(id, num);
    }

    const connectors: VecConnectorInfo[] = [];
    const connectorByRef = new Map<string, VecConnectorInfo>();
    const cavityByRef = new Map<string, VecCavityInfo>();
    const wires: VecWireInfo[] = [];
    const wireByRef = new Map<string, VecWireInfo>();

    const seenElements = new Set<XmlElement>();

    const registerRole = (roleEl: XmlElement, parentComp?: XmlElement) => {
      if (seenElements.has(roleEl)) return;
      seenElements.add(roleEl);

      const tag = localName(roleEl.name);
      const xsi = getXsiType(roleEl);
      const effectiveType = tag === "Role" ? (xsi ?? tag) : tag;

      const roleId = getAttr(roleEl, ["id"]);
      const compId = parentComp ? getAttr(parentComp, ["id"]) : undefined;
      const roleIdent = readChildText(roleEl, ["Identification", "Name"]) ?? getAttr(roleEl, ["name"]);
      const compIdent = parentComp
        ? (readChildText(parentComp, ["Identification", "Name"]) ?? getAttr(parentComp, ["name"]))
        : undefined;
      const name = roleIdent || compIdent || roleId || compId || "Component";

      if (effectiveType === "WireRole" || effectiveType === "ConductorRole") {
        const specRef =
          readChildText(roleEl, ["WireSpecification", "WireElementSpecification", "CoreSpecification"]) ??
          getAttr(roleEl, ["spec", "specification"]);
        const werEls = collectDescendants(roleEl, ["WireElementReference"]);
        const wireTargetEls = werEls.length > 0 ? werEls : [roleEl];

        for (let idx = 0; idx < wireTargetEls.length; idx++) {
          const wEl = wireTargetEls[idx]!;
          const wId = getAttr(wEl, ["id"]);
          const wIdent =
            werEls.length > 1
              ? `${name}.${readChildText(wEl, ["Identification", "Name"]) ?? String(idx + 1)}`
              : (readChildText(wEl, ["Identification", "Name"]) ?? name);
          const werSpecRef =
            readChildText(wEl, ["ReferencedWireElement", "WireElementSpecification", "WireSpecification"]) ?? specRef;

          const rawGauge =
            readVecQuantity(wEl, ["CrossSectionArea", "Gauge"], unitSymbols) ??
            readVecQuantity(roleEl, ["CrossSectionArea", "Gauge"], unitSymbols) ??
            getAttr(wEl, ["gauge", "crossSectionArea"]) ??
            getAttr(roleEl, ["gauge", "crossSectionArea"]);
          const gaugeMm2 = normalizeGaugeMm2(rawGauge) ?? (werSpecRef ? wireSpecGaugeById.get(werSpecRef) : undefined);
          const ampacityA = gaugeMm2 !== undefined ? computeCopperAmpacity85C(gaugeMm2) : undefined;

          const rawLength =
            readVecQuantity(wEl, ["WireLength", "Length", "LengthValue"], unitSymbols) ??
            readVecQuantity(roleEl, ["WireLength", "Length", "LengthValue"], unitSymbols) ??
            getAttr(wEl, ["length"]) ??
            getAttr(roleEl, ["length"]);
          const lengthM = normalizeLengthM(rawLength);

          const sigRef = readChildText(wEl, ["Signal", "SignalName", "Net"]) ?? getAttr(wEl, ["net", "signal"]);
          const sigObj = sigRef ? signalById.get(sigRef) : undefined;
          const net = sigObj?.name ?? sigRef;

          const safetyLevel =
            normalizeSafetyLevel(
              readChildText(wEl, ["AsilLevel", "SafetyLevel", "Asil"]) ??
                readChildText(roleEl, ["AsilLevel", "SafetyLevel", "Asil"]) ??
                (parentComp ? readChildText(parentComp, ["AsilLevel", "SafetyLevel", "Asil"]) : undefined) ??
                getAttr(wEl, ["asil", "safetyLevel"]) ??
                getAttr(roleEl, ["asil", "safetyLevel"]),
            ) ?? sigObj?.safetyLevel;

          const sharedResources = new Set<string>();
          const explicitSplice = readChildText(wEl, ["Splice", "SpliceRole"]) ?? getAttr(wEl, ["splice"]);
          if (explicitSplice) sharedResources.add(explicitSplice);

          const endpoints: string[] = [];
          const fromRef = getAttr(wEl, ["from"]) ?? readChildText(wEl, ["From"]);
          const toRef = getAttr(wEl, ["to"]) ?? readChildText(wEl, ["To"]);
          if (fromRef) endpoints.push(fromRef);
          if (toRef) endpoints.push(toRef);

          const xmlIds = [wId, roleId, compId].filter((x): x is string => Boolean(x));
          const wireInfo: VecWireInfo = {
            xmlIds,
            name: wIdent,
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
          for (const id of xmlIds) wireByRef.set(id, wireInfo);
          wireByRef.set(wIdent, wireInfo);
        }
        return;
      }

      if (
        effectiveType === "ConnectorHousingRole" ||
        effectiveType === "SpliceRole" ||
        effectiveType === "Splice" ||
        isSpliceHint(name, effectiveType)
      ) {
        const isSplice =
          effectiveType === "SpliceRole" || effectiveType === "Splice" || isSpliceHint(name, effectiveType);
        const specRef = readChildText(roleEl, ["ConnectorHousingSpecification"]) ?? getAttr(roleEl, ["spec"]);
        const safetyLevel = normalizeSafetyLevel(
          readChildText(roleEl, ["AsilLevel", "SafetyLevel", "Asil"]) ??
            (parentComp ? readChildText(parentComp, ["AsilLevel", "SafetyLevel", "Asil"]) : undefined) ??
            getAttr(roleEl, ["asil", "safetyLevel"]) ??
            (parentComp ? getAttr(parentComp, ["asil", "safetyLevel"]) : undefined),
        );

        const cavities: VecCavityInfo[] = [];
        const cavEls = collectDescendants(roleEl, ["CavityReference", "Cavity", "Pin"]);
        for (let i = 0; i < cavEls.length; i++) {
          const cavEl = cavEls[i]!;
          const cavId = getAttr(cavEl, ["id"]);
          const refCav = readChildText(cavEl, ["ReferencedCavity", "Cavity"]);
          const pin =
            readChildText(cavEl, ["CavityNumber", "Identification", "Pin"]) ??
            getAttr(cavEl, ["pin", "number", "cavity"]) ??
            (refCav ? cavityNumberById.get(refCav) : undefined) ??
            String(i + 1);
          const sigRef = readChildText(cavEl, ["Signal", "SignalName", "Net"]) ?? getAttr(cavEl, ["net", "signal"]);
          const sigObj = sigRef ? signalById.get(sigRef) : undefined;
          const net = sigObj?.name ?? sigRef;
          const cavSafety =
            normalizeSafetyLevel(
              readChildText(cavEl, ["AsilLevel", "SafetyLevel", "Asil"]) ?? getAttr(cavEl, ["asil", "safetyLevel"]),
            ) ??
            sigObj?.safetyLevel ??
            safetyLevel;

          const cavIds = [cavId].filter((x): x is string => Boolean(x));
          const cavInfo: VecCavityInfo = {
            xmlIds: cavIds,
            connectorName: name,
            pin,
            net,
            safetyLevel: cavSafety,
            el: cavEl,
          };
          cavities.push(cavInfo);
          for (const cid of cavIds) cavityByRef.set(cid, cavInfo);
          cavityByRef.set(`${name}.${pin}`, cavInfo);
        }

        const xmlIds = [roleId, compId].filter((x): x is string => Boolean(x));
        const info: VecConnectorInfo = {
          xmlIds,
          name,
          isSplice,
          specRef,
          safetyLevel,
          el: roleEl,
          cavities,
        };
        connectors.push(info);
        for (const id of xmlIds) connectorByRef.set(id, info);
        connectorByRef.set(name, info);
      }
    };

    for (const compEl of collectDescendants(root, ["Component", "PartOccurrence"])) {
      const roles = collectDescendants(compEl, ["Role", "ConnectorHousingRole", "WireRole", "SpliceRole"]);
      for (const r of roles) {
        registerRole(r, compEl);
      }
    }

    for (const directEl of collectDescendants(root, [
      "Role",
      "ConnectorHousingRole",
      "WireRole",
      "SpliceRole",
      "Splice",
    ])) {
      registerRole(directEl);
    }

    // Resolve <Connection> elements linking wires and cavities/splices
    for (const connEl of collectDescendants(root, ["Connection"])) {
      const ends: string[] = [];
      for (const endEl of collectDescendants(connEl, ["ConnectionEnd", "End"])) {
        const ref =
          readChildText(endEl, [
            "ConnectedCavity",
            "CavityReference",
            "ConnectedWireElement",
            "WireElementReference",
            "ConnectedComponent",
            "Component",
          ]) ?? getAttr(endEl, ["ref", "target", "idref"]);
        if (ref) ends.push(ref);
      }
      const wireEndRef =
        readChildText(connEl, ["WireElementReference", "WireRole", "Wire"]) ??
        getAttr(connEl, ["wire"]) ??
        ends.find((e) => wireByRef.has(e));
      if (!wireEndRef) continue;
      const wire = wireByRef.get(wireEndRef);
      if (!wire) continue;

      for (const ep of ends) {
        if (ep !== wireEndRef) wire.endpoints.push(ep);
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

    // Emit ConnectorHousingRole / Splice & Cavity symbols
    for (const conn of connectors) {
      const kind = conn.isSplice ? "Splice" : "ConnectorHousingRole";
      const connId = ctx.addSymbol(
        conn.name,
        kind,
        rootId,
        conn.el.start,
        conn.el.end,
        {
          ...(conn.specRef ? { specRef: conn.specRef } : {}),
          ...(conn.safetyLevel ? { safetyLevel: conn.safetyLevel } : {}),
          ...(conn.isSplice ? { role: "shared_resource" } : {}),
        },
        {
          ruleName: kind,
          namePath: `${contentName}.${conn.name}`,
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
            namePath: `${contentName}.${conn.name}.${cav.pin}`,
          },
        );
      }
    }

    // Emit WireRole symbols
    for (const wire of wires) {
      const sharedResources = Array.from(wire.sharedResources);
      ctx.addSymbol(
        wire.name,
        "WireRole",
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
          ruleName: "WireRole",
          namePath: `${contentName}.${wire.name}`,
        },
      );
    }

    ctx.setParsedModel({
      contentName,
      connectors,
      wires,
    });
  } catch {
    // Ignore parse failures during background workspace indexing
  }
}
