// SPDX-License-Identifier: AGPL-3.0-or-later

import { BrownfieldAlignmentEngine, type AlignmentElement } from "@modelscript/exchange";
import {
  computeStableClaimId,
  convertClaimUnitValue,
  createEmptyClaimStore,
  evaluateClaimBound,
  normalizeClaimUnitValue,
  parseClaimStoreJsonLd,
  serializeClaimStoreJsonLd,
  shardFilenameForSource,
  upsertClaimRecords,
  type ClaimCondition,
  type ClaimKind,
  type ClaimObservedStats,
  type ClaimOperator,
  type ClaimRecord,
  type ClaimSourceMimeType,
  type ClaimTargetBinding,
  type ClaimVerificationStatus,
} from "@modelscript/ontology";
import { ThreadDomain } from "@modelscript/runtime";
import { extractStepAssembly } from "@modelscript/step/assembly";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Argv, CommandModule } from "yargs";
import { writeFileAtomicSync } from "../util/claim-store-io.js";
import { CliError } from "../util/cli-error.js";

interface IngestArgs {
  source: string;
  targets: string[];
  against?: string[] | undefined;
  store: string;
  sharded: boolean;
  apply: boolean;
  simulate: boolean;
  "stop-time": number;
  "min-confidence": number;
  "llm-endpoint"?: string | undefined;
  "llm-model"?: string | undefined;
  "sync-api"?: string | undefined;
  json: boolean;
}

interface ExtractedClaim {
  kind: ClaimKind;
  statement: string;
  subjectHint: string;
  operator?: ClaimOperator;
  value?: number | string;
  valueMax?: number;
  unit?: string;
  conditions?: ClaimCondition[];
  temporalSpec?: string;
  confidence: number;
  page?: number;
  bbox?: [number, number, number, number];
  lineRange: [number, number];
  quote: string;
}

export interface PdfStructuredLine {
  text: string;
  bbox: [number, number, number, number];
}

export interface PdfStructuredPage {
  page: number;
  width: number;
  height: number;
  lines: PdfStructuredLine[];
}

/**
 * Full PDF text + layout extractor powered by `pdfjs-dist`: handles CID/Identity-H
 * fonts, ToUnicode CMaps, multi-column layouts, and reconstructs table rows with
 * exact top-left `[x, y, w, h]` bounding boxes per line.
 */
export async function extractStructuredPdfPages(buf: Buffer): Promise<PdfStructuredPage[]> {
  try {
    const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as {
      getDocument: (src: { data: Uint8Array; useSystemFonts?: boolean; isEvalSupported?: boolean }) => {
        promise: Promise<{
          numPages: number;
          getPage: (n: number) => Promise<{
            getViewport: (opts: { scale: number }) => { width: number; height: number };
            getTextContent: () => Promise<{
              items: Array<{ str?: string; transform?: number[]; width?: number; height?: number }>;
            }>;
          }>;
        }>;
      };
    };

    const doc = await pdfjs.getDocument({
      data: new Uint8Array(buf),
      useSystemFonts: true,
      isEvalSupported: false,
    }).promise;

    const pages: PdfStructuredPage[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1.0 });
      const textContent = await page.getTextContent();

      type RawItem = { str: string; x: number; yTop: number; w: number; h: number };
      const items: RawItem[] = [];
      for (const it of textContent.items) {
        if (!it.str || !it.str.trim() || !it.transform) continue;
        const x = it.transform[4] ?? 0;
        const yBottom = it.transform[5] ?? 0;
        const h = Math.max(8, it.height ?? Math.abs(it.transform[3] ?? 10));
        const w = Math.max(4, it.width ?? it.str.length * 5);
        const yTop = Math.max(0, viewport.height - yBottom - h);
        items.push({ str: it.str, x, yTop, w, h });
      }

      // Group items into horizontal rows (table-row / line reconstruction)
      items.sort((a, b) => (Math.abs(a.yTop - b.yTop) <= 3.5 ? a.x - b.x : a.yTop - b.yTop));
      const rows: RawItem[][] = [];
      for (const item of items) {
        const lastRow = rows[rows.length - 1];
        if (lastRow && Math.abs((lastRow[0]?.yTop ?? 0) - item.yTop) <= 3.5) {
          lastRow.push(item);
        } else {
          rows.push([item]);
        }
      }

      const lines: PdfStructuredLine[] = rows.map((row) => {
        row.sort((a, b) => a.x - b.x);
        const minX = Math.min(...row.map((r) => r.x));
        const minY = Math.min(...row.map((r) => r.yTop));
        const maxX = Math.max(...row.map((r) => r.x + r.w));
        const maxY = Math.max(...row.map((r) => r.yTop + r.h));
        const text = row
          .map((r) => r.str.trim())
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        return {
          text,
          bbox: [Math.round(minX), Math.round(minY), Math.round(maxX - minX), Math.round(maxY - minY)],
        };
      });

      pages.push({ page: p, width: viewport.width, height: viewport.height, lines });
    }

    if (pages.some((p) => p.lines.length > 0)) {
      return pages;
    }
  } catch {
    // Fall back to zero-dependency stream scanner below
  }

  return extractTextFromPdfBuffer(buf).map((p) => ({
    page: p.page,
    width: 612,
    height: 792,
    lines: p.text.split(/\r?\n/).map((text, idx) => ({
      text,
      bbox: [36, 40 + idx * 14, 540, 12] as [number, number, number, number],
    })),
  }));
}

function findMatchingPdfBbox(
  pages: PdfStructuredPage[],
  quote: string,
  preferredPage?: number,
): { page: number; bbox: [number, number, number, number] } | undefined {
  const needle = quote.trim().toLowerCase().slice(0, 60);
  if (!needle) return undefined;
  const ordered = preferredPage
    ? [...pages.filter((p) => p.page === preferredPage), ...pages.filter((p) => p.page !== preferredPage)]
    : pages;
  for (const p of ordered) {
    for (const line of p.lines) {
      const hay = line.text.toLowerCase();
      if (hay.includes(needle) || needle.includes(hay.slice(0, 30))) {
        return { page: p.page, bbox: line.bbox };
      }
    }
  }
  return undefined;
}

async function simulateModelicaObservedValues(
  moPath: string,
  stopTime: number,
  conditionOverrides?: Record<string, number>,
): Promise<Map<string, ClaimObservedStats>> {
  const results = new Map<string, ClaimObservedStats>();
  try {
    const { Context } = await import("@modelscript/modelica/context");
    const { simulateArenaAsync } = await import("@modelscript/simulate");
    const { NodeFileSystem } = await import("../util/filesystem.js");
    const { ensureModelicaParser } = await import("../util/parser-bootstrap.js");
    await ensureModelicaParser();

    const content = fs.readFileSync(moPath, "utf-8");
    const modelName = content.match(/model\s+([a-zA-Z_]\w*)/)?.[1];
    if (!modelName) return results;

    let simFilePath = moPath;
    let tempFilePath: string | undefined;
    if (conditionOverrides && Object.keys(conditionOverrides).length > 0) {
      let patched = content;
      for (const [paramName, paramVal] of Object.entries(conditionOverrides)) {
        const re = new RegExp(
          `(\\b${paramName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b[^;=]*=\\s*)([-+]?\\d+(?:\\.\\d+)?)`,
        );
        patched = patched.replace(re, `$1${paramVal}`);
      }
      if (patched !== content) {
        tempFilePath = `${moPath}.cond.tmp.mo`;
        fs.writeFileSync(tempFilePath, patched, "utf-8");
        simFilePath = tempFilePath;
      }
    }

    try {
      const ctx = new Context(new NodeFileSystem());
      await ctx.addLibrary(simFilePath);
      const dae = ctx.flattenArena(modelName);
      if (!dae) return results;
      const sim = await simulateArenaAsync(dae, { stopTime });
      const trajectories = (sim as { trajectories?: Record<string, number[]> }).trajectories ?? {};
      for (const [varName, series] of Object.entries(trajectories)) {
        if (!Array.isArray(series) || series.length === 0) continue;
        let min = Infinity;
        let max = -Infinity;
        for (const v of series) {
          if (typeof v === "number" && Number.isFinite(v)) {
            if (v < min) min = v;
            if (v > max) max = v;
          }
        }
        const finalVal = series[series.length - 1];
        if (Number.isFinite(min) && Number.isFinite(max) && typeof finalVal === "number") {
          results.set(varName, { min, max, final: finalVal });
        }
      }
    } finally {
      if (tempFilePath && fs.existsSync(tempFilePath)) {
        fs.unlinkSync(tempFilePath);
      }
    }
  } catch {
    // Non-fatal: fall back to static parameter checks if simulation cannot run
  }
  return results;
}

/**
 * Zero-dependency PDF text extractor: inflates FlateDecode streams via `node:zlib`
 * and extracts `Tj` / `TJ` text operators per page.
 */
export function extractTextFromPdfBuffer(buf: Buffer): Array<{ page: number; text: string }> {
  const latin1 = buf.toString("latin1");
  const pages: Array<{ page: number; text: string }> = [];
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  let pageNum = 1;

  while ((match = streamRegex.exec(latin1)) !== null) {
    const rawStream = match[1];
    if (!rawStream) continue;
    const rawBuf = Buffer.from(rawStream, "latin1");
    let decoded = rawStream;
    try {
      decoded = zlib.inflateSync(rawBuf).toString("latin1");
    } catch {
      // Stream may be uncompressed or use another filter
    }

    const lines: string[] = [];
    const tjRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[([^\]]+)\]\s*TJ/g;
    let tm: RegExpExecArray | null;
    while ((tm = tjRegex.exec(decoded)) !== null) {
      if (tm[1]) {
        lines.push(tm[1].replace(/\\([()\\])/g, "$1"));
      } else if (tm[2]) {
        const parts = tm[2].match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g) ?? [];
        const joined = parts.map((p) => p.slice(1, -1).replace(/\\([()\\])/g, "$1")).join("");
        if (joined.trim()) lines.push(joined);
      }
    }

    if (lines.length > 0) {
      pages.push({ page: pageNum++, text: lines.join("\n") });
    }
  }

  return pages;
}

interface TargetSymbolInfo {
  element: AlignmentElement;
  symbolUri: string;
  domain: string;
  filePath?: string | undefined;
  observedValue?: number | undefined;
  observedStats?: ClaimObservedStats | undefined;
  unit?: string | undefined;
}

function detectMimeType(filePath: string): ClaimSourceMimeType {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".eml") return "message/rfc822";
  if (ext === ".csv") return "text/csv";
  if (ext === ".md" || ext === ".markdown") return "text/markdown";
  return "text/plain";
}

/** Deterministic local claim extractor for Markdown, plain text, and email specs. */
export function extractClaimsDeterministic(content: string): ExtractedClaim[] {
  const lines = content.split(/\r?\n/);
  const claims: ExtractedClaim[] = [];

  const patterns: Array<{
    regex: RegExp;
    op: ClaimOperator;
    kind: ClaimKind;
  }> = [
    {
      regex:
        /^(?:[-*]\s*)?(.+?)\s+(?:must\s+(?:stay|remain|be)\s+(?:below|under|less\s+than|at\s+most)|must\s+not\s+exceed|<=|≤)\s*([-+]?\d+(?:\.\d+)?)\s*([a-zA-Z°µ/%]+)?/i,
      op: "<=",
      kind: "bound",
    },
    {
      regex:
        /^(?:[-*]\s*)?(.+?)\s+(?:must\s+(?:stay|remain|be)\s+(?:above|over|greater\s+than|at\s+least)|>=|≥)\s*([-+]?\d+(?:\.\d+)?)\s*([a-zA-Z°µ/%]+)?/i,
      op: ">=",
      kind: "bound",
    },
    {
      regex:
        /^(?:[-*]\s*)?(.+?)\s+(?:must\s+(?:hold|deliver|equal|be)|==|=)\s*([-+]?\d+(?:\.\d+)?)\s*([a-zA-Z°µ/%]+)?(?:\s*(?:±|\+\/-)\s*(\d+(?:\.\d+)?)\s*(%)?)?/i,
      op: "==",
      kind: "bound",
    },
  ];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]?.trim() ?? "";
    if (!rawLine || rawLine.startsWith("#")) continue;
    const lineNum = i + 1;

    for (const { regex, op, kind } of patterns) {
      const m = rawLine.match(regex);
      if (!m) continue;
      const subjectHint = (m[1] ?? "").replace(/^(the|a|an)\s+/i, "").trim();
      const numVal = Number(m[2]);
      const unit = m[3]?.trim();
      if (!subjectHint || Number.isNaN(numVal)) continue;

      let finalOp: ClaimOperator = op;
      let val = numVal;
      let valMax: number | undefined;

      if (m[4]) {
        const tol = Number(m[4]);
        const isPct = Boolean(m[5]);
        if (!Number.isNaN(tol)) {
          const delta = isPct ? (Math.abs(numVal) * tol) / 100 : tol;
          finalOp = "in";
          val = numVal - delta;
          valMax = numVal + delta;
        }
      }

      const conditions: ClaimCondition[] = [];
      const condRegex =
        /\b(?:at|with|under|up\s+to)\s+(?:([a-zA-Z_]\w*)\s*=\s*)?([-+]?\d+(?:\.\d+)?)\s*([a-zA-Z°µ/%]+)?(?:\s+([a-zA-Z_]\w*))?/gi;
      const tail = rawLine.slice((m.index ?? 0) + m[0].length);
      let cm: RegExpExecArray | null;
      while ((cm = condRegex.exec(tail)) !== null) {
        const cVal = Number(cm[2]);
        if (Number.isNaN(cVal)) continue;
        const cName = (cm[1] ?? cm[4] ?? "condition").trim();
        const cUnit = cm[3]?.trim();
        conditions.push({ nameHint: cName, value: cVal, ...(cUnit ? { unit: cUnit } : {}) });
      }

      claims.push({
        kind,
        statement: `${subjectHint} ${finalOp} ${val}${valMax !== undefined ? `..${valMax}` : ""}${unit ? ` ${unit}` : ""}`,
        subjectHint,
        operator: finalOp,
        value: val,
        ...(valMax !== undefined ? { valueMax: valMax } : {}),
        ...(unit ? { unit } : {}),
        ...(conditions.length > 0 ? { conditions } : {}),
        confidence: 0.88,
        lineRange: [lineNum, lineNum],
        quote: rawLine,
      });
      break;
    }
  }

  return claims;
}

async function renderPdfPageToPngBase64(buf: Buffer, pageNumber: number): Promise<string | null> {
  try {
    const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as {
      getDocument: (src: { data: Uint8Array; useSystemFonts?: boolean; isEvalSupported?: boolean }) => {
        promise: Promise<{
          getPage: (n: number) => Promise<{
            getViewport: (opts: { scale: number }) => { width: number; height: number };
            render: (opts: { canvasContext: unknown; viewport: unknown }) => { promise: Promise<void> };
          }>;
        }>;
      };
    };
    const canvasMod = "@napi-rs/canvas";
    const { createCanvas } = (await import(canvasMod)) as unknown as {
      createCanvas: (
        w: number,
        h: number,
      ) => {
        getContext: (kind: "2d") => unknown;
        toBuffer: (mime: "image/png") => Buffer;
      };
    };
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false })
      .promise;
    const page = await doc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1.5 });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext("2d");
    await page.render({ canvasContext: ctx, viewport }).promise;
    return canvas.toBuffer("image/png").toString("base64");
  } catch {
    return null;
  }
}

async function extractClaimsFromScannedPdfPage(
  pageNumber: number,
  pngBase64: string,
  endpoint: string,
  model: string,
): Promise<ExtractedClaim[]> {
  const apiKey = process.env["OPENAI_API_KEY"] ?? process.env["MSX_LLM_API_KEY"] ?? "";
  const resp = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            "Extract engineering requirements/claims from this scanned datasheet page as JSON array: [{kind, statement, subjectHint, operator, value, valueMax, unit, confidence, lineRange:[1,1], quote}].",
        },
        {
          role: "user",
          content: [
            { type: "text", text: `Extract engineering claims from scanned PDF page ${pageNumber}.` },
            { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
          ],
        },
      ],
    }),
  });
  if (!resp.ok) return [];
  const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = data.choices?.[0]?.message?.content ?? "[]";
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) return [];
  const parsed = JSON.parse(jsonMatch[0]) as ExtractedClaim[];
  return Array.isArray(parsed)
    ? parsed.filter((c) => Boolean(c.quote && c.subjectHint)).map((c) => ({ ...c, page: pageNumber }))
    : [];
}

async function extractTextFromScannedPdfWithOcr(pngBase64: string): Promise<string> {
  try {
    const tessMod = "tesseract.js";
    const tesseract = (await import(tessMod)) as unknown as {
      recognize: (img: Buffer, lang?: string) => Promise<{ data?: { text?: string } }>;
    };
    const res = await tesseract.recognize(Buffer.from(pngBase64, "base64"), "eng");
    return res.data?.text ?? "";
  } catch {
    return "";
  }
}

async function extractClaimsWithLlm(content: string, endpoint: string, model: string): Promise<ExtractedClaim[]> {
  const apiKey = process.env["OPENAI_API_KEY"] ?? process.env["MSX_LLM_API_KEY"] ?? "";
  const resp = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            "Extract engineering requirements/claims as JSON array: [{kind, statement, subjectHint, operator, value, valueMax, unit, confidence, lineRange:[start,end], quote}]. Only emit claims with verbatim quotes.",
        },
        { role: "user", content },
      ],
    }),
  });
  if (!resp.ok) {
    throw new CliError(`LLM extraction request failed (${resp.status} ${resp.statusText})`, {
      exitCode: 1,
      code: "LLM_EXTRACTION_FAILED",
    });
  }
  const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = data.choices?.[0]?.message?.content ?? "[]";
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) return [];
  const parsed = JSON.parse(jsonMatch[0]) as ExtractedClaim[];
  return Array.isArray(parsed) ? parsed.filter((c) => Boolean(c.quote && c.subjectHint)) : [];
}

function extractTargetSymbols(filePath: string, relPath: string): TargetSymbolInfo[] {
  const content = fs.readFileSync(filePath, "utf-8");
  const ext = path.extname(filePath).toLowerCase();
  const out: TargetSymbolInfo[] = [];

  if (ext === ".mo") {
    const modelMatch = content.match(/model\s+([a-zA-Z_]\w*)/);
    const modelName = modelMatch?.[1] ?? path.basename(filePath, ext);
    const declRegex =
      /(?:parameter\s+)?(?:Real|Integer|Boolean)\s+([a-zA-Z_]\w*)\s*(?:\(([^)]*)\))?\s*(?:=\s*([-+]?\d+(?:\.\d+)?))?(?:\s*"[^"]*")?\s*;/g;
    let m: RegExpExecArray | null;
    let idx = 1;
    while ((m = declRegex.exec(content)) !== null) {
      const name = m[1];
      if (!name) continue;
      const attrs = m[2] ?? "";
      const valStr = m[3];
      const unitMatch = attrs.match(/unit\s*=\s*"([^"]+)"/);
      const startMatch = attrs.match(/start\s*=\s*([-+]?\d+(?:\.\d+)?)/);
      const observedValue = valStr !== undefined ? Number(valStr) : startMatch?.[1] ? Number(startMatch[1]) : undefined;
      out.push({
        element: {
          id: idx++,
          name,
          domain: ThreadDomain.Modelica,
          type: "ModelicaVariable",
          properties: {
            ...(unitMatch?.[1] ? { unit: unitMatch[1] } : {}),
            ...(observedValue !== undefined && !Number.isNaN(observedValue) ? { value: observedValue } : {}),
          },
        },
        symbolUri: `modelica://${relPath}#${modelName}.${name}`,
        domain: "modelica",
        ...(observedValue !== undefined && !Number.isNaN(observedValue) ? { observedValue } : {}),
        ...(unitMatch?.[1] ? { unit: unitMatch[1] } : {}),
      });
    }
    return out;
  }

  if (ext === ".step" || ext === ".stp") {
    try {
      const model = extractStepAssembly(content);
      let idx = 1;
      for (const part of model.parts.values()) {
        const mp = model.massProperties.get(part.id);
        out.push({
          element: {
            id: idx++,
            name: part.name || `part_${part.id}`,
            domain: ThreadDomain.CAD,
            type: "CADPart",
            properties: {
              ...(mp?.mass !== undefined ? { mass: mp.mass } : {}),
            },
          },
          symbolUri: `step://${relPath}#${part.name || part.id}`,
          domain: "step",
          ...(mp?.mass !== undefined ? { observedValue: mp.mass, unit: "kg" } : {}),
        });
      }
      if (out.length > 0) return out;
    } catch {
      // Fall through to generic scan
    }
  }

  if (ext === ".cir" || ext === ".sp" || ext === ".spice") {
    const spiceRegex = /^([RLCV]\w+)\s+\S+\s+\S+\s+([-+]?\d+(?:\.\d+)?)([kKmMuUnNpP]?)/gm;
    let m: RegExpExecArray | null;
    let idx = 1;
    while ((m = spiceRegex.exec(content)) !== null) {
      const name = m[1];
      const rawVal = Number(m[2]);
      const suffix = (m[3] ?? "").toLowerCase();
      if (!name || Number.isNaN(rawVal)) continue;
      const mult =
        suffix === "k"
          ? 1e3
          : suffix === "m"
            ? 1e-3
            : suffix === "u"
              ? 1e-6
              : suffix === "n"
                ? 1e-9
                : suffix === "p"
                  ? 1e-12
                  : 1;
      const unit = name.startsWith("R") ? "Ohm" : name.startsWith("C") ? "F" : name.startsWith("L") ? "H" : "V";
      out.push({
        element: {
          id: idx++,
          name,
          domain: ThreadDomain.BOM,
          type: "SpiceComponent",
          properties: { value: rawVal * mult, unit },
        },
        symbolUri: `spice://${relPath}#${name}`,
        domain: "spice",
        observedValue: rawVal * mult,
        unit,
      });
    }
    return out;
  }

  if (ext === ".kicad_pcb" || ext === ".kicad_sch") {
    const kicadRegex = /\(property\s+"Reference"\s+"([^"]+)"[\s\S]{0,180}?\(property\s+"Value"\s+"([^"]+)"/g;
    let m: RegExpExecArray | null;
    let idx = 1;
    while ((m = kicadRegex.exec(content)) !== null) {
      const ref = m[1];
      const valStr = m[2] ?? "";
      if (!ref) continue;
      const numMatch = valStr.match(/^([-+]?\d+(?:\.\d+)?)\s*([a-zA-ZµΩ]+)?/);
      const obsVal = numMatch ? Number(numMatch[1]) : undefined;
      const unit = numMatch?.[2];
      out.push({
        element: {
          id: idx++,
          name: ref,
          domain: ThreadDomain.BOM,
          type: "KiCadComponent",
        },
        symbolUri: `kicad://${relPath}#${ref}`,
        domain: "kicad",
        ...(obsVal !== undefined && !Number.isNaN(obsVal) ? { observedValue: obsVal } : {}),
        ...(unit ? { unit } : {}),
      });
    }
    return out;
  }

  // Generic SysML v2 / lexical fallback
  const attrRegex = /(?:attribute|part|requirement|port)\s+([a-zA-Z_]\w*)/g;
  let m: RegExpExecArray | null;
  let idx = 1;
  while ((m = attrRegex.exec(content)) !== null) {
    const name = m[1];
    if (!name) continue;
    out.push({
      element: {
        id: idx++,
        name,
        domain: ext === ".sysml" ? ThreadDomain.SysML2 : ThreadDomain.Modelica,
        type: "EngineeringSymbol",
      },
      symbolUri: `${ext.replace(".", "") || "model"}://${relPath}#${name}`,
      domain: ext.replace(".", "") || "model",
    });
  }
  return out;
}

export const Ingest: CommandModule<{}, IngestArgs> = {
  command: "ingest <source> [targets..]",
  describe:
    "Extract BFO/IOF claim triples from unstructured specs (Markdown, email, text, PDF) and verify against formal models",
  builder: (yargs) => {
    return yargs
      .positional("source", {
        demandOption: true,
        description: "Path to unstructured spec (.md, .txt, .eml, .pdf)",
        type: "string",
      })
      .positional("targets", {
        description: "Formal model files to ground and verify against (.mo, .sysml, .step, .kicad_pcb)",
        type: "string",
        array: true,
        default: [],
      })
      .option("against", {
        description: "Additional formal model paths to verify claims against",
        type: "string",
        array: true,
      })
      .option("store", {
        description: "Path to BFO/IOF JSON-LD claim store",
        type: "string",
        default: ".modelscript/claims.jsonld",
      })
      .option("sharded", {
        description: "Write claims to a per-source shard under .modelscript/claims/ to avoid Git merge conflicts",
        type: "boolean",
        default: false,
      })
      .option("apply", {
        description: "Persist extracted & grounded claims into the BFO/IOF claim store",
        type: "boolean",
        default: false,
      })
      .option("simulate", {
        description: "Simulate Modelica targets to verify claims against computed/time-varying variables",
        type: "boolean",
        default: false,
      })
      .option("stop-time", {
        description: "Simulation stop time (seconds) when --simulate is enabled",
        type: "number",
        default: 1.0,
      })
      .option("min-confidence", {
        description: "Minimum alignment confidence to bind a claim to a symbol (0.0 - 1.0)",
        type: "number",
        default: 0.55,
      })
      .option("llm-endpoint", {
        description: "Optional OpenAI-compatible endpoint for neural claim extraction",
        type: "string",
      })
      .option("llm-model", {
        description: "Model name for --llm-endpoint",
        type: "string",
        default: process.env["MSX_LLM_MODEL"] ?? "gpt-4o-mini",
      })
      .option("sync-api", {
        description: "Optional ModelScript API base URL to sync BFO/IOF claim triples (e.g. http://localhost:3001)",
        type: "string",
      })
      .option("json", {
        description: "Emit machine-readable JSON",
        type: "boolean",
        default: false,
      }) as unknown as Argv<IngestArgs>;
  },
  handler: async (args) => {
    const srcPath = path.resolve(process.cwd(), args.source);
    if (!fs.existsSync(srcPath)) {
      throw new CliError(`Source file not found: ${srcPath}`, { exitCode: 1, code: "FILE_NOT_FOUND" });
    }

    const srcStat = fs.statSync(srcPath);
    const rawBytes = fs.readFileSync(srcPath);
    const sha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");
    const relSrc = path.relative(process.cwd(), srcPath) || path.basename(srcPath);
    const mimeType = detectMimeType(srcPath);

    let extracted: ExtractedClaim[] = [];
    if (mimeType === "application/pdf") {
      const pdfPages = await extractStructuredPdfPages(rawBytes);
      if (args["llm-endpoint"]) {
        const chunkSize = 4;
        for (let i = 0; i < pdfPages.length; i += chunkSize) {
          const chunk = pdfPages.slice(i, i + chunkSize);
          const chunkText = chunk.map((p) => `[Page ${p.page}]\n${p.lines.map((l) => l.text).join("\n")}`).join("\n\n");
          const llmClaims = await extractClaimsWithLlm(
            chunkText,
            args["llm-endpoint"],
            args["llm-model"] ?? "gpt-4o-mini",
          );
          for (const c of llmClaims) {
            const loc = findMatchingPdfBbox(chunk, c.quote, c.page);
            extracted.push({
              ...c,
              ...(loc ? { page: loc.page, bbox: loc.bbox } : {}),
            });
          }
          // Vision fallback for scanned/image-only pages with 0 text items
          for (const p of chunk) {
            if (p.lines.length === 0) {
              const png = await renderPdfPageToPngBase64(rawBytes, p.page);
              if (png) {
                const visionClaims = await extractClaimsFromScannedPdfPage(
                  p.page,
                  png,
                  args["llm-endpoint"],
                  args["llm-model"] ?? "gpt-4o-mini",
                );
                extracted.push(...visionClaims);
              }
            }
          }
        }
      } else {
        for (const p of pdfPages) {
          let pageText = p.lines.map((l) => l.text).join("\n");
          if (p.lines.length === 0) {
            const png = await renderPdfPageToPngBase64(rawBytes, p.page);
            if (png) {
              pageText = await extractTextFromScannedPdfWithOcr(png);
            }
          }
          for (const c of extractClaimsDeterministic(pageText)) {
            const lineIdx = Math.max(0, (c.lineRange[0] ?? 1) - 1);
            const bbox = p.lines[lineIdx]?.bbox;
            extracted.push({
              ...c,
              page: p.page,
              ...(bbox ? { bbox } : {}),
            });
          }
        }
      }
    } else {
      const content = rawBytes.toString("utf-8");
      extracted = args["llm-endpoint"]
        ? await extractClaimsWithLlm(content, args["llm-endpoint"], args["llm-model"] ?? "gpt-4o-mini")
        : extractClaimsDeterministic(content);
    }

    const targetPaths = [...(args.targets ?? []), ...(args.against ?? [])].map((p) => path.resolve(process.cwd(), p));
    const targetSymbols: TargetSymbolInfo[] = [];
    const simStatsByCornerAndTarget = new Map<string, Map<string, ClaimObservedStats>>();
    const cornerKeyByTargetAndClaim = new Map<string, string>();

    for (const tp of targetPaths) {
      if (!fs.existsSync(tp)) {
        throw new CliError(`Target model not found: ${tp}`, { exitCode: 1, code: "FILE_NOT_FOUND" });
      }
      const relTarget = path.relative(process.cwd(), tp) || path.basename(tp);
      const extractedSyms = extractTargetSymbols(tp, relTarget);
      for (const sym of extractedSyms) {
        sym.filePath = tp;
      }

      if (args.simulate && path.extname(tp).toLowerCase() === ".mo") {
        const uniqueCorners = new Map<string, Record<string, number>>();
        for (let i = 0; i < extracted.length; i++) {
          const c = extracted[i]!;
          const overrides: Record<string, number> = {};
          for (const cond of c.conditions ?? []) {
            const matchedParam = extractedSyms.find((sym) => {
              const sLower = sym.element.name.toLowerCase();
              const hLower = cond.nameHint.toLowerCase();
              if (sLower === hLower || sLower.includes(hLower)) return true;
              if (hLower === "ambient" && (sLower.includes("t_amb") || sLower.includes("tamb"))) return true;
              if (hLower === "load" && (sLower.includes("i_load") || sLower.includes("r_load"))) return true;
              return false;
            });
            if (matchedParam) {
              const converted = matchedParam.unit
                ? convertClaimUnitValue(cond.value, cond.unit, matchedParam.unit)
                : null;
              overrides[matchedParam.element.name] =
                converted !== null ? converted : normalizeClaimUnitValue(cond.value, cond.unit).value;
            }
          }
          const cornerKey = JSON.stringify(Object.entries(overrides).sort(([a], [b]) => a.localeCompare(b)));
          cornerKeyByTargetAndClaim.set(`${tp}::${i}`, cornerKey);
          if (!uniqueCorners.has(cornerKey)) {
            uniqueCorners.set(cornerKey, overrides);
          }
        }

        for (const [cornerKey, overrides] of uniqueCorners.entries()) {
          const simStats = await simulateModelicaObservedValues(tp, args["stop-time"] ?? 1.0, overrides);
          simStatsByCornerAndTarget.set(`${tp}::${cornerKey}`, simStats);
        }
      }
      targetSymbols.push(...extractedSyms);
    }

    const aligner = new BrownfieldAlignmentEngine();
    const claimElements: AlignmentElement[] = extracted.map((c, i) => ({
      id: `claim_${i + 1}`,
      name: c.subjectHint,
      domain: ThreadDomain.Requirements,
      type: "ExtractedClaim",
    }));

    const targetElements = targetSymbols.map((t) => t.element);
    const candidates =
      targetElements.length > 0 && claimElements.length > 0
        ? aligner.alignModels(claimElements, targetElements, {
            minConfidence: args["min-confidence"],
            topKPerSource: 3,
          })
        : [];

    const bestMatchByClaim = new Map<string, { target: TargetSymbolInfo; confidence: number }>();
    for (const cand of candidates) {
      const claimId = String(cand.sourceId);
      const targetInfo = targetSymbols.find(
        (t) => String(t.element.id) === String(cand.targetId) && t.element.name === cand.targetName,
      );
      if (!targetInfo) continue;
      const prev = bestMatchByClaim.get(claimId);
      if (!prev || cand.confidence > prev.confidence) {
        bestMatchByClaim.set(claimId, { target: targetInfo, confidence: cand.confidence });
      }
    }

    // Unit-aware & engineering-synonym semantic grounding fallback for paraphrases
    // (e.g. "MOSFET junction temperature" [°C] -> T_j [K])
    const domainSynonymGroups: ReadonlyArray<readonly string[]> = [
      ["temperature", "thermal", "junction", "die", "t_j", "tj", "temp"],
      ["voltage", "v_out", "vout", "v_in", "vin", "vref", "v_ref"],
      ["current", "ripple", "load", "i_ripple", "i_load", "il", "i_l"],
      ["resistance", "winding", "esr", "r_l", "r_on", "r_load"],
      ["mass", "weight", "m"],
    ];

    for (let i = 0; i < extracted.length; i++) {
      const claimKey = `claim_${i + 1}`;
      if (bestMatchByClaim.has(claimKey)) continue;
      const c = extracted[i]!;
      const normClaimUnit = normalizeClaimUnitValue(0, c.unit).unit;
      const hintLower = c.subjectHint.toLowerCase();
      let bestTarget: TargetSymbolInfo | undefined;
      let bestScore = 0;

      for (const sym of targetSymbols) {
        let score = 0;
        const normSymUnit = normalizeClaimUnitValue(0, sym.unit).unit;
        if (normClaimUnit && normSymUnit && normClaimUnit === normSymUnit) {
          score += 0.45;
        }
        const symLower = sym.element.name.toLowerCase();
        for (const group of domainSynonymGroups) {
          const hintHit = group.some((kw) => hintLower.includes(kw));
          const symHit = group.some((kw) => symLower === kw || symLower.includes(kw));
          if (hintHit && symHit) {
            score += 0.4;
            break;
          }
        }
        if (score >= args["min-confidence"] && score > bestScore) {
          bestScore = score;
          bestTarget = sym;
        }
      }
      if (bestTarget) {
        bestMatchByClaim.set(claimKey, { target: bestTarget, confidence: Math.min(0.95, bestScore) });
      }
    }

    const now = new Date().toISOString();
    const effectiveStoreRel = args.sharded
      ? path.join(".modelscript", "claims", shardFilenameForSource(relSrc))
      : args.store;
    const storePath = path.resolve(process.cwd(), effectiveStoreRel);
    const existing = fs.existsSync(storePath)
      ? parseClaimStoreJsonLd(fs.readFileSync(storePath, "utf-8"))
      : createEmptyClaimStore(now);
    const existingById = new Map(existing.claims.map((c) => [c.id, c]));

    const records: ClaimRecord[] = extracted.map((c, idx) => {
      const claimId = computeStableClaimId(relSrc, c.quote);
      const prev = existingById.get(claimId);
      const override = prev?.humanOverride;
      const match = bestMatchByClaim.get(`claim_${idx + 1}`);

      const effectiveStatement = override?.statement ?? c.statement;
      const effectiveValue = override?.value !== undefined ? override.value : c.value;
      const effectiveValueMax = override?.value !== undefined ? undefined : c.valueMax;
      const effectiveUnit = override?.unit ?? c.unit;

      let effectiveTargetBinding: ClaimTargetBinding | undefined = match
        ? {
            symbolUri: match.target.symbolUri,
            symbolName: match.target.element.name,
            domain: match.target.domain,
            ...(match.target.unit ? { targetUnit: match.target.unit } : {}),
            alignmentConfidence: match.confidence,
          }
        : undefined;
      let effectiveTargetInfo: TargetSymbolInfo | undefined = match?.target;

      if (override?.target) {
        effectiveTargetBinding = override.target;
        effectiveTargetInfo = targetSymbols.find(
          (sym) =>
            sym.symbolUri === override.target!.symbolUri ||
            (sym.element.name === override.target!.symbolName && sym.domain === override.target!.domain),
        );
      }

      const targetFile = effectiveTargetInfo?.filePath;
      const cornerKey = targetFile ? cornerKeyByTargetAndClaim.get(`${targetFile}::${idx}`) : undefined;
      const cornerStats =
        targetFile && cornerKey !== undefined && effectiveTargetInfo
          ? simStatsByCornerAndTarget.get(`${targetFile}::${cornerKey}`)?.get(effectiveTargetInfo.element.name)
          : undefined;
      const effectiveStats = cornerStats ?? effectiveTargetInfo?.observedStats;

      let status: ClaimVerificationStatus = override?.waived
        ? "waived"
        : effectiveTargetBinding
          ? "pass"
          : "ungrounded";
      let conflictSummary: string | undefined;

      if (
        !override?.waived &&
        effectiveTargetInfo &&
        typeof effectiveValue === "number" &&
        c.operator &&
        (effectiveStats !== undefined || effectiveTargetInfo.observedValue !== undefined)
      ) {
        const normClaim = normalizeClaimUnitValue(effectiveValue, effectiveUnit);
        const normClaimMax =
          effectiveValueMax !== undefined ? normalizeClaimUnitValue(effectiveValueMax, effectiveUnit).value : undefined;
        const obsUnit = effectiveTargetInfo.unit ?? effectiveUnit;
        const normObsUnit = normalizeClaimUnitValue(0, obsUnit).unit;

        if (normClaim.unit && normObsUnit && normClaim.unit !== normObsUnit) {
          status = "conflict";
          conflictSummary = `Unit mismatch: claim uses '${effectiveUnit ?? ""}' (${normClaim.unit}), target uses '${effectiveTargetInfo.unit ?? ""}' (${normObsUnit})`;
        } else if (effectiveStats !== undefined) {
          const normStats: ClaimObservedStats = {
            min: normalizeClaimUnitValue(effectiveStats.min, obsUnit).value,
            max: normalizeClaimUnitValue(effectiveStats.max, obsUnit).value,
            final: normalizeClaimUnitValue(effectiveStats.final, obsUnit).value,
          };
          const check = evaluateClaimBound(normStats, c.operator, normClaim.value, normClaimMax);
          if (!check.pass) {
            status = "conflict";
            conflictSummary = check.summary;
          }
        } else if (effectiveTargetInfo.observedValue !== undefined) {
          const normObs = normalizeClaimUnitValue(effectiveTargetInfo.observedValue, obsUnit);
          const check = evaluateClaimBound(normObs.value, c.operator, normClaim.value, normClaimMax);
          if (!check.pass) {
            status = "conflict";
            conflictSummary = check.summary;
          }
        }
      }

      const recordedObservedValue = effectiveStats
        ? c.operator === "<=" || c.operator === "<"
          ? effectiveStats.max
          : c.operator === ">=" || c.operator === ">"
            ? effectiveStats.min
            : effectiveStats.final
        : effectiveTargetInfo?.observedValue;

      return {
        id: claimId,
        source: {
          uri: relSrc,
          sha256,
          mimeType,
          size: srcStat.size,
          mtimeMs: Math.floor(srcStat.mtimeMs),
        },
        anchor: {
          ...(c.page !== undefined ? { page: c.page } : {}),
          ...(c.bbox ? { bbox: c.bbox } : {}),
          lineRange: c.lineRange,
          quote: c.quote,
        },
        claim: {
          kind: c.kind,
          statement: effectiveStatement,
          subjectHint: c.subjectHint,
          ...(c.operator ? { operator: c.operator } : {}),
          ...(effectiveValue !== undefined ? { value: effectiveValue } : {}),
          ...(effectiveValueMax !== undefined ? { valueMax: effectiveValueMax } : {}),
          ...(effectiveUnit ? { unit: effectiveUnit } : {}),
          ...(c.conditions && c.conditions.length > 0 ? { conditions: c.conditions } : {}),
          ...(c.temporalSpec ? { temporalSpec: c.temporalSpec } : {}),
          confidence: c.confidence,
        },
        ...(effectiveTargetBinding ? { target: effectiveTargetBinding } : {}),
        verification: {
          status,
          lastCheckedHash: sha256,
          lastCheckedAt: now,
          ...(recordedObservedValue !== undefined ? { observedValue: recordedObservedValue } : {}),
          ...(effectiveTargetInfo?.unit ? { observedUnit: effectiveTargetInfo.unit } : {}),
          ...(conflictSummary ? { conflictSummary } : {}),
          ...(override?.waived && override.waiverReason ? { waiverReason: override.waiverReason } : {}),
        },
        ...(override ? { humanOverride: override } : {}),
      };
    });

    const persistedStore = upsertClaimRecords(existing, records, now, {
      pruneMissingForSource: relSrc,
    });
    if (args.apply) {
      writeFileAtomicSync(storePath, serializeClaimStoreJsonLd(persistedStore));
    }

    if (args["sync-api"]) {
      const baseUrl = args["sync-api"].replace(/\/+$/, "");
      const syncResp = await fetch(`${baseUrl}/api/v1/libraries/sparql/claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: serializeClaimStoreJsonLd(persistedStore),
      });
      if (!syncResp.ok) {
        throw new CliError(`API claim sync failed (${syncResp.status} ${syncResp.statusText})`, {
          exitCode: 1,
          code: "API_SYNC_FAILED",
        });
      }
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            source: relSrc,
            sha256,
            applied: args.apply,
            store: args.store,
            claims: records,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`\nIngested ${records.length} claim(s) from ${relSrc} (sha256:${sha256.slice(0, 8)})`);
    for (const r of records) {
      const targetStr = r.target
        ? `${r.target.symbolUri} (conf=${(r.target.alignmentConfidence ?? 0).toFixed(2)})`
        : "ungrounded";
      const badge = r.verification.status.toUpperCase();
      console.log(`  [${badge}] ${r.claim.statement} -> ${targetStr}`);
      if (r.verification.conflictSummary) {
        console.log(`           Conflict: ${r.verification.conflictSummary}`);
      }
    }
    if (args.apply) {
      console.log(`\nSaved BFO/IOF claim triples to ${args.store}\n`);
    } else {
      console.log(`\nDry run complete. Pass --apply to save to ${args.store}\n`);
    }
  },
};
