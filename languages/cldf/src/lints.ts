// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  extractCldfTables,
  getChildren,
  getSpan,
  getText,
  lowerCldfJsonCst,
  parseCldfJsonSpanned,
  type GenericSyntaxNode,
  type JsonSpannedValue,
} from "./ast.js";
import { CldfErrorCode } from "./errors.js";

export interface CldfLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const CSVW_CONTEXT_URIS = new Set(["http://www.w3.org/ns/csvw", "https://www.w3.org/ns/csvw"]);

function hasCsvwContext(val: JsonSpannedValue): boolean {
  if (val.kind === "string") {
    return CSVW_CONTEXT_URIS.has(val.value.trim());
  }
  if (val.kind === "array") {
    return val.items.some((item) => item.kind === "string" && CSVW_CONTEXT_URIS.has(item.value.trim()));
  }
  return false;
}

function isValidCldfModuleUri(uri: string): boolean {
  const trimmed = uri.trim();
  return /^https?:\/\/cldf\.clld\.org\//i.test(trimmed);
}

function collectParseErrors(
  rootNode: GenericSyntaxNode,
  sourceText: string | undefined,
  diagnostics: CldfLintDiagnostic[],
): void {
  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const span = getSpan(n);
      diagnostics.push({
        code: CldfErrorCode.PARSE_ERROR.code,
        rule: CldfErrorCode.PARSE_ERROR.rule,
        severity: CldfErrorCode.PARSE_ERROR.severity,
        message: CldfErrorCode.PARSE_ERROR.message(getText(n, sourceText).slice(0, 32)),
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === CldfErrorCode.PARSE_ERROR.code)) {
    const span = getSpan(rootNode);
    diagnostics.push({
      code: CldfErrorCode.PARSE_ERROR.code,
      rule: CldfErrorCode.PARSE_ERROR.rule,
      severity: CldfErrorCode.PARSE_ERROR.severity,
      message: "CLDF JSON syntax error in document.",
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  }
}

/**
 * Validates a lowered `JsonSpannedValue` against CLDF Frictionless Table Schema rules:
 * - `CLDF2001`: Missing or invalid `@context` (must reference `http://www.w3.org/ns/csvw`)
 * - `CLDF2002`: Missing or invalid `dc:conformsTo` CLDF module URI
 * - `CLDF2003`: Missing `tables` array
 * - `CLDF3001`: Invalid `foreignKeys` references pointing to non-existent table `url` or column `name`
 */
export function lintCldfAst(root: JsonSpannedValue | null): CldfLintDiagnostic[] {
  const diagnostics: CldfLintDiagnostic[] = [];
  if (!root || root.kind !== "object") {
    return diagnostics;
  }

  // 1. Validate @context referencing http://www.w3.org/ns/csvw
  const ctxEntry = root.entries.get("@context");
  if (!ctxEntry) {
    diagnostics.push({
      code: CldfErrorCode.MISSING_CONTEXT.code,
      rule: CldfErrorCode.MISSING_CONTEXT.rule,
      severity: CldfErrorCode.MISSING_CONTEXT.severity,
      message: CldfErrorCode.MISSING_CONTEXT.message(
        "missing required '@context' referencing 'http://www.w3.org/ns/csvw'.",
      ),
      startOffset: root.span.startOffset,
      endOffset: root.span.endOffset,
    });
  } else if (!hasCsvwContext(ctxEntry.value)) {
    diagnostics.push({
      code: CldfErrorCode.MISSING_CONTEXT.code,
      rule: CldfErrorCode.MISSING_CONTEXT.rule,
      severity: CldfErrorCode.MISSING_CONTEXT.severity,
      message: CldfErrorCode.MISSING_CONTEXT.message("expected '@context' to reference 'http://www.w3.org/ns/csvw'."),
      startOffset: ctxEntry.value.span.startOffset,
      endOffset: ctxEntry.value.span.endOffset,
    });
  }

  // 2. Validate dc:conformsTo (CLDF module URI)
  const conformsEntry = root.entries.get("dc:conformsTo");
  if (!conformsEntry || conformsEntry.value.kind !== "string" || conformsEntry.value.value.trim().length === 0) {
    const span = conformsEntry ? conformsEntry.pairSpan : root.span;
    diagnostics.push({
      code: CldfErrorCode.MISSING_CONFORMS_TO.code,
      rule: CldfErrorCode.MISSING_CONFORMS_TO.rule,
      severity: CldfErrorCode.MISSING_CONFORMS_TO.severity,
      message: CldfErrorCode.MISSING_CONFORMS_TO.message("missing required 'dc:conformsTo' CLDF module URI."),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  } else if (!isValidCldfModuleUri(conformsEntry.value.value)) {
    diagnostics.push({
      code: CldfErrorCode.MISSING_CONFORMS_TO.code,
      rule: CldfErrorCode.MISSING_CONFORMS_TO.rule,
      severity: CldfErrorCode.MISSING_CONFORMS_TO.severity,
      message: CldfErrorCode.MISSING_CONFORMS_TO.message(
        `expected CLDF module URI under 'http://cldf.clld.org/', got '${conformsEntry.value.value}'.`,
      ),
      startOffset: conformsEntry.value.span.startOffset,
      endOffset: conformsEntry.value.span.endOffset,
    });
  }

  // 3. Validate tables array
  const tablesEntry = root.entries.get("tables");
  if (!tablesEntry || tablesEntry.value.kind !== "array") {
    const span = tablesEntry ? tablesEntry.pairSpan : root.span;
    diagnostics.push({
      code: CldfErrorCode.MISSING_TABLES.code,
      rule: CldfErrorCode.MISSING_TABLES.rule,
      severity: CldfErrorCode.MISSING_TABLES.severity,
      message: CldfErrorCode.MISSING_TABLES.message(),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
    return diagnostics;
  }

  // 4. Index tables by url and validate foreignKeys
  const tables = extractCldfTables(root);
  const tableColumnsByUrl = new Map<string, Set<string>>();
  for (const t of tables) {
    if (t.url) {
      tableColumnsByUrl.set(t.url, new Set(t.columns.map((c) => c.name)));
    }
  }

  for (const table of tables) {
    const localCols = new Set(table.columns.map((c) => c.name));
    for (const fk of table.foreignKeys) {
      for (const localCol of fk.localColumns) {
        if (!localCols.has(localCol)) {
          diagnostics.push({
            code: CldfErrorCode.INVALID_FOREIGN_KEY.code,
            rule: CldfErrorCode.INVALID_FOREIGN_KEY.rule,
            severity: CldfErrorCode.INVALID_FOREIGN_KEY.severity,
            message: CldfErrorCode.INVALID_FOREIGN_KEY.message(
              `local column '${localCol}' does not exist in table '${table.url || "<unnamed>"}'.`,
            ),
            startOffset: fk.span.startOffset,
            endOffset: fk.span.endOffset,
          });
        }
      }

      if (!fk.targetResource) {
        diagnostics.push({
          code: CldfErrorCode.INVALID_FOREIGN_KEY.code,
          rule: CldfErrorCode.INVALID_FOREIGN_KEY.rule,
          severity: CldfErrorCode.INVALID_FOREIGN_KEY.severity,
          message: CldfErrorCode.INVALID_FOREIGN_KEY.message(
            `foreignKey in table '${table.url || "<unnamed>"}' is missing 'reference.resource' table url.`,
          ),
          startOffset: fk.span.startOffset,
          endOffset: fk.span.endOffset,
        });
        continue;
      }

      const targetCols = tableColumnsByUrl.get(fk.targetResource);
      if (!targetCols) {
        const span = fk.resourceSpan ?? fk.span;
        diagnostics.push({
          code: CldfErrorCode.INVALID_FOREIGN_KEY.code,
          rule: CldfErrorCode.INVALID_FOREIGN_KEY.rule,
          severity: CldfErrorCode.INVALID_FOREIGN_KEY.severity,
          message: CldfErrorCode.INVALID_FOREIGN_KEY.message(
            `target table '${fk.targetResource}' does not exist in 'tables'.`,
          ),
          startOffset: span.startOffset,
          endOffset: span.endOffset,
        });
        continue;
      }

      for (const targetCol of fk.targetColumns) {
        if (!targetCols.has(targetCol)) {
          const span = fk.targetColumnsSpan ?? fk.span;
          diagnostics.push({
            code: CldfErrorCode.INVALID_FOREIGN_KEY.code,
            rule: CldfErrorCode.INVALID_FOREIGN_KEY.rule,
            severity: CldfErrorCode.INVALID_FOREIGN_KEY.severity,
            message: CldfErrorCode.INVALID_FOREIGN_KEY.message(
              `column '${targetCol}' does not exist in target table '${fk.targetResource}'.`,
            ),
            startOffset: span.startOffset,
            endOffset: span.endOffset,
          });
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/cldf` WASM GLR CST.
 */
export function lintCldfDocument(rootNode: GenericSyntaxNode, sourceText?: string): CldfLintDiagnostic[] {
  const diagnostics: CldfLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const spanned = lowerCldfJsonCst(rootNode, sourceText);
  if (spanned) {
    diagnostics.push(...lintCldfAst(spanned));
  }
  return diagnostics;
}

/**
 * Parses and lints a raw CLDF metadata JSON string synchronously with exact spans.
 */
export function lintCldfSource(sourceText: string): CldfLintDiagnostic[] {
  try {
    const ast = parseCldfJsonSpanned(sourceText);
    return lintCldfAst(ast);
  } catch (err) {
    return [
      {
        code: CldfErrorCode.PARSE_ERROR.code,
        rule: CldfErrorCode.PARSE_ERROR.rule,
        severity: CldfErrorCode.PARSE_ERROR.severity,
        message: CldfErrorCode.PARSE_ERROR.message(err instanceof Error ? err.message : String(err)),
        startOffset: 0,
        endOffset: sourceText.length,
      },
    ];
  }
}
