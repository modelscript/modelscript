// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Pure-Node PDF Datasheet Scanner & Spec Extractor.
 *
 * Extracts paginated text from compressed (`/FlateDecode`) or uncompressed PDF
 * datasheets using `node:zlib` (`inflateSync`) without external native
 * dependencies, and parses structured MPN, package, supply voltage, pin table,
 * absolute-maximum ratings, power-sequencing notes, and recommended passives
 * with page/line/snippet citations.
 */

import { inflateSync } from "node:zlib";
import type { DatasheetPinRole, RecommendedPassive } from "./hardware-synthesizer.js";

// ── Public Types ──

export interface DatasheetCitation {
  page: number;
  line?: number | undefined;
  snippet: string;
}

export interface AbsMaxRating {
  parameter: string;
  min?: number | undefined;
  max?: number | undefined;
  unit: string;
  citation: DatasheetCitation;
}

export interface ScannedDatasheetPin {
  pinNumber: string;
  name: string;
  role: DatasheetPinRole;
  voltageMaxV?: number | undefined;
  notes?: string | undefined;
  citation: DatasheetCitation;
}

export interface ScannedDatasheetResult {
  mpn: string;
  packageName: string;
  supplyVoltageV?: number | undefined;
  pageCount: number;
  sourceFormat: "pdf" | "text";
  absMaxRatings: AbsMaxRating[];
  pins: ScannedDatasheetPin[];
  powerSequencingNotes: Array<{ note: string; citation: DatasheetCitation }>;
  recommendedPassives: RecommendedPassive[];
  citations: DatasheetCitation[];
  rawPages: Array<{ page: number; text: string }>;
}

export interface ScanDatasheetInput {
  pdfBase64?: string | undefined;
  pdfBytes?: Uint8Array | Buffer | undefined;
  datasheetText?: string | undefined;
}

// ── PDF Binary / Stream Extraction ──

function isPdfHeader(buf: Buffer): boolean {
  const probe = buf.subarray(0, Math.min(buf.length, 32)).toString("latin1");
  return probe.trimStart().startsWith("%PDF");
}

function unescapePdfString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (i + 1 >= raw.length) break;
    const next = raw[i + 1]!;
    if (next === "n") {
      out += "\n";
      i++;
    } else if (next === "r") {
      out += "\r";
      i++;
    } else if (next === "t") {
      out += "\t";
      i++;
    } else if (next === "b") {
      out += "\b";
      i++;
    } else if (next === "f") {
      out += "\f";
      i++;
    } else if (next === "(" || next === ")" || next === "\\") {
      out += next;
      i++;
    } else if (next === "\r") {
      // Line continuation
      if (raw[i + 2] === "\n") i += 2;
      else i++;
    } else if (next === "\n") {
      i++;
    } else if (next >= "0" && next <= "7") {
      let oct = next;
      if (i + 2 < raw.length && raw[i + 2]! >= "0" && raw[i + 2]! <= "7") {
        oct += raw[i + 2]!;
        if (i + 3 < raw.length && raw[i + 3]! >= "0" && raw[i + 3]! <= "7") {
          oct += raw[i + 3]!;
        }
      }
      out += String.fromCharCode(Number.parseInt(oct, 8));
      i += oct.length;
    } else {
      out += next;
      i++;
    }
  }
  return out;
}

/**
 * Scans a `BT ... ET` block for PDF text-showing operators (`Tj`, `TJ`, `'`, `"`)
 * and line/positioning operators (`T*`, `Td`, `TD`, `Tm`) to reconstruct readable lines.
 */
function extractTextFromBtBlock(block: string): string {
  const chunks: string[] = [];
  let i = 0;
  const len = block.length;
  let lastY: number | null = null;
  const pendingNumbers: number[] = [];

  const readLiteralString = (): string => {
    // Assumes block[i] === "("
    i++;
    let depth = 1;
    let raw = "";
    while (i < len && depth > 0) {
      const ch = block[i]!;
      if (ch === "\\") {
        raw += ch;
        if (i + 1 < len) {
          raw += block[i + 1]!;
          i += 2;
        } else {
          i++;
        }
      } else if (ch === "(") {
        depth++;
        raw += ch;
        i++;
      } else if (ch === ")") {
        depth--;
        if (depth > 0) raw += ch;
        i++;
      } else {
        raw += ch;
        i++;
      }
    }
    return unescapePdfString(raw);
  };

  const skipWs = () => {
    while (i < len && /\s/.test(block[i]!)) i++;
  };

  let lastString: string | null = null;
  let lastArrayStrings: string[] | null = null;

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = block[i]!;

    if (ch === "(") {
      lastString = readLiteralString();
      lastArrayStrings = null;
      continue;
    }

    if (ch === "[") {
      i++;
      const parts: string[] = [];
      while (i < len && block[i] !== "]") {
        skipWs();
        if (i >= len || block[i] === "]") break;
        if (block[i] === "(") {
          parts.push(readLiteralString());
        } else if (block[i] === "<" && block[i + 1] !== "<") {
          // Hex string inside TJ array
          i++;
          let hex = "";
          while (i < len && block[i] !== ">") {
            if (!/\s/.test(block[i]!)) hex += block[i]!;
            i++;
          }
          if (block[i] === ">") i++;
          if (hex.length % 2 === 1) hex += "0";
          let decoded = "";
          for (let h = 0; h + 1 < hex.length; h += 2) {
            const code = Number.parseInt(hex.slice(h, h + 2), 16);
            if (code >= 0x20 && code <= 0x7e) decoded += String.fromCharCode(code);
          }
          parts.push(decoded);
        } else {
          // Number (kerning adjustment) inside TJ array
          let numStr = "";
          while (i < len && !/[\s\]()]/.test(block[i]!)) {
            numStr += block[i]!;
            i++;
          }
          const kerning = Number.parseFloat(numStr);
          if (Number.isFinite(kerning) && kerning <= -120 && !(parts[parts.length - 1] ?? "").endsWith(" ")) {
            parts.push(" ");
          }
        }
      }
      if (block[i] === "]") i++;
      lastArrayStrings = parts;
      lastString = null;
      continue;
    }

    if (ch === "<" && block[i + 1] !== "<") {
      i++;
      let hex = "";
      while (i < len && block[i] !== ">") {
        if (!/\s/.test(block[i]!)) hex += block[i]!;
        i++;
      }
      if (block[i] === ">") i++;
      if (hex.length % 2 === 1) hex += "0";
      let decoded = "";
      for (let h = 0; h + 1 < hex.length; h += 2) {
        const code = Number.parseInt(hex.slice(h, h + 2), 16);
        if (code >= 0x20 && code <= 0x7e) decoded += String.fromCharCode(code);
      }
      lastString = decoded;
      lastArrayStrings = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      i++;
      if (lastString !== null) {
        chunks.push("\n", lastString);
        lastString = null;
      }
      pendingNumbers.length = 0;
      continue;
    }

    // Read token (number or operator)
    let tok = "";
    while (i < len && !/[\s()[\]<>]/.test(block[i]!)) {
      tok += block[i]!;
      i++;
    }
    if (!tok) {
      i++;
      continue;
    }

    const numVal = Number(tok);
    if (Number.isFinite(numVal) && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
      pendingNumbers.push(numVal);
      continue;
    }

    if (tok === "Tj") {
      if (lastString !== null) {
        chunks.push(lastString);
        lastString = null;
      }
    } else if (tok === "TJ") {
      if (lastArrayStrings !== null) {
        chunks.push(lastArrayStrings.join(""));
        lastArrayStrings = null;
      }
    } else if (tok === "T*") {
      chunks.push("\n");
    } else if (tok === "Td" || tok === "TD") {
      const ty = pendingNumbers.length >= 2 ? pendingNumbers[pendingNumbers.length - 1]! : 0;
      if (Math.abs(ty) > 0.01) {
        chunks.push("\n");
      } else if (chunks.length > 0 && !chunks[chunks.length - 1]!.endsWith("\n")) {
        chunks.push(" ");
      }
    } else if (tok === "Tm") {
      if (pendingNumbers.length >= 6) {
        const y = pendingNumbers[pendingNumbers.length - 1]!;
        if (lastY !== null && Math.abs(y - lastY) > 0.5) {
          chunks.push("\n");
        } else if (chunks.length > 0 && !chunks[chunks.length - 1]!.endsWith("\n")) {
          chunks.push(" ");
        }
        lastY = y;
      }
    }

    pendingNumbers.length = 0;
  }

  return chunks.join("");
}

function extractBtEtBlocks(streamText: string): string[] {
  const out: string[] = [];
  const btRe = /(?:^|[\s\r\n])BT\b([\s\S]*?)\bET(?=$|[\s\r\n])/g;
  let m: RegExpExecArray | null;
  while ((m = btRe.exec(streamText)) !== null) {
    const extracted = extractTextFromBtBlock(m[1] ?? "");
    if (extracted.trim().length > 0) {
      out.push(extracted.trim());
    }
  }
  return out;
}

function extractPrintableAsciiLines(buf: Buffer): string[] {
  const text = buf.toString("latin1");
  const lines: string[] = [];
  for (const rawLine of text.split(/\r?\n|\r/)) {
    const cleaned = rawLine
      .replace(/[^\x20-\x7E\t]/g, " ")
      .replace(/\s{3,}/g, "  ")
      .trim();
    if (
      cleaned.length >= 4 &&
      /[A-Za-z0-9]/.test(cleaned) &&
      !/^(?:%PDF|%%EOF|xref|trailer|startxref|\d+\s+\d+\s+obj|endobj|stream|endstream)$/i.test(cleaned)
    ) {
      lines.push(cleaned);
    }
  }
  return lines;
}

interface DecodedPdfStream {
  objNum: number | null;
  bytes: Buffer;
}

function scanPdfStreams(buf: Buffer): DecodedPdfStream[] {
  const latin = buf.toString("latin1");
  const streams: DecodedPdfStream[] = [];
  let pos = 0;

  while (pos < latin.length) {
    const streamIdx = latin.indexOf("stream", pos);
    if (streamIdx === -1) break;

    // Ensure `stream` is preceded by whitespace, `>`, or start of string
    const prevChar = streamIdx > 0 ? latin[streamIdx - 1]! : " ";
    const afterKeywordIdx = streamIdx + 6;
    const afterChar = latin[afterKeywordIdx] ?? "";
    if (!/[\s>]/.test(prevChar) || (afterChar !== "\r" && afterChar !== "\n")) {
      pos = streamIdx + 6;
      continue;
    }

    // Advance past EOL after `stream` (PDF spec: CRLF or LF; tolerate single CR)
    let dataStart = afterKeywordIdx;
    if (latin[dataStart] === "\r" && latin[dataStart + 1] === "\n") {
      dataStart += 2;
    } else if (latin[dataStart] === "\n" || latin[dataStart] === "\r") {
      dataStart += 1;
    }

    const endStreamIdx = latin.indexOf("endstream", dataStart);
    if (endStreamIdx === -1) break;

    let dataEnd = endStreamIdx;
    if (dataEnd >= 2 && latin[dataEnd - 2] === "\r" && latin[dataEnd - 1] === "\n") {
      dataEnd -= 2;
    } else if (dataEnd >= 1 && (latin[dataEnd - 1] === "\n" || latin[dataEnd - 1] === "\r")) {
      dataEnd -= 1;
    }

    // Inspect preceding object dictionary for /FlateDecode and object number
    const lookbackStart = Math.max(0, streamIdx - 1024);
    const headerSlice = latin.slice(lookbackStart, streamIdx);
    const isFlate = /\/FlateDecode\b/i.test(headerSlice);
    let objNum: number | null = null;
    const objMatches = [...headerSlice.matchAll(/(\d+)\s+\d+\s+obj\b/g)];
    if (objMatches.length > 0) {
      objNum = Number.parseInt(objMatches[objMatches.length - 1]![1]!, 10);
    }

    const rawSlice = buf.subarray(dataStart, Math.max(dataStart, dataEnd));
    let decoded = rawSlice;
    if (isFlate && rawSlice.length > 0) {
      try {
        decoded = inflateSync(rawSlice);
      } catch {
        decoded = rawSlice;
      }
    }

    streams.push({ objNum, bytes: decoded });
    pos = endStreamIdx + 9;
  }

  return streams;
}

function mapPdfPageContentObjectIds(latin: string): number[][] {
  // Look for `/Type /Page` (not `/Pages`) dictionaries and their `/Contents` references
  const pages: number[][] = [];
  const pageObjRe = /(\d+)\s+\d+\s+obj\s*<<([\s\S]*?)>>/g;
  let m: RegExpExecArray | null;
  while ((m = pageObjRe.exec(latin)) !== null) {
    const dict = m[2] ?? "";
    if (!/\/Type\s*\/Page\b(?!s)/i.test(dict)) continue;
    const singleMatch = /\/Contents\s+(\d+)\s+\d+\s+R\b/.exec(dict);
    if (singleMatch?.[1]) {
      pages.push([Number.parseInt(singleMatch[1], 10)]);
      continue;
    }
    const arrayMatch = /\/Contents\s*\[([^\]]+)\]/.exec(dict);
    if (arrayMatch?.[1]) {
      const refs: number[] = [];
      for (const r of arrayMatch[1].matchAll(/(\d+)\s+\d+\s+R\b/g)) {
        refs.push(Number.parseInt(r[1]!, 10));
      }
      if (refs.length > 0) pages.push(refs);
    }
  }
  return pages;
}

/**
 * Extracts paginated text from a PDF buffer (handling `/FlateDecode` streams and
 * `BT ... ET` text blocks) or plain UTF-8 text split by `\f`.
 */
export function extractTextPagesFromPdf(pdfBytes: Uint8Array | Buffer): Array<{ page: number; text: string }> {
  const buf = Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes);
  if (!isPdfHeader(buf)) {
    const text = buf.toString("utf8");
    const rawPages = text.split("\f");
    return rawPages.map((pageText, idx) => ({ page: idx + 1, text: pageText }));
  }

  const latin = buf.toString("latin1");
  const streams = scanPdfStreams(buf);
  const streamTextByObj = new Map<number, string>();
  const orderedBtTexts: string[] = [];

  for (const s of streams) {
    const streamStr = s.bytes.toString("latin1");
    const blocks = extractBtEtBlocks(streamStr);
    if (blocks.length > 0) {
      const joined = blocks.join("\n");
      orderedBtTexts.push(joined);
      if (s.objNum !== null) {
        streamTextByObj.set(s.objNum, joined);
      }
    }
  }

  // Group into pages using /Page -> /Contents mapping when available
  const pageContentMappings = mapPdfPageContentObjectIds(latin);
  if (pageContentMappings.length > 0 && streamTextByObj.size > 0) {
    const mappedPages: Array<{ page: number; text: string }> = [];
    for (let i = 0; i < pageContentMappings.length; i++) {
      const contentIds = pageContentMappings[i]!;
      const parts = contentIds.map((id) => streamTextByObj.get(id)).filter((t): t is string => Boolean(t));
      if (parts.length > 0) {
        mappedPages.push({ page: mappedPages.length + 1, text: parts.join("\n") });
      }
    }
    if (mappedPages.length > 0) {
      return mappedPages;
    }
  }

  if (orderedBtTexts.length > 0) {
    return orderedBtTexts.map((text, idx) => ({ page: idx + 1, text }));
  }

  // Fallback: check raw PDF text for inline BT/ET outside streams
  const inlineBlocks = extractBtEtBlocks(latin);
  if (inlineBlocks.length > 0) {
    return [{ page: 1, text: inlineBlocks.join("\n") }];
  }

  // Fallback: printable ASCII line extraction from inflated streams (or raw PDF)
  const fallbackPages: Array<{ page: number; text: string }> = [];
  for (const s of streams) {
    const asciiLines = extractPrintableAsciiLines(s.bytes);
    if (asciiLines.length > 0) {
      fallbackPages.push({ page: fallbackPages.length + 1, text: asciiLines.join("\n") });
    }
  }
  if (fallbackPages.length > 0) {
    return fallbackPages;
  }

  const rawAscii = extractPrintableAsciiLines(buf);
  return [{ page: 1, text: rawAscii.join("\n") }];
}

// ── Metadata, Pin, Abs-Max, and Note Extraction ──

const KNOWN_MPN_REGEX =
  /\b(STM32[A-Z0-9-]+|ESP32[A-Z0-9-]*|ATTINY\d+[A-Z0-9-]*|ATMEGA\d+[A-Z0-9-]*|RP2040|NRF52\d+[A-Z0-9-]*|AMS1117(?:-\d\.\d)?|AP2112K(?:-\d\.\d[A-Z0-9]*)?|TPS\d+[A-Z0-9]*|LM\d+[A-Z0-9]*|NE555[A-Z0-9]*|TCAN\d+[A-Z0-9]*|MCP\d+[A-Z0-9]*|CH340[A-Z0-9]*|CP2102[A-Z0-9-]*|BME280|MPU6050|INA219|ADS1115|MAX\d+[A-Z0-9]*)\b/i;

const EXPLICIT_MPN_REGEX =
  /(?:^|\n|\s)(?:MPN|Part\s*(?:Number|No\.?|#)|Device\s*(?:Name)?|Ordering\s*(?:Code|Part)|Model)\s*[:=-]\s*([A-Za-z0-9][A-Za-z0-9._/-]{2,})/i;

const PACKAGE_PATTERNS: Array<{ re: RegExp; format: (m: RegExpExecArray) => string }> = [
  { re: /\b(ESP32-S3-WROOM-1)\b/i, format: () => "ESP32-S3-WROOM-1" },
  {
    re: /\b(UFQFPN|VQFN|WQFN|LQFP|TQFP|QFP|QFN|DFN)[-\s]?(\d{1,3})\b/i,
    format: (m) => `${m[1]!.toUpperCase()}-${m[2]!}`,
  },
  { re: /\b(TSSOP|SSOP|MSOP|SOIC|SOP|PDIP|DIP)[-\s]?(\d{1,3})\b/i, format: (m) => `${m[1]!.toUpperCase()}-${m[2]!}` },
  {
    re: /\b(\d{1,3})[-\s]?(?:pin|lead|ld)?[-\s]?(QFN|QFP|LQFP|TQFP|SOIC|TSSOP|SSOP|MSOP|DIP)\b/i,
    format: (m) => `${m[2]!.toUpperCase()}-${m[1]!}`,
  },
  { re: /\bSOT[-\s]?23[-\s]?(\d)\b/i, format: (m) => `SOT-23-${m[1]!}` },
  { re: /\bSOT[-\s]?223\b/i, format: () => "SOT-223" },
  { re: /\bSOT[-\s]?23\b/i, format: () => "SOT-23" },
  { re: /\bSOD[-\s]?123\b/i, format: () => "SOD-123" },
  { re: /\bTO[-\s]?220\b/i, format: () => "TO-220" },
  { re: /\bBGA[-\s]?(\d{2,4})\b/i, format: (m) => `BGA-${m[1]!}` },
  { re: /\b(0201|0402|0603|0805|1206)\b/, format: (m) => m[1]! },
];

function extractMpn(text: string): string {
  const explicit = EXPLICIT_MPN_REGEX.exec(text);
  if (explicit?.[1]) return explicit[1].trim();

  const known = KNOWN_MPN_REGEX.exec(text);
  if (known?.[1]) return known[1].trim().toUpperCase();

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (const line of lines.slice(0, 8)) {
    const tokens = line.split(/[\s,;|()]+/);
    for (const tok of tokens) {
      if (
        /^[A-Z][A-Z0-9-]{3,}$/.test(tok) &&
        /\d/.test(tok) &&
        !/^(QFN|SOIC|TSSOP|SOT|DIP|LQFP|REV|VER|PIN|VCC|VDD|GND)/i.test(tok)
      ) {
        return tok;
      }
    }
  }
  return "UNKNOWN-IC";
}

function extractPackageName(text: string, pinCountHint: number): string {
  for (const pat of PACKAGE_PATTERNS) {
    const m = pat.re.exec(text);
    if (m) return pat.format(m);
  }
  if (pinCountHint >= 24) return "QFN-32";
  if (pinCountHint >= 12) return "SOIC-16";
  if (pinCountHint >= 6) return "SOIC-8";
  if (pinCountHint === 5) return "SOT-23-5";
  if (pinCountHint >= 3) return "SOT-23";
  return "SOIC-8";
}

function extractSupplyVoltage(text: string): number | undefined {
  const lines = text.split(/\r?\n/);
  const filteredText = lines.filter((l) => !/abs(?:olute)?\s+max/i.test(l)).join("\n");

  const nominalRe =
    /(?:operating|supply|nominal|recommended|vcc|vdd|vin|vout)\s*(?:voltage|supply|rail)?\s*[:=-]?\s*(\d+(?:\.\d+)?)\s*V\b/i;
  const nomMatch = nominalRe.exec(filteredText);
  if (nomMatch?.[1]) {
    const v = Number.parseFloat(nomMatch[1]);
    if (Number.isFinite(v) && v > 0 && v <= 48) return v;
  }

  const rangeRe = /(\d+(?:\.\d+)?)\s*V?\s*(?:to|-|~)\s*(\d+(?:\.\d+)?)\s*V\b/i;
  const rangeMatch = rangeRe.exec(filteredText);
  if (rangeMatch?.[1] && rangeMatch[2]) {
    const lo = Number.parseFloat(rangeMatch[1]);
    const hi = Number.parseFloat(rangeMatch[2]);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) {
      if (lo <= 3.3 && 3.3 <= hi) return 3.3;
      if (lo <= 5.0 && 5.0 <= hi) return 5.0;
      return Math.round((lo + hi) * 0.5 * 100) / 100;
    }
  }

  const standaloneRe = /\b(1\.8|2\.5|3\.3|5\.0|5|12)\s*V\b/i;
  const stMatch = standaloneRe.exec(filteredText);
  if (stMatch?.[1]) {
    const v = Number.parseFloat(stMatch[1]);
    if (Number.isFinite(v)) return v;
  }

  return undefined;
}

function classifyPinRole(name: string, detailText = ""): DatasheetPinRole {
  const n = name.trim().toUpperCase();
  const d = detailText.trim().toUpperCase();

  if (/^(?:GND|AGND|DGND|PGND|VSS|AVSS|DVSS|GROUND|EP|EPAD|THERMAL)$/.test(n) || /\b(?:GROUND|GND|VSS)\b/.test(d)) {
    return "ground";
  }
  if (
    /^(?:NRST|RST|RESET|NRESET|MCLR|CHIP_PU|EN|RST_N|BOOT\d*)$/.test(n) ||
    /\bRESET\b/.test(n) ||
    /\bRESET\b/.test(d)
  ) {
    return "reset";
  }
  if (
    /^(?:CLK|SCLK|SCK|XTAL\d*|OSC(?:_?(?:IN|OUT))?|XIN|XOUT|MCLK|BCLK|HSE|LSE)$/.test(n) ||
    /\b(?:CLOCK|XTAL|OSCILLATOR)\b/.test(d)
  ) {
    return "clock";
  }
  if (/^(?:ADC\d*|DAC\d*|AIN\d*|AOUT\d*|VREF|ANA\d*|COMP\d*)$/.test(n) || /\b(?:ANALOG|ADC|DAC)\b/.test(d)) {
    return "analog";
  }
  if (
    /^(?:VCC|VDD|VDDA|VDDD|VDDIO|VIN|VOUT|VBUS|VBAT|AVDD|DVDD|PWR|3V3|5V)$/.test(n) ||
    /\b(?:POWER|SUPPLY|VCC|VDD)\b/.test(d)
  ) {
    return "power";
  }
  return "io";
}

function isPinTableHeaderOrSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^[\s|+\-=:]+$/.test(trimmed)) return true;
  if (/^(?:\|\s*)?(?:pin(?:\s*no\.?|\s*#)?|#|number)\s*[|\t,]/i.test(trimmed)) return true;
  return false;
}

function extractVoltageMaxFromPinDetail(detail: string): number | undefined {
  const maxMatch = /(?:max|up\s+to|<=?|tolerant)\s*(\d+(?:\.\d+)?)\s*V\b/i.exec(detail);
  if (maxMatch?.[1]) {
    const v = Number.parseFloat(maxMatch[1]);
    if (Number.isFinite(v)) return v;
  }
  const plainVMatch = /\b(\d+(?:\.\d+)?)\s*V\b/i.exec(detail);
  if (plainVMatch?.[1]) {
    const v = Number.parseFloat(plainVMatch[1]);
    if (Number.isFinite(v)) return v;
  }
  return undefined;
}

function parsePinRow(
  line: string,
  fallbackIndex: number,
  page: number,
  lineNumber: number,
): ScannedDatasheetPin | null {
  if (isPinTableHeaderOrSeparator(line)) return null;
  const trimmed = line.trim();
  const citation: DatasheetCitation = { page, line: lineNumber, snippet: trimmed };

  const buildPin = (pinNumber: string, name: string, detail: string): ScannedDatasheetPin => {
    const role = classifyPinRole(name, detail);
    const cleanNotes = detail.trim();
    const voltageMaxV = extractVoltageMaxFromPinDetail(cleanNotes);
    return {
      pinNumber,
      name,
      role,
      ...(voltageMaxV !== undefined ? { voltageMaxV } : {}),
      ...(cleanNotes.length > 0 ? { notes: cleanNotes } : {}),
      citation,
    };
  };

  // 1. Pipe-delimited row: "1 | VDD | Power | 3.3V" or "| 1 | PA0 | GPIO |"
  if (trimmed.includes("|")) {
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    if (cells.length >= 2) {
      const pinMatch = /^(?:Pin\s*)?([A-Za-z]?\d+)$/i.exec(cells[0]!);
      if (pinMatch?.[1]) {
        return buildPin(pinMatch[1], cells[1]!, cells.slice(2).join(" | "));
      }
    }
  }

  // 2. "Pin 2: GND", "1: OUT1 (Analog output)", "1 - PA0 (GPIO)"
  const numPrefixRe = /^(?:Pin\s+)?([A-Za-z]?\d+)\s*[:-]\s*([A-Za-z0-9_/+~-]+)(?:\s*(?:[-–|:]|\()\s*(.+?)\)?)?$/i;
  const numMatch = numPrefixRe.exec(trimmed);
  if (numMatch?.[1] && numMatch[2]) {
    return buildPin(numMatch[1], numMatch[2], numMatch[3] ?? "");
  }

  // 3. Multi-space or tab separated row: "3  SDA  I/O  Open-drain"
  const colMatch = /^(?:Pin\s+)?([A-Za-z]?\d{1,3})(?:\s{2,}|\t+)([A-Za-z0-9_/+~-]+)(?:(?:\s{2,}|\t+|\s+)(.+))?$/i.exec(
    trimmed,
  );
  if (colMatch?.[1] && colMatch[2]) {
    return buildPin(colMatch[1], colMatch[2], colMatch[3] ?? "");
  }

  // 4. Bare pin with role parenthetical: "PA0 (GPIO)" or "NRST (Reset)"
  const bareParenRe = /^([A-Z][A-Z0-9_/+~-]{1,15})\s*\(([^)]+)\)$/i;
  const bareMatch = bareParenRe.exec(trimmed);
  if (bareMatch?.[1] && bareMatch[2]) {
    const name = bareMatch[1];
    const detail = bareMatch[2];
    if (!/^(?:typical|maximum|minimum|note|example|figure|table|operating|supply|package)$/i.test(name)) {
      return buildPin(String(fallbackIndex), name, detail);
    }
  }

  return null;
}

const ABS_MAX_PARAM_RE =
  "(VCC|VDD|VDDA|VDDD|VDDIO|VIN|VOUT|VBUS|VBAT|Vmax|V_MAX|V_GPIO|VIO|Tj|T_j|Tstg|Ta|Iout|I_out|Iin|Imax|ESD|PD|P_D|Supply\\s+Voltage|Junction\\s+Temperature|Input\\s+Voltage|Output\\s+Current)";

function normalizeUnit(raw: string): string {
  const u = raw.trim().replace(/^°/, "");
  if (u === "c") return "C";
  if (u === "v") return "V";
  if (u === "a") return "A";
  if (u === "ma") return "mA";
  if (u === "mv") return "mV";
  if (u === "ua") return "uA";
  if (u === "kv") return "kV";
  if (u === "mw") return "mW";
  if (u === "w") return "W";
  return u;
}

function normalizeParamName(raw: string): string {
  const trimmed = raw.trim();
  if (/^supply\s+voltage$/i.test(trimmed)) return "VCC";
  if (/^junction\s+temperature$/i.test(trimmed)) return "Tj";
  if (/^input\s+voltage$/i.test(trimmed)) return "VIN";
  if (/^output\s+current$/i.test(trimmed)) return "Iout";
  return trimmed;
}

function parseAbsMaxRatingsFromLine(line: string, page: number, lineNumber: number): AbsMaxRating[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  const citation: DatasheetCitation = { page, line: lineNumber, snippet: trimmed };
  const results: AbsMaxRating[] = [];
  const seen = new Set<string>();

  const pushRating = (paramRaw: string, min: number | undefined, max: number | undefined, unitRaw: string) => {
    const parameter = normalizeParamName(paramRaw);
    const unit = normalizeUnit(unitRaw);
    const key = `${parameter.toUpperCase()}:${min ?? ""}:${max ?? ""}:${unit}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      parameter,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      unit,
      citation,
    });
  };

  // 1. Pipe table row: "| VDD | -0.3 | 3.6 | V |" or "| Tj | -40 | 125 | C |"
  if (trimmed.includes("|")) {
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());
    if (cells.length >= 4) {
      const pMatch = new RegExp(`^${ABS_MAX_PARAM_RE}$`, "i").exec(cells[0]!);
      const minVal = Number.parseFloat(cells[1]!);
      const maxVal = Number.parseFloat(cells[2]!);
      const unitMatch = /^°?(V|mV|mA|A|uA|C|K|kV|W|mW)\b/i.exec(cells[3]!);
      if (pMatch && unitMatch && (Number.isFinite(minVal) || Number.isFinite(maxVal))) {
        pushRating(
          pMatch[1]!,
          Number.isFinite(minVal) ? minVal : undefined,
          Number.isFinite(maxVal) ? maxVal : undefined,
          unitMatch[1]!,
        );
        return results;
      }
    }
  }

  // 2. Range form: "VIN: -0.3V to 6.0V", "Tj: -40 to 125 C"
  const rangeRe = new RegExp(
    `\\b${ABS_MAX_PARAM_RE}\\b\\s*(?:\\([^)]*\\))?\\s*[:=-]?\\s*([+-]?\\d+(?:\\.\\d+)?)\\s*(?:°?\\s*(V|mV|mA|A|uA|C|K|kV|W|mW))?\\s*(?:to|\\.\\.\\.|~)\\s*([+-]?\\d+(?:\\.\\d+)?)\\s*°?\\s*(V|mV|mA|A|uA|C|K|kV|W|mW)\\b`,
    "gi",
  );
  let rm: RegExpExecArray | null;
  while ((rm = rangeRe.exec(trimmed)) !== null) {
    const min = Number.parseFloat(rm[2]!);
    const max = Number.parseFloat(rm[4]!);
    const unit = rm[5] ?? rm[3] ?? "V";
    if (Number.isFinite(min) && Number.isFinite(max)) {
      pushRating(rm[1]!, min, max, unit);
    }
  }

  // 3. Max form: "VDD max 4.0V", "VCC Supply Voltage: max 3.6 V", "Iout max 500 mA", "Vmax = 5.5V", "ESD 2000 V"
  const maxRe = new RegExp(
    `\\b${ABS_MAX_PARAM_RE}\\b\\s*(?:\\([^)]*\\))?\\s*(?:[:=<-]\\s*)?(?:(?:abs(?:olute)?\\s+)?(?:max(?:imum)?|rating|limit)\\s*)?(?:[:=<-]\\s*)?([+-]?\\d+(?:\\.\\d+)?)\\s*°?\\s*(V|mV|mA|A|uA|C|K|kV|W|mW)\\b`,
    "gi",
  );
  let mm: RegExpExecArray | null;
  while ((mm = maxRe.exec(trimmed)) !== null) {
    const val = Number.parseFloat(mm[2]!);
    const unit = mm[3]!;
    if (!Number.isFinite(val)) continue;
    // Skip lines that look like nominal/operating voltage unless explicitly marked max/abs max or non-voltage rating
    const fullMatch = mm[0]!;
    const isVoltage = /^(?:V|mV)$/i.test(unit);
    const hasMaxCue = /max|abs|rating|limit|esd|vmax/i.test(trimmed) || /max/i.test(fullMatch);
    if (isVoltage && !hasMaxCue) continue;
    // Avoid duplicating range match upper/lower bound
    const alreadyCovered = results.some(
      (r) =>
        r.parameter.toUpperCase() === normalizeParamName(mm![1]!).toUpperCase() && (r.min === val || r.max === val),
    );
    if (alreadyCovered) continue;
    pushRating(mm[1]!, undefined, val, unit);
  }

  // 4. Min-only form: "VCC min -0.3V"
  const minRe = new RegExp(
    `\\b${ABS_MAX_PARAM_RE}\\b\\s*(?:\\([^)]*\\))?\\s*min(?:imum)?\\s*[:=>-]?\\s*([+-]?\\d+(?:\\.\\d+)?)\\s*°?\\s*(V|mV|mA|A|uA|C|K|kV|W|mW)\\b`,
    "gi",
  );
  let minM: RegExpExecArray | null;
  while ((minM = minRe.exec(trimmed)) !== null) {
    const val = Number.parseFloat(minM[2]!);
    if (Number.isFinite(val)) {
      pushRating(minM[1]!, val, undefined, minM[3]!);
    }
  }

  return results;
}

const SEQUENCING_NOTE_RE =
  /\b(?:power[- ]?sequenc\w*|ramp[- ]?(?:up|down)|power[- ]?(?:up|down)|decoupl\w*|bypass\s+cap\w*|pull[- ]?(?:up|down)|brown[- ]?out|rise\s+time|before\s+VDD|after\s+VDD|por\b)/i;

function isPowerSequencingNoteLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 12) return false;
  if (trimmed.includes("|") && /^(?:\|\s*)?(?:Pin\s*)?\d+\s*\|/i.test(trimmed)) return false;
  return SEQUENCING_NOTE_RE.test(trimmed);
}

/**
 * Scans a PDF (`pdfBytes` or `pdfBase64`) or plain `datasheetText` into a
 * structured `ScannedDatasheetResult` with page/line/snippet citations.
 */
export function scanDatasheetPdf(input: ScanDatasheetInput): ScannedDatasheetResult {
  let rawPages: Array<{ page: number; text: string }>;
  let sourceFormat: "pdf" | "text";

  if (input.pdfBytes !== undefined) {
    const buf = Buffer.isBuffer(input.pdfBytes) ? input.pdfBytes : Buffer.from(input.pdfBytes);
    sourceFormat = isPdfHeader(buf) ? "pdf" : "text";
    rawPages = extractTextPagesFromPdf(buf);
  } else if (input.pdfBase64 !== undefined) {
    const buf = Buffer.from(input.pdfBase64, "base64");
    sourceFormat = isPdfHeader(buf) ? "pdf" : "text";
    rawPages = extractTextPagesFromPdf(buf);
  } else if (input.datasheetText !== undefined) {
    sourceFormat = "text";
    rawPages = input.datasheetText.split("\f").map((text, idx) => ({ page: idx + 1, text }));
  } else {
    sourceFormat = "text";
    rawPages = [{ page: 1, text: "" }];
  }

  const combinedText = rawPages.map((p) => p.text).join("\n");
  const mpn = extractMpn(combinedText);
  const supplyVoltageV = extractSupplyVoltage(combinedText);

  const pins: ScannedDatasheetPin[] = [];
  const seenPins = new Set<string>();
  const absMaxRatings: AbsMaxRating[] = [];
  const seenAbsMax = new Set<string>();
  const powerSequencingNotes: Array<{ note: string; citation: DatasheetCitation }> = [];
  const seenNotes = new Set<string>();

  let fallbackIndex = 1;

  for (const pageObj of rawPages) {
    const lines = pageObj.text.split(/\r?\n/);
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const lineNumber = lineIdx + 1;
      const line = lines[lineIdx]!;

      // Abs-max ratings
      for (const rating of parseAbsMaxRatingsFromLine(line, pageObj.page, lineNumber)) {
        const key = `${rating.parameter.toUpperCase()}:${rating.min ?? ""}:${rating.max ?? ""}:${rating.unit}`;
        if (!seenAbsMax.has(key)) {
          seenAbsMax.add(key);
          absMaxRatings.push(rating);
        }
      }

      // Pin table rows
      const parsedPin = parsePinRow(line, fallbackIndex, pageObj.page, lineNumber);
      if (parsedPin) {
        const key = `${parsedPin.pinNumber}:${parsedPin.name}`;
        if (!seenPins.has(key)) {
          seenPins.add(key);
          pins.push(parsedPin);
          fallbackIndex++;
        }
      }

      // Power sequencing / decoupling / pull-up notes
      if (isPowerSequencingNoteLine(line)) {
        const noteText = line.trim();
        if (!seenNotes.has(noteText)) {
          seenNotes.add(noteText);
          powerSequencingNotes.push({
            note: noteText,
            citation: { page: pageObj.page, line: lineNumber, snippet: noteText },
          });
        }
      }
    }
  }

  const packageName = extractPackageName(combinedText, pins.length);

  // Build recommended passives
  const recommendedPassives: RecommendedPassive[] = [];
  const powerPins = pins.filter((p) => p.role === "power");
  const resetPins = pins.filter((p) => p.role === "reset");
  const clockPins = pins.filter((p) => p.role === "clock");
  const i2cPins = pins.filter((p) => /^(?:SDA|SCL|I2C\d*_(?:SDA|SCL))$/i.test(p.name));

  if (powerPins.length > 0 || supplyVoltageV !== undefined) {
    const capCount = Math.max(1, Math.min(4, powerPins.length));
    for (let i = 0; i < capCount; i++) {
      const pName = powerPins[i]?.name ?? "VCC";
      recommendedPassives.push({
        refPrefix: "C",
        value: "100nF",
        footprint: "0603",
        reason: `High-frequency decoupling capacitor for ${pName} pin`,
      });
    }
    recommendedPassives.push({
      refPrefix: "C",
      value: "10uF",
      footprint: "0805",
      reason: `Bulk decoupling capacitor for ${mpn} supply rail`,
    });
  }

  if (resetPins.length > 0) {
    recommendedPassives.push({
      refPrefix: "R",
      value: "10k",
      footprint: "0603",
      reason: `Pull-up resistor for ${resetPins[0]!.name} reset pin`,
    });
  }

  if (clockPins.some((p) => /XTAL|OSC|XIN|XOUT/i.test(p.name))) {
    recommendedPassives.push(
      {
        refPrefix: "C",
        value: "22pF",
        footprint: "0603",
        reason: "Crystal load capacitor (C1)",
      },
      {
        refPrefix: "C",
        value: "22pF",
        footprint: "0603",
        reason: "Crystal load capacitor (C2)",
      },
    );
  }

  if (i2cPins.length > 0) {
    const seenBusLines = new Set<string>();
    for (const p of i2cPins) {
      const upperName = p.name.toUpperCase();
      if (seenBusLines.has(upperName)) continue;
      seenBusLines.add(upperName);
      recommendedPassives.push({
        refPrefix: "R",
        value: "4.7k",
        footprint: "0603",
        reason: `I2C pull-up resistor for ${p.name} line`,
      });
    }
  }

  // Collect deduplicated citations
  const citations: DatasheetCitation[] = [];
  const seenCitations = new Set<string>();
  const addCitation = (c: DatasheetCitation) => {
    const k = `${c.page}:${c.line ?? ""}:${c.snippet}`;
    if (!seenCitations.has(k)) {
      seenCitations.add(k);
      citations.push(c);
    }
  };
  for (const r of absMaxRatings) addCitation(r.citation);
  for (const p of pins) addCitation(p.citation);
  for (const n of powerSequencingNotes) addCitation(n.citation);

  return {
    mpn,
    packageName,
    ...(supplyVoltageV !== undefined ? { supplyVoltageV } : {}),
    pageCount: rawPages.length,
    sourceFormat,
    absMaxRatings,
    pins,
    powerSequencingNotes,
    recommendedPassives,
    citations,
    rawPages,
  };
}
