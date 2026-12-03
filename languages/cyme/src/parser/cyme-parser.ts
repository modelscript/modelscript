// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cyme — Parser for CYME .sxst XML & Self-Contained ASCII Formats.
 *
 * Uses `parser.wasm` + zero-allocation linear CST for both XML and ASCII inputs.
 */

import { linearLineToCommaFields, linearLineToText } from "@modelscript/dsl";
import type { XmlElement } from "@modelscript/dsl/xml";
import type { CymeLoad, CymeNetwork, CymeNode, CymeSection, CymeSource } from "../types.js";
import { parseCymeLinearLines, parseCymeXmlDocument } from "./wasm-loader.js";

function localName(name: string): string {
  const idx = name.indexOf(":");
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function getAttr(el: XmlElement, ...names: string[]): string | undefined {
  for (const name of names) {
    const exact = el.attributes.find((a) => a.name === name);
    if (exact) return exact.value;
    const local = el.attributes.find((a) => localName(a.name).toLowerCase() === name.toLowerCase());
    if (local) return local.value;
  }
  return undefined;
}

function findChildText(el: XmlElement, ...names: string[]): string | undefined {
  for (const name of names) {
    const target = name.toLowerCase();
    for (const child of el.children) {
      if (localName(child.name).toLowerCase() === target) {
        const txt = child.text.trim();
        if (txt) return txt;
      }
    }
  }
  return undefined;
}

function walkElements(el: XmlElement, visitor: (node: XmlElement, tagLower: string) => void): void {
  visitor(el, localName(el.name).toLowerCase());
  for (const child of el.children) {
    walkElements(child, visitor);
  }
}

function num(val: string | undefined, fallback = 0): number {
  if (val === undefined || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Parse a CYME .sxst XML or ASCII network file into a CymeNetwork via `parser.wasm`.
 */
export function parseCyme(source: string): CymeNetwork {
  const trimmed = source.trim();
  const nodes: CymeNode[] = [];
  const sources: CymeSource[] = [];
  const sections: CymeSection[] = [];
  const loads: CymeLoad[] = [];
  let networkId = "CYME_Feeder";
  let frequencyHz = 60;

  if (trimmed.startsWith("<")) {
    const xmlDoc = parseCymeXmlDocument(trimmed);
    if (xmlDoc.root) {
      walkElements(xmlDoc.root, (el, tag) => {
        if (tag === "networkid" && el.text.trim()) {
          networkId = el.text.trim();
        } else if (tag === "frequency" && el.text.trim()) {
          frequencyHz = num(el.text.trim(), 60);
        } else if (tag === "node") {
          const id = findChildText(el, "NodeID") ?? getAttr(el, "ID", "NodeID");
          if (!id) return;
          const xRaw = findChildText(el, "X");
          const yRaw = findChildText(el, "Y");
          const kvRaw = findChildText(el, "NominalKV", "NominalVoltageKVLL");
          nodes.push({
            nodeId: id,
            x: xRaw !== undefined ? num(xRaw) : undefined,
            y: yRaw !== undefined ? num(yRaw) : undefined,
            nominalKv: kvRaw !== undefined ? num(kvRaw) : undefined,
          });
        } else if (tag === "source") {
          const sourceId = findChildText(el, "SourceID") ?? getAttr(el, "ID") ?? "SRC_1";
          const nodeId = findChildText(el, "NodeID", "SourceNodeID") ?? "";
          const nominalKv = num(findChildText(el, "NominalKV", "DesiredVoltageKVLL"), 12.47);
          const operatingKv = num(findChildText(el, "OperatingKV", "DesiredVoltageKVLL"), nominalKv);
          if (nodeId) sources.push({ sourceId, nodeId, nominalKv, operatingKv });
        } else if (tag === "section") {
          const sectionId = findChildText(el, "SectionID") ?? getAttr(el, "ID") ?? "";
          const fromNodeId = findChildText(el, "FromNodeID") ?? "";
          const toNodeId = findChildText(el, "ToNodeID") ?? "";
          const phase = findChildText(el, "Phase") ?? "ABC";
          const lengthMeters = num(findChildText(el, "Length", "LengthMeters"), 100);
          const devRaw = (findChildText(el, "DeviceType") ?? "OverheadLine").toLowerCase();
          let deviceType: CymeSection["deviceType"] = "OverheadLine";
          if (devRaw.includes("cable") || devRaw.includes("underground")) deviceType = "UndergroundCable";
          else if (devRaw.includes("transformer")) deviceType = "Transformer";
          else if (devRaw.includes("switch")) deviceType = "Switch";
          else if (devRaw.includes("fuse")) deviceType = "Fuse";

          const r1Raw = findChildText(el, "R1");
          const x1Raw = findChildText(el, "X1");
          const priRaw = findChildText(el, "PrimaryKV");
          const secRaw = findChildText(el, "SecondaryKV");
          const kvaRaw = findChildText(el, "RatingKVA");
          sections.push({
            sectionId: sectionId || `SEC_${sections.length + 1}`,
            fromNodeId,
            toNodeId,
            phase,
            lengthMeters,
            deviceType,
            rOhmPerKm: r1Raw !== undefined ? num(r1Raw) : undefined,
            xOhmPerKm: x1Raw !== undefined ? num(x1Raw) : undefined,
            primaryKv: priRaw !== undefined ? num(priRaw) : undefined,
            secondaryKv: secRaw !== undefined ? num(secRaw) : undefined,
            ratingKva: kvaRaw !== undefined ? num(kvaRaw) : undefined,
          });
        } else if (tag === "spotload") {
          const loadId = findChildText(el, "LoadID") ?? getAttr(el, "ID") ?? `LOAD_${loads.length + 1}`;
          const nodeId = findChildText(el, "NodeID") ?? "";
          const sectionId = findChildText(el, "SectionID");
          const phase = findChildText(el, "Phase") ?? "ABC";
          const kw = num(findChildText(el, "KW", "ActivePowerKW"));
          const kvar = num(findChildText(el, "KVAR", "ReactivePowerKVAR"));
          if (nodeId) loads.push({ loadId, sectionId, nodeId, phase, kw, kvar });
        }
      });
    }
  } else {
    // CYME ASCII section format: [NODES], [SOURCES], [SECTIONS], [LOADS]
    let currentSection = "";
    for (const lineObj of parseCymeLinearLines(source)) {
      // Strip semicolon inline comments if any
      const semiIdx = lineObj.tokens.findIndex((t) => t.text.startsWith(";"));
      const activeTokens = semiIdx >= 0 ? lineObj.tokens.slice(0, semiIdx) : lineObj.tokens;
      if (activeTokens.length === 0) continue;
      const trimmedLine = linearLineToText({ row: lineObj.row, tokens: activeTokens });
      if (!trimmedLine) continue;
      if (trimmedLine.startsWith("[") && trimmedLine.endsWith("]")) {
        currentSection = trimmedLine.slice(1, -1).toUpperCase();
        continue;
      }
      const cols = linearLineToCommaFields({ row: lineObj.row, tokens: activeTokens })
        .flatMap((field) => field.split(/\s+/))
        .filter(Boolean);
      if (currentSection === "NODES" && cols.length >= 1) {
        nodes.push({
          nodeId: cols[0]!,
          x: cols[1] !== undefined ? num(cols[1]) : undefined,
          y: cols[2] !== undefined ? num(cols[2]) : undefined,
          nominalKv: cols[3] !== undefined ? num(cols[3]) : undefined,
        });
      } else if (currentSection === "SOURCES" && cols.length >= 2) {
        sources.push({
          sourceId: cols[0]!,
          nodeId: cols[1]!,
          nominalKv: num(cols[2], 12.47),
          operatingKv: num(cols[3], num(cols[2], 12.47)),
        });
      } else if (currentSection === "SECTIONS" && cols.length >= 4) {
        sections.push({
          sectionId: cols[0]!,
          fromNodeId: cols[1]!,
          toNodeId: cols[2]!,
          phase: cols[3] ?? "ABC",
          lengthMeters: num(cols[4], 100),
          deviceType: (cols[5] as CymeSection["deviceType"]) ?? "OverheadLine",
          rOhmPerKm: cols[6] !== undefined ? num(cols[6]) : undefined,
          xOhmPerKm: cols[7] !== undefined ? num(cols[7]) : undefined,
        });
      } else if (currentSection === "LOADS" && cols.length >= 4) {
        loads.push({
          loadId: cols[0]!,
          nodeId: cols[1]!,
          phase: cols[2] ?? "ABC",
          kw: num(cols[3]),
          kvar: num(cols[4], 0),
        });
      }
    }
  }

  return {
    networkId,
    frequencyHz,
    nodes,
    nodeById: new Map(nodes.map((n) => [n.nodeId, n])),
    sources,
    sections,
    loads,
  };
}
