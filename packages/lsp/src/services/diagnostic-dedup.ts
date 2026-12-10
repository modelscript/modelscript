// SPDX-License-Identifier: AGPL-3.0-or-later

import { getModelicaErrorCodeDef } from "@modelscript/modelica";
import { Diagnostic, DiagnosticRelatedInformation, DiagnosticSeverity, DiagnosticTag } from "vscode-languageserver";

function isDigitsOnly(s: string): boolean {
  if (!s) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function normalizeRuleToken(s: string): string {
  return s.toLowerCase().replaceAll("-", "").replaceAll("_", "");
}

function parseMPrefixedCodeNumber(raw: string): number | null {
  const digits = raw.startsWith("M") || raw.startsWith("m") ? raw.slice(1) : raw;
  return isDigitsOnly(digits) ? Number(digits) : null;
}

export interface DiagnosticPluginLike {
  languageDef?:
    | {
        errorCodes?: Record<string | number, unknown> | undefined;
      }
    | undefined;
}

export interface PluginErrorCodeDef {
  code?: number | undefined;
  rule?: string | undefined;
  severity?: string | undefined;
  message?: ((...args: string[]) => string) | undefined;
}

function asRuleDef(raw: unknown): PluginErrorCodeDef | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as { rule?: unknown; code?: unknown; severity?: unknown; message?: unknown };
  return {
    rule: typeof rec.rule === "string" ? rec.rule : undefined,
    code: typeof rec.code === "number" ? rec.code : undefined,
    severity: typeof rec.severity === "string" ? rec.severity : undefined,
    message: typeof rec.message === "function" ? (rec.message as (...args: string[]) => string) : undefined,
  };
}

/**
 * Resolves an error code definition from the active language plugin's `errorCodes`
 * (supporting both numeric-keyed and name-keyed maps), falling back to Modelica's
 * error table only for Modelica/ModelScript or when no language plugin is known.
 */
export function lookupPluginErrorCodeDef(
  plugin: (DiagnosticPluginLike & { id?: string | undefined }) | null | undefined,
  codeOrRule: string | number,
  langId?: string,
): PluginErrorCodeDef | undefined {
  const errorCodes = plugin?.languageDef?.errorCodes;
  if (errorCodes) {
    const direct = asRuleDef(errorCodes[codeOrRule]);
    if (direct) return direct;
    for (const val of Object.values(errorCodes)) {
      const def = asRuleDef(val);
      if (!def) continue;
      if (typeof codeOrRule === "number" && def.code === codeOrRule) return def;
      if (typeof codeOrRule === "string" && def.rule === codeOrRule) return def;
    }
  }
  const effectiveLang = (langId || plugin?.id || "").toLowerCase();
  if (!effectiveLang || effectiveLang === "modelica" || effectiveLang === "modelscript") {
    return asRuleDef(getModelicaErrorCodeDef(codeOrRule));
  }
  return undefined;
}

/**
 * Normalizes 4-digit Modelica diagnostic codes (`2002`, `4154`, `"4154"`) to `"MXXXX"`
 * display format (`"M2002"`, `"M4154"`), while leaving non-Modelica or already-prefixed
 * codes untouched.
 */
export function normalizeModelicaDiagnosticCode(
  code: string | number | undefined,
  langId: string,
): string | number | undefined {
  if (code === undefined || code === null) return undefined;
  const normLang = langId.toLowerCase();
  if (normLang !== "modelica" && normLang !== "modelscript") return code;
  if (typeof code === "number" && Number.isInteger(code) && code >= 1000 && code <= 9999) {
    return `M${code}`;
  }
  if (typeof code === "string" && /^\d{4}$/.test(code)) {
    return `M${code}`;
  }
  return code;
}

/**
 * Canonical error code information extracted from diagnostic code or lint name.
 */
export function extractCanonicalErrorInfo(
  code: string | number | undefined,
  lintName?: string,
  plugin?: (DiagnosticPluginLike & { id?: string | undefined }) | null,
): { codeNum?: number | undefined; ruleName?: string | undefined; raw: string } {
  const raw = String(code ?? lintName ?? "").trim();
  if (!raw) return { raw: "" };

  if (typeof code === "number") {
    const def = lookupPluginErrorCodeDef(plugin, code);
    const rule = def?.rule ? normalizeRuleToken(def.rule) : undefined;
    return { codeNum: code, ruleName: rule, raw };
  }

  const num = parseMPrefixedCodeNumber(raw);
  if (num !== null) {
    const def = lookupPluginErrorCodeDef(plugin, num);
    const rule = def?.rule ? normalizeRuleToken(def.rule) : undefined;
    return { codeNum: num, ruleName: rule, raw };
  }

  const normalizedRule = normalizeRuleToken(raw);
  const def = lookupPluginErrorCodeDef(plugin, raw);
  if (def && def.code !== undefined) {
    return {
      codeNum: def.code,
      ruleName: def.rule ? normalizeRuleToken(def.rule) : normalizedRule,
      raw,
    };
  }

  return { ruleName: normalizedRule, raw };
}

/**
 * Line-indexed lookup table for fast semantic diagnostic deduplication/merging.
 * Avoids O(n^2) scans over existing diagnostics while preserving insertion-order matching.
 */
export class SemanticDiagnosticLineIndex {
  private readonly byLine = new Map<number, Diagnostic[]>();
  private readonly multiLine: Diagnostic[] = [];

  constructor(initial?: Diagnostic[]) {
    if (initial) {
      for (const d of initial) this.add(d);
    }
  }

  add(diag: Diagnostic): void {
    const startLine = diag.range.start.line;
    const endLine = diag.range.end.line;
    if (endLine - startLine > 16) {
      this.multiLine.push(diag);
      return;
    }
    for (let line = startLine; line <= endLine; line++) {
      let bucket = this.byLine.get(line);
      if (!bucket) {
        bucket = [];
        this.byLine.set(line, bucket);
      }
      bucket.push(diag);
    }
  }

  updateRange(diag: Diagnostic, prevStartLine: number, prevEndLine: number): void {
    const nextStart = diag.range.start.line;
    const nextEnd = diag.range.end.line;
    if (nextStart === prevStartLine && nextEnd === prevEndLine) return;
    if (nextEnd - nextStart > 16) {
      if (prevEndLine - prevStartLine <= 16) {
        this.multiLine.push(diag);
      }
      return;
    }
    for (let line = nextStart; line <= nextEnd; line++) {
      if (line >= prevStartLine && line <= prevEndLine) continue;
      let bucket = this.byLine.get(line);
      if (!bucket) {
        bucket = [];
        this.byLine.set(line, bucket);
      }
      bucket.push(diag);
    }
  }

  candidatesFor(incoming: Diagnostic, existingList: Diagnostic[]): Diagnostic[] {
    const startLine = incoming.range.start.line;
    const endLine = incoming.range.end.line;
    if (endLine - startLine > 16) return existingList;
    if (startLine === endLine && this.multiLine.length === 0) {
      return this.byLine.get(startLine) ?? [];
    }
    const seen = new Set<Diagnostic>();
    const out: Diagnostic[] = [];
    for (let line = startLine; line <= endLine; line++) {
      const bucket = this.byLine.get(line);
      if (!bucket) continue;
      for (const d of bucket) {
        if (!seen.has(d)) {
          seen.add(d);
          out.push(d);
        }
      }
    }
    for (const d of this.multiLine) {
      if (!seen.has(d)) {
        seen.add(d);
        out.push(d);
      }
    }
    return out;
  }
}

/**
 * Deduplicate or merge a semantic diagnostic into an existing diagnostics list.
 * Returns true if the diagnostic was merged or recognized as a duplicate.
 */
export function tryDeduplicateOrMergeSemanticDiagnostic(
  existingList: Diagnostic[],
  incoming: Diagnostic,
  plugin?: DiagnosticPluginLike | null,
  lineIndex?: SemanticDiagnosticLineIndex,
): boolean {
  const incomingInfo = extractCanonicalErrorInfo(incoming.code, undefined, plugin);
  const candidates = lineIndex ? lineIndex.candidatesFor(incoming, existingList) : existingList;

  for (const existing of candidates) {
    const sameLine = existing.range.start.line === incoming.range.start.line;
    const linesOverlap =
      Math.max(existing.range.start.line, incoming.range.start.line) <=
      Math.min(existing.range.end.line, incoming.range.end.line);

    if (!sameLine && !linesOverlap) continue;

    const existingInfo = extractCanonicalErrorInfo(existing.code, undefined, plugin);
    const codesMatch =
      (existingInfo.codeNum !== undefined &&
        incomingInfo.codeNum !== undefined &&
        existingInfo.codeNum === incomingInfo.codeNum) ||
      (existingInfo.ruleName !== undefined &&
        incomingInfo.ruleName !== undefined &&
        existingInfo.ruleName === incomingInfo.ruleName) ||
      (existingInfo.raw.length > 0 &&
        incomingInfo.raw.length > 0 &&
        existingInfo.raw.toLowerCase() === incomingInfo.raw.toLowerCase());

    const charOverlap =
      Math.max(existing.range.start.character, incoming.range.start.character) <=
      Math.min(existing.range.end.character, incoming.range.end.character);

    const charAdjacent =
      Math.abs(existing.range.start.character - incoming.range.start.character) <= 15 ||
      Math.abs(existing.range.end.character - incoming.range.end.character) <= 15;

    let isMatch = false;
    if (codesMatch) {
      const existingGeneric =
        !existing.message ||
        existing.message.startsWith("Linter Rule ") ||
        existing.message.startsWith("Linter rule ") ||
        existing.message === "Syntax Error";
      const incomingGeneric =
        !incoming.message || incoming.message.startsWith("Linter Rule ") || incoming.message.startsWith("Linter rule ");
      const existingStem = existing.message.replace(/\.$/, "");
      const incomingStem = incoming.message.replace(/\.$/, "");
      const messageCompatible =
        existing.message === incoming.message ||
        existingGeneric ||
        incomingGeneric ||
        (existingStem.length > 0 && incoming.message.startsWith(existingStem)) ||
        (incomingStem.length > 0 && existing.message.startsWith(incomingStem));
      if (charOverlap || ((sameLine || charAdjacent) && messageCompatible)) {
        isMatch = true;
      }
    } else if (charOverlap) {
      if (existing.message === incoming.message) {
        isMatch = true;
      } else {
        const m1 = existing.message.toLowerCase();
        const m2 = incoming.message.toLowerCase();
        if (
          (m1.startsWith("type mismatch") && m2.startsWith("type mismatch")) ||
          (m1.startsWith("variable") && m2.startsWith("variable")) ||
          (m1.startsWith("duplicate") && m2.startsWith("duplicate")) ||
          (m1.startsWith("syntax error") && m2.startsWith("syntax error"))
        ) {
          isMatch = true;
        }
      }
    }

    if (isMatch) {
      const prevStartLine = existing.range.start.line;
      const prevEndLine = existing.range.end.line;

      const existingIsGeneric =
        !existing.message ||
        existing.message.startsWith("Linter Rule ") ||
        existing.message.startsWith("Linter rule ") ||
        existing.message === "Syntax Error";

      const incomingIsSpecific =
        incoming.message &&
        !incoming.message.startsWith("Linter Rule ") &&
        !incoming.message.startsWith("Linter rule ");

      if (existingIsGeneric && incomingIsSpecific) {
        existing.message = incoming.message;
        if (incoming.code !== undefined) existing.code = incoming.code;
        existing.range = incoming.range;
      } else if (incomingIsSpecific && incoming.message.length > existing.message.length) {
        existing.message = incoming.message;
        if (incoming.code) existing.code = incoming.code;
      }

      if (incoming.severity === DiagnosticSeverity.Error) {
        existing.severity = DiagnosticSeverity.Error;
      }

      if (
        existing.range.start.line === existing.range.end.line &&
        existing.range.end.character - existing.range.start.character <= 1 &&
        incoming.range.end.character - incoming.range.start.character > 1
      ) {
        existing.range = incoming.range;
      }

      mergeDiagnosticMetadataInPlace(existing, incoming);

      if (lineIndex) {
        lineIndex.updateRange(existing, prevStartLine, prevEndLine);
      }

      return true;
    }
  }

  return false;
}

function mergeTags(a?: DiagnosticTag[], b?: DiagnosticTag[]): DiagnosticTag[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  const merged = new Set<DiagnosticTag>();
  if (a) for (const t of a) merged.add(t);
  if (b) for (const t of b) merged.add(t);
  return merged.size > 0 ? Array.from(merged) : undefined;
}

function mergeRelatedInfo(
  a?: DiagnosticRelatedInformation[],
  b?: DiagnosticRelatedInformation[],
): DiagnosticRelatedInformation[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  const out: DiagnosticRelatedInformation[] = [];
  const seen = new Set<string>();
  for (const list of [a, b]) {
    if (!list) continue;
    for (const item of list) {
      const key = `${item.location.uri}:${item.location.range.start.line}:${item.location.range.start.character}:${item.message}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function mergeDiagnosticMetadataInPlace(target: Diagnostic, donor: Diagnostic): void {
  const tags = mergeTags(target.tags, donor.tags);
  if (tags) target.tags = tags;
  const rel = mergeRelatedInfo(target.relatedInformation, donor.relatedInformation);
  if (rel) target.relatedInformation = rel;
  if (!target.codeDescription && donor.codeDescription) {
    target.codeDescription = donor.codeDescription;
  }
  if (donor.data && typeof donor.data === "object") {
    const tData = target.data && typeof target.data === "object" ? (target.data as Record<string, unknown>) : {};
    target.data = { ...(donor.data as Record<string, unknown>), ...tData };
  }
}

function rangeSpanSize(d: Diagnostic): number {
  const lines = d.range.end.line - d.range.start.line;
  return lines * 10000 + (d.range.end.character - d.range.start.character);
}

function getSemanticCategory(d: Diagnostic): string | null {
  const rule =
    typeof (d.data as { rule?: unknown } | undefined)?.rule === "string"
      ? String((d.data as { rule: string }).rule).toLowerCase()
      : "";
  const code = String(d.code ?? "").toLowerCase();
  const combined = `${rule} ${code}`;
  if (/unreachable/.test(combined)) return "unreachable-code";
  if (/dead[-_]?code|misra_2_2/.test(combined)) return "dead-code";
  if (/unused[-_]?var/.test(combined)) return "unused-variable";
  return null;
}

const SYNTAX_ERROR_CODES = new Set(["1001", "1002", "M1001", "M1002", "S1001", "S1002", "MSC-SYNTAX-ERROR", "ERROR"]);

function isSyntaxErrorDiagnostic(d: Diagnostic): boolean {
  const msg = String(d.message ?? "")
    .trim()
    .toLowerCase();
  if (msg.startsWith("syntax error") || msg.startsWith("expected ")) {
    return true;
  }
  if (d.code !== undefined && SYNTAX_ERROR_CODES.has(String(d.code).toUpperCase())) {
    return true;
  }
  return false;
}

function isGenericSyntaxMessage(message: string | undefined): boolean {
  const m = String(message ?? "")
    .trim()
    .toLowerCase();
  return m === "syntax error" || m === "syntax error detected in source file.";
}

/**
 * Clean deduplication pass over a list of diagnostics to remove exact or shadowed duplicates.
 */
export function deduplicateAllDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  const result: Diagnostic[] = [];
  const startBuckets = new Map<string, number[]>();
  const startLineBuckets = new Map<number, number[]>();

  for (const d of diagnostics) {
    const startKey = `${d.range.start.line}:${d.range.start.character}`;
    const bucket = startBuckets.get(startKey);
    let isDup = false;

    if (bucket) {
      for (const idx of bucket) {
        const existing = result[idx]!;
        const sameEnd =
          existing.range.end.line === d.range.end.line && existing.range.end.character === d.range.end.character;

        if (sameEnd) {
          if (existing.message === d.message) {
            const merged = { ...existing };
            mergeDiagnosticMetadataInPlace(merged, d);
            result[idx] = merged;
            isDup = true;
            break;
          }
          const existingIsGeneric = existing.message === "Syntax Error" || existing.message === "Syntax error";
          const dIsGeneric = d.message === "Syntax Error" || d.message === "Syntax error";
          if (existingIsGeneric && !dIsGeneric) {
            const merged = { ...d };
            mergeDiagnosticMetadataInPlace(merged, existing);
            result[idx] = merged;
            isDup = true;
            break;
          }
          if (!existingIsGeneric && dIsGeneric) {
            const merged = { ...existing };
            mergeDiagnosticMetadataInPlace(merged, d);
            result[idx] = merged;
            isDup = true;
            break;
          }
        }

        // Collapse overlapping syntax errors at the exact same start position (e.g. "Syntax Error: Unexpected '1'"
        // vs "Syntax Error: Unexpected '1', expected 'identifier', ..."), keeping the more specific message.
        if (isSyntaxErrorDiagnostic(existing) && isSyntaxErrorDiagnostic(d)) {
          const existingGeneric = isGenericSyntaxMessage(existing.message);
          const dGeneric = isGenericSyntaxMessage(d.message);
          const pickIncoming =
            (existingGeneric && !dGeneric) ||
            (existingGeneric === dGeneric && String(d.message ?? "").length > String(existing.message ?? "").length);
          const chosen = pickIncoming ? { ...d } : { ...existing };
          const other = pickIncoming ? existing : d;
          if (chosen.code === undefined && other.code !== undefined) {
            chosen.code = other.code;
          }
          if (
            chosen.range.end.line === other.range.end.line &&
            other.range.end.character > chosen.range.end.character
          ) {
            chosen.range = { ...chosen.range, end: other.range.end };
          }
          mergeDiagnosticMetadataInPlace(chosen, other);
          result[idx] = chosen;
          isDup = true;
          break;
        }

        if (
          existing.code !== undefined &&
          d.code !== undefined &&
          String(existing.code) === String(d.code) &&
          existing.message === d.message
        ) {
          const merged = { ...existing };
          mergeDiagnosticMetadataInPlace(merged, d);
          result[idx] = merged;
          isDup = true;
          break;
        }
      }
    }

    // Collapse overlapping diagnostics on the same start line that share a canonical semantic category
    // (e.g., C `UNREACHABLE_CODE` and `MISRA_2_1_UNREACHABLE_CODE`), keeping the wider span & merged metadata.
    if (!isDup) {
      const cat = getSemanticCategory(d);
      if (cat) {
        const lineBucket = startLineBuckets.get(d.range.start.line);
        if (lineBucket) {
          for (const idx of lineBucket) {
            const existing = result[idx]!;
            if (getSemanticCategory(existing) === cat) {
              const pickIncoming = rangeSpanSize(d) > rangeSpanSize(existing);
              const chosen = pickIncoming ? { ...d } : { ...existing };
              const other = pickIncoming ? existing : d;
              if (
                chosen.severity === DiagnosticSeverity.Hint &&
                other.severity &&
                other.severity !== DiagnosticSeverity.Hint
              ) {
                chosen.severity = other.severity;
              }
              mergeDiagnosticMetadataInPlace(chosen, other);
              result[idx] = chosen;
              isDup = true;
              break;
            }
          }
        }
      }
    }

    if (!isDup) {
      const nextIdx = result.length;
      result.push(d);
      if (bucket) {
        bucket.push(nextIdx);
      } else {
        startBuckets.set(startKey, [nextIdx]);
      }
      const lineBucket = startLineBuckets.get(d.range.start.line);
      if (lineBucket) {
        lineBucket.push(nextIdx);
      } else {
        startLineBuckets.set(d.range.start.line, [nextIdx]);
      }
    }
  }
  return result;
}
