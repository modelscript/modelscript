// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Compiled Binary RISC-V RV32I + Intel HEX Emulator for PCB MCU Co-Simulation.
 *
 * Provides:
 * - Intel HEX (`:LLAAAATT[DD...]CC`) parser and formatter with checksum verification
 * - Two-pass RV32I assembler (`assembleRv32i` / `encodeRv32i`) with labels & pseudo-ops
 * - `Rv32iCore` full RV32I base integer CPU with RAM + MMIO hooks
 * - `attachRv32iToSimulator` wiring MMIO peripherals (GPIO, UART, OLED) to `McuFirmwareSimulator`
 */

import type { FirmwareRuntimeContext, McuFirmwareSimulator } from "./mcu-firmware-sim.js";

// ── Intel HEX Parser & Formatter ──

const MAX_HEX_IMAGE_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap

function parseHexByte(str: string, offset: number, lineNum: number): number {
  const slice = str.slice(offset, offset + 2);
  if (slice.length !== 2 || !/^[0-9a-fA-F]{2}$/.test(slice)) {
    throw new Error(`Invalid hex byte '${slice}' at Intel HEX line ${lineNum}`);
  }
  return Number.parseInt(slice, 16);
}

function formatHexByte(byte: number): string {
  return (byte & 0xff).toString(16).toUpperCase().padStart(2, "0");
}

function formatHexRecord(addr16: number, recordType: number, data: readonly number[] | Uint8Array): string {
  const len = data.length & 0xff;
  const addrHi = (addr16 >>> 8) & 0xff;
  const addrLo = addr16 & 0xff;
  const type = recordType & 0xff;

  let sum = len + addrHi + addrLo + type;
  let dataHex = "";
  for (let i = 0; i < len; i++) {
    const b = data[i]! & 0xff;
    sum += b;
    dataHex += formatHexByte(b);
  }
  const checksum = -sum & 0xff;
  return `:${formatHexByte(len)}${formatHexByte(addrHi)}${formatHexByte(addrLo)}${formatHexByte(type)}${dataHex}${formatHexByte(checksum)}`;
}

/**
 * Parse a standard Intel HEX string (`:LLAAAATT[DD...]CC`), validate checksums,
 * and return a contiguous `Uint8Array` memory image starting at base address 0.
 */
export function parseIntelHex(hexText: string): Uint8Array {
  const lines = hexText.split(/\r?\n/);
  let extLinearBase = 0; // High 16 bits << 16 (type 04)
  let extSegmentBase = 0; // Segment << 4 (type 02)
  const chunks: Array<{ addr: number; data: Uint8Array }> = [];
  let maxEnd = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const raw = lines[idx]!.trim();
    if (raw.length === 0) continue;

    if (!raw.startsWith(":")) {
      throw new Error(`Intel HEX line ${lineNum} does not start with ':'`);
    }
    if (raw.length < 11 || (raw.length - 1) % 2 !== 0) {
      throw new Error(`Malformed Intel HEX record length at line ${lineNum}`);
    }

    const byteCount = parseHexByte(raw, 1, lineNum);
    const expectedLen = 11 + byteCount * 2;
    if (raw.length !== expectedLen) {
      throw new Error(
        `Intel HEX byte count mismatch at line ${lineNum}: expected length ${expectedLen}, got ${raw.length}`,
      );
    }

    const addrHi = parseHexByte(raw, 3, lineNum);
    const addrLo = parseHexByte(raw, 5, lineNum);
    const addr16 = (addrHi << 8) | addrLo;
    const recordType = parseHexByte(raw, 7, lineNum);

    const payload = new Uint8Array(byteCount);
    let sum = byteCount + addrHi + addrLo + recordType;
    for (let i = 0; i < byteCount; i++) {
      const b = parseHexByte(raw, 9 + i * 2, lineNum);
      payload[i] = b;
      sum += b;
    }
    const checksum = parseHexByte(raw, 9 + byteCount * 2, lineNum);
    if (((sum + checksum) & 0xff) !== 0) {
      throw new Error(`Intel HEX checksum mismatch at line ${lineNum}`);
    }

    switch (recordType) {
      case 0x00: {
        // Data record
        const absAddr = (extLinearBase + extSegmentBase + addr16) >>> 0;
        const end = absAddr + byteCount;
        if (end > MAX_HEX_IMAGE_BYTES) {
          throw new Error(`Intel HEX image size ${end} exceeds maximum ${MAX_HEX_IMAGE_BYTES} bytes`);
        }
        if (byteCount > 0) {
          chunks.push({ addr: absAddr, data: payload });
          if (end > maxEnd) maxEnd = end;
        }
        break;
      }
      case 0x01: {
        // EOF record
        const image = new Uint8Array(maxEnd);
        for (const chunk of chunks) {
          image.set(chunk.data, chunk.addr);
        }
        return image;
      }
      case 0x02: {
        // Extended Segment Address
        if (byteCount !== 2) {
          throw new Error(`Invalid byte count ${byteCount} for Extended Segment Address record at line ${lineNum}`);
        }
        extSegmentBase = (((payload[0]! << 8) | payload[1]!) << 4) >>> 0;
        extLinearBase = 0;
        break;
      }
      case 0x03: {
        // Start Segment Address (CS:IP) - validated and ignored for flat image
        if (byteCount !== 4) {
          throw new Error(`Invalid byte count ${byteCount} for Start Segment Address record at line ${lineNum}`);
        }
        break;
      }
      case 0x04: {
        // Extended Linear Address
        if (byteCount !== 2) {
          throw new Error(`Invalid byte count ${byteCount} for Extended Linear Address record at line ${lineNum}`);
        }
        extLinearBase = (((payload[0]! << 8) | payload[1]!) << 16) >>> 0;
        extSegmentBase = 0;
        break;
      }
      case 0x05: {
        // Start Linear Address (EIP) - validated and ignored for flat image
        if (byteCount !== 4) {
          throw new Error(`Invalid byte count ${byteCount} for Start Linear Address record at line ${lineNum}`);
        }
        break;
      }
      default:
        throw new Error(`Unsupported Intel HEX record type 0x${formatHexByte(recordType)} at line ${lineNum}`);
    }
  }

  const image = new Uint8Array(maxEnd);
  for (const chunk of chunks) {
    image.set(chunk.data, chunk.addr);
  }
  return image;
}

/**
 * Format a binary `Uint8Array` as standard Intel HEX text starting at `baseAddr` (default 0).
 */
export function formatIntelHex(binary: Uint8Array, baseAddr = 0): string {
  const lines: string[] = [];
  let addr = baseAddr >>> 0;
  let currentUpper = -1;

  for (let offset = 0; offset < binary.length;) {
    const upper = (addr >>> 16) & 0xffff;
    if (upper !== currentUpper) {
      if (upper !== 0 || currentUpper !== -1) {
        lines.push(formatHexRecord(0, 0x04, [(upper >>> 8) & 0xff, upper & 0xff]));
      }
      currentUpper = upper;
    }

    const low16 = addr & 0xffff;
    const untilBoundary = 0x10000 - low16;
    const chunkLen = Math.min(16, binary.length - offset, untilBoundary);
    const slice = binary.subarray(offset, offset + chunkLen);
    lines.push(formatHexRecord(low16, 0x00, slice));

    offset += chunkLen;
    addr = (addr + chunkLen) >>> 0;
  }

  lines.push(":00000001FF");
  return lines.join("\n") + "\n";
}

/** Convert an array of 32-bit RISC-V instructions to a little-endian `Uint8Array`. */
export function wordsToBytes(words: Uint32Array): Uint8Array {
  const out = new Uint8Array(words.length * 4);
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const base = i * 4;
    out[base] = w & 0xff;
    out[base + 1] = (w >>> 8) & 0xff;
    out[base + 2] = (w >>> 16) & 0xff;
    out[base + 3] = (w >>> 24) & 0xff;
  }
  return out;
}

// ── RV32I Assembler ──

const REG_ALIASES: Record<string, number> = {
  zero: 0,
  ra: 1,
  sp: 2,
  gp: 3,
  tp: 4,
  t0: 5,
  t1: 6,
  t2: 7,
  s0: 8,
  fp: 8,
  s1: 9,
  a0: 10,
  a1: 11,
  a2: 12,
  a3: 13,
  a4: 14,
  a5: 15,
  a6: 16,
  a7: 17,
  s2: 18,
  s3: 19,
  s4: 20,
  s5: 21,
  s6: 22,
  s7: 23,
  s8: 24,
  s9: 25,
  s10: 26,
  s11: 27,
  t3: 28,
  t4: 29,
  t5: 30,
  t6: 31,
};

function parseRegister(token: string): number {
  const clean = token.trim().toLowerCase();
  if (/^x([0-9]|[12][0-9]|3[01])$/.test(clean)) {
    return Number.parseInt(clean.slice(1), 10);
  }
  const alias = REG_ALIASES[clean];
  if (alias !== undefined) {
    return alias;
  }
  throw new Error(`Unknown RV32I register '${token}'`);
}

function parseImmediate(token: string): number {
  const s = token.trim();
  if (s.length >= 3 && s.startsWith("'") && s.endsWith("'")) {
    const inner = s.slice(1, -1);
    if (inner === "\\n") return 10;
    if (inner === "\\r") return 13;
    if (inner === "\\t") return 9;
    if (inner === "\\0") return 0;
    if (inner === "\\\\") return 92;
    if (inner === "\\'") return 39;
    if (inner.length === 1) return inner.charCodeAt(0);
  }
  if (/^[+-]?0x[0-9a-fA-F]+$/.test(s)) {
    return Number.parseInt(s, 16);
  }
  if (/^[+-]?0b[01]+$/.test(s)) {
    const neg = s.startsWith("-");
    const digits = s.replace(/^[+-]?0b/, "");
    const val = Number.parseInt(digits, 2);
    return neg ? -val : val;
  }
  if (/^[+-]?\d+$/.test(s)) {
    return Number.parseInt(s, 10);
  }
  throw new Error(`Invalid immediate operand '${token}'`);
}

function resolveTargetOffset(token: string, pc: number, labels?: ReadonlyMap<string, number>): number {
  const clean = token.trim();
  if (labels?.has(clean)) {
    return labels.get(clean)! - pc;
  }
  return parseImmediate(clean);
}

function parseMemOperand(token: string): { offset: number; rs1: number } {
  const clean = token.trim();
  const match = /^([^(]*)\(([^)]+)\)$/.exec(clean);
  if (!match) {
    throw new Error(`Invalid memory operand '${token}', expected 'offset(rs1)'`);
  }
  const offStr = match[1]!.trim();
  const offset = offStr.length === 0 ? 0 : parseImmediate(offStr);
  const rs1 = parseRegister(match[2]!);
  return { offset, rs1 };
}

function stripComment(line: string): string {
  let inSingleQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && line[i - 1] !== "\\") {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (!inSingleQuote) {
      if (ch === "#" || ch === ";") {
        return line.slice(0, i);
      }
      if (ch === "/" && line[i + 1] === "/") {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function splitOperands(rest: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (ch === "'" && rest[i - 1] !== "\\") {
      inQuote = !inQuote;
      cur += ch;
    } else if (ch === "," && !inQuote) {
      const trimmed = cur.trim();
      if (trimmed.length > 0) out.push(trimmed);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const trimmed = cur.trim();
  if (trimmed.length > 0) out.push(trimmed);
  return out;
}

function assertSignedRange(val: number, bits: number, context: string): void {
  const min = -(1 << (bits - 1));
  const max = (1 << (bits - 1)) - 1;
  if (val < min || val > max) {
    throw new Error(`${context} immediate ${val} out of signed ${bits}-bit range [${min}, ${max}]`);
  }
}

function encodeR(funct7: number, rs2: number, rs1: number, funct3: number, rd: number): number {
  return (
    (((funct7 & 0x7f) << 25) |
      ((rs2 & 0x1f) << 20) |
      ((rs1 & 0x1f) << 15) |
      ((funct3 & 0x7) << 12) |
      ((rd & 0x1f) << 7) |
      0x33) >>>
    0
  );
}

function encodeI(imm: number, rs1: number, funct3: number, rd: number, opcode: number): number {
  return (
    (((imm & 0xfff) << 20) | ((rs1 & 0x1f) << 15) | ((funct3 & 0x7) << 12) | ((rd & 0x1f) << 7) | (opcode & 0x7f)) >>> 0
  );
}

function encodeS(imm: number, rs2: number, rs1: number, funct3: number): number {
  return (
    ((((imm >> 5) & 0x7f) << 25) |
      ((rs2 & 0x1f) << 20) |
      ((rs1 & 0x1f) << 15) |
      ((funct3 & 0x7) << 12) |
      ((imm & 0x1f) << 7) |
      0x23) >>>
    0
  );
}

function encodeB(offset: number, rs2: number, rs1: number, funct3: number): number {
  if ((offset & 1) !== 0) {
    throw new Error(`Branch offset ${offset} must be 2-byte aligned`);
  }
  assertSignedRange(offset, 13, "Branch");
  return (
    ((((offset >> 12) & 1) << 31) |
      (((offset >> 5) & 0x3f) << 25) |
      ((rs2 & 0x1f) << 20) |
      ((rs1 & 0x1f) << 15) |
      ((funct3 & 0x7) << 12) |
      (((offset >> 1) & 0xf) << 8) |
      (((offset >> 11) & 1) << 7) |
      0x63) >>>
    0
  );
}

function encodeU(imm20: number, rd: number, opcode: number): number {
  return (((imm20 & 0xfffff) << 12) | ((rd & 0x1f) << 7) | (opcode & 0x7f)) >>> 0;
}

function encodeJ(offset: number, rd: number): number {
  if ((offset & 1) !== 0) {
    throw new Error(`Jump offset ${offset} must be 2-byte aligned`);
  }
  assertSignedRange(offset, 21, "JAL");
  return (
    ((((offset >> 20) & 1) << 31) |
      (((offset >> 1) & 0x3ff) << 21) |
      (((offset >> 11) & 1) << 20) |
      (((offset >> 12) & 0xff) << 12) |
      ((rd & 0x1f) << 7) |
      0x6f) >>>
    0
  );
}

function parseInstructionParts(statement: string): { mnemonic: string; ops: string[] } {
  const trimmed = statement.trim();
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) {
    return { mnemonic: trimmed.toUpperCase(), ops: [] };
  }
  const mnemonic = trimmed.slice(0, spaceIdx).toUpperCase();
  const rest = trimmed.slice(spaceIdx + 1);
  return { mnemonic, ops: splitOperands(rest) };
}

function expectOperandCount(mnemonic: string, ops: string[], expected: number): void {
  if (ops.length !== expected) {
    throw new Error(`${mnemonic} expects ${expected} operand(s), got ${ops.length}`);
  }
}

function expandPseudoLi(rd: number, imm32: number): number[] {
  const signed = imm32 | 0;
  if (signed >= -2048 && signed <= 2047) {
    return [encodeI(signed, 0, 0, rd, 0x13)];
  }
  const lo12 = (signed << 20) >> 20;
  const hi20 = ((signed - lo12) >>> 12) & 0xfffff;
  const out = [encodeU(hi20, rd, 0x37)];
  if (lo12 !== 0) {
    out.push(encodeI(lo12, rd, 0, rd, 0x13));
  }
  return out;
}

function encodeStatementWords(statement: string, pc: number, labels?: ReadonlyMap<string, number>): number[] {
  const { mnemonic, ops } = parseInstructionParts(statement);

  switch (mnemonic) {
    // Pseudo-ops
    case "NOP":
      expectOperandCount(mnemonic, ops, 0);
      return [encodeI(0, 0, 0, 0, 0x13)];
    case "RET":
      expectOperandCount(mnemonic, ops, 0);
      return [encodeI(0, 1, 0, 0, 0x67)];
    case "MV": {
      expectOperandCount(mnemonic, ops, 2);
      return [encodeI(0, parseRegister(ops[1]!), 0, parseRegister(ops[0]!), 0x13)];
    }
    case "NOT": {
      expectOperandCount(mnemonic, ops, 2);
      return [encodeI(-1, parseRegister(ops[1]!), 4, parseRegister(ops[0]!), 0x13)];
    }
    case "NEG": {
      expectOperandCount(mnemonic, ops, 2);
      return [encodeR(0x20, parseRegister(ops[1]!), 0, 0, parseRegister(ops[0]!))];
    }
    case "J": {
      expectOperandCount(mnemonic, ops, 1);
      return [encodeJ(resolveTargetOffset(ops[0]!, pc, labels), 0)];
    }
    case "JR": {
      expectOperandCount(mnemonic, ops, 1);
      return [encodeI(0, parseRegister(ops[0]!), 0, 0, 0x67)];
    }
    case "BEQZ": {
      expectOperandCount(mnemonic, ops, 2);
      return [encodeB(resolveTargetOffset(ops[1]!, pc, labels), 0, parseRegister(ops[0]!), 0)];
    }
    case "BNEZ": {
      expectOperandCount(mnemonic, ops, 2);
      return [encodeB(resolveTargetOffset(ops[1]!, pc, labels), 0, parseRegister(ops[0]!), 1)];
    }
    case "LI": {
      expectOperandCount(mnemonic, ops, 2);
      return expandPseudoLi(parseRegister(ops[0]!), parseImmediate(ops[1]!));
    }

    // U-type
    case "LUI": {
      expectOperandCount(mnemonic, ops, 2);
      const imm = parseImmediate(ops[1]!);
      if (imm < -0x80000 || imm > 0xfffff) {
        throw new Error(`LUI immediate ${imm} out of 20-bit range`);
      }
      return [encodeU(imm, parseRegister(ops[0]!), 0x37)];
    }
    case "AUIPC": {
      expectOperandCount(mnemonic, ops, 2);
      const imm = parseImmediate(ops[1]!);
      if (imm < -0x80000 || imm > 0xfffff) {
        throw new Error(`AUIPC immediate ${imm} out of 20-bit range`);
      }
      return [encodeU(imm, parseRegister(ops[0]!), 0x17)];
    }

    // J-type & JALR
    case "JAL": {
      if (ops.length === 1) {
        return [encodeJ(resolveTargetOffset(ops[0]!, pc, labels), 1)];
      }
      expectOperandCount(mnemonic, ops, 2);
      return [encodeJ(resolveTargetOffset(ops[1]!, pc, labels), parseRegister(ops[0]!))];
    }
    case "JALR": {
      if (ops.length === 1) {
        return [encodeI(0, parseRegister(ops[0]!), 0, 1, 0x67)];
      }
      if (ops.length === 2) {
        const rd = parseRegister(ops[0]!);
        const { offset, rs1 } = parseMemOperand(ops[1]!);
        assertSignedRange(offset, 12, mnemonic);
        return [encodeI(offset, rs1, 0, rd, 0x67)];
      }
      expectOperandCount(mnemonic, ops, 3);
      const rd = parseRegister(ops[0]!);
      const rs1 = parseRegister(ops[1]!);
      const offset = parseImmediate(ops[2]!);
      assertSignedRange(offset, 12, mnemonic);
      return [encodeI(offset, rs1, 0, rd, 0x67)];
    }

    // B-type
    case "BEQ":
    case "BNE":
    case "BLT":
    case "BGE":
    case "BLTU":
    case "BGEU": {
      expectOperandCount(mnemonic, ops, 3);
      const funct3Map: Record<string, number> = {
        BEQ: 0,
        BNE: 1,
        BLT: 4,
        BGE: 5,
        BLTU: 6,
        BGEU: 7,
      };
      return [
        encodeB(
          resolveTargetOffset(ops[2]!, pc, labels),
          parseRegister(ops[1]!),
          parseRegister(ops[0]!),
          funct3Map[mnemonic]!,
        ),
      ];
    }

    // Loads
    case "LB":
    case "LH":
    case "LW":
    case "LBU":
    case "LHU": {
      expectOperandCount(mnemonic, ops, 2);
      const funct3Map: Record<string, number> = {
        LB: 0,
        LH: 1,
        LW: 2,
        LBU: 4,
        LHU: 5,
      };
      const rd = parseRegister(ops[0]!);
      const { offset, rs1 } = parseMemOperand(ops[1]!);
      assertSignedRange(offset, 12, mnemonic);
      return [encodeI(offset, rs1, funct3Map[mnemonic]!, rd, 0x03)];
    }

    // Stores
    case "SB":
    case "SH":
    case "SW": {
      expectOperandCount(mnemonic, ops, 2);
      const funct3Map: Record<string, number> = {
        SB: 0,
        SH: 1,
        SW: 2,
      };
      const rs2 = parseRegister(ops[0]!);
      const { offset, rs1 } = parseMemOperand(ops[1]!);
      assertSignedRange(offset, 12, mnemonic);
      return [encodeS(offset, rs2, rs1, funct3Map[mnemonic]!)];
    }

    // I-type ALU
    case "ADDI":
    case "SLTI":
    case "SLTIU":
    case "XORI":
    case "ORI":
    case "ANDI": {
      expectOperandCount(mnemonic, ops, 3);
      const funct3Map: Record<string, number> = {
        ADDI: 0,
        SLTI: 2,
        SLTIU: 3,
        XORI: 4,
        ORI: 6,
        ANDI: 7,
      };
      const imm = parseImmediate(ops[2]!);
      assertSignedRange(imm, 12, mnemonic);
      return [encodeI(imm, parseRegister(ops[1]!), funct3Map[mnemonic]!, parseRegister(ops[0]!), 0x13)];
    }

    // Shifts immediate
    case "SLLI":
    case "SRLI":
    case "SRAI": {
      expectOperandCount(mnemonic, ops, 3);
      const shamt = parseImmediate(ops[2]!);
      if (shamt < 0 || shamt > 31) {
        throw new Error(`${mnemonic} shift amount ${shamt} out of range [0, 31]`);
      }
      const funct3 = mnemonic === "SLLI" ? 1 : 5;
      const funct7 = mnemonic === "SRAI" ? 0x20 : 0x00;
      return [encodeI((funct7 << 5) | shamt, parseRegister(ops[1]!), funct3, parseRegister(ops[0]!), 0x13)];
    }

    // R-type ALU
    case "ADD":
    case "SUB":
    case "SLL":
    case "SLT":
    case "SLTU":
    case "XOR":
    case "SRL":
    case "SRA":
    case "OR":
    case "AND": {
      expectOperandCount(mnemonic, ops, 3);
      const spec: Record<string, [number, number]> = {
        ADD: [0x00, 0],
        SUB: [0x20, 0],
        SLL: [0x00, 1],
        SLT: [0x00, 2],
        SLTU: [0x00, 3],
        XOR: [0x00, 4],
        SRL: [0x00, 5],
        SRA: [0x20, 5],
        OR: [0x00, 6],
        AND: [0x00, 7],
      };
      const [funct7, funct3] = spec[mnemonic]!;
      return [encodeR(funct7, parseRegister(ops[2]!), parseRegister(ops[1]!), funct3, parseRegister(ops[0]!))];
    }

    // System / Fence
    case "ECALL":
      expectOperandCount(mnemonic, ops, 0);
      return [0x00000073];
    case "EBREAK":
      expectOperandCount(mnemonic, ops, 0);
      return [0x00100073];
    case "FENCE":
      return [0x0ff0000f];

    default:
      throw new Error(`Unsupported RV32I instruction '${mnemonic}'`);
  }
}

/**
 * Encode a single RV32I assembly instruction into a 32-bit machine word.
 */
export function encodeRv32i(instruction: string, pc = 0, labels?: ReadonlyMap<string, number>): number {
  const cleaned = stripComment(instruction).trim();
  if (cleaned.length === 0) {
    throw new Error("Cannot encode empty RV32I instruction");
  }
  const words = encodeStatementWords(cleaned, pc, labels);
  if (words.length !== 1) {
    throw new Error(`Instruction '${cleaned}' expands to ${words.length} words; use assembleRv32i()`);
  }
  return words[0]!;
}

/**
 * Two-pass RISC-V RV32I assembler supporting labels, all RV32I base instructions,
 * pseudo-ops (`LI`, `NOP`, `J`, `MV`, `RET`), and ABI register aliases.
 */
export function assembleRv32i(lines: readonly string[]): Uint32Array {
  const labels = new Map<string, number>();
  const statements: Array<{ pc: number; text: string }> = [];
  let pc = 0;

  // Pass 1: collect labels & compute statement addresses
  for (let i = 0; i < lines.length; i++) {
    let text = stripComment(lines[i]!).trim();
    if (text.length === 0) continue;

    while (true) {
      const labelMatch = /^([A-Za-z_.$][A-Za-z0-9_.$]*)\s*:(.*)$/.exec(text);
      if (!labelMatch) break;
      const labelName = labelMatch[1]!;
      if (labels.has(labelName)) {
        throw new Error(`Duplicate label '${labelName}' at line ${i + 1}`);
      }
      labels.set(labelName, pc);
      text = labelMatch[2]!.trim();
    }

    if (text.length === 0) continue;

    const { mnemonic, ops } = parseInstructionParts(text);
    let wordCount = 1;
    if (mnemonic === "LI") {
      expectOperandCount(mnemonic, ops, 2);
      wordCount = expandPseudoLi(parseRegister(ops[0]!), parseImmediate(ops[1]!)).length;
    }

    statements.push({ pc, text });
    pc += wordCount * 4;
  }

  // Pass 2: encode all statements using resolved label addresses
  const words: number[] = [];
  for (const stmt of statements) {
    const encoded = encodeStatementWords(stmt.text, stmt.pc, labels);
    for (const w of encoded) {
      words.push(w);
    }
  }

  return new Uint32Array(words);
}

// ── RV32I CPU Core ──

export interface Rv32iCoreOptions {
  memorySize?: number | undefined;
  pc?: number | undefined;
  mmioRead?: ((addr: number, sizeBytes: number) => number) | undefined;
  mmioWrite?: ((addr: number, value: number, sizeBytes: number) => void) | undefined;
}

export interface Rv32iStepResult {
  halted: boolean;
  pc: number;
  instruction: number;
}

export interface Rv32iRunResult {
  executed: number;
  halted: boolean;
  pc: number;
}

/**
 * Software emulator for a RISC-V RV32I base integer CPU core with RAM and MMIO hooks.
 */
export class Rv32iCore {
  public readonly regs: Uint32Array;
  public readonly memory: Uint8Array;
  public pc: number;
  public halted: boolean;
  public mmioRead?: ((addr: number, sizeBytes: number) => number) | undefined;
  public mmioWrite?: ((addr: number, value: number, sizeBytes: number) => void) | undefined;

  constructor(options?: Rv32iCoreOptions) {
    const memSize = options?.memorySize ?? 64 * 1024;
    if (memSize < 0) {
      throw new Error(`Invalid RV32I memorySize: ${memSize}`);
    }
    this.regs = new Uint32Array(32);
    this.memory = new Uint8Array(memSize);
    this.pc = (options?.pc ?? 0) >>> 0;
    this.halted = false;
    this.mmioRead = options?.mmioRead;
    this.mmioWrite = options?.mmioWrite;
  }

  /** Read register `index` (0..31) as an unsigned 32-bit integer (`x0` is always 0). */
  public getReg(index: number): number {
    if (index < 0 || index > 31) {
      throw new RangeError(`Register index ${index} out of range [0, 31]`);
    }
    return index === 0 ? 0 : this.regs[index]!;
  }

  /** Write register `index` (0..31); writes to `x0` are ignored. */
  public setReg(index: number, value: number): void {
    if (index < 0 || index > 31) {
      throw new RangeError(`Register index ${index} out of range [0, 31]`);
    }
    if (index !== 0) {
      this.regs[index] = value >>> 0;
    }
  }

  /** Load raw bytes into core memory at `baseAddr` (default 0). */
  public loadBinary(bytes: Uint8Array, baseAddr = 0): void {
    const start = baseAddr >>> 0;
    if (start + bytes.length > this.memory.length) {
      throw new RangeError(
        `Binary (${bytes.length} bytes at 0x${start.toString(16)}) exceeds memory size (${this.memory.length} bytes)`,
      );
    }
    this.memory.set(bytes, start);
  }

  /** Parse Intel HEX firmware and load it into core memory starting at base 0. */
  public loadIntelHex(hexText: string): void {
    const bytes = parseIntelHex(hexText);
    this.loadBinary(bytes, 0);
  }

  /** Reset CPU registers, `pc` (default 0), and halted flag (preserving loaded RAM). */
  public reset(pc = 0): void {
    this.regs.fill(0);
    this.pc = pc >>> 0;
    this.halted = false;
  }

  private readMemUnsigned(addr: number, sizeBytes: number): number {
    const uaddr = addr >>> 0;
    if (uaddr + sizeBytes <= this.memory.length) {
      let val = 0;
      for (let i = 0; i < sizeBytes; i++) {
        val |= this.memory[uaddr + i]! << (i * 8);
      }
      return val >>> 0;
    }
    if (this.mmioRead) {
      return this.mmioRead(uaddr, sizeBytes) >>> 0;
    }
    throw new RangeError(`RV32I memory read out of bounds at 0x${uaddr.toString(16)} (${sizeBytes} bytes)`);
  }

  private writeMem(addr: number, value: number, sizeBytes: number): void {
    const uaddr = addr >>> 0;
    const uval = value >>> 0;
    if (uaddr + sizeBytes <= this.memory.length) {
      for (let i = 0; i < sizeBytes; i++) {
        this.memory[uaddr + i] = (uval >>> (i * 8)) & 0xff;
      }
      return;
    }
    if (this.mmioWrite) {
      this.mmioWrite(uaddr, uval, sizeBytes);
      return;
    }
    throw new RangeError(`RV32I memory write out of bounds at 0x${uaddr.toString(16)} (${sizeBytes} bytes)`);
  }

  /** Fetch, decode, and execute a single RV32I instruction. */
  public step(): Rv32iStepResult {
    if (this.halted) {
      return { halted: true, pc: this.pc, instruction: 0 };
    }

    const pc = this.pc >>> 0;
    if ((pc & 3) !== 0) {
      throw new Error(`Unaligned instruction fetch at PC 0x${pc.toString(16)}`);
    }
    if (pc + 4 > this.memory.length) {
      throw new RangeError(`Instruction fetch out of bounds at PC 0x${pc.toString(16)}`);
    }

    const instr =
      (this.memory[pc]! | (this.memory[pc + 1]! << 8) | (this.memory[pc + 2]! << 16) | (this.memory[pc + 3]! << 24)) >>>
      0;

    const opcode = instr & 0x7f;
    const rd = (instr >>> 7) & 0x1f;
    const funct3 = (instr >>> 12) & 0x7;
    const rs1 = (instr >>> 15) & 0x1f;
    const rs2 = (instr >>> 20) & 0x1f;
    const funct7 = (instr >>> 25) & 0x7f;

    const rs1Val = this.regs[rs1]!;
    const rs2Val = this.regs[rs2]!;
    let nextPc = (pc + 4) >>> 0;

    switch (opcode) {
      case 0x37: {
        // LUI
        const immU = (instr & 0xfffff000) >>> 0;
        if (rd !== 0) this.regs[rd] = immU;
        break;
      }
      case 0x17: {
        // AUIPC
        const immU = (instr & 0xfffff000) >>> 0;
        if (rd !== 0) this.regs[rd] = (pc + immU) >>> 0;
        break;
      }
      case 0x6f: {
        // JAL
        const immJ =
          (((instr | 0) >> 31) << 20) |
          (((instr >>> 12) & 0xff) << 12) |
          (((instr >>> 20) & 1) << 11) |
          (((instr >>> 21) & 0x3ff) << 1);
        if (rd !== 0) this.regs[rd] = (pc + 4) >>> 0;
        nextPc = (pc + immJ) >>> 0;
        break;
      }
      case 0x67: {
        // JALR
        const immI = (instr | 0) >> 20;
        const target = ((rs1Val + immI) & ~1) >>> 0;
        if (rd !== 0) this.regs[rd] = (pc + 4) >>> 0;
        nextPc = target;
        break;
      }
      case 0x63: {
        // BRANCH
        const immB =
          (((instr | 0) >> 31) << 12) |
          (((instr >>> 7) & 1) << 11) |
          (((instr >>> 25) & 0x3f) << 5) |
          (((instr >>> 8) & 0xf) << 1);
        let take = false;
        switch (funct3) {
          case 0: // BEQ
            take = (rs1Val | 0) === (rs2Val | 0);
            break;
          case 1: // BNE
            take = (rs1Val | 0) !== (rs2Val | 0);
            break;
          case 4: // BLT
            take = (rs1Val | 0) < (rs2Val | 0);
            break;
          case 5: // BGE
            take = (rs1Val | 0) >= (rs2Val | 0);
            break;
          case 6: // BLTU
            take = rs1Val >>> 0 < rs2Val >>> 0;
            break;
          case 7: // BGEU
            take = rs1Val >>> 0 >= rs2Val >>> 0;
            break;
          default:
            throw new Error(`Invalid BRANCH funct3=${funct3} at PC 0x${pc.toString(16)}`);
        }
        if (take) nextPc = (pc + immB) >>> 0;
        break;
      }
      case 0x03: {
        // LOAD
        const immI = (instr | 0) >> 20;
        const addr = (rs1Val + immI) >>> 0;
        let result = 0;
        switch (funct3) {
          case 0: {
            // LB
            const b = this.readMemUnsigned(addr, 1) & 0xff;
            result = ((b << 24) >> 24) >>> 0;
            break;
          }
          case 1: {
            // LH
            const h = this.readMemUnsigned(addr, 2) & 0xffff;
            result = ((h << 16) >> 16) >>> 0;
            break;
          }
          case 2: // LW
            result = this.readMemUnsigned(addr, 4) >>> 0;
            break;
          case 4: // LBU
            result = this.readMemUnsigned(addr, 1) & 0xff;
            break;
          case 5: // LHU
            result = this.readMemUnsigned(addr, 2) & 0xffff;
            break;
          default:
            throw new Error(`Invalid LOAD funct3=${funct3} at PC 0x${pc.toString(16)}`);
        }
        if (rd !== 0) this.regs[rd] = result;
        break;
      }
      case 0x23: {
        // STORE
        const immS = (((instr | 0) >> 25) << 5) | ((instr >>> 7) & 0x1f);
        const addr = (rs1Val + immS) >>> 0;
        switch (funct3) {
          case 0: // SB
            this.writeMem(addr, rs2Val & 0xff, 1);
            break;
          case 1: // SH
            this.writeMem(addr, rs2Val & 0xffff, 2);
            break;
          case 2: // SW
            this.writeMem(addr, rs2Val >>> 0, 4);
            break;
          default:
            throw new Error(`Invalid STORE funct3=${funct3} at PC 0x${pc.toString(16)}`);
        }
        break;
      }
      case 0x13: {
        // OP-IMM
        const immI = (instr | 0) >> 20;
        const shamt = rs2;
        let result = 0;
        switch (funct3) {
          case 0: // ADDI
            result = (rs1Val + immI) >>> 0;
            break;
          case 1: // SLLI
            if (funct7 !== 0x00) {
              throw new Error(`Invalid SLLI funct7=0x${funct7.toString(16)} at PC 0x${pc.toString(16)}`);
            }
            result = (rs1Val << shamt) >>> 0;
            break;
          case 2: // SLTI
            result = (rs1Val | 0) < immI ? 1 : 0;
            break;
          case 3: // SLTIU
            result = rs1Val >>> 0 < immI >>> 0 ? 1 : 0;
            break;
          case 4: // XORI
            result = (rs1Val ^ immI) >>> 0;
            break;
          case 5: // SRLI / SRAI
            if (funct7 === 0x00) {
              result = (rs1Val >>> shamt) >>> 0;
            } else if (funct7 === 0x20) {
              result = ((rs1Val | 0) >> shamt) >>> 0;
            } else {
              throw new Error(`Invalid SRLI/SRAI funct7=0x${funct7.toString(16)} at PC 0x${pc.toString(16)}`);
            }
            break;
          case 6: // ORI
            result = (rs1Val | immI) >>> 0;
            break;
          case 7: // ANDI
            result = (rs1Val & immI) >>> 0;
            break;
        }
        if (rd !== 0) this.regs[rd] = result;
        break;
      }
      case 0x33: {
        // OP
        let result = 0;
        switch (funct3) {
          case 0: // ADD / SUB
            if (funct7 === 0x00) result = (rs1Val + rs2Val) >>> 0;
            else if (funct7 === 0x20) result = (rs1Val - rs2Val) >>> 0;
            else throw new Error(`Invalid ADD/SUB funct7=0x${funct7.toString(16)} at PC 0x${pc.toString(16)}`);
            break;
          case 1: // SLL
            if (funct7 !== 0x00) throw new Error(`Invalid SLL funct7=0x${funct7.toString(16)}`);
            result = (rs1Val << (rs2Val & 0x1f)) >>> 0;
            break;
          case 2: // SLT
            if (funct7 !== 0x00) throw new Error(`Invalid SLT funct7=0x${funct7.toString(16)}`);
            result = (rs1Val | 0) < (rs2Val | 0) ? 1 : 0;
            break;
          case 3: // SLTU
            if (funct7 !== 0x00) throw new Error(`Invalid SLTU funct7=0x${funct7.toString(16)}`);
            result = rs1Val >>> 0 < rs2Val >>> 0 ? 1 : 0;
            break;
          case 4: // XOR
            if (funct7 !== 0x00) throw new Error(`Invalid XOR funct7=0x${funct7.toString(16)}`);
            result = (rs1Val ^ rs2Val) >>> 0;
            break;
          case 5: // SRL / SRA
            if (funct7 === 0x00) result = (rs1Val >>> (rs2Val & 0x1f)) >>> 0;
            else if (funct7 === 0x20) result = ((rs1Val | 0) >> (rs2Val & 0x1f)) >>> 0;
            else throw new Error(`Invalid SRL/SRA funct7=0x${funct7.toString(16)}`);
            break;
          case 6: // OR
            if (funct7 !== 0x00) throw new Error(`Invalid OR funct7=0x${funct7.toString(16)}`);
            result = (rs1Val | rs2Val) >>> 0;
            break;
          case 7: // AND
            if (funct7 !== 0x00) throw new Error(`Invalid AND funct7=0x${funct7.toString(16)}`);
            result = (rs1Val & rs2Val) >>> 0;
            break;
        }
        if (rd !== 0) this.regs[rd] = result;
        break;
      }
      case 0x0f: {
        // FENCE (no-op in single-hart sequential emulator)
        break;
      }
      case 0x73: {
        // SYSTEM (ECALL / EBREAK)
        if (instr === 0x00000073 || instr === 0x00100073) {
          this.halted = true;
          this.regs[0] = 0;
          return { halted: true, pc: this.pc, instruction: instr };
        }
        throw new Error(`Unsupported SYSTEM instruction 0x${instr.toString(16)} at PC 0x${pc.toString(16)}`);
      }
      default:
        throw new Error(
          `Unsupported RV32I opcode 0x${opcode.toString(16)} (instr 0x${instr.toString(16)}) at PC 0x${pc.toString(16)}`,
        );
    }

    this.regs[0] = 0;
    this.pc = nextPc;
    return { halted: false, pc: this.pc, instruction: instr };
  }

  /** Execute up to `maxInstructions` (default 10,000) or until `halted` becomes true. */
  public run(maxInstructions = 10_000): Rv32iRunResult {
    const limit = Math.max(0, Math.floor(maxInstructions));
    let executed = 0;
    while (!this.halted && executed < limit) {
      this.step();
      executed++;
    }
    return {
      executed,
      halted: this.halted,
      pc: this.pc,
    };
  }
}

// ── Simulator MMIO Integration ──

export const RV32I_MMIO_GPIO_OUT = 0x40000000;
export const RV32I_MMIO_GPIO_IN = 0x40000004;
export const RV32I_MMIO_GPIO_DIR = 0x40000008;
export const RV32I_MMIO_UART_TX = 0x40000010;
export const RV32I_MMIO_OLED_PIXEL = 0x40000020;

export interface AttachRv32iOptions {
  gpioPinMap?: Record<number, string> | undefined;
  instructionsPerTick?: number | undefined;
}

/**
 * Wire an `Rv32iCore` to a `McuFirmwareSimulator` via standard MMIO registers:
 * - `0x40000000` `GPIO_OUT` (32-bit bitmask -> `ctx.digitalWrite`)
 * - `0x40000004` `GPIO_IN` (32-bit bitmask <- `ctx.digitalRead`)
 * - `0x40000008` `GPIO_DIR` (bit `k`: `1` = OUTPUT, `0` = INPUT -> `ctx.pinMode`)
 * - `0x40000010` `UART_TX` (byte write -> buffered until `\n` and flushed to `ctx.serialPrintln`)
 * - `0x40000020` `OLED_PIXEL` (`(x & 0xff) | ((y & 0xff) << 8) | ((color & 1) << 16)` -> `ctx.drawPixel`)
 */
export function attachRv32iToSimulator(sim: McuFirmwareSimulator, core: Rv32iCore, options?: AttachRv32iOptions): void {
  const gpioPinMap = options?.gpioPinMap;
  const instructionsPerTick = options?.instructionsPerTick ?? 200;

  // Pre-resolve pin names for bits 0..31
  const resolvedPins: Array<string | undefined> = new Array(32);
  for (let k = 0; k < 32; k++) {
    const mapped = gpioPinMap?.[k];
    if (mapped !== undefined) {
      resolvedPins[k] = mapped;
    } else if (sim.resolvePinNet(String(k)) !== undefined) {
      resolvedPins[k] = String(k);
    }
  }

  let gpioOutState = 0;
  let gpioDirState = 0;
  let dirConfigured = false;
  const drivenBits = new Set<number>();
  let uartBuffer = "";
  let activeCtx: FirmwareRuntimeContext | null = null;

  const prevRead = core.mmioRead;
  const prevWrite = core.mmioWrite;

  const syncGpioOut = (ctx: FirmwareRuntimeContext): void => {
    for (let k = 0; k < 32; k++) {
      const pin = resolvedPins[k];
      if (!pin) continue;
      const bit = ((gpioOutState >>> k) & 1) as 0 | 1;
      if (dirConfigured) {
        if (((gpioDirState >>> k) & 1) === 1) {
          ctx.digitalWrite(pin, bit);
        }
      } else {
        // If GPIO_DIR has not been configured yet, drive pins that are asserted
        // or were previously driven, avoiding clobbering passive/input pullups.
        if (bit === 1 || drivenBits.has(k)) {
          drivenBits.add(k);
          ctx.digitalWrite(pin, bit);
        }
      }
    }
  };

  core.mmioRead = (addr: number, sizeBytes: number): number => {
    const uaddr = addr >>> 0;
    const base = uaddr & ~3;
    const shift = (uaddr & 3) * 8;
    const mask = sizeBytes === 1 ? 0xff : sizeBytes === 2 ? 0xffff : 0xffffffff;

    if (base === RV32I_MMIO_GPIO_OUT) {
      return ((gpioOutState >>> shift) & mask) >>> 0;
    }

    if (base === RV32I_MMIO_GPIO_IN) {
      let inMask = 0;
      if (activeCtx) {
        for (let k = 0; k < 32; k++) {
          const pin = resolvedPins[k];
          if (!pin) continue;
          if (activeCtx.digitalRead(pin) === 1) {
            inMask = (inMask | (1 << k)) >>> 0;
          }
        }
      }
      return ((inMask >>> shift) & mask) >>> 0;
    }

    if (base === RV32I_MMIO_GPIO_DIR) {
      return ((gpioDirState >>> shift) & mask) >>> 0;
    }

    if (base === RV32I_MMIO_UART_TX || base === RV32I_MMIO_OLED_PIXEL) {
      return 0;
    }

    return prevRead ? prevRead(uaddr, sizeBytes) : 0;
  };

  core.mmioWrite = (addr: number, value: number, sizeBytes: number): void => {
    const uaddr = addr >>> 0;
    const uval = value >>> 0;

    if (uaddr === RV32I_MMIO_GPIO_OUT || (uaddr > RV32I_MMIO_GPIO_OUT && uaddr < RV32I_MMIO_GPIO_OUT + 4)) {
      const shift = (uaddr - RV32I_MMIO_GPIO_OUT) * 8;
      const laneMask = sizeBytes === 1 ? 0xff : sizeBytes === 2 ? 0xffff : 0xffffffff;
      const shiftedMask = (laneMask << shift) >>> 0;
      gpioOutState = ((gpioOutState & ~shiftedMask) | ((uval & laneMask) << shift)) >>> 0;
      if (activeCtx) {
        syncGpioOut(activeCtx);
      }
      return;
    }

    if (uaddr === RV32I_MMIO_GPIO_DIR || (uaddr > RV32I_MMIO_GPIO_DIR && uaddr < RV32I_MMIO_GPIO_DIR + 4)) {
      const shift = (uaddr - RV32I_MMIO_GPIO_DIR) * 8;
      const laneMask = sizeBytes === 1 ? 0xff : sizeBytes === 2 ? 0xffff : 0xffffffff;
      const shiftedMask = (laneMask << shift) >>> 0;
      const prevDir = gpioDirState;
      gpioDirState = ((gpioDirState & ~shiftedMask) | ((uval & laneMask) << shift)) >>> 0;
      const firstDirWrite = !dirConfigured;
      dirConfigured = true;
      if (activeCtx) {
        for (let k = 0; k < 32; k++) {
          const pin = resolvedPins[k];
          if (!pin) continue;
          const isOut = ((gpioDirState >>> k) & 1) === 1;
          const wasOut = ((prevDir >>> k) & 1) === 1;
          if (firstDirWrite || isOut !== wasOut) {
            activeCtx.pinMode(pin, isOut ? "OUTPUT" : "INPUT");
            if (isOut) {
              activeCtx.digitalWrite(pin, ((gpioOutState >>> k) & 1) as 0 | 1);
            }
          }
        }
      }
      return;
    }

    if (uaddr === RV32I_MMIO_UART_TX) {
      const ch = String.fromCharCode(uval & 0xff);
      if (ch === "\n") {
        if (activeCtx) {
          activeCtx.serialPrintln(uartBuffer);
        }
        uartBuffer = "";
      } else if (ch !== "\r") {
        uartBuffer += ch;
      }
      return;
    }

    if (uaddr === RV32I_MMIO_OLED_PIXEL) {
      if (activeCtx) {
        const x = uval & 0xff;
        const y = (uval >>> 8) & 0xff;
        const color = (uval >>> 16) & 1;
        activeCtx.drawPixel(x, y, color);
      }
      return;
    }

    if (prevWrite) {
      prevWrite(uaddr, uval, sizeBytes);
    }
  };

  sim.setStepHandler((ctx) => {
    activeCtx = ctx;
    try {
      if (!core.halted) {
        core.run(instructionsPerTick);
      }
    } finally {
      activeCtx = null;
    }
  });
}
