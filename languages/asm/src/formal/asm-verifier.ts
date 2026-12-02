// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Abstract Interpretation & Symbolic Equivalence Verifier for Assembly (`@modelscript/asm`).
 *
 * Uses `@modelscript/runtime` abstract domains:
 *  - `KnownBitsDomain` (`KnownBitsValue`, `KnownBitsEnv`): tracks register bitmasks
 *    (`mov`, `and`, `or`, `xor`, `shl`, `shr`, `add`, `sub`, `lea`), constant/masked
 *    register values, and 16-byte stack pointer (`rsp`/`sp`) alignment invariants.
 *  - `TypestateDomain` (`TypestateProtocol`, `TypestateState`): enforces
 *    - `ASM_IRQ_PROTOCOL`: `cli`/`cpsid` vs `sti`/`cpsie` balance on procedure exit (`ret`/`bx lr`).
 *    - `ASM_STACK_PROTOCOL` & `ASM_CALLEE_SAVED_PROTOCOL`: stack frame delta balance
 *      (`push`/`pop`, `sub`/`add rsp`, `enter`/`leave`, `stp`/`ldp`) and System V / AAPCS
 *      callee-saved register preservation (`rbx`, `rbp`, `r12`-`r15`; `r4`-`r11`, `x19`-`x29`).
 *  - Stack bounds safety (`ASM_STACK_OOB`): detects out-of-frame `[rbp - offset]` and
 *    red-zone-exceeding `[rsp - offset]` / `[sp, #-offset]` memory dereferences.
 *  - Symbolic linear arithmetic kernel extraction (`extractAsmKernelExpr`) for
 *    equivalence verification (`msx verify --equiv kernel.c kernel.s`).
 */

import {
  KnownBitsDomain,
  KnownBitsEnv,
  KnownBitsValue,
  TypestateDomain,
  type TypestateProtocol,
  type TypestateState,
} from "@modelscript/runtime";

// =============================================================================
// Public Types
// =============================================================================

export type AsmFormalDiagnosticCode =
  "ASM_STACK_IMBALANCE" | "ASM_IRQ_UNBALANCED" | "ASM_STACK_ALIGNMENT" | "ASM_CALLEE_SAVED_CLOBBER" | "ASM_STACK_OOB";

export interface AsmFormalDiagnostic {
  code: AsmFormalDiagnosticCode;
  severity: "error" | "warning";
  line: number;
  message: string;
  procName?: string | undefined;
}

export interface AsmVerificationResult {
  verified: boolean;
  instructionsChecked: number;
  diagnostics: AsmFormalDiagnostic[];
}

export interface AsmKernelExprResult {
  outputExpr: string;
  inputs: string[];
}

// =============================================================================
// Typestate Protocols
// =============================================================================

function buildTransitionMap(
  entries: readonly { from: readonly string[]; op: string; to: string | readonly string[] }[],
): ReadonlyMap<string, readonly { from: ReadonlySet<string>; op: string; to: string | readonly string[] }[]> {
  const map = new Map<string, { from: ReadonlySet<string>; op: string; to: string | readonly string[] }[]>();
  for (const e of entries) {
    const tr = { from: new Set(e.from), op: e.op, to: e.to };
    const list = map.get(e.op);
    if (list) {
      list.push(tr);
    } else {
      map.set(e.op, [tr]);
    }
  }
  return map;
}

export const ASM_IRQ_PROTOCOL: TypestateProtocol = {
  name: "ASM_IRQ_PROTOCOL",
  states: ["enabled", "disabled"],
  initialState: "enabled",
  terminalStates: new Set(["enabled"]),
  transitions: buildTransitionMap([
    { from: ["enabled", "disabled"], op: "disable", to: "disabled" },
    { from: ["disabled", "enabled"], op: "enable", to: "enabled" },
  ]),
  leakRule: "ASM_IRQ_UNBALANCED",
  leakMessage: (_resourceId, activeStates) =>
    `Procedure returns with interrupts disabled (IRQ state: ${activeStates.join(", ")}). Missing 'sti'/'cpsie' before return.`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => ({
    rule: "ASM_IRQ_UNBALANCED",
    message: () => `Invalid IRQ transition '${op}' in state '${fromState}'.`,
  }),
};

export const ASM_STACK_PROTOCOL: TypestateProtocol = {
  name: "ASM_STACK_PROTOCOL",
  states: ["balanced", "allocated", "underflow", "unbalanced"],
  initialState: "balanced",
  terminalStates: new Set(["balanced"]),
  transitions: buildTransitionMap([
    { from: ["balanced", "allocated", "underflow", "unbalanced"], op: "balance", to: "balanced" },
    { from: ["balanced", "allocated", "underflow", "unbalanced"], op: "allocate", to: "allocated" },
    { from: ["balanced", "allocated", "underflow", "unbalanced"], op: "underflow", to: "underflow" },
    { from: ["balanced", "allocated", "underflow", "unbalanced"], op: "unbalance", to: "unbalanced" },
  ]),
  leakRule: "ASM_STACK_IMBALANCE",
  leakMessage: (_resourceId, activeStates) =>
    `Procedure returns with unbalanced stack frame (state: ${activeStates.join(", ")}).`,
};

export const ASM_CALLEE_SAVED_PROTOCOL: TypestateProtocol = {
  name: "ASM_CALLEE_SAVED_PROTOCOL",
  states: ["pristine", "saved", "dirty_saved", "restored", "clobbered"],
  initialState: "pristine",
  terminalStates: new Set(["pristine", "restored"]),
  transitions: buildTransitionMap([
    { from: ["pristine", "restored", "saved", "dirty_saved"], op: "save", to: "saved" },
    { from: ["saved", "dirty_saved"], op: "mutate", to: "dirty_saved" },
    { from: ["clobbered"], op: "mutate", to: "clobbered" },
    { from: ["saved", "dirty_saved"], op: "restore", to: "restored" },
    { from: ["clobbered"], op: "restore", to: "clobbered" },
  ]),
  leakRule: "ASM_CALLEE_SAVED_CLOBBER",
  leakMessage: (resourceId, activeStates) => {
    const reg = resourceId.replace(/^reg:/, "");
    return `Callee-saved register '${reg}' was not restored before return (state: ${activeStates.join(", ")}).`;
  },
  invalidOpDiagnostic: (resourceId, fromState, op) => {
    const reg = resourceId.replace(/^reg:/, "");
    if (op === "mutate") {
      return {
        rule: "ASM_CALLEE_SAVED_CLOBBER",
        message: () =>
          `Callee-saved register '${reg}' clobbered in state '${fromState}' without prior 'push'/'stp' save.`,
      };
    }
    if (op === "restore") {
      return {
        rule: "ASM_CALLEE_SAVED_CLOBBER",
        message: () => `Restored callee-saved register '${reg}' via 'pop'/'ldp' without a matching prior save.`,
      };
    }
    return {
      rule: "ASM_CALLEE_SAVED_CLOBBER",
      message: () => `Callee-saved register '${reg}' protocol violation on '${op}' from '${fromState}'.`,
    };
  },
};

// =============================================================================
// Architecture & Register Tables
// =============================================================================

type AsmArch = "x86_64" | "aarch64" | "arm32";

const X86_REG_MAP: Readonly<Record<string, string>> = {
  rax: "rax",
  eax: "rax",
  ax: "rax",
  al: "rax",
  ah: "rax",
  rbx: "rbx",
  ebx: "rbx",
  bx: "rbx",
  bl: "rbx",
  bh: "rbx",
  rcx: "rcx",
  ecx: "rcx",
  cx: "rcx",
  cl: "rcx",
  ch: "rcx",
  rdx: "rdx",
  edx: "rdx",
  dx: "rdx",
  dl: "rdx",
  dh: "rdx",
  rsi: "rsi",
  esi: "rsi",
  si: "rsi",
  sil: "rsi",
  rdi: "rdi",
  edi: "rdi",
  di: "rdi",
  dil: "rdi",
  rbp: "rbp",
  ebp: "rbp",
  bp: "rbp",
  bpl: "rbp",
  rsp: "rsp",
  esp: "rsp",
  sp: "rsp",
  spl: "rsp",
  r8: "r8",
  r8d: "r8",
  r8w: "r8",
  r8b: "r8",
  r9: "r9",
  r9d: "r9",
  r9w: "r9",
  r9b: "r9",
  r10: "r10",
  r10d: "r10",
  r10w: "r10",
  r10b: "r10",
  r11: "r11",
  r11d: "r11",
  r11w: "r11",
  r11b: "r11",
  r12: "r12",
  r12d: "r12",
  r12w: "r12",
  r12b: "r12",
  r13: "r13",
  r13d: "r13",
  r13w: "r13",
  r13b: "r13",
  r14: "r14",
  r14d: "r14",
  r14w: "r14",
  r14b: "r14",
  r15: "r15",
  r15d: "r15",
  r15w: "r15",
  r15b: "r15",
};

const X86_CALLEE_SAVED = new Set(["rbx", "rbp", "r12", "r13", "r14", "r15"]);
const X86_CALLER_SAVED = new Set(["rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11"]);

const AARCH64_CALLEE_SAVED = new Set(["x19", "x20", "x21", "x22", "x23", "x24", "x25", "x26", "x27", "x28", "x29"]);
const AARCH64_CALLER_SAVED = new Set([
  "x0",
  "x1",
  "x2",
  "x3",
  "x4",
  "x5",
  "x6",
  "x7",
  "x8",
  "x9",
  "x10",
  "x11",
  "x12",
  "x13",
  "x14",
  "x15",
  "x16",
  "x17",
  "x18",
]);

const ARM32_CALLEE_SAVED = new Set(["r4", "r5", "r6", "r7", "r8", "r9", "r10", "r11"]);
const ARM32_CALLER_SAVED = new Set(["r0", "r1", "r2", "r3", "r12"]);

const DIRECTIVE_KEYWORDS = new Set([
  "section",
  "segment",
  "global",
  "globl",
  "extern",
  "bits",
  "default",
  "use64",
  "use32",
  "db",
  "dw",
  "dd",
  "dq",
  "resb",
  "resw",
  "resd",
  "resq",
  "equ",
  "align",
]);

const KNOWN_MNEMONICS = new Set([
  "mov",
  "movq",
  "movl",
  "movw",
  "movb",
  "movzx",
  "movsx",
  "movsxd",
  "cdqe",
  "sxtw",
  "lea",
  "add",
  "sub",
  "imul",
  "mul",
  "idiv",
  "div",
  "inc",
  "dec",
  "neg",
  "not",
  "mvn",
  "and",
  "or",
  "orr",
  "xor",
  "eor",
  "shl",
  "sal",
  "shr",
  "sar",
  "lsl",
  "lsr",
  "asr",
  "push",
  "pop",
  "pushf",
  "popf",
  "pushfq",
  "popfq",
  "enter",
  "leave",
  "stp",
  "ldp",
  "str",
  "ldr",
  "sturb",
  "ldurb",
  "cmp",
  "test",
  "tst",
  "xchg",
  "call",
  "bl",
  "blr",
  "ret",
  "retq",
  "retn",
  "iret",
  "iretq",
  "eret",
  "bx",
  "cli",
  "sti",
  "cpsid",
  "cpsie",
  "nop",
  "hlt",
  "syscall",
  "svc",
  "jmp",
  "je",
  "jne",
  "jz",
  "jnz",
  "jg",
  "jge",
  "jl",
  "jle",
  "ja",
  "jae",
  "jb",
  "jbe",
  "js",
  "jns",
  "jo",
  "jno",
  "loop",
  "loope",
  "loopne",
  "b",
  "beq",
  "bne",
  "blt",
  "ble",
  "bgt",
  "bge",
  "b.eq",
  "b.ne",
  "b.lt",
  "b.le",
  "b.gt",
  "b.ge",
  "cbz",
  "cbnz",
  "tbz",
  "tbnz",
  "adrp",
  "adr",
]);

const JUMP_MNEMONICS = new Set([
  "jmp",
  "je",
  "jne",
  "jz",
  "jnz",
  "jg",
  "jge",
  "jl",
  "jle",
  "ja",
  "jae",
  "jb",
  "jbe",
  "js",
  "jns",
  "jo",
  "jno",
  "loop",
  "loope",
  "loopne",
  "b",
  "beq",
  "bne",
  "blt",
  "ble",
  "bgt",
  "bge",
  "b.eq",
  "b.ne",
  "b.lt",
  "b.le",
  "b.gt",
  "b.ge",
  "cbz",
  "cbnz",
  "tbz",
  "tbnz",
]);

const CONDITIONAL_JUMP_MNEMONICS = new Set([
  "je",
  "jne",
  "jz",
  "jnz",
  "jg",
  "jge",
  "jl",
  "jle",
  "ja",
  "jae",
  "jb",
  "jbe",
  "js",
  "jns",
  "jo",
  "jno",
  "loop",
  "loope",
  "loopne",
  "beq",
  "bne",
  "blt",
  "ble",
  "bgt",
  "bge",
  "b.eq",
  "b.ne",
  "b.lt",
  "b.le",
  "b.gt",
  "b.ge",
  "cbz",
  "cbnz",
  "tbz",
  "tbnz",
]);

// =============================================================================
// Parsing Helpers
// =============================================================================

interface ParsedInstruction {
  line: number;
  mnemonic: string;
  operands: string[];
  raw: string;
}

interface ParsedItem {
  line: number;
  label?: string;
  instr?: ParsedInstruction;
}

interface ParsedMemOperand {
  baseReg?: string;
  indexReg?: string;
  scale: number;
  indexSign: 1 | -1;
  disp: bigint;
  preIndex: boolean;
  postIndex: boolean;
  raw: string;
}

function stripBlockComments(source: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const rawLine of source.split(/\r?\n/)) {
    let line = "";
    let i = 0;
    while (i < rawLine.length) {
      if (inBlock) {
        const closeIdx = rawLine.indexOf("*/", i);
        if (closeIdx === -1) {
          i = rawLine.length;
        } else {
          inBlock = false;
          i = closeIdx + 2;
        }
      } else {
        const openIdx = rawLine.indexOf("/*", i);
        if (openIdx === -1) {
          line += rawLine.slice(i);
          break;
        } else {
          line += rawLine.slice(i, openIdx);
          inBlock = true;
          i = openIdx + 2;
        }
      }
    }
    out.push(line);
  }
  return out;
}

function stripLineComment(rawLine: string): string {
  let line = rawLine;
  const trimmed = line.trim();
  if (trimmed.startsWith("#")) return "";

  const semiIdx = line.indexOf(";");
  if (semiIdx !== -1) line = line.slice(0, semiIdx);

  const slashIdx = line.indexOf("//");
  if (slashIdx !== -1) line = line.slice(0, slashIdx);

  // Strip trailing GAS `# comment` without stripping ARM `#16` / `#-8` / `#0x10` immediates.
  line = line.replace(/\s+#(?![+-]?(?:\d|0x|0b|:)).*$/i, "");
  return line.trim();
}

function splitOperands(text: string): string[] {
  const result: string[] = [];
  let cur = "";
  let bracketDepth = 0;
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;

    if (ch === "," && bracketDepth === 0 && braceDepth === 0 && parenDepth === 0) {
      const part = cur.trim();
      if (part.length > 0) result.push(part);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail.length > 0) result.push(tail);
  return result;
}

function parseAssemblyItems(source: string): { items: ParsedItem[]; globalSymbols: Set<string> } {
  const lines = stripBlockComments(source);
  const items: ParsedItem[] = [];
  const globalSymbols = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    let cleaned = stripLineComment(lines[i] ?? "");
    if (!cleaned) continue;

    // Handle directives
    if (cleaned.startsWith(".")) {
      const mGlobal = /^\.(?:globl|global)\s+([A-Za-z_.$?@][A-Za-z0-9_.$?@]*)/i.exec(cleaned);
      if (mGlobal && mGlobal[1]) {
        globalSymbols.add(mGlobal[1]);
        continue;
      }
      const mType = /^\.type\s+([A-Za-z_.$?@][A-Za-z0-9_.$?@]*)\s*,\s*@function/i.exec(cleaned);
      if (mType && mType[1]) {
        globalSymbols.add(mType[1]);
        continue;
      }
      // Local label `.L1:`
      const mLocalLabel = /^(\.[A-Za-z0-9_.$?@]+):(?:\s*(.*))?$/.exec(cleaned);
      if (mLocalLabel && mLocalLabel[1]) {
        const label = mLocalLabel[1];
        const rest = (mLocalLabel[2] ?? "").trim();
        if (rest) {
          const instr = parseInstructionText(rest, lineNo);
          if (instr) {
            items.push({ line: lineNo, label, instr });
          } else {
            items.push({ line: lineNo, label });
          }
        } else {
          items.push({ line: lineNo, label });
        }
      }
      continue;
    }

    // MASM proc/endp
    const mProc = /^([A-Za-z_][A-Za-z0-9_]*)\s+proc\b/i.exec(cleaned);
    if (mProc && mProc[1]) {
      globalSymbols.add(mProc[1]);
      items.push({ line: lineNo, label: mProc[1] });
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*\s+endp\b/i.test(cleaned)) {
      continue;
    }

    // Label prefix `foo:`
    let label: string | undefined;
    const mLabel = /^([A-Za-z_.$?@0-9][A-Za-z0-9_.$?@]*):(?:\s*(.*))?$/.exec(cleaned);
    if (mLabel && mLabel[1]) {
      label = mLabel[1];
      cleaned = (mLabel[2] ?? "").trim();
      if (!cleaned) {
        items.push({ line: lineNo, label });
        continue;
      }
    }

    // Check NASM global/section directives
    const firstWord = (cleaned.split(/\s+/)[0] ?? "").toLowerCase();
    if (firstWord === "global" || firstWord === "extern") {
      const sym = cleaned
        .slice(firstWord.length)
        .trim()
        .split(/[\s,]+/)[0];
      if (sym) globalSymbols.add(sym);
      continue;
    }
    if (DIRECTIVE_KEYWORDS.has(firstWord)) {
      if (label) items.push({ line: lineNo, label });
      continue;
    }

    const instr = parseInstructionText(cleaned, lineNo);
    if (instr) {
      items.push(label ? { line: lineNo, label, instr } : { line: lineNo, instr });
    } else if (label) {
      items.push({ line: lineNo, label });
    }
  }

  return { items, globalSymbols };
}

function parseInstructionText(text: string, line: number): ParsedInstruction | null {
  const m = /^([A-Za-z][A-Za-z0-9_.]*)(?:\s+(.*))?$/.exec(text.trim());
  if (!m || !m[1]) return null;
  const mnemonic = m[1].toLowerCase();
  if (!KNOWN_MNEMONICS.has(mnemonic)) return null;
  const opStr = (m[2] ?? "").trim();
  const operands = opStr.length > 0 ? splitOperands(opStr) : [];
  return { line, mnemonic, operands, raw: text };
}

function parseImmediate(raw: string): bigint | null {
  let s = raw.trim();
  if (s.startsWith("#") || s.startsWith("$")) {
    s = s.slice(1).trim();
  }
  if (/^[+-]?0x[0-9a-f]+$/i.test(s)) {
    return BigInt(s);
  }
  if (/^[+-]?0b[01]+$/i.test(s)) {
    const neg = s.startsWith("-");
    const digits = s.replace(/^[+-]?0b/i, "");
    const val = BigInt(`0b${digits}`);
    return neg ? -val : val;
  }
  if (/^[+-]?\d+$/.test(s)) {
    return BigInt(s);
  }
  return null;
}

function detectArch(items: readonly ParsedItem[]): AsmArch {
  let sawBl = false;
  for (const item of items) {
    const instr = item.instr;
    if (!instr) continue;
    const mn = instr.mnemonic;
    if (
      mn === "stp" ||
      mn === "ldp" ||
      mn === "blr" ||
      mn === "cbz" ||
      mn === "cbnz" ||
      mn === "adrp" ||
      mn.startsWith("b.")
    ) {
      return "aarch64";
    }
    if (mn === "cpsid" || mn === "cpsie" || mn === "bx") {
      return "arm32";
    }
    if (mn === "bl") {
      sawBl = true;
    }
    for (const op of instr.operands) {
      const lower = op.toLowerCase();
      if (/\b(?:x|w)(?:[0-9]|[12][0-9]|30|zr)\b/.test(lower)) {
        return "aarch64";
      }
      if (/\br[0-7]\b/.test(lower) || /\{.*\b(?:r[0-9]|lr|pc)\b/.test(lower)) {
        return "arm32";
      }
      if (/\b(?:rax|rbx|rcx|rdx|rsi|rdi|rbp|rsp|eax|ebx|ecx|edx|esi|edi|ebp|esp)\b/.test(lower)) {
        return "x86_64";
      }
    }
  }
  return sawBl ? "aarch64" : "x86_64";
}

function canonicalReg(raw: string, arch: AsmArch): string | null {
  let s = raw.trim().toLowerCase();
  if (s.startsWith("%")) s = s.slice(1);

  if (arch === "x86_64") {
    return X86_REG_MAP[s] ?? null;
  }

  if (arch === "aarch64") {
    if (s === "sp") return "sp";
    if (s === "fp") return "x29";
    if (s === "lr") return "x30";
    if (s === "xzr" || s === "wzr") return "xzr";
    const m = /^[xw]([0-9]|[12][0-9]|30)$/.exec(s);
    if (m && m[1]) return `x${m[1]}`;
    return null;
  }

  // arm32
  if (s === "sp" || s === "r13") return "sp";
  if (s === "lr" || s === "r14") return "lr";
  if (s === "pc" || s === "r15") return "pc";
  if (s === "fp") return "r11";
  const m = /^r([0-9]|1[0-2])$/.exec(s);
  if (m && m[1]) return `r${m[1]}`;
  return null;
}

function isZeroReg(raw: string, arch: AsmArch): boolean {
  return arch === "aarch64" && /^(?:xzr|wzr)$/i.test(raw.trim());
}

function stripMemQualifier(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:qword|dword|word|byte|xmmword|ymmword|tbyte)\s+(?:ptr\s+)?/i, "")
    .replace(/^ptr\s+/i, "")
    .trim();
}

function parseMemOperand(raw: string, arch: AsmArch, postImmOperand?: string): ParsedMemOperand | null {
  const cleaned = stripMemQualifier(raw);
  const preIndex = cleaned.endsWith("]!");
  const innerMatch = /^\[(.+)\](?:!)?$/.exec(cleaned);
  if (!innerMatch || !innerMatch[1]) return null;

  const inner = innerMatch[1].trim();
  let postIndex = false;
  let extraPostDisp = 0n;
  if (postImmOperand !== undefined) {
    const imm = parseImmediate(postImmOperand);
    if (imm !== null) {
      postIndex = true;
      extraPostDisp = imm;
    }
  }

  // ARM style `[base, #imm]` or `[base, reg]`
  if (inner.includes(",")) {
    const parts = inner.split(",").map((p) => p.trim());
    const baseReg = parts[0] ? (canonicalReg(parts[0], arch) ?? undefined) : undefined;
    let disp = extraPostDisp;
    let indexReg: string | undefined;
    let indexSign: 1 | -1 = 1;
    let scale = 1;
    if (parts[1]) {
      const imm = parseImmediate(parts[1]);
      if (imm !== null) {
        disp += imm;
      } else {
        let idxTok = parts[1];
        if (idxTok.startsWith("-")) {
          indexSign = -1;
          idxTok = idxTok.slice(1).trim();
        }
        const reg = canonicalReg(idxTok, arch);
        if (reg) indexReg = reg;
      }
    }
    if (parts[2]) {
      const lslMatch = /^lsl\s+#?(\d+)$/i.exec(parts[2]);
      if (lslMatch && lslMatch[1]) {
        scale = 1 << Number(lslMatch[1]);
      }
    }
    return {
      ...(baseReg ? { baseReg } : {}),
      ...(indexReg ? { indexReg } : {}),
      scale,
      indexSign,
      disp,
      preIndex,
      postIndex,
      raw: cleaned,
    };
  }

  // x86-64 Intel style `[base + index*scale + disp]` or `[rbp - 16]`
  const normalized = inner.replace(/\s+/g, "").replace(/-/g, "+-");
  const terms = normalized.split("+").filter((t) => t.length > 0);
  let baseReg: string | undefined;
  let indexReg: string | undefined;
  let scale = 1;
  let indexSign: 1 | -1 = 1;
  let disp = extraPostDisp;

  for (const term of terms) {
    const neg = term.startsWith("-");
    const body = neg ? term.slice(1) : term;
    if (!body) continue;

    const imm = parseImmediate(term);
    if (imm !== null) {
      disp += imm;
      continue;
    }

    const mulParts = body.split("*");
    if (mulParts.length === 2 && mulParts[0] && mulParts[1]) {
      const r0 = canonicalReg(mulParts[0], arch);
      const s1 = parseImmediate(mulParts[1]);
      const r1 = canonicalReg(mulParts[1], arch);
      const s0 = parseImmediate(mulParts[0]);
      if (r0 && s1 !== null) {
        indexReg = r0;
        scale = Number(s1);
        indexSign = neg ? -1 : 1;
        continue;
      }
      if (r1 && s0 !== null) {
        indexReg = r1;
        scale = Number(s0);
        indexSign = neg ? -1 : 1;
        continue;
      }
    }

    const reg = canonicalReg(body, arch);
    if (reg) {
      if (!neg && baseReg === undefined) {
        baseReg = reg;
      } else if (!neg && indexReg === undefined) {
        indexReg = reg;
        scale = 1;
        indexSign = 1;
      } else if (neg && indexReg === undefined) {
        indexReg = reg;
        scale = 1;
        indexSign = -1;
      }
    }
  }

  return {
    ...(baseReg ? { baseReg } : {}),
    ...(indexReg ? { indexReg } : {}),
    scale,
    indexSign,
    disp,
    preIndex,
    postIndex,
    raw: cleaned,
  };
}

function getCalleeSavedSet(arch: AsmArch): ReadonlySet<string> {
  if (arch === "aarch64") return AARCH64_CALLEE_SAVED;
  if (arch === "arm32") return ARM32_CALLEE_SAVED;
  return X86_CALLEE_SAVED;
}

function getCallerSavedSet(arch: AsmArch): ReadonlySet<string> {
  if (arch === "aarch64") return AARCH64_CALLER_SAVED;
  if (arch === "arm32") return ARM32_CALLER_SAVED;
  return X86_CALLER_SAVED;
}

function getStackReg(arch: AsmArch): string {
  return arch === "x86_64" ? "rsp" : "sp";
}

function getFrameReg(arch: AsmArch): string {
  if (arch === "aarch64") return "x29";
  if (arch === "arm32") return "r11";
  return "rbp";
}

// =============================================================================
// Procedure Segmentation & CFG Construction
// =============================================================================

interface ProcedureUnit {
  name?: string | undefined;
  arch: AsmArch;
  items: ParsedItem[];
}

interface BasicBlock {
  id: number;
  label?: string | undefined;
  instructions: ParsedInstruction[];
  succs: number[];
}

function splitIntoProcedures(items: readonly ParsedItem[], globalSymbols: ReadonlySet<string>): ProcedureUnit[] {
  const arch = detectArch(items);
  // Collect all jump targets referenced in the file
  const jumpTargets = new Set<string>();
  for (const item of items) {
    const instr = item.instr;
    if (!instr) continue;
    if (JUMP_MNEMONICS.has(instr.mnemonic)) {
      const target = instr.operands[instr.operands.length - 1]?.trim();
      if (target) jumpTargets.add(target);
    }
  }

  const procs: ProcedureUnit[] = [];
  let cur: { name?: string | undefined; items: ParsedItem[]; sawReturn: boolean } | null = null;

  for (const item of items) {
    const lbl = item.label;
    const isLocalLabel = lbl !== undefined && (lbl.startsWith(".") || /^\d+$/.test(lbl));

    if (lbl !== undefined && !isLocalLabel) {
      const startsNewProc =
        cur === null || (cur.items.length > 0 && (globalSymbols.has(lbl) || (cur.sawReturn && !jumpTargets.has(lbl))));
      if (startsNewProc) {
        if (cur && cur.items.length > 0) {
          procs.push({ name: cur.name, arch, items: cur.items });
        }
        cur = { name: lbl, items: [], sawReturn: false };
      } else if (cur && cur.name === undefined && cur.items.every((it) => it.instr === undefined)) {
        cur.name = lbl;
      }
    }

    if (cur === null) {
      cur = { name: undefined, items: [], sawReturn: false };
    }
    cur.items.push(item);

    if (item.instr) {
      const mn = item.instr.mnemonic;
      if (mn === "ret" || mn === "retq" || mn === "retn" || mn === "iret" || mn === "iretq" || mn === "eret") {
        cur.sawReturn = true;
      } else if (mn === "bx" && (item.instr.operands[0] ?? "").trim().toLowerCase() === "lr") {
        cur.sawReturn = true;
      } else if (mn === "pop" && /^\{.*\bpc\b.*\}$/i.test(item.instr.operands[0] ?? "")) {
        cur.sawReturn = true;
      }
    }
  }

  if (cur && cur.items.length > 0) {
    procs.push({ name: cur.name, arch, items: cur.items });
  }

  return procs;
}

function isReturnInstruction(instr: ParsedInstruction): boolean {
  const mn = instr.mnemonic;
  if (mn === "ret" || mn === "retq" || mn === "retn" || mn === "iret" || mn === "iretq" || mn === "eret") {
    return true;
  }
  if (mn === "bx" && (instr.operands[0] ?? "").trim().toLowerCase() === "lr") {
    return true;
  }
  if (mn === "pop" && /^\{.*\bpc\b.*\}$/i.test(instr.operands[0] ?? "")) {
    return true;
  }
  return false;
}

function buildProcCfg(proc: ProcedureUnit): BasicBlock[] {
  const blocks: BasicBlock[] = [];
  const labelToBlock = new Map<string, number>();

  let currentBlock: BasicBlock = { id: 0, instructions: [], succs: [] };

  const flushBlock = (): void => {
    if (currentBlock.instructions.length > 0 || currentBlock.label !== undefined) {
      blocks.push(currentBlock);
      currentBlock = { id: blocks.length, instructions: [], succs: [] };
    }
  };

  for (const item of proc.items) {
    if (item.label !== undefined) {
      if (currentBlock.instructions.length > 0 || currentBlock.label !== undefined) {
        flushBlock();
      }
      currentBlock.label = item.label;
      labelToBlock.set(item.label, currentBlock.id);
    }
    if (item.instr) {
      currentBlock.instructions.push(item.instr);
      const mn = item.instr.mnemonic;
      if (JUMP_MNEMONICS.has(mn) || isReturnInstruction(item.instr)) {
        flushBlock();
      }
    }
  }
  flushBlock();

  if (blocks.length === 0) return blocks;

  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i];
    if (!blk) continue;
    const last = blk.instructions[blk.instructions.length - 1];
    if (!last) {
      if (i + 1 < blocks.length) blk.succs.push(i + 1);
      continue;
    }
    if (isReturnInstruction(last)) {
      continue;
    }
    if (JUMP_MNEMONICS.has(last.mnemonic)) {
      const targetName = last.operands[last.operands.length - 1]?.trim();
      const targetId = targetName ? labelToBlock.get(targetName) : undefined;
      if (targetId !== undefined) {
        blk.succs.push(targetId);
      }
      if (CONDITIONAL_JUMP_MNEMONICS.has(last.mnemonic) && i + 1 < blocks.length) {
        blk.succs.push(i + 1);
      }
      continue;
    }
    if (i + 1 < blocks.length) {
      blk.succs.push(i + 1);
    }
  }

  return blocks;
}

// =============================================================================
// Abstract State & Transfer Functions
// =============================================================================

interface ProcState {
  kb: KnownBitsEnv;
  ts: TypestateState;
  stackDelta: number | "top";
  rbpOffsetFromEntry: number | "top" | null;
}

function createInitialProcState(arch: AsmArch, kbDomain: KnownBitsDomain, tsDomain: TypestateDomain): ProcState {
  let kb = kbDomain.top();
  const spReg = getStackReg(arch);
  if (arch === "x86_64") {
    // System V / x64 ABI entry: return address (8 bytes) pushed onto 16-byte aligned stack -> rsp & 15 == 8
    kb = kb.set(spReg, KnownBitsValue.fromCongruence(16n, 8n, 64));
  } else {
    // AArch64 / ARM32 entry: sp is 16-byte aligned (mod 16 == 0)
    kb = kb.set(spReg, KnownBitsValue.fromCongruence(16n, 0n, 64));
  }

  let ts = tsDomain.empty();
  ts = tsDomain.initResource(ts, "irq", ASM_IRQ_PROTOCOL, ["enabled"]);
  ts = tsDomain.initResource(ts, "stack", ASM_STACK_PROTOCOL, ["balanced"]);
  for (const reg of getCalleeSavedSet(arch)) {
    ts = tsDomain.initResource(ts, `reg:${reg}`, ASM_CALLEE_SAVED_PROTOCOL, ["pristine"]);
  }

  return {
    kb,
    ts,
    stackDelta: 0,
    rbpOffsetFromEntry: null,
  };
}

function joinStackDelta(a: number | "top", b: number | "top"): number | "top" {
  if (a === "top" || b === "top") return "top";
  return a === b ? a : "top";
}

function joinRbpOffset(a: number | "top" | null, b: number | "top" | null): number | "top" | null {
  if (a === null && b === null) return null;
  if (a === null || b === null) return "top";
  if (a === "top" || b === "top") return "top";
  return a === b ? a : "top";
}

function joinProcStates(a: ProcState, b: ProcState, kbDomain: KnownBitsDomain, tsDomain: TypestateDomain): ProcState {
  return {
    kb: kbDomain.join(a.kb, b.kb),
    ts: tsDomain.join(a.ts, b.ts),
    stackDelta: joinStackDelta(a.stackDelta, b.stackDelta),
    rbpOffsetFromEntry: joinRbpOffset(a.rbpOffsetFromEntry, b.rbpOffsetFromEntry),
  };
}

function procStatesEqual(a: ProcState, b: ProcState, kbDomain: KnownBitsDomain, tsDomain: TypestateDomain): boolean {
  return (
    a.stackDelta === b.stackDelta &&
    a.rbpOffsetFromEntry === b.rbpOffsetFromEntry &&
    kbDomain.equals(a.kb, b.kb) &&
    tsDomain.equals(a.ts, b.ts)
  );
}

function syncStackProtocol(tsDomain: TypestateDomain, ts: TypestateState, stackDelta: number | "top"): TypestateState {
  const op =
    stackDelta === "top" ? "unbalance" : stackDelta === 0 ? "balance" : stackDelta < 0 ? "allocate" : "underflow";
  return tsDomain.transition(ts, "stack", ASM_STACK_PROTOCOL, op).state;
}

function resolveKbOperand(kb: KnownBitsEnv, raw: string, arch: AsmArch): KnownBitsValue {
  if (isZeroReg(raw, arch)) return KnownBitsValue.const(0n, 64);
  const imm = parseImmediate(raw);
  if (imm !== null) return KnownBitsValue.const(imm, 64);
  const reg = canonicalReg(raw, arch);
  if (reg) return kb.get(reg);
  return KnownBitsValue.top(64);
}

function evaluateLeaKb(kb: KnownBitsEnv, mem: ParsedMemOperand): KnownBitsValue {
  let acc = KnownBitsValue.const(mem.disp, 64);
  if (mem.baseReg) {
    acc = acc.add(kb.get(mem.baseReg));
  }
  if (mem.indexReg) {
    const idxVal = kb.get(mem.indexReg);
    const scaled =
      mem.scale === 1
        ? idxVal
        : (mem.scale & (mem.scale - 1)) === 0
          ? idxVal.shl(Math.log2(mem.scale))
          : KnownBitsValue.top(64);
    acc = mem.indexSign === 1 ? acc.add(scaled) : acc.sub(scaled);
  }
  return acc;
}

function extractArmRegList(operand: string, arch: AsmArch): string[] {
  const m = /^\{(.+)\}$/.exec(operand.trim());
  if (!m || !m[1]) return [];
  const parts = m[1].split(",").map((p) => p.trim());
  const regs: string[] = [];
  for (const part of parts) {
    const rangeMatch = /^r(\d+)\s*-\s*r(\d+)$/i.exec(part);
    if (rangeMatch && rangeMatch[1] && rangeMatch[2]) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      for (let r = start; r <= end; r++) {
        const canon = canonicalReg(`r${r}`, arch);
        if (canon) regs.push(canon);
      }
    } else {
      const canon = canonicalReg(part, arch);
      if (canon) regs.push(canon);
    }
  }
  return regs;
}

function resolveNonNegativeOffset(mem: ParsedMemOperand, kb: KnownBitsEnv): bigint | null {
  if (mem.indexReg === undefined) {
    return mem.disp < 0n ? -mem.disp : null;
  }
  if (mem.indexSign === -1 && mem.scale === 1) {
    const idxVal = kb.get(mem.indexReg);
    const exact = idxVal.constantValue();
    if (exact !== undefined) {
      const effective = mem.disp - exact;
      return effective < 0n ? -effective : null;
    }
    const interval = idxVal.toNumericalInterval(false);
    if (Number.isFinite(interval.low)) {
      const minNegOffset = -mem.disp + BigInt(Math.floor(interval.low));
      return minNegOffset > 0n ? minNegOffset : null;
    }
  }
  return null;
}

function stepInstruction(
  instr: ParsedInstruction,
  state: ProcState,
  arch: AsmArch,
  kbDomain: KnownBitsDomain,
  tsDomain: TypestateDomain,
  procName: string | undefined,
  emitDiag: ((diag: AsmFormalDiagnostic) => void) | null,
): ProcState {
  const mn = instr.mnemonic;
  const ops = instr.operands;
  const spReg = getStackReg(arch);
  const fpReg = getFrameReg(arch);
  const calleeSaved = getCalleeSavedSet(arch);
  const callerSaved = getCallerSavedSet(arch);

  let kb = state.kb;
  let ts = state.ts;
  let stackDelta = state.stackDelta;
  let rbpOffsetFromEntry = state.rbpOffsetFromEntry;

  const adjustStack = (deltaBytes: number): void => {
    if (typeof stackDelta === "number") {
      stackDelta += deltaBytes;
    }
    if (deltaBytes < 0) {
      kb = kbDomain.assignBinary(kb, spReg, "-", spReg, BigInt(-deltaBytes));
    } else if (deltaBytes > 0) {
      kb = kbDomain.assignBinary(kb, spReg, "+", spReg, BigInt(deltaBytes));
    }
    ts = syncStackProtocol(tsDomain, ts, stackDelta);
  };

  const markCalleeSaved = (reg: string | null, op: "save" | "mutate" | "restore"): void => {
    if (!reg || !calleeSaved.has(reg)) return;
    const resId = `reg:${reg}`;
    const tr = tsDomain.transition(ts, resId, ASM_CALLEE_SAVED_PROTOCOL, op);
    ts = tr.state;
    if (tr.violations.length > 0) {
      for (const v of tr.violations) {
        emitDiag?.({
          code: "ASM_CALLEE_SAVED_CLOBBER",
          severity: "error",
          line: instr.line,
          message: v.message,
          procName,
        });
      }
      if (op === "mutate") {
        ts = tsDomain.initResource(ts, resId, ASM_CALLEE_SAVED_PROTOCOL, ["clobbered"]);
      }
    }
  };

  const checkMemoryBounds = (rawOp: string, postOp?: string): void => {
    if (mn === "lea") return;
    const mem = parseMemOperand(rawOp, arch, postOp);
    if (!mem || !mem.baseReg) return;
    // Pre-indexed `[sp, #-16]!` allocates before accessing; post-indexed `[sp], #16` accesses `[sp]` at offset 0.
    if (mem.preIndex || mem.postIndex) return;

    const negOffset = resolveNonNegativeOffset(mem, kb);
    if (negOffset === null || negOffset <= 0n) return;

    if (mem.baseReg === spReg) {
      const redZone = arch === "x86_64" ? 128n : 0n;
      if (negOffset > redZone) {
        emitDiag?.({
          code: "ASM_STACK_OOB",
          severity: "error",
          line: instr.line,
          message:
            arch === "x86_64"
              ? `Out-of-bounds stack dereference '[${spReg} - ${negOffset.toString()}]' exceeds 128-byte System V red zone.`
              : `Out-of-bounds stack dereference '[${spReg}, #-${negOffset.toString()}]' accesses below stack pointer (no red zone).`,
          procName,
        });
      }
    } else if (mem.baseReg === fpReg && rbpOffsetFromEntry !== null) {
      if (typeof rbpOffsetFromEntry === "number" && typeof stackDelta === "number") {
        const frameSize = Math.max(0, rbpOffsetFromEntry - stackDelta);
        if (negOffset > BigInt(frameSize)) {
          emitDiag?.({
            code: "ASM_STACK_OOB",
            severity: "error",
            line: instr.line,
            message: `Out-of-bounds stack frame dereference '[${fpReg} - ${negOffset.toString()}]' exceeds allocated frame size (${frameSize} bytes).`,
            procName,
          });
        }
      }
    }
  };

  // Check all memory operands for stack bounds (except lea)
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (op && op.includes("[")) {
      checkMemoryBounds(op, ops[idx + 1]);
    }
  }

  // ---------------------------------------------------------------------------
  // IRQ protocol
  // ---------------------------------------------------------------------------
  if (mn === "cli" || mn === "cpsid") {
    ts = tsDomain.transition(ts, "irq", ASM_IRQ_PROTOCOL, "disable").state;
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }
  if (mn === "sti" || mn === "cpsie") {
    ts = tsDomain.transition(ts, "irq", ASM_IRQ_PROTOCOL, "enable").state;
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  // ---------------------------------------------------------------------------
  // Returns (`ret`, `bx lr`, `pop {..., pc}`)
  // ---------------------------------------------------------------------------
  if (isReturnInstruction(instr)) {
    if (mn === "pop" && ops[0]) {
      const regs = extractArmRegList(ops[0], arch);
      for (const r of regs) {
        if (r !== "pc") markCalleeSaved(r, "restore");
      }
      adjustStack(regs.length * 4);
    }

    if (mn !== "iret" && mn !== "iretq" && mn !== "eret") {
      // Check stack balance
      if (stackDelta !== 0) {
        emitDiag?.({
          code: "ASM_STACK_IMBALANCE",
          severity: "error",
          line: instr.line,
          message:
            stackDelta === "top"
              ? `Procedure '${procName ?? "<anonymous>"}' returns with inconsistent stack frame delta across control-flow paths.`
              : `Procedure '${procName ?? "<anonymous>"}' returns with non-zero stack frame delta (${stackDelta > 0 ? `+${stackDelta}` : stackDelta} bytes).`,
          procName,
        });
      }

      // Typestate exit checks (IRQ unbalanced + un-restored callee-saved registers)
      const exitViolations = tsDomain.checkScopeExit(ts);
      for (const v of exitViolations) {
        if (v.protocol === ASM_IRQ_PROTOCOL.name) {
          emitDiag?.({
            code: "ASM_IRQ_UNBALANCED",
            severity: "error",
            line: instr.line,
            message: v.message,
            procName,
          });
        } else if (v.protocol === ASM_CALLEE_SAVED_PROTOCOL.name) {
          // Only report un-restored registers (`saved` / `dirty_saved`) here; `clobbered` was already flagged at the mutation site
          if (!v.currentStates.every((s) => s === "clobbered")) {
            emitDiag?.({
              code: "ASM_CALLEE_SAVED_CLOBBER",
              severity: "error",
              line: instr.line,
              message: v.message,
              procName,
            });
          }
        }
      }
    }

    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  // ---------------------------------------------------------------------------
  // Call instructions (`call`, `bl`, `blr`) -> verify 16-byte stack alignment
  // ---------------------------------------------------------------------------
  if (mn === "call" || mn === "bl" || mn === "blr") {
    const spVal = kb.get(spReg);
    if (!spVal.isAlignedTo(16)) {
      const rem = spVal.congruence && spVal.congruence.modulus % 16n === 0n ? spVal.congruence.remainder % 16n : null;
      const provablyMisaligned = (spVal.knownOne & 15n) !== 0n || (rem !== null && rem !== 0n);
      emitDiag?.({
        code: "ASM_STACK_ALIGNMENT",
        severity: provablyMisaligned ? "error" : "warning",
        line: instr.line,
        message: provablyMisaligned
          ? `Stack pointer '${spReg}' is misaligned at '${mn}' (not 16-byte aligned; ${spReg} & 15 == ${(rem ?? spVal.knownOne & 15n).toString()}).`
          : `Stack pointer '${spReg}' is not proven 16-byte aligned at '${mn}'.`,
        procName,
      });
    }
    // Caller-saved registers are volatile across calls
    for (const r of callerSaved) {
      kb = kb.set(r, KnownBitsValue.top(64));
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  // ---------------------------------------------------------------------------
  // Stack & Prologue/Epilogue Instructions
  // ---------------------------------------------------------------------------
  if (mn === "push") {
    const op0 = ops[0] ?? "";
    if (op0.startsWith("{")) {
      const regs = extractArmRegList(op0, arch);
      for (const r of regs) markCalleeSaved(r, "save");
      adjustStack(-(regs.length * 4));
    } else {
      const reg = canonicalReg(op0, arch);
      markCalleeSaved(reg, "save");
      adjustStack(-8);
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "pop") {
    const op0 = ops[0] ?? "";
    if (op0.startsWith("{")) {
      const regs = extractArmRegList(op0, arch);
      for (const r of regs) markCalleeSaved(r, "restore");
      adjustStack(regs.length * 4);
    } else {
      const reg = canonicalReg(op0, arch);
      markCalleeSaved(reg, "restore");
      if (reg) kb = kb.set(reg, KnownBitsValue.top(64));
      adjustStack(8);
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "pushf" || mn === "pushfq") {
    adjustStack(-8);
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }
  if (mn === "popf" || mn === "popfq") {
    adjustStack(8);
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "enter") {
    const frameImm = ops[0] ? parseImmediate(ops[0]) : 0n;
    markCalleeSaved(fpReg, "save");
    adjustStack(-8);
    rbpOffsetFromEntry = stackDelta;
    kb = kb.set(fpReg, kb.get(spReg));
    markCalleeSaved(fpReg, "mutate");
    if (frameImm !== null && frameImm > 0n) {
      adjustStack(-Number(frameImm));
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "leave") {
    if (typeof rbpOffsetFromEntry === "number") {
      stackDelta = rbpOffsetFromEntry;
    } else {
      stackDelta = "top";
    }
    kb = kb.set(spReg, kb.get(fpReg));
    markCalleeSaved(fpReg, "restore");
    kb = kb.set(fpReg, KnownBitsValue.top(64));
    adjustStack(8);
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "stp" || mn === "str") {
    const regOps = mn === "stp" ? ops.slice(0, 2) : ops.slice(0, 1);
    const memOp = ops[regOps.length] ?? "";
    const mem = parseMemOperand(memOp, arch);
    if (mem && (mem.baseReg === spReg || mem.baseReg === fpReg)) {
      for (const ro of regOps) {
        const reg = canonicalReg(ro, arch);
        markCalleeSaved(reg, "save");
      }
      if (mem.preIndex && mem.baseReg === spReg && mem.disp !== 0n) {
        adjustStack(Number(mem.disp));
      }
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "ldp" || mn === "ldr") {
    const regOps = mn === "ldp" ? ops.slice(0, 2) : ops.slice(0, 1);
    const memIdx = regOps.length;
    const memOp = ops[memIdx] ?? "";
    const mem = parseMemOperand(memOp, arch, ops[memIdx + 1]);
    if (mem && (mem.baseReg === spReg || mem.baseReg === fpReg)) {
      for (const ro of regOps) {
        const reg = canonicalReg(ro, arch);
        markCalleeSaved(reg, "restore");
        if (reg) kb = kb.set(reg, KnownBitsValue.top(64));
      }
      if (mem.postIndex && mem.baseReg === spReg && mem.disp !== 0n) {
        adjustStack(Number(mem.disp));
      }
    } else {
      for (const ro of regOps) {
        const reg = canonicalReg(ro, arch);
        markCalleeSaved(reg, "mutate");
        if (reg) kb = kb.set(reg, KnownBitsValue.top(64));
      }
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  // ---------------------------------------------------------------------------
  // Arithmetic, Bitwise, and Move Instructions (KnownBits + Callee-Saved)
  // ---------------------------------------------------------------------------
  const dstRaw = ops[0] ?? "";
  const dstReg = canonicalReg(dstRaw, arch);

  // Store to stack (`mov [rsp + 8], rbx` / `mov [rbp - 8], rbx`) -> marks callee-saved reg as saved
  if ((mn === "mov" || mn === "movq" || mn === "movl") && dstRaw.includes("[") && ops[1]) {
    const mem = parseMemOperand(dstRaw, arch);
    const srcReg = canonicalReg(ops[1], arch);
    if (mem && (mem.baseReg === spReg || mem.baseReg === fpReg) && srcReg) {
      markCalleeSaved(srcReg, "save");
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  // Load from stack (`mov rbx, [rsp + 8]` / `mov rbx, [rbp - 8]`) -> marks callee-saved reg as restored
  if ((mn === "mov" || mn === "movq" || mn === "movl") && dstReg && ops[1] && ops[1].includes("[")) {
    const mem = parseMemOperand(ops[1], arch);
    if (mem && (mem.baseReg === spReg || mem.baseReg === fpReg)) {
      markCalleeSaved(dstReg, "restore");
      if (dstReg === spReg && mem.baseReg === fpReg && mem.disp === 0n && typeof rbpOffsetFromEntry === "number") {
        stackDelta = rbpOffsetFromEntry;
        kb = kb.set(spReg, kb.get(fpReg));
        ts = syncStackProtocol(tsDomain, ts, stackDelta);
      } else {
        kb = kb.set(dstReg, KnownBitsValue.top(64));
      }
      return { kb, ts, stackDelta, rbpOffsetFromEntry };
    }
  }

  // Read-only instructions (`cmp`, `test`, `tst`) do not mutate dst
  if (
    mn === "cmp" ||
    mn === "test" ||
    mn === "tst" ||
    mn === "nop" ||
    mn === "hlt" ||
    mn === "syscall" ||
    mn === "svc"
  ) {
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  // `xchg a, b` mutates both registers
  if (mn === "xchg" && ops[0] && ops[1]) {
    const r0 = canonicalReg(ops[0], arch);
    const r1 = canonicalReg(ops[1], arch);
    markCalleeSaved(r0, "mutate");
    markCalleeSaved(r1, "mutate");
    if (r0 && r1) {
      const v0 = kb.get(r0);
      const v1 = kb.get(r1);
      kb = kb.set(r0, v1).set(r1, v0);
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (!dstReg) {
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  // Mutating `dstReg`
  markCalleeSaved(dstReg, "mutate");

  if (
    mn === "mov" ||
    mn === "movq" ||
    mn === "movl" ||
    mn === "movw" ||
    mn === "movb" ||
    mn === "movzx" ||
    mn === "movsx" ||
    mn === "movsxd"
  ) {
    const srcRaw = ops[1] ?? "";
    const srcImm = parseImmediate(srcRaw);
    const srcReg = canonicalReg(srcRaw, arch);

    if (dstReg === fpReg && srcReg === spReg) {
      rbpOffsetFromEntry = stackDelta;
    }
    if (dstReg === spReg) {
      if (srcReg === fpReg && rbpOffsetFromEntry !== null) {
        stackDelta = rbpOffsetFromEntry;
      } else {
        stackDelta = "top";
      }
      ts = syncStackProtocol(tsDomain, ts, stackDelta);
    }

    if (srcImm !== null) {
      kb = kbDomain.assignConst(kb, dstReg, srcImm, 64);
    } else if (srcReg) {
      kb = kb.set(dstReg, kb.get(srcReg));
    } else if (isZeroReg(srcRaw, arch)) {
      kb = kbDomain.assignConst(kb, dstReg, 0n, 64);
    } else {
      kb = kb.set(dstReg, KnownBitsValue.top(64));
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "lea" && ops[1]) {
    const mem = parseMemOperand(ops[1], arch);
    if (mem) {
      const val = evaluateLeaKb(kb, mem);
      kb = kb.set(dstReg, val);
      if (dstReg === spReg) {
        if (mem.baseReg === fpReg && mem.indexReg === undefined && typeof rbpOffsetFromEntry === "number") {
          stackDelta = rbpOffsetFromEntry + Number(mem.disp);
        } else if (mem.baseReg === spReg && mem.indexReg === undefined) {
          if (typeof stackDelta === "number") stackDelta += Number(mem.disp);
        } else {
          stackDelta = "top";
        }
        ts = syncStackProtocol(tsDomain, ts, stackDelta);
      }
    } else {
      kb = kb.set(dstReg, KnownBitsValue.top(64));
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "not" || mn === "mvn") {
    const srcRaw = ops[1] ?? ops[0] ?? "";
    const srcVal = resolveKbOperand(kb, srcRaw, arch);
    kb = kbDomain.assignNot(kb, dstReg, srcVal);
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "neg") {
    const cur = kb.get(dstReg);
    kb = kb.set(dstReg, cur.neg());
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "inc") {
    if (dstReg === spReg && typeof stackDelta === "number") {
      stackDelta += 1;
      ts = syncStackProtocol(tsDomain, ts, stackDelta);
    }
    kb = kbDomain.assignBinary(kb, dstReg, "+", dstReg, 1n);
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "dec") {
    if (dstReg === spReg && typeof stackDelta === "number") {
      stackDelta -= 1;
      ts = syncStackProtocol(tsDomain, ts, stackDelta);
    }
    kb = kbDomain.assignBinary(kb, dstReg, "-", dstReg, 1n);
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  // Binary / 3-operand arithmetic & bitwise operations
  const isThreeOp = ops.length >= 3 && (arch !== "x86_64" || mn === "imul");
  const lhsRaw = isThreeOp ? (ops[1] ?? "") : dstRaw;
  const rhsRaw = isThreeOp ? (ops[2] ?? "") : (ops[1] ?? "");
  const lhsReg = canonicalReg(lhsRaw, arch);
  const rhsReg = canonicalReg(rhsRaw, arch);
  const rhsImm = parseImmediate(rhsRaw);

  const rhsVal = resolveKbOperand(kb, rhsRaw, arch);
  const rhsConst = rhsImm ?? rhsVal.constantValue() ?? null;

  if (mn === "xor" || mn === "eor") {
    if (lhsReg && rhsReg && lhsReg === rhsReg) {
      kb = kbDomain.assignConst(kb, dstReg, 0n, 64);
    } else {
      kb = kbDomain.assignBinary(kb, dstReg, "^", resolveKbOperand(kb, lhsRaw, arch), rhsVal);
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "add") {
    if (dstReg === spReg) {
      if (lhsReg === spReg && rhsConst !== null && typeof stackDelta === "number") {
        stackDelta += Number(rhsConst);
      } else {
        stackDelta = "top";
      }
      ts = syncStackProtocol(tsDomain, ts, stackDelta);
    }
    kb = kbDomain.assignBinary(kb, dstReg, "+", resolveKbOperand(kb, lhsRaw, arch), rhsVal);
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "sub") {
    if (dstReg === spReg) {
      if (lhsReg === spReg && rhsConst !== null && typeof stackDelta === "number") {
        stackDelta -= Number(rhsConst);
      } else {
        stackDelta = "top";
      }
      ts = syncStackProtocol(tsDomain, ts, stackDelta);
    }
    if (lhsReg && rhsReg && lhsReg === rhsReg) {
      kb = kbDomain.assignConst(kb, dstReg, 0n, 64);
    } else {
      kb = kbDomain.assignBinary(kb, dstReg, "-", resolveKbOperand(kb, lhsRaw, arch), rhsVal);
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "and") {
    if (dstReg === spReg) {
      stackDelta = "top";
      ts = syncStackProtocol(tsDomain, ts, stackDelta);
    }
    kb = kbDomain.assignBinary(kb, dstReg, "&", resolveKbOperand(kb, lhsRaw, arch), resolveKbOperand(kb, rhsRaw, arch));
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "or" || mn === "orr") {
    kb = kbDomain.assignBinary(kb, dstReg, "|", resolveKbOperand(kb, lhsRaw, arch), resolveKbOperand(kb, rhsRaw, arch));
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "shl" || mn === "sal" || mn === "lsl") {
    kb = kbDomain.assignBinary(
      kb,
      dstReg,
      "<<",
      resolveKbOperand(kb, lhsRaw, arch),
      resolveKbOperand(kb, rhsRaw, arch),
    );
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "shr" || mn === "lsr") {
    kb = kbDomain.assignBinary(
      kb,
      dstReg,
      ">>",
      resolveKbOperand(kb, lhsRaw, arch),
      resolveKbOperand(kb, rhsRaw, arch),
      false,
    );
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "sar" || mn === "asr") {
    kb = kbDomain.assignBinary(
      kb,
      dstReg,
      ">>",
      resolveKbOperand(kb, lhsRaw, arch),
      resolveKbOperand(kb, rhsRaw, arch),
      true,
    );
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "imul" || mn === "mul") {
    const aVal = ops.length === 1 ? kb.get(arch === "x86_64" ? "rax" : dstReg) : resolveKbOperand(kb, lhsRaw, arch);
    const bVal = ops.length === 1 ? resolveKbOperand(kb, dstRaw, arch) : resolveKbOperand(kb, rhsRaw, arch);
    const aConst = aVal.constantValue();
    const bConst = bVal.constantValue();
    const targetReg = ops.length === 1 && arch === "x86_64" ? "rax" : dstReg;
    if (aConst !== undefined && bConst !== undefined) {
      kb = kbDomain.assignConst(kb, targetReg, aConst * bConst, 64);
    } else {
      kb = kb.set(targetReg, KnownBitsValue.top(64));
    }
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  if (mn === "cdqe" || mn === "sxtw") {
    return { kb, ts, stackDelta, rbpOffsetFromEntry };
  }

  kb = kb.set(dstReg, KnownBitsValue.top(64));
  return { kb, ts, stackDelta, rbpOffsetFromEntry };
}

// =============================================================================
// Public Verifier Entry Point
// =============================================================================

/**
 * Verifies assembly routines in `source` using `KnownBitsDomain` (register bitmasks
 * and 16-byte stack pointer alignment), `TypestateDomain` (`ASM_IRQ_PROTOCOL`,
 * `ASM_STACK_PROTOCOL`, `ASM_CALLEE_SAVED_PROTOCOL`), and stack bounds checking.
 */
export function verifyAsmFormal(source: string): AsmVerificationResult {
  const { items, globalSymbols } = parseAssemblyItems(source);
  const procs = splitIntoProcedures(items, globalSymbols);

  const kbDomain = new KnownBitsDomain(64);
  const tsDomain = new TypestateDomain([ASM_IRQ_PROTOCOL, ASM_STACK_PROTOCOL, ASM_CALLEE_SAVED_PROTOCOL]);

  const diagnostics: AsmFormalDiagnostic[] = [];
  const diagKeys = new Set<string>();
  let instructionsChecked = 0;

  const pushDiag = (d: AsmFormalDiagnostic): void => {
    const key = `${d.code}:${d.line}:${d.procName ?? ""}:${d.message}`;
    if (!diagKeys.has(key)) {
      diagKeys.add(key);
      diagnostics.push(d);
    }
  };

  for (const proc of procs) {
    const blocks = buildProcCfg(proc);
    if (blocks.length === 0) continue;

    for (const blk of blocks) {
      instructionsChecked += blk.instructions.length;
    }

    const inStates = new Array<ProcState | undefined>(blocks.length);
    inStates[0] = createInitialProcState(proc.arch, kbDomain, tsDomain);

    // Worklist fixpoint over the procedure's basic blocks
    const worklist: number[] = [0];
    const inWorklist = new Set<number>([0]);
    const maxSteps = Math.max(32, blocks.length * 16);
    let steps = 0;

    while (worklist.length > 0 && steps < maxSteps) {
      steps++;
      const bId = worklist.shift();
      if (bId === undefined) break;
      inWorklist.delete(bId);

      const blk = blocks[bId];
      const entry = inStates[bId];
      if (!blk || !entry) continue;

      let state = entry;
      for (const instr of blk.instructions) {
        state = stepInstruction(instr, state, proc.arch, kbDomain, tsDomain, proc.name, null);
      }

      for (const succId of blk.succs) {
        const prevSucc = inStates[succId];
        const joined = prevSucc ? joinProcStates(prevSucc, state, kbDomain, tsDomain) : state;
        if (!prevSucc || !procStatesEqual(prevSucc, joined, kbDomain, tsDomain)) {
          inStates[succId] = joined;
          if (!inWorklist.has(succId)) {
            worklist.push(succId);
            inWorklist.add(succId);
          }
        }
      }
    }

    // Diagnostic pass over all reachable blocks using converged entry states
    for (let bId = 0; bId < blocks.length; bId++) {
      const blk = blocks[bId];
      const entry = inStates[bId];
      if (!blk || !entry) continue;

      let state = entry;
      for (const instr of blk.instructions) {
        state = stepInstruction(instr, state, proc.arch, kbDomain, tsDomain, proc.name, pushDiag);
      }
    }
  }

  diagnostics.sort((a, b) => a.line - b.line);

  return {
    verified: diagnostics.length === 0,
    instructionsChecked,
    diagnostics,
  };
}

// =============================================================================
// Symbolic Kernel Extraction (`extractAsmKernelExpr`)
// =============================================================================

/**
 * Multivariate polynomial over Z: maps sorted monomial key (e.g. `""` for constant,
 * `"x"`, `"x*x"`, `"x*y"`) to integer coefficient.
 */
type SymPoly = Map<string, bigint>;

type SymExpr = { kind: "poly"; poly: SymPoly } | { kind: "opaque"; expr: string; inputs: string[] };

const VAR_ORDER = ["x", "y", "z", "w", "v", "u"];

function polyConst(c: bigint): SymPoly {
  const m = new Map<string, bigint>();
  if (c !== 0n) m.set("", c);
  return m;
}

function polyVar(name: string): SymPoly {
  const m = new Map<string, bigint>();
  m.set(name, 1n);
  return m;
}

function polyAdd(a: SymPoly, b: SymPoly, sign: 1n | -1n = 1n): SymPoly {
  const out = new Map<string, bigint>(a);
  for (const [k, v] of b) {
    const sum = (out.get(k) ?? 0n) + sign * v;
    if (sum === 0n) {
      out.delete(k);
    } else {
      out.set(k, sum);
    }
  }
  return out;
}

function mulMonomialKeys(k1: string, k2: string): string {
  if (!k1) return k2;
  if (!k2) return k1;
  const vars = [...k1.split("*"), ...k2.split("*")];
  vars.sort((a, b) => {
    const ia = VAR_ORDER.indexOf(a);
    const ib = VAR_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
  return vars.join("*");
}

function polyMul(a: SymPoly, b: SymPoly): SymPoly {
  const out = new Map<string, bigint>();
  for (const [k1, v1] of a) {
    for (const [k2, v2] of b) {
      const k = mulMonomialKeys(k1, k2);
      const next = (out.get(k) ?? 0n) + v1 * v2;
      if (next === 0n) {
        out.delete(k);
      } else {
        out.set(k, next);
      }
    }
  }
  return out;
}

function symFromConst(c: bigint): SymExpr {
  return { kind: "poly", poly: polyConst(c) };
}

function symAdd(a: SymExpr, b: SymExpr, sign: 1n | -1n = 1n): SymExpr {
  if (a.kind === "poly" && b.kind === "poly") {
    return { kind: "poly", poly: polyAdd(a.poly, b.poly, sign) };
  }
  const fa = formatSymExpr(a);
  const fb = formatSymExpr(b);
  const inputs = collectSymInputs([a, b]);
  return {
    kind: "opaque",
    expr: sign === 1n ? `(${fa.outputExpr} + ${fb.outputExpr})` : `(${fa.outputExpr} - ${fb.outputExpr})`,
    inputs,
  };
}

function symMul(a: SymExpr, b: SymExpr): SymExpr {
  if (a.kind === "poly" && b.kind === "poly") {
    return { kind: "poly", poly: polyMul(a.poly, b.poly) };
  }
  const fa = formatSymExpr(a);
  const fb = formatSymExpr(b);
  const inputs = collectSymInputs([a, b]);
  return {
    kind: "opaque",
    expr: `(${fa.outputExpr} * ${fb.outputExpr})`,
    inputs,
  };
}

function collectSymInputs(exprs: readonly SymExpr[]): string[] {
  const vars = new Set<string>();
  for (const e of exprs) {
    if (e.kind === "poly") {
      for (const k of e.poly.keys()) {
        if (!k) continue;
        for (const v of k.split("*")) vars.add(v);
      }
    } else {
      for (const v of e.inputs) vars.add(v);
    }
  }
  return [...vars].sort((a, b) => {
    const ia = VAR_ORDER.indexOf(a);
    const ib = VAR_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

function formatSymExpr(expr: SymExpr): AsmKernelExprResult {
  if (expr.kind === "opaque") {
    return { outputExpr: expr.expr, inputs: collectSymInputs([expr]) };
  }

  const entries = [...expr.poly.entries()];
  if (entries.length === 0) {
    return { outputExpr: "0", inputs: [] };
  }

  entries.sort(([k1], [k2]) => {
    if (!k1 && k2) return 1;
    if (k1 && !k2) return -1;
    const d1 = k1 ? k1.split("*").length : 0;
    const d2 = k2 ? k2.split("*").length : 0;
    if (d1 !== d2) return d2 - d1;
    return k1.localeCompare(k2);
  });

  const parts: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const [key, coeff] = entry;
    const neg = coeff < 0n;
    const absCoeff = neg ? -coeff : coeff;

    let termBody: string;
    if (!key) {
      termBody = absCoeff.toString();
    } else {
      const factors = key.split("*").join(" * ");
      termBody = absCoeff === 1n ? factors : `${absCoeff.toString()} * ${factors}`;
    }

    if (i === 0) {
      parts.push(neg ? `-${termBody}` : termBody);
    } else {
      parts.push(neg ? ` - ${termBody}` : ` + ${termBody}`);
    }
  }

  return {
    outputExpr: parts.join(""),
    inputs: collectSymInputs([expr]),
  };
}

/**
 * Symbolically executes linear arithmetic assembly instructions (`mov`, `lea`, `add`,
 * `sub`, `imul`/`mul`, `shl`/`lsl` by constant) from ABI argument registers
 * (`rdi`/`edi`/`x0`/`w0`/`r0` -> `x`, `rsi`/`esi`/`x1`/`w1`/`r1` -> `y`,
 * `rdx`/`edx`/`x2`/`w2`/`r2` -> `z`) into the ABI return register (`rax`/`x0`/`r0`).
 */
export function extractAsmKernelExpr(source: string): AsmKernelExprResult {
  const { items } = parseAssemblyItems(source);
  const arch = detectArch(items);

  const env = new Map<string, SymExpr>();
  const memSlots = new Map<string, SymExpr>();

  if (arch === "x86_64") {
    env.set("rdi", { kind: "poly", poly: polyVar("x") });
    env.set("rsi", { kind: "poly", poly: polyVar("y") });
    env.set("rdx", { kind: "poly", poly: polyVar("z") });
    env.set("rcx", { kind: "poly", poly: polyVar("w") });
  } else if (arch === "aarch64") {
    env.set("x0", { kind: "poly", poly: polyVar("x") });
    env.set("x1", { kind: "poly", poly: polyVar("y") });
    env.set("x2", { kind: "poly", poly: polyVar("z") });
    env.set("x3", { kind: "poly", poly: polyVar("w") });
  } else {
    env.set("r0", { kind: "poly", poly: polyVar("x") });
    env.set("r1", { kind: "poly", poly: polyVar("y") });
    env.set("r2", { kind: "poly", poly: polyVar("z") });
    env.set("r3", { kind: "poly", poly: polyVar("w") });
  }

  const getSym = (raw: string): SymExpr => {
    if (isZeroReg(raw, arch)) return symFromConst(0n);
    const imm = parseImmediate(raw);
    if (imm !== null) return symFromConst(imm);
    const reg = canonicalReg(raw, arch);
    if (reg) {
      return env.get(reg) ?? { kind: "opaque", expr: reg, inputs: [] };
    }
    if (raw.includes("[")) {
      const mem = parseMemOperand(raw, arch);
      if (mem && mem.baseReg && mem.indexReg === undefined) {
        const slotKey = `${mem.baseReg}:${mem.disp.toString()}`;
        const stored = memSlots.get(slotKey);
        if (stored) return stored;
      }
    }
    return { kind: "opaque", expr: raw.trim(), inputs: [] };
  };

  for (const item of items) {
    const instr = item.instr;
    if (!instr) continue;
    if (isReturnInstruction(instr)) break;

    const mn = instr.mnemonic;
    const ops = instr.operands;

    // Store to stack slot
    if ((mn === "mov" || mn === "movq" || mn === "movl" || mn === "str") && ops[0]?.includes("[") && ops[1]) {
      const mem = parseMemOperand(ops[0], arch);
      if (mem && mem.baseReg && mem.indexReg === undefined) {
        const slotKey = `${mem.baseReg}:${mem.disp.toString()}`;
        memSlots.set(slotKey, getSym(ops[1]));
      }
      continue;
    }

    const dstRaw = ops[0] ?? "";
    const dstReg = canonicalReg(dstRaw, arch);
    if (!dstReg) continue;

    if (
      mn === "mov" ||
      mn === "movq" ||
      mn === "movl" ||
      mn === "movw" ||
      mn === "movb" ||
      mn === "movzx" ||
      mn === "movsx" ||
      mn === "movsxd" ||
      mn === "ldr"
    ) {
      if (ops[1]) env.set(dstReg, getSym(ops[1]));
      continue;
    }

    if (mn === "lea" && ops[1]) {
      const mem = parseMemOperand(ops[1], arch);
      if (mem) {
        let acc = symFromConst(mem.disp);
        if (mem.baseReg) {
          acc = symAdd(acc, getSym(mem.baseReg), 1n);
        }
        if (mem.indexReg) {
          const scaled = symMul(getSym(mem.indexReg), symFromConst(BigInt(mem.scale)));
          acc = symAdd(acc, scaled, mem.indexSign === 1 ? 1n : -1n);
        }
        env.set(dstReg, acc);
      }
      continue;
    }

    if (mn === "neg") {
      env.set(dstReg, symMul(getSym(dstReg), symFromConst(-1n)));
      continue;
    }

    if (mn === "inc") {
      env.set(dstReg, symAdd(getSym(dstReg), symFromConst(1n), 1n));
      continue;
    }

    if (mn === "dec") {
      env.set(dstReg, symAdd(getSym(dstReg), symFromConst(1n), -1n));
      continue;
    }

    if (mn === "cdqe" || mn === "sxtw") {
      continue;
    }

    const isThreeOp = ops.length >= 3 && (arch !== "x86_64" || mn === "imul");
    const lhsRaw = isThreeOp ? (ops[1] ?? "") : dstRaw;
    const rhsRaw = isThreeOp ? (ops[2] ?? "") : (ops[1] ?? "");

    if (mn === "xor" || mn === "eor") {
      const lr = canonicalReg(lhsRaw, arch);
      const rr = canonicalReg(rhsRaw, arch);
      if (lr && rr && lr === rr) {
        env.set(dstReg, symFromConst(0n));
      }
      continue;
    }

    if (mn === "add") {
      env.set(dstReg, symAdd(getSym(lhsRaw), getSym(rhsRaw), 1n));
      continue;
    }

    if (mn === "sub") {
      const lr = canonicalReg(lhsRaw, arch);
      const rr = canonicalReg(rhsRaw, arch);
      if (lr && rr && lr === rr) {
        env.set(dstReg, symFromConst(0n));
      } else {
        env.set(dstReg, symAdd(getSym(lhsRaw), getSym(rhsRaw), -1n));
      }
      continue;
    }

    if (mn === "imul" || mn === "mul") {
      if (ops.length === 1 && arch === "x86_64") {
        env.set("rax", symMul(getSym("rax"), getSym(dstRaw)));
      } else {
        env.set(dstReg, symMul(getSym(lhsRaw), getSym(rhsRaw)));
      }
      continue;
    }

    if (mn === "shl" || mn === "sal" || mn === "lsl") {
      const shiftAmt = parseImmediate(rhsRaw);
      if (shiftAmt !== null && shiftAmt >= 0n && shiftAmt < 64n) {
        env.set(dstReg, symMul(getSym(lhsRaw), symFromConst(1n << shiftAmt)));
      }
      continue;
    }
  }

  const retReg = arch === "x86_64" ? "rax" : arch === "aarch64" ? "x0" : "r0";
  const retExpr = env.get(retReg) ?? symFromConst(0n);
  return formatSymExpr(retExpr);
}
