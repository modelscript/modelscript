// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParserSync } from "@modelscript/ampl/wasm-parser";
import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import {
  collectWorkspaceDocuments,
  groupCstLeavesByLine,
  resolveRelativeUri,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { parseAmplData } from "../parser/ampl-dat-parser.js";
import { parseAmplModel } from "../parser/ampl-mod-parser.js";
import { lintAmpl } from "./ampl-linter.js";

function getAmplWasmParser() {
  return getOrLoadLanguageWasmParser("ampl", import.meta.url, createWasmParserSync);
}

const AMPL_RUN_FILE_COMMANDS = new Set(["model", "data", "include", "commands"]);

interface AmplSpan {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

function findAmplDatDeclSpan(
  parser: ReturnType<typeof getAmplWasmParser>,
  text: string,
  kind: "set" | "param",
  symbolName: string,
): AmplSpan | undefined {
  try {
    const tree = parser.parse(text);
    for (const { tokens } of groupCstLeavesByLine(tree?.rootNode)) {
      for (let i = 0; i < tokens.length - 1; i++) {
        const kw = tokens[i]?.text.toLowerCase();
        if (kw !== kind) continue;
        for (let j = i + 1; j < tokens.length; j++) {
          const tok = tokens[j]!;
          if (tok.text === ":=" || tok.text === ";") break;
          if (tok.text === symbolName) {
            const line = (tok.startPosition?.row ?? 0) + 1;
            const column = (tok.startPosition?.column ?? 0) + 1;
            return {
              line,
              column,
              endLine: line,
              endColumn: column + tok.text.length,
            };
          }
        }
      }
    }
  } catch {
    // Fallback to undefined if CST parsing fails
  }
  return undefined;
}

function extractSymbolSpan(entry: unknown): AmplSpan | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const rec = entry as Record<string, unknown>;
  const range = (rec["range"] ?? rec["span"]) as Record<string, unknown> | undefined;
  if (range && typeof range === "object") {
    const start = range["start"] as Record<string, unknown> | undefined;
    const end = range["end"] as Record<string, unknown> | undefined;
    if (start && typeof start["line"] === "number" && typeof start["column"] === "number") {
      return {
        line: start["line"],
        column: start["column"],
        endLine: typeof end?.["line"] === "number" ? end["line"] : start["line"],
        endColumn: typeof end?.["column"] === "number" ? end["column"] : start["column"] + 1,
      };
    }
    if (typeof range["line"] === "number" && typeof range["column"] === "number") {
      return {
        line: range["line"],
        column: range["column"],
        endLine: typeof range["endLine"] === "number" ? range["endLine"] : range["line"],
        endColumn: typeof range["endColumn"] === "number" ? range["endColumn"] : range["column"] + 1,
      };
    }
  }
  if (typeof rec["line"] === "number" && typeof rec["column"] === "number") {
    return {
      line: rec["line"],
      column: rec["column"],
      endLine: typeof rec["endLine"] === "number" ? rec["endLine"] : rec["line"],
      endColumn: typeof rec["endColumn"] === "number" ? rec["endColumn"] : rec["column"] + 1,
    };
  }
  return undefined;
}

/**
 * Performs multi-file AMPL workspace linting across `.mod` (model), `.dat` (data),
 * and `.run` (command) files, checking `.run` references and verifying `.dat`
 * `param`/`set` assignments against `.mod` declarations.
 */
export function lintAmplWorkspace(workspace: WorkspaceDocumentInput, rootUri?: string): WorkspaceLintDiagnostic[] {
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;

  const declaredSymbols = new Set<string>();
  const datEntries: Array<[string, string]> = [];
  const runEntries: Array<[string, string]> = [];

  for (const [uri, text] of entries) {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".dat")) {
      datEntries.push([uri, text]);
    } else if (lower.endsWith(".run")) {
      runEntries.push([uri, text]);
    } else if (lower.endsWith(".mod") || uri === rootUri || entries.length === 1) {
      try {
        const mod = parseAmplModel(text);
        for (const [name] of mod.sets ?? []) declaredSymbols.add(name);
        for (const [name] of mod.params ?? []) declaredSymbols.add(name);
        for (const [name] of mod.vars ?? []) declaredSymbols.add(name);
        for (const d of lintAmpl(mod)) {
          diagnostics.push({
            uri,
            code: String(d.code),
            rule: d.rule ?? "ampl-lint",
            severity: d.severity,
            message: d.message,
            line: d.range?.start.line,
            column: d.range?.start.column,
            endLine: d.range?.end.line,
            endColumn: d.range?.end.column,
          });
        }
      } catch (err) {
        diagnostics.push({
          uri,
          code: "AMPL1001",
          rule: "ampl-parse-error",
          severity: "error",
          message: err instanceof Error ? err.message : String(err),
          line: 1,
          column: 1,
          endLine: 1,
          endColumn: 2,
        });
      }
    }
  }

  const parser = getAmplWasmParser();
  for (const [uri, text] of datEntries) {
    try {
      const dat = parseAmplData(text);
      if (declaredSymbols.size > 0) {
        for (const [setName, setEntry] of dat.sets?.entries() ?? []) {
          if (!declaredSymbols.has(setName)) {
            const span = extractSymbolSpan(setEntry) ?? findAmplDatDeclSpan(parser, text, "set", setName);
            diagnostics.push({
              uri,
              code: "AMPL3001",
              rule: "undeclared-ampl-dat-symbol",
              severity: "error",
              message: `AMPL .dat assigns set '${setName}', which is not declared in any .mod file.`,
              ...(span ? span : {}),
            });
          }
        }
        for (const [paramName, paramEntry] of dat.params?.entries() ?? []) {
          if (!declaredSymbols.has(paramName)) {
            const span = extractSymbolSpan(paramEntry) ?? findAmplDatDeclSpan(parser, text, "param", paramName);
            diagnostics.push({
              uri,
              code: "AMPL3001",
              rule: "undeclared-ampl-dat-symbol",
              severity: "error",
              message: `AMPL .dat assigns param '${paramName}', which is not declared in any .mod file.`,
              ...(span ? span : {}),
            });
          }
        }
      }
    } catch (err) {
      diagnostics.push({
        uri,
        code: "AMPL1001",
        rule: "ampl-parse-error",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
        line: 1,
        column: 1,
        endLine: 1,
        endColumn: 2,
      });
    }
  }

  for (const [uri, text] of runEntries) {
    const tree = parser.parse(text);
    for (const { tokens } of groupCstLeavesByLine(tree?.rootNode)) {
      const cmd = tokens[0]?.text.toLowerCase();
      if (!cmd || !AMPL_RUN_FILE_COMMANDS.has(cmd)) continue;
      const semiIdx = tokens.findIndex((t, idx) => idx > 0 && t.text === ";");
      const refTokens = semiIdx > 0 ? tokens.slice(1, semiIdx) : tokens.slice(1);
      if (refTokens.length === 0) continue;
      const ref = refTokens
        .map((t) => t.text)
        .join("")
        .replace(/^["']|["']$/g, "");
      if (ref && !resolveRelativeUri(uri, ref, docs)) {
        const firstTok = refTokens[0]!;
        const lastTok = refTokens[refTokens.length - 1]!;
        diagnostics.push({
          uri,
          code: "AMPL3002",
          rule: "unresolved-ampl-run-target",
          severity: "error",
          message: `AMPL .run file references '${ref}', which was not found in the workspace.`,
          line: (firstTok.startPosition?.row ?? 0) + 1,
          column: (firstTok.startPosition?.column ?? 0) + 1,
          endLine: (lastTok.startPosition?.row ?? 0) + 1,
          endColumn: (lastTok.startPosition?.column ?? 0) + lastTok.text.length + 1,
        });
      }
    }
  }

  return diagnostics;
}
