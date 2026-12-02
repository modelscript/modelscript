// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectWorkspaceDocuments,
  collectXmlElementsFromWasm,
  resolveRelativeUri,
  type PolyglotModelSource,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { verifyPscadPolyglotDrift } from "../analysis/advanced-formal-emt.js";
import { getMasterComponentSchema } from "../catalog/master-library-schemas.js";
import { registeredExternalDefinitions } from "../model/workspace-registry.js";
import { extractEmtNetlist } from "../netlist/emt-netlist.js";
import { parsePscx } from "../parser/pscx-parser.js";
import { lintPscx } from "./index.js";

function pscadOffsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: clamped - lineStart + 1 };
}

/**
 * Performs multi-file PSCAD/EMTDC workspace linting across `.pscx` projects,
 * `.pslx` library definitions, and external Fortran/C companion sources.
 */
export function lintPscadWorkspace(
  workspace: WorkspaceDocumentInput,
  rootUri?: string,
  options?: { tier?: "fast" | "deep" | "formal" },
): WorkspaceLintDiagnostic[] {
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;

  const libraryDefs = new Set<string>();
  const pscxEntries: Array<[string, string]> = [];

  for (const [uri, xml] of entries) {
    if (uri.toLowerCase().endsWith(".pslx")) {
      for (const el of collectXmlElementsFromWasm(xml)) {
        const defName = el.attrs["name"];
        if (el.tagName.toLowerCase() === "definition" && defName) {
          libraryDefs.add(defName);
        }
      }
    } else if (uri.toLowerCase().endsWith(".pscx") || uri === rootUri || entries.length === 1) {
      pscxEntries.push([uri, xml]);
    }
  }

  for (const [uri, xml] of pscxEntries) {
    if (!xml.trim()) continue;
    let project: ReturnType<typeof parsePscx>;
    try {
      project = parsePscx(xml);
    } catch {
      continue;
    }
    for (const d of lintPscx(project, { tier: options?.tier ?? "fast" })) {
      diagnostics.push({
        uri,
        code: d.code,
        rule: d.rule,
        severity: d.severity,
        message: d.message,
        line: d.line,
        column: d.column,
        endLine: d.endLine,
        endColumn: d.endColumn,
        ...(d.tags ? { tags: d.tags } : {}),
      });
    }

    // Check referenced external source files (Fortran/C companions or library paths)
    for (const el of collectXmlElementsFromWasm(xml)) {
      const tag = el.tagName.toLowerCase();
      if (tag !== "file" && tag !== "sourcefile" && tag !== "library") continue;
      const refPath = el.attrs["path"] ?? el.attrs["src"] ?? el.attrs["name"];
      if (refPath && /\.(?:f|f90|for|c|pslx)$/i.test(refPath) && !resolveRelativeUri(uri, refPath, docs)) {
        const startPos = pscadOffsetToLineCol(xml, el.start);
        const endPos = pscadOffsetToLineCol(xml, Math.max(el.start + 1, el.end));
        diagnostics.push({
          uri,
          code: "M6020",
          rule: "missing-pscad-external-file",
          severity: "warning",
          message: `PSCAD project references external file '${refPath}', which is not present in the workspace.`,
          line: startPos.line,
          column: startPos.column,
          endLine: endPos.line,
          endColumn: endPos.column,
        });
      }
    }

    // Check component definitions against project definitions, submodules, loaded .pslx libraries, and workspace registry
    const extDefs = registeredExternalDefinitions();
    const BUILTIN_BARE_DEFS = new Set([
      "bus",
      "wire",
      "graphframe",
      "sticky",
      "annotate",
      "divider",
      "label",
      "pgb",
      "tline",
      "cable",
    ]);
    const modules = [project.rootModule, ...project.subModules.values()];
    for (const mod of modules) {
      for (const cmp of mod.components) {
        const defName = cmp.definitionName;
        if (!defName) continue;
        const colonIdx = defName.indexOf(":");
        const ns = colonIdx >= 0 ? defName.slice(0, colonIdx) : "";
        const shortName = colonIdx >= 0 ? defName.slice(colonIdx + 1) : defName;
        if (ns.toLowerCase() === "master") continue;
        if (colonIdx < 0 && BUILTIN_BARE_DEFS.has(shortName.toLowerCase())) continue;
        if (project.definitions?.has(defName) || project.definitions?.has(shortName)) continue;
        if (project.subModules?.has(defName) || project.subModules?.has(shortName)) continue;
        if (libraryDefs.has(defName) || libraryDefs.has(shortName)) continue;
        if (ns && extDefs?.(ns, shortName)) continue;
        if (getMasterComponentSchema(defName) || getMasterComponentSchema(shortName)) continue;
        if (colonIdx >= 0 || libraryDefs.size > 0) {
          diagnostics.push({
            uri,
            code: "M6021",
            rule: "unresolved-component-definition",
            severity: "warning",
            message: `Component '${cmp.instanceName || cmp.id}' references definition '${defName}', which is not found in the project or loaded .pslx libraries.`,
            line: cmp.line,
            column: cmp.column,
            endLine: cmp.line,
            endColumn:
              cmp.endColumn ??
              (cmp.column !== undefined ? cmp.column + Math.max(1, (cmp.instanceName || cmp.id).length) : undefined),
          });
        }
      }
    }
  }

  // Formal tier: Cross-project parameter drift check (M6088) when multiple .pscx projects exist in the workspace
  if (options?.tier === "formal" && pscxEntries.length >= 2) {
    const validNets: Array<{ uri: string; net: ReturnType<typeof extractEmtNetlist> }> = [];
    for (const [entryUri, entryXml] of pscxEntries) {
      if (!entryXml.trim()) continue;
      try {
        validNets.push({ uri: entryUri, net: extractEmtNetlist(parsePscx(entryXml)) });
      } catch {
        // Skip unparseable/empty sibling PSCAD files rather than aborting workspace linting
      }
    }
    if (validNets.length >= 2) {
      const primaryUri = validNets[0]!.uri;
      const primaryNet = validNets[0]!.net;
      const otherSources: PolyglotModelSource[] = [];
      for (let i = 1; i < validNets.length; i++) {
        const { uri: otherUri, net: otherNet } = validNets[i]!;
        for (const br of otherNet.branches ?? []) {
          if (Number.isFinite(br.resistanceOhm)) {
            otherSources.push({
              lang: "pscad_alt",
              uri: otherUri,
              component: br.id,
              param: "r",
              value: br.resistanceOhm,
            });
          }
          if (Number.isFinite(br.inductanceH)) {
            otherSources.push({
              lang: "pscad_alt",
              uri: otherUri,
              component: br.id,
              param: "l",
              value: br.inductanceH,
            });
          }
        }
      }
      if (otherSources.length > 0) {
        const primaryXml = docs.get(primaryUri);
        const primaryCmps = new Map<string, { line?: number; column?: number; endColumn?: number }>();
        if (primaryXml) {
          try {
            const pProj = parsePscx(primaryXml);
            for (const m of [pProj.rootModule, ...pProj.subModules.values()]) {
              for (const c of m.components) {
                primaryCmps.set(c.id, {
                  ...(c.line !== undefined ? { line: c.line } : {}),
                  ...(c.column !== undefined ? { column: c.column } : {}),
                  ...(c.endColumn !== undefined ? { endColumn: c.endColumn } : {}),
                });
              }
            }
          } catch {
            // Ignore secondary parse failure here
          }
        }
        for (const d of verifyPscadPolyglotDrift(primaryNet, otherSources)) {
          const loc = d.componentId ? primaryCmps.get(d.componentId) : undefined;
          diagnostics.push({
            uri: primaryUri,
            code: d.code,
            rule: d.rule,
            severity: d.severity,
            message: d.message,
            line: d.line ?? loc?.line,
            column: d.column ?? loc?.column,
            endLine: d.endLine ?? loc?.line,
            endColumn:
              d.endColumn ??
              loc?.endColumn ??
              (loc?.column !== undefined ? loc.column + Math.max(1, d.componentId?.length ?? 1) : undefined),
          });
        }
      }
    }
  }

  return diagnostics;
}
