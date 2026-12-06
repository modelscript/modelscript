// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom recursive-descent parser for Cadence LEF / DEF
 * (Library Exchange Format & Design Exchange Format).
 */

import { LefDefErrorCode } from "../errors.js";
import type {
  LefDefComponent,
  LefDefDesignPin,
  LefDefFormatKind,
  LefDefLayer,
  LefDefMacro,
  LefDefMacroPin,
  LefDefNet,
  LefDefNetConnection,
  LefDefObs,
  LefDefParseDiagnostic,
  LefDefPoint,
  LefDefPort,
  LefDefProgram,
  LefDefRect,
  LefDefSite,
  LefDefSpan,
  LefDefVia,
  LefDefViaLayerRect,
} from "../types.js";

interface Token {
  text: string;
  upper: string;
  kind: "word" | "number" | "string" | "punct";
  span: LefDefSpan;
}

const DEFAULT_SPAN: LefDefSpan = { startOffset: 0, endOffset: 0, line: 1, col: 1 };

function isWordStart(ch: string): boolean {
  return /[A-Za-z_\\/.$<>[\]]/.test(ch);
}

function isWordCont(ch: string): boolean {
  return /[A-Za-z0-9_\\/.$<>[\]:-]/.test(ch);
}

function tokenizeLefDef(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const n = text.length;

  const advance = (count: number = 1): void => {
    for (let k = 0; k < count && i < n; k++) {
      const c = text[i];
      i++;
      if (c === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
    }
  };

  while (i < n) {
    const ch = text[i] ?? "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance(1);
      continue;
    }

    // Line comment starting with '#'
    if (ch === "#") {
      while (i < n && text[i] !== "\n") {
        advance(1);
      }
      continue;
    }

    const startOffset = i;
    const startLine = line;
    const startCol = col;

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      advance(1);
      let raw = "";
      while (i < n && text[i] !== quote && text[i] !== "\n") {
        raw += text[i] ?? "";
        advance(1);
      }
      if (i < n && text[i] === quote) {
        advance(1);
      }
      tokens.push({
        text: raw,
        upper: raw.toUpperCase(),
        kind: "string",
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Punctuation: ';', '(', ')', or standalone '+' / '-'
    if (ch === ";" || ch === "(" || ch === ")") {
      advance(1);
      tokens.push({
        text: ch,
        upper: ch,
        kind: "punct",
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    if ((ch === "-" || ch === "+") && !/[0-9.]/.test(text[i + 1] ?? "")) {
      advance(1);
      tokens.push({
        text: ch,
        upper: ch,
        kind: "punct",
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Number literal (including signed numbers)
    if (/[0-9]/.test(ch) || ((ch === "-" || ch === "+" || ch === ".") && /[0-9]/.test(text[i + 1] ?? ""))) {
      let numStr = "";
      if (ch === "-" || ch === "+") {
        numStr += ch;
        advance(1);
      }
      while (i < n && /[0-9.]/.test(text[i] ?? "")) {
        numStr += text[i] ?? "";
        advance(1);
      }
      if (i < n && (text[i] === "e" || text[i] === "E")) {
        numStr += text[i] ?? "";
        advance(1);
        if (i < n && (text[i] === "+" || text[i] === "-")) {
          numStr += text[i] ?? "";
          advance(1);
        }
        while (i < n && /[0-9]/.test(text[i] ?? "")) {
          numStr += text[i] ?? "";
          advance(1);
        }
      }
      tokens.push({
        text: numStr,
        upper: numStr.toUpperCase(),
        kind: "number",
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Identifier / keyword
    if (isWordStart(ch)) {
      let word = "";
      while (i < n && isWordCont(text[i] ?? "")) {
        word += text[i] ?? "";
        advance(1);
      }
      tokens.push({
        text: word,
        upper: word.toUpperCase(),
        kind: "word",
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Any other single character
    advance(1);
    tokens.push({
      text: ch,
      upper: ch.toUpperCase(),
      kind: "punct",
      span: { startOffset, endOffset: i, line: startLine, col: startCol },
    });
  }

  return tokens;
}

class TokenCursor {
  private pos = 0;
  public readonly tokens: Token[];
  public readonly diagnostics: LefDefParseDiagnostic[];

  constructor(tokens: Token[], diagnostics: LefDefParseDiagnostic[]) {
    this.tokens = tokens;
    this.diagnostics = diagnostics;
  }

  eof(): boolean {
    return this.pos >= this.tokens.length;
  }

  peek(offset: number = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  next(): Token | undefined {
    const tok = this.tokens[this.pos];
    if (tok !== undefined) {
      this.pos++;
    }
    return tok;
  }

  lastSpan(): LefDefSpan {
    const last = this.tokens[this.tokens.length - 1];
    return last ? last.span : DEFAULT_SPAN;
  }

  expectSemicolon(context: string): void {
    const tok = this.peek();
    if (tok?.text === ";") {
      this.next();
      return;
    }
    this.diagnostics.push({
      code: LefDefErrorCode.SYNTAX_ERROR.code,
      id: LefDefErrorCode.SYNTAX_ERROR.id,
      rule: LefDefErrorCode.SYNTAX_ERROR.rule,
      severity: LefDefErrorCode.SYNTAX_ERROR.severity,
      message: LefDefErrorCode.SYNTAX_ERROR.message(`expected ';' after ${context}`),
      span: tok?.span ?? this.lastSpan(),
    });
  }

  skipToSemicolon(): void {
    while (!this.eof()) {
      const tok = this.next();
      if (tok?.text === ";") return;
    }
  }

  readNumber(): number | undefined {
    const tok = this.peek();
    if (!tok) return undefined;
    const val = Number(tok.text);
    if (Number.isFinite(val)) {
      this.next();
      return val;
    }
    return undefined;
  }

  readPoint(): LefDefPoint | undefined {
    if (this.peek()?.text !== "(") return undefined;
    this.next();
    const x = this.readNumber();
    const y = this.readNumber();
    if (this.peek()?.text === ")") {
      this.next();
    } else {
      this.diagnostics.push({
        code: LefDefErrorCode.SYNTAX_ERROR.code,
        id: LefDefErrorCode.SYNTAX_ERROR.id,
        rule: LefDefErrorCode.SYNTAX_ERROR.rule,
        severity: LefDefErrorCode.SYNTAX_ERROR.severity,
        message: LefDefErrorCode.SYNTAX_ERROR.message("expected ')' closing coordinate pair"),
        span: this.peek()?.span ?? this.lastSpan(),
      });
    }
    if (x === undefined || y === undefined) return undefined;
    return { x, y };
  }

  readRect(): LefDefRect | undefined {
    const x1 = this.readNumber();
    const y1 = this.readNumber();
    const x2 = this.readNumber();
    const y2 = this.readNumber();
    if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
      return undefined;
    }
    return { x1, y1, x2, y2 };
  }
}

function parsePortBlock(cursor: TokenCursor, inObs: boolean): LefDefPort[] {
  const ports: LefDefPort[] = [];
  let current: LefDefPort | undefined;

  const ensurePort = (span: LefDefSpan): LefDefPort => {
    if (!current) {
      current = { rects: [], span };
      ports.push(current);
    }
    return current;
  };

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      break;
    }
    if (!inObs && tok.upper === "PORT") {
      const pTok = cursor.next();
      current = { rects: [], span: pTok?.span ?? tok.span };
      ports.push(current);
      continue;
    }
    if (tok.upper === "LAYER") {
      const lTok = cursor.next()!;
      const nameTok = cursor.next();
      const port = ensurePort(lTok.span);
      if (nameTok && nameTok.text !== ";") {
        port.layer = nameTok.text;
      }
      cursor.skipToSemicolon();
      continue;
    }
    if (tok.upper === "RECT") {
      const rTok = cursor.next()!;
      const rect = cursor.readRect();
      if (rect) {
        ensurePort(rTok.span).rects.push(rect);
      }
      cursor.skipToSemicolon();
      continue;
    }
    cursor.next();
    if (tok.text !== ";") {
      cursor.skipToSemicolon();
    }
  }

  return ports;
}

function parseLayerBlock(cursor: TokenCursor, startTok: Token): LefDefLayer {
  const nameTok = cursor.next();
  const name = nameTok ? nameTok.text : "<unnamed>";
  const layer: LefDefLayer = {
    name,
    hasEnd: false,
    span: startTok.span,
  };

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      const endTok = cursor.next()!;
      const endNameTok = cursor.peek();
      if (endNameTok && endNameTok.kind === "word") {
        cursor.next();
        layer.hasEnd = true;
        layer.endSpan = endNameTok.span;
        if (endNameTok.text !== name) {
          cursor.diagnostics.push({
            code: LefDefErrorCode.MISMATCHED_END.code,
            id: LefDefErrorCode.MISMATCHED_END.id,
            rule: LefDefErrorCode.MISMATCHED_END.rule,
            severity: LefDefErrorCode.MISMATCHED_END.severity,
            message: LefDefErrorCode.MISMATCHED_END.message(name, endNameTok.text),
            span: endNameTok.span,
          });
        }
      } else {
        layer.endSpan = endTok.span;
      }
      break;
    }

    cursor.next();
    switch (tok.upper) {
      case "TYPE": {
        const val = cursor.next();
        if (val && val.text !== ";") layer.type = val.upper;
        cursor.skipToSemicolon();
        break;
      }
      case "DIRECTION": {
        const val = cursor.next();
        if (val && val.text !== ";") layer.direction = val.upper;
        cursor.skipToSemicolon();
        break;
      }
      case "WIDTH": {
        const val = cursor.readNumber();
        if (val !== undefined) layer.width = val;
        cursor.skipToSemicolon();
        break;
      }
      case "PITCH": {
        const val = cursor.readNumber();
        if (val !== undefined) layer.pitch = val;
        cursor.skipToSemicolon();
        break;
      }
      case "SPACING": {
        const val = cursor.readNumber();
        if (val !== undefined) layer.spacing = val;
        cursor.skipToSemicolon();
        break;
      }
      case "OFFSET": {
        const val = cursor.readNumber();
        if (val !== undefined) layer.offset = val;
        cursor.skipToSemicolon();
        break;
      }
      case "RESISTANCE": {
        if (cursor.peek()?.upper === "RPERSQ") cursor.next();
        const val = cursor.readNumber();
        if (val !== undefined) layer.resistancePerSq = val;
        cursor.skipToSemicolon();
        break;
      }
      case "CAPACITANCE": {
        if (cursor.peek()?.upper === "CPERSQDIST") cursor.next();
        const val = cursor.readNumber();
        if (val !== undefined) layer.capacitancePerSqDist = val;
        cursor.skipToSemicolon();
        break;
      }
      default: {
        if (tok.text !== ";") cursor.skipToSemicolon();
        break;
      }
    }
  }

  if (!layer.hasEnd) {
    cursor.diagnostics.push({
      code: LefDefErrorCode.UNCLOSED_BLOCK.code,
      id: LefDefErrorCode.UNCLOSED_BLOCK.id,
      rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
      severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
      message: LefDefErrorCode.UNCLOSED_BLOCK.message("LAYER", name),
      span: layer.span,
    });
  }

  return layer;
}

function parseViaBlock(cursor: TokenCursor, startTok: Token): LefDefVia {
  const nameTok = cursor.next();
  const name = nameTok ? nameTok.text : "<unnamed>";
  let isDefault = false;
  if (cursor.peek()?.upper === "DEFAULT") {
    cursor.next();
    isDefault = true;
  }

  const via: LefDefVia = {
    name,
    isDefault,
    layers: [],
    hasEnd: false,
    span: startTok.span,
  };
  let currentLayer: LefDefViaLayerRect | undefined;

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      cursor.next();
      const endName = cursor.peek();
      if (endName && endName.kind === "word") {
        cursor.next();
        via.hasEnd = true;
        via.endSpan = endName.span;
        if (endName.text !== name) {
          cursor.diagnostics.push({
            code: LefDefErrorCode.MISMATCHED_END.code,
            id: LefDefErrorCode.MISMATCHED_END.id,
            rule: LefDefErrorCode.MISMATCHED_END.rule,
            severity: LefDefErrorCode.MISMATCHED_END.severity,
            message: LefDefErrorCode.MISMATCHED_END.message(name, endName.text),
            span: endName.span,
          });
        }
      }
      break;
    }

    cursor.next();
    if (tok.upper === "LAYER") {
      const lName = cursor.next();
      currentLayer = {
        layer: lName ? lName.text : "<unnamed>",
        rects: [],
        span: tok.span,
      };
      via.layers.push(currentLayer);
      cursor.skipToSemicolon();
    } else if (tok.upper === "RECT") {
      const rect = cursor.readRect();
      if (rect && currentLayer) {
        currentLayer.rects.push(rect);
      }
      cursor.skipToSemicolon();
    } else if (tok.text !== ";") {
      cursor.skipToSemicolon();
    }
  }

  if (!via.hasEnd) {
    cursor.diagnostics.push({
      code: LefDefErrorCode.UNCLOSED_BLOCK.code,
      id: LefDefErrorCode.UNCLOSED_BLOCK.id,
      rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
      severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
      message: LefDefErrorCode.UNCLOSED_BLOCK.message("VIA", name),
      span: via.span,
    });
  }

  return via;
}

function parseSiteBlock(cursor: TokenCursor, startTok: Token): LefDefSite {
  const nameTok = cursor.next();
  const name = nameTok ? nameTok.text : "<unnamed>";
  const site: LefDefSite = {
    name,
    hasEnd: false,
    span: startTok.span,
  };

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      cursor.next();
      const endName = cursor.peek();
      if (endName && endName.kind === "word") {
        cursor.next();
        site.hasEnd = true;
        site.endSpan = endName.span;
        if (endName.text !== name) {
          cursor.diagnostics.push({
            code: LefDefErrorCode.MISMATCHED_END.code,
            id: LefDefErrorCode.MISMATCHED_END.id,
            rule: LefDefErrorCode.MISMATCHED_END.rule,
            severity: LefDefErrorCode.MISMATCHED_END.severity,
            message: LefDefErrorCode.MISMATCHED_END.message(name, endName.text),
            span: endName.span,
          });
        }
      }
      break;
    }

    cursor.next();
    if (tok.upper === "CLASS") {
      const cls = cursor.next();
      if (cls && cls.text !== ";") site.className = cls.upper;
      cursor.skipToSemicolon();
    } else if (tok.upper === "SYMMETRY") {
      const sym: string[] = [];
      while (!cursor.eof() && cursor.peek()?.text !== ";") {
        const s = cursor.next();
        if (s) sym.push(s.upper);
      }
      if (cursor.peek()?.text === ";") cursor.next();
      site.symmetry = sym;
    } else if (tok.upper === "SIZE") {
      const width = cursor.readNumber();
      if (cursor.peek()?.upper === "BY") cursor.next();
      const height = cursor.readNumber();
      if (width !== undefined && height !== undefined) {
        site.size = { width, height };
      }
      cursor.skipToSemicolon();
    } else if (tok.text !== ";") {
      cursor.skipToSemicolon();
    }
  }

  if (!site.hasEnd) {
    cursor.diagnostics.push({
      code: LefDefErrorCode.UNCLOSED_BLOCK.code,
      id: LefDefErrorCode.UNCLOSED_BLOCK.id,
      rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
      severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
      message: LefDefErrorCode.UNCLOSED_BLOCK.message("SITE", name),
      span: site.span,
    });
  }

  return site;
}

function parseMacroPin(cursor: TokenCursor, startTok: Token): LefDefMacroPin {
  const nameTok = cursor.next();
  const name = nameTok ? nameTok.text : "<unnamed>";
  const pin: LefDefMacroPin = {
    name,
    ports: [],
    hasEnd: false,
    span: startTok.span,
  };

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      cursor.next();
      const endName = cursor.peek();
      if (endName && endName.kind === "word") {
        cursor.next();
        pin.hasEnd = true;
        pin.endSpan = endName.span;
        if (endName.text !== name) {
          cursor.diagnostics.push({
            code: LefDefErrorCode.MISMATCHED_END.code,
            id: LefDefErrorCode.MISMATCHED_END.id,
            rule: LefDefErrorCode.MISMATCHED_END.rule,
            severity: LefDefErrorCode.MISMATCHED_END.severity,
            message: LefDefErrorCode.MISMATCHED_END.message(name, endName.text),
            span: endName.span,
          });
        }
      }
      break;
    }

    if (tok.upper === "PORT") {
      cursor.next();
      const portList = parsePortBlock(cursor, false);
      pin.ports.push(...portList);
      if (cursor.peek()?.upper === "END") {
        cursor.next();
      }
      continue;
    }

    cursor.next();
    switch (tok.upper) {
      case "DIRECTION": {
        const val = cursor.next();
        if (val && val.text !== ";") pin.direction = val.upper;
        cursor.skipToSemicolon();
        break;
      }
      case "USE": {
        const val = cursor.next();
        if (val && val.text !== ";") pin.use = val.upper;
        cursor.skipToSemicolon();
        break;
      }
      case "SHAPE": {
        const val = cursor.next();
        if (val && val.text !== ";") pin.shape = val.upper;
        cursor.skipToSemicolon();
        break;
      }
      default: {
        if (tok.text !== ";") cursor.skipToSemicolon();
        break;
      }
    }
  }

  if (!pin.hasEnd) {
    cursor.diagnostics.push({
      code: LefDefErrorCode.UNCLOSED_BLOCK.code,
      id: LefDefErrorCode.UNCLOSED_BLOCK.id,
      rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
      severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
      message: LefDefErrorCode.UNCLOSED_BLOCK.message("PIN", name),
      span: pin.span,
    });
  }

  return pin;
}

function parseMacroBlock(cursor: TokenCursor, startTok: Token): LefDefMacro {
  const nameTok = cursor.next();
  const name = nameTok ? nameTok.text : "<unnamed>";
  const macro: LefDefMacro = {
    name,
    pins: [],
    obs: [],
    hasEnd: false,
    span: startTok.span,
  };

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      cursor.next();
      const endName = cursor.peek();
      if (endName && endName.kind === "word") {
        cursor.next();
        macro.hasEnd = true;
        macro.endSpan = endName.span;
        if (endName.text !== name) {
          cursor.diagnostics.push({
            code: LefDefErrorCode.MISMATCHED_END.code,
            id: LefDefErrorCode.MISMATCHED_END.id,
            rule: LefDefErrorCode.MISMATCHED_END.rule,
            severity: LefDefErrorCode.MISMATCHED_END.severity,
            message: LefDefErrorCode.MISMATCHED_END.message(name, endName.text),
            span: endName.span,
          });
        }
      }
      break;
    }

    cursor.next();
    switch (tok.upper) {
      case "CLASS": {
        const cls = cursor.next();
        if (cls && cls.text !== ";") macro.className = cls.upper;
        cursor.skipToSemicolon();
        break;
      }
      case "ORIGIN": {
        const x = cursor.readNumber();
        const y = cursor.readNumber();
        if (x !== undefined && y !== undefined) {
          macro.origin = { x, y };
        }
        cursor.skipToSemicolon();
        break;
      }
      case "SIZE": {
        const width = cursor.readNumber();
        if (cursor.peek()?.upper === "BY") cursor.next();
        const height = cursor.readNumber();
        if (width !== undefined && height !== undefined) {
          macro.size = { width, height };
        }
        cursor.skipToSemicolon();
        break;
      }
      case "SYMMETRY": {
        const sym: string[] = [];
        while (!cursor.eof() && cursor.peek()?.text !== ";") {
          const s = cursor.next();
          if (s) sym.push(s.upper);
        }
        if (cursor.peek()?.text === ";") cursor.next();
        macro.symmetry = sym;
        break;
      }
      case "SITE": {
        const siteTok = cursor.next();
        if (siteTok && siteTok.text !== ";") macro.site = siteTok.text;
        cursor.skipToSemicolon();
        break;
      }
      case "PIN": {
        macro.pins.push(parseMacroPin(cursor, tok));
        break;
      }
      case "OBS": {
        const ports = parsePortBlock(cursor, true);
        let hasEnd = false;
        let endSpan: LefDefSpan | undefined;
        if (cursor.peek()?.upper === "END") {
          const endTok = cursor.next()!;
          hasEnd = true;
          endSpan = endTok.span;
        } else {
          cursor.diagnostics.push({
            code: LefDefErrorCode.UNCLOSED_BLOCK.code,
            id: LefDefErrorCode.UNCLOSED_BLOCK.id,
            rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
            severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
            message: LefDefErrorCode.UNCLOSED_BLOCK.message("OBS", name),
            span: tok.span,
          });
        }
        const obs: LefDefObs = {
          ports,
          hasEnd,
          span: tok.span,
          ...(endSpan !== undefined ? { endSpan } : {}),
        };
        macro.obs.push(obs);
        break;
      }
      default: {
        if (tok.text !== ";") cursor.skipToSemicolon();
        break;
      }
    }
  }

  if (!macro.hasEnd) {
    cursor.diagnostics.push({
      code: LefDefErrorCode.UNCLOSED_BLOCK.code,
      id: LefDefErrorCode.UNCLOSED_BLOCK.id,
      rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
      severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
      message: LefDefErrorCode.UNCLOSED_BLOCK.message("MACRO", name),
      span: macro.span,
    });
  }

  return macro;
}

function parseComponentsSection(cursor: TokenCursor, program: LefDefProgram, startTok: Token): void {
  program.componentsSpan = startTok.span;
  const count = cursor.readNumber();
  if (count !== undefined) {
    program.componentsDeclaredCount = count;
  }
  cursor.expectSemicolon("COMPONENTS count");

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      cursor.next();
      if (cursor.peek()?.upper === "COMPONENTS") {
        cursor.next();
        program.componentsHasEnd = true;
      } else {
        const actual = cursor.peek()?.text ?? "<EOF>";
        cursor.diagnostics.push({
          code: LefDefErrorCode.MISMATCHED_END.code,
          id: LefDefErrorCode.MISMATCHED_END.id,
          rule: LefDefErrorCode.MISMATCHED_END.rule,
          severity: LefDefErrorCode.MISMATCHED_END.severity,
          message: LefDefErrorCode.MISMATCHED_END.message("COMPONENTS", actual),
          span: cursor.peek()?.span ?? tok.span,
        });
      }
      return;
    }

    if (tok.text === "-") {
      const dashTok = cursor.next()!;
      const instTok = cursor.next();
      const macroTok = cursor.next();
      const comp: LefDefComponent = {
        instanceName: instTok ? instTok.text : "<unnamed>",
        macroName: macroTok ? macroTok.text : "<unknown>",
        span: dashTok.span,
      };
      while (!cursor.eof() && cursor.peek()?.text !== ";") {
        const mod = cursor.next();
        if (!mod) break;
        if (mod.text === "+") {
          const prop = cursor.next();
          if (!prop) break;
          if (prop.upper === "PLACED" || prop.upper === "FIXED" || prop.upper === "COVER") {
            comp.placementStatus = prop.upper;
            const pt = cursor.readPoint();
            if (pt) comp.location = pt;
            const orient = cursor.peek();
            if (orient && orient.kind === "word" && orient.text !== ";") {
              comp.orientation = cursor.next()!.upper;
            }
          } else if (prop.upper === "UNPLACED") {
            comp.placementStatus = "UNPLACED";
          }
        }
      }
      cursor.expectSemicolon(`component '${comp.instanceName}'`);
      program.components.push(comp);
      continue;
    }

    cursor.next();
  }

  cursor.diagnostics.push({
    code: LefDefErrorCode.UNCLOSED_BLOCK.code,
    id: LefDefErrorCode.UNCLOSED_BLOCK.id,
    rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
    severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
    message: LefDefErrorCode.UNCLOSED_BLOCK.message("COMPONENTS", "COMPONENTS"),
    span: startTok.span,
  });
}

function parsePinsSection(cursor: TokenCursor, program: LefDefProgram, startTok: Token): void {
  program.pinsSpan = startTok.span;
  const count = cursor.readNumber();
  if (count !== undefined) {
    program.pinsDeclaredCount = count;
  }
  cursor.expectSemicolon("PINS count");

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      cursor.next();
      if (cursor.peek()?.upper === "PINS") {
        cursor.next();
        program.pinsHasEnd = true;
      } else {
        const actual = cursor.peek()?.text ?? "<EOF>";
        cursor.diagnostics.push({
          code: LefDefErrorCode.MISMATCHED_END.code,
          id: LefDefErrorCode.MISMATCHED_END.id,
          rule: LefDefErrorCode.MISMATCHED_END.rule,
          severity: LefDefErrorCode.MISMATCHED_END.severity,
          message: LefDefErrorCode.MISMATCHED_END.message("PINS", actual),
          span: cursor.peek()?.span ?? tok.span,
        });
      }
      return;
    }

    if (tok.text === "-") {
      const dashTok = cursor.next()!;
      const nameTok = cursor.next();
      const pin: LefDefDesignPin = {
        name: nameTok ? nameTok.text : "<unnamed>",
        span: dashTok.span,
      };
      while (!cursor.eof() && cursor.peek()?.text !== ";") {
        const mod = cursor.next();
        if (!mod) break;
        if (mod.text === "+") {
          const prop = cursor.next();
          if (!prop) break;
          if (prop.upper === "NET") {
            const netTok = cursor.next();
            if (netTok) pin.netName = netTok.text;
          } else if (prop.upper === "DIRECTION") {
            const dirTok = cursor.next();
            if (dirTok) pin.direction = dirTok.upper;
          } else if (prop.upper === "USE") {
            const useTok = cursor.next();
            if (useTok) pin.use = useTok.upper;
          } else if (prop.upper === "LAYER") {
            const layerTok = cursor.next();
            if (layerTok) pin.layer = layerTok.text;
            cursor.readPoint();
            cursor.readPoint();
          } else if (prop.upper === "PLACED" || prop.upper === "FIXED" || prop.upper === "COVER") {
            pin.placementStatus = prop.upper;
            const pt = cursor.readPoint();
            if (pt) pin.location = pt;
            const orient = cursor.peek();
            if (orient && orient.kind === "word" && orient.text !== ";") {
              pin.orientation = cursor.next()!.upper;
            }
          }
        }
      }
      cursor.expectSemicolon(`pin '${pin.name}'`);
      program.designPins.push(pin);
      continue;
    }

    cursor.next();
  }

  cursor.diagnostics.push({
    code: LefDefErrorCode.UNCLOSED_BLOCK.code,
    id: LefDefErrorCode.UNCLOSED_BLOCK.id,
    rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
    severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
    message: LefDefErrorCode.UNCLOSED_BLOCK.message("PINS", "PINS"),
    span: startTok.span,
  });
}

function parseNetsSection(cursor: TokenCursor, program: LefDefProgram, startTok: Token): void {
  program.netsSpan = startTok.span;
  const count = cursor.readNumber();
  if (count !== undefined) {
    program.netsDeclaredCount = count;
  }
  cursor.expectSemicolon("NETS count");

  while (!cursor.eof()) {
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.upper === "END") {
      cursor.next();
      if (cursor.peek()?.upper === "NETS") {
        cursor.next();
        program.netsHasEnd = true;
      } else {
        const actual = cursor.peek()?.text ?? "<EOF>";
        cursor.diagnostics.push({
          code: LefDefErrorCode.MISMATCHED_END.code,
          id: LefDefErrorCode.MISMATCHED_END.id,
          rule: LefDefErrorCode.MISMATCHED_END.rule,
          severity: LefDefErrorCode.MISMATCHED_END.severity,
          message: LefDefErrorCode.MISMATCHED_END.message("NETS", actual),
          span: cursor.peek()?.span ?? tok.span,
        });
      }
      return;
    }

    if (tok.text === "-") {
      const dashTok = cursor.next()!;
      const nameTok = cursor.next();
      const connections: LefDefNetConnection[] = [];
      const net: LefDefNet = {
        name: nameTok ? nameTok.text : "<unnamed>",
        connections,
        span: dashTok.span,
      };
      while (!cursor.eof() && cursor.peek()?.text !== ";") {
        const cur = cursor.peek();
        if (!cur) break;
        if (cur.text === "(") {
          const openTok = cursor.next()!;
          const instTok = cursor.next();
          const pinTok = cursor.next();
          if (cursor.peek()?.text === ")") {
            cursor.next();
          }
          if (instTok && pinTok) {
            connections.push({
              instanceName: instTok.text,
              pinName: pinTok.text,
              span: openTok.span,
            });
          }
          continue;
        }
        if (cur.text === "+") {
          cursor.next();
          const prop = cursor.next();
          if (prop?.upper === "USE") {
            const useTok = cursor.next();
            if (useTok) net.use = useTok.upper;
          }
          continue;
        }
        cursor.next();
      }
      cursor.expectSemicolon(`net '${net.name}'`);
      program.nets.push(net);
      continue;
    }

    cursor.next();
  }

  cursor.diagnostics.push({
    code: LefDefErrorCode.UNCLOSED_BLOCK.code,
    id: LefDefErrorCode.UNCLOSED_BLOCK.id,
    rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
    severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
    message: LefDefErrorCode.UNCLOSED_BLOCK.message("NETS", "NETS"),
    span: startTok.span,
  });
}

/**
 * Parses Cadence LEF (`.lef`) or DEF (`.def`) source text into a structured {@link LefDefProgram}.
 */
export function parseLefDef(text: string, uri: string = "untitled"): LefDefProgram {
  const lowerUri = uri.toLowerCase();
  const initialFormat: LefDefFormatKind = lowerUri.endsWith(".def")
    ? "def"
    : lowerUri.endsWith(".lef")
      ? "lef"
      : "unknown";

  const diagnostics: LefDefParseDiagnostic[] = [];
  const tokens = tokenizeLefDef(text);
  const cursor = new TokenCursor(tokens, diagnostics);

  const program: LefDefProgram = {
    uri,
    format: initialFormat,
    layers: [],
    vias: [],
    sites: [],
    macros: [],
    componentsHasEnd: false,
    components: [],
    pinsHasEnd: false,
    designPins: [],
    netsHasEnd: false,
    nets: [],
    hasEndLibrary: false,
    hasEndDesign: false,
    parseDiagnostics: diagnostics,
  };

  let sawLefConstruct = false;
  let sawDefConstruct = false;

  while (!cursor.eof()) {
    const tok = cursor.next();
    if (!tok) break;

    switch (tok.upper) {
      case "VERSION": {
        const verTok = cursor.next();
        if (verTok && verTok.text !== ";") {
          program.version = verTok.text;
          program.versionSpan = tok.span;
          cursor.expectSemicolon("VERSION");
        } else {
          diagnostics.push({
            code: LefDefErrorCode.SYNTAX_ERROR.code,
            id: LefDefErrorCode.SYNTAX_ERROR.id,
            rule: LefDefErrorCode.SYNTAX_ERROR.rule,
            severity: LefDefErrorCode.SYNTAX_ERROR.severity,
            message: LefDefErrorCode.SYNTAX_ERROR.message("missing version number after VERSION"),
            span: tok.span,
          });
        }
        break;
      }

      case "DESIGN": {
        sawDefConstruct = true;
        const nameTok = cursor.next();
        if (nameTok && nameTok.text !== ";") {
          program.designName = nameTok.text;
          program.designSpan = tok.span;
          cursor.expectSemicolon("DESIGN");
        } else {
          diagnostics.push({
            code: LefDefErrorCode.SYNTAX_ERROR.code,
            id: LefDefErrorCode.SYNTAX_ERROR.id,
            rule: LefDefErrorCode.SYNTAX_ERROR.rule,
            severity: LefDefErrorCode.SYNTAX_ERROR.severity,
            message: LefDefErrorCode.SYNTAX_ERROR.message("missing design identifier after DESIGN"),
            span: tok.span,
          });
        }
        break;
      }

      case "UNITS": {
        if (cursor.peek()?.upper === "DISTANCE") {
          sawDefConstruct = true;
          cursor.next();
          if (cursor.peek()?.upper === "MICRONS") cursor.next();
          const val = cursor.readNumber();
          program.units = {
            ...(val !== undefined ? { distanceMicrons: val } : {}),
            span: tok.span,
          };
          cursor.expectSemicolon("UNITS DISTANCE MICRONS");
        } else {
          sawLefConstruct = true;
          let dbMicrons: number | undefined;
          let closed = false;
          while (!cursor.eof()) {
            const sub = cursor.peek();
            if (!sub) break;
            if (sub.upper === "END") {
              cursor.next();
              if (cursor.peek()?.upper === "UNITS") {
                cursor.next();
                closed = true;
              }
              break;
            }
            cursor.next();
            if (sub.upper === "DATABASE") {
              if (cursor.peek()?.upper === "MICRONS") cursor.next();
              const val = cursor.readNumber();
              if (val !== undefined) dbMicrons = val;
              cursor.skipToSemicolon();
            } else if (sub.text !== ";") {
              cursor.skipToSemicolon();
            }
          }
          if (!closed) {
            diagnostics.push({
              code: LefDefErrorCode.UNCLOSED_BLOCK.code,
              id: LefDefErrorCode.UNCLOSED_BLOCK.id,
              rule: LefDefErrorCode.UNCLOSED_BLOCK.rule,
              severity: LefDefErrorCode.UNCLOSED_BLOCK.severity,
              message: LefDefErrorCode.UNCLOSED_BLOCK.message("UNITS", "UNITS"),
              span: tok.span,
            });
          }
          program.units = {
            ...(dbMicrons !== undefined ? { databaseMicrons: dbMicrons } : {}),
            span: tok.span,
          };
        }
        break;
      }

      case "DIEAREA": {
        sawDefConstruct = true;
        const pts: LefDefPoint[] = [];
        while (!cursor.eof() && cursor.peek()?.text !== ";") {
          const pt = cursor.readPoint();
          if (pt) {
            pts.push(pt);
          } else {
            break;
          }
        }
        cursor.expectSemicolon("DIEAREA");
        program.dieArea = pts;
        program.dieAreaSpan = tok.span;
        break;
      }

      case "LAYER": {
        sawLefConstruct = true;
        program.layers.push(parseLayerBlock(cursor, tok));
        break;
      }

      case "VIA": {
        sawLefConstruct = true;
        program.vias.push(parseViaBlock(cursor, tok));
        break;
      }

      case "SITE": {
        sawLefConstruct = true;
        program.sites.push(parseSiteBlock(cursor, tok));
        break;
      }

      case "MACRO": {
        sawLefConstruct = true;
        program.macros.push(parseMacroBlock(cursor, tok));
        break;
      }

      case "COMPONENTS": {
        sawDefConstruct = true;
        parseComponentsSection(cursor, program, tok);
        break;
      }

      case "PINS": {
        sawDefConstruct = true;
        parsePinsSection(cursor, program, tok);
        break;
      }

      case "NETS": {
        sawDefConstruct = true;
        parseNetsSection(cursor, program, tok);
        break;
      }

      case "END": {
        const nextTok = cursor.next();
        if (nextTok?.upper === "LIBRARY") {
          sawLefConstruct = true;
          program.hasEndLibrary = true;
        } else if (nextTok?.upper === "DESIGN") {
          sawDefConstruct = true;
          program.hasEndDesign = true;
        } else {
          diagnostics.push({
            code: LefDefErrorCode.SYNTAX_ERROR.code,
            id: LefDefErrorCode.SYNTAX_ERROR.id,
            rule: LefDefErrorCode.SYNTAX_ERROR.rule,
            severity: LefDefErrorCode.SYNTAX_ERROR.severity,
            message: LefDefErrorCode.SYNTAX_ERROR.message(`unexpected 'END ${nextTok?.text ?? "<EOF>"}' at top level`),
            span: tok.span,
          });
        }
        break;
      }

      case "BUSBITCHARS":
      case "DIVIDERCHAR":
      case "NAMESCASESENSITIVE":
      case "USEMINSPACING":
      case "CLEARANCEMEASURE":
      case "MANUFACTURINGGRID":
      case "TECHNOLOGY": {
        cursor.skipToSemicolon();
        break;
      }

      default: {
        if (tok.text !== ";") {
          cursor.skipToSemicolon();
        }
        break;
      }
    }
  }

  if (program.format === "unknown") {
    if (sawDefConstruct && !sawLefConstruct) {
      program.format = "def";
    } else if (sawLefConstruct) {
      program.format = "lef";
    } else if (sawDefConstruct) {
      program.format = "def";
    }
  }

  return program;
}
