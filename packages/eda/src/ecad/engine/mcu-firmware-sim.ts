// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * In-Browser MCU Firmware Simulator Wired to PCB Nets.
 *
 * Auto-discovers the primary MCU, LEDs, pushbuttons/switches, and optional
 * 128x64 OLED display from a `PCBLayout`'s `NetlistGraph` and `BomEntry`
 * metadata, then runs either a deterministic Arduino-subset sketch
 * interpreter or a custom JS step handler wired directly to PCB net states,
 * exporting IEEE 1364 VCD waveforms.
 */

import type { BomEntry, PCBLayout } from "../gerber.js";
import type { NetlistComponent } from "../netlist.js";

// ── Public Types ──

export interface VirtualLedState {
  refDes: string;
  net: string;
  color: string;
  on: boolean;
  brightness: number;
}

export interface VirtualButtonState {
  refDes: string;
  net: string;
  pressed: boolean;
  activeLow: boolean;
}

export interface VirtualOledState {
  refDes: string;
  width: number;
  height: number;
  pixels: Uint8Array;
  textLines: string[];
}

export interface NetTransition {
  timeUs: number;
  net: string;
  value: 0 | 1;
}

export interface FirmwareSimTickResult {
  tick: number;
  timeUs: number;
  leds: VirtualLedState[];
  buttons: VirtualButtonState[];
  serialOutput: string[];
  oled?: VirtualOledState | undefined;
  netStates: Record<string, 0 | 1>;
}

export type PinModeValue = "INPUT" | "INPUT_PULLUP" | "OUTPUT" | number;

export interface FirmwareRuntimeContext {
  tick: number;
  timeUs: number;
  pinMode: (pin: string | number, mode: PinModeValue) => void;
  digitalWrite: (pin: string | number, value: 0 | 1 | boolean) => void;
  digitalRead: (pin: string | number) => 0 | 1;
  analogWrite: (pin: string | number, value: number) => void;
  delay: (ms: number) => void;
  serialPrintln: (text?: string) => void;
  clearDisplay: () => void;
  drawPixel: (x: number, y: number, color: number | boolean) => void;
  displayPrint: (text: string) => void;
  setNetLogic: (net: string, value: 0 | 1) => void;
  getNetLogic: (net: string) => 0 | 1;
  leds: VirtualLedState[];
  buttons: VirtualButtonState[];
  oled?: VirtualOledState | undefined;
}

export interface McuFirmwareSimOptions {
  vccVolts?: number | undefined;
  tickPeriodUs?: number | undefined;
}

// ── Internal Peripheral Metadata ──

interface InternalLed {
  refDes: string;
  net: string;
  mcuNet: string;
  color: string;
  activeLow: boolean;
  on: boolean;
  brightness: number;
}

interface InternalButton {
  refDes: string;
  net: string;
  mcuNet: string;
  pressed: boolean;
  activeLow: boolean;
  hasExplicitVcc: boolean;
}

interface InternalOled {
  refDes: string;
  width: number;
  height: number;
  pixels: Uint8Array;
  textLines: string[];
  cursorX: number;
  cursorY: number;
  lineOpen: boolean;
}

// ── Netlist Discovery Helpers ──

const POWER_NET_RE = /^(\+?3\.?3v|\+?5v|\+?1v8|\+?2v5|\+?12v|vcc|vdd|vbus|vin|avcc|dvcc|vbat)$/i;
const GROUND_NET_RE = /^(gnd|vss|agnd|dgnd|pgnd|0v|com)$/i;
const MCU_KEYWORD_RE =
  /\b(MCU|ESP32|ESP8266|RP2040|RP2350|ATTINY\w*|ATMEGA\w*|STM32\w*|NRF52\w*|SAMD\w*|PIC\d+\w*|ARDUINO|TEENSY|AVR|CORTEX|MSP430|CH32\w*)\b/i;
const OLED_KEYWORD_RE = /\b(OLED|SSD1306|SH1106|DISPLAY)\b/i;
const OLED_SUBSTR_RE = /OLED|SSD1306|SH1106|DISPLAY/i;
const LED_SUBSTR_RE = /\bLED\b|LED/i;
const BUTTON_SUBSTR_RE = /SW|SWITCH|BUTTON|BTN|TACT/i;
const PASSIVE_REF_RE = /^(R|RN|RP|C|L|FB|F|D|LED|SW|BTN|J|P|CN|CON|H|MH|TP|FID|X|Y|XTAL)\d*$/i;
const RESISTOR_REF_RE = /^R\d+/i;

function isPowerNet(net: string): boolean {
  return POWER_NET_RE.test(net.trim());
}

function isGroundNet(net: string): boolean {
  return GROUND_NET_RE.test(net.trim());
}

function isRailNet(net: string): boolean {
  return isPowerNet(net) || isGroundNet(net);
}

function getComponentMeta(comp: NetlistComponent, bom?: BomEntry): string {
  return `${comp.name} ${bom?.value ?? ""} ${bom?.mpn ?? ""} ${bom?.footprint ?? ""} ${comp.placement?.footprint ?? ""}`;
}

function isOledComponent(comp: NetlistComponent, bom?: BomEntry): boolean {
  const meta = getComponentMeta(comp, bom);
  return (
    OLED_KEYWORD_RE.test(meta) ||
    OLED_SUBSTR_RE.test(comp.name) ||
    OLED_SUBSTR_RE.test(bom?.value ?? "") ||
    OLED_SUBSTR_RE.test(bom?.footprint ?? "")
  );
}

function isLedComponent(comp: NetlistComponent, bom?: BomEntry): boolean {
  if (/^(LED|D)\d*$/i.test(comp.name) || /^LED/i.test(comp.name) || /^D\d+/i.test(comp.name)) {
    return true;
  }
  const valueFp = `${bom?.value ?? ""} ${bom?.footprint ?? ""} ${comp.placement?.footprint ?? ""}`;
  return LED_SUBSTR_RE.test(valueFp);
}

function isButtonComponent(comp: NetlistComponent, bom?: BomEntry): boolean {
  if (/^(SW|BTN)\d*/i.test(comp.name) || /^S\d+/i.test(comp.name)) {
    return true;
  }
  const valueFp = `${bom?.value ?? ""} ${bom?.footprint ?? ""} ${comp.placement?.footprint ?? ""}`;
  return BUTTON_SUBSTR_RE.test(valueFp);
}

function inferLedColor(comp: NetlistComponent, bom?: BomEntry): string {
  const text = `${comp.name} ${bom?.value ?? ""} ${bom?.footprint ?? ""}`.toLowerCase();
  if (text.includes("green") || text.includes("grn")) return "green";
  if (text.includes("blue") || text.includes("blu")) return "blue";
  if (text.includes("yellow") || text.includes("ylw")) return "yellow";
  if (text.includes("amber")) return "amber";
  if (text.includes("orange")) return "orange";
  if (text.includes("white") || text.includes("wht")) return "white";
  if (text.includes("rgb")) return "rgb";
  return "red";
}

function scoreMcuCandidate(
  comp: NetlistComponent,
  bom: BomEntry | undefined,
  pinCount: number,
  oledRefDes: string | undefined,
): number {
  if (comp.name === oledRefDes) return -1;
  if (isLedComponent(comp, bom) || isButtonComponent(comp, bom)) return -1;
  if (
    PASSIVE_REF_RE.test(comp.name) &&
    !/^U\d*/i.test(comp.name) &&
    !/^IC\d*/i.test(comp.name) &&
    !/^MCU/i.test(comp.name)
  ) {
    return -1;
  }
  const meta = getComponentMeta(comp, bom);
  let score = pinCount;
  if (MCU_KEYWORD_RE.test(meta)) {
    score += 1000;
  }
  if (/^(U|IC|MCU)\d*/i.test(comp.name)) {
    score += 200;
  }
  // Penalize voltage regulators / logic buffers if another MCU exists
  if (/\b(LDO|REG|AMS1117|LM7805|7805|LM1117)\b/i.test(meta)) {
    score -= 150;
  }
  return score;
}

// ── 5x7 Compact Font for Virtual OLED text rendering ──

const MINI_FONT_5X7: Record<string, readonly number[]> = {
  " ": [0x00, 0x00, 0x00, 0x00, 0x00],
  "!": [0x00, 0x00, 0x5f, 0x00, 0x00],
  ".": [0x00, 0x60, 0x60, 0x00, 0x00],
  ",": [0x00, 0x50, 0x30, 0x00, 0x00],
  ":": [0x00, 0x36, 0x36, 0x00, 0x00],
  "-": [0x08, 0x08, 0x08, 0x08, 0x08],
  "+": [0x08, 0x08, 0x3e, 0x08, 0x08],
  "/": [0x20, 0x10, 0x08, 0x04, 0x02],
  "=": [0x14, 0x14, 0x14, 0x14, 0x14],
  "0": [0x3e, 0x51, 0x49, 0x45, 0x3e],
  "1": [0x00, 0x42, 0x7f, 0x40, 0x00],
  "2": [0x42, 0x61, 0x51, 0x49, 0x46],
  "3": [0x21, 0x41, 0x45, 0x4b, 0x31],
  "4": [0x18, 0x14, 0x12, 0x7f, 0x10],
  "5": [0x27, 0x45, 0x45, 0x45, 0x39],
  "6": [0x3c, 0x4a, 0x49, 0x49, 0x30],
  "7": [0x01, 0x71, 0x09, 0x05, 0x03],
  "8": [0x36, 0x49, 0x49, 0x49, 0x36],
  "9": [0x06, 0x49, 0x49, 0x29, 0x1e],
  A: [0x7e, 0x11, 0x11, 0x11, 0x7e],
  B: [0x7f, 0x49, 0x49, 0x49, 0x36],
  C: [0x3e, 0x41, 0x41, 0x41, 0x22],
  D: [0x7f, 0x41, 0x41, 0x22, 0x1c],
  E: [0x7f, 0x49, 0x49, 0x49, 0x41],
  F: [0x7f, 0x09, 0x09, 0x09, 0x01],
  G: [0x3e, 0x41, 0x49, 0x49, 0x7a],
  H: [0x7f, 0x08, 0x08, 0x08, 0x7f],
  I: [0x00, 0x41, 0x7f, 0x41, 0x00],
  J: [0x20, 0x40, 0x41, 0x3f, 0x01],
  K: [0x7f, 0x08, 0x14, 0x22, 0x41],
  L: [0x7f, 0x40, 0x40, 0x40, 0x40],
  M: [0x7f, 0x02, 0x0c, 0x02, 0x7f],
  N: [0x7f, 0x04, 0x08, 0x10, 0x7f],
  O: [0x3e, 0x41, 0x41, 0x41, 0x3e],
  P: [0x7f, 0x09, 0x09, 0x09, 0x06],
  Q: [0x3e, 0x41, 0x51, 0x21, 0x5e],
  R: [0x7f, 0x09, 0x19, 0x29, 0x46],
  S: [0x46, 0x49, 0x49, 0x49, 0x31],
  T: [0x01, 0x01, 0x7f, 0x01, 0x01],
  U: [0x3f, 0x40, 0x40, 0x40, 0x3f],
  V: [0x1f, 0x20, 0x40, 0x20, 0x1f],
  W: [0x3f, 0x40, 0x38, 0x40, 0x3f],
  X: [0x63, 0x14, 0x08, 0x14, 0x63],
  Y: [0x07, 0x08, 0x70, 0x08, 0x07],
  Z: [0x61, 0x51, 0x49, 0x45, 0x43],
};

// ── Arduino Sketch Tokenizer, Parser & AST ──

type TokenKind = "ident" | "number" | "string" | "punct" | "op" | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  line: number;
}

type ArduinoVal = number | string;

type ExprNode =
  | { kind: "literal"; value: ArduinoVal }
  | { kind: "ident"; name: string }
  | { kind: "unary"; op: "!" | "-" | "+"; arg: ExprNode }
  | { kind: "binary"; op: string; left: ExprNode; right: ExprNode }
  | { kind: "assign"; name: string; op: "=" | "+=" | "-="; value: ExprNode }
  | { kind: "postfix"; name: string; op: "++" | "--" }
  | { kind: "call"; callee: string; object?: string | undefined; args: ExprNode[] };

type StmtNode =
  | { kind: "block"; body: StmtNode[] }
  | { kind: "varDecl"; name: string; isConst: boolean; init?: ExprNode | undefined }
  | { kind: "expr"; expr: ExprNode }
  | { kind: "if"; cond: ExprNode; thenBranch: StmtNode; elseBranch?: StmtNode | undefined }
  | { kind: "while"; cond: ExprNode; body: StmtNode }
  | {
      kind: "for";
      init?: StmtNode | undefined;
      cond?: ExprNode | undefined;
      update?: ExprNode | undefined;
      body: StmtNode;
    }
  | { kind: "return"; value?: ExprNode | undefined };

interface FunctionDecl {
  name: string;
  params: string[];
  body: StmtNode;
}

interface ParsedSketch {
  defines: Map<string, ArduinoVal>;
  globals: Array<{ name: string; isConst: boolean; init?: ExprNode | undefined }>;
  functions: Map<string, FunctionDecl>;
}

const TYPE_KEYWORDS = new Set([
  "void",
  "int",
  "const",
  "bool",
  "boolean",
  "byte",
  "char",
  "short",
  "long",
  "unsigned",
  "signed",
  "float",
  "double",
  "uint8_t",
  "uint16_t",
  "uint32_t",
  "int8_t",
  "int16_t",
  "int32_t",
  "size_t",
  "String",
  "auto",
]);

function tokenizeSketch(source: string): { tokens: Token[]; defines: Map<string, ArduinoVal> } {
  const tokens: Token[] = [];
  const defines = new Map<string, ArduinoVal>();
  let i = 0;
  let line = 1;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    // Preprocessor directive
    if (ch === "#") {
      let end = i;
      while (end < n && source[end] !== "\n") end++;
      const directive = source.slice(i, end).trim();
      const defMatch = /^#define\s+([A-Za-z_]\w*)\s+(.+)$/.exec(directive);
      if (defMatch) {
        const name = defMatch[1]!;
        const rawVal = defMatch[2]!.replace(/\/\/.*$/, "").trim();
        if (/^".*"$/.test(rawVal)) {
          defines.set(name, rawVal.slice(1, -1));
        } else if (/^(0x[0-9a-fA-F]+|0b[01]+|\d+(\.\d+)?)$/.test(rawVal)) {
          defines.set(name, Number(rawVal));
        } else if (rawVal === "HIGH" || rawVal === "true") {
          defines.set(name, 1);
        } else if (rawVal === "LOW" || rawVal === "false") {
          defines.set(name, 0);
        } else {
          defines.set(name, rawVal);
        }
      }
      i = end;
      continue;
    }
    // String literal
    if (ch === '"') {
      i++;
      let str = "";
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\") {
          i++;
          const esc = source[i] ?? "";
          if (esc === "n") str += "\n";
          else if (esc === "t") str += "\t";
          else if (esc === "r") str += "\r";
          else str += esc;
          i++;
        } else {
          if (source[i] === "\n") line++;
          str += source[i]!;
          i++;
        }
      }
      i++; // closing quote
      tokens.push({ kind: "string", value: str, line });
      continue;
    }
    // Char literal
    if (ch === "'") {
      i++;
      let code = 0;
      if (source[i] === "\\") {
        i++;
        const esc = source[i] ?? "";
        code = esc === "n" ? 10 : esc === "t" ? 9 : esc.charCodeAt(0);
        i++;
      } else if (i < n) {
        code = source.charCodeAt(i);
        i++;
      }
      if (source[i] === "'") i++;
      tokens.push({ kind: "number", value: String(code), line });
      continue;
    }
    // Number literal
    if (/[0-9]/.test(ch)) {
      let end = i;
      if (ch === "0" && (source[i + 1] === "x" || source[i + 1] === "X")) {
        end += 2;
        while (end < n && /[0-9a-fA-F]/.test(source[end]!)) end++;
      } else if (ch === "0" && (source[i + 1] === "b" || source[i + 1] === "B")) {
        end += 2;
        while (end < n && /[01]/.test(source[end]!)) end++;
      } else {
        while (end < n && /[0-9.]/.test(source[end]!)) end++;
      }
      if (
        end < n &&
        (source[end] === "u" ||
          source[end] === "U" ||
          source[end] === "l" ||
          source[end] === "L" ||
          source[end] === "f" ||
          source[end] === "F")
      ) {
        while (end < n && /[uUlLfF]/.test(source[end]!)) end++;
      }
      tokens.push({ kind: "number", value: source.slice(i, end), line });
      i = end;
      continue;
    }
    // Identifier
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_]/.test(source[end]!)) end++;
      tokens.push({ kind: "ident", value: source.slice(i, end), line });
      i = end;
      continue;
    }
    // Two-character operators
    const two = source.slice(i, i + 2);
    if (
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||" ||
      two === "+=" ||
      two === "-=" ||
      two === "++" ||
      two === "--"
    ) {
      tokens.push({ kind: "op", value: two, line });
      i += 2;
      continue;
    }
    // Single-character operators
    if ("=+-*/%<>!".includes(ch)) {
      tokens.push({ kind: "op", value: ch, line });
      i++;
      continue;
    }
    // Punctuation
    if ("(){}[];,.".includes(ch)) {
      tokens.push({ kind: "punct", value: ch, line });
      i++;
      continue;
    }
    throw new Error(`Unexpected character '${ch}' at sketch line ${line}`);
  }

  tokens.push({ kind: "eof", value: "", line });
  return { tokens, defines };
}

class SketchParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly defines: Map<string, ArduinoVal>,
  ) {}

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  private advance(): Token {
    const tok = this.peek();
    if (tok.kind !== "eof") this.pos++;
    return tok;
  }

  private match(value: string): boolean {
    if (this.peek().value === value) {
      this.advance();
      return true;
    }
    return false;
  }

  private expect(value: string): Token {
    const tok = this.peek();
    if (tok.value !== value) {
      throw new Error(`Expected '${value}' at line ${tok.line}, got '${tok.value || "EOF"}'`);
    }
    return this.advance();
  }

  private isTypeStart(): boolean {
    const t = this.peek();
    if (t.kind !== "ident") return false;
    if (TYPE_KEYWORDS.has(t.value)) return true;
    // Also recognize global class instances like `Adafruit_SSD1306 display(...);`
    const next = this.peek(1);
    const after = this.peek(2);
    return next.kind === "ident" && (after.value === "(" || after.value === "=" || after.value === ";");
  }

  private parseTypePrefix(): { isConst: boolean; typeName: string } {
    let isConst = false;
    while (
      this.peek().kind === "ident" &&
      (this.peek().value === "const" ||
        this.peek().value === "unsigned" ||
        this.peek().value === "signed" ||
        this.peek().value === "static")
    ) {
      if (this.peek().value === "const") isConst = true;
      this.advance();
    }
    const typeTok = this.advance();
    return { isConst, typeName: typeTok.value };
  }

  parseProgram(): ParsedSketch {
    const globals: ParsedSketch["globals"] = [];
    const functions = new Map<string, FunctionDecl>();

    while (this.peek().kind !== "eof") {
      if (this.match(";")) continue;

      if (this.isTypeStart()) {
        const { isConst } = this.parseTypePrefix();
        const nameTok = this.advance();
        if (nameTok.kind !== "ident") {
          throw new Error(`Expected identifier at line ${nameTok.line}, got '${nameTok.value}'`);
        }

        if (this.peek().value === "(") {
          // Could be function declaration `void setup() { ... }` or C++ object constructor `Adafruit_SSD1306 display(128, 64);`
          this.advance(); // consume '('
          // Look ahead for matching ')' followed by '{' vs ';'
          const params: string[] = [];
          let looksLikeObjectCtor = false;
          if (this.peek().value !== ")") {
            // Check if params start with type keywords or expressions
            if (this.isTypeStart()) {
              while (this.peek().value !== ")" && this.peek().kind !== "eof") {
                this.parseTypePrefix();
                if (this.peek().kind === "ident") {
                  params.push(this.advance().value);
                }
                if (!this.match(",")) break;
              }
            } else {
              looksLikeObjectCtor = true;
              let depth = 1;
              while (depth > 0 && this.peek().kind !== "eof") {
                const tok = this.advance();
                if (tok.value === "(") depth++;
                else if (tok.value === ")") depth--;
              }
            }
          }
          if (!looksLikeObjectCtor) {
            this.expect(")");
          }
          if (this.peek().value === "{") {
            const body = this.parseBlock();
            functions.set(nameTok.value, { name: nameTok.value, params, body });
          } else {
            this.match(";");
          }
        } else {
          // Global variable declaration
          let init: ExprNode | undefined;
          if (this.match("=")) {
            init = this.parseExpression();
          }
          this.expect(";");
          globals.push({ name: nameTok.value, isConst, init });
        }
      } else {
        throw new Error(`Unexpected top-level token '${this.peek().value}' at line ${this.peek().line}`);
      }
    }

    return { defines: this.defines, globals, functions };
  }

  private parseBlock(): StmtNode {
    this.expect("{");
    const body: StmtNode[] = [];
    while (this.peek().value !== "}" && this.peek().kind !== "eof") {
      if (this.match(";")) continue;
      body.push(this.parseStatement());
    }
    this.expect("}");
    return { kind: "block", body };
  }

  private parseStatement(): StmtNode {
    const tok = this.peek();
    if (tok.value === "{") {
      return this.parseBlock();
    }
    if (tok.value === "if") {
      this.advance();
      this.expect("(");
      const cond = this.parseExpression();
      this.expect(")");
      const thenBranch = this.parseStatement();
      let elseBranch: StmtNode | undefined;
      if (this.match("else")) {
        elseBranch = this.parseStatement();
      }
      return { kind: "if", cond, thenBranch, elseBranch };
    }
    if (tok.value === "while") {
      this.advance();
      this.expect("(");
      const cond = this.parseExpression();
      this.expect(")");
      const body = this.parseStatement();
      return { kind: "while", cond, body };
    }
    if (tok.value === "for") {
      this.advance();
      this.expect("(");
      let init: StmtNode | undefined;
      if (!this.match(";")) {
        if (this.isTypeStart()) {
          init = this.parseVarDecl();
        } else {
          const expr = this.parseExpression();
          this.expect(";");
          init = { kind: "expr", expr };
        }
      }
      let cond: ExprNode | undefined;
      if (!this.match(";")) {
        cond = this.parseExpression();
        this.expect(";");
      }
      let update: ExprNode | undefined;
      if (this.peek().value !== ")") {
        update = this.parseExpression();
      }
      this.expect(")");
      const body = this.parseStatement();
      return { kind: "for", init, cond, update, body };
    }
    if (tok.value === "return") {
      this.advance();
      let value: ExprNode | undefined;
      if (this.peek().value !== ";") {
        value = this.parseExpression();
      }
      this.expect(";");
      return { kind: "return", value };
    }
    if (this.isTypeStart()) {
      return this.parseVarDecl();
    }
    const expr = this.parseExpression();
    this.expect(";");
    return { kind: "expr", expr };
  }

  private parseVarDecl(): StmtNode {
    const { isConst } = this.parseTypePrefix();
    const nameTok = this.advance();
    if (nameTok.kind !== "ident") {
      throw new Error(`Expected variable name at line ${nameTok.line}`);
    }
    let init: ExprNode | undefined;
    if (this.match("=")) {
      init = this.parseExpression();
    }
    this.expect(";");
    return { kind: "varDecl", name: nameTok.value, isConst, init };
  }

  private parseExpression(): ExprNode {
    return this.parseAssignment();
  }

  private parseAssignment(): ExprNode {
    const left = this.parseLogicalOr();
    const op = this.peek().value;
    if (op === "=" || op === "+=" || op === "-=") {
      this.advance();
      const value = this.parseAssignment();
      if (left.kind !== "ident") {
        throw new Error(`Invalid assignment target at line ${this.peek().line}`);
      }
      return { kind: "assign", name: left.name, op, value };
    }
    return left;
  }

  private parseLogicalOr(): ExprNode {
    let expr = this.parseLogicalAnd();
    while (this.peek().value === "||") {
      const op = this.advance().value;
      const right = this.parseLogicalAnd();
      expr = { kind: "binary", op, left: expr, right };
    }
    return expr;
  }

  private parseLogicalAnd(): ExprNode {
    let expr = this.parseEquality();
    while (this.peek().value === "&&") {
      const op = this.advance().value;
      const right = this.parseEquality();
      expr = { kind: "binary", op, left: expr, right };
    }
    return expr;
  }

  private parseEquality(): ExprNode {
    let expr = this.parseRelational();
    while (this.peek().value === "==" || this.peek().value === "!=") {
      const op = this.advance().value;
      const right = this.parseRelational();
      expr = { kind: "binary", op, left: expr, right };
    }
    return expr;
  }

  private parseRelational(): ExprNode {
    let expr = this.parseAdditive();
    while (
      this.peek().value === "<" ||
      this.peek().value === "<=" ||
      this.peek().value === ">" ||
      this.peek().value === ">="
    ) {
      const op = this.advance().value;
      const right = this.parseAdditive();
      expr = { kind: "binary", op, left: expr, right };
    }
    return expr;
  }

  private parseAdditive(): ExprNode {
    let expr = this.parseMultiplicative();
    while (this.peek().value === "+" || this.peek().value === "-") {
      const op = this.advance().value;
      const right = this.parseMultiplicative();
      expr = { kind: "binary", op, left: expr, right };
    }
    return expr;
  }

  private parseMultiplicative(): ExprNode {
    let expr = this.parseUnary();
    while (this.peek().value === "*" || this.peek().value === "/" || this.peek().value === "%") {
      const op = this.advance().value;
      const right = this.parseUnary();
      expr = { kind: "binary", op, left: expr, right };
    }
    return expr;
  }

  private parseUnary(): ExprNode {
    const val = this.peek().value;
    if (val === "!" || val === "-" || val === "+") {
      this.advance();
      const arg = this.parseUnary();
      return { kind: "unary", op: val, arg };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): ExprNode {
    let expr = this.parsePrimary();
    while (true) {
      if (this.peek().value === "." && expr.kind === "ident") {
        this.advance(); // '.'
        const methodTok = this.advance();
        this.expect("(");
        const args = this.parseArgList();
        this.expect(")");
        expr = { kind: "call", object: expr.name, callee: methodTok.value, args };
      } else if (this.peek().value === "(" && expr.kind === "ident") {
        this.advance(); // '('
        const args = this.parseArgList();
        this.expect(")");
        expr = { kind: "call", callee: expr.name, args };
      } else if ((this.peek().value === "++" || this.peek().value === "--") && expr.kind === "ident") {
        const op = this.advance().value as "++" | "--";
        expr = { kind: "postfix", name: expr.name, op };
      } else {
        break;
      }
    }
    return expr;
  }

  private parseArgList(): ExprNode[] {
    const args: ExprNode[] = [];
    if (this.peek().value === ")") return args;
    while (true) {
      args.push(this.parseExpression());
      if (!this.match(",")) break;
    }
    return args;
  }

  private parsePrimary(): ExprNode {
    const tok = this.peek();
    if (tok.kind === "number") {
      this.advance();
      const num = tok.value.toLowerCase().startsWith("0b")
        ? Number.parseInt(tok.value.slice(2), 2)
        : Number(tok.value.replace(/[uUlLfF]+$/, ""));
      return { kind: "literal", value: num };
    }
    if (tok.kind === "string") {
      this.advance();
      return { kind: "literal", value: tok.value };
    }
    if (tok.kind === "ident") {
      this.advance();
      return { kind: "ident", name: tok.value };
    }
    if (tok.value === "(") {
      this.advance();
      const inner = this.parseExpression();
      this.expect(")");
      return inner;
    }
    throw new Error(`Unexpected token '${tok.value || "EOF"}' in expression at line ${tok.line}`);
  }
}

// ── Simulator Implementation ──

const MAX_LOOP_ITERATIONS = 10_000;

class ReturnSignal extends Error {
  constructor(public readonly returnValue: ArduinoVal) {
    super("return");
  }
}

function encodeVcdId(index: number): string {
  // Base-94 using printable ASCII '!' (33) .. '~' (126)
  let n = index;
  let out = "";
  do {
    out = String.fromCharCode(33 + (n % 94)) + out;
    n = Math.floor(n / 94) - 1;
  } while (n >= 0);
  return out;
}

function sanitizeVcdName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.\-[\]]+/g, "_");
  return cleaned.length > 0 ? cleaned : "net";
}

export class McuFirmwareSimulator {
  private readonly vccVolts: number;
  private readonly tickPeriodUs: number;

  private readonly mcuRefDes: string | null = null;
  private readonly pinToNet = new Map<string, string>();
  private readonly mcuNets = new Set<string>();
  private readonly resistorBridges = new Map<string, Set<string>>();
  private readonly netToMcuNet = new Map<string, string>();
  private readonly pullupNets = new Set<string>();
  private readonly pulldownNets = new Set<string>();

  private readonly leds: InternalLed[] = [];
  private readonly buttons: InternalButton[] = [];
  private oled: InternalOled | undefined;

  private readonly allNets: string[] = [];
  private readonly netStates = new Map<string, 0 | 1>();
  private readonly initialNetStates = new Map<string, 0 | 1>();
  private readonly pinModes = new Map<string, "INPUT" | "INPUT_PULLUP" | "OUTPUT">();
  private readonly mcuOutputValues = new Map<string, 0 | 1>();
  private readonly mcuPwmBrightness = new Map<string, number>();
  private readonly externalNetOverrides = new Map<string, 0 | 1>();

  private readonly transitions: NetTransition[] = [];
  private tickCount = 0;
  private timeUs = 0;
  private cycleDelayAccumUs = 0;
  private currentSerialBuffer: string[] = [];
  private readonly serialHistory: string[] = [];

  private parsedSketch: ParsedSketch | null = null;
  private sketchGlobals = new Map<string, ArduinoVal>();
  private sketchConsts = new Set<string>();
  private setupExecuted = false;
  private stepHandler: ((ctx: FirmwareRuntimeContext) => void) | null = null;

  constructor(layout: PCBLayout, options?: McuFirmwareSimOptions) {
    this.vccVolts = options?.vccVolts ?? 3.3;
    this.tickPeriodUs = options?.tickPeriodUs ?? 1000;

    // 1. Index components, pins, and nets
    const components = layout.netlist?.components ?? [];
    const nets = layout.netlist?.nets ?? [];
    const bom = layout.bom ?? {};

    const compPinToNet = new Map<string, Map<string, string>>();
    const compConnectedNets = new Map<string, Set<string>>();
    const netSet = new Set<string>();

    for (const net of nets) {
      netSet.add(net.id);
      for (const pin of net.pins) {
        let pMap = compPinToNet.get(pin.component);
        if (!pMap) {
          pMap = new Map<string, string>();
          compPinToNet.set(pin.component, pMap);
        }
        pMap.set(pin.localName, net.id);

        let nSet = compConnectedNets.get(pin.component);
        if (!nSet) {
          nSet = new Set<string>();
          compConnectedNets.set(pin.component, nSet);
        }
        nSet.add(net.id);
      }
    }

    // Fallback to pads if any component pins/nets are only in pads
    for (const pad of layout.pads ?? []) {
      if (pad.net) netSet.add(pad.net);
    }

    this.allNets = Array.from(netSet);

    // 2. Discover optional OLED display first so it is not misclassified as primary MCU
    for (const comp of components) {
      if (isOledComponent(comp, bom[comp.name])) {
        this.oled = {
          refDes: comp.name,
          width: 128,
          height: 64,
          pixels: new Uint8Array(128 * 64),
          textLines: [],
          cursorX: 0,
          cursorY: 0,
          lineOpen: false,
        };
        break;
      }
    }

    // 3. Discover primary MCU component
    let bestComp: NetlistComponent | null = null;
    let bestScore = -1;
    for (const comp of components) {
      const pinCount = Math.max(comp.pins.length, compPinToNet.get(comp.name)?.size ?? 0);
      const score = scoreMcuCandidate(comp, bom[comp.name], pinCount, this.oled?.refDes);
      if (score > bestScore) {
        bestScore = score;
        bestComp = comp;
      }
    }

    if (bestComp) {
      this.mcuRefDes = bestComp.name;
      const mcuPins = compPinToNet.get(bestComp.name) ?? new Map<string, string>();
      // Exact mappings first
      for (const [localName, netId] of mcuPins) {
        this.registerMcuPinMapping(localName, netId, true);
        if (!isRailNet(netId)) {
          this.mcuNets.add(netId);
          this.netToMcuNet.set(netId, netId);
        }
      }
      // Alias mappings (D13 <-> 13 <-> GPIO13 <-> GP13)
      for (const [localName, netId] of mcuPins) {
        this.registerMcuPinAliases(localName, netId);
      }
    }

    // 4. Analyze resistors (pull-ups, pull-downs, and series bridges)
    for (const comp of components) {
      const isResistor =
        RESISTOR_REF_RE.test(comp.name) ||
        /\bRES\b|RESISTOR/i.test(`${bom[comp.name]?.value ?? ""} ${bom[comp.name]?.footprint ?? ""}`);
      if (!isResistor) continue;
      const pMap = compPinToNet.get(comp.name);
      if (!pMap) continue;
      const pinNets = Array.from(pMap.values());
      if (pinNets.length !== 2) continue;
      const [nA, nB] = pinNets as [string, string];
      if (nA === nB) continue;

      if (isPowerNet(nA) && !isRailNet(nB)) {
        this.pullupNets.add(nB);
      } else if (isPowerNet(nB) && !isRailNet(nA)) {
        this.pullupNets.add(nA);
      } else if (isGroundNet(nA) && !isRailNet(nB)) {
        this.pulldownNets.add(nB);
      } else if (isGroundNet(nB) && !isRailNet(nA)) {
        this.pulldownNets.add(nA);
      } else if (!isRailNet(nA) && !isRailNet(nB)) {
        this.addBridge(nA, nB);
        this.addBridge(nB, nA);
      }
    }

    // Expand MCU-controlled nets across series resistors
    const queue = Array.from(this.mcuNets);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const rootMcu = this.netToMcuNet.get(cur) ?? cur;
      const neighbors = this.resistorBridges.get(cur);
      if (!neighbors) continue;
      for (const nxt of neighbors) {
        if (!this.netToMcuNet.has(nxt)) {
          this.netToMcuNet.set(nxt, rootMcu);
          queue.push(nxt);
        }
      }
    }

    // 5. Discover LEDs wired to MCU-controlled nets
    for (const comp of components) {
      if (comp.name === this.mcuRefDes || comp.name === this.oled?.refDes) continue;
      if (!isLedComponent(comp, bom[comp.name])) continue;

      const pMap = compPinToNet.get(comp.name);
      if (!pMap || pMap.size === 0) continue;

      let signalPin: { localName: string; net: string } | null = null;
      let otherPin: { localName: string; net: string } | null = null;

      for (const [localName, netId] of pMap) {
        if (!isRailNet(netId) && this.netToMcuNet.has(netId) && !signalPin) {
          signalPin = { localName, net: netId };
        } else if (!otherPin) {
          otherPin = { localName, net: netId };
        }
      }

      if (!signalPin) continue;

      const mcuNet = this.netToMcuNet.get(signalPin.net)!;
      const sigPinUpper = signalPin.localName.toUpperCase();
      let activeLow = false;
      if (otherPin && isPowerNet(otherPin.net)) {
        activeLow = true;
      } else if (otherPin && isGroundNet(otherPin.net)) {
        activeLow = false;
      } else if (/^(K|C|CATHODE|NEG|-)$/i.test(sigPinUpper)) {
        activeLow = true;
      }

      this.leds.push({
        refDes: comp.name,
        net: signalPin.net,
        mcuNet,
        color: inferLedColor(comp, bom[comp.name]),
        activeLow,
        on: false,
        brightness: 0,
      });
    }

    // 6. Discover buttons / switches wired to MCU-controlled nets
    for (const comp of components) {
      if (comp.name === this.mcuRefDes || comp.name === this.oled?.refDes) continue;
      if (!isButtonComponent(comp, bom[comp.name])) continue;

      const pMap = compPinToNet.get(comp.name);
      if (!pMap || pMap.size === 0) continue;

      let signalNet: string | null = null;
      let hasGnd = false;
      let hasVcc = false;

      for (const netId of pMap.values()) {
        if (isGroundNet(netId)) {
          hasGnd = true;
        } else if (isPowerNet(netId)) {
          hasVcc = true;
        } else if (this.netToMcuNet.has(netId) && !signalNet) {
          signalNet = netId;
        }
      }

      if (!signalNet) continue;

      const mcuNet = this.netToMcuNet.get(signalNet)!;
      const activeLow = hasGnd ? true : hasVcc ? false : this.pullupNets.has(signalNet) || this.pullupNets.has(mcuNet);

      this.buttons.push({
        refDes: comp.name,
        net: signalNet,
        mcuNet,
        pressed: false,
        activeLow,
        hasExplicitVcc: hasVcc,
      });
    }

    // 7. Initialize all net logic levels and capture initial snapshot for VCD $dumpvars
    for (const netId of this.allNets) {
      this.netStates.set(netId, this.computeNetState(netId));
    }
    this.recomputeAllNets(false);
    for (const [netId, val] of this.netStates) {
      this.initialNetStates.set(netId, val);
    }
  }

  private addBridge(a: string, b: string): void {
    let set = this.resistorBridges.get(a);
    if (!set) {
      set = new Set<string>();
      this.resistorBridges.set(a, set);
    }
    set.add(b);
  }

  private registerMcuPinMapping(localName: string, netId: string, overwrite: boolean): void {
    const keys = [localName, localName.toUpperCase(), localName.toLowerCase()];
    if (this.mcuRefDes) {
      keys.push(`${this.mcuRefDes}.${localName}`);
    }
    for (const k of keys) {
      if (overwrite || !this.pinToNet.has(k)) {
        this.pinToNet.set(k, netId);
      }
    }
  }

  private registerMcuPinAliases(localName: string, netId: string): void {
    const upper = localName.toUpperCase();
    const numOnly = /^(\d+)$/.exec(upper);
    if (numOnly) {
      const n = numOnly[1]!;
      for (const alias of [`D${n}`, `GPIO${n}`, `GP${n}`, `IO${n}`, `PIN${n}`]) {
        if (!this.pinToNet.has(alias)) this.pinToNet.set(alias, netId);
      }
      return;
    }
    const prefixed = /^(?:D|GPIO|GP|IO|PIN)(\d+)$/.exec(upper);
    if (prefixed) {
      const n = prefixed[1]!;
      for (const alias of [n, `D${n}`, `GPIO${n}`, `GP${n}`, `IO${n}`]) {
        if (!this.pinToNet.has(alias)) this.pinToNet.set(alias, netId);
      }
    }
  }

  /** Resolve a pin number or name (e.g. 13, "D13", "GPIO13", "LED_BUILTIN") to its PCB net ID. */
  public resolvePinNet(pin: string | number): string | undefined {
    const key = String(pin).trim();
    if (this.pinToNet.has(key)) return this.pinToNet.get(key);
    const upper = key.toUpperCase();
    if (this.pinToNet.has(upper)) return this.pinToNet.get(upper);
    if (upper === "LED_BUILTIN") {
      if (this.pinToNet.has("13")) return this.pinToNet.get("13");
      if (this.leds.length > 0) return this.leds[0]!.mcuNet;
    }
    // Direct net name fallback if caller passed a net ID directly
    if (this.netStates.has(key)) return key;
    return undefined;
  }

  /** Return the configured nominal logic supply voltage in Volts. */
  public getVccVolts(): number {
    return this.vccVolts;
  }

  /** Return the discovered primary MCU reference designator, if any. */
  public getPrimaryMcuRefDes(): string | null {
    return this.mcuRefDes;
  }

  /** Return a copy of the MCU pin-to-net map. */
  public getPinToNetMap(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.pinToNet) {
      out[k] = v;
    }
    return out;
  }

  /** Load and parse an Arduino-subset sketch (`setup()`, `loop()`, globals). */
  public loadArduinoSketch(sketchSource: string): void {
    const { tokens, defines } = tokenizeSketch(sketchSource);
    const parser = new SketchParser(tokens, defines);
    this.parsedSketch = parser.parseProgram();
    this.sketchGlobals = new Map<string, ArduinoVal>();
    this.sketchConsts = new Set<string>();
    this.setupExecuted = false;

    for (const [name, val] of this.parsedSketch.defines) {
      this.sketchGlobals.set(name, val);
      this.sketchConsts.add(name);
    }
    for (const g of this.parsedSketch.globals) {
      const val = g.init ? this.evalExpr(g.init, []) : 0;
      this.sketchGlobals.set(g.name, val);
      if (g.isConst) {
        this.sketchConsts.add(g.name);
      }
    }
  }

  /** Register a custom programmatic JS firmware callback invoked on every tick. */
  public setStepHandler(fn: (ctx: FirmwareRuntimeContext) => void): void {
    this.stepHandler = fn;
  }

  /** Update a discovered button's pressed state immediately and log VCD transitions. */
  public setButtonState(refDes: string, pressed: boolean): void {
    const btn = this.buttons.find((b) => b.refDes === refDes);
    if (!btn) {
      throw new Error(`Button '${refDes}' not found in PCB layout`);
    }
    btn.pressed = pressed;
    this.externalNetOverrides.delete(btn.net);
    this.externalNetOverrides.delete(btn.mcuNet);
    this.recomputeAllNets(true);
  }

  /** Override a net's digital logic level immediately and log VCD transitions. */
  public setNetLogic(net: string, value: 0 | 1): void {
    const normalized: 0 | 1 = value ? 1 : 0;
    this.externalNetOverrides.set(net, normalized);
    if (!this.netStates.has(net)) {
      this.allNets.push(net);
      this.netStates.set(net, normalized);
      this.initialNetStates.set(net, normalized);
      this.transitions.push({ timeUs: this.timeUs, net, value: normalized });
      this.updateLedStates();
      return;
    }
    this.recomputeAllNets(true);
  }

  /** Step firmware simulation for `cycles` loop iterations (default 1). */
  public step(cycles = 1): FirmwareSimTickResult {
    const count = Math.max(0, Math.floor(cycles));
    this.currentSerialBuffer = [];

    if (this.parsedSketch && !this.setupExecuted) {
      this.setupExecuted = true;
      const setupFn = this.parsedSketch.functions.get("setup");
      if (setupFn) {
        this.execStmt(setupFn.body, []);
      }
    }

    for (let c = 0; c < count; c++) {
      this.cycleDelayAccumUs = 0;

      if (this.parsedSketch) {
        const loopFn = this.parsedSketch.functions.get("loop");
        if (loopFn) {
          this.execStmt(loopFn.body, []);
        }
      }

      if (this.stepHandler) {
        this.stepHandler(this.createRuntimeContext());
      }

      const remainingUs = Math.max(0, this.tickPeriodUs - this.cycleDelayAccumUs);
      if (remainingUs > 0) {
        this.timeUs += remainingUs;
      }
      this.tickCount++;
    }

    return this.buildTickResult(this.currentSerialBuffer);
  }

  /** Advance firmware simulation for at least `durationMs` milliseconds. */
  public runForMs(durationMs: number): FirmwareSimTickResult {
    const durationUs = Math.max(0, Math.round(durationMs * 1000));
    const targetTimeUs = this.timeUs + durationUs;
    const aggregatedSerial: string[] = [];

    if (durationUs === 0) {
      return this.buildTickResult([]);
    }

    let guard = 0;
    while (this.timeUs < targetTimeUs && guard < 100_000) {
      const res = this.step(1);
      if (res.serialOutput.length > 0) {
        aggregatedSerial.push(...res.serialOutput);
      }
      guard++;
    }

    return this.buildTickResult(aggregatedSerial);
  }

  /** Return logged net transitions, optionally filtered to a single net. */
  public getNetWaveform(net?: string): NetTransition[] {
    if (net !== undefined) {
      return this.transitions.filter((t) => t.net === net).map((t) => ({ ...t }));
    }
    return this.transitions.map((t) => ({ ...t }));
  }

  /** Export all recorded net transitions as an IEEE 1364 Value Change Dump (VCD) string. */
  public exportVcd(): string {
    const nets = [...this.allNets];
    const idMap = new Map<string, string>();
    nets.forEach((net, idx) => {
      idMap.set(net, encodeVcdId(idx));
    });

    const lines: string[] = [];
    lines.push("$date");
    lines.push(`   ${new Date().toISOString()}`);
    lines.push("$end");
    lines.push("$version");
    lines.push("   ModelScript McuFirmwareSimulator 1.0");
    lines.push("$end");
    lines.push("$timescale 1us $end");
    lines.push("$scope module pcb $end");
    for (const net of nets) {
      const code = idMap.get(net)!;
      lines.push(`$var wire 1 ${code} ${sanitizeVcdName(net)} $end`);
    }
    lines.push("$upscope $end");
    lines.push("$enddefinitions $end");
    lines.push("$dumpvars");
    for (const net of nets) {
      const code = idMap.get(net)!;
      const initVal = this.initialNetStates.get(net) ?? 0;
      lines.push(`${initVal}${code}`);
    }
    lines.push("$end");

    // Emit timestamp-grouped value changes in chronological order
    let lastTime = -1;
    const sorted = [...this.transitions].sort((a, b) => a.timeUs - b.timeUs);
    for (const tr of sorted) {
      const code = idMap.get(tr.net);
      if (!code) continue;
      if (tr.timeUs !== lastTime) {
        lines.push(`#${tr.timeUs}`);
        lastTime = tr.timeUs;
      }
      lines.push(`${tr.value}${code}`);
    }

    return lines.join("\n") + "\n";
  }

  /** Return cumulative serial lines printed across the entire simulation run. */
  public getSerialLog(): string[] {
    return [...this.serialHistory];
  }

  // ── Runtime Primitives ──

  private createRuntimeContext(): FirmwareRuntimeContext {
    return {
      tick: this.tickCount,
      timeUs: this.timeUs,
      pinMode: (pin, mode) => this.apiPinMode(pin, mode),
      digitalWrite: (pin, val) => this.apiDigitalWrite(pin, val ? 1 : 0),
      digitalRead: (pin) => this.apiDigitalRead(pin),
      analogWrite: (pin, val) => this.apiAnalogWrite(pin, val),
      delay: (ms) => this.apiDelay(ms),
      serialPrintln: (text = "") => this.apiSerialPrintln(text),
      clearDisplay: () => this.apiClearDisplay(),
      drawPixel: (x, y, color) => this.apiDrawPixel(x, y, color ? 1 : 0),
      displayPrint: (text) => this.apiDisplayPrint(text, false),
      setNetLogic: (net, val) => this.setNetLogic(net, val),
      getNetLogic: (net) => this.netStates.get(net) ?? 0,
      leds: this.snapshotLeds(),
      buttons: this.snapshotButtons(),
      oled: this.snapshotOled(),
    };
  }

  private apiPinMode(pin: string | number, mode: PinModeValue): void {
    const net = this.resolvePinNet(pin);
    if (!net) return;
    let normalized: "INPUT" | "INPUT_PULLUP" | "OUTPUT" = "INPUT";
    if (mode === "OUTPUT" || mode === 1) normalized = "OUTPUT";
    else if (mode === "INPUT_PULLUP" || mode === 2) normalized = "INPUT_PULLUP";

    this.pinModes.set(net, normalized);
    if (normalized === "INPUT_PULLUP") {
      // If a button is attached to this net without an explicit VCC tie, internal pull-up makes it active-low
      for (const btn of this.buttons) {
        if ((btn.mcuNet === net || btn.net === net) && !btn.hasExplicitVcc) {
          btn.activeLow = true;
        }
      }
    }
    this.recomputeAllNets(true);
  }

  private apiDigitalWrite(pin: string | number, value: number): void {
    const net = this.resolvePinNet(pin);
    if (!net) return;
    const logic: 0 | 1 = value ? 1 : 0;
    this.externalNetOverrides.delete(net);
    this.mcuOutputValues.set(net, logic);
    this.mcuPwmBrightness.set(net, logic);
    this.recomputeAllNets(true);
  }

  private apiDigitalRead(pin: string | number): 0 | 1 {
    const net = this.resolvePinNet(pin);
    if (!net) return 0;
    return this.netStates.get(net) ?? 0;
  }

  private apiAnalogWrite(pin: string | number, value: number): void {
    const net = this.resolvePinNet(pin);
    if (!net) return;
    const clamped = Math.max(0, Math.min(255, Number(value) || 0));
    const brightness = clamped / 255;
    const logic: 0 | 1 = clamped > 0 ? 1 : 0;
    this.externalNetOverrides.delete(net);
    this.mcuOutputValues.set(net, logic);
    this.mcuPwmBrightness.set(net, brightness);
    this.recomputeAllNets(true);
  }

  private apiDelay(ms: number): void {
    const us = Math.max(0, Math.round((Number(ms) || 0) * 1000));
    this.timeUs += us;
    this.cycleDelayAccumUs += us;
  }

  private apiSerialPrintln(text: string): void {
    this.currentSerialBuffer.push(text);
    this.serialHistory.push(text);
  }

  private apiClearDisplay(): void {
    if (!this.oled) return;
    this.oled.pixels.fill(0);
    this.oled.textLines = [];
    this.oled.cursorX = 0;
    this.oled.cursorY = 0;
    this.oled.lineOpen = false;
  }

  private apiDrawPixel(x: number, y: number, color: number): void {
    if (!this.oled) return;
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    if (xi < 0 || xi >= this.oled.width || yi < 0 || yi >= this.oled.height) return;
    this.oled.pixels[yi * this.oled.width + xi] = color ? 1 : 0;
  }

  private apiDisplayPrint(text: string, newline: boolean): void {
    if (!this.oled) return;
    const str = String(text);
    const parts = str.split("\n");

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.length > 0) {
        if (!this.oled.lineOpen || this.oled.textLines.length === 0) {
          this.oled.textLines.push(part);
          this.oled.lineOpen = true;
        } else {
          const lastIdx = this.oled.textLines.length - 1;
          this.oled.textLines[lastIdx] = `${this.oled.textLines[lastIdx]!}${part}`;
        }
        this.renderTextToOledPixels(part);
      }
      if (i < parts.length - 1) {
        this.oled.lineOpen = false;
        this.oled.cursorX = 0;
        this.oled.cursorY += 8;
      }
    }

    if (newline) {
      if (!this.oled.lineOpen && parts.every((p) => p.length === 0)) {
        this.oled.textLines.push("");
      }
      this.oled.lineOpen = false;
      this.oled.cursorX = 0;
      this.oled.cursorY += 8;
    }
  }

  private renderTextToOledPixels(text: string): void {
    if (!this.oled) return;
    for (const rawCh of text) {
      if (this.oled.cursorX + 5 > this.oled.width) {
        this.oled.cursorX = 0;
        this.oled.cursorY += 8;
      }
      if (this.oled.cursorY + 7 > this.oled.height) break;

      const glyph = MINI_FONT_5X7[rawCh] ?? MINI_FONT_5X7[rawCh.toUpperCase()];
      if (glyph) {
        for (let col = 0; col < 5; col++) {
          const bits = glyph[col]!;
          for (let row = 0; row < 7; row++) {
            if ((bits >> row) & 1) {
              this.apiDrawPixel(this.oled.cursorX + col, this.oled.cursorY + row, 1);
            }
          }
        }
      }
      this.oled.cursorX += 6;
    }
  }

  // ── Net Propagation & Peripheral State Updates ──

  private getConnectedComponentNets(startNet: string): string[] {
    const visited = new Set<string>([startNet]);
    const queue = [startNet];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const neighbors = this.resistorBridges.get(cur);
      if (!neighbors) continue;
      for (const nxt of neighbors) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return Array.from(visited);
  }

  private computeNetState(netId: string): 0 | 1 {
    if (isPowerNet(netId)) return 1;
    if (isGroundNet(netId)) return 0;

    // Check connected signal nets (direct + bridged via series resistors)
    const group = this.getConnectedComponentNets(netId);

    // 1. Pressed buttons are hard switches to GND or VCC
    for (const btn of this.buttons) {
      if (btn.pressed && group.includes(btn.net)) {
        return btn.activeLow ? 0 : 1;
      }
    }

    // 2. Explicit external net override on this exact net or group
    if (this.externalNetOverrides.has(netId)) {
      return this.externalNetOverrides.get(netId)!;
    }
    for (const gNet of group) {
      if (this.externalNetOverrides.has(gNet)) {
        return this.externalNetOverrides.get(gNet)!;
      }
    }

    // 3. MCU output driver (OUTPUT pin mode or digitalWrite/analogWrite)
    for (const gNet of group) {
      if (this.pinModes.get(gNet) === "OUTPUT" || this.mcuOutputValues.has(gNet)) {
        return this.mcuOutputValues.get(gNet) ?? 0;
      }
    }

    // 4. Released button default pull state
    for (const btn of this.buttons) {
      if (!btn.pressed && group.includes(btn.net)) {
        if (btn.activeLow) return 1;
      }
    }

    // 5. Internal or external pull-up / pull-down resistors
    for (const gNet of group) {
      if (this.pinModes.get(gNet) === "INPUT_PULLUP" || this.pullupNets.has(gNet)) {
        return 1;
      }
    }
    for (const gNet of group) {
      if (this.pulldownNets.has(gNet)) {
        return 0;
      }
    }

    return 0;
  }

  private recomputeAllNets(recordTransitions: boolean): void {
    for (const netId of this.allNets) {
      const nextVal = this.computeNetState(netId);
      const prevVal = this.netStates.get(netId);
      if (prevVal !== nextVal) {
        this.netStates.set(netId, nextVal);
        if (recordTransitions) {
          this.transitions.push({ timeUs: this.timeUs, net: netId, value: nextVal });
        }
      }
    }
    this.updateLedStates();
  }

  private updateLedStates(): void {
    for (const led of this.leds) {
      const netVal = this.netStates.get(led.net) ?? 0;
      const pwm = this.mcuPwmBrightness.get(led.mcuNet);
      const active = led.activeLow ? netVal === 0 : netVal === 1;
      led.on = active;
      if (!active) {
        led.brightness = 0;
      } else if (pwm !== undefined && !led.activeLow) {
        led.brightness = pwm > 0 ? pwm : 1;
      } else {
        led.brightness = 1;
      }
    }
  }

  private snapshotLeds(): VirtualLedState[] {
    return this.leds.map((l) => ({
      refDes: l.refDes,
      net: l.net,
      color: l.color,
      on: l.on,
      brightness: l.brightness,
    }));
  }

  private snapshotButtons(): VirtualButtonState[] {
    return this.buttons.map((b) => ({
      refDes: b.refDes,
      net: b.net,
      pressed: b.pressed,
      activeLow: b.activeLow,
    }));
  }

  private snapshotOled(): VirtualOledState | undefined {
    if (!this.oled) return undefined;
    return {
      refDes: this.oled.refDes,
      width: this.oled.width,
      height: this.oled.height,
      pixels: new Uint8Array(this.oled.pixels),
      textLines: [...this.oled.textLines],
    };
  }

  private buildTickResult(serialOutput: string[]): FirmwareSimTickResult {
    const netObj: Record<string, 0 | 1> = {};
    for (const [k, v] of this.netStates) {
      netObj[k] = v;
    }
    const result: FirmwareSimTickResult = {
      tick: this.tickCount,
      timeUs: this.timeUs,
      leds: this.snapshotLeds(),
      buttons: this.snapshotButtons(),
      serialOutput: [...serialOutput],
      netStates: netObj,
    };
    if (this.oled) {
      result.oled = this.snapshotOled();
    }
    return result;
  }

  // ── Arduino AST Interpreter ──

  private execStmt(stmt: StmtNode, scopes: Array<Map<string, ArduinoVal>>): void {
    switch (stmt.kind) {
      case "block": {
        const local = new Map<string, ArduinoVal>();
        scopes.push(local);
        try {
          for (const child of stmt.body) {
            this.execStmt(child, scopes);
          }
        } finally {
          scopes.pop();
        }
        return;
      }
      case "varDecl": {
        const val = stmt.init ? this.evalExpr(stmt.init, scopes) : 0;
        const targetScope = scopes.length > 0 ? scopes[scopes.length - 1]! : this.sketchGlobals;
        targetScope.set(stmt.name, val);
        return;
      }
      case "expr": {
        this.evalExpr(stmt.expr, scopes);
        return;
      }
      case "if": {
        const condVal = this.evalExpr(stmt.cond, scopes);
        if (this.isTruthy(condVal)) {
          this.execStmt(stmt.thenBranch, scopes);
        } else if (stmt.elseBranch) {
          this.execStmt(stmt.elseBranch, scopes);
        }
        return;
      }
      case "while": {
        let iter = 0;
        while (this.isTruthy(this.evalExpr(stmt.cond, scopes))) {
          if (++iter > MAX_LOOP_ITERATIONS) {
            throw new Error(`While loop exceeded ${MAX_LOOP_ITERATIONS} iterations`);
          }
          this.execStmt(stmt.body, scopes);
        }
        return;
      }
      case "for": {
        const loopScope = new Map<string, ArduinoVal>();
        scopes.push(loopScope);
        try {
          if (stmt.init) this.execStmt(stmt.init, scopes);
          let iter = 0;
          while (!stmt.cond || this.isTruthy(this.evalExpr(stmt.cond, scopes))) {
            if (++iter > MAX_LOOP_ITERATIONS) {
              throw new Error(`For loop exceeded ${MAX_LOOP_ITERATIONS} iterations`);
            }
            this.execStmt(stmt.body, scopes);
            if (stmt.update) this.evalExpr(stmt.update, scopes);
          }
        } finally {
          scopes.pop();
        }
        return;
      }
      case "return": {
        const val = stmt.value ? this.evalExpr(stmt.value, scopes) : 0;
        throw new ReturnSignal(val);
      }
    }
  }

  private isTruthy(val: ArduinoVal): boolean {
    if (typeof val === "number") return val !== 0;
    return val.length > 0;
  }

  private lookupVar(name: string, scopes: Array<Map<string, ArduinoVal>>): ArduinoVal | undefined {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) return scopes[i]!.get(name)!;
    }
    if (this.sketchGlobals.has(name)) return this.sketchGlobals.get(name)!;
    return undefined;
  }

  private assignVar(name: string, value: ArduinoVal, scopes: Array<Map<string, ArduinoVal>>): void {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) {
        scopes[i]!.set(name, value);
        return;
      }
    }
    if (this.sketchGlobals.has(name)) {
      if (this.sketchConsts.has(name)) {
        throw new Error(`Cannot reassign const variable '${name}'`);
      }
      this.sketchGlobals.set(name, value);
      return;
    }
    const targetScope = scopes.length > 0 ? scopes[scopes.length - 1]! : this.sketchGlobals;
    targetScope.set(name, value);
  }

  private evalExpr(expr: ExprNode, scopes: Array<Map<string, ArduinoVal>>): ArduinoVal {
    switch (expr.kind) {
      case "literal":
        return expr.value;
      case "ident": {
        const found = this.lookupVar(expr.name, scopes);
        if (found !== undefined) return found;
        switch (expr.name) {
          case "HIGH":
          case "true":
          case "OUTPUT":
          case "WHITE":
          case "SSD1306_WHITE":
            return 1;
          case "LOW":
          case "false":
          case "INPUT":
          case "BLACK":
          case "SSD1306_BLACK":
            return 0;
          case "INPUT_PULLUP":
            return 2;
          case "LED_BUILTIN":
            return this.pinToNet.has("13") ? 13 : "LED_BUILTIN";
          default:
            // Allow pin symbols such as D2, GPIO13, A0, GP4 directly
            if (this.pinToNet.has(expr.name) || this.pinToNet.has(expr.name.toUpperCase())) {
              return expr.name;
            }
            return 0;
        }
      }
      case "unary": {
        const arg = this.evalExpr(expr.arg, scopes);
        if (expr.op === "!") return this.isTruthy(arg) ? 0 : 1;
        if (expr.op === "-") return -Number(arg);
        return +Number(arg);
      }
      case "assign": {
        const rhs = this.evalExpr(expr.value, scopes);
        if (expr.op === "=") {
          this.assignVar(expr.name, rhs, scopes);
          return rhs;
        }
        const cur = this.lookupVar(expr.name, scopes) ?? 0;
        const next =
          expr.op === "+="
            ? typeof cur === "string" || typeof rhs === "string"
              ? `${cur}${rhs}`
              : Number(cur) + Number(rhs)
            : Number(cur) - Number(rhs);
        this.assignVar(expr.name, next, scopes);
        return next;
      }
      case "postfix": {
        const cur = Number(this.lookupVar(expr.name, scopes) ?? 0);
        const next = expr.op === "++" ? cur + 1 : cur - 1;
        this.assignVar(expr.name, next, scopes);
        return cur;
      }
      case "binary": {
        if (expr.op === "&&") {
          return this.isTruthy(this.evalExpr(expr.left, scopes)) && this.isTruthy(this.evalExpr(expr.right, scopes))
            ? 1
            : 0;
        }
        if (expr.op === "||") {
          return this.isTruthy(this.evalExpr(expr.left, scopes)) || this.isTruthy(this.evalExpr(expr.right, scopes))
            ? 1
            : 0;
        }
        const l = this.evalExpr(expr.left, scopes);
        const r = this.evalExpr(expr.right, scopes);
        switch (expr.op) {
          case "==":
            return l === r ? 1 : 0;
          case "!=":
            return l !== r ? 1 : 0;
          case "<":
            return Number(l) < Number(r) ? 1 : 0;
          case "<=":
            return Number(l) <= Number(r) ? 1 : 0;
          case ">":
            return Number(l) > Number(r) ? 1 : 0;
          case ">=":
            return Number(l) >= Number(r) ? 1 : 0;
          case "+":
            return typeof l === "string" || typeof r === "string" ? `${l}${r}` : Number(l) + Number(r);
          case "-":
            return Number(l) - Number(r);
          case "*":
            return Number(l) * Number(r);
          case "/":
            return Number(r) === 0 ? 0 : Math.trunc(Number(l) / Number(r));
          case "%":
            return Number(r) === 0 ? 0 : Number(l) % Number(r);
          default:
            return 0;
        }
      }
      case "call": {
        const args = expr.args.map((a) => this.evalExpr(a, scopes));
        return this.evalCall(expr.object, expr.callee, args);
      }
    }
  }

  private evalCall(obj: string | undefined, callee: string, args: ArduinoVal[]): ArduinoVal {
    if (obj === "Serial") {
      if (callee === "println") {
        this.apiSerialPrintln(args.length > 0 ? String(args[0]) : "");
      } else if (callee === "print" && args.length > 0) {
        this.apiSerialPrintln(String(args[0]));
      }
      return 0;
    }

    if (obj === "display" || obj === "oled") {
      switch (callee) {
        case "begin":
          return 1;
        case "clearDisplay":
          this.apiClearDisplay();
          return 0;
        case "drawPixel":
          this.apiDrawPixel(Number(args[0] ?? 0), Number(args[1] ?? 0), Number(args[2] ?? 1));
          return 0;
        case "print":
          if (args.length > 0) this.apiDisplayPrint(String(args[0]), false);
          return 0;
        case "println":
          this.apiDisplayPrint(args.length > 0 ? String(args[0]) : "", true);
          return 0;
        case "setCursor":
          if (this.oled) {
            this.oled.cursorX = Math.max(0, Math.floor(Number(args[0] ?? 0)));
            this.oled.cursorY = Math.max(0, Math.floor(Number(args[1] ?? 0)));
          }
          return 0;
        default:
          return 0;
      }
    }

    switch (callee) {
      case "pinMode": {
        const pin = args[0] ?? 0;
        const mode = Number(args[1] ?? 0);
        this.apiPinMode(pin, mode);
        return 0;
      }
      case "digitalWrite": {
        this.apiDigitalWrite(args[0] ?? 0, Number(args[1] ?? 0));
        return 0;
      }
      case "digitalRead":
        return this.apiDigitalRead(args[0] ?? 0);
      case "analogWrite": {
        this.apiAnalogWrite(args[0] ?? 0, Number(args[1] ?? 0));
        return 0;
      }
      case "delay": {
        this.apiDelay(Number(args[0] ?? 0));
        return 0;
      }
      case "delayMicroseconds": {
        const us = Math.max(0, Math.round(Number(args[0] ?? 0)));
        this.timeUs += us;
        this.cycleDelayAccumUs += us;
        return 0;
      }
      case "millis":
        return Math.floor(this.timeUs / 1000);
      case "micros":
        return this.timeUs;
      default: {
        const userFn = this.parsedSketch?.functions.get(callee);
        if (userFn) {
          const fnScope = new Map<string, ArduinoVal>();
          userFn.params.forEach((p, idx) => {
            fnScope.set(p, args[idx] ?? 0);
          });
          try {
            this.execStmt(userFn.body, [fnScope]);
          } catch (err) {
            if (err instanceof ReturnSignal) {
              return err.returnValue;
            }
            throw err;
          }
        }
        return 0;
      }
    }
  }
}
