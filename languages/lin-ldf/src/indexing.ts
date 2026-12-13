// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";

export type LdfTokenKind = "ident" | "number" | "string" | "punct";

export interface LdfToken {
  kind: LdfTokenKind;
  text: string;
  startOffset: number;
  endOffset: number;
  numValue?: number | undefined;
}

export interface LdfNodeDecl {
  name: string;
  role: "master" | "slave";
  timebaseMs?: number | undefined;
  jitterMs?: number | undefined;
  startOffset: number;
  endOffset: number;
  nameStartOffset: number;
  nameEndOffset: number;
}

export interface LdfSignalDecl {
  name: string;
  bitSize: number;
  publisher: string;
  subscribers: string[];
  startOffset: number;
  endOffset: number;
  nameStartOffset: number;
  nameEndOffset: number;
}

export interface LdfFrameSignalMapping {
  name: string;
  bitOffset: number;
}

export interface LdfFrameDecl {
  name: string;
  frameId: number;
  publisher: string;
  frameSize: number;
  signals: LdfFrameSignalMapping[];
  startOffset: number;
  endOffset: number;
  nameStartOffset: number;
  nameEndOffset: number;
}

export interface LdfSignalEncoding {
  name: string;
  rawMin?: number | undefined;
  rawMax?: number | undefined;
  rangeMin?: number | undefined;
  rangeMax?: number | undefined;
  scale?: number | undefined;
  offset?: number | undefined;
  unit?: string | undefined;
  startOffset: number;
  endOffset: number;
}

export interface ParsedLdfDocument {
  protocolVersion?: string | undefined;
  speedKbps?: number | undefined;
  nodes: LdfNodeDecl[];
  signals: LdfSignalDecl[];
  frames: LdfFrameDecl[];
  encodings: Map<string, LdfSignalEncoding>;
  signalEncodings: Map<string, string>;
}

/**
 * Tokenizes a LIN Description File (`.ldf`) preserving exact character offsets.
 */
export function tokenizeLdf(text: string): LdfToken[] {
  const tokens: LdfToken[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i]!;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < len && text[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < len && !(text[i] === "*" && text[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }

    // String literal
    if (ch === '"') {
      const start = i;
      i++;
      let inner = "";
      while (i < len) {
        const c = text[i]!;
        if (c === "\\" && i + 1 < len) {
          inner += text[i + 1];
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        inner += c;
        i++;
      }
      tokens.push({ kind: "string", text: inner, startOffset: start, endOffset: i });
      continue;
    }

    // Punctuation
    if (ch === "{" || ch === "}" || ch === ":" || ch === ";" || ch === "," || ch === "=") {
      tokens.push({ kind: "punct", text: ch, startOffset: i, endOffset: i + 1 });
      i++;
      continue;
    }

    // Number (hex or decimal/float, optional leading sign)
    if (
      (ch >= "0" && ch <= "9") ||
      ((ch === "-" || ch === "+") &&
        i + 1 < len &&
        ((text[i + 1]! >= "0" && text[i + 1]! <= "9") || text[i + 1] === "."))
    ) {
      const start = i;
      if (ch === "0" && (text[i + 1] === "x" || text[i + 1] === "X")) {
        i += 2;
        while (i < len && /[0-9a-fA-F]/.test(text[i]!)) i++;
        const raw = text.slice(start, i);
        tokens.push({
          kind: "number",
          text: raw,
          startOffset: start,
          endOffset: i,
          numValue: Number.parseInt(raw, 16),
        });
        continue;
      }
      if (ch === "-" || ch === "+") i++;
      while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
      if (text[i] === ".") {
        i++;
        while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
      }
      if (text[i] === "e" || text[i] === "E") {
        i++;
        if (text[i] === "+" || text[i] === "-") i++;
        while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
      }
      const raw = text.slice(start, i);
      tokens.push({
        kind: "number",
        text: raw,
        startOffset: start,
        endOffset: i,
        numValue: Number.parseFloat(raw),
      });
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_]/.test(text[i]!)) i++;
      tokens.push({ kind: "ident", text: text.slice(start, i), startOffset: start, endOffset: i });
      continue;
    }

    i++;
  }

  return tokens;
}

class LdfTokenReader {
  readonly tokens: LdfToken[];
  pos = 0;

  constructor(tokens: LdfToken[]) {
    this.tokens = tokens;
  }

  peek(offset = 0): LdfToken | undefined {
    return this.tokens[this.pos + offset];
  }

  next(): LdfToken | undefined {
    const tok = this.tokens[this.pos];
    if (tok) this.pos++;
    return tok;
  }

  matchesPunct(ch: string): boolean {
    const t = this.peek();
    return Boolean(t && t.kind === "punct" && t.text === ch);
  }

  consumePunct(ch: string): LdfToken | undefined {
    if (this.matchesPunct(ch)) return this.next();
    return undefined;
  }

  skipBalancedBraces(): void {
    if (!this.consumePunct("{")) return;
    let depth = 1;
    while (this.pos < this.tokens.length && depth > 0) {
      const t = this.next()!;
      if (t.kind === "punct" && t.text === "{") depth++;
      else if (t.kind === "punct" && t.text === "}") depth--;
    }
  }

  skipUntilSemicolon(): LdfToken | undefined {
    let last: LdfToken | undefined;
    while (this.pos < this.tokens.length) {
      const t = this.next()!;
      if (t.kind === "punct" && t.text === "{") {
        this.pos--;
        this.skipBalancedBraces();
        continue;
      }
      last = t;
      if (t.kind === "punct" && t.text === ";") break;
      if (t.kind === "punct" && t.text === "}") {
        this.pos--;
        break;
      }
    }
    return last;
  }
}

/**
 * Parses a LIN Description File (`.ldf`) into structured sections with exact token offsets.
 */
export function parseLdfDocument(text: string): ParsedLdfDocument {
  const tokens = tokenizeLdf(text);
  const reader = new LdfTokenReader(tokens);

  const doc: ParsedLdfDocument = {
    nodes: [],
    signals: [],
    frames: [],
    encodings: new Map<string, LdfSignalEncoding>(),
    signalEncodings: new Map<string, string>(),
  };

  while (reader.pos < reader.tokens.length) {
    const head = reader.next()!;
    if (head.kind !== "ident") continue;

    if (head.text === "LIN_protocol_version") {
      if (reader.consumePunct("=")) {
        const val = reader.next();
        if (val) doc.protocolVersion = val.text;
      }
      reader.skipUntilSemicolon();
      continue;
    }

    if (head.text === "LIN_speed") {
      if (reader.consumePunct("=")) {
        const val = reader.next();
        if (val?.numValue !== undefined) doc.speedKbps = val.numValue;
      }
      reader.skipUntilSemicolon();
      continue;
    }

    if (head.text === "Nodes" && reader.consumePunct("{")) {
      while (reader.pos < reader.tokens.length && !reader.matchesPunct("}")) {
        const roleTok = reader.next()!;
        if (roleTok.kind !== "ident") {
          reader.skipUntilSemicolon();
          continue;
        }
        if (!reader.consumePunct(":")) {
          reader.skipUntilSemicolon();
          continue;
        }
        if (roleTok.text === "Master") {
          const nameTok = reader.next();
          let timebaseMs: number | undefined;
          let jitterMs: number | undefined;
          let endOffset = nameTok?.endOffset ?? roleTok.endOffset;
          if (reader.consumePunct(",")) {
            const tbTok = reader.next();
            if (tbTok?.numValue !== undefined) timebaseMs = tbTok.numValue;
            // optional unit e.g. 'ms'
            if (reader.peek()?.kind === "ident") reader.next();
          }
          if (reader.consumePunct(",")) {
            const jitTok = reader.next();
            if (jitTok?.numValue !== undefined) jitterMs = jitTok.numValue;
            if (reader.peek()?.kind === "ident") reader.next();
          }
          const endTok = reader.skipUntilSemicolon();
          if (endTok) endOffset = endTok.endOffset;
          if (nameTok && nameTok.kind === "ident") {
            doc.nodes.push({
              name: nameTok.text,
              role: "master",
              timebaseMs,
              jitterMs,
              startOffset: roleTok.startOffset,
              endOffset,
              nameStartOffset: nameTok.startOffset,
              nameEndOffset: nameTok.endOffset,
            });
          }
        } else if (roleTok.text === "Slaves") {
          while (reader.pos < reader.tokens.length && !reader.matchesPunct(";") && !reader.matchesPunct("}")) {
            const tok = reader.next()!;
            if (tok.kind === "ident") {
              doc.nodes.push({
                name: tok.text,
                role: "slave",
                startOffset: tok.startOffset,
                endOffset: tok.endOffset,
                nameStartOffset: tok.startOffset,
                nameEndOffset: tok.endOffset,
              });
            }
          }
          reader.consumePunct(";");
        } else {
          reader.skipUntilSemicolon();
        }
      }
      reader.consumePunct("}");
      continue;
    }

    if (head.text === "Signals" && reader.consumePunct("{")) {
      while (reader.pos < reader.tokens.length && !reader.matchesPunct("}")) {
        const nameTok = reader.next()!;
        if (nameTok.kind !== "ident" || !reader.consumePunct(":")) {
          reader.skipUntilSemicolon();
          continue;
        }
        const sizeTok = reader.next();
        const bitSize = sizeTok?.numValue ?? 0;
        reader.consumePunct(",");

        // Init value can be scalar or `{ ... }`
        if (reader.matchesPunct("{")) {
          reader.skipBalancedBraces();
        } else {
          reader.next();
        }
        reader.consumePunct(",");

        const pubTok = reader.next();
        const publisher = pubTok?.text ?? "";
        const subscribers: string[] = [];
        while (reader.consumePunct(",")) {
          const subTok = reader.next();
          if (subTok && subTok.kind === "ident") {
            subscribers.push(subTok.text);
          }
        }
        const semi = reader.consumePunct(";") ?? reader.skipUntilSemicolon();
        const endOffset = semi?.endOffset ?? pubTok?.endOffset ?? nameTok.endOffset;

        doc.signals.push({
          name: nameTok.text,
          bitSize,
          publisher,
          subscribers,
          startOffset: nameTok.startOffset,
          endOffset,
          nameStartOffset: nameTok.startOffset,
          nameEndOffset: nameTok.endOffset,
        });
      }
      reader.consumePunct("}");
      continue;
    }

    if (head.text === "Frames" && reader.consumePunct("{")) {
      while (reader.pos < reader.tokens.length && !reader.matchesPunct("}")) {
        const nameTok = reader.next()!;
        if (nameTok.kind !== "ident" || !reader.consumePunct(":")) {
          reader.skipUntilSemicolon();
          continue;
        }
        const idTok = reader.next();
        const frameId = idTok?.numValue ?? 0;
        reader.consumePunct(",");
        const pubTok = reader.next();
        const publisher = pubTok?.text ?? "";
        reader.consumePunct(",");
        const sizeTok = reader.next();
        const frameSize = sizeTok?.numValue ?? 0;

        const signals: LdfFrameSignalMapping[] = [];
        let endOffset = sizeTok?.endOffset ?? nameTok.endOffset;
        if (reader.consumePunct("{")) {
          while (reader.pos < reader.tokens.length && !reader.matchesPunct("}")) {
            const sigTok = reader.next()!;
            if (sigTok.kind !== "ident") {
              reader.skipUntilSemicolon();
              continue;
            }
            reader.consumePunct(",");
            const offTok = reader.next();
            const bitOffset = offTok?.numValue ?? 0;
            reader.consumePunct(";");
            signals.push({ name: sigTok.text, bitOffset });
          }
          const closeBrace = reader.consumePunct("}");
          if (closeBrace) endOffset = closeBrace.endOffset;
        } else {
          const endTok = reader.skipUntilSemicolon();
          if (endTok) endOffset = endTok.endOffset;
        }

        doc.frames.push({
          name: nameTok.text,
          frameId,
          publisher,
          frameSize,
          signals,
          startOffset: nameTok.startOffset,
          endOffset,
          nameStartOffset: nameTok.startOffset,
          nameEndOffset: nameTok.endOffset,
        });
      }
      reader.consumePunct("}");
      continue;
    }

    if (head.text === "Signal_encoding_types" && reader.consumePunct("{")) {
      while (reader.pos < reader.tokens.length && !reader.matchesPunct("}")) {
        const encNameTok = reader.next()!;
        if (encNameTok.kind !== "ident" || !reader.consumePunct("{")) {
          if (reader.matchesPunct("{")) reader.skipBalancedBraces();
          continue;
        }

        let rawMin: number | undefined;
        let rawMax: number | undefined;
        let rangeMin: number | undefined;
        let rangeMax: number | undefined;
        let scale: number | undefined;
        let offset: number | undefined;
        let unit: string | undefined;

        while (reader.pos < reader.tokens.length && !reader.matchesPunct("}")) {
          const kindTok = reader.next()!;
          if (kindTok.kind === "ident" && kindTok.text === "physical_value") {
            const nums: number[] = [];
            let strUnit: string | undefined;
            while (reader.pos < reader.tokens.length && !reader.matchesPunct(";") && !reader.matchesPunct("}")) {
              const t = reader.next()!;
              if (t.kind === "number" && t.numValue !== undefined) {
                nums.push(t.numValue);
              } else if (t.kind === "string") {
                strUnit = t.text;
              }
            }
            reader.consumePunct(";");
            if (nums.length >= 4) {
              const r0 = nums[0]!;
              const r1 = nums[1]!;
              const sc = nums[2]!;
              const off = nums[3]!;
              const curRawMin = Math.min(r0, r1);
              const curRawMax = Math.max(r0, r1);
              const p0 = r0 * sc + off;
              const p1 = r1 * sc + off;
              const curPhysMin = Math.min(p0, p1);
              const curPhysMax = Math.max(p0, p1);

              rawMin = rawMin === undefined ? curRawMin : Math.min(rawMin, curRawMin);
              rawMax = rawMax === undefined ? curRawMax : Math.max(rawMax, curRawMax);
              rangeMin = rangeMin === undefined ? curPhysMin : Math.min(rangeMin, curPhysMin);
              rangeMax = rangeMax === undefined ? curPhysMax : Math.max(rangeMax, curPhysMax);
              scale = sc;
              offset = off;
              if (strUnit !== undefined && strUnit.trim() !== "") {
                unit = strUnit.trim();
              }
            }
          } else {
            reader.skipUntilSemicolon();
          }
        }
        const closeTok = reader.consumePunct("}");
        doc.encodings.set(encNameTok.text, {
          name: encNameTok.text,
          rawMin,
          rawMax,
          rangeMin,
          rangeMax,
          scale,
          offset,
          unit,
          startOffset: encNameTok.startOffset,
          endOffset: closeTok?.endOffset ?? encNameTok.endOffset,
        });
      }
      reader.consumePunct("}");
      continue;
    }

    if (head.text === "Signal_representation" && reader.consumePunct("{")) {
      while (reader.pos < reader.tokens.length && !reader.matchesPunct("}")) {
        const encTok = reader.next()!;
        if (encTok.kind !== "ident" || !reader.consumePunct(":")) {
          reader.skipUntilSemicolon();
          continue;
        }
        while (reader.pos < reader.tokens.length && !reader.matchesPunct(";") && !reader.matchesPunct("}")) {
          const sigTok = reader.next()!;
          if (sigTok.kind === "ident") {
            doc.signalEncodings.set(sigTok.text, encTok.text);
          }
        }
        reader.consumePunct(";");
      }
      reader.consumePunct("}");
      continue;
    }

    // Skip unrecognized top-level sections/statements cleanly
    if (reader.matchesPunct("{")) {
      reader.skipBalancedBraces();
    } else if (reader.matchesPunct("=")) {
      reader.skipUntilSemicolon();
    } else if (reader.matchesPunct(";")) {
      reader.next();
    }
  }

  return doc;
}

/**
 * Predicate returning true if a document should be indexed by the LIN LDF indexer.
 */
export function canIndexLinLdf(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".ldf")) return true;
  if (text) {
    return /^\s*LIN_description_file\b/m.test(text) || /^\s*Signal_encoding_types\s*\{/m.test(text);
  }
  return false;
}

/**
 * Indexes a LIN Description File (`.ldf`) into `UnifiedWorkspace` with exact token offsets.
 */
export function indexLinLdfDocument(ctx: DslIndexFileContext): void {
  try {
    const doc = parseLdfDocument(ctx.text);
    const networkName =
      ctx.uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.ldf$/i, "") || "LinNetwork";

    const rootId = ctx.addSymbol(
      networkName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        format: "lin-ldf",
        ...(doc.protocolVersion ? { protocolVersion: doc.protocolVersion } : {}),
        ...(doc.speedKbps !== undefined ? { speedKbps: doc.speedKbps } : {}),
      },
      { ruleName: "LinNetwork", namePath: networkName },
    );

    for (const node of doc.nodes) {
      ctx.addSymbol(
        node.name,
        "LinNode",
        rootId,
        node.startOffset,
        node.endOffset,
        {
          nodeRole: node.role,
          ...(node.timebaseMs !== undefined ? { timebaseMs: node.timebaseMs } : {}),
          ...(node.jitterMs !== undefined ? { jitterMs: node.jitterMs } : {}),
        },
        {
          ruleName: "LinNode",
          namePath: `${networkName}.${node.name}`,
          nameStartOffset: node.nameStartOffset,
          nameEndOffset: node.nameEndOffset,
        },
      );
    }

    const signalFrameMap = new Map<string, { frameIdSym: number; frameName: string; bitOffset: number }>();
    for (const frame of doc.frames) {
      const frameSymId = ctx.addSymbol(
        frame.name,
        "LinFrame",
        rootId,
        frame.startOffset,
        frame.endOffset,
        {
          frameId: frame.frameId,
          publisher: frame.publisher,
          frameSize: frame.frameSize,
        },
        {
          ruleName: "LinFrame",
          namePath: `${networkName}.${frame.name}`,
          nameStartOffset: frame.nameStartOffset,
          nameEndOffset: frame.nameEndOffset,
        },
      );
      for (const mapping of frame.signals) {
        if (!signalFrameMap.has(mapping.name)) {
          signalFrameMap.set(mapping.name, {
            frameIdSym: frameSymId,
            frameName: frame.name,
            bitOffset: mapping.bitOffset,
          });
        }
      }
    }

    for (const sig of doc.signals) {
      const encName = doc.signalEncodings.get(sig.name);
      const enc = encName ? doc.encodings.get(encName) : undefined;
      const rawMin = enc?.rawMin ?? 0;
      const rawMax = enc?.rawMax ?? (sig.bitSize > 0 ? Math.pow(2, sig.bitSize) - 1 : 0);
      const rangeMin = enc?.rangeMin;
      const rangeMax = enc?.rangeMax;
      const isSigned = rawMin < 0 || (rangeMin !== undefined && rangeMin < 0);
      const unit = enc?.unit;
      const frameRef = signalFrameMap.get(sig.name);

      ctx.addSymbol(
        sig.name,
        "LinSignal",
        frameRef?.frameIdSym ?? rootId,
        sig.startOffset,
        sig.endOffset,
        {
          bitSize: sig.bitSize,
          publisher: sig.publisher,
          ...(sig.subscribers.length > 0 ? { subscribers: sig.subscribers } : {}),
          ...(frameRef ? { frame: frameRef.frameName, bitOffset: frameRef.bitOffset } : {}),
          ...(rangeMin !== undefined ? { rangeMin } : {}),
          ...(rangeMax !== undefined ? { rangeMax } : {}),
          rawMin,
          rawMax,
          isSigned,
          ...(unit ? { unit } : {}),
          ...(encName ? { encoding: encName } : {}),
          requiresCorrespondence: true,
          linkTargets: [sig.name],
          role: "bus_signal",
        },
        {
          ruleName: "LinSignal",
          namePath: frameRef ? `${networkName}.${frameRef.frameName}.${sig.name}` : `${networkName}.${sig.name}`,
          nameStartOffset: sig.nameStartOffset,
          nameEndOffset: sig.nameEndOffset,
        },
      );
    }

    ctx.setParsedModel(doc);
  } catch {
    // Ignore parse failures during background workspace indexing
  }
}
