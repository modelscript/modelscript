// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PowerFlowSnapshot } from "@modelscript/exchange";
import {
  ensurePsseWasmParser,
  parseDyr,
  parseRaw,
  pssePowerFlowToSnapshot,
  solvePowerFlowAsync,
} from "@modelscript/psse";
import { evaluateGenericDigitalThread, type GenericWorkspaceFile } from "@modelscript/runtime";
import {
  extractSysML2VariationSpec,
  resolvePowerFlowComparisonOptions,
  runSysML2VariationSweep,
  type VariationVerificationMatrix,
} from "@modelscript/sysml2";
import React, { useMemo, useState } from "react";
import { InspectorTabs } from "./InspectorTabs.js";
import { collectComparatorPowerFlowSnapshots } from "./powerflow-adapters.js";

const POWER_GRID_LANGS = new Set(["psse", "pscad", "opendss", "pslf", "matpower", "powerfactory", "cgmes"]);

export interface RequirementsOntologyInspectorProps {
  code: string;
  lines: string[];
  colorMode: "dark" | "light";
  projectFiles?: Record<string, string> | undefined;
  defaultSubView?: "matrix" | "variants" | "seasonal" | "owl" | "compliance" | undefined;
  variantsOnly?: boolean | undefined;
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
}

export interface RequirementRow {
  id: string;
  title: string;
  satisfiedBy: string[];
  verifiedBy: string[];
  line: number;
}

export interface OwlSummary {
  classes: Array<{ name: string; line: number }>;
  properties: Array<{ name: string; kind: string; line: number }>;
  subClassAxioms: Array<{ sub: string; sup: string; line: number }>;
  disjointPairs: Array<{ a: string; b: string; line: number }>;
  unsatisfiableClasses: string[];
}

export interface OscalSummary {
  controls: Array<{ id: string; title: string; status: string; line: number }>;
  components: Array<{ name: string; type: string; line: number }>;
}

export function analyzeRequirementsOntology(code: string, lines: string[]) {
  const reqMap = new Map<string, RequirementRow>();
  const classes: OwlSummary["classes"] = [];
  const properties: OwlSummary["properties"] = [];
  const subClassAxioms: OwlSummary["subClassAxioms"] = [];
  const disjointPairs: OwlSummary["disjointPairs"] = [];
  const controls: OscalSummary["controls"] = [];
  const components: OscalSummary["components"] = [];

  const seenClasses = new Set<string>();

  // ReqIF XML extraction
  if (code.includes("<REQ-IF") || code.includes("<SPEC-OBJECT")) {
    const specRe = /<SPEC-OBJECT\b([^>]*)>([\s\S]*?)<\/SPEC-OBJECT>/gi;
    let m: RegExpExecArray | null;
    while ((m = specRe.exec(code)) !== null) {
      const attrs = m[1]!;
      const body = m[2]!;
      const id = /IDENTIFIER=["']([^"']+)["']/i.exec(attrs)?.[1] ?? `REQ_${reqMap.size + 1}`;
      const title =
        /LONG-NAME=["']([^"']+)["']/i.exec(attrs)?.[1] ?? /THE-VALUE=["']([^"']+)["']/i.exec(body)?.[1] ?? id;
      const line = code.slice(0, m.index).split("\n").length;
      reqMap.set(id, { id, title, satisfiedBy: [], verifiedBy: [], line });
    }
    const relRe = /<SPEC-RELATION\b([^>]*)>([\s\S]*?)<\/SPEC-RELATION>/gi;
    while ((m = relRe.exec(code)) !== null) {
      const body = m[2]!;
      const src = /<SOURCE>[\s\S]*?>([^<\s]+)<\//i.exec(body)?.[1];
      const tgt = /<TARGET>[\s\S]*?>([^<\s]+)<\//i.exec(body)?.[1];
      if (tgt && reqMap.has(tgt) && src) {
        reqMap.get(tgt)!.satisfiedBy.push(src);
      } else if (src && reqMap.has(src) && tgt) {
        reqMap.get(src)!.verifiedBy.push(tgt);
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t || t.startsWith("//") || t.startsWith("#")) continue;

    // SysML v2 requirements, satisfy, verify
    const reqM = /^requirement\s+(?:def\s+)?(?:<([^>]+)>\s*)?([A-Za-z0-9_'"-]+)/.exec(t);
    if (reqM) {
      const id = (reqM[1] ?? reqM[2])!.replace(/^['"]|['"]$/g, "");
      const title = reqM[2]!.replace(/^['"]|['"]$/g, "");
      if (!reqMap.has(id)) {
        reqMap.set(id, { id, title, satisfiedBy: [], verifiedBy: [], line: i + 1 });
      }
    }

    const satM = /\bsatisfy\s+(?:requirement\s+)?([A-Za-z0-9_.]+)\s+by\s+([A-Za-z0-9_.]+)/.exec(t);
    if (satM) {
      const reqKey = satM[1]!.split(".").pop()!;
      const target =
        reqMap.get(reqKey) ?? Array.from(reqMap.values()).find((r) => r.title === reqKey || r.id === reqKey);
      if (target) {
        target.satisfiedBy.push(satM[2]!);
      } else {
        reqMap.set(reqKey, { id: reqKey, title: reqKey, satisfiedBy: [satM[2]!], verifiedBy: [], line: i + 1 });
      }
    }

    const verM = /\bverify\s+(?:requirement\s+)?([A-Za-z0-9_.]+)\s+by\s+([A-Za-z0-9_.]+)/.exec(t);
    if (verM) {
      const reqKey = verM[1]!.split(".").pop()!;
      const target =
        reqMap.get(reqKey) ?? Array.from(reqMap.values()).find((r) => r.title === reqKey || r.id === reqKey);
      if (target) {
        target.verifiedBy.push(verM[2]!);
      } else {
        reqMap.set(reqKey, { id: reqKey, title: reqKey, satisfiedBy: [], verifiedBy: [verM[2]!], line: i + 1 });
      }
    }

    // OWL2 Functional / Manchester / RDF-XML / Turtle axioms
    const owlDeclClass =
      /Declaration\s*\(\s*Class\s*\(\s*:?([A-Za-z0-9_#-]+)\s*\)\s*\)|<owl:Class\b[^>]*?(?:rdf:about|rdf:ID)=["'][^"']*?([A-Za-z0-9_-]+)["']|^:?([A-Za-z0-9_-]+)\s+a\s+owl:Class\b|^Class:\s*:?([A-Za-z0-9_-]+)/.exec(
        t,
      );
    if (owlDeclClass) {
      const cls = (owlDeclClass[1] ?? owlDeclClass[2] ?? owlDeclClass[3] ?? owlDeclClass[4])!;
      if (!seenClasses.has(cls)) {
        seenClasses.add(cls);
        classes.push({ name: cls, line: i + 1 });
      }
    }

    const owlProp =
      /Declaration\s*\(\s*(ObjectProperty|DataProperty)\s*\(\s*:?([A-Za-z0-9_#-]+)\s*\)\s*\)|<owl:(ObjectProperty|DatatypeProperty)\b[^>]*?(?:rdf:about|rdf:ID)=["'][^"']*?([A-Za-z0-9_-]+)["']/.exec(
        t,
      );
    if (owlProp) {
      properties.push({
        kind: owlProp[1] ?? owlProp[3] ?? "ObjectProperty",
        name: (owlProp[2] ?? owlProp[4])!,
        line: i + 1,
      });
    }

    const subCls =
      /SubClassOf\s*\(\s*:?([A-Za-z0-9_-]+)\s+:?([A-Za-z0-9_-]+)\s*\)|^:?([A-Za-z0-9_-]+)\s+rdfs:subClassOf\s+:?([A-Za-z0-9_-]+)/.exec(
        t,
      );
    if (subCls) {
      const sub = (subCls[1] ?? subCls[3])!;
      const sup = (subCls[2] ?? subCls[4])!;
      subClassAxioms.push({ sub, sup, line: i + 1 });
      if (!seenClasses.has(sub)) {
        seenClasses.add(sub);
        classes.push({ name: sub, line: i + 1 });
      }
      if (!seenClasses.has(sup)) {
        seenClasses.add(sup);
        classes.push({ name: sup, line: i + 1 });
      }
    }

    const disj =
      /DisjointClasses\s*\(\s*:?([A-Za-z0-9_-]+)\s+:?([A-Za-z0-9_-]+)\s*\)|^:?([A-Za-z0-9_-]+)\s+owl:disjointWith\s+:?([A-Za-z0-9_-]+)/.exec(
        t,
      );
    if (disj) {
      disjointPairs.push({
        a: (disj[1] ?? disj[3])!,
        b: (disj[2] ?? disj[4])!,
        line: i + 1,
      });
    }

    // OSCAL JSON / YAML / XML controls & components
    const extractBlock = (centerIdx: number, boundaryRe: RegExp, closeTagRe: RegExp): string => {
      const collected: string[] = [];
      let backDepth = 0;
      for (let j = centerIdx - 1; j >= Math.max(0, centerIdx - 8); j--) {
        const l = lines[j]!;
        if (boundaryRe.test(l)) break;
        for (let k = l.length - 1; k >= 0; k--) {
          const ch = l[k];
          if (ch === "}") backDepth++;
          else if (ch === "{") backDepth--;
        }
        collected.unshift(l);
        if (backDepth < 0 || /<(?:control|component|implemented-requirement)\b/i.test(l)) break;
      }
      collected.push(lines[centerIdx]!);
      let fwdDepth = 0;
      for (let j = centerIdx + 1; j <= Math.min(lines.length - 1, centerIdx + 16); j++) {
        const l = lines[j]!;
        if (boundaryRe.test(l)) break;
        collected.push(l);
        if (closeTagRe.test(l)) break;
        for (let k = 0; k < l.length; k++) {
          const ch = l[k];
          if (ch === "{") fwdDepth++;
          else if (ch === "}") fwdDepth--;
        }
        if (fwdDepth < 0) break;
      }
      return collected.join("\n");
    };

    const ctrlM =
      /"control-id"\s*:\s*"([^"]+)"|control-id:\s*["']?([A-Za-z0-9.-]+)|<control\b[^>]*\bid=["']([^"']+)["']/i.exec(t);
    if (ctrlM) {
      const cid = (ctrlM[1] ?? ctrlM[2] ?? ctrlM[3])!;
      const block = extractBlock(
        i,
        /"control-id"\s*:|control-id:|<control\b/i,
        /<\/(?:control|implemented-requirement)>/i,
      );
      const titleM = /"title"\s*:\s*"([^"]+)"|^\s*title:\s*["']?([^"'\r\n]+)|<title[^>]*>([^<]+)<\/title>/im.exec(
        block,
      );
      const parsedTitle = (titleM?.[1] ?? titleM?.[2] ?? titleM?.[3])?.trim();
      const statusM =
        /"implementation-status"\s*:\s*\{[^}]*"state"\s*:\s*"([^"]+)"/i.exec(block) ??
        /"implementation-status"\s*:\s*"([^"]+)"/i.exec(block) ??
        /<implementation-status\b[^>]*\bstate=["']([^"']+)["']/i.exec(block) ??
        /<implementation-status[^>]*>([^<]+)<\/implementation-status>/i.exec(block) ??
        /"state"\s*:\s*"([^"]+)"/i.exec(block) ??
        /^\s*(?:implementation-status|state):\s*["']?([A-Za-z0-9 _-]+)/im.exec(block);
      const parsedStatus = statusM?.[1]?.trim();
      controls.push({
        id: cid.toUpperCase(),
        title: parsedTitle || `Security Control ${cid.toUpperCase()}`,
        status: parsedStatus || "Implemented",
        line: i + 1,
      });
    }

    const compM =
      /"component-type"\s*:\s*"([^"]+)"|component-type:\s*["']?([A-Za-z0-9 _-]+)|<component\b[^>]*\btype=["']([^"']+)["']/i.exec(
        t,
      );
    if (compM) {
      const compType = (compM[1] ?? compM[2] ?? compM[3])!.trim();
      const block = extractBlock(i, /"component-type"\s*:|component-type:|<component\b/i, /<\/component>/i);
      const nameM =
        /"title"\s*:\s*"([^"]+)"|^\s*title:\s*["']?([^"'\r\n]+)|<title[^>]*>([^<]+)<\/title>|"name"\s*:\s*"([^"]+)"|\bname=["']([^"']+)["']/im.exec(
          block,
        );
      const parsedName = (nameM?.[1] ?? nameM?.[2] ?? nameM?.[3] ?? nameM?.[4] ?? nameM?.[5])?.trim();
      components.push({
        name: parsedName || `Component_${components.length + 1}`,
        type: compType,
        line: i + 1,
      });
    }
  }

  // Transitive SubClassOf closure for OWL2 disjointness satisfiability check
  const ancestors = new Map<string, Set<string>>();
  for (const c of seenClasses) {
    ancestors.set(c, new Set([c]));
  }
  for (const ax of subClassAxioms) {
    if (!ancestors.has(ax.sub)) ancestors.set(ax.sub, new Set([ax.sub]));
    ancestors.get(ax.sub)!.add(ax.sup);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [, set] of ancestors) {
      for (const sup of Array.from(set)) {
        const supAnc = ancestors.get(sup);
        if (supAnc) {
          for (const g of supAnc) {
            if (!set.has(g)) {
              set.add(g);
              changed = true;
            }
          }
        }
      }
    }
  }

  const unsatisfiableClasses: string[] = [];
  for (const [cls, anc] of ancestors) {
    for (const dp of disjointPairs) {
      if (anc.has(dp.a) && anc.has(dp.b)) {
        unsatisfiableClasses.push(cls);
        break;
      }
    }
  }

  const requirements = Array.from(reqMap.values());
  return {
    requirements,
    owl: {
      classes,
      properties,
      subClassAxioms,
      disjointPairs,
      unsatisfiableClasses,
    },
    oscal: {
      controls,
      components,
    },
  };
}

export const RequirementsOntologyInspector: React.FC<RequirementsOntologyInspectorProps> = ({
  code,
  lines,
  colorMode,
  projectFiles,
  defaultSubView,
  variantsOnly = false,
  onRevealLine,
}) => {
  const isDark = colorMode === "dark";
  const [subView, setSubView] = useState<"matrix" | "variants" | "owl" | "compliance">(() => {
    if (variantsOnly) return "variants";
    if (defaultSubView) return defaultSubView === "seasonal" ? "variants" : defaultSubView;
    if (typeof window !== "undefined") {
      const q = new URLSearchParams(window.location.search).get("subTab");
      if (q === "variants" || q === "variations" || q === "seasonal") return "variants";
    }
    return "matrix";
  });
  const [sweepRunning, setSweepRunning] = useState(false);
  const [sweepError, setSweepError] = useState<string | null>(null);
  const [sweepMatrix, setSweepMatrix] = useState<VariationVerificationMatrix | null>(null);
  const [expandedVariant, setExpandedVariant] = useState<string | null>(null);

  const borderCol = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)";
  const cardBg = isDark ? "rgba(30, 30, 34, 0.75)" : "rgba(255, 255, 255, 0.9)";
  const textMuted = isDark ? "#8b949e" : "#59636e";
  const statusPassFg = isDark ? "var(--ms-status-pass-fg, #34d399)" : "var(--ms-status-pass-fg, #047857)";
  const statusFailFg = isDark ? "var(--ms-status-fail-fg, #fb7185)" : "var(--ms-status-fail-fg, #be123c)";
  const statusWarnFg = isDark ? "var(--ms-status-warn-fg, #fbbf24)" : "var(--ms-status-warn-fg, #92400e)";
  const brandFg = isDark ? "var(--ms-brand, #22d3ee)" : "var(--ms-brand, #0891b2)";

  const { requirements, owl, oscal } = useMemo(() => analyzeRequirementsOntology(code, lines), [code, lines]);
  const variationSpec = useMemo(() => extractSysML2VariationSpec(code), [code]);

  // Discover connected polyglot artifacts & domains via the actual TGG / @thread digital thread graph
  const digitalThreadDiscovery = useMemo(() => {
    const files = projectFiles ?? {};
    const wsFiles: GenericWorkspaceFile[] = Object.entries(files).map(([fileName, content]) => ({
      fileName,
      content,
    }));
    if (!wsFiles.some((f) => f.content === code)) {
      wsFiles.unshift({ fileName: "ActiveModel.sysml", content: code, lang: "sysml2" });
    }
    if (wsFiles.length <= 1) {
      return {
        wsFiles,
        linkedFiles: new Set<string>(),
        linkedLangs: [] as string[],
        linkCount: 0,
        hasLinkedPowerGrid: false,
      };
    }
    try {
      const res = evaluateGenericDigitalThread(wsFiles);
      const linkedFiles = new Set<string>();
      const linkedDomains = new Set<string>();
      const linkedLangs = new Set<string>();
      for (const link of res.variableLinks) {
        if (link.sourceDomain) linkedDomains.add(link.sourceDomain.toLowerCase());
        for (const td of link.targetDomains) linkedDomains.add(td.toLowerCase());
        for (const db of link.domainBindings) {
          if (db.domainLabel) linkedDomains.add(db.domainLabel.toLowerCase());
        }
      }
      for (const dir of res.directiveLinks) {
        if (dir.fileName) linkedFiles.add(dir.fileName);
        const prefix = dir.targetExpr.split("::")[0]?.trim().toLowerCase();
        if (prefix) linkedDomains.add(prefix);
      }
      for (const art of res.artifacts) {
        const lang = art.lang.toLowerCase();
        if (lang === "sysml2" || lang === "sysml") continue;
        const dom = art.domain.toLowerCase();
        if (linkedFiles.has(art.fileName) || linkedDomains.has(lang) || linkedDomains.has(dom)) {
          linkedFiles.add(art.fileName);
          linkedLangs.add(lang);
        }
      }
      const hasLinkedPowerGrid = Array.from(linkedLangs).some((l) => POWER_GRID_LANGS.has(l));
      return {
        wsFiles,
        linkedFiles,
        linkedLangs: Array.from(linkedLangs),
        linkCount: res.variableLinks.length + res.directiveLinks.length,
        hasLinkedPowerGrid,
      };
    } catch {
      return {
        wsFiles,
        linkedFiles: new Set<string>(),
        linkedLangs: [] as string[],
        linkCount: 0,
        hasLinkedPowerGrid: false,
      };
    }
  }, [projectFiles, code]);

  const runVariationSweep = async () => {
    setSweepRunning(true);
    setSweepError(null);
    try {
      const files = projectFiles ?? {};
      const matrix = await runSysML2VariationSweep(code, async (variant, spec) => {
        const metrics: Record<string, number | boolean | string> = {};

        // 1. Always evaluate the generic TGG / @thread digital thread for this variant
        if (digitalThreadDiscovery.wsFiles.length > 1) {
          try {
            const threadRes = evaluateGenericDigitalThread(digitalThreadDiscovery.wsFiles, {
              variant: variant.name,
            });
            metrics["threadStatus"] = threadRes.status;
            metrics["threadLinks"] = threadRes.variableLinks.length + threadRes.directiveLinks.length;
            metrics["threadConflicts"] = threadRes.conflicts.length;
          } catch {
            // Keep sweep resilient if a sibling file fails thread evaluation
          }
        }

        // 2. Only invoke power-grid solvers when TGG/@thread links a power-grid artifact OR the variant explicitly names one
        const explicitRaw =
          typeof variant.attributes["rawFile"] === "string" ? variant.attributes["rawFile"] : undefined;
        const explicitDyr =
          typeof variant.attributes["dyrFile"] === "string" ? variant.attributes["dyrFile"] : undefined;
        const shouldRunPowerGrid = digitalThreadDiscovery.hasLinkedPowerGrid || Boolean(explicitRaw);

        if (!shouldRunPowerGrid) {
          return { metrics };
        }

        await ensurePsseWasmParser();
        const linkedKeys = Array.from(digitalThreadDiscovery.linkedFiles);
        const rawKey =
          (explicitRaw && files[explicitRaw] ? explicitRaw : undefined) ??
          linkedKeys.find((k) => k.toLowerCase().endsWith(".raw") && files[k]) ??
          Object.keys(files).find((k) => k.toLowerCase().endsWith(".raw"));
        const dyrKey =
          (explicitDyr && files[explicitDyr] ? explicitDyr : undefined) ??
          linkedKeys.find((k) => k.toLowerCase().endsWith(".dyr") && files[k]) ??
          Object.keys(files).find((k) => k.toLowerCase().endsWith(".dyr"));

        let baseline: PowerFlowSnapshot | undefined;
        let psseCase;
        let pfResult;
        const loadScale =
          typeof variant.attributes["loadScale"] === "number" && variant.attributes["loadScale"] > 0
            ? variant.attributes["loadScale"]
            : 1.0;
        const attrFreqHz =
          typeof variant.attributes["nominalFrequencyHz"] === "number" && variant.attributes["nominalFrequencyHz"] > 0
            ? variant.attributes["nominalFrequencyHz"]
            : typeof variant.attributes["frequencyHz"] === "number" && variant.attributes["frequencyHz"] > 0
              ? variant.attributes["frequencyHz"]
              : undefined;
        const attrSbaseMva =
          typeof variant.attributes["sbaseMva"] === "number" && variant.attributes["sbaseMva"] > 0
            ? variant.attributes["sbaseMva"]
            : undefined;

        if (rawKey && files[rawKey]) {
          psseCase = parseRaw(files[rawKey]!);
          if (dyrKey && files[dyrKey]) psseCase.dyr = parseDyr(files[dyrKey]!);
          if (loadScale !== 1.0) {
            for (const ld of psseCase.loads) {
              ld.pl *= loadScale;
              ld.ql *= loadScale;
            }
          }
          pfResult = await solvePowerFlowAsync(psseCase);
          baseline = pssePowerFlowToSnapshot(psseCase, pfResult, variant.name);

          let minVmPu = Infinity;
          let maxVmPu = -Infinity;
          for (const b of baseline.buses) {
            if (b.vmPu < minVmPu) minVmPu = b.vmPu;
            if (b.vmPu > maxVmPu) maxVmPu = b.vmPu;
          }
          if (Number.isFinite(minVmPu)) metrics["minVmPu"] = minVmPu;
          if (Number.isFinite(maxVmPu)) metrics["maxVmPu"] = maxVmPu;
          metrics["convergedPowerFlow"] = pfResult.converged;
        }

        const comparators = await collectComparatorPowerFlowSnapshots(
          files,
          psseCase,
          attrFreqHz ?? baseline?.frequencyHz ?? 60,
          attrSbaseMva ?? baseline?.sbaseMva ?? 100,
          pfResult,
        );

        return {
          baseline,
          comparators,
          comparisonOptions: resolvePowerFlowComparisonOptions(variant.attributes, spec.subjectDefaults),
          metrics,
        };
      });
      (
        globalThis as { __MODELSCRIPT_LATEST_VARIATION_VERIFICATION__?: VariationVerificationMatrix | null }
      ).__MODELSCRIPT_LATEST_VARIATION_VERIFICATION__ = matrix;
      setSweepMatrix(matrix);
    } catch (err) {
      setSweepError(err instanceof Error ? err.message : String(err));
    } finally {
      setSweepRunning(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 13 }}>
      {!variantsOnly && (
        <InspectorTabs
          ariaLabel="Requirements & ontology inspector views"
          value={subView}
          onChange={(id) => setSubView(id as typeof subView)}
          tabs={[
            { id: "matrix", label: `Traceability Matrix (${requirements.length} reqs)` },
            { id: "variants", label: `Variants (${variationSpec.variants.length})` },
            { id: "owl", label: `OWL2 Description Logic (${owl.classes.length} classes)` },
            { id: "compliance", label: `OSCAL Controls (${oscal.controls.length})` },
          ]}
        />
      )}

      {subView === "matrix" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 8 }}>
            Requirement → Design Element (satisfy) → Test Case (verify) Traceability Matrix
          </div>
          {requirements.length === 0 ? (
            <div style={{ fontSize: 12, color: textMuted }}>
              No SysML v2 <code>requirement</code> blocks or ReqIF <code>&lt;SPEC-OBJECT&gt;</code> entries declared in
              this buffer.
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, fontFamily: "monospace" }}>
                <thead>
                  <tr style={{ borderBottom: `1px solid ${borderCol}`, color: textMuted, textAlign: "left" }}>
                    <th style={{ padding: "6px 8px" }}>ID / Name</th>
                    <th style={{ padding: "6px 8px" }}>Satisfied By</th>
                    <th style={{ padding: "6px 8px" }}>Verified By</th>
                    <th style={{ padding: "6px 8px" }}>Coverage</th>
                  </tr>
                </thead>
                <tbody>
                  {requirements.map((r, idx) => {
                    const full = r.satisfiedBy.length > 0 && r.verifiedBy.length > 0;
                    const partial = r.satisfiedBy.length > 0 || r.verifiedBy.length > 0;
                    return (
                      <tr
                        key={idx}
                        role="button"
                        tabIndex={0}
                        onClick={() => onRevealLine?.(r.line, r.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onRevealLine?.(r.line, r.id);
                          }
                        }}
                        style={{ borderBottom: `1px solid ${borderCol}`, cursor: "pointer" }}
                      >
                        <td
                          style={{
                            padding: "6px 8px",
                            fontWeight: 700,
                            color: "var(--fgColor-accent, var(--ms-brand))",
                          }}
                        >
                          {r.id !== r.title ? `${r.id} (${r.title})` : r.id}
                        </td>
                        <td style={{ padding: "6px 8px", color: r.satisfiedBy.length ? statusPassFg : statusFailFg }}>
                          {r.satisfiedBy.join(", ") || "⚠ Unsatisfied"}
                        </td>
                        <td style={{ padding: "6px 8px", color: r.verifiedBy.length ? statusPassFg : statusWarnFg }}>
                          {r.verifiedBy.join(", ") || "⚠ Unverified"}
                        </td>
                        <td
                          style={{
                            padding: "6px 8px",
                            fontWeight: 700,
                            color: full ? statusPassFg : partial ? statusWarnFg : statusFailFg,
                          }}
                        >
                          {full ? "100% Closed" : partial ? "50% Partial" : "0% Orphan"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {subView === "owl" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 8 }}>
            OWL2 TBox Hierarchy & Disjointness Consistency Check
          </div>
          {owl.classes.length === 0 && owl.subClassAxioms.length === 0 ? (
            <div style={{ fontSize: 12, color: textMuted }}>
              No OWL2 classes, properties, or <code>SubClassOf</code> / <code>DisjointClasses</code> axioms found.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: owl.unsatisfiableClasses.length === 0 ? statusPassFg : statusFailFg,
                }}
              >
                {owl.unsatisfiableClasses.length === 0
                  ? `✓ Consistent TBox (${owl.classes.length} classes, ${owl.properties.length} properties, ${owl.subClassAxioms.length} SubClassOf, ${owl.disjointPairs.length} DisjointClasses)`
                  : `⚠ Unsatisfiable classes detected via SubClassOf ∩ DisjointClasses: ${owl.unsatisfiableClasses.join(", ")}`}
              </div>
              {owl.subClassAxioms.map((ax, idx) => (
                <div
                  key={idx}
                  role="button"
                  tabIndex={0}
                  onClick={() => onRevealLine?.(ax.line, ax.sub)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onRevealLine?.(ax.line, ax.sub);
                    }
                  }}
                  style={{
                    padding: "6px 10px",
                    borderRadius: 6,
                    border: `1px solid ${borderCol}`,
                    cursor: "pointer",
                    fontSize: 12,
                    fontFamily: "monospace",
                  }}
                >
                  <span style={{ color: "var(--fgColor-accent, var(--ms-brand))", fontWeight: 700 }}>{ax.sub}</span> ⊑{" "}
                  <span style={{ color: brandFg, fontWeight: 700 }}>{ax.sup}</span> (L{ax.line})
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subView === "compliance" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 8 }}>
            OSCAL NIST SP 800-53 Security Control & Component Inventory
          </div>
          {oscal.controls.length === 0 && oscal.components.length === 0 ? (
            <div style={{ fontSize: 12, color: textMuted }}>
              No OSCAL <code>control-id</code> or system security plan component definitions detected.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {oscal.controls.map((c, idx) => {
                const lowerStatus = c.status.toLowerCase();
                const statusColor = /not[-_ ]?applicable|not[-_ ]?implemented|fail|open/.test(lowerStatus)
                  ? statusFailFg
                  : /partial|planned|pending/.test(lowerStatus)
                    ? statusWarnFg
                    : statusPassFg;
                return (
                  <div
                    key={idx}
                    role="button"
                    tabIndex={0}
                    onClick={() => onRevealLine?.(c.line, c.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onRevealLine?.(c.line, c.id);
                      }
                    }}
                    style={{
                      padding: "7px 10px",
                      borderRadius: 6,
                      border: `1px solid ${borderCol}`,
                      cursor: "pointer",
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 8,
                      fontSize: 12,
                      fontFamily: "monospace",
                    }}
                  >
                    <span style={{ color: "var(--fgColor-accent, var(--ms-brand))", fontWeight: 700 }}>
                      {c.id}
                      {c.title !== `Security Control ${c.id}` ? ` — ${c.title}` : ""}
                    </span>
                    <span style={{ color: statusColor, fontWeight: 600 }}>
                      {c.status} (L{c.line})
                    </span>
                  </div>
                );
              })}
              {oscal.components.map((comp, idx) => (
                <div
                  key={`comp-${idx}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onRevealLine?.(comp.line, comp.name)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onRevealLine?.(comp.line, comp.name);
                    }
                  }}
                  style={{
                    padding: "7px 10px",
                    borderRadius: 6,
                    border: `1px solid ${borderCol}`,
                    cursor: "pointer",
                    display: "flex",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 12,
                    fontFamily: "monospace",
                  }}
                >
                  <span style={{ color: brandFg, fontWeight: 700 }}>{comp.name}</span>
                  <span style={{ color: textMuted }}>
                    {comp.type} (L{comp.line})
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subView === "variants" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 10 }}
          >
            <div>
              <div style={{ fontWeight: 700, fontSize: 12 }}>SysML v2 Variant Verification Sweep</div>
              <div style={{ fontSize: 12, color: textMuted }}>
                {variationSpec.variants.length > 0
                  ? `Detected ${variationSpec.variants.length} variant(s): ${variationSpec.variants.map((v) => v.name).join(", ")}`
                  : "No `variation`/`variant` blocks detected; sweep will run against default configuration."}
                {digitalThreadDiscovery.linkedLangs.length > 0 && (
                  <span>
                    {" "}
                    · Digital Thread:{" "}
                    <strong>{digitalThreadDiscovery.linkedLangs.map((l) => l.toUpperCase()).join(" + ")}</strong> (
                    {digitalThreadDiscovery.linkCount} links)
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={sweepRunning}
              onClick={runVariationSweep}
              style={{
                padding: "5px 12px",
                fontSize: 12,
                fontWeight: 600,
                borderRadius: 5,
                border: `1px solid ${borderCol}`,
                backgroundColor: isDark ? "#238636" : "#1f883d",
                color: "#fff",
                cursor: sweepRunning ? "wait" : "pointer",
              }}
            >
              {sweepRunning ? "Running Sweep..." : "Run Variant Sweep"}
            </button>
          </div>
          {sweepError && (
            <div style={{ fontSize: 12, color: statusFailFg, marginBottom: 8 }}>Sweep error: {sweepError}</div>
          )}
          {sweepMatrix &&
            (() => {
              const hasPowerFlow = sweepMatrix.variants.some((v) => Boolean(v.powerFlowComparison));
              const hasDlr = sweepMatrix.variants.some((v) => typeof v.metrics["dlrRatingFactor"] === "number");
              const hasThread = sweepMatrix.variants.some((v) => typeof v.metrics["threadStatus"] === "string");
              const colCount = 3 + (hasThread ? 1 : 0) + (hasPowerFlow ? 3 : 0) + (hasDlr ? 1 : 0);
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: sweepMatrix.overallPassed ? statusPassFg : statusFailFg,
                    }}
                  >
                    Overall: {sweepMatrix.overallPassed ? "PASS" : "FAIL"} ({sweepMatrix.passedVariants}/
                    {sweepMatrix.totalVariants} variants satisfied)
                  </div>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, fontFamily: "monospace" }}>
                      <thead>
                        <tr style={{ borderBottom: `1px solid ${borderCol}`, color: textMuted, textAlign: "left" }}>
                          <th style={{ padding: "5px 6px" }}>Variant</th>
                          {hasThread && <th style={{ padding: "5px 6px" }}>Digital Thread</th>}
                          {hasPowerFlow && <th style={{ padding: "5px 6px" }}>Cross-Tool Parity</th>}
                          {hasPowerFlow && <th style={{ padding: "5px 6px" }}>Max |ΔV| (pu)</th>}
                          {hasPowerFlow && <th style={{ padding: "5px 6px" }}>Max |Δθ| (°)</th>}
                          {hasDlr && <th style={{ padding: "5px 6px" }}>DLR Factor</th>}
                          <th style={{ padding: "5px 6px" }}>Requirements</th>
                          <th style={{ padding: "5px 6px" }}>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sweepMatrix.variants.map((v) => {
                          const isExpanded = expandedVariant === v.name;
                          const dlr =
                            typeof v.metrics["dlrRatingFactor"] === "number" ? v.metrics["dlrRatingFactor"] : null;
                          const threadStatus =
                            typeof v.metrics["threadStatus"] === "string" ? v.metrics["threadStatus"] : null;
                          const firstPair = v.powerFlowComparison?.pairs?.[0];
                          return (
                            <React.Fragment key={v.name}>
                              <tr
                                role="button"
                                tabIndex={0}
                                onClick={() => setExpandedVariant(isExpanded ? null : v.name)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    setExpandedVariant(isExpanded ? null : v.name);
                                  }
                                }}
                                style={{ borderBottom: `1px solid ${borderCol}`, cursor: "pointer" }}
                              >
                                <td style={{ padding: "5px 6px", fontWeight: 600 }}>
                                  {isExpanded ? "▾ " : "▸ "}
                                  {v.name}
                                </td>
                                {hasThread && (
                                  <td
                                    style={{
                                      padding: "5px 6px",
                                      color: threadStatus === "SAT" ? statusPassFg : statusWarnFg,
                                      fontWeight: 600,
                                    }}
                                  >
                                    {threadStatus ?? "—"}
                                  </td>
                                )}
                                {hasPowerFlow && (
                                  <td style={{ padding: "5px 6px" }}>
                                    {v.powerFlowComparison?.overallStatus ?? "N/A"}
                                  </td>
                                )}
                                {hasPowerFlow && (
                                  <td style={{ padding: "5px 6px" }}>
                                    {v.powerFlowComparison ? v.powerFlowComparison.maxDeltaVmPu.toFixed(4) : "—"}
                                  </td>
                                )}
                                {hasPowerFlow && (
                                  <td style={{ padding: "5px 6px" }}>
                                    {v.powerFlowComparison ? `${v.powerFlowComparison.maxDeltaVaDeg.toFixed(2)}°` : "—"}
                                  </td>
                                )}
                                {hasDlr && (
                                  <td style={{ padding: "5px 6px" }}>{dlr !== null ? dlr.toFixed(2) : "—"}</td>
                                )}
                                <td style={{ padding: "5px 6px" }}>
                                  {v.verification.results.filter((r) => r.satisfied).length}/
                                  {v.verification.results.length}
                                </td>
                                <td
                                  style={{
                                    padding: "5px 6px",
                                    color: v.allSatisfied ? statusPassFg : statusFailFg,
                                    fontWeight: 700,
                                  }}
                                >
                                  {v.allSatisfied ? "PASS" : "FAIL"}
                                </td>
                              </tr>
                              {isExpanded && (
                                <tr style={{ borderBottom: `1px solid ${borderCol}` }}>
                                  <td
                                    colSpan={colCount}
                                    style={{
                                      padding: "8px 10px",
                                      background: isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.02)",
                                    }}
                                  >
                                    {firstPair && firstPair.busDeltas.length > 0 && (
                                      <div style={{ marginBottom: 8 }}>
                                        <div
                                          style={{ fontWeight: 600, fontSize: 11, color: textMuted, marginBottom: 4 }}
                                        >
                                          Per-Bus Comparison ({firstPair.baselineSolver} vs {firstPair.comparatorSolver}{" "}
                                          · {firstPair.matchedBuses} buses)
                                        </div>
                                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                                          <thead>
                                            <tr
                                              style={{
                                                borderBottom: `1px solid ${borderCol}`,
                                                color: textMuted,
                                                textAlign: "left",
                                              }}
                                            >
                                              <th style={{ padding: "3px 5px" }}>Bus</th>
                                              <th style={{ padding: "3px 5px" }}>Base kV</th>
                                              <th style={{ padding: "3px 5px" }}>Base |V|</th>
                                              <th style={{ padding: "3px 5px" }}>Comp |V|</th>
                                              <th style={{ padding: "3px 5px" }}>|ΔV| (pu)</th>
                                              <th style={{ padding: "3px 5px" }}>|Δθ| (°)</th>
                                              <th style={{ padding: "3px 5px" }}>Tol</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {firstPair.busDeltas.slice(0, 12).map((bd) => (
                                              <tr key={bd.busId} style={{ borderBottom: `1px solid ${borderCol}` }}>
                                                <td style={{ padding: "3px 5px" }}>{bd.busId}</td>
                                                <td style={{ padding: "3px 5px" }}>{bd.baseKv ?? "—"}</td>
                                                <td style={{ padding: "3px 5px" }}>{bd.baselineVmPu.toFixed(4)}</td>
                                                <td style={{ padding: "3px 5px" }}>{bd.comparatorVmPu.toFixed(4)}</td>
                                                <td style={{ padding: "3px 5px" }}>{bd.deltaVmPu.toFixed(4)}</td>
                                                <td style={{ padding: "3px 5px" }}>{bd.deltaVaDeg.toFixed(2)}°</td>
                                                <td
                                                  style={{
                                                    padding: "3px 5px",
                                                    color: bd.withinTolerance ? statusPassFg : statusWarnFg,
                                                    fontWeight: 600,
                                                  }}
                                                >
                                                  {bd.withinTolerance ? "OK" : "WARN"}
                                                </td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                    )}
                                    {!firstPair && Object.keys(v.attributes).length > 0 && (
                                      <div style={{ marginBottom: 8 }}>
                                        <div
                                          style={{ fontWeight: 600, fontSize: 11, color: textMuted, marginBottom: 4 }}
                                        >
                                          Variant Parameters
                                        </div>
                                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                                          {Object.entries(v.attributes).map(([k, val]) => (
                                            <span
                                              key={k}
                                              style={{
                                                padding: "2px 6px",
                                                borderRadius: 4,
                                                fontSize: 11,
                                                border: `1px solid ${borderCol}`,
                                                color: textMuted,
                                              }}
                                            >
                                              {k} = {String(val)}
                                            </span>
                                          ))}
                                        </div>
                                      </div>
                                    )}
                                    <div style={{ fontWeight: 600, fontSize: 11, color: textMuted, marginBottom: 4 }}>
                                      Requirement Evaluations
                                    </div>
                                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                                      {v.verification.results.map((r) => (
                                        <span
                                          key={r.name}
                                          style={{
                                            padding: "2px 6px",
                                            borderRadius: 4,
                                            fontSize: 11,
                                            border: `1px solid ${borderCol}`,
                                            color: r.satisfied ? statusPassFg : statusFailFg,
                                          }}
                                        >
                                          {r.name}: {r.vacuous ? "VACUOUS" : r.satisfied ? "PASS" : "FAIL"}
                                        </span>
                                      ))}
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}
        </div>
      )}
    </div>
  );
};
