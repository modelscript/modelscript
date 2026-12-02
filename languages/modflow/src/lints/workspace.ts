// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/modflow/wasm-parser";
import {
  collectWorkspaceDocuments,
  groupCstLeavesByLine,
  resolveRelativeUri,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { parseModflow } from "../parser/index.js";
import { lintModflow } from "./index.js";

function getModflowWasmParser() {
  return getOrLoadLanguageWasmParser("modflow", import.meta.url, createWasmParserSync);
}

const MODFLOW_NAM_PACKAGES = new Set([
  "DIS",
  "DIS6",
  "NPF",
  "NPF6",
  "IC",
  "IC6",
  "OC",
  "OC6",
  "WEL",
  "WEL6",
  "CHD",
  "CHD6",
  "RCH",
  "RCH6",
  "BAS6",
  "LPF",
  "PCG",
  "SMS",
  "DATA",
]);

/**
 * Performs multi-file MODFLOW workspace linting across `.nam` namefiles and
 * `.dis`/`.bas`/`.wel`/`.npf` package files, verifying referenced package files
 * exist and running `lintModflow`.
 */
export function lintModflowWorkspace(workspace: WorkspaceDocumentInput, rootUri?: string): WorkspaceLintDiagnostic[] {
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;
  const parser = getModflowWasmParser();

  for (const [uri, text] of entries) {
    if (uri.toLowerCase().endsWith(".nam")) {
      const tree = parser.parse(text);
      for (const { tokens } of groupCstLeavesByLine(tree?.rootNode)) {
        const pkg = tokens[0]?.text.toUpperCase();
        if (!pkg || pkg === "BEGIN" || pkg === "END" || !MODFLOW_NAM_PACKAGES.has(pkg)) continue;
        const idx = tokens[1] && /^\d+$/.test(tokens[1].text) ? 2 : 1;
        const refToken = tokens[idx] as
          | {
              text: string;
              startPosition?: { row: number; column: number };
              endPosition?: { row: number; column: number };
            }
          | undefined;
        const ref = refToken?.text.replace(/^["']|["']$/g, "");
        if (ref && !resolveRelativeUri(uri, ref, docs)) {
          const line = (refToken?.startPosition?.row ?? 0) + 1;
          const column = (refToken?.startPosition?.column ?? 0) + 1;
          const endLine = (refToken?.endPosition?.row ?? refToken?.startPosition?.row ?? 0) + 1;
          const endColumn = (refToken?.endPosition?.column ?? column - 1 + (refToken?.text.length ?? ref.length)) + 1;
          diagnostics.push({
            uri,
            code: "MF3001",
            rule: "unresolved-modflow-package-file",
            severity: "error",
            message: `MODFLOW namefile references '${ref}', which was not found in the workspace.`,
            line,
            column,
            endLine,
            endColumn,
          });
        }
      }
    } else if (uri === rootUri || /\.(?:mf|modflow|dis)$/i.test(uri) || entries.length === 1) {
      const model = parseModflow(text);
      for (const d of lintModflow(model)) {
        diagnostics.push({
          uri,
          code: `MF${d.code}`,
          rule: d.rule,
          severity: d.severity,
          message: d.message,
          line: d.line,
          column: d.col,
          endLine: d.endLine,
          endColumn: d.endCol,
        });
      }
    }
  }

  return diagnostics;
}
