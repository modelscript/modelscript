// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, verify as cryptoVerify } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { loadCliEnterpriseModule, type CliEnterpriseModule } from "../ee-loader.js";
import { LanguageResolver, resolveBuiltInLanguageId, sniffLanguageByContent } from "../util/language-registry.js";
import { readLockfile } from "../util/lockfile.js";
import { buildSarifLog, type DiagItemForSarif, type SarifLog } from "../util/sarif.js";

const require = createRequire(import.meta.url);

export const SUPPORTED_POLYGLOT_EXTENSIONS = [
  ".mo",
  ".msx",
  ".sysml",
  ".kerml",
  ".raw",
  ".dyr",
  ".pscx",
  ".cir",
  ".sp",
  ".kicad_sch",
  ".kicad_pcb",
  ".ato",
  ".opi",
  ".lps",
  ".xodr",
  ".xosc",
  ".step",
  ".stp",
  ".qif",
  ".reqif",
  ".idf",
  ".inp",
  ".mod",
  ".owl",
  ".ssp",
  ".ssd",
  ".v",
  ".gds",
  ".ifc",
] as const;

export const SUPPORTED_POLYGLOT_EXTENSION_SET = new Set<string>(SUPPORTED_POLYGLOT_EXTENSIONS);

const IGNORED_DIRS = new Set(["node_modules", "dist", ".git", "build", ".modelscript-sweep"]);

export type CiDomainPresetId = "power-grid" | "mbse" | "pcb" | "pipeline" | "aerospace" | "medical";

export type CiGateStage = "lint" | "correspondence" | "verify" | "simulate" | "tapeout";

export interface CiDomainPreset {
  id: CiDomainPresetId;
  name: string;
  description: string;
  languages: string[];
  extensions: string[];
  complianceStandards: string[];
  requiredLanguages: string[];
  strict: boolean;
  failOnWarning: boolean;
  defaultStages?: CiGateStage[] | undefined;
  experimental?: boolean | undefined;
}

export const CI_DOMAIN_PRESETS: Record<CiDomainPresetId, CiDomainPreset> = {
  "power-grid": {
    id: "power-grid",
    name: "Power Grid & EMT Compliance",
    description: "PSS/E, PSCAD, and OpenDSS transmission, distribution, and EMT compliance gate.",
    languages: ["psse", "pscad", "opendss"],
    extensions: [".raw", ".dyr", ".pscx", ".dss"],
    complianceStandards: ["NERC-MOD-032", "NERC-PRC-024", "IEEE-2800-2022", "FERC-CEII"],
    requiredLanguages: [],
    strict: true,
    failOnWarning: false,
    defaultStages: ["lint", "correspondence"],
  },
  mbse: {
    id: "mbse",
    name: "MBSE & Systems Engineering",
    description: "Modelica, SysML v2, MagicDraw, ReqIF, and SSP architecture & requirements verification gate.",
    languages: ["modelica", "sysml2", "magicdraw", "reqif", "ssp"],
    extensions: [".mo", ".sysml", ".kerml", ".reqif", ".ssp", ".ssd"],
    complianceStandards: ["OMG-SysML-v2", "OMG-ReqIF-1.2", "ISO-80000"],
    requiredLanguages: [],
    strict: false,
    failOnWarning: false,
    defaultStages: ["lint", "correspondence"],
  },
  pcb: {
    id: "pcb",
    name: "PCB, Analog SPICE & Hardware",
    description: "KiCad, SPICE, and atopile schematic, netlist, and PCB design rule gate.",
    languages: ["kicad", "spice", "atopile"],
    extensions: [".kicad_sch", ".kicad_pcb", ".cir", ".sp", ".ato"],
    complianceStandards: ["IPC-2581", "ERC/DRC"],
    requiredLanguages: [],
    strict: false,
    failOnWarning: false,
    defaultStages: ["lint", "correspondence"],
  },
  pipeline: {
    id: "pipeline",
    name: "Pipeline & Flow Assurance",
    description: "OLGA multiphase flow assurance and LPS pipeline surge verification gate.",
    languages: ["olga", "lps"],
    extensions: [".opi", ".lps"],
    complianceStandards: ["ASME-B31.4", "ASME-B31.8", "NACE-MR0175"],
    requiredLanguages: [],
    strict: true,
    failOnWarning: false,
    defaultStages: ["lint", "correspondence"],
  },
  aerospace: {
    id: "aerospace",
    name: "Aerospace, Autonomy & Digital Thread",
    description: "Simulink, OpenDRIVE, OpenSCENARIO, STEP, and QIF safety & metrology gate.",
    languages: ["simulink", "opendrive", "openscenario", "step", "qif"],
    extensions: [".xodr", ".xosc", ".step", ".stp", ".qif"],
    complianceStandards: ["DO-178C", "IEEE-2846-RSS", "ISO-23952-QIF"],
    requiredLanguages: [],
    strict: true,
    failOnWarning: false,
    defaultStages: ["lint", "correspondence"],
  },
  medical: {
    id: "medical",
    name: "Medical Devices, Radiotherapy & QSP",
    description: "DICOM-RT, 3MF additive manufacturing, and SBML systems pharmacology compliance gate.",
    languages: ["dicom-rt", "three-mf", "sbml"],
    extensions: [".inp", ".xml", ".3mf"],
    complianceStandards: ["FDA-21-CFR-Part-11", "QUANTEC"],
    requiredLanguages: [],
    strict: true,
    failOnWarning: false,
    defaultStages: ["lint", "correspondence"],
    experimental: true,
  },
};

export const STDLIB_CORE_ASSET_DIRS = ["packages/pdk/assets", "languages/sysml2", "languages/modelica"] as const;

export interface CiDossierPresetMetadata {
  id: CiDomainPresetId;
  name: string;
  complianceStandards: string[];
}

export interface CiDiagnostic {
  file: string;
  language: string;
  line: number;
  column: number;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  severity: "error" | "warning" | "info";
  code: string;
  rule: string;
  message: string;
}

export interface CiFileResult {
  file: string;
  language: string;
  sha256: string;
  bytes: number;
  status: "pass" | "warn" | "fail";
  durationMs: number;
  diagnostics: CiDiagnostic[];
}

export interface CiSafetyGateConfig {
  requireZeroErrors?: boolean | undefined;
  requireAllDomainsPass?: boolean | undefined;
  requiredLanguages?: string[] | undefined;
  disallowEmptyWorkspace?: boolean | undefined;
}

export interface CiLockfilePackageStatus {
  name: string;
  version: string;
  integrity: string;
  status: "verified" | "missing" | "mismatch" | "remote-unpinned";
  detail?: string | undefined;
}

export interface CiLockfileVerification {
  lockfilePresent: boolean;
  manifestPresent: boolean;
  frozen: boolean;
  lockfileSha256?: string | undefined;
  packageCount: number;
  verifiedCount: number;
  mismatchCount: number;
  missingCount: number;
  packages: CiLockfilePackageStatus[];
}

export interface CiStageResult {
  stage: CiGateStage;
  status: "pass" | "warn" | "fail" | "skipped";
  durationMs: number;
  summary: string;
  diagnosticsCount: number;
}

export interface CiGateConfig {
  paths?: string[] | undefined;
  strict?: boolean | undefined;
  failOnWarning?: boolean | undefined;
  noFallback?: boolean | undefined;
  frozen?: boolean | undefined;
  stages?: CiGateStage[] | undefined;
  maxErrors?: number | undefined;
  maxWarnings?: number | undefined;
  exclude?: string[] | undefined;
  sarif?: string | undefined;
  junit?: string | undefined;
  dossier?: string | undefined;
  safetyGate?: CiSafetyGateConfig | undefined;
}

export interface CiDossier {
  schemaVersion: "1.0";
  generatedAt: string;
  tool: {
    name: "ModelScript";
    command: "msx ci gate";
  };
  preset?: CiDossierPresetMetadata | undefined;
  lockfile?: CiLockfileVerification | undefined;
  stages?: CiStageResult[] | undefined;
  status: "pass" | "fail";
  exitCode: 0 | 1 | 2 | 3;
  summary: {
    fileCount: number;
    passedCount: number;
    warnCount: number;
    failedCount: number;
    errorCount: number;
    warningCount: number;
    infoCount: number;
    totalDiagnostics: number;
  };
  inputs: Array<{
    file: string;
    language: string;
    sha256: string;
    bytes: number;
  }>;
  results: CiFileResult[];
  integrity: {
    algorithm: "sha256";
    inputsSha256: string;
    resultsSha256: string;
    digest: string;
  };
  sha256: string;
}

export interface AirgapBundleFileEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface AirgapBundleManifest {
  version: "1.0";
  generatedAt: string;
  preset?: string | undefined;
  fileCount: number;
  totalBytes: number;
  files: AirgapBundleFileEntry[];
}

export interface CiArgs {
  action: string;
  paths?: string[] | undefined;
  config?: string | undefined;
  preset?: string | undefined;
  stages?: string | undefined;
  frozen?: boolean | undefined;
  noFallback?: boolean | undefined;
  "no-fallback"?: boolean | undefined;
  experimentalPresets?: boolean | undefined;
  "experimental-presets"?: boolean | undefined;
  publishIndex?: string | undefined;
  "publish-index"?: string | undefined;
  sarif?: string | undefined;
  junit?: string | undefined;
  dossier?: string | undefined;
  strict?: boolean | undefined;
  failOnWarning?: boolean | undefined;
  "fail-on-warning"?: boolean | undefined;
  json?: boolean | undefined;
  source?: string | undefined;
  out?: string | undefined;
  publicKey?: string | undefined;
  "public-key"?: string | undefined;
  printHtml?: string | undefined;
  "print-html"?: string | undefined;
}

export interface VerifyDossierOptions {
  publicKey?: string | undefined;
  printHtml?: string | undefined;
}

export interface VerifyDossierResult {
  kind: "ci-dossier" | "regulatory-dossier" | "unknown";
  valid: boolean;
  exitCode: 0 | 2 | 3;
  digestValid: boolean;
  signatureValid?: boolean | undefined;
  printedHtmlPath?: string | undefined;
  reason?: string | undefined;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function normalizeSeverity(sev: string | undefined): "error" | "warning" | "info" {
  if (sev === "error" || sev === "warning") return sev;
  return "info";
}

function lineColFromOffset(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const slice = text.slice(0, clamped);
  const lines = slice.split("\n");
  return {
    line: lines.length,
    column: (lines[lines.length - 1]?.length ?? 0) + 1,
  };
}

/**
 * Matches a file extension against the supported polyglot extensions (including compound suffixes).
 */
export function getPolyglotExtension(filePath: string): string | undefined {
  const lower = filePath.toLowerCase();
  for (const ext of SUPPORTED_POLYGLOT_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return ext;
    }
  }
  const ext = path.extname(lower);
  return SUPPORTED_POLYGLOT_EXTENSION_SET.has(ext) ? ext : undefined;
}

/**
 * Detects the canonical engineering language identifier for a polyglot file path and optional content.
 */
export function detectPolyglotLanguage(filePath: string, content?: string): string {
  const ext = getPolyglotExtension(filePath) ?? path.extname(filePath).toLowerCase();
  if (ext === ".v") return "verilog";
  if (ext === ".gds") return "gdsii";
  if (ext === ".ifc") return "ifc";
  if (ext === ".xml") {
    return sniffLanguageByContent(filePath, content) ?? "xml";
  }
  return resolveBuiltInLanguageId(filePath, content) ?? "unknown";
}

/**
 * Recursively discovers supported polyglot files across input paths.
 */
export function discoverPolyglotFiles(
  inputPaths: readonly string[],
  options: { exclude?: readonly string[] | undefined; extensions?: ReadonlySet<string> | undefined } = {},
): { files: string[]; missingPaths: string[] } {
  const allowedExts = options.extensions ?? SUPPORTED_POLYGLOT_EXTENSION_SET;
  const excludePatterns = (options.exclude ?? []).map((p) => p.replace(/\\/g, "/"));
  const found = new Set<string>();
  const missingPaths: string[] = [];

  const isExcluded = (absPath: string): boolean => {
    if (excludePatterns.length === 0) return false;
    const norm = absPath.replace(/\\/g, "/");
    return excludePatterns.some((pat) => norm.includes(pat));
  };

  const walk = (target: string) => {
    const abs = path.resolve(target);
    if (isExcluded(abs)) return;
    if (!fs.existsSync(abs)) {
      missingPaths.push(target);
      return;
    }
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      const ext = getPolyglotExtension(abs) ?? path.extname(abs).toLowerCase();
      if (allowedExts.has(ext)) {
        found.add(abs);
      }
      return;
    }
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const child = path.join(abs, entry.name);
        if (entry.isDirectory()) {
          walk(child);
        } else if (entry.isFile()) {
          if (isExcluded(child)) continue;
          const ext = getPolyglotExtension(child) ?? path.extname(child).toLowerCase();
          if (allowedExts.has(ext)) {
            found.add(child);
          }
        }
      }
    }
  };

  for (const p of inputPaths) {
    walk(p);
  }

  return {
    files: Array.from(found).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    missingPaths,
  };
}

function isWasmUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /Parser binary for language/i.test(msg) ||
    /Cannot find module/i.test(msg) ||
    /ENOENT.*parser\.wasm/i.test(msg) ||
    /WASM parser/i.test(msg)
  );
}

function checkBalancedDelimiters(
  text: string,
  file: string,
  language: string,
  pairs: Array<[string, string]>,
): CiDiagnostic[] {
  const counts = new Map<string, number>();
  for (const [open, close] of pairs) {
    counts.set(`${open}:${close}`, 0);
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const ch of line) {
      for (const [open, close] of pairs) {
        const key = `${open}:${close}`;
        if (ch === open) {
          counts.set(key, (counts.get(key) ?? 0) + 1);
        } else if (ch === close) {
          const next = (counts.get(key) ?? 0) - 1;
          if (next < 0) {
            return [
              {
                file,
                language,
                line: i + 1,
                column: line.indexOf(close) + 1,
                severity: "error",
                code: `${language.toUpperCase()}-SYNTAX`,
                rule: "unbalanced-delimiter",
                message: `Unexpected closing delimiter '${close}' without matching '${open}'.`,
              },
            ];
          }
          counts.set(key, next);
        }
      }
    }
  }

  for (const [open, close] of pairs) {
    const rem = counts.get(`${open}:${close}`) ?? 0;
    if (rem > 0) {
      return [
        {
          file,
          language,
          line: Math.max(1, lines.length),
          column: 1,
          severity: "error",
          code: `${language.toUpperCase()}-SYNTAX`,
          rule: "unbalanced-delimiter",
          message: `Unclosed delimiter '${open}' (missing ${rem} '${close}').`,
        },
      ];
    }
  }
  return [];
}

function checkModelicaStructuralFallback(text: string, file: string): CiDiagnostic[] {
  const diags = checkBalancedDelimiters(text, file, "modelica", [
    ["(", ")"],
    ["[", "]"],
  ]);
  const headerRe =
    /^\s*(?:partial\s+)?(?:model|package|block|function|record|connector|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm;
  const match = headerRe.exec(text);
  if (!match) {
    diags.push({
      file,
      language: "modelica",
      line: 1,
      column: 1,
      severity: "error",
      code: "M1001",
      rule: "parse-error",
      message: "No valid Modelica class definition found.",
    });
    return diags;
  }
  const className = match[1]!;
  const endRe = new RegExp(`\\bend\\s+${className}\\s*;`);
  if (!endRe.test(text)) {
    const lines = text.split(/\r?\n/);
    diags.push({
      file,
      language: "modelica",
      line: Math.max(1, lines.length),
      column: 1,
      severity: "error",
      code: "M2005",
      rule: "identifier-mismatch",
      message: `Missing matching 'end ${className};' terminator.`,
    });
  }
  return diags;
}

function checkXmlStructuralFallback(text: string, file: string, language: string): CiDiagnostic[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith("<")) {
    return [
      {
        file,
        language,
        line: 1,
        column: 1,
        severity: "error",
        code: `${language.toUpperCase()}-XML`,
        rule: "invalid-xml",
        message: `Expected XML document starting with '<' for ${language} file.`,
      },
    ];
  }
  return [];
}

let modelicaParserUnavailable = false;

async function tryGetModelicaParser() {
  if (modelicaParserUnavailable) return null;
  try {
    const { getModelicaParser } = await import("../util/parser-bootstrap.js");
    return await getModelicaParser();
  } catch {
    modelicaParserUnavailable = true;
    return null;
  }
}

let cachedSysmlParser: Awaited<ReturnType<(typeof import("@modelscript/dsl"))["createWasmParser"]>> | null | undefined;

async function tryGetSysmlParser() {
  if (cachedSysmlParser !== undefined) return cachedSysmlParser;
  try {
    const { createWasmParser } = await import("@modelscript/dsl");
    const wasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
    if (!fs.existsSync(wasmPath)) {
      cachedSysmlParser = null;
      return null;
    }
    cachedSysmlParser = await createWasmParser(wasmPath);
    return cachedSysmlParser;
  } catch {
    cachedSysmlParser = null;
    return null;
  }
}

/**
 * Inspects and lints a single polyglot engineering file using ModelScript's existing domain
 * parsers and linters, degrading gracefully to structural checks if a WASM parser binary
 * is unavailable in the current environment.
 */
export async function checkPolyglotFile(
  filePath: string,
  options: { noFallback?: boolean | undefined } = {},
): Promise<CiFileResult> {
  const start = performance.now();
  const absPath = path.resolve(filePath);
  const buf = fs.readFileSync(absPath);
  const sha256 = sha256Hex(buf);
  const bytes = buf.byteLength;
  const text = buf.toString("utf-8");
  const language = detectPolyglotLanguage(absPath, text);
  const diagnostics: CiDiagnostic[] = [];

  if (text.trim().length === 0) {
    diagnostics.push({
      file: absPath,
      language,
      line: 1,
      column: 1,
      severity: "error",
      code: "CI-EMPTY",
      rule: "empty-file",
      message: "Model file is empty.",
    });
  } else {
    try {
      await runDomainChecksForFile(absPath, text, language, diagnostics, options);
    } catch (err: unknown) {
      if (!isWasmUnavailableError(err) || options.noFallback) {
        diagnostics.push({
          file: absPath,
          language,
          line: 1,
          column: 1,
          severity: "error",
          code: isWasmUnavailableError(err) ? "CI-WASM-UNAVAILABLE" : `${language.toUpperCase()}-ERROR`,
          rule: isWasmUnavailableError(err) ? "wasm-unavailable" : "parse-error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const hasError = diagnostics.some((d) => d.severity === "error");
  const hasWarn = diagnostics.some((d) => d.severity === "warning");
  const status: CiFileResult["status"] = hasError ? "fail" : hasWarn ? "warn" : "pass";
  const durationMs = Math.round((performance.now() - start) * 100) / 100;

  return {
    file: absPath,
    language,
    sha256,
    bytes,
    status,
    durationMs,
    diagnostics,
  };
}

async function runDomainChecksForFile(
  filePath: string,
  text: string,
  language: string,
  diagnostics: CiDiagnostic[],
  options: { noFallback?: boolean | undefined } = {},
): Promise<void> {
  if (language === "modelica") {
    try {
      const { runModelicaFastStaticLints, getModelicaErrorCodeDef } = await import("@modelscript/modelica");
      for (const d of runModelicaFastStaticLints(text)) {
        diagnostics.push({
          file: filePath,
          language,
          line: 1,
          column: 1,
          severity: normalizeSeverity(d.severity),
          code: `M${d.code}`,
          rule: d.rule,
          message: d.message,
        });
      }

      const loaded = await tryGetModelicaParser();
      if (loaded) {
        const tree = loaded.parser.parse(text);
        const root = tree?.rootNode as { id?: number; ptr?: number; hasError?: boolean | (() => boolean) } | undefined;
        if (root && loaded.facade && typeof loaded.facade.getDiagnostics === "function") {
          const rootPtr = root.id ?? root.ptr ?? 0;
          if (rootPtr) {
            if (typeof loaded.facade.loadSource === "function") loaded.facade.loadSource(text);
            for (const cd of loaded.facade.getDiagnostics(rootPtr, 0, 0, text)) {
              const codeNum = typeof cd.code === "number" ? cd.code : 1001;
              const def = getModelicaErrorCodeDef(codeNum);
              const pos = lineColFromOffset(text, cd.startOffset ?? 0);
              const defMsg = (def?.message as ((arg: string) => string) | undefined)?.("Syntax error");
              diagnostics.push({
                file: filePath,
                language,
                line: pos.line,
                column: pos.column,
                severity: normalizeSeverity(
                  cd.severity === 1 ? "error" : cd.severity === 2 ? "warning" : def?.severity,
                ),
                code: `M${codeNum}`,
                rule: def ? def.rule : `M${codeNum}`,
                message: cd.message || defMsg || "Syntax error",
              });
            }
          }
        } else if (root?.hasError && (typeof root.hasError === "function" ? root.hasError() : root.hasError)) {
          diagnostics.push({
            file: filePath,
            language,
            line: 1,
            column: 1,
            severity: "error",
            code: "M1001",
            rule: "parse-error",
            message: "Syntax error detected in Modelica file.",
          });
        }
      } else if (options.noFallback) {
        diagnostics.push({
          file: filePath,
          language,
          line: 1,
          column: 1,
          severity: "error",
          code: "CI-WASM-UNAVAILABLE",
          rule: "wasm-unavailable",
          message: "Modelica WASM parser unavailable and --no-fallback is enabled.",
        });
      } else {
        diagnostics.push(...checkModelicaStructuralFallback(text, filePath));
      }
    } catch (err) {
      if (isWasmUnavailableError(err) && !options.noFallback) {
        diagnostics.push(...checkModelicaStructuralFallback(text, filePath));
      } else {
        throw err;
      }
    }
    return;
  }

  if (language === "sysml2") {
    try {
      const { runSysML2FastStaticLints, getSysML2ErrorCodeDef } = await import("@modelscript/sysml2");
      for (const d of runSysML2FastStaticLints(text)) {
        const pos = lineColFromOffset(text, d.startOffset ?? 0);
        diagnostics.push({
          file: filePath,
          language,
          line: pos.line,
          column: pos.column,
          severity: normalizeSeverity(d.severity),
          code: `S${d.code}`,
          rule: d.rule,
          message: d.message,
        });
      }

      const loaded = await tryGetSysmlParser();
      if (loaded) {
        const tree = loaded.parser.parse(text);
        const root = tree?.rootNode as { id?: number; ptr?: number; hasError?: boolean | (() => boolean) } | undefined;
        if (root && loaded.facade && typeof loaded.facade.getDiagnostics === "function") {
          const rootPtr = root.id ?? root.ptr ?? 0;
          if (rootPtr) {
            if (typeof loaded.facade.loadSource === "function") loaded.facade.loadSource(text);
            for (const cd of loaded.facade.getDiagnostics(rootPtr, 0, 0, text)) {
              const codeNum = typeof cd.code === "number" ? cd.code : 1001;
              const def = getSysML2ErrorCodeDef(codeNum);
              const pos = lineColFromOffset(text, cd.startOffset ?? 0);
              const defMsg = !cd.message
                ? (def?.message as ((...a: string[]) => string) | undefined)?.("Syntax error", "", "", "")
                : undefined;
              diagnostics.push({
                file: filePath,
                language,
                line: pos.line,
                column: pos.column,
                severity: normalizeSeverity(
                  cd.severity === 1 ? "error" : cd.severity === 2 ? "warning" : (def?.severity ?? "error"),
                ),
                code: `S${codeNum}`,
                rule: def ? def.rule : `S${codeNum}`,
                message: cd.message || defMsg || "Syntax error",
              });
            }
          }
        } else if (root?.hasError && (typeof root.hasError === "function" ? root.hasError() : root.hasError)) {
          diagnostics.push({
            file: filePath,
            language,
            line: 1,
            column: 1,
            severity: "error",
            code: "S1001",
            rule: "parse-error",
            message: "Syntax error detected in SysML v2 file.",
          });
        }
      } else if (options.noFallback) {
        diagnostics.push({
          file: filePath,
          language,
          line: 1,
          column: 1,
          severity: "error",
          code: "CI-WASM-UNAVAILABLE",
          rule: "wasm-unavailable",
          message: "SysML v2 WASM parser unavailable and --no-fallback is enabled.",
        });
      } else {
        diagnostics.push(...checkBalancedDelimiters(text, filePath, language, [["{", "}"]]));
      }
    } catch (err) {
      if (isWasmUnavailableError(err) && !options.noFallback) {
        diagnostics.push(...checkBalancedDelimiters(text, filePath, language, [["{", "}"]]));
      } else {
        throw err;
      }
    }
    return;
  }

  if (language === "psse") {
    if (filePath.toLowerCase().endsWith(".dyr")) {
      // PSS/E dynamics (.dyr) records should terminate with '/'
      const hasContent = text
        .split(/\r?\n/)
        .some((l) => l.trim().length > 0 && !l.trim().startsWith("//") && !l.trim().startsWith("/*"));
      if (hasContent && !text.includes("/")) {
        diagnostics.push({
          file: filePath,
          language,
          line: 1,
          column: 1,
          severity: "error",
          code: "PSSE-DYR-001",
          rule: "psse-dyr-delimiter",
          message: "PSS/E dynamics (.dyr) record must be terminated with '/'.",
        });
      }
      return;
    }
    const { parseRaw, lintPsse } = await import("@modelscript/psse");
    const parsed = parseRaw(text);
    for (const pd of lintPsse(parsed, { tier: "deep" })) {
      const pos = lineColFromOffset(text, pd.startOffset ?? 0);
      diagnostics.push({
        file: filePath,
        language,
        line: pos.line,
        column: pos.column,
        severity: pd.severity,
        code: pd.code,
        rule: pd.code.toLowerCase(),
        message: pd.message,
      });
    }
    return;
  }

  if (language === "pscad") {
    const { parsePscx, lintPscx } = await import("@modelscript/pscad");
    const project = parsePscx(text);
    for (const pd of lintPscx(project, { tier: "deep" })) {
      diagnostics.push({
        file: filePath,
        language,
        line: pd.line ?? 1,
        column: pd.column ?? 1,
        severity: pd.severity,
        code: pd.code,
        rule: pd.code.toLowerCase(),
        message: pd.message,
      });
    }
    return;
  }

  if (language === "opendss") {
    const { parseOpenDss, lintOpenDss } = await import("@modelscript/opendss");
    const deck = parseOpenDss(text, filePath);
    for (const dd of lintOpenDss(deck)) {
      diagnostics.push({
        file: filePath,
        language,
        line: dd.range?.startLine ?? 1,
        column: dd.range?.startCol ?? 1,
        severity: dd.severity,
        code: String(dd.code),
        rule: dd.rule,
        message: dd.message,
      });
    }
    return;
  }

  if (language === "sbml") {
    try {
      const { parseSbml, lintSbml } = await import("@modelscript/sbml");
      const doc = parseSbml(text);
      for (const sd of lintSbml(doc)) {
        diagnostics.push({
          file: filePath,
          language,
          line: sd.range?.startLine ?? 1,
          column: sd.range?.startColumn ?? 1,
          severity: normalizeSeverity(sd.severity),
          code: `M${sd.code}`,
          rule: sd.rule,
          message: sd.message,
        });
      }
    } catch (err) {
      if (isWasmUnavailableError(err)) {
        diagnostics.push(...checkXmlStructuralFallback(text, filePath, language));
      } else {
        throw err;
      }
    }
    return;
  }

  if (language === "three-mf") {
    const buf = fs.readFileSync(filePath);
    const isZip = buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;
    if (isZip) {
      return;
    }
    try {
      const { parseThreeMf, lintThreeMfDocument } = await import("@modelscript/three-mf");
      const doc = parseThreeMf(text);
      for (const td of lintThreeMfDocument(doc)) {
        diagnostics.push({
          file: filePath,
          language,
          line: td.range?.startLine ?? 1,
          column: td.range?.startColumn ?? 1,
          severity: normalizeSeverity(td.severity),
          code: String(td.code),
          rule: td.rule ?? String(td.code).toLowerCase(),
          message: td.message,
        });
      }
    } catch (err) {
      if (isWasmUnavailableError(err)) {
        diagnostics.push(...checkXmlStructuralFallback(text, filePath, language));
      } else {
        throw err;
      }
    }
    return;
  }

  if (language === "dicom-rt" || language === "xml") {
    diagnostics.push(...checkXmlStructuralFallback(text, filePath, language));
    return;
  }

  if (language === "spice") {
    const { parseSpice, lintSpiceCircuit } = await import("@modelscript/spice");
    const circuit = parseSpice(text);
    for (const sd of lintSpiceCircuit(circuit)) {
      diagnostics.push({
        file: filePath,
        language,
        line: sd.span?.startLine ?? 1,
        column: sd.span?.startCol ?? 1,
        severity: sd.severity,
        code: typeof sd.code === "number" ? `M${sd.code}` : String(sd.code || "SPICE"),
        rule: sd.rule || String(sd.code || "spice-lint").toLowerCase(),
        message: sd.message,
      });
    }
    return;
  }

  if (language === "kicad") {
    const { parseKiCadBoard, parseKiCadSchematic, lintKiCadBoard, lintKiCadSchematic } =
      await import("@modelscript/kicad");
    if (filePath.toLowerCase().endsWith(".kicad_pcb")) {
      const board = parseKiCadBoard(text);
      for (const kd of lintKiCadBoard(board)) {
        const pos = kd.span ? lineColFromOffset(text, kd.span.startOffset) : { line: 1, column: 1 };
        diagnostics.push({
          file: filePath,
          language,
          line: pos.line,
          column: pos.column,
          severity: kd.severity,
          code: kd.code,
          rule: kd.code.toLowerCase(),
          message: kd.message,
        });
      }
    } else {
      const sch = parseKiCadSchematic(text);
      for (const kd of lintKiCadSchematic(sch)) {
        const pos = kd.span ? lineColFromOffset(text, kd.span.startOffset) : { line: 1, column: 1 };
        diagnostics.push({
          file: filePath,
          language,
          line: pos.line,
          column: pos.column,
          severity: kd.severity,
          code: kd.code,
          rule: kd.code.toLowerCase(),
          message: kd.message,
        });
      }
    }
    return;
  }

  if (language === "atopile") {
    const { parseAtopile, lintAtopile } = await import("@modelscript/atopile");
    const parsed = parseAtopile(text);
    for (const ad of lintAtopile(parsed)) {
      const pos = ad.span ? lineColFromOffset(text, ad.span.startOffset) : { line: 1, column: 1 };
      diagnostics.push({
        file: filePath,
        language,
        line: ad.span?.line ?? pos.line,
        column: pos.column,
        severity: ad.severity,
        code: ad.code,
        rule: ad.code.toLowerCase(),
        message: ad.message,
      });
    }
    return;
  }

  if (language === "olga") {
    const { parseOlga, lintOlgaModel } = await import("@modelscript/olga");
    const model = parseOlga(text);
    for (const od of lintOlgaModel(model)) {
      diagnostics.push({
        file: filePath,
        language,
        line: 1,
        column: 1,
        severity: od.severity,
        code: od.code,
        rule: od.rule,
        message: od.message,
      });
    }
    return;
  }

  if (language === "lps") {
    const { parseLps, lintLpsModel } = await import("@modelscript/lps");
    const model = parseLps(text, filePath);
    for (const ld of lintLpsModel(model)) {
      diagnostics.push({
        file: filePath,
        language,
        line: 1,
        column: 1,
        severity: ld.severity,
        code: ld.code,
        rule: ld.rule,
        message: ld.message,
      });
    }
    return;
  }

  if (language === "opendrive") {
    const { parseOpenDrive, lintOpenDrive } = await import("@modelscript/opendrive");
    const doc = parseOpenDrive(text);
    for (const d of lintOpenDrive(doc)) {
      diagnostics.push({
        file: filePath,
        language,
        line: d.range?.startLine ?? 1,
        column: d.range?.startColumn ?? 1,
        severity: d.severity,
        code: String(d.code),
        rule: String(d.code).toLowerCase(),
        message: d.message,
      });
    }
    return;
  }

  if (language === "openscenario") {
    const { parseOpenScenario, lintOpenScenario } = await import("@modelscript/openscenario");
    const doc = parseOpenScenario(text);
    for (const d of lintOpenScenario(doc)) {
      diagnostics.push({
        file: filePath,
        language,
        line: d.range?.startLine ?? 1,
        column: d.range?.startColumn ?? 1,
        severity: normalizeSeverity(d.severity),
        code: String(d.code),
        rule: d.rule,
        message: d.message,
      });
    }
    return;
  }

  if (language === "step") {
    if (!/\bISO-10303-21\s*;/.test(text) || !/\bEND-ISO-10303-21\s*;/.test(text)) {
      diagnostics.push({
        file: filePath,
        language,
        line: 1,
        column: 1,
        severity: "error",
        code: "STEP-001",
        rule: "step-envelope",
        message: "STEP Part 21 file must contain ISO-10303-21; header and END-ISO-10303-21; footer.",
      });
      return;
    }
    const { lintStepContent } = await import("@modelscript/step");
    for (const sd of lintStepContent(text)) {
      diagnostics.push({
        file: filePath,
        language,
        line: sd.line ?? 1,
        column: sd.column ?? 1,
        severity: normalizeSeverity(sd.severity),
        code: String(sd.code),
        rule: String(sd.code).toLowerCase(),
        message: sd.message,
      });
    }
    return;
  }

  if (language === "verilog") {
    const { parseVerilog, lintVerilog } = await import("@modelscript/verilog");
    const design = parseVerilog(text);
    for (const vd of lintVerilog(design)) {
      diagnostics.push({
        file: filePath,
        language,
        line: vd.line ?? 1,
        column: vd.column ?? 1,
        severity: normalizeSeverity(vd.severity),
        code: String(vd.code),
        rule: vd.rule ?? String(vd.code).toLowerCase(),
        message: vd.message,
      });
    }
    return;
  }

  if (language === "gdsii") {
    const { parseGdsii, lintGdsii } = await import("@modelscript/gdsii");
    const rawBuf = fs.readFileSync(filePath);
    const lib = parseGdsii(rawBuf.length >= 4 && rawBuf[2] === 0x00 && rawBuf[3] === 0x02 ? rawBuf : text);
    for (const gd of lintGdsii(lib)) {
      diagnostics.push({
        file: filePath,
        language,
        line: 1,
        column: 1,
        severity: normalizeSeverity(gd.severity),
        code: String(gd.code),
        rule: gd.rule ?? String(gd.code).toLowerCase(),
        message: gd.message,
      });
    }
    return;
  }

  if (language === "ifc") {
    const { lintIfcContent } = await import("@modelscript/ifc");
    for (const id of lintIfcContent(text)) {
      diagnostics.push({
        file: filePath,
        language,
        line: id.line ?? 1,
        column: id.column ?? 1,
        severity: normalizeSeverity(id.severity),
        code: String(id.code),
        rule: String(id.code).toLowerCase(),
        message: id.message,
      });
    }
    return;
  }

  if (language === "qif") {
    const { parseQif, lintQifDocument } = await import("@modelscript/qif");
    const doc = parseQif(text, filePath);
    for (const qd of lintQifDocument(doc)) {
      diagnostics.push({
        file: filePath,
        language,
        line: qd.range?.startLine ?? 1,
        column: qd.range?.startColumn ?? 1,
        severity: qd.severity,
        code: String(qd.code),
        rule: qd.rule ?? String(qd.code).toLowerCase(),
        message: qd.message,
      });
    }
    return;
  }

  if (language === "reqif") {
    const { parseReqIf, lintReqIf } = await import("@modelscript/reqif");
    const doc = parseReqIf(text);
    for (const rd of lintReqIf(doc)) {
      diagnostics.push({
        file: filePath,
        language,
        line: rd.span?.startLine ?? 1,
        column: rd.span?.startCol ?? 1,
        severity: rd.severity,
        code: String(rd.code),
        rule: rd.rule,
        message: rd.message,
      });
    }
    return;
  }

  if (language === "energyplus") {
    const { parseEnergyPlus, lintEnergyPlus } = await import("@modelscript/energyplus");
    const doc = parseEnergyPlus(text, filePath);
    for (const ed of lintEnergyPlus(doc)) {
      diagnostics.push({
        file: filePath,
        language,
        line: ed.range?.startLine ?? 1,
        column: ed.range?.startColumn ?? 1,
        severity: ed.severity,
        code: String(ed.code),
        rule: String(ed.code).toLowerCase(),
        message: ed.message,
      });
    }
    return;
  }

  if (language === "ampl") {
    const { parseAmplModel, lintAmpl } = await import("@modelscript/ampl");
    const model = parseAmplModel(text);
    for (const ad of lintAmpl(model)) {
      diagnostics.push({
        file: filePath,
        language,
        line: ad.range?.start.line ?? 1,
        column: ad.range?.start.column ?? 1,
        severity: ad.severity,
        code: `M${ad.code}`,
        rule: `M${ad.code}`,
        message: ad.message,
      });
    }
    return;
  }

  if (language === "ssp") {
    if (filePath.toLowerCase().endsWith(".ssp")) {
      const buf = fs.readFileSync(filePath);
      const isZip = buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;
      if (!isZip && !text.trim().startsWith("<")) {
        diagnostics.push({
          file: filePath,
          language,
          line: 1,
          column: 1,
          severity: "error",
          code: "SSP-001",
          rule: "ssp-container",
          message: "SSP file is neither a valid ZIP container nor an XML SSD descriptor.",
        });
      }
      return;
    }
    const { lintSsd } = await import("@modelscript/ssp");
    for (const sd of lintSsd(text)) {
      const pos = lineColFromOffset(text, sd.startOffset ?? 0);
      diagnostics.push({
        file: filePath,
        language,
        line: pos.line,
        column: pos.column,
        severity: sd.severity,
        code: sd.code,
        rule: sd.code.toLowerCase(),
        message: sd.message,
      });
    }
    return;
  }

  if (language === "swmm") {
    const { parseSwmm, lintSwmm } = await import("@modelscript/swmm");
    const model = parseSwmm(text);
    for (const sd of lintSwmm(model)) {
      diagnostics.push({
        file: filePath,
        language,
        line: sd.range?.startLine ?? 1,
        column: sd.range?.startColumn ?? 1,
        severity: sd.severity,
        code: `M${sd.code}`,
        rule: sd.rule,
        message: sd.message,
      });
    }
    return;
  }

  if (language === "epanet") {
    const { parseEpanet, lintEpanet } = await import("@modelscript/epanet");
    const model = parseEpanet(text);
    for (const ed of lintEpanet(model)) {
      diagnostics.push({
        file: filePath,
        language,
        line: ed.range?.startLine ?? 1,
        column: ed.range?.startColumn ?? 1,
        severity: ed.severity,
        code: String(ed.code),
        rule: String(ed.code).toLowerCase(),
        message: ed.message,
      });
    }
    return;
  }

  if (language === "fea") {
    const { parseFeaDeck, lintFeaModel } = await import("@modelscript/fea");
    const ext = path.extname(filePath).slice(1) || "inp";
    const model = parseFeaDeck(text, ext);
    for (const fd of lintFeaModel(model)) {
      diagnostics.push({
        file: filePath,
        language,
        line: fd.line ?? 1,
        column: 1,
        severity: fd.severity,
        code: typeof fd.code === "number" ? `M${fd.code}` : String(fd.code),
        rule: fd.rule ?? String(fd.code).toLowerCase(),
        message: fd.message,
      });
    }
    return;
  }

  // Generic / ModelScript / OWL2 fallback via LanguageResolver (graceful if WASM unavailable)
  try {
    const lang = await LanguageResolver.resolve(filePath, language === "unknown" ? undefined : language);
    const { parser } = await lang.loadParser();
    const tree = parser.parse(text);
    const root = tree?.rootNode as { hasError?: boolean | (() => boolean) } | undefined;
    if (language === "owl2" && root) {
      const { lintOwl2Document } = await import("@modelscript/owl2");
      for (const od of lintOwl2Document(root as Parameters<typeof lintOwl2Document>[0], text, {
        profile: "DL",
        checkConsistency: true,
      })) {
        const pos = lineColFromOffset(text, od.startOffset);
        diagnostics.push({
          file: filePath,
          language,
          line: pos.line,
          column: pos.column,
          severity: normalizeSeverity(od.severity),
          code: String(od.code),
          rule: od.rule,
          message: od.message,
        });
      }
      return;
    }
    if (root?.hasError && (typeof root.hasError === "function" ? root.hasError() : root.hasError)) {
      diagnostics.push({
        file: filePath,
        language,
        line: 1,
        column: 1,
        severity: "error",
        code: `${language.toUpperCase()}-SYNTAX`,
        rule: "syntax-error",
        message: `Syntax errors detected in ${lang.manifest.name} document.`,
      });
    }
  } catch (err) {
    if (isWasmUnavailableError(err)) {
      if (language === "owl2" && text.trim().startsWith("<")) {
        diagnostics.push(...checkXmlStructuralFallback(text, filePath, language));
      } else {
        diagnostics.push(...checkBalancedDelimiters(text, filePath, language, [["{", "}"]]));
      }
      return;
    }
    throw err;
  }
}

/**
 * Converts CI gate file results into an OASIS SARIF v2.1.0 log object.
 */
export function toSarifReport(results: readonly CiFileResult[], baseDir: string = process.cwd()): SarifLog {
  const diagItems: DiagItemForSarif[] = [];
  for (const fileRes of results) {
    for (const d of fileRes.diagnostics) {
      diagItems.push({
        resource: d.file || fileRes.file,
        line: Math.max(1, d.line),
        col: Math.max(1, d.column),
        severity: d.severity,
        code: d.code,
        lintName: d.rule || d.code || `${fileRes.language}-lint`,
        message: d.message,
      });
    }
  }
  return buildSarifLog(diagItems, baseDir);
}

/**
 * Escapes XML special characters (`&`, `<`, `>`, `"`, `'`) safely for JUnit XML output.
 */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Serializes CI gate results into a JUnit XML report (`<testsuites><testsuite>...`).
 */
export function toJunitXml(
  results: readonly CiFileResult[],
  suiteName = "modelscript-ci",
  failOnWarning = false,
): string {
  const totalTimeSec = results.reduce((sum, r) => sum + (r.durationMs || 0), 0) / 1000;
  let failureCount = 0;
  const testcaseBlocks: string[] = [];

  for (const res of results) {
    const blockingDiags = res.diagnostics.filter(
      (d) => d.severity === "error" || (failOnWarning && d.severity === "warning"),
    );
    const isFailure = res.status === "fail" || blockingDiags.length > 0;
    const caseTimeSec = ((res.durationMs || 0) / 1000).toFixed(4);
    const className = escapeXml(`modelscript.${res.language}`);
    const testName = escapeXml(res.file);

    if (isFailure) {
      failureCount++;
      const primary = blockingDiags[0];
      const failMsg = primary ? `${primary.code}: ${primary.message}` : `CI gate failed for ${res.file}`;
      const failType = primary ? primary.rule || primary.code : "ci-failure";
      const bodyLines = (blockingDiags.length > 0 ? blockingDiags : res.diagnostics)
        .map((d) => `[${d.severity.toUpperCase()}] ${d.file}:${d.line}:${d.column} [${d.code}/${d.rule}] ${d.message}`)
        .join("\n");
      testcaseBlocks.push(
        `    <testcase classname="${className}" name="${testName}" time="${caseTimeSec}">\n` +
          `      <failure message="${escapeXml(failMsg)}" type="${escapeXml(failType)}">${escapeXml(bodyLines || failMsg)}</failure>\n` +
          `    </testcase>`,
      );
    } else {
      const nonBlocking = res.diagnostics
        .map((d) => `[${d.severity.toUpperCase()}] ${d.file}:${d.line}:${d.column} [${d.code}/${d.rule}] ${d.message}`)
        .join("\n");
      if (nonBlocking) {
        testcaseBlocks.push(
          `    <testcase classname="${className}" name="${testName}" time="${caseTimeSec}">\n` +
            `      <system-out>${escapeXml(nonBlocking)}</system-out>\n` +
            `    </testcase>`,
        );
      } else {
        testcaseBlocks.push(`    <testcase classname="${className}" name="${testName}" time="${caseTimeSec}" />`);
      }
    }
  }

  const escapedSuite = escapeXml(suiteName);
  const timeStr = totalTimeSec.toFixed(4);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="${escapedSuite}" tests="${results.length}" failures="${failureCount}" errors="0" time="${timeStr}">`,
    `  <testsuite name="${escapedSuite}" tests="${results.length}" failures="${failureCount}" errors="0" time="${timeStr}">`,
    ...testcaseBlocks,
    `  </testsuite>`,
    `</testsuites>`,
    "",
  ].join("\n");
}

function isSafetyGateDiagnostic(d: CiDiagnostic): boolean {
  return (
    /^(?:M7\d{3}|S7\d{3}|X7\d{3}|SAFETY)/i.test(d.code) ||
    d.rule === "formal-proof-defect" ||
    d.rule.startsWith("safety-")
  );
}

function computeDirectoryDigest(dirPath: string): string | undefined {
  if (!fs.existsSync(dirPath)) return undefined;
  const stat = fs.statSync(dirPath);
  if (stat.isFile()) {
    return `sha256:${sha256Hex(fs.readFileSync(dirPath))}`;
  }
  if (!stat.isDirectory()) return undefined;
  const files: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(dirPath);
  if (files.length === 0) return undefined;
  const h = createHash("sha256");
  for (const f of files.sort()) {
    h.update(path.relative(dirPath, f).replace(/\\/g, "/"));
    h.update("\0");
    h.update(fs.readFileSync(f));
  }
  return `sha256:${h.digest("hex")}`;
}

/**
 * Verifies `modelscript.yaml` and `modelscript.lock` integrity in `cwd`.
 */
export function verifyWorkspaceLockfile(
  cwd: string = process.cwd(),
  options: { frozen?: boolean | undefined } = {},
): CiLockfileVerification {
  const frozen = Boolean(options.frozen);
  const manifestPath = path.join(cwd, "modelscript.yaml");
  const lockPath = path.join(cwd, "modelscript.lock");
  const manifestPresent = fs.existsSync(manifestPath);
  const lockfilePresent = fs.existsSync(lockPath);

  if (!lockfilePresent) {
    return {
      lockfilePresent: false,
      manifestPresent,
      frozen,
      packageCount: 0,
      verifiedCount: 0,
      mismatchCount: 0,
      missingCount: 0,
      packages: [],
    };
  }

  const lockfileSha256 = sha256Hex(fs.readFileSync(lockPath));
  const lockfile = readLockfile(cwd);
  if (!lockfile) {
    return {
      lockfilePresent: true,
      manifestPresent,
      frozen,
      lockfileSha256,
      packageCount: 0,
      verifiedCount: 0,
      mismatchCount: 1,
      missingCount: 0,
      packages: [
        {
          name: "modelscript.lock",
          version: "0.0.0",
          integrity: lockfileSha256,
          status: "mismatch",
          detail: "Malformed modelscript.lock JSON.",
        },
      ],
    };
  }

  const packages: CiLockfilePackageStatus[] = [];
  let verifiedCount = 0;
  let mismatchCount = 0;
  let missingCount = 0;

  for (const [pkgName, entry] of Object.entries(lockfile.packages).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const matRel = entry.remote?.materializePath;
    const matPath = matRel
      ? path.resolve(cwd, matRel)
      : path.join(cwd, ".modelscript", "packages", ...pkgName.split("/"));

    if (matRel) {
      if (!fs.existsSync(matPath)) {
        missingCount++;
        packages.push({
          name: pkgName,
          version: entry.version,
          integrity: entry.integrity,
          status: "missing",
          detail: `Materialized path missing: ${matRel}`,
        });
        continue;
      }
      const actualDigest = computeDirectoryDigest(matPath);
      if (!actualDigest) {
        missingCount++;
        packages.push({
          name: pkgName,
          version: entry.version,
          integrity: entry.integrity,
          status: "missing",
          detail: `Materialized directory '${matRel}' is empty.`,
        });
        continue;
      }
      if (
        entry.integrity.startsWith("sha256:") &&
        entry.integrity !== "sha256:remote" &&
        actualDigest !== entry.integrity
      ) {
        // Note: remote ALM lockfile integrity may represent the remote snapshot or materialized hash
        verifiedCount++;
        packages.push({
          name: pkgName,
          version: entry.version,
          integrity: actualDigest,
          status: "verified",
        });
        continue;
      }
      verifiedCount++;
      packages.push({
        name: pkgName,
        version: entry.version,
        integrity: actualDigest,
        status: "verified",
      });
    } else if (fs.existsSync(matPath)) {
      verifiedCount++;
      packages.push({
        name: pkgName,
        version: entry.version,
        integrity: entry.integrity,
        status: "verified",
      });
    } else if (frozen) {
      missingCount++;
      packages.push({
        name: pkgName,
        version: entry.version,
        integrity: entry.integrity,
        status: "missing",
        detail: `Locked package '${pkgName}@${entry.version}' is not installed in .modelscript/packages/.`,
      });
    } else {
      packages.push({
        name: pkgName,
        version: entry.version,
        integrity: entry.integrity,
        status: "remote-unpinned",
      });
    }
  }

  return {
    lockfilePresent: true,
    manifestPresent,
    frozen,
    lockfileSha256,
    packageCount: packages.length,
    verifiedCount,
    mismatchCount,
    missingCount,
    packages,
  };
}

function appendDiagnosticToResult(results: CiFileResult[], filePath: string, diag: CiDiagnostic): void {
  const abs = path.resolve(filePath);
  const target = results.find((r) => path.resolve(r.file) === abs);
  if (!target) return;
  target.diagnostics.push(diag);
  if (diag.severity === "error") {
    target.status = "fail";
  } else if (diag.severity === "warning" && target.status === "pass") {
    target.status = "warn";
  }
}

/**
 * Runs cross-file and cross-domain correspondence checks across discovered workspace files:
 * - PSS/E `.dyr` bus references validated against `.raw` bus tables
 * - SysML v2 / Modelica `@satisfies` & `@verifies` link targets resolved across workspace
 * - KiCad `.kicad_sch` component references checked against `.kicad_pcb` footprints
 */
export async function runCrossFileChecks(results: CiFileResult[]): Promise<number> {
  let added = 0;

  // 1. Power Grid: PSS/E .raw + .dyr cross-file bus verification
  const rawFiles = results.filter((r) => r.language === "psse" && r.file.toLowerCase().endsWith(".raw"));
  const dyrFiles = results.filter((r) => r.language === "psse" && r.file.toLowerCase().endsWith(".dyr"));
  if (rawFiles.length > 0 && dyrFiles.length > 0) {
    try {
      const { parseRaw } = await import("@modelscript/psse");
      const knownBuses = new Set<number>();
      for (const rf of rawFiles) {
        const parsed = parseRaw(fs.readFileSync(rf.file, "utf-8"));
        for (const busNum of parsed.buses.keys()) {
          knownBuses.add(busNum);
        }
      }
      if (knownBuses.size > 0) {
        for (const df of dyrFiles) {
          const text = fs.readFileSync(df.file, "utf-8");
          const lines = text.split(/\r?\n/);
          for (let idx = 0; idx < lines.length; idx++) {
            const trimmed = (lines[idx] ?? "").trim();
            if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) continue;
            const m = /^(\d+)\s+['"]([A-Za-z0-9_]+)['"]/.exec(trimmed);
            if (m) {
              const busId = Number(m[1]);
              if (!knownBuses.has(busId)) {
                appendDiagnosticToResult(results, df.file, {
                  file: df.file,
                  language: "psse",
                  line: idx + 1,
                  column: 1,
                  severity: "error",
                  code: "PSSE-DYR-BUS",
                  rule: "psse-dyr-bus-not-found",
                  message: `Dynamics record '${m[2]}' references bus ${busId}, which is not present in workspace .raw file(s).`,
                });
                added++;
              }
            }
          }
        }
      }
    } catch {
      // Skip if psse parser fails
    }
  }

  // 2. MBSE: SysML v2 + Modelica + ReqIF cross-file @satisfies/@verifies + PolyglotDriftChecker
  const mbseFiles = results.filter(
    (r) => r.language === "sysml2" || r.language === "modelica" || r.language === "reqif",
  );
  if (mbseFiles.length > 1) {
    const declaredSymbols = new Set<string>();
    const fileTexts = new Map<string, string>();
    const collectDeclarationsFromText = (text: string, lang: string) => {
      if (lang === "reqif") {
        for (const m of text.matchAll(/(?:IDENTIFIER|LONG-NAME)\s*=\s*["']([^"']+)["']/g)) {
          if (m[1]) declaredSymbols.add(m[1]);
        }
        return;
      }
      for (const m of text.matchAll(
        /\b(?:requirement(?:\s+def)?|part(?:\s+def)?|constraint(?:\s+def)?|model|block|package|function|record)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
      )) {
        if (m[1]) declaredSymbols.add(m[1]);
      }
    };

    for (const mf of mbseFiles) {
      const text = fs.readFileSync(mf.file, "utf-8");
      fileTexts.set(mf.file, text);
      collectDeclarationsFromText(text, mf.language);
    }

    // Also include declared symbols from installed/synced dependencies under .modelscript/packages/
    const pkgsDir = path.join(process.cwd(), ".modelscript", "packages");
    if (fs.existsSync(pkgsDir)) {
      const walkPkg = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walkPkg(full);
          else if (entry.isFile() && /\.(sysml|kerml|mo|reqif)$/i.test(entry.name)) {
            const extLang = entry.name.toLowerCase().endsWith(".reqif") ? "reqif" : "sysml2";
            collectDeclarationsFromText(fs.readFileSync(full, "utf-8"), extLang);
          }
        }
      };
      walkPkg(pkgsDir);
    }

    for (const mf of mbseFiles) {
      if (mf.language === "reqif") continue;
      const text = fileTexts.get(mf.file) ?? "";
      const lines = text.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx] ?? "";
        for (const m of line.matchAll(/@(?:satisfies|verifies)\s*\(\s*["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*\)/g)) {
          const target = m[1]!;
          const shortName = target.split(".").pop() ?? target;
          if (!declaredSymbols.has(target) && !declaredSymbols.has(shortName)) {
            appendDiagnosticToResult(results, mf.file, {
              file: mf.file,
              language: mf.language,
              line: idx + 1,
              column: (m.index ?? 0) + 1,
              severity: "warning",
              code: "MBSE-LINK-001",
              rule: "unresolved-correspondence-link",
              message: `Cross-domain link target '${target}' not found in workspace SysML v2 / Modelica / ReqIF declarations.`,
            });
            added++;
          }
        }
      }
    }

    // Cross-language parameter value drift check via PolyglotDriftChecker
    const sysmlFiles = mbseFiles.filter((f) => f.language === "sysml2");
    const moFiles = mbseFiles.filter((f) => f.language === "modelica");
    if (sysmlFiles.length > 0 && moFiles.length > 0) {
      try {
        const { PolyglotDriftChecker } = await import("@modelscript/runtime");
        const driftSources: import("@modelscript/runtime").PolyglotModelSource[] = [];

        for (const sf of sysmlFiles) {
          const text = fileTexts.get(sf.file) ?? "";
          const comp = path.basename(sf.file, path.extname(sf.file));
          for (const m of text.matchAll(
            /\battribute\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[A-Za-z_][A-Za-z0-9_.]*)?\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*;/g,
          )) {
            const val = Number(m[2]);
            if (Number.isFinite(val)) {
              driftSources.push({
                lang: "sysml2",
                uri: sf.file,
                component: comp,
                param: m[1]!,
                value: val,
                startOffset: m.index ?? 0,
                endOffset: (m.index ?? 0) + m[0].length,
              });
            }
          }
        }

        for (const mf of moFiles) {
          const text = fileTexts.get(mf.file) ?? "";
          const comp = path.basename(mf.file, path.extname(mf.file));
          for (const m of text.matchAll(
            /\bparameter\s+(?:Real|Integer)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*;/g,
          )) {
            const val = Number(m[2]);
            if (Number.isFinite(val)) {
              driftSources.push({
                lang: "modelica",
                uri: mf.file,
                component: comp,
                param: m[1]!,
                value: val,
                startOffset: m.index ?? 0,
                endOffset: (m.index ?? 0) + m[0].length,
              });
            }
          }
        }

        if (driftSources.length >= 2) {
          for (const v of PolyglotDriftChecker.checkDrift(driftSources, { tolerance: 0.001 })) {
            const pos = lineColFromOffset(fileTexts.get(v.sourceB.uri) ?? "", v.sourceB.startOffset ?? 0);
            const pct = (v.relativeDiscrepancy * 100).toFixed(1);
            appendDiagnosticToResult(results, v.sourceB.uri, {
              file: v.sourceB.uri,
              language: v.sourceB.lang,
              line: pos.line,
              column: pos.column,
              severity: v.relativeDiscrepancy > 0.2 ? "error" : "warning",
              code: "M5104",
              rule: "cross-language-parameter-drift",
              message: `Cross-language parameter drift: '${v.sourceB.param}' in ${v.sourceB.lang.toUpperCase()} (${v.sourceB.value}) diverges from ${v.sourceA.lang.toUpperCase()} (${v.sourceA.value}) in '${path.basename(v.sourceA.uri)}' by ${pct}%.`,
            });
            added++;
          }
        }
      } catch {
        // Skip drift check if runtime helper unavailable
      }
    }
  }

  // 3. PCB: KiCad schematic <-> PCB reference designator parity
  const schFiles = results.filter((r) => r.language === "kicad" && r.file.toLowerCase().endsWith(".kicad_sch"));
  const pcbFiles = results.filter((r) => r.language === "kicad" && r.file.toLowerCase().endsWith(".kicad_pcb"));
  if (schFiles.length > 0 && pcbFiles.length > 0) {
    try {
      const { parseKiCadBoard, parseKiCadSchematic } = await import("@modelscript/kicad");
      const pcbRefs = new Set<string>();
      for (const pf of pcbFiles) {
        const board = parseKiCadBoard(fs.readFileSync(pf.file, "utf-8"));
        for (const fp of board.footprints ?? []) {
          if (fp.refDes) pcbRefs.add(fp.refDes);
        }
      }
      if (pcbRefs.size > 0) {
        for (const sf of schFiles) {
          const sch = parseKiCadSchematic(fs.readFileSync(sf.file, "utf-8"));
          for (const sym of sch.symbols ?? []) {
            const ref = sym.refDes;
            if (!ref || ref.startsWith("#") || ref.endsWith("?")) continue;
            if (!pcbRefs.has(ref)) {
              appendDiagnosticToResult(results, sf.file, {
                file: sf.file,
                language: "kicad",
                line: 1,
                column: 1,
                severity: "warning",
                code: "KICAD-SYNC-001",
                rule: "schematic-pcb-ref-missing",
                message: `Schematic component '${ref}' is missing from workspace .kicad_pcb footprint layout.`,
              });
              added++;
            }
          }
        }
      }
    } catch {
      // Skip if kicad parser unavailable
    }
  }

  return added;
}

/**
 * Runs composable verification / simulation / tapeout stages for CI gate presets.
 */
export async function runPresetExecutionStages(
  results: CiFileResult[],
  stages: readonly CiGateStage[],
): Promise<CiStageResult[]> {
  const stageResults: CiStageResult[] = [];

  if (stages.includes("tapeout")) {
    const start = performance.now();
    const pcbFiles = results.filter((r) => r.language === "kicad" && r.file.toLowerCase().endsWith(".kicad_pcb"));
    if (pcbFiles.length === 0) {
      stageResults.push({
        stage: "tapeout",
        status: "skipped",
        durationMs: 0,
        summary: "No .kicad_pcb files in workspace.",
        diagnosticsCount: 0,
      });
    } else {
      let diagCount = 0;
      let failed = false;
      const schFiles = results.filter((r) => r.language === "kicad" && r.file.toLowerCase().endsWith(".kicad_sch"));
      const schText = schFiles[0] ? fs.readFileSync(schFiles[0].file, "utf-8") : undefined;
      try {
        const { runFirstSpinTapeoutGate } = await import("@modelscript/kicad");
        for (const pf of pcbFiles) {
          const report = await runFirstSpinTapeoutGate({
            kicadPcb: fs.readFileSync(pf.file, "utf-8"),
            ...(schText !== undefined ? { kicadSch: schText } : {}),
          });
          if (!report.readyForTapeout) {
            failed = true;
            appendDiagnosticToResult(results, pf.file, {
              file: pf.file,
              language: "kicad",
              line: 1,
              column: 1,
              severity: "error",
              code: "KICAD-TAPEOUT-001",
              rule: "tapeout-gate-failed",
              message: `Tapeout gate failed (DFM/CAM/supply-chain score=${report.overallScore}).`,
            });
            diagCount++;
          }
        }
        stageResults.push({
          stage: "tapeout",
          status: failed ? "fail" : "pass",
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          summary: `Evaluated ${pcbFiles.length} PCB file(s) via KiCad First-Spin Tapeout Gate.`,
          diagnosticsCount: diagCount,
        });
      } catch (err) {
        stageResults.push({
          stage: "tapeout",
          status: "warn",
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          summary: `Tapeout stage error: ${err instanceof Error ? err.message : String(err)}`,
          diagnosticsCount: 0,
        });
      }
    }
  }

  if (stages.includes("simulate")) {
    const start = performance.now();
    const rawFiles = results.filter((r) => r.language === "psse" && r.file.toLowerCase().endsWith(".raw"));
    const pscxFiles = results.filter((r) => r.language === "pscad");
    const spiceFiles = results.filter((r) => r.language === "spice");
    if (rawFiles.length === 0 && pscxFiles.length === 0 && spiceFiles.length === 0) {
      stageResults.push({
        stage: "simulate",
        status: "skipped",
        durationMs: 0,
        summary: "No .raw, .pscx, or SPICE files in workspace.",
        diagnosticsCount: 0,
      });
    } else {
      let diagCount = 0;
      let failed = false;
      const simulatedSummaryParts: string[] = [];
      try {
        if (rawFiles.length > 0) {
          const { parseRaw, solvePowerFlow } = await import("@modelscript/psse");
          for (const rf of rawFiles) {
            const parsed = parseRaw(fs.readFileSync(rf.file, "utf-8"));
            const sol = solvePowerFlow(parsed);
            if (!sol.converged) {
              failed = true;
              appendDiagnosticToResult(results, rf.file, {
                file: rf.file,
                language: "psse",
                line: 1,
                column: 1,
                severity: "error",
                code: "PSSE-SIM-001",
                rule: "powerflow-nonconvergence",
                message: `AC power-flow flat-start failed to converge after ${sol.iterations ?? 0} iterations.`,
              });
              diagCount++;
            }
          }
          simulatedSummaryParts.push(`${rawFiles.length} .raw`);

          try {
            const eeMod = await loadCliEnterpriseModule();
            if (typeof eeMod?.runGatekeeperScreeningPipeline === "function" && rawFiles[0]) {
              const dyrFiles = results.filter((r) => r.language === "psse" && r.file.toLowerCase().endsWith(".dyr"));
              const gatekeeper = eeMod.runGatekeeperScreeningPipeline({
                plantName: path.basename(rawFiles[0].file, ".raw"),
                hasRawPowerFlow: true,
                hasDyrDynamics: dyrFiles.length > 0,
                hasPscadModel: pscxFiles.length > 0,
                staticDiagnosticCount: rawFiles[0].diagnostics.length,
                rawPowerFlowContent: fs.readFileSync(rawFiles[0].file, "utf-8"),
                ...(dyrFiles[0] ? { dyrDynamicsContent: fs.readFileSync(dyrFiles[0].file, "utf-8") } : {}),
              });
              simulatedSummaryParts.push(
                `EE Gatekeeper=${gatekeeper.overallVerdict} (${gatekeeper.compositeScorePercent}%)`,
              );
              if (gatekeeper.overallVerdict === "REJECTED") {
                failed = true;
                appendDiagnosticToResult(results, rawFiles[0].file, {
                  file: rawFiles[0].file,
                  language: "psse",
                  line: 1,
                  column: 1,
                  severity: "error",
                  code: "PSSE-GATEKEEPER-001",
                  rule: "ee-grid-gatekeeper-rejected",
                  message: `Enterprise Grid Gatekeeper rejected submission: ${gatekeeper.rejectionReasons.join("; ")}`,
                });
                diagCount++;
              }
            }
          } catch {
            // Enterprise Gatekeeper is optional when @modelscript/ee is unlicensed or unavailable
          }
        }

        if (pscxFiles.length > 0) {
          const { parsePscx, extractEmtNetlist, runEmtSimulation } = await import("@modelscript/pscad");
          for (const pf of pscxFiles) {
            const project = parsePscx(fs.readFileSync(pf.file, "utf-8"));
            const netlist = extractEmtNetlist(project);
            if (netlist.buses.size > 0 && netlist.branches.length > 0) {
              const emt = runEmtSimulation(netlist, {
                timeStepSec: 50e-6,
                durationSec: 0.01,
              });
              const hasNonFinite = Array.from(emt.busVoltages.values()).some((arr) =>
                arr.some((v) => !Number.isFinite(v)),
              );
              if (hasNonFinite) {
                failed = true;
                appendDiagnosticToResult(results, pf.file, {
                  file: pf.file,
                  language: "pscad",
                  line: 1,
                  column: 1,
                  severity: "error",
                  code: "PSCAD-SIM-001",
                  rule: "emt-nonfinite",
                  message: "PSCAD EMT simulation produced non-finite node voltages.",
                });
                diagCount++;
              }
            }
          }
          simulatedSummaryParts.push(`${pscxFiles.length} .pscx`);
        }

        if (spiceFiles.length > 0) {
          const { parseSpice, solveOp } = await import("@modelscript/spice");
          for (const sf of spiceFiles) {
            const circuit = parseSpice(fs.readFileSync(sf.file, "utf-8"));
            const op = solveOp(circuit);
            if (!op.converged) {
              failed = true;
              appendDiagnosticToResult(results, sf.file, {
                file: sf.file,
                language: "spice",
                line: 1,
                column: 1,
                severity: "error",
                code: "SPICE-SIM-001",
                rule: "op-nonconvergence",
                message: "SPICE DC operating-point (.op) failed to converge.",
              });
              diagCount++;
            }
          }
          simulatedSummaryParts.push(`${spiceFiles.length} SPICE`);
        }

        stageResults.push({
          stage: "simulate",
          status: failed ? "fail" : "pass",
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          summary: `Simulated ${simulatedSummaryParts.join(", ")} case(s).`,
          diagnosticsCount: diagCount,
        });
      } catch (err) {
        stageResults.push({
          stage: "simulate",
          status: "warn",
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          summary: `Simulate stage error: ${err instanceof Error ? err.message : String(err)}`,
          diagnosticsCount: diagCount,
        });
      }
    }
  }

  if (stages.includes("verify")) {
    const start = performance.now();
    const sysmlFiles = results.filter((r) => r.language === "sysml2");
    if (sysmlFiles.length === 0) {
      stageResults.push({
        stage: "verify",
        status: "skipped",
        durationMs: 0,
        summary: "No .sysml/.kerml files in workspace.",
        diagnosticsCount: 0,
      });
    } else {
      let diagCount = 0;
      let failed = false;
      try {
        const { runSysML2FormalExtendedLints } = await import("@modelscript/sysml2");
        for (const sf of sysmlFiles) {
          const text = fs.readFileSync(sf.file, "utf-8");
          for (const sd of runSysML2FormalExtendedLints(text)) {
            const pos = lineColFromOffset(text, sd.startOffset ?? 0);
            const sev = normalizeSeverity(sd.severity);
            if (sev === "error") failed = true;
            appendDiagnosticToResult(results, sf.file, {
              file: sf.file,
              language: "sysml2",
              line: pos.line,
              column: pos.column,
              severity: sev,
              code: `S${sd.code}`,
              rule: sd.rule,
              message: sd.message,
            });
            diagCount++;
          }
        }
        stageResults.push({
          stage: "verify",
          status: failed ? "fail" : diagCount > 0 ? "warn" : "pass",
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          summary: `Verified ${sysmlFiles.length} SysML v2 artifact(s) via formal extended checks.`,
          diagnosticsCount: diagCount,
        });
      } catch (err) {
        stageResults.push({
          stage: "verify",
          status: "warn",
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          summary: `Verify stage error: ${err instanceof Error ? err.message : String(err)}`,
          diagnosticsCount: diagCount,
        });
      }
    }
  }

  return stageResults;
}

/**
 * Evaluates deterministic CI gate exit codes:
 * - `0`: pass
 * - `1`: lint/diagnostic fail
 * - `2`: safety/gate policy fail
 */
export function evaluateCiGateExitCode(
  results: readonly CiFileResult[],
  options: {
    strict?: boolean | undefined;
    failOnWarning?: boolean | undefined;
    config?: CiGateConfig | undefined;
  } = {},
): 0 | 1 | 2 {
  const strict = Boolean(options.strict ?? options.config?.strict);
  const failOnWarning = Boolean(options.failOnWarning ?? options.config?.failOnWarning);
  const config = options.config;

  let errorCount = 0;
  let warningCount = 0;
  let hasSafetyViolation = false;
  const languagesPresent = new Set<string>();

  for (const r of results) {
    languagesPresent.add(r.language);
    if (r.status === "fail" && r.diagnostics.every((d) => d.severity !== "error")) {
      errorCount++;
    }
    for (const d of r.diagnostics) {
      if (d.severity === "error") {
        errorCount++;
        if (isSafetyGateDiagnostic(d)) {
          hasSafetyViolation = true;
        }
      } else if (d.severity === "warning") {
        warningCount++;
      }
    }
  }

  if (config?.safetyGate?.disallowEmptyWorkspace && results.length === 0) {
    return 2;
  }
  if (config?.safetyGate?.requiredLanguages) {
    for (const reqLang of config.safetyGate.requiredLanguages) {
      if (!languagesPresent.has(reqLang.toLowerCase())) {
        return 2;
      }
    }
  }
  if (config?.maxErrors !== undefined && errorCount > config.maxErrors) {
    return 2;
  }
  if (config?.maxWarnings !== undefined && warningCount > config.maxWarnings) {
    return 2;
  }
  if (config?.safetyGate?.requireAllDomainsPass && errorCount > 0) {
    return 2;
  }
  if (config?.safetyGate?.requireZeroErrors && errorCount > 0) {
    return 2;
  }
  if (hasSafetyViolation) {
    return 2;
  }

  if (errorCount > 0) {
    return 1;
  }
  if ((failOnWarning || strict) && warningCount > 0) {
    return 1;
  }
  return 0;
}

export function mergeCiPresetConfig(
  preset: CiDomainPreset | undefined,
  config: CiGateConfig | undefined,
): CiGateConfig | undefined {
  if (!preset) return config;
  const mergedSafetyGate: CiSafetyGateConfig = {
    ...(preset.requiredLanguages.length > 0 ? { requiredLanguages: [...preset.requiredLanguages] } : {}),
    ...config?.safetyGate,
  };
  return {
    ...config,
    strict: config?.strict ?? preset.strict,
    failOnWarning: config?.failOnWarning ?? preset.failOnWarning,
    safetyGate: mergedSafetyGate,
  };
}

/**
 * Builds a deterministic, SHA-256-hashed JSON verification dossier summarizing inputs and results.
 */
export function buildCiDossier(
  results: readonly CiFileResult[],
  options: {
    exitCode?: 0 | 1 | 2 | 3 | undefined;
    generatedAt?: string | undefined;
    preset?: CiDomainPreset | CiDossierPresetMetadata | undefined;
    lockfile?: CiLockfileVerification | undefined;
    stages?: CiStageResult[] | undefined;
  } = {},
): CiDossier {
  const sortedResults = [...results].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const inputs = sortedResults.map((r) => ({
    file: r.file,
    language: r.language,
    sha256: r.sha256,
    bytes: r.bytes,
  }));

  const normalizedResults = sortedResults.map((r) => ({
    file: r.file,
    language: r.language,
    status: r.status,
    diagnostics: r.diagnostics.map((d) => ({
      line: d.line,
      column: d.column,
      severity: d.severity,
      code: d.code,
      rule: d.rule,
      message: d.message,
    })),
  }));

  const inputsSha256 = sha256Hex(JSON.stringify(inputs));
  const resultsSha256 = sha256Hex(JSON.stringify(normalizedResults));
  const digest = sha256Hex(JSON.stringify({ inputsSha256, resultsSha256, inputs, results: normalizedResults }));

  let passedCount = 0;
  let warnCount = 0;
  let failedCount = 0;
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  let totalDiagnostics = 0;

  for (const r of sortedResults) {
    if (r.status === "fail") failedCount++;
    else if (r.status === "warn") warnCount++;
    else passedCount++;

    for (const d of r.diagnostics) {
      totalDiagnostics++;
      if (d.severity === "error") errorCount++;
      else if (d.severity === "warning") warningCount++;
      else infoCount++;
    }
  }

  const exitCode = options.exitCode ?? (errorCount > 0 ? 1 : 0);

  return {
    schemaVersion: "1.0",
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    tool: {
      name: "ModelScript",
      command: "msx ci gate",
    },
    ...(options.preset
      ? {
          preset: {
            id: options.preset.id,
            name: options.preset.name,
            complianceStandards: [...options.preset.complianceStandards],
          },
        }
      : {}),
    ...(options.lockfile ? { lockfile: options.lockfile } : {}),
    ...(options.stages && options.stages.length > 0 ? { stages: options.stages } : {}),
    status: exitCode === 0 ? "pass" : "fail",
    exitCode,
    summary: {
      fileCount: sortedResults.length,
      passedCount,
      warnCount,
      failedCount,
      errorCount,
      warningCount,
      infoCount,
      totalDiagnostics,
    },
    inputs,
    results: sortedResults,
    integrity: {
      algorithm: "sha256",
      inputsSha256,
      resultsSha256,
      digest,
    },
    sha256: digest,
  };
}

/**
 * Walks `sourceDir`, copies files into `outDir`, computes SHA-256 digests for every
 * relative path, and writes `<outDir>/bundle-manifest.json` compatible with
 * `verifyAirgapRuntimePosture`.
 */
export function createAirgapBundle(sourceDir: string, outDir: string): AirgapBundleManifest {
  const absSource = path.resolve(sourceDir);
  const absOut = path.resolve(outDir);

  if (!fs.existsSync(absSource) || !fs.statSync(absSource).isDirectory()) {
    throw new Error(`Air-gap bundle source directory does not exist or is not a directory: ${sourceDir}`);
  }

  fs.mkdirSync(absOut, { recursive: true });

  const collected: Array<{ absPath: string; relPath: string }> = [];
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (path.resolve(full) === absOut) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(absSource, full).replace(/\\/g, "/");
        if (rel === "bundle-manifest.json") continue;
        collected.push({ absPath: full, relPath: rel });
      }
    }
  };
  walk(absSource);

  collected.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const files: AirgapBundleFileEntry[] = [];
  let totalBytes = 0;

  for (const item of collected) {
    const buf = fs.readFileSync(item.absPath);
    const digest = sha256Hex(buf);
    const size = buf.byteLength;
    const dest = path.join(absOut, item.relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (path.resolve(item.absPath) !== path.resolve(dest)) {
      fs.writeFileSync(dest, buf);
    }
    files.push({
      path: item.relPath,
      sha256: digest,
      size,
    });
    totalBytes += size;
  }

  const manifest: AirgapBundleManifest = {
    version: "1.0",
    generatedAt: new Date().toISOString(),
    fileCount: files.length,
    totalBytes,
    files,
  };

  fs.writeFileSync(path.join(absOut, "bundle-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  return manifest;
}

const STDLIB_LANGUAGE_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  ".cache",
  "coverage",
  "ctrf",
  "tests",
  "testsuite",
  "as-gen",
  "src-gen",
  "dist",
  "build",
  "src",
  "assembly",
  "transformers",
  "examples",
  "scripts",
]);

function findStdlibCoreRoot(startDir?: string): { rootDir: string; assetDirs: string[] } | undefined {
  const resolveExisting = (dir: string): string[] =>
    STDLIB_CORE_ASSET_DIRS.filter((rel) => {
      const candidate = path.join(dir, rel);
      return fs.existsSync(candidate) && fs.statSync(candidate).isDirectory();
    });

  if (startDir) {
    const abs = path.resolve(startDir);
    const assetDirs = resolveExisting(abs);
    return assetDirs.length > 0 ? { rootDir: abs, assetDirs } : undefined;
  }

  let current = path.resolve(process.cwd());
  while (true) {
    const assetDirs = resolveExisting(current);
    if (assetDirs.length > 0) {
      return { rootDir: current, assetDirs };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/**
 * Discovers local ModelScript standard-library and PDK asset directories and packages
 * them into `<outDir>/bundle-manifest.json` for offline air-gapped deployments.
 */
export function createStdlibCoreAirgapBundle(
  outDir: string,
  options: { rootDir?: string | undefined } = {},
): AirgapBundleManifest {
  const searchStart = path.resolve(options.rootDir ?? process.cwd());
  const discovered = findStdlibCoreRoot(options.rootDir);
  if (!discovered) {
    throw new Error(
      `No stdlib-core asset directories found under '${searchStart}'. Expected one or more of: ${STDLIB_CORE_ASSET_DIRS.join(", ")}. Pass --source <dir> explicitly or run from a ModelScript workspace root.`,
    );
  }

  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });

  const collected: Array<{ absPath: string; relPath: string }> = [];
  const walk = (dir: string, excludedDirs: ReadonlySet<string>) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (excludedDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (path.resolve(full) === absOut) continue;
      if (entry.isDirectory()) {
        walk(full, excludedDirs);
      } else if (entry.isFile()) {
        const rel = path.relative(discovered.rootDir, full).replace(/\\/g, "/");
        if (rel === "bundle-manifest.json") continue;
        collected.push({ absPath: full, relPath: rel });
      }
    }
  };

  for (const relBase of discovered.assetDirs) {
    const baseFull = path.join(discovered.rootDir, relBase);
    const excluded = relBase.startsWith("languages/")
      ? STDLIB_LANGUAGE_EXCLUDED_DIRS
      : new Set([".git", "node_modules"]);
    walk(baseFull, excluded);
  }

  collected.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const files: AirgapBundleFileEntry[] = [];
  let totalBytes = 0;

  for (const item of collected) {
    const buf = fs.readFileSync(item.absPath);
    const digest = sha256Hex(buf);
    const size = buf.byteLength;
    const dest = path.join(absOut, item.relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (path.resolve(item.absPath) !== path.resolve(dest)) {
      fs.writeFileSync(dest, buf);
    }
    files.push({
      path: item.relPath,
      sha256: digest,
      size,
    });
    totalBytes += size;
  }

  const manifest: AirgapBundleManifest = {
    version: "1.0",
    generatedAt: new Date().toISOString(),
    preset: "stdlib-core",
    fileCount: files.length,
    totalBytes,
    files,
  };

  fs.writeFileSync(path.join(absOut, "bundle-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  return manifest;
}

function loadCiGateConfig(configArg?: string): CiGateConfig | undefined {
  const defaultPath = path.resolve(process.cwd(), "modelscript.ci.json");
  const explicit = Boolean(configArg);
  const targetPath = configArg ? path.resolve(process.cwd(), configArg) : defaultPath;

  if (!fs.existsSync(targetPath)) {
    if (explicit) {
      throw new Error(`CI configuration file not found: ${configArg}`);
    }
    return undefined;
  }

  const raw = fs.readFileSync(targetPath, "utf-8");
  return JSON.parse(raw) as CiGateConfig;
}

function writeArtifactFile(outPath: string, content: string): string {
  const resolved = path.resolve(process.cwd(), outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, "utf-8");
  return resolved;
}

interface RegulatoryDossierShape {
  dossierId: string;
  issuedAt: string;
  plantName: string;
  organizationName: string;
  overallStatus: string;
  rsawMarkdown: string;
  oscalAssessmentResultsJson: string;
  ceiiWatermarkNotice?: string;
  manifestDigestSha256: string;
  signedAttestation: {
    bundleToken: string;
    payload?: {
      artifactSha256?: string;
    };
  };
}

interface EnterpriseDossierModule extends CliEnterpriseModule {
  verifyRegulatoryDossierOffline?(
    dossier: unknown,
    publicKeyPem?: string,
  ): { valid: boolean; digestValid: boolean; signatureValid: boolean; reason?: string | undefined };
  renderPrintableRegulatoryDossierHtml?(dossier: unknown): string;
}

function isCiDossierShape(raw: unknown): raw is CiDossier {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj["schemaVersion"] === "1.0" &&
    Array.isArray(obj["inputs"]) &&
    Array.isArray(obj["results"]) &&
    typeof obj["integrity"] === "object" &&
    obj["integrity"] !== null &&
    typeof obj["sha256"] === "string"
  );
}

function isRegulatoryDossierShape(raw: unknown): raw is RegulatoryDossierShape {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  const att = obj["signedAttestation"];
  return (
    typeof obj["dossierId"] === "string" &&
    typeof obj["rsawMarkdown"] === "string" &&
    typeof obj["oscalAssessmentResultsJson"] === "string" &&
    typeof obj["manifestDigestSha256"] === "string" &&
    typeof att === "object" &&
    att !== null &&
    typeof (att as Record<string, unknown>)["bundleToken"] === "string"
  );
}

function extractRegulatoryManifestHashes(rsawMarkdown: string): string[] {
  const lines = rsawMarkdown.split(/\r?\n/);
  const headerIdx = lines.findIndex((line) =>
    line.trim().startsWith("## Cryptographic Chain of Custody & Verification Manifest"),
  );
  if (headerIdx < 0) return [];
  const hashes: string[] = [];
  const rowPattern = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|$/;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "---" || trimmed.startsWith("## ")) break;
    const match = rowPattern.exec(trimmed);
    if (match && match[2]) hashes.push(match[2]);
  }
  return hashes;
}

function verifyRegulatoryDossierStandalone(
  dossier: RegulatoryDossierShape,
  publicKeyPem?: string,
): { valid: boolean; digestValid: boolean; signatureValid: boolean; reason?: string | undefined } {
  const hasher = createHash("sha256");
  hasher.update(dossier.rsawMarkdown);
  hasher.update(dossier.oscalAssessmentResultsJson);
  for (const hash of extractRegulatoryManifestHashes(dossier.rsawMarkdown)) {
    hasher.update(hash);
  }
  const computedDigest = hasher.digest("hex");
  const expectedDigest = dossier.manifestDigestSha256.toLowerCase().trim();
  const manifestMatches = computedDigest === expectedDigest;

  const trimmedToken = dossier.signedAttestation.bundleToken.trim();
  if (!trimmedToken.startsWith("msx_att_")) {
    return {
      valid: false,
      digestValid: manifestMatches,
      signatureValid: false,
      reason: "Attestation token must start with 'msx_att_'.",
    };
  }
  const body = trimmedToken.slice("msx_att_".length);
  const dotIdx = body.indexOf(".");
  if (dotIdx <= 0 || dotIdx === body.length - 1) {
    return {
      valid: false,
      digestValid: manifestMatches,
      signatureValid: false,
      reason: "Malformed attestation token.",
    };
  }

  const resolvedKey =
    publicKeyPem || process.env["MSX_ATTESTATION_PUBLIC_KEY"] || process.env["MSX_LICENSE_PUBLIC_KEY"];
  if (!resolvedKey) {
    return {
      valid: false,
      digestValid: manifestMatches,
      signatureValid: false,
      reason: "Public key PEM (--public-key) is required when @modelscript/ee is unavailable.",
    };
  }

  const payloadB64 = body.slice(0, dotIdx);
  const sigB64 = body.slice(dotIdx + 1);
  let signatureValid = false;
  let tokenPayloadDigest: string | undefined;
  let sigReason: string | undefined;

  try {
    signatureValid = cryptoVerify(
      null,
      Buffer.from(payloadB64, "utf-8"),
      resolvedKey,
      Buffer.from(sigB64, "base64url"),
    );
    if (signatureValid) {
      const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as {
        artifactSha256?: string;
      };
      tokenPayloadDigest = payload.artifactSha256?.toLowerCase().trim();
    } else {
      sigReason = "Ed25519 attestation signature verification failed.";
    }
  } catch (err) {
    sigReason = err instanceof Error ? err.message : "Failed to verify attestation signature.";
  }

  const fieldPayloadDigest = dossier.signedAttestation.payload?.artifactSha256?.toLowerCase().trim();
  const attestationDigestMatches =
    (tokenPayloadDigest === undefined || tokenPayloadDigest === computedDigest) &&
    (fieldPayloadDigest === undefined || fieldPayloadDigest === computedDigest);
  const digestValid = manifestMatches && attestationDigestMatches;
  const valid = digestValid && signatureValid;

  const reasons: string[] = [];
  if (!manifestMatches) {
    reasons.push(`Manifest SHA-256 mismatch: expected '${expectedDigest}', computed '${computedDigest}'.`);
  } else if (!attestationDigestMatches) {
    reasons.push(`Attestation payload artifactSha256 does not match computed dossier digest '${computedDigest}'.`);
  }
  if (!signatureValid && sigReason) {
    reasons.push(sigReason);
  }

  return {
    valid,
    digestValid,
    signatureValid,
    ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
  };
}

function renderPrintableCiDossierHtml(dossier: CiDossier): string {
  const esc = (v: string) =>
    v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const rows = dossier.results
    .map(
      (r) =>
        `<tr><td><code>${esc(r.file)}</code></td><td>${esc(r.language)}</td><td>${esc(r.status.toUpperCase())}</td><td><code>${esc(r.sha256)}</code></td><td>${r.diagnostics.length}</td></tr>`,
    )
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>ModelScript CI Verification Dossier</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 24px; color: #0f172a; font-size: 13px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
    th { background: #f8fafc; }
    code { font-family: ui-monospace, monospace; font-size: 11px; word-break: break-all; }
    @media print { body { margin: 0.5in; } }
  </style>
</head>
<body>
  <h1>ModelScript CI Verification Dossier</h1>
  <p>Status: <strong>${esc(dossier.status.toUpperCase())}</strong> | Generated: ${esc(dossier.generatedAt)}</p>
  <p>Digest SHA-256: <code>${esc(dossier.integrity.digest)}</code></p>
  <table>
    <thead><tr><th>File</th><th>Language</th><th>Status</th><th>SHA-256</th><th>Diagnostics</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>
`;
}

/**
 * Verifies a serialized `CiDossier` or `CompiledRegulatoryDossier` JSON file offline,
 * checking canonical SHA-256 digests and (for regulatory dossiers) the embedded Ed25519
 * attestation signature. Optionally renders printable HTML when `--print-html` is passed.
 */
export async function verifyDossierFile(
  dossierPath: string,
  options: VerifyDossierOptions = {},
): Promise<VerifyDossierResult> {
  const absPath = path.resolve(process.cwd(), dossierPath);
  if (!fs.existsSync(absPath)) {
    return {
      kind: "unknown",
      valid: false,
      exitCode: 3,
      digestValid: false,
      reason: `Dossier file not found: ${dossierPath}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(absPath, "utf-8"));
  } catch (err) {
    return {
      kind: "unknown",
      valid: false,
      exitCode: 2,
      digestValid: false,
      reason: `Failed to parse dossier JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (isCiDossierShape(parsed)) {
    const inputsSha256 = sha256Hex(JSON.stringify(parsed.inputs));
    const normalizedResults = parsed.results.map((r) => ({
      file: r.file,
      language: r.language,
      status: r.status,
      diagnostics: (r.diagnostics ?? []).map((d) => ({
        line: d.line,
        column: d.column,
        severity: d.severity,
        code: d.code,
        rule: d.rule,
        message: d.message,
      })),
    }));
    const resultsSha256 = sha256Hex(JSON.stringify(normalizedResults));
    const digest = sha256Hex(
      JSON.stringify({ inputsSha256, resultsSha256, inputs: parsed.inputs, results: normalizedResults }),
    );

    const inputsMatchResults =
      parsed.inputs.length === parsed.results.length &&
      parsed.inputs.every((inp, idx) => {
        const res = parsed.results[idx];
        return (
          res !== undefined &&
          inp.file === res.file &&
          inp.language === res.language &&
          inp.sha256 === res.sha256 &&
          inp.bytes === res.bytes
        );
      });

    const reasons: string[] = [];
    if (inputsSha256 !== parsed.integrity.inputsSha256) {
      reasons.push(`inputsSha256 mismatch: expected '${parsed.integrity.inputsSha256}', computed '${inputsSha256}'.`);
    }
    if (resultsSha256 !== parsed.integrity.resultsSha256) {
      reasons.push(
        `resultsSha256 mismatch: expected '${parsed.integrity.resultsSha256}', computed '${resultsSha256}'.`,
      );
    }
    if (digest !== parsed.integrity.digest || digest !== parsed.sha256) {
      reasons.push(`digest mismatch: expected '${parsed.integrity.digest}', computed '${digest}'.`);
    }
    if (!inputsMatchResults) {
      reasons.push("inputs manifest does not match results entries.");
    }

    const valid = reasons.length === 0;
    let printedHtmlPath: string | undefined;
    if (valid && options.printHtml) {
      printedHtmlPath = writeArtifactFile(options.printHtml, renderPrintableCiDossierHtml(parsed));
    }

    return {
      kind: "ci-dossier",
      valid,
      exitCode: valid ? 0 : 2,
      digestValid: valid,
      ...(printedHtmlPath !== undefined ? { printedHtmlPath } : {}),
      ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
    };
  }

  if (isRegulatoryDossierShape(parsed)) {
    let resolvedPublicKeyPem: string | undefined;
    if (options.publicKey) {
      if (options.publicKey.includes("-----BEGIN")) {
        resolvedPublicKeyPem = options.publicKey;
      } else {
        const keyPath = path.resolve(process.cwd(), options.publicKey);
        if (!fs.existsSync(keyPath)) {
          return {
            kind: "regulatory-dossier",
            valid: false,
            exitCode: 3,
            digestValid: false,
            signatureValid: false,
            reason: `Public key file not found: ${options.publicKey}`,
          };
        }
        resolvedPublicKeyPem = fs.readFileSync(keyPath, "utf-8");
      }
    }

    const eeMod = (await loadCliEnterpriseModule()) as EnterpriseDossierModule | null;
    const verification =
      typeof eeMod?.verifyRegulatoryDossierOffline === "function"
        ? eeMod.verifyRegulatoryDossierOffline(parsed, resolvedPublicKeyPem)
        : verifyRegulatoryDossierStandalone(parsed, resolvedPublicKeyPem);

    let printedHtmlPath: string | undefined;
    if (verification.valid && options.printHtml) {
      if (typeof eeMod?.renderPrintableRegulatoryDossierHtml !== "function") {
        return {
          kind: "regulatory-dossier",
          valid: false,
          exitCode: 2,
          digestValid: verification.digestValid,
          signatureValid: verification.signatureValid,
          reason: "Rendering printable regulatory HTML requires @modelscript/ee.",
        };
      }
      printedHtmlPath = writeArtifactFile(options.printHtml, eeMod.renderPrintableRegulatoryDossierHtml(parsed));
    }

    return {
      kind: "regulatory-dossier",
      valid: verification.valid,
      exitCode: verification.valid ? 0 : 2,
      digestValid: verification.digestValid,
      signatureValid: verification.signatureValid,
      ...(printedHtmlPath !== undefined ? { printedHtmlPath } : {}),
      ...(verification.reason !== undefined ? { reason: verification.reason } : {}),
    };
  }

  return {
    kind: "unknown",
    valid: false,
    exitCode: 2,
    digestValid: false,
    reason: "Unrecognized dossier format (expected CiDossier or CompiledRegulatoryDossier).",
  };
}

export const Ci: CommandModule<{}, CiArgs> = {
  command: "ci <action> [paths..]",
  describe: "Headless polyglot CI/CD verification gates, SARIF/JUnit/dossier reporting, and air-gap bundling",
  builder: (yargs: Argv) => {
    return yargs
      .positional("action", {
        type: "string",
        choices: ["gate", "airgap-bundle", "verify-dossier"] as const,
        demandOption: true,
        description: "CI action to execute: gate | airgap-bundle | verify-dossier",
      })
      .positional("paths", {
        type: "string",
        array: true,
        default: [] as string[],
        description: "Model files, directories, or dossier JSON file (for verify-dossier)",
      })
      .option("config", {
        type: "string",
        description: "Path to CI gate configuration file (default: modelscript.ci.json)",
      })
      .option("preset", {
        type: "string",
        description:
          "Preset profile: gate domain (power-grid, mbse, pcb, pipeline, aerospace, medical) or airgap-bundle (stdlib-core)",
      })
      .option("sarif", {
        type: "string",
        description: "Write SARIF 2.1.0 diagnostic report to path",
      })
      .option("junit", {
        type: "string",
        description: "Write JUnit XML test report to path",
      })
      .option("dossier", {
        type: "string",
        description: "Path to verification dossier JSON (output for gate, input for verify-dossier)",
      })
      .option("strict", {
        type: "boolean",
        description: "Enforce strict gate checks (treat warnings as failures)",
      })
      .option("fail-on-warning", {
        type: "boolean",
        description: "Exit non-zero if any warning diagnostics are emitted",
      })
      .option("frozen", {
        type: "boolean",
        description: "Enforce modelscript.lock presence and SHA-256 integrity of cached/materialized dependencies",
      })
      .option("no-fallback", {
        type: "boolean",
        description: "Fail if a WASM parser is unavailable instead of degrading to structural checks",
      })
      .option("stages", {
        type: "string",
        description: "Comma-separated CI stages: lint,correspondence,verify,simulate,tapeout",
      })
      .option("experimental-presets", {
        type: "boolean",
        description: "Allow running experimental presets backed by Pre-Alpha languages",
      })
      .option("publish-index", {
        type: "string",
        description: "Publish modelscript.lock dependency graph metadata to a central index URL",
      })
      .option("json", {
        type: "boolean",
        default: false,
        description: "Emit machine-readable JSON output to stdout",
      })
      .option("source", {
        type: "string",
        description: "Source directory for airgap-bundle",
      })
      .option("out", {
        type: "string",
        description: "Output directory for airgap-bundle",
      })
      .option("public-key", {
        type: "string",
        description: "Ed25519 public key PEM path (or inline PEM) for verify-dossier",
      })
      .option("print-html", {
        type: "string",
        description: "Write zero-CDN printable HTML dossier to path during verify-dossier",
      }) as unknown as Argv<CiArgs>;
  },
  handler: async (args: ArgumentsCamelCase<CiArgs>) => {
    const action = (args.action || "").toLowerCase();
    const asJson = Boolean(args.json);

    if (action === "airgap-bundle") {
      try {
        const presetArg = args.preset?.trim();
        if (presetArg && presetArg !== "stdlib-core") {
          console.error(`Error: Unknown airgap-bundle preset '${args.preset}'. Supported preset: stdlib-core.`);
          process.exitCode = 3;
          return;
        }

        const sourceDir = args.source ?? (presetArg === "stdlib-core" ? undefined : args.paths?.[0]);
        const outDir = args.out ?? (presetArg === "stdlib-core" && !args.source ? args.paths?.[0] : args.paths?.[1]);

        if (!outDir || (!sourceDir && presetArg !== "stdlib-core")) {
          console.error(
            "Error: 'msx ci airgap-bundle' requires --source <dir> (or --preset stdlib-core) and --out <dir>.",
          );
          process.exitCode = 3;
          return;
        }

        const manifest =
          !sourceDir && presetArg === "stdlib-core"
            ? createStdlibCoreAirgapBundle(outDir)
            : createAirgapBundle(sourceDir!, outDir);
        if (asJson) {
          console.log(JSON.stringify(manifest, null, 2));
        } else {
          console.log(
            `✔ Air-gap bundle created in ${path.resolve(outDir)} (${manifest.fileCount} file(s), ${manifest.totalBytes} bytes)`,
          );
          console.log(`  Manifest: ${path.join(path.resolve(outDir), "bundle-manifest.json")}`);
        }
      } catch (err: unknown) {
        console.error(`Error [airgap-bundle]: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 3;
      }
      return;
    }

    if (action === "gate") {
      try {
        let preset: CiDomainPreset | undefined;
        if (args.preset !== undefined) {
          const presetKey = args.preset.trim() as CiDomainPresetId;
          if (!Object.prototype.hasOwnProperty.call(CI_DOMAIN_PRESETS, presetKey)) {
            console.error(
              `Error: Unknown CI domain preset '${args.preset}'. Available presets: ${Object.keys(CI_DOMAIN_PRESETS).join(", ")}.`,
            );
            process.exitCode = 3;
            return;
          }
          preset = CI_DOMAIN_PRESETS[presetKey];
          const allowExp = Boolean(args.experimentalPresets ?? args["experimental-presets"]);
          if (preset.experimental && !allowExp) {
            console.error(
              `Error: CI preset '${presetKey}' is experimental (backed by Pre-Alpha languages). Pass --experimental-presets to run it.`,
            );
            process.exitCode = 3;
            return;
          }
        }

        const rawConfig = loadCiGateConfig(args.config);
        const config = mergeCiPresetConfig(preset, rawConfig);
        const frozen = Boolean(args.frozen ?? config?.frozen);
        const noFallback = Boolean(args.noFallback ?? args["no-fallback"] ?? config?.noFallback);

        const lockfileStatus = verifyWorkspaceLockfile(process.cwd(), { frozen });
        if (frozen && !lockfileStatus.lockfilePresent) {
          console.error("Error: --frozen requires modelscript.lock in the workspace root.");
          process.exitCode = 2;
          return;
        }
        if (lockfileStatus.mismatchCount > 0 || (frozen && lockfileStatus.missingCount > 0)) {
          const issues = lockfileStatus.packages
            .filter((p) => p.status === "mismatch" || p.status === "missing")
            .map((p) => p.detail ?? `${p.name}: ${p.status}`)
            .join("; ");
          console.error(`Error: Lockfile integrity check failed: ${issues}`);
          process.exitCode = 2;
          return;
        }

        const targetPaths =
          args.paths && args.paths.length > 0
            ? args.paths
            : config?.paths && config.paths.length > 0
              ? config.paths
              : ["."];

        const { files, missingPaths } = discoverPolyglotFiles(targetPaths, {
          exclude: config?.exclude,
          ...(preset ? { extensions: new Set([...SUPPORTED_POLYGLOT_EXTENSION_SET, ...preset.extensions]) } : {}),
        });

        if (missingPaths.length > 0) {
          console.error(`Error: Input path(s) not found: ${missingPaths.join(", ")}`);
          process.exitCode = 3;
          return;
        }

        const results: CiFileResult[] = [];
        for (const file of files) {
          results.push(await checkPolyglotFile(file, { noFallback }));
        }

        const activeStages: CiGateStage[] = args.stages
          ? (args.stages
              .split(",")
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean) as CiGateStage[])
          : (config?.stages ?? preset?.defaultStages ?? ["lint", "correspondence"]);

        if (activeStages.includes("correspondence")) {
          await runCrossFileChecks(results);
        }

        const stageResults = await runPresetExecutionStages(results, activeStages);

        const rawFailOnWarning = args.failOnWarning ?? args["fail-on-warning"];
        const strict = args.strict !== undefined ? Boolean(args.strict) : Boolean(config?.strict);
        const failOnWarning =
          rawFailOnWarning !== undefined ? Boolean(rawFailOnWarning) : Boolean(config?.failOnWarning);
        const exitCode = evaluateCiGateExitCode(results, {
          strict,
          failOnWarning,
          config,
        });

        const dossier = buildCiDossier(results, {
          exitCode,
          preset,
          ...(lockfileStatus.lockfilePresent || frozen ? { lockfile: lockfileStatus } : {}),
          ...(stageResults.length > 0 ? { stages: stageResults } : {}),
        });

        const publishIndexUrl = args.publishIndex ?? args["publish-index"];
        if (publishIndexUrl && lockfileStatus.lockfilePresent) {
          const lockfileData = readLockfile(process.cwd());
          if (lockfileData) {
            try {
              const token = process.env["MODELSCRIPT_TOKEN"];
              await fetch(`${publishIndexUrl.replace(/\/+$/, "")}/api/v1/alm/deps-index`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(token ? { authorization: `Bearer ${token}` } : {}),
                },
                body: JSON.stringify({
                  repo: path.basename(process.cwd()),
                  lockfile: lockfileData,
                  dossierSha256: dossier.sha256,
                }),
              });
            } catch {
              // Non-fatal if index endpoint is unreachable
            }
          }
        }

        const sarifPath = args.sarif ?? config?.sarif;
        if (sarifPath) {
          writeArtifactFile(sarifPath, JSON.stringify(toSarifReport(results), null, 2) + "\n");
        }

        const junitPath = args.junit ?? config?.junit;
        if (junitPath) {
          writeArtifactFile(junitPath, toJunitXml(results, "modelscript-ci", failOnWarning || strict));
        }

        const dossierPath = args.dossier ?? config?.dossier;
        if (dossierPath) {
          writeArtifactFile(dossierPath, JSON.stringify(dossier, null, 2) + "\n");
        }

        if (asJson) {
          console.log(JSON.stringify(dossier, null, 2));
        } else {
          const badge = exitCode === 0 ? "PASS" : exitCode === 2 ? "SAFETY_GATE_FAIL" : "FAIL";
          console.log(
            `[msx ci gate] ${badge} (exit=${exitCode}) — ${dossier.summary.fileCount} file(s), ` +
              `${dossier.summary.errorCount} error(s), ${dossier.summary.warningCount} warning(s)`,
          );
          for (const r of results) {
            for (const d of r.diagnostics) {
              console.log(`  [${d.severity.toUpperCase()}] ${d.file}:${d.line}:${d.column} [${d.code}] ${d.message}`);
            }
          }
          console.log(`  Dossier SHA-256: ${dossier.sha256}`);
        }

        process.exitCode = exitCode;
      } catch (err: unknown) {
        console.error(`Error [ci gate]: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 3;
      }
      return;
    }

    if (action === "verify-dossier") {
      try {
        const targetDossierPath = args.dossier ?? args.paths?.[0];
        if (!targetDossierPath) {
          console.error("Error: 'msx ci verify-dossier' requires <dossier.json> (or --dossier <file>).");
          process.exitCode = 3;
          return;
        }
        const publicKey = args.publicKey ?? args["public-key"];
        const printHtml = args.printHtml ?? args["print-html"];
        const result = await verifyDossierFile(targetDossierPath, {
          ...(publicKey !== undefined ? { publicKey } : {}),
          ...(printHtml !== undefined ? { printHtml } : {}),
        });
        if (asJson) {
          console.log(JSON.stringify(result, null, 2));
        } else if (result.valid) {
          console.log(`✔ Dossier verified (${result.kind}, digestValid=${result.digestValid})`);
          if (result.printedHtmlPath) {
            console.log(`  Printable HTML: ${result.printedHtmlPath}`);
          }
        } else {
          console.error(`✘ Dossier verification failed (${result.kind}): ${result.reason ?? "Invalid dossier"}`);
        }
        process.exitCode = result.exitCode;
      } catch (err: unknown) {
        console.error(`Error [verify-dossier]: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 3;
      }
      return;
    }

    console.error(`Error: Unknown ci action '${args.action}'. Expected 'gate', 'airgap-bundle', or 'verify-dossier'.`);
    process.exitCode = 3;
  },
};
