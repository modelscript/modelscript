// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { indexLocalSymbolLines, scanModelicaStructure } from "@modelscript/modelica/structure-scanner";
import { extractEmtNetlist, parsePscx } from "@modelscript/pscad";
import { PscadLineConstantsPanel } from "@modelscript/pscad/ui/PscadLineConstantsPanel";
import { PscadScriptSegmentsPanel } from "@modelscript/pscad/ui/PscadScriptSegmentsPanel";
import { PscadSweepPanel } from "@modelscript/pscad/ui/PscadSweepPanel";
import { parseUrdf } from "@modelscript/urdf";
import React, { useEffect, useMemo, useState } from "react";
import { useEditorHost } from "../../host";
import { DslLanguagePanelMount, hasEditorLanguagePanel, triggerBrowserFileDownload } from "../util/LanguagePanelHost";
import { getLsp, startLsp } from "../util/lsp-worker";
import { BltVisualizer } from "./BltVisualizer.js";
import { InspectorErrorBoundary, InspectorLoadingSkeleton } from "./InspectorErrorBoundary.js";
import { analyzeModelBlt, buildBltAnalysisFromLsp } from "./blt-analysis.js";
import type { BltModelAnalysis } from "./blt-types.js";
import { InspectorTabs } from "./inspectors/InspectorTabs.js";
import {
  AutomationControlInspector,
  BiochemInspector,
  CaeContinuumInspector,
  DaeAdvancedInspector,
  MultibodyInspector,
  OpenChannelHydraulicsInspector,
  PowerGridInspector,
  RequirementsOntologyInspector,
  ThermoFluidInspector,
  TransitCockpitInspector,
} from "./inspectors/index.js";
const CsvViewer = React.lazy(() => import("../../internal/CsvViewer").then((m) => ({ default: m.CsvViewer })));
const ModelicaPanel = React.lazy(() => import("@modelscript/modelica/ui").then((m) => ({ default: m.ModelicaPanel })));

export interface PolyglotDocumentSymbol {
  name: string;
  detail?: string;
  value?: string;
  kind?: number;
  containerName?: string;
  range?: { start?: { line?: number } };
  selectionRange?: { start?: { line?: number } };
  location?: { range?: { start?: { line?: number } } };
  children?: PolyglotDocumentSymbol[];
}

interface PolyglotVerifyReport {
  error?: string;
  summary?: { overallPassed?: boolean; passedStages?: number; totalStages?: number; skippedStages?: number };
  polyglotDigitalThread?: {
    isSat?: boolean;
    status?: string;
    summaryText?: string;
    suggestedEdits?: Array<{ uri?: string; startOffset?: number; endOffset?: number; newText: string }>;
    conflicts?: Array<{ theoryName?: string; explanation?: string }>;
  };
}

export interface PolyglotDomainPanelProps {
  dialect: string;
  code: string;
  colorMode: "dark" | "light";
  isVisible?: boolean | undefined;
  documentUri?: string | undefined;
  activeClassName?: string | undefined;
  documentSymbols?: PolyglotDocumentSymbol[] | undefined;
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  onUpdateProjectFile?: ((path: string, content: string, options?: { select?: boolean }) => void) | undefined;
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
  onCodeChange?: ((newCode: string) => void) | undefined;
}

interface KpiCard {
  label: string;
  value: string | number;
  sublabel?: string;
  accent?: string;
}

interface TableColumn {
  key: string;
  header: string;
  mono?: boolean;
  badge?: boolean;
}

interface TableSection {
  title: string;
  subtitle?: string;
  columns: TableColumn[];
  rows: Record<string, unknown>[];
}

interface KinematicLink {
  joint: string;
  type: string;
  dof: number;
  parent: string;
  child: string;
  line: number;
}

interface DomainAnalysisResult {
  domainGroup: string;
  domainLabel: string;
  kpis: KpiCard[];
  kinematicChain?: KinematicLink[];
  sections: TableSection[];
}

function findLineNumber(lines: string[], pattern: string | RegExp, startFrom = 0): number {
  for (let i = startFrom; i < lines.length; i++) {
    const l = lines[i]!;
    if (typeof pattern === "string" ? l.includes(pattern) : pattern.test(l)) {
      return i + 1;
    }
  }
  return 1;
}

function getXmlAttr(el: XmlElement | null | undefined, name: string): string | undefined {
  if (!el) return undefined;
  const lower = name.toLowerCase();
  const val = el.attributes.find((a) => a.name.toLowerCase() === lower)?.value;
  return val && val.length > 0 ? val : undefined;
}

function collectXmlElements(el: XmlElement | null | undefined, tagName: string, out: XmlElement[] = []): XmlElement[] {
  if (!el) return out;
  const lower = tagName.toLowerCase();
  if (el.name.toLowerCase() === lower) out.push(el);
  for (const child of el.children) {
    collectXmlElements(child, lower, out);
  }
  return out;
}

function collectXmlAttrValues(el: XmlElement | null | undefined, attrName: string, out: string[] = []): string[] {
  if (!el) return out;
  const val = getXmlAttr(el, attrName);
  if (val !== undefined) out.push(val);
  for (const child of el.children) {
    collectXmlAttrValues(child, attrName, out);
  }
  return out;
}

function findFirstXmlDescendant(
  el: XmlElement | null | undefined,
  tagName: string,
  stopAtTag?: string,
): XmlElement | undefined {
  if (!el) return undefined;
  const lower = tagName.toLowerCase();
  const stopLower = stopAtTag?.toLowerCase();
  for (const child of el.children) {
    const childLower = child.name.toLowerCase();
    if (childLower === lower) return child;
    if (stopLower && childLower === stopLower) continue;
    const nested = findFirstXmlDescendant(child, lower, stopLower);
    if (nested) return nested;
  }
  return undefined;
}

function readXmlTagText(el: XmlElement, tagName: string, stopAtTag?: string): string | undefined {
  const child = findFirstXmlDescendant(el, tagName, stopAtTag);
  const text = child?.text.trim();
  return text ? text : undefined;
}

function offsetToLine(code: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

// ── 1. SysML v2 & ReqIF Requirements & Architecture Parser ──────────────────

function analyzeRequirementsAndSysml(dialect: string, code: string, lines: string[]): DomainAnalysisResult {
  const reqRows: Record<string, unknown>[] = [];
  const inventoryRows: Record<string, unknown>[] = [];
  const satisfyMap = new Map<string, string[]>();
  const verifyMap = new Map<string, string[]>();

  if (dialect === "reqif" || code.includes("<REQ-IF") || code.includes("<SPEC-OBJECTS>")) {
    const doc = parseXmlSync(code);
    for (const objEl of collectXmlElements(doc.root, "SPEC-OBJECT")) {
      const id = getXmlAttr(objEl, "IDENTIFIER") ?? `REQ-${reqRows.length + 1}`;
      const name = getXmlAttr(objEl, "LONG-NAME") ?? id;
      const values = collectXmlAttrValues(objEl, "THE-VALUE");
      const text = values.join(" — ") || "Requirement specification object";
      const line = offsetToLine(code, objEl.start);
      reqRows.push({
        id,
        name,
        text,
        satisfiedBy: "—",
        verifiedBy: "—",
        status: "Tracked",
        line,
      });
    }
    for (const relEl of collectXmlElements(doc.root, "SPEC-RELATION")) {
      const id = getXmlAttr(relEl, "IDENTIFIER") ?? `REL-${inventoryRows.length + 1}`;
      const srcEl = findFirstXmlDescendant(relEl, "SOURCE");
      const tgtEl = findFirstXmlDescendant(relEl, "TARGET");
      const src = srcEl?.children[0]?.text.trim() || srcEl?.text.trim() || "—";
      const tgt = tgtEl?.children[0]?.text.trim() || tgtEl?.text.trim() || "—";
      const line = offsetToLine(code, relEl.start);
      inventoryRows.push({
        name: id,
        kind: "SpecRelation",
        typeOrTarget: `${src} → ${tgt}`,
        details: "Traceability Link",
        line,
      });
    }
  } else {
    // SysML v2 satisfy / verify links
    for (let i = 0; i < lines.length; i++) {
      const lineStr = lines[i]!;
      const satMatch = /\bsatisfy\s+(?:requirement\s+)?([A-Za-z0-9_.:]+)\s+by\s+([A-Za-z0-9_.:]+)/.exec(lineStr);
      if (satMatch) {
        const reqName = satMatch[1]!.split(".").pop()!;
        const list = satisfyMap.get(reqName) ?? [];
        list.push(satMatch[2]!);
        satisfyMap.set(reqName, list);
      }
      const verMatch = /\bverify\s+(?:requirement\s+)?([A-Za-z0-9_.:]+)\s+by\s+([A-Za-z0-9_.:]+)/.exec(lineStr);
      if (verMatch) {
        const reqName = verMatch[1]!.split(".").pop()!;
        const list = verifyMap.get(reqName) ?? [];
        list.push(verMatch[2]!);
        verifyMap.set(reqName, list);
      }
    }

    // SysML v2 requirements
    const reqRegex =
      /\brequirement\s+(?:def\s+)?(?:<([^>]+)>\s*)?([A-Za-z0-9_]+)(?:\s*:\s*([A-Za-z0-9_.:]+))?\s*(?:\{([\s\S]*?)\}|;)/g;
    let m: RegExpExecArray | null;
    while ((m = reqRegex.exec(code)) !== null) {
      const explicitId = m[1];
      const name = m[2]!;
      const body = m[4] ?? "";
      const docMatch = /doc\s*\/\*\s*([\s\S]*?)\s*\*\//.exec(body);
      const id = explicitId || `REQ-${String(reqRows.length + 1).padStart(2, "0")}`;
      const satisfied = satisfyMap.get(name) ?? (explicitId ? satisfyMap.get(explicitId) : undefined) ?? [];
      const verified = verifyMap.get(name) ?? (explicitId ? verifyMap.get(explicitId) : undefined) ?? [];
      const status =
        satisfied.length > 0 && verified.length > 0 ? "Verified" : satisfied.length > 0 ? "Satisfied" : "Open";
      const line = code.slice(0, m.index).split("\n").length;
      reqRows.push({
        id,
        name,
        text: docMatch?.[1]?.replace(/\s+/g, " ").trim() || (m[3] ? `Specializes ${m[3]}` : "SysML v2 Requirement"),
        satisfiedBy: satisfied.length > 0 ? satisfied.join(", ") : "—",
        verifiedBy: verified.length > 0 ? verified.join(", ") : "—",
        status,
        line,
      });
    }

    // SysML v2 parts, ports, attributes, connections, states, actions
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;

      const defMatch =
        /^(part|port|attribute|item|connection|interface|state|action|constraint|calc|verification|use\s+case)\s+(def\s+)?([A-Za-z0-9_]+)(?:\s*:\s*([A-Za-z0-9_.:]+))?(?:\s*\[([^\]]+)\])?(?:\s*=\s*([^;{]+))?/.exec(
          trimmed,
        );
      if (defMatch) {
        const kw = defMatch[1]!;
        const isDef = Boolean(defMatch[2]);
        const name = defMatch[3]!;
        const typeName = defMatch[4] ?? (isDef ? "Definition" : "—");
        const mult = defMatch[5] ? `[${defMatch[5]}]` : "";
        const val = defMatch[6] ? `= ${defMatch[6].trim()}` : "";
        inventoryRows.push({
          name,
          kind: isDef ? `${kw} def` : kw,
          typeOrTarget: typeName,
          details: [mult, val].filter(Boolean).join(" ") || "—",
          line: i + 1,
        });
        continue;
      }

      const connectMatch = /^connect\s+([A-Za-z0-9_.]+)\s+to\s+([A-Za-z0-9_.]+)/.exec(trimmed);
      if (connectMatch) {
        inventoryRows.push({
          name: `${connectMatch[1]} → ${connectMatch[2]}`,
          kind: "connect",
          typeOrTarget: connectMatch[2]!,
          details: `From ${connectMatch[1]}`,
          line: i + 1,
        });
      }
    }
  }

  const satisfiedCount = reqRows.filter((r) => r.satisfiedBy !== "—").length;
  const verifiedCount = reqRows.filter((r) => r.verifiedBy !== "—").length;

  return {
    domainGroup: "sysml-reqif",
    domainLabel: dialect === "reqif" ? "ReqIF Requirements Management" : "SysML v2 Architecture & RTM",
    kpis: [
      {
        label: "Requirements",
        value: reqRows.length,
        sublabel: "Tracked specifications",
        accent: "var(--fgColor-accent, var(--ms-brand))",
      },
      {
        label: "Satisfied",
        value: reqRows.length > 0 ? `${Math.round((satisfiedCount / reqRows.length) * 100)}%` : "—",
        sublabel: `${satisfiedCount} / ${reqRows.length} linked`,
        accent: "#3fb950",
      },
      {
        label: "Verified",
        value: reqRows.length > 0 ? `${Math.round((verifiedCount / reqRows.length) * 100)}%` : "—",
        sublabel: `${verifiedCount} / ${reqRows.length} verified`,
        accent: "#a371f7",
      },
      {
        label: "Structural Elements",
        value: inventoryRows.length,
        sublabel: "Parts, ports & connectors",
        accent: "#d29922",
      },
    ],
    sections: [
      {
        title: "Requirements Traceability Matrix (RTM)",
        subtitle: "Click any requirement row to reveal its definition in the editor",
        columns: [
          { key: "id", header: "Req ID", mono: true },
          { key: "name", header: "Name", mono: true },
          { key: "text", header: "Specification" },
          { key: "satisfiedBy", header: "Satisfied By", mono: true },
          { key: "verifiedBy", header: "Verified By", mono: true },
          { key: "status", header: "Status", badge: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: reqRows,
      },
      {
        title: "Part / Port / Connection Inventory",
        subtitle: "System decomposition, typed usages, attributes, and connections",
        columns: [
          { key: "name", header: "Element", mono: true },
          { key: "kind", header: "Kind", badge: true },
          { key: "typeOrTarget", header: "Type / Target", mono: true },
          { key: "details", header: "Value / Multiplicity", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: inventoryRows,
      },
    ],
  };
}

// ── 2. Multibody Dynamics Parser (GENSYS, SIMPACK, ADAMS, URDF) ─────────────

function jointDofForType(jointType: string): number {
  const t = jointType.toLowerCase();
  if (t.includes("fixed") || t.includes("weld") || t.includes("0")) return 0;
  if (
    t.includes("revolute") ||
    t.includes("continuous") ||
    t.includes("prismatic") ||
    t.includes("translational") ||
    t.includes("hinge") ||
    t.includes("slider")
  ) {
    return 1;
  }
  if (t.includes("cylindrical") || t.includes("universal") || t.includes("hooke")) return 2;
  if (t.includes("spherical") || t.includes("planar") || t.includes("ball")) return 3;
  if (t.includes("floating") || t.includes("free") || t.includes("6dof") || t.includes("bushing")) return 6;
  return 1;
}

function analyzeMultibody(dialect: string, code: string, lines: string[]): DomainAnalysisResult {
  const bodyRows: Record<string, unknown>[] = [];
  const jointRows: Record<string, unknown>[] = [];
  const forceRows: Record<string, unknown>[] = [];
  const kinematicChain: KinematicLink[] = [];

  if (dialect === "urdf" || code.includes("<robot") || code.includes("<link")) {
    let parsedOk = false;
    try {
      const robot = parseUrdf(code);
      if (robot.links.size > 0 || robot.joints.size > 0) {
        for (const [name, link] of robot.links) {
          const mass = link.inertial?.mass ?? 0;
          const pos = link.inertial?.origin?.xyz;
          const cg = pos ? `(${pos.x}, ${pos.y}, ${pos.z})` : "0 0 0";
          const ixx = link.inertial?.ixx;
          const iyy = link.inertial?.iyy;
          const izz = link.inertial?.izz;
          bodyRows.push({
            name,
            mass: `${mass.toFixed(3)} kg`,
            cg,
            inertia: ixx !== undefined ? `I=(${ixx}, ${iyy ?? 0}, ${izz ?? 0})` : "Default",
            line: link.range?.startLine ?? 1,
          });
        }
        for (const [name, joint] of robot.joints) {
          const dof = jointDofForType(joint.type);
          const axisStr = joint.axis ? `axis=(${joint.axis.x} ${joint.axis.y} ${joint.axis.z})` : "axis=(0 0 1)";
          jointRows.push({
            name,
            type: joint.type,
            bodies: `${joint.parentLink} → ${joint.childLink}`,
            dof,
            axisOrParams: axisStr,
            line: joint.range?.startLine ?? 1,
          });
          kinematicChain.push({
            joint: name,
            type: joint.type,
            dof,
            parent: joint.parentLink,
            child: joint.childLink,
            line: joint.range?.startLine ?? 1,
          });
        }
        parsedOk = true;
      }
    } catch {
      parsedOk = false;
    }

    if (!parsedOk) {
      const doc = parseXmlSync(code);
      for (const linkEl of collectXmlElements(doc.root, "link")) {
        const name = getXmlAttr(linkEl, "name");
        if (!name) continue;
        const massEl = findFirstXmlDescendant(linkEl, "mass");
        const inertiaEl = findFirstXmlDescendant(linkEl, "inertia");
        const originEl = findFirstXmlDescendant(linkEl, "origin");
        const mass = getXmlAttr(massEl, "value") ?? "0.0";
        const ixx = getXmlAttr(inertiaEl, "ixx");
        const iyy = getXmlAttr(inertiaEl, "iyy");
        const izz = getXmlAttr(inertiaEl, "izz");
        const line = offsetToLine(code, linkEl.start);
        bodyRows.push({
          name,
          mass: `${mass} kg`,
          cg: getXmlAttr(originEl, "xyz") ?? "0 0 0",
          inertia: ixx ? `I=(${ixx}, ${iyy ?? "0"}, ${izz ?? "0"})` : "Default",
          line,
        });
      }

      for (const jointEl of collectXmlElements(doc.root, "joint")) {
        const name = getXmlAttr(jointEl, "name");
        const jtype = getXmlAttr(jointEl, "type");
        if (!name || !jtype) continue;
        const parent = getXmlAttr(findFirstXmlDescendant(jointEl, "parent"), "link") ?? "world";
        const child = getXmlAttr(findFirstXmlDescendant(jointEl, "child"), "link") ?? "—";
        const axis = getXmlAttr(findFirstXmlDescendant(jointEl, "axis"), "xyz") ?? "0 0 1";
        const dof = jointDofForType(jtype);
        const line = offsetToLine(code, jointEl.start);
        jointRows.push({
          name,
          type: jtype,
          bodies: `${parent} → ${child}`,
          dof,
          axisOrParams: `axis=(${axis})`,
          line,
        });
        kinematicChain.push({ joint: name, type: jtype, dof, parent, child, line });
      }
    }
  } else if (dialect === "gensys") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("*")) continue;
      const tokens = trimmed.split(/\s+/);
      const cmd = tokens[0]?.toLowerCase();
      if (cmd === "mass" && tokens.length >= 2) {
        bodyRows.push({
          name: tokens[1]!,
          mass: tokens[5] ? `${tokens[5]} kg` : "—",
          cg: tokens.length >= 5 ? `(${tokens[2]}, ${tokens[3]}, ${tokens[4]})` : "(0, 0, 0)",
          inertia: tokens.length >= 9 ? `J=(${tokens[6]}, ${tokens[7]}, ${tokens[8]})` : "—",
          line: i + 1,
        });
      } else if (cmd === "coupl" && tokens.length >= 4) {
        const ctype = tokens[1]!;
        const cname = tokens[2]!;
        const b1 = tokens[3]!;
        const b2 = tokens[4] ?? "track";
        forceRows.push({
          name: cname,
          type: ctype,
          bodies: `${b1} ↔ ${b2}`,
          parameters: tokens.slice(5, 9).join(" ") || "Standard stiffness/damping",
          line: i + 1,
        });
      } else if (cmd === "constr" || cmd === "joint") {
        const jname = tokens[1] ?? `joint_${i + 1}`;
        const jtype = tokens[2] ?? "revolute";
        const dof = jointDofForType(jtype);
        jointRows.push({
          name: jname,
          type: jtype,
          bodies: `${tokens[3] ?? "body1"} → ${tokens[4] ?? "body2"}`,
          dof,
          axisOrParams: tokens.slice(5).join(" ") || "—",
          line: i + 1,
        });
      }
    }
  } else if (dialect === "adams") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("!")) continue;
      if (/^PART\s*\//i.test(trimmed)) {
        const id = /^PART\s*\/\s*([^,\s]+)/i.exec(trimmed)?.[1] ?? `PART_${i + 1}`;
        const mass = /MASS\s*=\s*([0-9.eE+-]+)/i.exec(trimmed)?.[1] ?? "—";
        const ip = /IP\s*=\s*([^,\n]+(?:,[^,\n]+){0,2})/i.exec(trimmed)?.[1] ?? "—";
        bodyRows.push({
          name: `PART/${id}`,
          mass: mass !== "—" ? `${mass} kg` : "Ground / Fixed",
          cg: /CM\s*=\s*(\d+)/i.exec(trimmed)?.[1] ? `Marker ${/CM\s*=\s*(\d+)/i.exec(trimmed)?.[1]}` : "Origin",
          inertia: ip,
          line: i + 1,
        });
      } else if (/^JOINT\s*\//i.test(trimmed)) {
        const id = /^JOINT\s*\/\s*([^,\s]+)/i.exec(trimmed)?.[1] ?? `JOINT_${i + 1}`;
        const jtype =
          /(REVOLUTE|TRANSLATIONAL|SPHERICAL|CYLINDRICAL|UNIVERSAL|FIXED|PLANAR)/i.exec(trimmed)?.[1] ?? "REVOLUTE";
        const markerI = /I\s*=\s*(\d+)/i.exec(trimmed)?.[1] ?? "I";
        const markerJ = /J\s*=\s*(\d+)/i.exec(trimmed)?.[1] ?? "J";
        const dof = jointDofForType(jtype);
        jointRows.push({
          name: `JOINT/${id}`,
          type: jtype,
          bodies: `M${markerI} → M${markerJ}`,
          dof,
          axisOrParams: trimmed.slice(0, 60),
          line: i + 1,
        });
        kinematicChain.push({
          joint: `J/${id}`,
          type: jtype,
          dof,
          parent: `M${markerI}`,
          child: `M${markerJ}`,
          line: i + 1,
        });
      } else if (/^(SPRINGDAMPER|SFORCE|BUSHING|GFORCE)\s*\//i.test(trimmed)) {
        const kind = /^([A-Z]+)\s*\//i.exec(trimmed)?.[1] ?? "FORCE";
        const id = /^[A-Z]+\s*\/\s*([^,\s]+)/i.exec(trimmed)?.[1] ?? `${i + 1}`;
        forceRows.push({
          name: `${kind}/${id}`,
          type: kind,
          bodies: `${/I\s*=\s*(\d+)/i.exec(trimmed)?.[1] ?? "?"} ↔ ${/J\s*=\s*(\d+)/i.exec(trimmed)?.[1] ?? "?"}`,
          parameters: trimmed.slice(0, 64),
          line: i + 1,
        });
      }
    }
  } else {
    // SIMPACK (.spck / .sim) or general multibody
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("!") || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
      const bodyMatch = /^(?:body|\$MBD_BODY)\s+([A-Za-z0-9_.:-]+)/i.exec(trimmed);
      if (bodyMatch) {
        const mass = /mass\s*=\s*([0-9.eE+-]+)/i.exec(trimmed)?.[1] ?? "—";
        bodyRows.push({
          name: bodyMatch[1]!,
          mass: mass !== "—" ? `${mass} kg` : "—",
          cg: /cg\s*=\s*(\([^)]+\)|\[[^\]]+\])/i.exec(trimmed)?.[1] ?? "(0, 0, 0)",
          inertia: /inertia\s*=\s*(\([^)]+\)|\[[^\]]+\])/i.exec(trimmed)?.[1] ?? "Symmetric",
          line: i + 1,
        });
        continue;
      }
      const jointMatch = /^(?:joint|\$MBD_JOINT)\s+([A-Za-z0-9_.:-]+)/i.exec(trimmed);
      if (jointMatch) {
        const jtype = /type\s*=\s*([A-Za-z0-9_]+)/i.exec(trimmed)?.[1] ?? "revolute";
        const from = /from\s*=\s*([A-Za-z0-9_.$]+)/i.exec(trimmed)?.[1] ?? "base";
        const to = /to\s*=\s*([A-Za-z0-9_.$]+)/i.exec(trimmed)?.[1] ?? bodyMatch?.[1] ?? "body";
        const dof = jointDofForType(jtype);
        jointRows.push({
          name: jointMatch[1]!,
          type: jtype,
          bodies: `${from} → ${to}`,
          dof,
          axisOrParams: trimmed.slice(0, 56),
          line: i + 1,
        });
        kinematicChain.push({ joint: jointMatch[1]!, type: jtype, dof, parent: from, child: to, line: i + 1 });
        continue;
      }
      const forceMatch = /^(?:force|\$MBD_FORCE|spring|damper)\s+([A-Za-z0-9_.:-]+)/i.exec(trimmed);
      if (forceMatch) {
        forceRows.push({
          name: forceMatch[1]!,
          type: /type\s*=\s*([A-Za-z0-9_]+)/i.exec(trimmed)?.[1] ?? "Spring-Damper",
          bodies: `${/from\s*=\s*([A-Za-z0-9_.$]+)/i.exec(trimmed)?.[1] ?? "—"} ↔ ${/to\s*=\s*([A-Za-z0-9_.$]+)/i.exec(trimmed)?.[1] ?? "—"}`,
          parameters: trimmed.slice(0, 60),
          line: i + 1,
        });
      }
    }
  }

  // Compute spatial Grübler-Kutzbach mobility: M = 6*(N - 1 - J) + sum(f_i)
  // If no explicit joints are declared (e.g., GENSYS free-body + couplers), each body has 6 DOF
  const nBodiesWithGround = bodyRows.length + 1;
  const nJoints = jointRows.length;
  const sumJointDof = jointRows.reduce((acc, j) => acc + (Number(j.dof) || 0), 0);
  const grublerDof =
    nJoints > 0 ? Math.max(0, 6 * (nBodiesWithGround - 1 - nJoints) + sumJointDof) : bodyRows.length * 6;

  return {
    domainGroup: "multibody",
    domainLabel: `${dialect.toUpperCase()} Multibody Kinematics & Mobility`,
    kpis: [
      {
        label: "Rigid Bodies",
        value: bodyRows.length,
        sublabel: `${nBodiesWithGround} incl. ground frame`,
        accent: "var(--fgColor-accent, var(--ms-brand))",
      },
      {
        label: "Kinematic Joints",
        value: jointRows.length,
        sublabel: `Σfᵢ = ${sumJointDof} joint DOFs`,
        accent: "#3fb950",
      },
      {
        label: "Grübler Mobility",
        value: `${grublerDof} DOF`,
        sublabel: "Spatial Kutzbach criterion",
        accent: "#a371f7",
      },
      { label: "Force Elements", value: forceRows.length, sublabel: "Couplers, springs & bushings", accent: "#d29922" },
    ],
    kinematicChain,
    sections: [
      {
        title: "Bodies & Mass / Inertia Tensor Inventory",
        columns: [
          { key: "name", header: "Body Identifier", mono: true },
          { key: "mass", header: "Mass", mono: true },
          { key: "cg", header: "Center of Gravity", mono: true },
          { key: "inertia", header: "Moments of Inertia", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: bodyRows,
      },
      {
        title: "Joints & Kinematic Constraints",
        columns: [
          { key: "name", header: "Joint Name", mono: true },
          { key: "type", header: "Joint Type", badge: true },
          { key: "bodies", header: "Parent → Child", mono: true },
          { key: "dof", header: "DOF (fᵢ)", mono: true },
          { key: "axisOrParams", header: "Axis / Definition", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: jointRows,
      },
      {
        title: "Force Elements & Suspension Couplers",
        columns: [
          { key: "name", header: "Force Element", mono: true },
          { key: "type", header: "Type", badge: true },
          { key: "bodies", header: "Connected Bodies", mono: true },
          { key: "parameters", header: "Stiffness / Damping / Parameters", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: forceRows,
      },
    ],
  };
}

// ── 3. Power Systems & Circuits Parser (PSS/E, OpenDSS, PSCAD, SPICE, Verilog-A) ──

function analyzePowerAndCircuits(dialect: string, code: string, lines: string[]): DomainAnalysisResult {
  const busRows: Record<string, unknown>[] = [];
  const branchRows: Record<string, unknown>[] = [];
  const genLoadRows: Record<string, unknown>[] = [];

  if (dialect === "spice") {
    const nodeSet = new Set<string>();
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("*") || trimmed.startsWith(";")) continue;
      if (trimmed.startsWith(".")) {
        genLoadRows.push({
          id: trimmed.split(/\s+/)[0]!,
          kind: "Directive",
          busOrNode: "Global",
          spec: trimmed,
          line: i + 1,
        });
        continue;
      }
      const tokens = trimmed.split(/\s+/);
      const desig = tokens[0]!;
      const prefix = desig[0]?.toUpperCase() ?? "";
      const n1 = tokens[1] ?? "0";
      const n2 = tokens[2] ?? "0";
      nodeSet.add(n1);
      nodeSet.add(n2);
      const val = tokens.slice(3).join(" ") || "—";
      if (prefix === "V" || prefix === "I" || prefix === "E" || prefix === "G") {
        genLoadRows.push({
          id: desig,
          kind: prefix === "V" || prefix === "E" ? "Voltage Source" : "Current Source",
          busOrNode: `${n1} → ${n2}`,
          spec: val,
          line: i + 1,
        });
      } else {
        const kindMap: Record<string, string> = {
          R: "Resistor",
          C: "Capacitor",
          L: "Inductor",
          D: "Diode",
          Q: "BJT",
          M: "MOSFET",
          X: "Subcircuit",
        };
        branchRows.push({
          id: desig,
          category: kindMap[prefix] ?? "Component",
          nodes: `${n1} ↔ ${n2}`,
          params: val,
          line: i + 1,
        });
      }
    }
    Array.from(nodeSet).forEach((n, idx) => {
      busRows.push({
        id: n,
        name: n === "0" || n.toLowerCase() === "gnd" ? `${n} (Reference Ground)` : `Net ${n}`,
        baseKvOrType: n === "0" ? "GND (0 V)" : "Electrical Node",
        voltageOrAngle: "Solved in OP/Tran",
        line: idx + 1,
      });
    });
  } else if (dialect === "opendss") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("!") || trimmed.startsWith("//")) continue;
      const newMatch = /^(?:New|Edit)\s+([A-Za-z0-9_]+)\.([A-Za-z0-9_-]+)\s*(.*)/i.exec(trimmed);
      if (newMatch) {
        const cls = newMatch[1]!;
        const name = newMatch[2]!;
        const rest = newMatch[3]!;
        const bus1 = /bus1=([^\s]+)/i.exec(rest)?.[1] ?? /bus=([^\s]+)/i.exec(rest)?.[1] ?? "—";
        const bus2 = /bus2=([^\s]+)/i.exec(rest)?.[1];
        if (/^(Line|Transformer|Reactor|Capacitor)$/i.test(cls)) {
          branchRows.push({
            id: `${cls}.${name}`,
            category: cls,
            nodes: bus2 ? `${bus1} → ${bus2}` : bus1,
            params: rest.slice(0, 70),
            line: i + 1,
          });
        } else {
          genLoadRows.push({
            id: `${cls}.${name}`,
            kind: cls,
            busOrNode: bus1,
            spec: rest.slice(0, 70),
            line: i + 1,
          });
        }
        if (bus1 !== "—") {
          const baseBus = bus1.split(".")[0]!;
          if (!busRows.some((b) => b.id === baseBus)) {
            busRows.push({
              id: baseBus,
              name: baseBus,
              baseKvOrType: /basekv=([0-9.]+)/i.exec(rest)?.[1]
                ? `${/basekv=([0-9.]+)/i.exec(rest)?.[1]} kV`
                : "Distribution Bus",
              voltageOrAngle: "1.0 pu nominal",
              line: i + 1,
            });
          }
        }
      }
    }
  } else if (dialect === "psse") {
    let section = "header";
    let headerLines = 0;
    const secOrder = [
      "bus",
      "load",
      "shunt",
      "gen",
      "branch",
      "xfmr",
      "area",
      "twodc",
      "vsc",
      "imp",
      "term",
      "zone",
      "inter",
      "owner",
      "facts",
      "swshunt",
    ];
    let secIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("@!")) continue;
      if (section === "header") {
        headerLines++;
        if (headerLines >= 3) {
          section = "bus";
          secIdx = 0;
        }
        continue;
      }
      if (/^0(\s*,|\s*\/|\s*$)/.test(trimmed) || /^Q(\s*\/|\s*$)/i.test(trimmed)) {
        if (/^Q(\s*\/|\s*$)/i.test(trimmed)) break;
        const beginMatch = /BEGIN\s+([A-Z\s-]+?)\s+DATA/i.exec(trimmed);
        if (beginMatch) {
          const secName = beginMatch[1]!.toLowerCase();
          if (secName.includes("load")) section = "load";
          else if (secName.includes("fixed shunt")) section = "shunt";
          else if (secName.includes("switched shunt")) section = "swshunt";
          else if (secName.includes("generator")) section = "gen";
          else if (secName.includes("branch")) section = "branch";
          else if (secName.includes("transformer")) section = "xfmr";
          else section = "other";
        } else {
          secIdx++;
          section = secOrder[secIdx] ?? "other";
        }
        continue;
      }
      const noComment = trimmed.split("/")[0]!.trim();
      const parts = noComment.split(",").map((s) => s.trim());
      if (parts.length >= 3 && /^\d+$/.test(parts[0]!)) {
        if (section === "bus" && parts.length >= 7) {
          busRows.push({
            id: parts[0]!,
            name: parts[1]?.replace(/'/g, "").trim() || `Bus_${parts[0]}`,
            baseKvOrType: `${parts[2]} kV (Type ${parts[3]})`,
            voltageOrAngle: `V=${parts[7] ?? "1.0"} pu, θ=${parts[8] ?? "0.0"}°`,
            line: i + 1,
          });
        } else if (section === "load" || section === "gen") {
          const id = parts[1]?.replace(/'/g, "").trim() || "1";
          genLoadRows.push({
            id: `${section.toUpperCase()}_${parts[0]}_${id}`,
            kind: section === "gen" ? `Generator (${id})` : `Load (${id})`,
            busOrNode: `Bus ${parts[0]}`,
            spec: `P=${parts[section === "gen" ? 2 : 5] ?? "0"} MW, Q=${parts[section === "gen" ? 3 : 6] ?? "0"} Mvar`,
            line: i + 1,
          });
        } else if (section === "shunt") {
          const id = parts[1]?.replace(/'/g, "").trim() || "1";
          genLoadRows.push({
            id: `SHUNT_${parts[0]}_${id}`,
            kind: "Fixed Shunt",
            busOrNode: `Bus ${parts[0]}`,
            spec: `G=${parts[3] ?? "0"} MW, B=${parts[4] ?? "0"} Mvar`,
            line: i + 1,
          });
        } else if (section === "swshunt") {
          genLoadRows.push({
            id: `SWSHUNT_${parts[0]}`,
            kind: "Switched Shunt",
            busOrNode: `Bus ${parts[0]}`,
            spec: `Binit=${parts[7] ?? parts[6] ?? "0"} Mvar`,
            line: i + 1,
          });
        } else if (section === "branch") {
          branchRows.push({
            id: `${parts[0]}-${parts[1]}(${parts[2]?.replace(/'/g, "").trim() || "1"})`,
            category: "AC Branch",
            nodes: `Bus ${parts[0]} → Bus ${parts[1]}`,
            params: `R=${parts[3] ?? "0"}, X=${parts[4] ?? "0"} pu, RateA=${parts[6] ?? "0"} MVA`,
            line: i + 1,
          });
        } else if (section === "xfmr") {
          const kBus = parseInt(parts[2] ?? "0", 10);
          const ckt = parts[3]?.replace(/'/g, "").trim() || "1";
          const line2 = (lines[i + 1] ?? "")
            .split("/")[0]!
            .split(",")
            .map((s) => s.trim());
          const r12 = line2[0] ?? "0";
          const x12 = line2[1] ?? "0.05";
          branchRows.push({
            id: `T_${parts[0]}-${parts[1]}(${ckt})`,
            category: "Transformer",
            nodes: `Bus ${parts[0]} → Bus ${parts[1]}`,
            params: `R=${r12}, X=${x12} pu`,
            line: i + 1,
          });
          i += !isNaN(kBus) && kBus !== 0 ? 4 : 3;
        }
      }
    }
  } else if (dialect === "powerfactory") {
    const doc = parseXmlSync(code);
    for (const objEl of collectXmlElements(doc.root, "DataObject")) {
      const cls = getXmlAttr(objEl, "class") ?? "DataObject";
      const locName = getXmlAttr(objEl, "loc_name") ?? cls;
      const line = offsetToLine(code, objEl.start);

      if (cls === "ElmTerm") {
        const uknom = readXmlTagText(objEl, "uknom", "DataObject");
        const fnom = readXmlTagText(objEl, "fnom", "DataObject");
        busRows.push({
          id: locName,
          name: locName,
          baseKvOrType: uknom ? `${uknom} kV` : "Terminal",
          voltageOrAngle: fnom ? `${fnom} Hz` : "Nominal",
          line,
        });
      } else if (cls === "ElmLne" || cls === "ElmTr2" || cls === "StaSwitch") {
        const bus1 = readXmlTagText(objEl, "bus1", "DataObject") ?? "—";
        const bus2 = readXmlTagText(objEl, "bus2", "DataObject") ?? "—";
        const r1 = readXmlTagText(objEl, "r1", "DataObject");
        const x1 = readXmlTagText(objEl, "x1", "DataObject");
        const onOff = readXmlTagText(objEl, "on_off", "DataObject");
        const params =
          cls === "StaSwitch"
            ? `on_off=${onOff ?? "1"}`
            : [r1 ? `R1=${r1}` : "", x1 ? `X1=${x1}` : ""].filter(Boolean).join(", ") || "—";
        branchRows.push({
          id: locName,
          category: cls,
          nodes: `${bus1} → ${bus2}`,
          params,
          line,
        });
      } else {
        const bus1 = readXmlTagText(objEl, "bus1", "DataObject") ?? "Substation / Grid";
        const pgini = readXmlTagText(objEl, "pgini", "DataObject") ?? readXmlTagText(objEl, "plini", "DataObject");
        const qgini = readXmlTagText(objEl, "qgini", "DataObject") ?? readXmlTagText(objEl, "qlini", "DataObject");
        const spec = [pgini ? `P=${pgini} MW` : "", qgini ? `Q=${qgini} Mvar` : ""].filter(Boolean).join(", ") || "—";
        genLoadRows.push({
          id: locName,
          kind: cls,
          busOrNode: bus1,
          spec,
          line,
        });
      }
    }
  } else {
    // Verilog-A or PSCAD
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("//")) continue;
      const elecMatch = /^(electrical|thermal|magnetic|inout|input|output)\s+([^;]+);/.exec(trimmed);
      if (elecMatch) {
        const nodes = elecMatch[2]!.split(",").map((s) => s.trim());
        for (const n of nodes) {
          busRows.push({
            id: n,
            name: n,
            baseKvOrType: elecMatch[1]!,
            voltageOrAngle: "Discipline Node",
            line: i + 1,
          });
        }
      }
      const paramMatch = /^parameter\s+(real|integer)\s+([A-Za-z0-9_]+)\s*=\s*([^;]+);/.exec(trimmed);
      if (paramMatch) {
        genLoadRows.push({
          id: paramMatch[2]!,
          kind: `param ${paramMatch[1]}`,
          busOrNode: "Module",
          spec: paramMatch[3]!,
          line: i + 1,
        });
      }
      const contribMatch = /([VI])\s*\(\s*([^)]+)\s*\)\s*<\+\s*([^;]+);/.exec(trimmed);
      if (contribMatch) {
        branchRows.push({
          id: `${contribMatch[1]}(${contribMatch[2]})`,
          category: contribMatch[1] === "I" ? "Flow Contribution" : "Potential Contribution",
          nodes: contribMatch[2]!,
          params: contribMatch[3]!.trim(),
          line: i + 1,
        });
      }
    }
    if (dialect !== "pscad" && code.includes("<component")) {
      const doc = parseXmlSync(code);
      for (const compEl of collectXmlElements(doc.root, "component")) {
        const compName = getXmlAttr(compEl, "name");
        if (!compName) continue;
        const line = offsetToLine(code, compEl.start);
        branchRows.push({
          id: compName,
          category: "PSCAD Block",
          nodes: "Schematic Canvas",
          params: (lines[line - 1] ?? "").trim().slice(0, 64),
          line,
        });
      }
    }
  }

  if (dialect === "pscad") {
    try {
      const proj = parsePscx(code);
      const net = extractEmtNetlist(proj);
      for (const [id, b] of net.buses.entries()) {
        busRows.push({
          id,
          name: b.name || id,
          baseKvOrType: `${b.baseKv ?? 230} kV`,
          voltageOrAngle: `${b.connectedBranchIds.length} branches`,
          line: 1,
        });
      }
      for (const br of net.branches) {
        branchRows.push({
          id: br.id,
          category: br.kind || "Branch",
          nodes: `${br.fromBus} ↔ ${br.toBus}`,
          params: br.resistanceOhm !== undefined ? `R=${br.resistanceOhm} Ω` : "Switch/RLC",
          line: 1,
        });
      }
      for (const xf of net.transformers) {
        branchRows.push({
          id: xf.id,
          category: "Transformer",
          nodes: `${xf.fromBus} ↔ ${xf.toBus}`,
          params: `${xf.primaryKv}/${xf.secondaryKv} kV · ${xf.mvaRating} MVA`,
          line: 1,
        });
      }
      for (const ln of net.transmissionLines) {
        branchRows.push({
          id: ln.id,
          category: "Transmission Line",
          nodes: `${ln.fromBus} ↔ ${ln.toBus}`,
          params: `${ln.lengthKm} km (${ln.modelType})`,
          line: 1,
        });
      }
      for (const src of net.sources) {
        genLoadRows.push({
          id: src.id,
          kind: "AC/DC Source",
          busOrNode: src.bus,
          spec: `${src.vPeakKv} kV · ${src.frequencyHz} Hz`,
          line: 1,
        });
      }
      for (const sm of net.synchronousMachines ?? []) {
        genLoadRows.push({
          id: sm.id,
          kind: "Sync Machine",
          busOrNode: sm.bus,
          spec: `${sm.ratedMva} MVA · ${sm.ratedKvLL} kV`,
          line: 1,
        });
      }
      for (const fmu of net.fmuInstances ?? []) {
        genLoadRows.push({
          id: fmu.id,
          kind: "IBR / FMU",
          busOrNode: fmu.busConnection,
          spec: `${fmu.ratedMva} MVA · ${fmu.ratedKv} kV`,
          line: 1,
        });
      }
      for (const vdl of net.voltageDependentLoads ?? []) {
        genLoadRows.push({
          id: vdl.id,
          kind: "Dynamic Load",
          busOrNode: vdl.busId,
          spec: `${vdl.p0Mw} MW / ${vdl.q0Mvar} Mvar`,
          line: 1,
        });
      }
    } catch {
      // Fallback if XML is mid-edit
    }
  }

  return {
    domainGroup: "power-circuits",
    domainLabel: `${dialect.toUpperCase()} Power Grid & Circuit Netlist Inspector`,
    kpis: [
      {
        label: "Buses / Nodes",
        value: busRows.length,
        sublabel: "Topological electrical nodes",
        accent: "var(--fgColor-accent, var(--ms-brand))",
      },
      {
        label: "Branches / Elements",
        value: branchRows.length,
        sublabel: "Lines, passives & branches",
        accent: "#3fb950",
      },
      {
        label: "Sources / Loads",
        value: genLoadRows.length,
        sublabel: "Generators, loads & directives",
        accent: "#d29922",
      },
      { label: "Dialect", value: dialect.toUpperCase(), sublabel: "Netlist / Power Flow", accent: "#a371f7" },
    ],
    sections: [
      {
        title: "Buses & Electrical Nodes",
        columns: [
          { key: "id", header: "Bus / Node ID", mono: true },
          { key: "name", header: "Name", mono: true },
          { key: "baseKvOrType", header: "Base kV / Discipline", badge: true },
          { key: "voltageOrAngle", header: "Nominal State", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: busRows,
      },
      {
        title: "Branches, Lines & Netlist Components",
        columns: [
          { key: "id", header: "Designator / ID", mono: true },
          { key: "category", header: "Category", badge: true },
          { key: "nodes", header: "Nodes / From → To", mono: true },
          { key: "params", header: "Impedance / Value / Expression", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: branchRows,
      },
      {
        title: "Generators, Loads & Simulation Directives",
        columns: [
          { key: "id", header: "Identifier", mono: true },
          { key: "kind", header: "Type", badge: true },
          { key: "busOrNode", header: "Attachment", mono: true },
          { key: "spec", header: "Specification", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: genLoadRows,
      },
    ],
  };
}

// ── 4. Thermo-Fluid & Process Parser (OLGA, LPS, GT-SUITE, EASY5, ROCETS, RELAP5, ASPEN, EPANET, SWMM, ECLIPSE) ──

function analyzeThermoFluid(dialect: string, _code: string, lines: string[]): DomainAnalysisResult {
  const pipeRows: Record<string, unknown>[] = [];
  const boundaryRows: Record<string, unknown>[] = [];
  const fluidRows: Record<string, unknown>[] = [];

  let activeSection = "";
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (
      !trimmed ||
      trimmed.startsWith(";") ||
      trimmed.startsWith("!") ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("*")
    ) {
      continue;
    }

    const secMatch = /^\[([A-Za-z0-9_]+)\]/.exec(trimmed);
    if (secMatch) {
      activeSection = secMatch[1]!.toUpperCase();
      continue;
    }

    if (
      activeSection === "PIPES" ||
      activeSection === "CONDUITS" ||
      activeSection === "PUMPS" ||
      activeSection === "VALVES"
    ) {
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 3) {
        pipeRows.push({
          id: parts[0]!,
          type: activeSection.slice(0, -1),
          connection: `${parts[1]} → ${parts[2]}`,
          geometry: parts.slice(3, 6).join(", ") || "Standard",
          line: i + 1,
        });
      }
      continue;
    }

    if (
      activeSection === "JUNCTIONS" ||
      activeSection === "RESERVOIRS" ||
      activeSection === "TANKS" ||
      activeSection === "OUTFALLS" ||
      activeSection === "SUBCATCHMENTS"
    ) {
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 2) {
        boundaryRows.push({
          id: parts[0]!,
          kind: activeSection.slice(0, -1),
          conditions: parts.slice(1).join(", "),
          line: i + 1,
        });
      }
      continue;
    }

    if (activeSection === "OPTIONS" || activeSection === "TIMES") {
      fluidRows.push({
        property: trimmed.split(/\s+/)[0]!,
        value: trimmed.split(/\s+/).slice(1).join(" "),
        line: i + 1,
      });
      continue;
    }

    // OLGA /GT-SUITE / RELAP5 / ASPEN / ECLIPSE / LPS / ROCETS keywords
    const kwMatch = /^([A-Za-z0-9_.-]+)\s+(.*)/.exec(trimmed);
    if (kwMatch) {
      const kw = kwMatch[1]!.toUpperCase();
      const rest = kwMatch[2]!;
      if (
        kw.includes("PIPE") ||
        kw.includes("BRANCH") ||
        kw.includes("DUCT") ||
        kw.includes("ORIFICE") ||
        kw.includes("VALVE") ||
        kw.includes("PUMP") ||
        kw.includes("TURB") ||
        kw.includes("BLOCK")
      ) {
        pipeRows.push({
          id: /LABEL\s*=\s*([^\s,;]+)/i.exec(rest)?.[1] ?? rest.split(/[\s,]+/)[0] ?? `${kw}_${i + 1}`,
          type: kw,
          connection: /FROM\s*=\s*([^\s,;]+)/i.exec(rest)?.[1]
            ? `${/FROM\s*=\s*([^\s,;]+)/i.exec(rest)?.[1]} → ${/TO\s*=\s*([^\s,;]+)/i.exec(rest)?.[1] ?? "?"}`
            : "Flowpath",
          geometry: rest.slice(0, 64),
          line: i + 1,
        });
      } else if (
        kw.includes("NODE") ||
        kw.includes("SOURCE") ||
        kw.includes("BOUND") ||
        kw.includes("WELL") ||
        kw.includes("WCON") ||
        kw.includes("STREAM") ||
        kw.includes("TANK") ||
        kw.includes("CHAMBER")
      ) {
        boundaryRows.push({
          id: /LABEL\s*=\s*([^\s,;]+)/i.exec(rest)?.[1] ?? rest.split(/[\s,]+/)[0] ?? `${kw}_${i + 1}`,
          kind: kw,
          conditions: rest.slice(0, 68),
          line: i + 1,
        });
      } else if (
        kw.includes("FLUID") ||
        kw.includes("PVT") ||
        kw.includes("PROP") ||
        kw.includes("COMP") ||
        kw.includes("INTEGRATION") ||
        kw.includes("DIMENS")
      ) {
        fluidRows.push({
          property: kw,
          value: rest.slice(0, 72),
          line: i + 1,
        });
      }
    }
  }

  return {
    domainGroup: "thermo-fluid",
    domainLabel: `${dialect.toUpperCase()} Thermo-Fluid & Process Cycle Inspector`,
    kpis: [
      {
        label: "Pipes & Branches",
        value: pipeRows.length,
        sublabel: "Conduits, valves & turbomachinery",
        accent: "var(--fgColor-accent, var(--ms-brand))",
      },
      {
        label: "Nodes & Boundaries",
        value: boundaryRows.length,
        sublabel: "Junctions, tanks, wells & streams",
        accent: "#3fb950",
      },
      {
        label: "Fluid / Cycle Props",
        value: fluidRows.length,
        sublabel: "PVT, EOS & solver options",
        accent: "#a371f7",
      },
      { label: "Domain", value: dialect.toUpperCase(), sublabel: "Thermo-Fluid Network", accent: "#d29922" },
    ],
    sections: [
      {
        title: "Pipes, Flow Branches & Unit Operations",
        columns: [
          { key: "id", header: "Component ID", mono: true },
          { key: "type", header: "Equipment Type", badge: true },
          { key: "connection", header: "Topology", mono: true },
          { key: "geometry", header: "Dimensions / Operating Spec", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: pipeRows,
      },
      {
        title: "Boundaries, Junctions, Tanks & Wells",
        columns: [
          { key: "id", header: "Node / Stream ID", mono: true },
          { key: "kind", header: "Boundary Kind", badge: true },
          { key: "conditions", header: "Pressure / Temperature / Flow Spec", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: boundaryRows,
      },
      {
        title: "Fluid Properties & Cycle / Solver Settings",
        columns: [
          { key: "property", header: "Property / Option", mono: true },
          { key: "value", header: "Specification", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: fluidRows,
      },
    ],
  };
}

// ── 5. CAE Parser (FEA, CFD, STEP, OpenSCAD) ────────────────────────────────

function analyzeCae(dialect: string, code: string, lines: string[]): DomainAnalysisResult {
  const meshRows: Record<string, unknown>[] = [];
  const materialRows: Record<string, unknown>[] = [];
  const bcSolverRows: Record<string, unknown>[] = [];

  if (dialect === "step" || code.trimStart().startsWith("ISO-10303-21;")) {
    const entityCounts = new Map<string, { count: number; firstLine: number; sample: string }>();
    for (let i = 0; i < lines.length; i++) {
      const m = /#(\d+)\s*=\s*([A-Z0-9_]+)\s*\((.*)\)/i.exec(lines[i]!);
      if (m) {
        const etype = m[2]!.toUpperCase();
        const existing = entityCounts.get(etype);
        if (existing) {
          existing.count++;
        } else {
          entityCounts.set(etype, { count: 1, firstLine: i + 1, sample: `#${m[1]} (${m[3]!.slice(0, 48)})` });
        }
      }
    }
    for (const [etype, info] of entityCounts.entries()) {
      meshRows.push({
        entity: etype,
        count: info.count,
        sample: info.sample,
        line: info.firstLine,
      });
    }
    const schema = /FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i.exec(code)?.[1] ?? "AUTOMOTIVE_DESIGN";
    const fileName = /FILE_NAME\s*\(\s*'([^']+)'/i.exec(code)?.[1] ?? "document.step";
    bcSolverRows.push(
      { setting: "STEP Schema", value: schema, line: findLineNumber(lines, "FILE_SCHEMA") },
      { setting: "Part File Name", value: fileName, line: findLineNumber(lines, "FILE_NAME") },
    );

    const ptCount = entityCounts.get("CARTESIAN_POINT")?.count ?? 0;
    const faceCount = (entityCounts.get("ADVANCED_FACE")?.count ?? 0) + (entityCounts.get("FACE_SURFACE")?.count ?? 0);
    const solidCount =
      (entityCounts.get("MANIFOLD_SOLID_BREP")?.count ?? 0) + (entityCounts.get("PRODUCT")?.count ?? 0) || 1;

    return {
      domainGroup: "cae",
      domainLabel: "ISO 10303-21 STEP B-Rep & Assembly Inspector",
      kpis: [
        {
          label: "Cartesian Points",
          value: ptCount,
          sublabel: "3D geometric coordinates",
          accent: "var(--fgColor-accent, var(--ms-brand))",
        },
        { label: "B-Rep Faces", value: faceCount, sublabel: "Topological surface patches", accent: "#3fb950" },
        { label: "Solids / Products", value: solidCount, sublabel: "B-Rep bodies & products", accent: "#a371f7" },
        {
          label: "STEP Entities",
          value: Array.from(entityCounts.values()).reduce((a, b) => a + b.count, 0),
          sublabel: schema,
          accent: "#d29922",
        },
      ],
      sections: [
        {
          title: "STEP ISO-10303-21 Entity Inventory",
          columns: [
            { key: "entity", header: "Entity Type", badge: true },
            { key: "count", header: "Count", mono: true },
            { key: "sample", header: "First Instance", mono: true },
            { key: "line", header: "Line", mono: true },
          ],
          rows: meshRows,
        },
        {
          title: "Header & Exchange Schema Metadata",
          columns: [
            { key: "setting", header: "Header Attribute", mono: true },
            { key: "value", header: "Value", mono: true },
            { key: "line", header: "Line", mono: true },
          ],
          rows: bcSolverRows,
        },
      ],
    };
  }

  if (dialect === "cfd") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("%") || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
      const kv = /^([A-Z0-9_]+)\s*=\s*(.+)$/i.exec(trimmed);
      if (kv) {
        const key = kv[1]!.toUpperCase();
        const val = kv[2]!.trim();
        if (key.startsWith("MARKER_")) {
          bcSolverRows.push({
            name: key,
            category: "Boundary Marker",
            value: val,
            line: i + 1,
          });
        } else if (
          key.includes("MACH") ||
          key.includes("REYNOLDS") ||
          key.includes("FREESTREAM") ||
          key.includes("AOA") ||
          key.includes("VISCOSITY") ||
          key.includes("GAMMA")
        ) {
          materialRows.push({
            name: key,
            property: "Freestream / Fluid",
            value: val,
            line: i + 1,
          });
        } else {
          meshRows.push({
            entity: key,
            count: val,
            sample: "Solver / Mesh Configuration",
            line: i + 1,
          });
        }
      }
    }
    return {
      domainGroup: "cae",
      domainLabel: "CFD Solver, Freestream & Boundary Marker Inspector",
      kpis: [
        {
          label: "Solver Settings",
          value: meshRows.length,
          sublabel: "Discretization & mesh keys",
          accent: "var(--fgColor-accent, var(--ms-brand))",
        },
        { label: "Fluid / Freestream", value: materialRows.length, sublabel: "Mach, Re, T∞, P∞", accent: "#3fb950" },
        {
          label: "Boundary Markers",
          value: bcSolverRows.length,
          sublabel: "Wall, inlet, outlet, farfield",
          accent: "#d29922",
        },
        { label: "Dialect", value: "CFD (SU2/Foam)", sublabel: "Aerodynamic / Flow Analysis", accent: "#a371f7" },
      ],
      sections: [
        {
          title: "Boundary Conditions & Surface Markers",
          columns: [
            { key: "name", header: "Marker Key", mono: true },
            { key: "category", header: "Category", badge: true },
            { key: "value", header: "Assigned Patch Names / Values", mono: true },
            { key: "line", header: "Line", mono: true },
          ],
          rows: bcSolverRows,
        },
        {
          title: "Fluid & Freestream State Properties",
          columns: [
            { key: "name", header: "Parameter", mono: true },
            { key: "property", header: "Category", badge: true },
            { key: "value", header: "Value", mono: true },
            { key: "line", header: "Line", mono: true },
          ],
          rows: materialRows,
        },
        {
          title: "Solver & Numerical Discretization Settings",
          columns: [
            { key: "entity", header: "Directive", mono: true },
            { key: "count", header: "Value", mono: true },
            { key: "sample", header: "Role" },
            { key: "line", header: "Line", mono: true },
          ],
          rows: meshRows,
        },
      ],
    };
  }

  if (dialect === "scad") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("//")) continue;
      const paramMatch = /^(\$?[A-Za-z0-9_]+)\s*=\s*([^;]+);/.exec(trimmed);
      if (paramMatch) {
        materialRows.push({
          name: paramMatch[1]!,
          property: "CSG Parameter",
          value: paramMatch[2]!.trim(),
          line: i + 1,
        });
        continue;
      }
      const primMatch = /\b(cube|cylinder|sphere|polyhedron|linear_extrude|rotate_extrude)\s*\(([^)]*)\)/.exec(trimmed);
      if (primMatch) {
        meshRows.push({
          entity: primMatch[1]!,
          count: 1,
          sample: primMatch[2]!.trim() || "default",
          line: i + 1,
        });
      }
      const boolMatch =
        /\b(difference|union|intersection|hull|minkowski|translate|rotate|scale|mirror)\s*\(([^)]*)\)/.exec(trimmed);
      if (boolMatch) {
        bcSolverRows.push({
          name: boolMatch[1]!,
          category: "CSG Operation",
          value: boolMatch[2]!.trim() || "block",
          line: i + 1,
        });
      }
    }
    return {
      domainGroup: "cae",
      domainLabel: "OpenSCAD Parametric CSG Tree Inspector",
      kpis: [
        {
          label: "CSG Primitives",
          value: meshRows.length,
          sublabel: "Solids & extrusions",
          accent: "var(--fgColor-accent, var(--ms-brand))",
        },
        {
          label: "Booleans / Transforms",
          value: bcSolverRows.length,
          sublabel: "Union, difference, translate",
          accent: "#3fb950",
        },
        {
          label: "Parameters",
          value: materialRows.length,
          sublabel: "Variables & tessellation ($fn)",
          accent: "#a371f7",
        },
        { label: "3D Preview", value: "Active", sublabel: "Auto-tessellated in 3D tab", accent: "#d29922" },
      ],
      sections: [
        {
          title: "CSG Volumetric Primitives",
          columns: [
            { key: "entity", header: "Primitive", badge: true },
            { key: "sample", header: "Arguments", mono: true },
            { key: "line", header: "Line", mono: true },
          ],
          rows: meshRows,
        },
        {
          title: "Boolean Operations & Spatial Transforms",
          columns: [
            { key: "name", header: "Operation", badge: true },
            { key: "category", header: "Kind" },
            { key: "value", header: "Arguments", mono: true },
            { key: "line", header: "Line", mono: true },
          ],
          rows: bcSolverRows,
        },
        {
          title: "Parametric Variables",
          columns: [
            { key: "name", header: "Variable", mono: true },
            { key: "value", header: "Expression", mono: true },
            { key: "line", header: "Line", mono: true },
          ],
          rows: materialRows,
        },
      ],
    };
  }

  // FEA (.inp Abaqus / CalculiX / Nastran)
  let currentCard = "";
  let nodeCount = 0;
  let elemCount = 0;
  let currentMat = "";
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("**")) continue;
    if (trimmed.startsWith("*")) {
      currentCard = trimmed.split(",")[0]!.toUpperCase();
      if (currentCard === "*ELEMENT") {
        const etype = /TYPE\s*=\s*([A-Za-z0-9_]+)/i.exec(trimmed)?.[1] ?? "C3D8R";
        const elset = /ELSET\s*=\s*([A-Za-z0-9_]+)/i.exec(trimmed)?.[1] ?? "ALL";
        meshRows.push({
          entity: `*ELEMENT (${etype})`,
          count: elset,
          sample: trimmed,
          line: i + 1,
        });
      } else if (currentCard === "*MATERIAL") {
        currentMat = /NAME\s*=\s*([A-Za-z0-9_.-]+)/i.exec(trimmed)?.[1] ?? `MAT_${materialRows.length + 1}`;
        materialRows.push({
          name: currentMat,
          property: "Material Definition",
          value: trimmed,
          line: i + 1,
        });
      } else if (
        currentCard === "*BOUNDARY" ||
        currentCard === "*CLOAD" ||
        currentCard === "*DLOAD" ||
        currentCard === "*DSLOAD" ||
        currentCard === "*STEP" ||
        currentCard === "*STATIC" ||
        currentCard === "*DYNAMIC" ||
        currentCard === "*FREQUENCY"
      ) {
        bcSolverRows.push({
          name: currentCard,
          category:
            currentCard === "*STEP" ||
            currentCard === "*STATIC" ||
            currentCard === "*DYNAMIC" ||
            currentCard === "*FREQUENCY"
              ? "Analysis Step"
              : "Load / Boundary",
          value: lines[i + 1]?.trim() && !lines[i + 1]!.trim().startsWith("*") ? lines[i + 1]!.trim() : trimmed,
          line: i + 1,
        });
      }
      continue;
    }
    if (currentCard === "*NODE") nodeCount++;
    else if (currentCard === "*ELEMENT") elemCount++;
    else if ((currentCard === "*ELASTIC" || currentCard === "*DENSITY" || currentCard === "*PLASTIC") && currentMat) {
      materialRows.push({
        name: currentMat,
        property: currentCard.slice(1),
        value: trimmed,
        line: i + 1,
      });
    }
  }

  meshRows.unshift({
    entity: "*NODE",
    count: nodeCount,
    sample: `${nodeCount} finite element mesh nodes`,
    line: findLineNumber(lines, /^\*NODE/i),
  });

  return {
    domainGroup: "cae",
    domainLabel: "FEA Mesh, Material & Boundary Condition Inspector",
    kpis: [
      {
        label: "Mesh Nodes",
        value: nodeCount,
        sublabel: "*NODE coordinates",
        accent: "var(--fgColor-accent, var(--ms-brand))",
      },
      { label: "Mesh Elements", value: elemCount, sublabel: "*ELEMENT connectivity", accent: "#3fb950" },
      { label: "Materials", value: materialRows.length, sublabel: "Elastic, density & plastic", accent: "#a371f7" },
      { label: "BCs & Steps", value: bcSolverRows.length, sublabel: "Constraints, loads & steps", accent: "#d29922" },
    ],
    sections: [
      {
        title: "Finite Element Mesh Summary",
        columns: [
          { key: "entity", header: "Mesh Section", badge: true },
          { key: "count", header: "Count / Set", mono: true },
          { key: "sample", header: "Card Specification", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: meshRows,
      },
      {
        title: "Materials & Constitutive Properties",
        columns: [
          { key: "name", header: "Material", mono: true },
          { key: "property", header: "Property Card", badge: true },
          { key: "value", header: "Constants (E, ν, ρ)", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: materialRows,
      },
      {
        title: "Boundary Conditions, Loads & Solver Steps",
        columns: [
          { key: "name", header: "Keyword", mono: true },
          { key: "category", header: "Category", badge: true },
          { key: "value", header: "Data Line", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: bcSolverRows,
      },
    ],
  };
}

// ── 5b. AMPL Mathematical Optimization Inspector ─────────────────────────────

function extractAmplStatements(code: string): Array<{ text: string; line: number }> {
  const statements: Array<{ text: string; line: number }> = [];
  let buf = "";
  let stmtStartLine = 1;
  let currentLine = 1;
  let hasContent = false;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    const next = code[i + 1] ?? "";

    if (ch === "\n") {
      inLineComment = false;
      currentLine++;
      if (hasContent) buf += " ";
      continue;
    }
    if (inLineComment) continue;
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "#") {
        inLineComment = true;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }

    if (!inSingle && !inDouble && ch === ";") {
      const trimmed = buf.replace(/\s+/g, " ").trim();
      if (trimmed) {
        statements.push({ text: trimmed, line: stmtStartLine });
      }
      buf = "";
      hasContent = false;
      continue;
    }

    if (!hasContent && /\s/.test(ch)) {
      continue;
    }
    if (!hasContent) {
      stmtStartLine = currentLine;
      hasContent = true;
    }
    buf += ch;
  }

  const tail = buf.replace(/\s+/g, " ").trim();
  if (tail) {
    statements.push({ text: tail, line: stmtStartLine });
  }
  return statements;
}

function splitBalancedHeaderAndBody(rest: string): {
  name: string;
  indexing: string;
  body: string;
  hasColon: boolean;
} {
  let i = 0;
  while (i < rest.length && /\s/.test(rest[i]!)) i++;
  const nameMatch = /^([A-Za-z_]\w*)/.exec(rest.slice(i));
  const name = nameMatch ? nameMatch[1]! : "unnamed";
  if (nameMatch) i += nameMatch[0].length;
  while (i < rest.length && /\s/.test(rest[i]!)) i++;

  let indexing = "—";
  if (rest[i] === "{") {
    let depth = 0;
    const start = i;
    while (i < rest.length) {
      if (rest[i] === "{") depth++;
      else if (rest[i] === "}") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      i++;
    }
    indexing = rest.slice(start, i).trim();
    while (i < rest.length && /\s/.test(rest[i]!)) i++;
  }

  if (rest[i] === ":") {
    return { name, indexing, body: rest.slice(i + 1).trim(), hasColon: true };
  }
  return { name, indexing, body: rest.slice(i).trim(), hasColon: false };
}

function analyzeAmplOptimization(code: string, lines: string[]): DomainAnalysisResult {
  const statements = extractAmplStatements(code);
  const objectiveRows: Record<string, unknown>[] = [];
  const varRows: Record<string, unknown>[] = [];
  const constraintRows: Record<string, unknown>[] = [];
  const setParamRows: Record<string, unknown>[] = [];
  const directiveRows: Record<string, unknown>[] = [];

  let integerOrBinaryCount = 0;
  let hasNonlinear = false;

  for (const stmt of statements) {
    const s = stmt.text;

    const objMatch = /^(minimize|maximize)\b\s+([\s\S]+)$/i.exec(s);
    if (objMatch) {
      const sense = objMatch[1]!.toLowerCase();
      const { name, indexing, body } = splitBalancedHeaderAndBody(objMatch[2]!);
      if (/\b(?:sin|cos|tan|exp|log|sqrt|abs)\s*\(|\^|\*\*/i.test(body)) {
        hasNonlinear = true;
      }
      objectiveRows.push({
        name,
        sense,
        indexing,
        expression: body.slice(0, 110) || "—",
        line: stmt.line,
      });
      continue;
    }

    const stMatch = /^(?:subject\s+to|s\.t\.)\b\s+([\s\S]+)$/i.exec(s);
    if (stMatch) {
      const { name, indexing, body } = splitBalancedHeaderAndBody(stMatch[1]!);
      const operator = /<=.*<=/.test(body)
        ? "range (<=)"
        : body.includes("<=")
          ? "<="
          : body.includes(">=")
            ? ">="
            : body.includes("=")
              ? "="
              : "logical";
      if (/\b(?:sin|cos|tan|exp|log|sqrt|abs)\s*\(|\^|\*\*/i.test(body)) {
        hasNonlinear = true;
      }
      constraintRows.push({
        name,
        operator,
        indexing,
        expression: body.slice(0, 110) || "—",
        line: stmt.line,
      });
      continue;
    }

    const varMatch = /^var\b\s+([\s\S]+)$/i.exec(s);
    if (varMatch) {
      const { name, indexing, body } = splitBalancedHeaderAndBody(varMatch[1]!);
      const domain = /\bbinary\b/i.test(body)
        ? "binary"
        : /\binteger\b/i.test(body)
          ? "integer"
          : /\bsemiint\b/i.test(body)
            ? "semiint"
            : /\bsemicont\b/i.test(body)
              ? "semicont"
              : "continuous";
      if (domain !== "continuous") integerOrBinaryCount++;
      const attrs = body
        .replace(/\b(?:binary|integer|semicont|semiint)\b/gi, "")
        .replace(/^[,\s]+|[,\s]+$/g, "")
        .replace(/\s+/g, " ");
      varRows.push({
        name,
        domain,
        bounds: attrs || "free (-∞, +∞)",
        indexing,
        line: stmt.line,
      });
      continue;
    }

    const setMatch = /^set\b\s+([\s\S]+)$/i.exec(s);
    if (setMatch) {
      const { name, indexing, body } = splitBalancedHeaderAndBody(setMatch[1]!);
      setParamRows.push({
        name,
        kind: "set",
        typeOrDimen: /\bdimen\s+\d+/i.exec(body)?.[0] ?? (indexing !== "—" ? `indexed ${indexing}` : "1D set"),
        value: body || "—",
        line: stmt.line,
      });
      continue;
    }

    const paramMatch = /^param\b\s+([\s\S]+)$/i.exec(s);
    if (paramMatch) {
      const { name, indexing, body } = splitBalancedHeaderAndBody(paramMatch[1]!);
      const pType = /\bbinary\b/i.test(body)
        ? "binary"
        : /\binteger\b/i.test(body)
          ? "integer"
          : /\bsymbolic\b/i.test(body)
            ? "symbolic"
            : "numeric";
      setParamRows.push({
        name,
        kind: "param",
        typeOrDimen: indexing !== "—" ? `${pType} ${indexing}` : pType,
        value: body || "—",
        line: stmt.line,
      });
      continue;
    }

    const cmdMatch = /^(solve|display|let|fix|unfix|drop|restore|check|table|problem|option|data|model)\b/i.exec(s);
    if (cmdMatch) {
      directiveRows.push({
        kind: cmdMatch[1]!.toLowerCase(),
        expression: s.slice(0, 110),
        line: stmt.line,
      });
      continue;
    }

    // Labeled constraint without `s.t.` / `subject to`
    const labeled = splitBalancedHeaderAndBody(s);
    if (labeled.hasColon && labeled.body) {
      const operator = labeled.body.includes("<=")
        ? "<="
        : labeled.body.includes(">=")
          ? ">="
          : labeled.body.includes("=")
            ? "="
            : "constraint";
      constraintRows.push({
        name: labeled.name,
        operator,
        indexing: labeled.indexing,
        expression: labeled.body.slice(0, 110),
        line: stmt.line,
      });
    }
  }

  const problemClass = hasNonlinear
    ? integerOrBinaryCount > 0
      ? "MINLP"
      : "NLP"
    : integerOrBinaryCount > 0
      ? "MILP"
      : "LP";

  const primaryObj = objectiveRows[0];
  const objKpiValue =
    objectiveRows.length === 0
      ? "None"
      : objectiveRows.length === 1
        ? `${primaryObj!["sense"] === "maximize" ? "Max" : "Min"} ${primaryObj!["name"]}`
        : `${objectiveRows.length} objectives`;

  const sections: TableSection[] = [
    {
      title: "Objective Function(s)",
      columns: [
        { key: "name", header: "Objective", mono: true },
        { key: "sense", header: "Sense", badge: true },
        { key: "expression", header: "Expression", mono: true },
        { key: "indexing", header: "Indexing", mono: true },
        { key: "line", header: "Line", mono: true },
      ],
      rows: objectiveRows,
    },
    {
      title: "Decision Variables",
      columns: [
        { key: "name", header: "Variable", mono: true },
        { key: "domain", header: "Domain", badge: true },
        { key: "bounds", header: "Bounds & Attributes", mono: true },
        { key: "indexing", header: "Indexing", mono: true },
        { key: "line", header: "Line", mono: true },
      ],
      rows: varRows,
    },
    {
      title: "Constraints (subject to)",
      columns: [
        { key: "name", header: "Constraint", mono: true },
        { key: "operator", header: "Relation", badge: true },
        { key: "expression", header: "Expression", mono: true },
        { key: "indexing", header: "Indexing", mono: true },
        { key: "line", header: "Line", mono: true },
      ],
      rows: constraintRows,
    },
  ];

  if (setParamRows.length > 0) {
    sections.push({
      title: "Sets & Parameters",
      columns: [
        { key: "name", header: "Identifier", mono: true },
        { key: "kind", header: "Kind", badge: true },
        { key: "typeOrDimen", header: "Type / Indexing", mono: true },
        { key: "value", header: "Specification", mono: true },
        { key: "line", header: "Line", mono: true },
      ],
      rows: setParamRows,
    });
  }

  if (directiveRows.length > 0) {
    sections.push({
      title: "Solver & Script Directives",
      columns: [
        { key: "kind", header: "Directive", badge: true },
        { key: "expression", header: "Statement", mono: true },
        { key: "line", header: "Line", mono: true },
      ],
      rows: directiveRows,
    });
  }

  return {
    domainGroup: "general",
    domainLabel: "AMPL Optimization Problem Inspector",
    kpis: [
      {
        label: "Decision Variables",
        value: varRows.length,
        sublabel:
          integerOrBinaryCount > 0
            ? `${integerOrBinaryCount} integer/binary · ${varRows.length - integerOrBinaryCount} continuous`
            : `${varRows.length} continuous`,
        accent: "var(--fgColor-accent, var(--ms-brand))",
      },
      {
        label: "Objective",
        value: objKpiValue,
        sublabel: objectiveRows.length > 0 ? "Optimization target" : "Feasibility problem",
        accent: "#d29922",
      },
      {
        label: "Constraints",
        value: constraintRows.length,
        sublabel: "Algebraic & logical relations",
        accent: "#3fb950",
      },
      {
        label: "Problem Class",
        value: problemClass,
        sublabel:
          setParamRows.length > 0
            ? `${setParamRows.length} sets/params · ${lines.length} lines`
            : `${lines.length} source lines`,
        accent: "#a371f7",
      },
    ],
    sections,
  };
}

// ── 6. Modelica / ModelScript / General Polyglot Inspector ──────────────────

function analyzeGeneralModel(
  dialect: string,
  code: string,
  lines: string[],
  documentSymbols?: PolyglotDocumentSymbol[],
  activeClassName?: string,
): DomainAnalysisResult {
  const componentRows: Record<string, unknown>[] = [];
  const equationRows: Record<string, unknown>[] = [];
  const isModelicaFamily = ["modelica", "modelscript", "mo", "msx", ""].includes(dialect);
  const scan = isModelicaFamily ? scanModelicaStructure(code, activeClassName) : null;

  if (documentSymbols && documentSymbols.length > 0) {
    const flattenSymbols = (syms: PolyglotDocumentSymbol[]): PolyglotDocumentSymbol[] => {
      const res: PolyglotDocumentSymbol[] = [];
      for (const s of syms) {
        res.push(s);
        if (Array.isArray(s.children) && s.children.length > 0) {
          res.push(...flattenSymbols(s.children));
        }
      }
      return res;
    };
    const flat = flattenSymbols(documentSymbols);
    for (const sym of flat) {
      const line =
        sym.range?.start?.line !== undefined
          ? sym.range.start.line + 1
          : sym.location?.range?.start?.line !== undefined
            ? sym.location.range.start.line + 1
            : 1;
      const rawDetail = sym.detail || "";
      const variability = /parameter\b/i.test(rawDetail)
        ? "parameter"
        : /constant\b/i.test(rawDetail)
          ? "constant"
          : /discrete\b/i.test(rawDetail)
            ? "discrete"
            : /input\b/i.test(rawDetail)
              ? "input"
              : /output\b/i.test(rawDetail)
                ? "output"
                : sym.kind === 14
                  ? "constant"
                  : "component";
      const typeName =
        rawDetail.replace(/^(?:parameter|constant|discrete|input|output)\s+/i, "").trim() ||
        sym.containerName ||
        "Variable";
      if ((sym.kind === 5 || sym.kind === 1 || sym.kind === 2) && !rawDetail) {
        continue;
      }
      componentRows.push({
        name: sym.name,
        variability,
        typeName,
        valueOrMod: sym.value || "—",
        line,
      });
    }
  }

  if (componentRows.length === 0) {
    if (isModelicaFamily && scan) {
      for (const decl of scan.declarations) {
        const qualifier =
          decl.variability !== "continuous"
            ? decl.variability
            : decl.isStream
              ? "stream"
              : decl.isFlow
                ? "flow"
                : "component";
        const dimSuffix = decl.arrayDims.length > 0 ? `[${decl.arrayDims.join(",")}]` : "";
        componentRows.push({
          name: `${decl.name}${dimSuffix}`,
          variability: qualifier,
          typeName: decl.typeName,
          valueOrMod:
            decl.bindingExpr ?? (decl.modifiersText ? decl.modifiersText : decl.unit ? `unit="${decl.unit}"` : "—"),
          line: decl.line,
        });
      }
    } else {
      let currentSection = "";
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("<")) continue;
        const sectionMatch = /^\[([^\]]+)\]\s*(?:[;#].*)?$/.exec(trimmed);
        if (sectionMatch) {
          currentSection = sectionMatch[1]!.trim();
          componentRows.push({
            name: currentSection,
            variability: "section",
            typeName: "Section",
            valueOrMod: "—",
            line: i + 1,
          });
          continue;
        }
        const declMatch =
          /^(let|const|var|param|set)\s+([A-Za-z_][\w.]*)(?:\s*:\s*([A-Za-z_][\w.<>[\]]*))?(?:\s*:?=\s*([^;]+))?/.exec(
            trimmed,
          );
        if (declMatch) {
          componentRows.push({
            name: declMatch[2]!,
            variability: declMatch[1]!,
            typeName: declMatch[3] || currentSection || "Scalar",
            valueOrMod: declMatch[4]?.trim() || "—",
            line: i + 1,
          });
          continue;
        }
        const eqKv = /^([A-Za-z_][\w.-]*)\s*=\s*(.+?);?\s*$/.exec(trimmed);
        if (eqKv && !eqKv[2]!.startsWith("=")) {
          componentRows.push({
            name: eqKv[1]!,
            variability: "key",
            typeName: currentSection || "Entry",
            valueOrMod: eqKv[2]!.trim(),
            line: i + 1,
          });
          continue;
        }
        const colonKv = /^"?([A-Za-z_][\w.-]*)"?\s*:\s+(.+?)\s*,?\s*$/.exec(trimmed);
        if (colonKv) {
          componentRows.push({
            name: colonKv[1]!,
            variability: "key",
            typeName: currentSection || "Entry",
            valueOrMod: colonKv[2]!.trim(),
            line: i + 1,
          });
        }
      }
    }
  }

  if (isModelicaFamily && scan) {
    for (const eq of scan.equations) {
      const kind = eq.isAlgorithm ? "Algorithm" : eq.kind;
      equationRows.push({
        kind,
        expression: eq.text.slice(0, 96),
        line: eq.line,
      });
    }
    for (const eq of scan.initialEquations) {
      equationRows.push({
        kind: "Initial",
        expression: eq.text.slice(0, 96),
        line: eq.line,
      });
    }
  }

  const kpis: KpiCard[] = [
    {
      label: isModelicaFamily ? "Components / Vars" : "Declared Entities",
      value: componentRows.length,
      sublabel: isModelicaFamily ? "Parameters, states & blocks" : "Symbols, sections & entries",
      accent: "var(--fgColor-accent, var(--ms-brand))",
    },
  ];
  if (isModelicaFamily) {
    kpis.push({
      label: "Equations / Links",
      value: equationRows.length,
      sublabel: "DAE relations & connections",
      accent: "#3fb950",
    });
  }
  kpis.push({ label: "Source Lines", value: lines.length, sublabel: "Active document", accent: "#a371f7" });

  const sections: TableSection[] = [
    {
      title: isModelicaFamily
        ? "Declared Parameters, Variables & Sub-Components"
        : "Declared Entities, Sections & Key-Value Pairs",
      columns: [
        { key: "name", header: "Identifier", mono: true },
        { key: "variability", header: "Qualifier", badge: true },
        { key: "typeName", header: "Type / Class", mono: true },
        { key: "valueOrMod", header: "Binding / Modification", mono: true },
        { key: "line", header: "Line", mono: true },
      ],
      rows: componentRows,
    },
  ];
  if (isModelicaFamily) {
    sections.push({
      title: "Equations, Connections & Directives",
      columns: [
        { key: "kind", header: "Kind", badge: true },
        { key: "expression", header: "Statement / Equation", mono: true },
        { key: "line", header: "Line", mono: true },
      ],
      rows: equationRows,
    });
  }

  return {
    domainGroup: "general",
    domainLabel: isModelicaFamily
      ? `${dialect.toUpperCase()} Model Structure & Equation Inspector`
      : `${dialect ? dialect.toUpperCase() : "DOCUMENT"} Structure Inspector`,
    kpis,
    sections,
  };
}

function analyzePlcopenAndAutomation(dialect: string, code: string, lines: string[]): DomainAnalysisResult {
  const varRows: Record<string, unknown>[] = [];
  const logicRows: Record<string, unknown>[] = [];
  let pouCount = 0;
  let inputCount = 0;
  let outputCount = 0;
  let currentVarSection = "LOCAL";
  let taskInterval = "T#1ms";

  const isXmlDoc = code.trimStart().startsWith("<");
  if (isXmlDoc) {
    const doc = parseXmlSync(code);
    const walkPlcXml = (el: XmlElement, section: string) => {
      const interval = getXmlAttr(el, "interval");
      if (interval) taskInterval = interval;

      const lower = el.name.toLowerCase();
      let nextSection = section;
      if (lower === "inputvars") nextSection = "INPUT";
      else if (lower === "outputvars") nextSection = "OUTPUT";
      else if (lower === "inoutvars") nextSection = "IN_OUT";
      else if (lower === "localvars") nextSection = "LOCAL";
      else if (lower === "pou") {
        const pouName = getXmlAttr(el, "name");
        const pouType = getXmlAttr(el, "pouType");
        if (pouName && pouType) {
          pouCount++;
          const line = offsetToLine(code, el.start);
          varRows.push({
            id: `pou-${line}-${pouCount}`,
            name: pouName,
            direction: "POU",
            dataType: pouType.toUpperCase(),
            line,
          });
        }
      } else if (lower === "variable") {
        const vName = getXmlAttr(el, "name");
        if (vName) {
          const typeEl = el.children.find((c) => c.name.toLowerCase() === "type");
          const derivedEl = findFirstXmlDescendant(typeEl ?? el, "derived");
          const primitiveTag = typeEl?.children.find((c) => c.name.toLowerCase() !== "derived")?.name;
          const vType = (getXmlAttr(derivedEl, "name") || primitiveTag || "BOOL").toUpperCase();
          if (section === "INPUT") inputCount++;
          else if (section === "OUTPUT") outputCount++;
          const line = offsetToLine(code, el.start);
          varRows.push({
            id: `var-${line}-${varRows.length}`,
            name: vName,
            direction: section,
            dataType: vType,
            line,
          });
        }
      }

      for (const child of el.children) {
        walkPlcXml(child, nextSection);
      }
    };
    if (doc.root) walkPlcXml(doc.root, "LOCAL");
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("<!--") || trimmed.startsWith("(*") || trimmed.startsWith("//")) continue;

    if (!isXmlDoc) {
      // ST section headers
      if (/^VAR_INPUT\b/i.test(trimmed)) {
        currentVarSection = "INPUT";
        continue;
      }
      if (/^VAR_OUTPUT\b/i.test(trimmed)) {
        currentVarSection = "OUTPUT";
        continue;
      }
      if (/^VAR_IN_OUT\b/i.test(trimmed)) {
        currentVarSection = "IN_OUT";
        continue;
      }
      if (/^VAR\b/i.test(trimmed)) {
        currentVarSection = "LOCAL";
        continue;
      }

      // ST POU header (PROGRAM/FUNCTION_BLOCK/FUNCTION)
      const stPouM = /^(PROGRAM|FUNCTION_BLOCK|FUNCTION)\s+([A-Za-z_]\w*)/i.exec(trimmed);
      if (stPouM) {
        pouCount++;
        varRows.push({
          id: `pou-${i}`,
          name: stPouM[2]!,
          direction: "POU",
          dataType: stPouM[1]!.toUpperCase(),
          line: i + 1,
        });
        continue;
      }

      // ST variable declaration: name : TYPE := init;
      const stVarM = /^([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)(?:\s*:=\s*([^;]+))?\s*;/.exec(trimmed);
      if (stVarM) {
        const vName = stVarM[1]!;
        const vType = stVarM[2]!.toUpperCase();
        if (currentVarSection === "INPUT") inputCount++;
        else if (currentVarSection === "OUTPUT") outputCount++;
        varRows.push({
          id: `stvar-${i}`,
          name: vName,
          direction: currentVarSection,
          dataType: vType,
          line: i + 1,
        });
        continue;
      }
    }

    // ST control statements (inside XML or plain ST)
    const unescaped = trimmed
      .replace(/<\/?xhtml:[^>]+>/gi, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .trim();
    if (!unescaped || unescaped.startsWith("<")) continue;

    if (/^(IF|ELSIF)\b/i.test(unescaped)) {
      logicRows.push({
        id: `branch-${i}`,
        kind: unescaped.toUpperCase().startsWith("ELSIF") ? "ELSIF" : "IF-GUARD",
        target: "Branch Condition",
        expression: unescaped.slice(0, 72),
        line: i + 1,
      });
    } else if (unescaped.includes(":=")) {
      const parts = unescaped.split(":=");
      const lhs = parts[0]!.trim();
      const rhs = parts.slice(1).join(":=").replace(/;\s*$/, "").trim();
      logicRows.push({
        id: `assign-${i}`,
        kind: "ASSIGN",
        target: lhs,
        expression: rhs.slice(0, 72),
        line: i + 1,
      });
    }
  }

  return {
    domainGroup: "control-automation",
    domainLabel:
      dialect === "plcopen"
        ? "IEC 61131-3 / PLCopen TC6 Safety & Control Inspector"
        : `${dialect.toUpperCase()} Automation Inspector`,
    kpis: [
      { label: "POUs", value: Math.max(1, pouCount), accent: "#eab308" },
      { label: "Inputs / Outputs", value: `${inputCount} IN / ${outputCount} OUT`, accent: "#3fb950" },
      { label: "Logic Statements", value: logicRows.length, accent: "var(--fgColor-accent, var(--ms-brand))" },
      { label: "Scan Cycle", value: taskInterval, accent: "#bc8cff" },
    ],
    sections: [
      {
        title: "POUs & Interface Variables (VAR_INPUT / VAR_OUTPUT / VAR)",
        columns: [
          { key: "name", header: "Symbol", mono: true },
          { key: "direction", header: "Section", badge: true },
          { key: "dataType", header: "IEC Type", badge: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: varRows,
      },
      {
        title: "Structured Text (ST) & FBD Synthesis Networks",
        columns: [
          { key: "kind", header: "Network Kind", badge: true },
          { key: "target", header: "Target / Guard", mono: true },
          { key: "expression", header: "IEC 61131-3 Expression", mono: true },
          { key: "line", header: "Line", mono: true },
        ],
        rows: logicRows,
      },
    ],
  };
}

const KNOWN_INSPECTOR_DIALECTS = new Set([
  "modelica",
  "modelscript",
  "mo",
  "msx",
  "psse",
  "opendss",
  "pscad",
  "powerfactory",
  "spice",
  "verilog-a",
  "touchstone",
  "ibis",
  "ocpp",
  "cpo",
  "openadr",
  "oadr",
  "gensys",
  "simpack",
  "adams",
  "urdf",
  "sima",
  "jsbsim",
  "opendrive",
  "openscenario",
  "gtfs",
  "olga",
  "lps",
  "gtsuite",
  "easy5",
  "rocets",
  "relap5",
  "aspen",
  "epanet",
  "swmm",
  "hec-ras",
  "hecras",
  "ras",
  "tough",
  "modflow",
  "landgem",
  "biogas",
  "lfg",
  "eclipse",
  "energyplus",
  "fea",
  "cfd",
  "step",
  "scad",
  "qif",
  "sysml2",
  "reqif",
  "reqifz",
  "oscal",
  "owl2",
  "sbml",
  "cantera",
  "smiles",
  "antimony",
  "bngl",
  "plcopen",
  "automationml",
  "aml",
]);

const EMPTY_LINES: string[] = [];

const EMPTY_ANALYSIS: DomainAnalysisResult = {
  domainGroup: "general",
  domainLabel: "Model Inspector",
  kpis: [],
  sections: [],
};

export function computeInspectorSubTabs(
  dialect: string,
  code: string,
  hasBltData: boolean,
): Array<{ id: string; label: string }> {
  const d = dialect.trim().toLowerCase();
  const allowContentSniff = !KNOWN_INSPECTOR_DIALECTS.has(d);
  const isAcausalDae = ["modelica", "modelscript", "mo", "msx"].includes(d);

  const tabs: Array<{ id: string; label: string }> = [];

  if (isAcausalDae && hasBltData) {
    tabs.push({ id: "blt", label: "BLT Causal Architecture" });
  }

  if (
    isAcausalDae &&
    (/\bder\s*\(/.test(code) ||
      /\bconnect\s*\(/.test(code) ||
      /\bunit\s*=/.test(code) ||
      /\binitial\s+equation\b/.test(code))
  ) {
    tabs.push({ id: "dae_physics", label: "Pantelides & Kirchhoff" });
  }

  if (isAcausalDae) {
    tabs.push({ id: "properties", label: "Component Properties" });
  }

  if (
    [
      "psse",
      "opendss",
      "pscad",
      "powerfactory",
      "spice",
      "verilog-a",
      "touchstone",
      "ibis",
      "ocpp",
      "cpo",
      "openadr",
      "oadr",
    ].includes(d) ||
    (allowContentSniff && (code.includes("BUS DATA") || code.includes("BRANCH DATA")))
  ) {
    tabs.push({ id: "power_grid", label: "Power Grid & Y-Bus" });
  }

  if (
    ["gensys", "simpack", "adams", "urdf", "sima", "jsbsim", "opendrive", "openscenario"].includes(d) ||
    (allowContentSniff && (code.includes("<robot") || code.includes("<joint") || code.includes("PART/")))
  ) {
    tabs.push({ id: "multibody", label: "Multibody & Mobility" });
  }

  if (
    [
      "olga",
      "lps",
      "gtsuite",
      "easy5",
      "rocets",
      "relap5",
      "aspen",
      "epanet",
      "swmm",
      "hec-ras",
      "hecras",
      "ras",
      "tough",
      "modflow",
      "landgem",
      "biogas",
      "lfg",
      "eclipse",
      "energyplus",
    ].includes(d) ||
    (allowContentSniff && (code.includes("[PIPES]") || code.includes("HYDRAULIC")))
  ) {
    tabs.push({ id: "thermo_fluid", label: "Hydraulics & HGL" });
  }

  if (
    ["fea", "cfd", "step", "scad", "qif"].includes(d) ||
    (allowContentSniff &&
      (code.trimStart().startsWith("ISO-10303-21;") || code.includes("*ELEMENT") || code.includes("MARKER_")))
  ) {
    tabs.push({ id: "cae", label: "CAD B-Rep & FEA" });
  }

  if (
    ["sysml2", "reqif", "oscal", "owl2"].includes(d) ||
    (allowContentSniff && (code.includes("<REQ-IF") || code.includes("requirement def") || code.includes("owl:")))
  ) {
    tabs.push({ id: "requirements", label: "Requirements & DL" });
  }

  if (
    ["sbml", "cantera", "smiles", "antimony", "bngl"].includes(d) ||
    (allowContentSniff && (code.includes("<sbml") || code.includes("<listOfReactions")))
  ) {
    tabs.push({ id: "biochem", label: "Stoichiometry & Pathways" });
  }

  if (
    ["plcopen", "automationml", "aml"].includes(d) ||
    (allowContentSniff && (code.includes("PROGRAM ") || code.includes("INITIAL_STEP")))
  ) {
    tabs.push({ id: "automation", label: "SFC State Machine & WCET" });
  }

  if (
    ["hec-ras", "hecras", "ras"].includes(d) ||
    (allowContentSniff && (code.includes("Type RM") || code.includes("Node RM") || code.includes("Cross Section")))
  ) {
    tabs.push({ id: "hec_ras_hydraulics", label: "River Basin & WSP" });
  }

  if (
    d === "gtfs" ||
    (allowContentSniff && (code.includes("stop_times") || code.includes("trip_id") || code.includes("agency_id")))
  ) {
    tabs.push({ id: "transit_cockpit", label: "Transit Cockpit & Marey" });
  }

  tabs.push({ id: "entities", label: "Declared Entities & Parameters" });
  return tabs;
}

export const PolyglotDomainPanel: React.FC<PolyglotDomainPanelProps> = (props) => {
  const isVisible = props.isVisible !== false;
  const normalizedDialect = (props.dialect || "").toLowerCase();
  const [debouncedCode, setDebouncedCode] = useState(props.code);

  useEffect(() => {
    if (!isVisible) return;
    if (props.code === debouncedCode) return;
    const timer = setTimeout(() => {
      setDebouncedCode(props.code);
    }, 300);
    return () => clearTimeout(timer);
  }, [props.code, isVisible, debouncedCode]);

  // Sync immediately when panel becomes visible, dialect switches, or active file changes
  useEffect(() => {
    if (isVisible) {
      setDebouncedCode(props.code);
    }
  }, [isVisible, normalizedDialect, props.documentUri, props.activeFileName]);

  const editorHost = useEditorHost();
  const dslHost = useMemo(
    () => ({
      onCodeChange: props.onCodeChange,
      onRevealLine: props.onRevealLine,
      onUpdateProjectFile: props.onUpdateProjectFile,
      exportFile: triggerBrowserFileDownload,
      isFeatureEnabled: editorHost.isFeatureEnabled,
      requestLsp: async <R = unknown,>(method: string, params?: unknown): Promise<R> => {
        const conn = getLsp() ?? (await startLsp(normalizedDialect));
        return conn.sendRequest<R>(method, params);
      },
    }),
    [props.onCodeChange, props.onRevealLine, props.onUpdateProjectFile, editorHost.isFeatureEnabled, normalizedDialect],
  );

  const sysmlLines = useMemo(() => debouncedCode.split("\n"), [debouncedCode]);
  const isSysmlDialect = normalizedDialect === "sysml2" || normalizedDialect === "sysml";
  const effectiveDslHost = useMemo(
    () =>
      isSysmlDialect
        ? {
            ...dslHost,
            renderVariantsPanel: () => (
              <RequirementsOntologyInspector
                code={debouncedCode}
                lines={sysmlLines}
                colorMode={props.colorMode}
                projectFiles={props.projectFiles}
                defaultSubView="seasonal"
                variantsOnly
                onRevealLine={props.onRevealLine}
              />
            ),
          }
        : dslHost,
    [isSysmlDialect, dslHost, debouncedCode, sysmlLines, props.colorMode, props.projectFiles, props.onRevealLine],
  );

  if (!isVisible) {
    return null;
  }

  const isModelicaFamilyDialect = ["modelica", "modelscript", "mo", "msx"].includes(normalizedDialect);

  if (!isModelicaFamilyDialect && hasEditorLanguagePanel(normalizedDialect)) {
    return (
      <DslLanguagePanelMount
        registry="editor"
        lookupKey={normalizedDialect}
        code={debouncedCode}
        dialect={normalizedDialect}
        colorMode={props.colorMode}
        mode="inspector"
        documentUri={props.documentUri}
        projectFiles={props.projectFiles}
        host={effectiveDslHost}
      />
    );
  }

  return <LegacyPolyglotDomainPanel {...props} code={debouncedCode} />;
};

const LegacyPolyglotDomainPanel: React.FC<PolyglotDomainPanelProps> = ({
  dialect,
  code,
  colorMode,
  isVisible = true,
  documentUri,
  activeClassName,
  documentSymbols,
  projectFiles,
  activeFileName,
  onUpdateProjectFile,
  onRevealLine,
  onCodeChange,
}) => {
  const [filterText, setFilterText] = useState("");
  const [bltSourceMode, setBltSourceMode] = useState<"flattened" | "source">("flattened");
  const [flattenedCode, setFlattenedCode] = useState<string | null>(null);
  const [lspBltAnalysis, setLspBltAnalysis] = useState<BltModelAnalysis | null>(null);
  const [isFlattening, setIsFlattening] = useState(false);
  const [flattenError, setFlattenError] = useState<string | null>(null);
  const [asyncSymbols, setAsyncSymbols] = useState<PolyglotDocumentSymbol[] | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyReport, setVerifyReport] = useState<PolyglotVerifyReport | null>(null);
  const [entitiesRowLimit, setEntitiesRowLimit] = useState(100);

  const runPolyglotVerify = async () => {
    setVerifyBusy(true);
    try {
      const bridge = await import("../util/lsp-bridge");
      const res = await bridge.verifyAllInLsp<PolyglotVerifyReport>({ uri: documentUri, all: true });
      setVerifyReport(res ?? null);
    } catch (err: unknown) {
      setVerifyReport({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setVerifyBusy(false);
    }
  };

  const applyThreadQuickFix = () => {
    const edits: Array<{ uri?: string; startOffset?: number; endOffset?: number; newText: string }> = Array.isArray(
      verifyReport?.polyglotDigitalThread?.suggestedEdits,
    )
      ? verifyReport.polyglotDigitalThread.suggestedEdits
      : [];
    const matching = edits
      .filter((e) => (!e.uri || e.uri === documentUri) && e.startOffset !== undefined && e.endOffset !== undefined)
      .sort((a, b) => b.startOffset! - a.startOffset!);
    if (matching.length > 0 && onCodeChange) {
      let next = code;
      for (const e of matching) {
        next = next.slice(0, e.startOffset!) + e.newText + next.slice(e.endOffset!);
      }
      onCodeChange(next);
      void runPolyglotVerify();
    }
  };

  const editorHost = useEditorHost();
  const isDark = colorMode === "dark";
  const d = dialect.toLowerCase();
  const isReqIf = d === "reqif" || d === "reqifz" || (isVisible && code.includes("<REQ-IF"));

  const isModelicaFamily = ["modelica", "modelscript", "mo", "msx"].includes(d);
  const isAcausalDae = isModelicaFamily;

  // Clear cross-file stale DAE/BLT/verification state immediately when switching files or dialects
  useEffect(() => {
    setFlattenedCode(null);
    setLspBltAnalysis(null);
    setAsyncSymbols(null);
    setVerifyReport(null);
    setFlattenError(null);
    setFilterText("");
    setEntitiesRowLimit(100);
    setIsFlattening(false);
  }, [documentUri, d]);

  useEffect(() => {
    if (!isVisible || !documentUri || typeof window === "undefined") {
      return;
    }

    let cancelled = false;
    const runFetch = async () => {
      try {
        const bridge = await import("../util/lsp-bridge.js");
        if (cancelled) return;

        if (!documentSymbols) {
          bridge
            .getDocumentSymbols(documentUri)
            .then((syms) => {
              if (!cancelled && Array.isArray(syms)) {
                setAsyncSymbols(syms);
              }
            })
            .catch(() => {
              // Ignore symbol fetch error; local scanner covers symbols cleanly
            });
        }

        if (isModelicaFamily) {
          const targetClass = activeClassName || bridge.extractPrimaryModelicaClassName(code);
          if (!targetClass) {
            if (!cancelled) {
              setFlattenedCode(null);
              setLspBltAnalysis(null);
              setFlattenError(null);
              setIsFlattening(false);
            }
            return;
          }
          setIsFlattening(true);
          setFlattenError(null);
          let flatText: string | null = null;
          let flattenErrMsg: string | null = null;
          try {
            const res = await bridge.flatten(targetClass, documentUri);
            flatText = res?.text && res.text.trim().length > 0 ? res.text : null;
          } catch (err: unknown) {
            flattenErrMsg = err instanceof Error ? err.message : String(err);
          }
          let nextLspBlt: BltModelAnalysis | null = null;
          if (!flatText) {
            try {
              const bltRes = await bridge.analyzeBltInEditor(documentUri, targetClass);
              if (bltRes) {
                nextLspBlt = buildBltAnalysisFromLsp(
                  {
                    className:
                      typeof bltRes.className === "string" && bltRes.className.trim()
                        ? bltRes.className.trim()
                        : targetClass,
                    variables: bltRes.variables,
                    equations: bltRes.equations,
                    blocks: bltRes.blocks,
                    states: bltRes.states,
                  },
                  indexLocalSymbolLines(code),
                );
              }
              const eqs = Array.isArray(bltRes?.equations)
                ? bltRes.equations.map((e) => (typeof e === "string" ? e.trim() : "")).filter(Boolean)
                : [];
              const vars = Array.isArray(bltRes?.variables)
                ? bltRes.variables.map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean)
                : [];
              if (eqs.length > 0) {
                const classLabel =
                  typeof bltRes?.className === "string" && bltRes.className.trim()
                    ? bltRes.className.trim()
                    : targetClass;
                const varDecls = vars.map((v) => `  Real ${v.replace(/;\s*$/, "")};`).join("\n");
                const eqDecls = eqs.map((eq) => `  ${eq.replace(/;\s*$/, "")};`).join("\n");
                flatText = varDecls
                  ? `model ${classLabel}\n${varDecls}\nequation\n${eqDecls}\nend ${classLabel};`
                  : `model ${classLabel}\nequation\n${eqDecls}\nend ${classLabel};`;
              }
            } catch (err: unknown) {
              if (!flattenErrMsg) {
                flattenErrMsg = err instanceof Error ? err.message : String(err);
              }
            }
          }
          if (!cancelled) {
            setFlattenedCode(flatText);
            setLspBltAnalysis(nextLspBlt);
            setFlattenError(!flatText && !nextLspBlt ? flattenErrMsg : null);
            setIsFlattening(false);
          }
        } else {
          setFlattenedCode(null);
          setLspBltAnalysis(null);
          setFlattenError(null);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setFlattenedCode(null);
          setLspBltAnalysis(null);
          setFlattenError(err instanceof Error ? err.message : String(err));
          setIsFlattening(false);
        }
      }
    };
    void runFetch();

    return () => {
      cancelled = true;
    };
  }, [isVisible, documentUri, isModelicaFamily, activeClassName, code, documentSymbols]);

  const lines = useMemo(() => {
    if (!isVisible) return EMPTY_LINES;
    return code.split(/\r?\n/);
  }, [code, isVisible]);

  const hasPotentialBlt = Boolean(
    isAcausalDae &&
    (isFlattening || Boolean(flattenedCode) || Boolean(lspBltAnalysis) || /\b(equation|connect|der)\b/.test(code)),
  );

  const availableSubTabs = useMemo(() => {
    if (!isVisible) return [{ id: "entities", label: "Declared Entities & Parameters" }];
    return computeInspectorSubTabs(d, code, hasPotentialBlt);
  }, [d, isVisible, hasPotentialBlt, code]);

  const defaultSubTab =
    isAcausalDae && hasPotentialBlt
      ? "blt"
      : ["hec-ras", "hecras", "ras"].includes(d)
        ? "hec_ras_hydraulics"
        : d === "gtfs"
          ? "transit_cockpit"
          : "entities";
  const [activeSubTab, setActiveSubTab] = useState<string>(defaultSubTab);
  useEffect(() => {
    setActiveSubTab(defaultSubTab);
  }, [d]);
  const effectiveSubTab = availableSubTabs.some((t) => t.id === activeSubTab)
    ? activeSubTab
    : availableSubTabs.some((t) => t.id === defaultSubTab)
      ? defaultSubTab
      : availableSubTabs[0]?.id || "entities";

  const isBltSubTabActive = isVisible && isAcausalDae && effectiveSubTab === "blt";

  const localLineMap = useMemo(() => {
    if (!isBltSubTabActive) return undefined;
    return indexLocalSymbolLines(code);
  }, [code, isBltSubTabActive]);

  const sourceBltAnalysis = useMemo(() => {
    if (!isBltSubTabActive) return null;
    return analyzeModelBlt(code, lines, activeClassName, {
      sourceKind: "source",
    });
  }, [code, lines, isBltSubTabActive, activeClassName]);

  const flattenedBltAnalysis = useMemo(() => {
    if (!isBltSubTabActive || !flattenedCode) return null;
    const flatLines = flattenedCode.split(/\r?\n/);
    return analyzeModelBlt(flattenedCode, flatLines, activeClassName, {
      ...(localLineMap ? { localLineMap } : {}),
      sourceKind: "flattened",
    });
  }, [flattenedCode, localLineMap, isBltSubTabActive, activeClassName]);

  const effectiveFlattenedBlt = lspBltAnalysis ?? flattenedBltAnalysis;

  const hasFlattenedDae = Boolean(
    effectiveFlattenedBlt && (effectiveFlattenedBlt.equations.length > 0 || effectiveFlattenedBlt.variables.length > 0),
  );
  const effectiveSourceMode: "flattened" | "source" =
    bltSourceMode === "flattened" && hasFlattenedDae ? "flattened" : "source";
  const bltAnalysis = effectiveSourceMode === "flattened" ? effectiveFlattenedBlt : sourceBltAnalysis;

  const effectiveSymbols = documentSymbols ?? asyncSymbols ?? undefined;

  const analysis = useMemo<DomainAnalysisResult>(() => {
    if (!isVisible || effectiveSubTab !== "entities") {
      return {
        ...EMPTY_ANALYSIS,
        domainLabel: isModelicaFamily ? "Modelica / DAE Inspector" : `${d.toUpperCase() || "Model"} Inspector`,
      };
    }

    if (d === "plcopen" || d === "automationml" || d === "aml") {
      return analyzePlcopenAndAutomation(d, code, lines);
    }
    if (d === "sysml2" || d === "reqif" || code.includes("<REQ-IF")) {
      return analyzeRequirementsAndSysml(d, code, lines);
    }
    if (["gensys", "simpack", "adams", "urdf", "sima"].includes(d)) {
      return analyzeMultibody(d, code, lines);
    }
    if (
      [
        "psse",
        "opendss",
        "pscad",
        "powerfactory",
        "spice",
        "verilog-a",
        "touchstone",
        "ibis",
        "ocpp",
        "cpo",
        "openadr",
        "oadr",
      ].includes(d)
    ) {
      return analyzePowerAndCircuits(d, code, lines);
    }
    if (
      [
        "olga",
        "lps",
        "gtsuite",
        "easy5",
        "rocets",
        "relap5",
        "aspen",
        "epanet",
        "swmm",
        "hec-ras",
        "hecras",
        "ras",
        "tough",
        "modflow",
        "landgem",
        "biogas",
        "lfg",
        "eclipse",
        "energyplus",
      ].includes(d)
    ) {
      return analyzeThermoFluid(d, code, lines);
    }
    if (["fea", "cfd", "step", "scad"].includes(d) || code.trimStart().startsWith("ISO-10303-21;")) {
      return analyzeCae(d, code, lines);
    }
    if (d === "ampl") {
      return analyzeAmplOptimization(code, lines);
    }
    return analyzeGeneralModel(d, code, lines, effectiveSymbols, activeClassName);
  }, [d, code, lines, effectiveSymbols, activeClassName, isVisible, effectiveSubTab, isModelicaFamily]);

  if (!isVisible) {
    return null;
  }

  if (isReqIf && editorHost.renderReqifViewer) {
    return (
      <div style={{ width: "100%", height: "100%", overflow: "hidden", display: "flex", flexDirection: "column" }}>
        {editorHost.renderReqifViewer({ viewConfig: { code }, isFullScreen: true, onCodeChange, onRevealLine })}
      </div>
    );
  }

  if (d === "csv" || d === "tsv" || d === "pdb" || d === "mmcif" || d === "cif" || d === "las") {
    const isTsvUri = Boolean(documentUri?.toLowerCase().endsWith(".tsv"));
    const resolvedFormat = d === "tsv" || isTsvUri ? "tsv" : d;
    const isEditableCsv = d === "csv" || d === "tsv";
    return (
      <div style={{ width: "100%", height: "100%", overflow: "hidden", display: "flex", flexDirection: "column" }}>
        <React.Suspense fallback={null}>
          <CsvViewer
            viewConfig={{
              code,
              format: resolvedFormat,
              initialMode: "table",
              title:
                documentUri?.split("/").pop() ||
                (isEditableCsv ? "dataset.csv" : d === "las" ? "well_log.las" : "structure.pdb"),
            }}
            dialect={d}
            editable={isEditableCsv}
            isFullScreen
            onCodeChange={isEditableCsv ? onCodeChange : undefined}
            onRevealLine={onRevealLine}
          />
        </React.Suspense>
      </div>
    );
  }

  const borderCol = "var(--color-border-default, var(--ms-border, rgba(148, 163, 184, 0.18)))";
  const cardBg = "var(--bgColor-muted, var(--ms-bg-elv))";
  const textPrimary = "var(--ms-text-1, var(--color-fg-default))";
  const textMuted = "var(--ms-text-2, var(--color-fg-muted))";

  const normalizedFilter = filterText.trim().toLowerCase();

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        overflowY: "auto",
        padding: "12px 16px 20px 16px",
        gap: 12,
        backgroundColor: "var(--ms-bg, var(--color-canvas-default, transparent))",
        color: textPrimary,
        fontSize: 14,
      }}
    >
      {/* Header & Search */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingBottom: 8,
          borderBottom: `1px solid ${borderCol}`,
        }}
      >
        <div>
          <div style={{ fontSize: 15, fontWeight: 700 }}>{analysis.domainLabel}</div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          {d !== "ampl" && Boolean(projectFiles && Object.keys(projectFiles).length >= 2) && (
            <button
              type="button"
              onClick={() => void runPolyglotVerify()}
              disabled={verifyBusy}
              style={{
                padding: "5px 10px",
                borderRadius: 6,
                border: `1px solid ${borderCol}`,
                backgroundColor: cardBg,
                color: textPrimary,
                fontSize: 13,
                fontWeight: 600,
                cursor: verifyBusy ? "wait" : "pointer",
              }}
            >
              {verifyBusy ? "Verifying…" : "Verify Digital Thread"}
            </button>
          )}

          {availableSubTabs.length > 1 && (
            <InspectorTabs
              ariaLabel="Polyglot domain views"
              value={effectiveSubTab}
              onChange={(id) => setActiveSubTab(id)}
              tabs={availableSubTabs}
            />
          )}

          {effectiveSubTab === "entities" && (
            <input
              type="search"
              placeholder="Filter entities, IDs, or parameters…"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              style={{
                padding: "5px 10px",
                borderRadius: 6,
                border: `1px solid ${borderCol}`,
                backgroundColor: cardBg,
                color: textPrimary,
                fontSize: 13,
                minWidth: 210,
              }}
            />
          )}
        </div>
      </div>

      {verifyReport && (
        <div
          style={{
            padding: "10px 14px",
            borderRadius: 8,
            border: `1px solid ${verifyReport.error || verifyReport.polyglotDigitalThread?.isSat === false || verifyReport.summary?.overallPassed === false ? "rgba(239,68,68,0.45)" : "rgba(34,197,94,0.45)"}`,
            backgroundColor:
              verifyReport.error ||
              verifyReport.polyglotDigitalThread?.isSat === false ||
              verifyReport.summary?.overallPassed === false
                ? "rgba(239,68,68,0.08)"
                : "rgba(34,197,94,0.08)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 12,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
          >
            <strong>
              {verifyReport.error
                ? `Verification Error: ${verifyReport.error}`
                : verifyReport.polyglotDigitalThread
                  ? `Digital Thread: ${verifyReport.polyglotDigitalThread.status} — ${verifyReport.polyglotDigitalThread.summaryText}`
                  : `Verification: ${verifyReport.summary?.overallPassed ? "PASSED" : "FAILED"} (${verifyReport.summary?.passedStages ?? 0}/${Math.max(0, (verifyReport.summary?.totalStages ?? 0) - (verifyReport.summary?.skippedStages ?? 0))} active stages)`}
            </strong>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              {Array.isArray(verifyReport.polyglotDigitalThread?.suggestedEdits) &&
                verifyReport.polyglotDigitalThread.suggestedEdits.length > 0 &&
                onCodeChange && (
                  <button
                    type="button"
                    onClick={applyThreadQuickFix}
                    style={{
                      padding: "3px 8px",
                      borderRadius: 5,
                      border: "1px solid var(--fgColor-accent, var(--ms-brand))",
                      backgroundColor: "transparent",
                      color: textPrimary,
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Apply QuickFix ({verifyReport.polyglotDigitalThread.suggestedEdits.length})
                  </button>
                )}
              <button
                type="button"
                onClick={() => setVerifyReport(null)}
                style={{ background: "none", border: "none", color: textMuted, cursor: "pointer", fontSize: 12 }}
              >
                Dismiss
              </button>
            </div>
          </div>
          {Array.isArray(verifyReport.polyglotDigitalThread?.conflicts) &&
            verifyReport.polyglotDigitalThread.conflicts.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {verifyReport.polyglotDigitalThread.conflicts.map((c, idx: number) => (
                  <li key={idx}>
                    <strong>[{c.theoryName}]</strong> {c.explanation}
                  </li>
                ))}
              </ul>
            )}
        </div>
      )}

      {flattenError && isAcausalDae && (
        <div
          role="status"
          style={{
            padding: "8px 12px",
            borderRadius: 6,
            border: "1px solid var(--ms-status-warn-border, rgba(217,119,6,0.35))",
            backgroundColor: "var(--ms-status-warn-bg, rgba(217,119,6,0.08))",
            color: "var(--ms-status-warn-fg, inherit)",
            fontSize: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
          }}
        >
          <span>DAE flatten fallback active (showing source-level equations): {flattenError}</span>
          <button
            type="button"
            onClick={() => setFlattenError(null)}
            style={{ background: "none", border: "none", color: textMuted, cursor: "pointer", fontSize: 12 }}
          >
            Dismiss
          </button>
        </div>
      )}

      {effectiveSubTab === "blt" ? (
        bltAnalysis ? (
          <BltVisualizer
            analysis={bltAnalysis}
            colorMode={colorMode}
            onRevealLine={onRevealLine}
            sourceMode={effectiveSourceMode}
            hasFlattenedDae={hasFlattenedDae}
            isFlattening={isFlattening}
            onSourceModeChange={setBltSourceMode}
          />
        ) : (
          <InspectorLoadingSkeleton label="Analyzing BLT causal architecture…" />
        )
      ) : effectiveSubTab === "dae_physics" ? (
        <DaeAdvancedInspector
          code={flattenedCode && effectiveSourceMode === "flattened" ? flattenedCode : code}
          sourceCode={code}
          lines={lines}
          colorMode={colorMode}
          onRevealLine={onRevealLine}
        />
      ) : effectiveSubTab === "properties" ? (
        <InspectorErrorBoundary panelName="Modelica Component Properties" resetKey={`${d}:${documentUri ?? ""}`}>
          <div style={{ minHeight: 420, height: "100%", display: "flex", flexDirection: "column" }}>
            <React.Suspense fallback={null}>
              <ModelicaPanel
                code={code}
                dialect={d}
                colorMode={colorMode}
                mode="inspector"
                documentUri={documentUri}
                projectFiles={projectFiles}
                host={{
                  onCodeChange,
                  onRevealLine,
                  onUpdateProjectFile,
                  exportFile: triggerBrowserFileDownload,
                }}
              />
            </React.Suspense>
          </div>
        </InspectorErrorBoundary>
      ) : effectiveSubTab === "power_grid" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {d === "pscad" && (
            <>
              <PscadScriptSegmentsPanel code={code} colorMode={colorMode} onCodeChange={onCodeChange} />
              <PscadLineConstantsPanel code={code} onCodeChange={onCodeChange} colorMode={colorMode} />
              <PscadSweepPanel code={code} colorMode={colorMode} />
            </>
          )}
          <PowerGridInspector
            code={code}
            lines={lines}
            colorMode={colorMode}
            dialect={d}
            projectFiles={projectFiles}
            activeFileName={activeFileName}
            onUpdateProjectFile={onUpdateProjectFile}
            onCodeChange={onCodeChange}
            onRevealLine={onRevealLine}
          />
        </div>
      ) : effectiveSubTab === "multibody" ? (
        <MultibodyInspector code={code} lines={lines} colorMode={colorMode} onRevealLine={onRevealLine} />
      ) : effectiveSubTab === "thermo_fluid" ? (
        <ThermoFluidInspector code={code} lines={lines} colorMode={colorMode} onRevealLine={onRevealLine} />
      ) : effectiveSubTab === "cae" ? (
        <CaeContinuumInspector code={code} lines={lines} colorMode={colorMode} onRevealLine={onRevealLine} />
      ) : effectiveSubTab === "requirements" ? (
        <RequirementsOntologyInspector
          code={code}
          lines={lines}
          colorMode={colorMode}
          projectFiles={projectFiles}
          onRevealLine={onRevealLine}
        />
      ) : effectiveSubTab === "biochem" ? (
        <BiochemInspector code={code} lines={lines} colorMode={colorMode} dialect={d} onRevealLine={onRevealLine} />
      ) : effectiveSubTab === "automation" ? (
        <AutomationControlInspector code={code} lines={lines} colorMode={colorMode} onRevealLine={onRevealLine} />
      ) : effectiveSubTab === "hec_ras_hydraulics" ? (
        <OpenChannelHydraulicsInspector code={code} lines={lines} colorMode={colorMode} onRevealLine={onRevealLine} />
      ) : effectiveSubTab === "transit_cockpit" ? (
        <TransitCockpitInspector
          code={code}
          lines={lines}
          colorMode={colorMode}
          projectFiles={projectFiles}
          onRevealLine={onRevealLine}
        />
      ) : (
        <>
          {/* KPI Cards */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
              gap: 12,
            }}
          >
            {analysis.kpis.map((kpi, idx) => (
              <div
                key={idx}
                style={{
                  padding: "12px 14px",
                  borderRadius: 8,
                  border: `1px solid ${borderCol}`,
                  backgroundColor: cardBg,
                  borderLeft: `3px solid ${kpi.accent || "var(--fgColor-accent, var(--ms-brand))"}`,
                }}
              >
                <div style={{ fontSize: 12, color: textMuted, textTransform: "uppercase", fontWeight: 600 }}>
                  {kpi.label}
                </div>
                <div style={{ fontSize: 22, fontWeight: 700, marginTop: 4, fontFamily: "monospace" }}>{kpi.value}</div>
                {kpi.sublabel && <div style={{ fontSize: 12, color: textMuted, marginTop: 2 }}>{kpi.sublabel}</div>}
              </div>
            ))}
          </div>

          {/* Kinematic Chain Preview for Multibody */}
          {analysis.kinematicChain && analysis.kinematicChain.length > 0 && (
            <div
              style={{
                padding: 14,
                borderRadius: 8,
                border: `1px solid ${borderCol}`,
                backgroundColor: cardBg,
              }}
            >
              <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 8 }}>
                Kinematic Chain Topology Preview (Parent → Joint [DOF] → Child)
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                {analysis.kinematicChain.map((link, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => onRevealLine?.(link.line, link.joint)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "6px 10px",
                      borderRadius: 6,
                      border: `1px solid ${borderCol}`,
                      backgroundColor: "var(--ms-bg, var(--color-canvas-default, transparent))",
                      color: textPrimary,
                      cursor: "pointer",
                      fontSize: 13,
                      fontFamily: "monospace",
                    }}
                  >
                    <span style={{ color: "var(--fgColor-accent, var(--ms-brand))", fontWeight: 600 }}>
                      {link.parent}
                    </span>
                    <span style={{ color: textMuted }}>─[</span>
                    <span style={{ color: isDark ? "#3fb950" : "#1a7f37" }}>
                      {link.joint}:{link.type} ({link.dof}DOF)
                    </span>
                    <span style={{ color: textMuted }}>]→</span>
                    <span style={{ color: isDark ? "#d29922" : "#9a6700", fontWeight: 600 }}>{link.child}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Domain Tables */}
          {analysis.sections.map((section, sIdx) => {
            const filteredRows = normalizedFilter
              ? section.rows.filter((r) =>
                  Object.values(r).some((v) => String(v).toLowerCase().includes(normalizedFilter)),
                )
              : section.rows;

            return (
              <div
                key={sIdx}
                style={{
                  borderRadius: 8,
                  border: `1px solid ${borderCol}`,
                  overflow: "hidden",
                  backgroundColor: cardBg,
                }}
              >
                <div
                  style={{
                    padding: "10px 14px",
                    borderBottom: `1px solid ${borderCol}`,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{section.title}</div>
                    {section.subtitle && <div style={{ fontSize: 12, color: textMuted }}>{section.subtitle}</div>}
                  </div>
                  <span
                    style={{
                      fontSize: 12,
                      padding: "2px 8px",
                      borderRadius: 10,
                      backgroundColor: "var(--ms-brand-soft, rgba(8, 145, 178, 0.12))",
                      color: "var(--ms-brand, var(--color-accent-fg))",
                      fontWeight: 600,
                    }}
                  >
                    {filteredRows.length} {filteredRows.length === 1 ? "entry" : "entries"}
                  </span>
                </div>

                {filteredRows.length === 0 ? (
                  <div style={{ padding: 16, fontSize: 13, color: textMuted, textAlign: "center" }}>
                    {normalizedFilter && section.rows.length > 0
                      ? "No matching entries in this section."
                      : "No structural entities detected in this document. Switch to Code view or open a workspace with LSP symbol indexing."}
                  </div>
                ) : (
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                      <thead>
                        <tr
                          style={{
                            textAlign: "left",
                            borderBottom: `1px solid ${borderCol}`,
                            backgroundColor: isDark ? "rgba(255,255,255,0.02)" : "rgba(0,0,0,0.02)",
                          }}
                        >
                          {section.columns.map((col) => (
                            <th
                              key={col.key}
                              style={{
                                padding: "8px 12px",
                                fontWeight: 600,
                                color: textMuted,
                                whiteSpace: "nowrap",
                              }}
                            >
                              {col.header}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {filteredRows.slice(0, entitiesRowLimit).map((row, rIdx) => (
                          <tr
                            key={rIdx}
                            onClick={() => {
                              if (typeof row["line"] === "number") {
                                onRevealLine?.(row["line"], String(row["name"] ?? row["id"] ?? ""));
                              }
                            }}
                            style={{
                              borderBottom:
                                rIdx < Math.min(filteredRows.length, entitiesRowLimit) - 1
                                  ? `1px solid ${borderCol}`
                                  : "none",
                              cursor: typeof row["line"] === "number" ? "pointer" : "default",
                              backgroundColor: "var(--ms-bg, var(--color-canvas-default, transparent))",
                            }}
                          >
                            {section.columns.map((col) => {
                              const val = row[col.key] ?? "—";
                              return (
                                <td
                                  key={col.key}
                                  style={{
                                    padding: "7px 12px",
                                    fontFamily: col.mono ? "monospace" : "inherit",
                                    maxWidth: 360,
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {col.badge ? (
                                    <span
                                      style={{
                                        padding: "2px 6px",
                                        borderRadius: 4,
                                        fontSize: 12,
                                        fontWeight: 600,
                                        backgroundColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
                                      }}
                                    >
                                      {String(val)}
                                    </span>
                                  ) : (
                                    String(val)
                                  )}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {filteredRows.length > entitiesRowLimit && (
                      <div style={{ padding: "8px 12px", borderTop: `1px solid ${borderCol}`, textAlign: "center" }}>
                        <button
                          type="button"
                          onClick={() => setEntitiesRowLimit((n) => n + 100)}
                          style={{
                            padding: "4px 12px",
                            borderRadius: 6,
                            border: `1px solid ${borderCol}`,
                            backgroundColor: cardBg,
                            color: textPrimary,
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Showing {entitiesRowLimit} of {filteredRows.length} — Show 100 more
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
};

export default PolyglotDomainPanel;
