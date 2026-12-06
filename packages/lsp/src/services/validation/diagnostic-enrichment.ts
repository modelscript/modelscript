// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  Diagnostic,
  DiagnosticRelatedInformation,
  DiagnosticSeverity,
  DiagnosticTag,
  Range,
} from "vscode-languageserver";
import { splitLinesPreserve } from "./text-helpers.js";

export interface CommentSyntax {
  line?: string;
  block?: [string, string];
}

const HASH_COMMENT_LANGS = new Set([
  "python",
  "yaml",
  "yml",
  "toml",
  "shell",
  "bash",
  "sh",
  "cmake",
  "makefile",
  "gams",
  "ampl",
  "antimony",
  "bngl",
  "cantera",
  "chemkin",
  "doe2",
  "epanet",
  "gaussian",
  "genbank",
  "gtfs",
  "jcamp-dx",
  "modelica-mos",
  "ngspice",
  "r",
  "ruby",
  "perl",
  "tcl",
]);

const DASH_COMMENT_LANGS = new Set(["vhdl", "sql", "lua", "asn1", "ada", "lustre", "haskell", "elm"]);

const PERCENT_COMMENT_LANGS = new Set(["matlab", "octave", "latex", "tex", "erlang", "prolog", "esterel", "bibtex"]);

const BANG_COMMENT_LANGS = new Set([
  "fortran",
  "apdl",
  "landgem",
  "modflow",
  "hec1",
  "hec2",
  "hec-hms",
  "hec-ras",
  "tough",
  "trnsys",
]);

const SEMICOLON_COMMENT_LANGS = new Set(["asm", "lisp", "scheme", "clojure", "ini", "gcode", "ihex", "srec"]);

const XML_COMMENT_LANGS = new Set([
  "xml",
  "html",
  "svg",
  "autosar",
  "cellml",
  "dicom-rt",
  "febio",
  "igtl",
  "jsbsim",
  "lps",
  "magicdraw",
  "opendrive",
  "openscenario",
  "opensim",
  "oscal",
  "plcopen",
  "pscad",
  "reqif",
  "sbml",
  "sbol",
  "sedml",
  "simulink",
  "ssp",
  "three-mf",
  "urdf",
  "automationml",
  "cgmes",
  "owl2",
  "rdf",
]);

/**
 * Returns the canonical line/block comment prefix for a given language ID.
 */
export function getCommentPrefixForLang(langId: string): CommentSyntax {
  const norm = (langId || "").trim().toLowerCase();
  if (HASH_COMMENT_LANGS.has(norm)) return { line: "#" };
  if (DASH_COMMENT_LANGS.has(norm)) return { line: "--" };
  if (PERCENT_COMMENT_LANGS.has(norm)) return { line: "%" };
  if (BANG_COMMENT_LANGS.has(norm)) return { line: "!" };
  if (SEMICOLON_COMMENT_LANGS.has(norm)) return { line: ";" };
  if (XML_COMMENT_LANGS.has(norm)) return { block: ["<!--", "-->"] };
  return { line: "//" };
}

const UNNECESSARY_RULE_RE =
  /^(?:unreachable[-_]?|dead[-_]?code|unused[-_]?|redundant[-_]?|empty[-_](?:block|statement|body|else)|no[-_]op|never[-_](?:used|read|called)|self[-_]assign)|(?:unreachable|unused|dead[-_]code)/i;

const DEPRECATED_RULE_RE = /(?:deprecated|obsolete|legacy[-_]syntax)/i;
const DEPRECATED_MSG_RE = /^\s*deprecated\b|\bis deprecated\b|\bhas been deprecated\b|\bobsolete\b/i;

/**
 * Maps explicit diagnostic tags and convention-based rule/message signals to LSP `DiagnosticTag[]`.
 */
export function mapDiagnosticTags(
  rawTags?: readonly (number | string)[] | null,
  rule?: string | null,
  message?: string | null,
): DiagnosticTag[] | undefined {
  const out = new Set<DiagnosticTag>();

  if (Array.isArray(rawTags)) {
    for (const t of rawTags) {
      if (t === DiagnosticTag.Unnecessary || t === 1 || String(t).toLowerCase() === "unnecessary") {
        out.add(DiagnosticTag.Unnecessary);
      } else if (t === DiagnosticTag.Deprecated || t === 2 || String(t).toLowerCase() === "deprecated") {
        out.add(DiagnosticTag.Deprecated);
      }
    }
  }

  const ruleStr = typeof rule === "string" ? rule.trim() : "";
  if (ruleStr) {
    if (UNNECESSARY_RULE_RE.test(ruleStr)) {
      out.add(DiagnosticTag.Unnecessary);
    }
    if (DEPRECATED_RULE_RE.test(ruleStr)) {
      out.add(DiagnosticTag.Deprecated);
    }
  }

  const msgStr = typeof message === "string" ? message : "";
  if (msgStr && DEPRECATED_MSG_RE.test(msgStr)) {
    out.add(DiagnosticTag.Deprecated);
  }

  return out.size > 0 ? Array.from(out) : undefined;
}

const LEGACY_DIAG_CODE_RE =
  /^(M\d{4}|S\d{4}|X\d{4}|THREAD_[A-Z_]+|POLYGLOT_THREAD_(?:DRIFT|DERIVED_EDIT|CYCLE|CONFLICTING_DRIVERS)|division_by_zero|div_by_zero|math_domain|array_out_of_bounds)$/i;

/**
 * Extracts a lowercase rule slug from `diagnostic.data.rule` if present.
 */
export function getDiagnosticRuleSlug(d: Diagnostic): string | undefined {
  const data = d.data as { rule?: unknown; lintName?: unknown } | undefined;
  if (typeof data?.rule === "string" && data.rule.trim()) {
    return data.rule.trim();
  }
  if (typeof data?.lintName === "string" && data.lintName.trim()) {
    return data.lintName.trim();
  }
  return undefined;
}

/**
 * Ensures `codeDescription` and convention-based `tags` are populated on an LSP `Diagnostic`.
 */
export function enrichDiagnosticMetadata(d: Diagnostic, langId?: string): Diagnostic {
  let next = d;
  const ruleSlug = getDiagnosticRuleSlug(d);
  const inferredTags = mapDiagnosticTags(
    d.tags,
    ruleSlug ?? (typeof d.code === "string" ? d.code : undefined),
    d.message,
  );

  if (inferredTags && (!d.tags || d.tags.length !== inferredTags.length)) {
    next = { ...next, tags: inferredTags };
  }

  if (!next.codeDescription) {
    const dataLang = (next.data as { langId?: unknown } | undefined)?.langId;
    const effectiveLang =
      typeof dataLang === "string" && dataLang.trim()
        ? dataLang.trim().toLowerCase()
        : (langId || next.source || "general").trim().toLowerCase();
    const isModelicaFamily =
      effectiveLang === "modelica" || effectiveLang === "modelscript" || effectiveLang === "general";
    const codeStr =
      typeof next.code === "number"
        ? isModelicaFamily
          ? `M${next.code}`
          : String(next.code)
        : next.code !== undefined && next.code !== null && String(next.code).trim() !== ""
          ? String(next.code).trim()
          : "";
    if (codeStr && LEGACY_DIAG_CODE_RE.test(codeStr)) {
      const anchor = codeStr.startsWith("S") ? "sysml2" : "modelica";
      next = {
        ...next,
        codeDescription: {
          href: `https://modelscript.org/reference/linter-rules?rule=${encodeURIComponent(codeStr)}#${anchor}`,
        },
      };
    } else if (ruleSlug || codeStr) {
      const target = ruleSlug || codeStr;
      next = {
        ...next,
        codeDescription: {
          href: `https://modelscript.org/reference/linter-rules?rule=${encodeURIComponent(target)}#${encodeURIComponent(effectiveLang)}`,
        },
      };
    }
  }

  return next;
}

export interface SeverityProfileConfig {
  lintProfile?: "default" | "relaxed" | "strict" | "misra" | undefined;
  unnecessaryAsHint?: boolean | undefined;
}

/**
 * Applies user severity profile (`relaxed` / `unnecessaryAsHint` or `strict` / `misra`)
 * to diagnostics tagged `Unnecessary` or `Deprecated`.
 */
export function applySeverityProfile(d: Diagnostic, config: SeverityProfileConfig): Diagnostic {
  const tags = d.tags;
  if (!tags || tags.length === 0) return d;

  const hasUnnecessary = tags.includes(DiagnosticTag.Unnecessary);
  const hasDeprecated = tags.includes(DiagnosticTag.Deprecated);

  if (config.unnecessaryAsHint === true || config.lintProfile === "relaxed") {
    if (
      hasUnnecessary &&
      (d.severity === DiagnosticSeverity.Warning || d.severity === DiagnosticSeverity.Information)
    ) {
      return { ...d, severity: DiagnosticSeverity.Hint };
    }
  } else if (config.lintProfile === "strict" || config.lintProfile === "misra") {
    if (
      (hasUnnecessary || hasDeprecated) &&
      (d.severity === DiagnosticSeverity.Hint || d.severity === DiagnosticSeverity.Information)
    ) {
      return { ...d, severity: DiagnosticSeverity.Warning };
    }
  }

  return d;
}

function isSyntaxLikeDiagnostic(d: Diagnostic): boolean {
  const code = String(d.code ?? "").toUpperCase();
  const rule = (getDiagnosticRuleSlug(d) ?? "").toLowerCase();
  if (
    code === "1001" ||
    code === "1002" ||
    code === "M1001" ||
    code === "M1002" ||
    code === "S1001" ||
    code === "S1002" ||
    code === "MSC-SYNTAX-ERROR" ||
    code.startsWith("XML-") ||
    code.endsWith("1001") ||
    rule === "parse-error" ||
    rule === "syntax-error"
  ) {
    return true;
  }
  const msg = (d.message ?? "").toLowerCase();
  return msg.startsWith("syntax error") || msg.startsWith("parse error");
}

/**
 * Suppresses cascading non-syntax semantic diagnostics on or immediately adjacent to
 * syntax-error line spans (`[syn.start.line, syn.end.line + 1]`), keeping diagnostics elsewhere in the file.
 */
export function filterCascadingSyntaxSubtreeDiagnostics(
  semanticDiags: Diagnostic[],
  syntaxDiags: Diagnostic[],
): Diagnostic[] {
  if (!syntaxDiags || syntaxDiags.length === 0 || semanticDiags.length === 0) {
    return semanticDiags;
  }
  return semanticDiags.filter((d) => {
    if (isSyntaxLikeDiagnostic(d)) return true;
    const dLine = d.range.start.line;
    for (const syn of syntaxDiags) {
      if (dLine >= syn.range.start.line && dLine <= syn.range.end.line + 1) {
        return false;
      }
    }
    return true;
  });
}

interface ParsedSuppressionDirective {
  kind: "next-line" | "line";
  directiveLine: number;
  targetLine: number;
  rules: Set<string> | null; // null = wildcard (suppress all on target line)
  range: Range;
  matched: boolean;
}

const SUPPRESSION_DIRECTIVE_RE = /(?:\/\/|#|;|%|!|--|\/\*|<!--)\s*modelscript-disable-(next-line|line)\b(.*)$/;

function normalizeRuleMatchToken(token: string): string {
  return token.trim().toLowerCase();
}

function doesDirectiveMatchDiagnostic(directive: ParsedSuppressionDirective, d: Diagnostic): boolean {
  if (d.code === "unused-suppression") return false;
  if (d.range.start.line !== directive.targetLine) return false;
  if (directive.rules === null) return true;

  const candidates = new Set<string>();
  const data = d.data as { rule?: unknown; lintName?: unknown } | undefined;
  if (typeof data?.rule === "string" && data.rule.trim()) {
    candidates.add(normalizeRuleMatchToken(data.rule));
  }
  if (typeof data?.lintName === "string" && data.lintName.trim()) {
    candidates.add(normalizeRuleMatchToken(data.lintName));
  }
  if (d.code !== undefined && d.code !== null) {
    const codeStr = String(d.code).trim().toLowerCase();
    if (codeStr) {
      candidates.add(codeStr);
      if (typeof d.code === "number") {
        candidates.add(`m${d.code}`);
      } else if (/^m\d+$/i.test(codeStr)) {
        candidates.add(codeStr.slice(1));
      }
    }
  }

  for (const c of candidates) {
    if (directive.rules.has(c)) return true;
  }
  return false;
}

/**
 * Applies inline `modelscript-disable-next-line` and `modelscript-disable-line` comment
 * directives and emits `Unnecessary` hint diagnostics on unused directives (when there are no syntax errors).
 */
export function applyInlineSuppressions(
  diagnostics: Diagnostic[],
  text: string,
  langId: string,
  _uri?: string,
  hasSyntaxErrors?: boolean,
): Diagnostic[] {
  if (!text || !text.includes("modelscript-disable-")) {
    return diagnostics;
  }

  const lines = splitLinesPreserve(text);
  const directives: ParsedSuppressionDirective[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!;
    if (!lineText.includes("modelscript-disable-")) continue;
    const m = SUPPRESSION_DIRECTIVE_RE.exec(lineText);
    if (!m) continue;

    const kind = m[1] === "next-line" ? "next-line" : "line";
    const targetLine = kind === "next-line" ? i + 1 : i;
    const rawRest = (m[2] ?? "").replace(/\*\/\s*$|-->\s*$/, "").trim();
    const ruleTokens = rawRest
      .split(/[\s,]+/)
      .map((s) => normalizeRuleMatchToken(s))
      .filter((s) => Boolean(s) && s !== "--" && s !== "*/" && s !== "-->");

    const startChar = m.index;
    const endChar = lineText.length;

    directives.push({
      kind,
      directiveLine: i,
      targetLine,
      rules: ruleTokens.length > 0 ? new Set(ruleTokens) : null,
      range: {
        start: { line: i, character: startChar },
        end: { line: i, character: Math.max(startChar + 1, endChar) },
      },
      matched: false,
    });
  }

  if (directives.length === 0) {
    return diagnostics;
  }

  const byTargetLine = new Map<number, ParsedSuppressionDirective[]>();
  for (const dir of directives) {
    let bucket = byTargetLine.get(dir.targetLine);
    if (!bucket) {
      bucket = [];
      byTargetLine.set(dir.targetLine, bucket);
    }
    bucket.push(dir);
  }

  const kept: Diagnostic[] = [];
  for (const d of diagnostics) {
    const candidates = byTargetLine.get(d.range.start.line);
    if (!candidates) {
      kept.push(d);
      continue;
    }
    let suppressed = false;
    for (const dir of candidates) {
      if (doesDirectiveMatchDiagnostic(dir, d)) {
        dir.matched = true;
        suppressed = true;
      }
    }
    if (!suppressed) {
      kept.push(d);
    }
  }

  const docHasSyntaxErrors =
    hasSyntaxErrors ??
    diagnostics.some((d) => {
      const c = String(d.code ?? "").toUpperCase();
      return c === "1001" || c === "1002" || c === "M1001" || c === "M1002" || c === "S1001" || c === "S1002";
    });

  if (!docHasSyntaxErrors) {
    for (const dir of directives) {
      if (!dir.matched) {
        const ruleDesc = dir.rules ? ` (${Array.from(dir.rules).join(", ")})` : "";
        kept.push({
          severity: DiagnosticSeverity.Hint,
          tags: [DiagnosticTag.Unnecessary],
          range: dir.range,
          code: "unused-suppression",
          source: "modelscript",
          message: `Unused 'modelscript-disable-${dir.kind}' directive${ruleDesc}.`,
          data: { rule: "unused-suppression", langId },
        });
      }
    }
  }

  return kept;
}

/**
 * Normalizes a list of raw related locations into LSP `DiagnosticRelatedInformation[]`.
 */
export function normalizeRelatedInformation(
  rawRelated:
    | ReadonlyArray<{
        message: string;
        uri?: string | undefined;
        range?: Range | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        column?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
        endColumn?: number | undefined;
      }>
    | undefined,
  defaultUri: string,
  positionAt?: (offset: number) => { line: number; character: number },
): DiagnosticRelatedInformation[] | undefined {
  if (!Array.isArray(rawRelated) || rawRelated.length === 0) return undefined;
  const out: DiagnosticRelatedInformation[] = [];

  for (const rel of rawRelated) {
    if (!rel || typeof rel.message !== "string" || !rel.message) continue;
    let range = rel.range;
    if (!range) {
      if (typeof rel.startOffset === "number" && typeof rel.endOffset === "number" && positionAt) {
        range = {
          start: positionAt(rel.startOffset),
          end: positionAt(Math.max(rel.startOffset + 1, rel.endOffset)),
        };
      } else if (typeof rel.line === "number") {
        const startLine = Math.max(0, rel.line - 1);
        const startChar = Math.max(0, (rel.col ?? rel.column ?? 1) - 1);
        const endLine = Math.max(startLine, (rel.endLine ?? rel.line) - 1);
        const endChar =
          endLine === startLine
            ? Math.max(startChar + 1, (rel.endCol ?? rel.endColumn ?? startChar + 2) - 1)
            : Math.max(0, (rel.endCol ?? rel.endColumn ?? 1) - 1);
        range = {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        };
      }
    }
    if (!range) continue;
    out.push({
      location: {
        uri: rel.uri || defaultUri,
        range,
      },
      message: rel.message,
    });
  }

  return out.length > 0 ? out : undefined;
}
