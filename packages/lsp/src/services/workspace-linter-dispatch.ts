// SPDX-License-Identifier: AGPL-3.0-or-later

import type { WorkspaceDocumentInput, WorkspaceLintDiagnostic } from "@modelscript/runtime";
import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

export type WorkspaceLinterFn = (
  workspace: WorkspaceDocumentInput,
  rootUri?: string,
  options?: { tier?: "fast" | "deep" | "formal" },
) => Promise<WorkspaceLintDiagnostic[]> | WorkspaceLintDiagnostic[];

/**
 * Lazy loaders for the 30 multi-file / workspace graph linters, keyed by LSP `langId`.
 */
const WORKSPACE_LINTER_LOADERS: Record<string, () => Promise<WorkspaceLinterFn>> = {
  // Phase 1: Power Grids, Protection & Electronics
  cgmes: async () => (await import("@modelscript/cgmes")).lintCgmesWorkspace,
  psse: async () => (await import("@modelscript/psse")).lintPsseWorkspace,
  pslf: async () => (await import("@modelscript/pslf")).lintPslfWorkspace,
  pscad: async () => (await import("@modelscript/pscad")).lintPscadWorkspace,
  opendss: async () => (await import("@modelscript/opendss")).lintOpenDssWorkspace,
  scl: async () => (await import("@modelscript/scl")).lintSclWorkspace,
  spice: async () => (await import("@modelscript/spice")).lintSpiceWorkspace,
  atp: async () => (await import("@modelscript/atp")).lintAtpWorkspace,
  "verilog-a": async () => (await import("@modelscript/verilog-a")).lintVerilogAWorkspace,

  // Phase 2: Systems Engineering, Co-Simulation & Compliance
  ssp: async () => (await import("@modelscript/ssp")).lintSspWorkspace,
  oscal: async () => (await import("@modelscript/oscal")).lintOscalWorkspace,
  autosar: async () => (await import("@modelscript/autosar")).lintAutosarWorkspace,
  automationml: async () => (await import("@modelscript/automationml")).lintAutomationMLWorkspace,
  plcopen: async () => (await import("@modelscript/plcopen")).lintPlcopenWorkspace,
  simulink: async () => (await import("@modelscript/simulink")).lintSimulinkWorkspace,

  // Phase 3: CAD, 3D Scenes & General Programming
  usd: async () => (await import("@modelscript/usd")).lintUsdWorkspace,
  urdf: async () => (await import("@modelscript/urdf")).lintUrdfWorkspace,
  scad: async () => (await import("@modelscript/scad")).lintScadWorkspace,
  c: async () => (await import("@modelscript/c")).lintCWorkspace,
  fortran: async () => (await import("@modelscript/fortran")).lintFortranWorkspace,
  ampl: async () => (await import("@modelscript/ampl")).lintAmplWorkspace,

  // Phase 4: Subsurface, Thermal & Computational Biology
  modflow: async () => (await import("@modelscript/modflow")).lintModflowWorkspace,
  "hec-ras": async () => (await import("@modelscript/hec-ras")).lintHecRasWorkspace,
  eclipse: async () => (await import("@modelscript/eclipse")).lintEclipseWorkspace,
  intersect: async () => (await import("@modelscript/intersect")).lintIntersectWorkspace,
  tnavigator: async () => (await import("@modelscript/tnavigator")).lintTNavigatorWorkspace,
  cmg: async () => (await import("@modelscript/cmg")).lintCmgWorkspace,
  nexus: async () => (await import("@modelscript/nexus")).lintNexusWorkspace,
  energyplus: async () => (await import("@modelscript/energyplus")).lintEnergyPlusWorkspace,
  topas: async () => (await import("@modelscript/topas")).lintTopasWorkspace,
  cellml: async () => (await import("@modelscript/cellml")).lintCellmlWorkspace,
  antimony: async () => (await import("@modelscript/antimony")).lintAntimonyWorkspace,
  sedml: async () => (await import("@modelscript/sedml")).lintSedmlWorkspace,
  sbol: async () => (await import("@modelscript/sbol")).lintSbolWorkspace,
};

export const SUPPORTED_WORKSPACE_LINTER_LANGUAGES: readonly string[] = Object.keys(WORKSPACE_LINTER_LOADERS);

const CROSS_DOMAIN_WORKSPACE_LINTER_LANGS = new Set(["psse", "pscad", "reqif", "sysml2"]);
const BIND_C_EXTENSIONS_C = [".c", ".h"];
const BIND_C_EXTENSIONS_FORTRAN = [".f", ".f90", ".f95", ".f03", ".f08"];

function hasExtension(uri: string, exts: readonly string[]): boolean {
  const low = uri.toLowerCase();
  return exts.some((ext) => low.endsWith(ext));
}

export async function lintPolyglotBindCWorkspace(
  workspaceDocs: WorkspaceDocumentInput,
  options?: { tier?: "fast" | "deep" | "formal" },
): Promise<WorkspaceLintDiagnostic[]> {
  const { collectWorkspaceDocuments } = await import("@modelscript/runtime");
  const docs = collectWorkspaceDocuments(workspaceDocs);
  const cEntries: Array<{ uri: string; source: string }> = [];
  const fortranEntries: Array<{ uri: string; source: string }> = [];

  for (const [uri, text] of docs) {
    if (hasExtension(uri, BIND_C_EXTENSIONS_C)) {
      cEntries.push({ uri, source: text });
    } else if (hasExtension(uri, BIND_C_EXTENSIONS_FORTRAN)) {
      fortranEntries.push({ uri, source: text });
    }
  }

  if (cEntries.length === 0 || fortranEntries.length === 0) return [];

  const [
    { extractBindCCPrototypes, verifyCWorkspace },
    { extractFortranBindCRoutines, verifyFortranWorkspace },
    { verifyBindCBoundary },
  ] = await Promise.all([import("@modelscript/c"), import("@modelscript/fortran"), import("@modelscript/formal")]);

  const cPrototypes = cEntries.flatMap((entry) => extractBindCCPrototypes(entry.source, entry.uri));
  const fortranRoutines = fortranEntries.flatMap((entry) => extractFortranBindCRoutines(entry.source, entry.uri));
  if (cPrototypes.length === 0 || fortranRoutines.length === 0) return [];

  let cSummaries: Awaited<ReturnType<typeof verifyCWorkspace>>["summaries"] | undefined;
  let fortranSummaries: Awaited<ReturnType<typeof verifyFortranWorkspace>>["summaries"] | undefined;
  if (options?.tier === "formal") {
    try {
      cSummaries = verifyCWorkspace(cEntries).summaries;
    } catch {
      // Best-effort cross-file summary extraction
    }
    try {
      fortranSummaries = verifyFortranWorkspace(fortranEntries).summaries;
    } catch {
      // Best-effort cross-file summary extraction
    }
  }

  const bindCDiags = verifyBindCBoundary(fortranRoutines, cPrototypes, {
    ...(cSummaries ? { cSummaries } : {}),
    ...(fortranSummaries ? { fortranSummaries } : {}),
  });

  const cUriByProtoName = new Map<string, string>();
  for (const cp of cPrototypes) {
    if (cp.uri) cUriByProtoName.set(cp.name, cp.uri);
  }

  return bindCDiags.map((d) => {
    const relatedUri = cUriByProtoName.get(d.bindCName);
    return {
      uri: d.uri ?? fortranEntries[0]!.uri,
      code: d.code,
      rule: d.code.toLowerCase().replace(/_/g, "-"),
      severity: d.severity,
      message: d.message,
      ...(d.line !== undefined ? { line: d.line, column: 1 } : {}),
      ...(relatedUri
        ? {
            relatedUri,
            relatedMessage: `C prototype '${d.bindCName}' declared here`,
          }
        : {}),
    };
  });
}

export function hasWorkspaceLinter(langId: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(WORKSPACE_LINTER_LOADERS, langId) ||
    CROSS_DOMAIN_WORKSPACE_LINTER_LANGS.has(langId)
  );
}

/**
 * Runs the registered multi-file workspace linter for `langId` across `workspace`
 * and returns raw `WorkspaceLintDiagnostic` items (for CLI / MCP / LSP callers).
 */
export async function lintWorkspaceByLanguage(
  langId: string,
  workspace: WorkspaceDocumentInput,
  rootUri?: string,
  options?: { tier?: "fast" | "deep" | "formal" },
): Promise<WorkspaceLintDiagnostic[]> {
  const loader = WORKSPACE_LINTER_LOADERS[langId];
  if (!loader) return [];
  const linter = await loader();
  const results = [...(await linter(workspace, rootUri, options))];
  if (langId === "c" || langId === "fortran") {
    results.push(...(await lintPolyglotBindCWorkspace(workspace, options)));
  }
  return results;
}

function toDiagnosticSeverity(sev: WorkspaceLintDiagnostic["severity"]): DiagnosticSeverity {
  if (sev === "error") return DiagnosticSeverity.Error;
  if (sev === "warning") return DiagnosticSeverity.Warning;
  return DiagnosticSeverity.Information;
}

function normalizeUri(uri: string): string {
  return uri.replace(/^([a-z0-9+-]+):\/{0,3}/i, "$1:///");
}

const MAX_CROSS_DOMAIN_PARSE_CACHE_ENTRIES = 64;
const rawParseCache = new Map<string, { text: string; value: unknown }>();
const dyrParseCache = new Map<string, { text: string; value: unknown }>();
const seqParseCache = new Map<string, { text: string; value: unknown }>();
const pscxParseCache = new Map<string, { text: string; value: unknown }>();
const xmlParseCache = new Map<string, { text: string; value: unknown }>();

function getOrParseCached<T>(
  cache: Map<string, { text: string; value: unknown }>,
  uri: string,
  text: string,
  parseFn: (src: string) => T,
): T {
  const existing = cache.get(uri);
  if (existing && existing.text === text) {
    return existing.value as T;
  }
  const value = parseFn(text);
  if (cache.size >= MAX_CROSS_DOMAIN_PARSE_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(uri, { text, value });
  return value;
}

/**
 * Cross-language RMS <-> EMT drift linter (`X7001`, `X7003`) comparing co-located
 * PSS/E `.raw` power-flow models against PSCAD `.pscx` EMT schematics in the workspace.
 */
export async function lintPssePscadCrossDomain(
  workspaceDocs: WorkspaceDocumentInput,
): Promise<WorkspaceLintDiagnostic[]> {
  const { collectWorkspaceDocuments } = await import("@modelscript/runtime");
  const docs = collectWorkspaceDocuments(workspaceDocs);
  const rawEntries: Array<[string, string]> = [];
  const dyrEntries: Array<[string, string]> = [];
  const seqEntries: Array<[string, string]> = [];
  const pscxEntries: Array<[string, string]> = [];
  const fmuXmlEntries: Array<[string, string]> = [];
  const reqifEntries: Array<[string, string]> = [];
  const sysmlEntries: Array<[string, string]> = [];

  for (const [uri, text] of docs) {
    const low = uri.toLowerCase();
    if (low.endsWith(".raw")) rawEntries.push([uri, text]);
    else if (low.endsWith(".dyr")) dyrEntries.push([uri, text]);
    else if (low.endsWith(".seq")) seqEntries.push([uri, text]);
    else if (low.endsWith(".pscx")) pscxEntries.push([uri, text]);
    else if (low.endsWith("modeldescription.xml")) fmuXmlEntries.push([uri, text]);
    else if (low.endsWith(".reqif")) reqifEntries.push([uri, text]);
    else if (low.endsWith(".sysml")) sysmlEntries.push([uri, text]);
  }
  const hasPssePscad = rawEntries.length > 0 && pscxEntries.length > 0;
  const hasPscadFmu = pscxEntries.length > 0 && fmuXmlEntries.length > 0;
  const hasReqs =
    (reqifEntries.length > 0 || sysmlEntries.length > 0) && (rawEntries.length > 0 || pscxEntries.length > 0);
  if (!hasPssePscad && !hasPscadFmu && !hasReqs) return [];

  const [{ parseRaw, parseDyr, parseSeq }, { parsePscx, extractEmtNetlist }, { parseXml }] = await Promise.all([
    import("@modelscript/psse"),
    import("@modelscript/pscad"),
    import("@modelscript/dsl/xml"),
  ]);

  const rawCases = rawEntries.flatMap(([uri, txt]) => {
    try {
      return [{ uri, parsed: getOrParseCached(rawParseCache, uri, txt, parseRaw) }];
    } catch {
      return [];
    }
  });
  const dyrRecords = dyrEntries.flatMap(([uri, txt]) => {
    try {
      return getOrParseCached(dyrParseCache, uri, txt, parseDyr).records;
    } catch {
      return [];
    }
  });
  const seqXfmrs = seqEntries.flatMap(([uri, txt]) => {
    try {
      return getOrParseCached(seqParseCache, uri, txt, parseSeq).transformers;
    } catch {
      return [];
    }
  });
  const pscadCases = pscxEntries.flatMap(([uri, txt]) => {
    try {
      const cached = getOrParseCached(pscxParseCache, uri, txt, (t) => {
        const project = parsePscx(t);
        return { project, netlist: extractEmtNetlist(project) };
      });
      return [{ uri, project: cached.project, netlist: cached.netlist }];
    } catch {
      return [];
    }
  });

  const diagnostics: WorkspaceLintDiagnostic[] = [];

  // Map PSS/E SEQ zero-sequence transformer connection codes to PSCAD vector group strings
  const seqCcToVectorGroup = (cc: number): "Yg-Yg" | "Yg-D" | "D-Yg" | "D-D" | undefined => {
    if (cc === 2 || cc === 12) return "Yg-Yg";
    if (cc === 4 || cc === 14) return "Yg-D";
    if (cc === 8) return "D-Yg";
    if (cc === 5) return "D-D";
    return undefined;
  };

  for (const pc of pscadCases) {
    const emtFreq = pc.project.settings.frequencyHz;
    for (const rc of rawCases) {
      const rmsFreq = rc.parsed.header.basfrq;
      if (emsFinite(emtFreq) && emsFinite(rmsFreq) && Math.abs(emtFreq - rmsFreq) > 0.5) {
        diagnostics.push({
          uri: pc.uri,
          code: "X7001",
          rule: "psse-pscad-poi-thevenin-drift",
          severity: "warning",
          message: `RMS↔EMT frequency drift: PSCAD '${pc.project.name}' uses ${emtFreq} Hz while PSS/E '${rc.uri}' uses ${rmsFreq} Hz.`,
          relatedUri: rc.uri,
          relatedMessage: `PSS/E case '${rc.uri}' declares base frequency ${rmsFreq} Hz`,
        } as WorkspaceLintDiagnostic);
      }

      // X7001: Compare named POI buses in PSS/E against PSCAD AC source bus base kV
      for (const src of pc.netlist.sources) {
        if (src.dc) continue;
        const emtBus = pc.netlist.buses.get(src.bus);
        if (!emtBus) continue;
        for (const rmsBus of rc.parsed.buses.values()) {
          const rmsName = rmsBus.name.trim().toLowerCase();
          const emtName = emtBus.name.trim().toLowerCase();
          const srcName = src.name.trim().toLowerCase();
          if (rmsName && (emtName === rmsName || srcName === rmsName) && rmsBus.baseKv > 0 && emtBus.baseKv > 0) {
            const relKvDiff = Math.abs(emtBus.baseKv - rmsBus.baseKv) / rmsBus.baseKv;
            if (relKvDiff > 0.05) {
              diagnostics.push({
                uri: pc.uri,
                code: "X7001",
                rule: "psse-pscad-poi-thevenin-drift",
                severity: "warning",
                message: `RMS↔EMT POI base kV drift at '${rmsBus.name.trim()}': PSCAD uses ${emtBus.baseKv} kV vs PSS/E ${rmsBus.baseKv} kV.`,
              });
            }
          }
        }
      }

      // X7002: Compare PSS/E IBR plant rating / REEC_A Kqv/deadband against PSCAD EMT IBRs
      const dyrIbrBuses = new Set(
        dyrRecords
          .filter((r) => {
            const m = r.model.toUpperCase();
            return m.startsWith("REEC") || m.startsWith("REGC") || m.startsWith("REPC");
          })
          .map((r) => r.ibus),
      );
      if (
        dyrIbrBuses.size > 0 &&
        (pc.netlist.fmuInstances.length > 0 || (pc.netlist.converterBridges?.length ?? 0) > 0)
      ) {
        const rmsIbrMva = rc.parsed.generators
          .filter((g) => g.stat === 1 && dyrIbrBuses.has(g.i) && g.mbase > 0)
          .reduce((acc, g) => acc + g.mbase, 0);
        const emtIbrMva =
          pc.netlist.fmuInstances.reduce((acc, f) => acc + Math.max(0, f.ratedMva), 0) +
          (pc.netlist.converterBridges ?? []).reduce((acc, b) => acc + Math.max(0, b.ratedMva), 0);
        if (rmsIbrMva > 0 && emtIbrMva > 0 && Math.abs(emtIbrMva - rmsIbrMva) / rmsIbrMva > 0.05) {
          diagnostics.push({
            uri: pc.uri,
            code: "X7002",
            rule: "psse-pscad-ibr-plant-rating-and-droop-drift",
            severity: "warning",
            message: `RMS↔EMT IBR plant MVA rating drift: PSCAD total ${emtIbrMva.toFixed(1)} MVA vs PSS/E DYR IBR total ${rmsIbrMva.toFixed(1)} MVA.`,
          });
        }
        const reec = dyrRecords.find((r) => r.model.toUpperCase().startsWith("REEC"));
        if (reec && reec.namedParams["Kqv"] !== undefined) {
          for (const cmp of pc.project.rootModule.components) {
            if (cmp.disabled) continue;
            const kqvRaw = cmp.parameters["Kqv"] ?? cmp.parameters["kqv"];
            if (kqvRaw === undefined) continue;
            const emtKqv = Number(kqvRaw);
            const rmsKqv = reec.namedParams["Kqv"]!;
            if (Number.isFinite(emtKqv) && rmsKqv > 0 && Math.abs(emtKqv - rmsKqv) / Math.max(1e-6, rmsKqv) > 0.1) {
              diagnostics.push({
                uri: pc.uri,
                code: "X7002",
                rule: "psse-pscad-ibr-plant-rating-and-droop-drift",
                severity: "warning",
                message: `RMS↔EMT IBR reactive droop Kqv drift on '${cmp.instanceName || cmp.id}': PSCAD Kqv=${emtKqv} vs PSS/E ${reec.model} Kqv=${rmsKqv}.`,
              });
            }
          }
        }
      }

      // X7003: Compare named transformers (MVA rating, leakage reactance & .seq vector group drift)
      for (const emtXf of pc.netlist.transformers) {
        for (const rmsXf of rc.parsed.transformers) {
          const rName = rmsXf.name.trim().toLowerCase();
          const eName = emtXf.id.toLowerCase();
          if (!rName || (!eName.includes(rName) && !rName.includes(eName))) continue;
          const rmsMva = rmsXf.sbase12 > 0 ? rmsXf.sbase12 : rc.parsed.header.sbase;
          if (rmsMva > 0 && emtXf.mvaRating > 0 && Math.abs(emtXf.mvaRating - rmsMva) / rmsMva > 0.05) {
            diagnostics.push({
              uri: pc.uri,
              code: "X7003",
              rule: "psse-pscad-transformer-winding-and-tap-drift",
              severity: "warning",
              message: `RMS↔EMT transformer rating drift on '${rmsXf.name.trim()}': PSCAD ${emtXf.mvaRating} MVA vs PSS/E ${rmsMva} MVA.`,
            });
          }
          if (
            rmsXf.x12 > 0 &&
            emtXf.leakageReactancePu > 0 &&
            Math.abs(emtXf.leakageReactancePu - rmsXf.x12) / rmsXf.x12 > 0.1
          ) {
            diagnostics.push({
              uri: pc.uri,
              code: "X7003",
              rule: "psse-pscad-transformer-winding-and-tap-drift",
              severity: "warning",
              message: `RMS↔EMT transformer leakage reactance drift on '${rmsXf.name.trim()}': PSCAD ${emtXf.leakageReactancePu} pu vs PSS/E ${rmsXf.x12} pu.`,
            });
          }
          const matchingSeq = seqXfmrs.find(
            (sx) => sx.i === rmsXf.i && sx.j === rmsXf.j && sx.ckt.trim() === rmsXf.ckt.trim(),
          );
          if (matchingSeq) {
            const seqVec = seqCcToVectorGroup(matchingSeq.cc);
            if (seqVec && seqVec !== emtXf.windingConnection) {
              diagnostics.push({
                uri: pc.uri,
                code: "X7003",
                rule: "psse-pscad-transformer-winding-and-tap-drift",
                severity: "warning",
                message: `RMS↔EMT transformer vector group drift on '${rmsXf.name.trim()}': PSCAD '${emtXf.windingConnection}' vs PSS/E .seq CC=${matchingSeq.cc} ('${seqVec}').`,
              });
            }
          }
        }
      }
    }

    // X7004: FMU modelDescription.xml communication step & port unit validation against PSCAD timeStepUs
    const emtDtUs = pc.project.settings.timeStepUs;
    for (const [fmuUri, fmuXml] of fmuXmlEntries) {
      const xmlDoc = getOrParseCached(xmlParseCache, fmuUri, fmuXml, parseXml);
      if (!xmlDoc.root) continue;
      const findAttr = (el: typeof xmlDoc.root, attrName: string): string | undefined =>
        el.attributes.find((a: { name: string; value: string }) => a.name === attrName)?.value;

      const expEl = xmlDoc.root.children.find((c: { name: string }) => c.name === "DefaultExperiment");
      if (expEl && emtDtUs > 0) {
        const stepStr = findAttr(expEl, "stepSize");
        const stepSec = stepStr !== undefined ? Number(stepStr) : NaN;
        if (Number.isFinite(stepSec) && stepSec > 0) {
          const fmuStepUs = stepSec * 1e6;
          const ratio = fmuStepUs / emtDtUs;
          if (fmuStepUs < 0.9 * emtDtUs || (ratio >= 1 && Math.abs(ratio - Math.round(ratio)) > 0.05)) {
            diagnostics.push({
              uri: pc.uri,
              code: "X7004",
              rule: "fmu-co-sim-port-unit-and-step-mismatch",
              severity: "warning",
              message: `FMU '${fmuUri}' DefaultExperiment stepSize=${fmuStepUs.toFixed(1)} us is incompatible with PSCAD time step Δt=${emtDtUs} us (must be an integer multiple >= Δt).`,
              relatedUri: fmuUri,
              relatedMessage: `FMU modelDescription declares stepSize=${fmuStepUs.toFixed(1)} us`,
            } as WorkspaceLintDiagnostic);
          }
        }
      }

      const modelVarsEl = xmlDoc.root.children.find((c: { name: string }) => c.name === "ModelVariables");
      if (modelVarsEl && pc.netlist.fmuInstances.length > 0) {
        for (const sv of modelVarsEl.children) {
          if (sv.name !== "ScalarVariable") continue;
          const varName = findAttr(sv, "name") ?? "";
          const causality = findAttr(sv, "causality") ?? "";
          const realEl = sv.children.find((c: { name: string }) => c.name === "Real");
          const unit = realEl ? (findAttr(realEl, "unit") ?? "") : "";
          const lowUnit = unit.toLowerCase();
          const lowVar = varName.toLowerCase();
          if (
            (causality === "input" || causality === "output") &&
            (lowVar.endsWith("_pu") || lowVar.endsWith("pu")) &&
            (lowUnit === "v" || lowUnit === "kv" || lowUnit === "w" || lowUnit === "mw")
          ) {
            diagnostics.push({
              uri: pc.uri,
              code: "X7004",
              rule: "fmu-co-sim-port-unit-and-step-mismatch",
              severity: "warning",
              message: `FMU variable '${varName}' (${causality}) declares SI unit '${unit}' contradicting per-unit signal naming.`,
              relatedUri: fmuUri,
              relatedMessage: `FMU ScalarVariable '${varName}' declared with unit='${unit}'`,
            } as WorkspaceLintDiagnostic);
          }
        }
      }
    }
  }

  // X7005: Verify .reqif (parsed via @modelscript/dsl/xml) & .sysml interconnection requirements against workspace models
  if (reqifEntries.length > 0 || sysmlEntries.length > 0) {
    const reqClauses: Array<{ uri: string; text: string }> = [];
    for (const [rUri, rXml] of reqifEntries) {
      const xmlDoc = getOrParseCached(xmlParseCache, rUri, rXml, parseXml);
      const visit = (el: NonNullable<typeof xmlDoc.root>) => {
        for (const a of el.attributes) {
          if (a.name.toUpperCase() === "THE-VALUE" && a.value.trim().length > 0) {
            reqClauses.push({ uri: rUri, text: a.value.trim() });
          }
        }
        if (el.text.trim().length > 0 && el.name.toUpperCase().includes("THE-VALUE")) {
          reqClauses.push({ uri: rUri, text: el.text.trim() });
        }
        for (const ch of el.children) visit(ch);
      };
      if (xmlDoc.root) visit(xmlDoc.root);
    }
    for (const [sUri, sTxt] of sysmlEntries) {
      for (const line of sTxt.split("\n")) {
        const t = line.trim();
        if (t.length > 0) reqClauses.push({ uri: sUri, text: t });
      }
    }

    const extractNumberAfter = (lowerText: string, marker: string): number | undefined => {
      const idx = lowerText.indexOf(marker);
      if (idx < 0) return undefined;
      let rest = lowerText.slice(idx + marker.length).trimStart();
      if (rest.startsWith(">=")) rest = rest.slice(2).trimStart();
      else if (rest.startsWith("=")) rest = rest.slice(1).trimStart();
      let numStr = "";
      for (const ch of rest) {
        if ((ch >= "0" && ch <= "9") || ch === ".") numStr += ch;
        else break;
      }
      const val = Number(numStr);
      return numStr.length > 0 && Number.isFinite(val) ? val : undefined;
    };

    for (const clause of reqClauses) {
      const low = clause.text.toLowerCase();
      // Check frequency constraints ("60 hz" / "50 hz") against workspace PSCAD & PSS/E models
      const reqFreq =
        low.includes("60 hz") || low.includes("60hz")
          ? 60
          : low.includes("50 hz") || low.includes("50hz")
            ? 50
            : undefined;
      if (reqFreq !== undefined) {
        for (const pc of pscadCases) {
          if (emsFinite(pc.project.settings.frequencyHz) && Math.abs(pc.project.settings.frequencyHz - reqFreq) > 0.5) {
            diagnostics.push({
              uri: pc.uri,
              code: "X7005",
              rule: "reqif-sysml-grid-requirement-unverified",
              severity: "warning",
              message: `Requirement (${clause.uri}) specifies ${reqFreq} Hz nominal frequency, violated by PSCAD '${pc.project.name}' (${pc.project.settings.frequencyHz} Hz).`,
              relatedUri: clause.uri,
              relatedMessage: `Source requirement specifying ${reqFreq} Hz`,
            } as WorkspaceLintDiagnostic);
          }
        }
        for (const rc of rawCases) {
          if (emsFinite(rc.parsed.header.basfrq) && Math.abs(rc.parsed.header.basfrq - reqFreq) > 0.5) {
            diagnostics.push({
              uri: rc.uri,
              code: "X7005",
              rule: "reqif-sysml-grid-requirement-unverified",
              severity: "warning",
              message: `Requirement (${clause.uri}) specifies ${reqFreq} Hz nominal frequency, violated by PSS/E '${rc.uri}' (${rc.parsed.header.basfrq} Hz).`,
              relatedUri: clause.uri,
              relatedMessage: `Source requirement specifying ${reqFreq} Hz`,
            } as WorkspaceLintDiagnostic);
          }
        }
      }

      // Check minimum SCR requirement ("scr >= X" or "scr = X") against workspace PSCAD / PSS/E IBR cases
      const reqScr = extractNumberAfter(low, "scr");
      if (reqScr !== undefined && reqScr > 0) {
        for (const pc of pscadCases) {
          const ibrMva =
            pc.netlist.fmuInstances.reduce((a, f) => a + Math.max(0, f.ratedMva), 0) +
            (pc.netlist.converterBridges ?? []).reduce((a, b) => a + Math.max(0, b.ratedMva), 0);
          if (ibrMva <= 0) continue;
          let minSrcScr = Infinity;
          for (const s of pc.netlist.sources) {
            if (s.dc) continue;
            const z = Math.hypot(s.rSourceOhm ?? 0, 2 * Math.PI * (s.frequencyHz || 60) * (s.lSourceH ?? 0));
            const kv = pc.netlist.buses.get(s.bus)?.baseKv || s.vPeakKv || 230;
            if (z > 1e-4) minSrcScr = Math.min(minSrcScr, (kv * kv) / z / ibrMva);
          }
          const noImpedanceSource = !Number.isFinite(minSrcScr) && pc.netlist.sources.length > 0;
          if ((Number.isFinite(minSrcScr) && minSrcScr < reqScr) || noImpedanceSource) {
            diagnostics.push({
              uri: pc.uri,
              code: "X7005",
              rule: "reqif-sysml-grid-requirement-unverified",
              severity: "warning",
              message: Number.isFinite(minSrcScr)
                ? `Requirement (${clause.uri}) requires SCR >= ${reqScr}, but PSCAD '${pc.project.name}' only achieves SCR=${minSrcScr.toFixed(2)}.`
                : `Requirement (${clause.uri}) requires SCR >= ${reqScr}, but PSCAD '${pc.project.name}' sources omit explicit Thévenin impedance for verification.`,
              relatedUri: clause.uri,
              relatedMessage: `Source requirement requiring SCR >= ${reqScr}`,
            } as WorkspaceLintDiagnostic);
          }
        }
      }
    }
  }

  return diagnostics;
}

function emsFinite(v: number): boolean {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

interface IndexedDocLines {
  text: string;
  lines: string[];
  lineStarts: number[];
}

function indexDocumentLines(text: string): IndexedDocLines {
  const lines: string[] = [];
  const lineStarts: number[] = [0];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      const end = i > start && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
      lines.push(text.slice(start, end));
      start = i + 1;
      lineStarts.push(start);
    }
  }
  lines.push(text.slice(start));
  return { text, lines, lineStarts };
}

function positionAtOffset(lineStarts: number[], offset: number): { line: number; character: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, character: Math.max(0, offset - lineStarts[line]!) };
}

function isSpanTokenChar(ch: string): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || ch === "_";
}

function findWorkspaceDocText(workspaceDocs: Record<string, string>, targetUri: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(workspaceDocs, targetUri)) {
    return workspaceDocs[targetUri];
  }
  const normTarget = normalizeUri(targetUri);
  for (const [k, v] of Object.entries(workspaceDocs)) {
    if (normalizeUri(k) === normTarget) return v;
  }
  return undefined;
}

function findFirstNonEmptyLineRange(indexed: IndexedDocLines | null): {
  start: { line: number; character: number };
  end: { line: number; character: number };
} {
  if (indexed) {
    for (let i = 0; i < indexed.lines.length; i++) {
      const line = indexed.lines[i]!;
      const trimmedEnd = line.trimEnd().length;
      if (trimmedEnd > 0) {
        let firstNonWs = 0;
        while (firstNonWs < trimmedEnd && (line[firstNonWs] === " " || line[firstNonWs] === "\t")) {
          firstNonWs++;
        }
        if (trimmedEnd > firstNonWs) {
          return {
            start: { line: i, character: firstNonWs },
            end: { line: i, character: trimmedEnd },
          };
        }
      }
    }
  }
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
}

function findQuotedIdentifierRange(
  indexed: IndexedDocLines,
  message: string,
): { start: { line: number; character: number }; end: { line: number; character: number } } | null {
  const quoteRe = /'([^'\r\n]+)'/g;
  for (const match of message.matchAll(quoteRe)) {
    const token = match[1];
    if (!token) continue;
    const checkStart = isSpanTokenChar(token[0]!);
    const checkEnd = isSpanTokenChar(token[token.length - 1]!);
    let idx = indexed.text.indexOf(token);
    while (idx !== -1) {
      const beforeOk = !checkStart || idx === 0 || !isSpanTokenChar(indexed.text[idx - 1]!);
      const afterPos = idx + token.length;
      const afterOk = !checkEnd || afterPos === indexed.text.length || !isSpanTokenChar(indexed.text[afterPos]!);
      if (beforeOk && afterOk) {
        const start = positionAtOffset(indexed.lineStarts, idx);
        const end = positionAtOffset(indexed.lineStarts, idx + token.length);
        if (end.line > start.line || end.character > start.character) {
          return { start, end };
        }
      }
      idx = indexed.text.indexOf(token, idx + 1);
    }
  }
  return null;
}

function resolveWorkspaceDiagnosticRangeIndexed(
  d: WorkspaceLintDiagnostic,
  indexedDoc: IndexedDocLines | null,
): { start: { line: number; character: number }; end: { line: number; character: number } } {
  if (d.line === undefined) {
    if (indexedDoc) {
      const quotedRange = findQuotedIdentifierRange(indexedDoc, d.message);
      if (quotedRange) return quotedRange;
    }
    return findFirstNonEmptyLineRange(indexedDoc);
  }

  const startLine = Math.max(0, d.line - 1);
  const startChar = Math.max(0, (d.column ?? 1) - 1);
  const endLine = d.endLine !== undefined ? Math.max(startLine, d.endLine - 1) : startLine;
  let endChar =
    d.endColumn !== undefined ? Math.max(endLine === startLine ? startChar : 0, d.endColumn - 1) : startChar;

  if (d.endColumn === undefined || (endLine === startLine && endChar <= startChar)) {
    const lineText = indexedDoc?.lines[startLine];
    if (lineText !== undefined) {
      if (startChar < lineText.length && isSpanTokenChar(lineText[startChar]!)) {
        let tokEnd = startChar;
        while (tokEnd < lineText.length && isSpanTokenChar(lineText[tokEnd]!)) tokEnd++;
        endChar = tokEnd;
      } else {
        const trimmedEnd = lineText.trimEnd().length;
        endChar = trimmedEnd > startChar ? trimmedEnd : startChar + 1;
      }
    }
    if (endLine === startLine && endChar <= startChar) {
      endChar = startChar + 1;
    }
  }

  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

/**
 * Resolves a non-empty LSP range for a `WorkspaceLintDiagnostic` against optional `sourceText`.
 */
export function resolveWorkspaceDiagnosticRange(
  d: WorkspaceLintDiagnostic,
  sourceText?: string,
): { start: { line: number; character: number }; end: { line: number; character: number } } {
  return resolveWorkspaceDiagnosticRangeIndexed(d, sourceText !== undefined ? indexDocumentLines(sourceText) : null);
}

/**
 * Runs the registered multi-file workspace linter for `langId` (if any) across
 * `workspaceDocs` and appends non-duplicate diagnostics targeting `rootUri`.
 */
export async function runWorkspaceLinterForDocument(
  langId: string,
  workspaceDocs: Record<string, string>,
  rootUri: string,
  existingDiagnostics: Diagnostic[],
): Promise<void> {
  const loader = WORKSPACE_LINTER_LOADERS[langId];
  const runCrossDomain = CROSS_DOMAIN_WORKSPACE_LINTER_LANGS.has(langId);
  if (!loader && !runCrossDomain) return;

  const wsDiags: WorkspaceLintDiagnostic[] = [];
  if (loader) {
    const linter = await loader();
    const fastTierOpts = langId === "psse" || langId === "pscad" ? { tier: "fast" as const } : undefined;
    wsDiags.push(...(await linter(workspaceDocs, rootUri, fastTierOpts)));
  }
  if (runCrossDomain) {
    wsDiags.push(...(await lintPssePscadCrossDomain(workspaceDocs)));
  }
  if (langId === "c" || langId === "fortran") {
    wsDiags.push(...(await lintPolyglotBindCWorkspace(workspaceDocs, { tier: "formal" })));
  }
  const normRoot = normalizeUri(rootUri);
  const rootText = findWorkspaceDocText(workspaceDocs, rootUri);
  const indexedRoot = rootText !== undefined ? indexDocumentLines(rootText) : null;

  for (const d of wsDiags) {
    const diagUri = d.uri ? normalizeUri(d.uri) : normRoot;
    if (diagUri !== normRoot) continue;

    const codeStr = String(d.code);
    const stripCodePrefix = (msg: string): string =>
      msg.startsWith(`[${codeStr}] `) ? msg.slice(codeStr.length + 3) : msg;
    const normMsg = stripCodePrefix(d.message);
    const alreadyPresent = existingDiagnostics.some(
      (ex) => String(ex.code ?? "") === codeStr && stripCodePrefix(ex.message) === normMsg,
    );
    if (alreadyPresent) continue;

    const range = resolveWorkspaceDiagnosticRangeIndexed(d, indexedRoot);

    const relUri = (d as { relatedUri?: string; relatedMessage?: string }).relatedUri;
    const relMsg = (d as { relatedUri?: string; relatedMessage?: string }).relatedMessage;
    const relText = relUri ? findWorkspaceDocText(workspaceDocs, relUri) : undefined;
    const relRange = findFirstNonEmptyLineRange(relText !== undefined ? indexDocumentLines(relText) : null);
    existingDiagnostics.push({
      severity: toDiagnosticSeverity(d.severity),
      range,
      code: d.code,
      message: d.message,
      source: langId,
      ...(relUri
        ? {
            relatedInformation: [
              {
                location: {
                  uri: relUri,
                  range: relRange,
                },
                message: relMsg || `Counterpart artifact '${relUri.split(/[\\/]/).pop() || relUri}'`,
              },
            ],
          }
        : {}),
    });
  }
}
