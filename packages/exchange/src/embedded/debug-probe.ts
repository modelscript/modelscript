// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/exchange — Pure-TS Embedded Debug Probe & GDB Remote Serial Protocol (RSP) client.
 *
 * Supports `probe-rs`, `openocd`, and generic GDB-RSP stubs over an injectable
 * {@link DebugProbeTransport} (including TCP sockets via {@link createTcpGdbTransport}).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";

export type DebugProbeBackend = "probe-rs" | "openocd" | "gdb-rsp";

export interface DebugProbeTarget {
  readonly backend?: DebugProbeBackend | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly chip?: string | undefined;
  readonly protocol?: "swd" | "jtag" | undefined;
  readonly speedKhz?: number | undefined;
  readonly rttControlBlockAddr?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface DebugProbeConnectionInfo {
  readonly connected: boolean;
  readonly backend: DebugProbeBackend;
  readonly host: string;
  readonly port: number;
  readonly chip?: string | undefined;
  readonly protocol: "swd" | "jtag";
  readonly speedKhz?: number | undefined;
  readonly rttControlBlockAddr?: number | undefined;
}

export interface DebugProbeTransport {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(): void;
  onData(cb: (data: string | Uint8Array) => void): void;
  onOpen(cb: () => void): void;
  onClose(cb: (err?: unknown) => void): void;
  onError(cb: (err: unknown) => void): void;
}

export type DebugProbeTransportFactory = (target: DebugProbeTarget) => DebugProbeTransport;

export interface EmbeddedDebugProbeOptions {
  readonly transportFactory?: DebugProbeTransportFactory | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly sendAcks?: boolean | undefined;
}

export interface DecodedGdbPacket {
  readonly payload: string;
  readonly checksum: string;
  readonly ack?: "+" | "-" | undefined;
}

export interface GdbStopReply {
  readonly raw: string;
  readonly kind: "signal" | "thread_signal" | "exited" | "terminated" | "ok" | "unknown";
  readonly signal?: number | undefined;
  readonly threadId?: string | undefined;
  readonly reason?: string | undefined;
  readonly registers: Record<string, string>;
}

export interface MemoryReadResult {
  readonly address: number;
  readonly addressHex: string;
  readonly length: number;
  readonly hex: string;
  readonly bytes: Uint8Array;
}

export interface MemoryWriteResult {
  readonly address: number;
  readonly addressHex: string;
  readonly bytesWritten: number;
}

export interface RegisterDumpResult {
  readonly rawHex: string;
  readonly registerCount: number;
  readonly registers: number[];
  readonly named: Record<string, number>;
}

export interface BreakpointResult {
  readonly address: number;
  readonly addressHex: string;
  readonly type: "software" | "hardware";
  readonly kind: number;
  readonly active: boolean;
}

export interface FirmwareSegment {
  readonly address: number;
  readonly data: Uint8Array;
}

export interface FlashFirmwareOptions {
  readonly baseAddress?: number | undefined;
  readonly dryRun?: boolean | undefined;
  readonly verify?: boolean | undefined;
  readonly resetAfterFlash?: boolean | undefined;
  readonly chunkSize?: number | undefined;
  readonly useVFlash?: boolean | undefined;
}

export interface FlashFirmwareResult {
  readonly flashed: boolean;
  readonly dryRun: boolean;
  readonly verified: boolean;
  readonly method: "vflash" | "memory" | "dry-run";
  readonly totalBytes: number;
  readonly sha256: string;
  readonly segments: ReadonlyArray<{
    readonly address: number;
    readonly addressHex: string;
    readonly length: number;
  }>;
  readonly resetAfterFlash: boolean;
}

export interface RttReadResult {
  readonly channel: number;
  readonly byteCount: number;
  readonly bytes: Uint8Array;
  readonly hex: string;
  readonly text: string;
  readonly source: "control-block" | "monitor";
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

const ARM_CORTEX_M_REG_NAMES = [
  "r0",
  "r1",
  "r2",
  "r3",
  "r4",
  "r5",
  "r6",
  "r7",
  "r8",
  "r9",
  "r10",
  "r11",
  "r12",
  "sp",
  "lr",
  "pc",
  "xpsr",
] as const;

export function defaultPortForBackend(backend: DebugProbeBackend): number {
  switch (backend) {
    case "probe-rs":
      return 1337;
    case "openocd":
    case "gdb-rsp":
      return 3333;
  }
}

/**
 * Computes the 8-bit modulo-256 GDB RSP checksum for a packet payload, formatted as 2 lowercase hex digits.
 */
export function computeGdbChecksum(payload: string | Uint8Array): string {
  if (payload instanceof Uint8Array) {
    return computeGdbChecksumBytes(payload);
  }
  let hasHighUnicode = false;
  for (let i = 0; i < payload.length; i++) {
    if (payload.charCodeAt(i) > 0xff) {
      hasHighUnicode = true;
      break;
    }
  }
  if (hasHighUnicode) {
    return computeGdbChecksumBytes(textEncoder.encode(payload));
  }
  let sum = 0;
  for (let i = 0; i < payload.length; i++) {
    sum = (sum + payload.charCodeAt(i)) & 0xff;
  }
  return sum.toString(16).padStart(2, "0");
}

/**
 * Encodes a GDB RSP packet as `$<payload>#<cc>`.
 */
export function encodeGdbPacket(payload: string): string {
  return `$${payload}#${computeGdbChecksum(payload)}`;
}

/**
 * Escapes binary payload bytes (`#`, `$`, `}`, `*`) for GDB RSP `vFlashWrite` / `X` packets.
 */
export function escapeGdbBinary(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < data.length; i++) {
    const b = data[i]!;
    if (b === 0x23 || b === 0x24 || b === 0x7d || b === 0x2a) {
      out.push(0x7d, b ^ 0x20);
    } else {
      out.push(b);
    }
  }
  return Uint8Array.from(out);
}

/**
 * Decodes and verifies a GDB RSP packet (`$...#cc`, with optional leading `+`/`-` ACK/NACK).
 * Throws if framing is invalid or the checksum does not match.
 */
export function decodeGdbPacket(rawInput: string | Uint8Array): DecodedGdbPacket {
  const raw = typeof rawInput === "string" ? rawInput : Buffer.from(rawInput).toString("latin1");
  let idx = 0;
  let ack: "+" | "-" | undefined;
  while (idx < raw.length && (raw[idx] === "+" || raw[idx] === "-")) {
    ack = raw[idx] as "+" | "-";
    idx++;
  }

  const body = raw.slice(idx);
  if (!body.startsWith("$")) {
    throw new Error(`Invalid GDB RSP packet: expected '$' start delimiter, got '${raw.slice(0, 32)}'.`);
  }

  const hashIdx = body.indexOf("#", 1);
  if (hashIdx === -1 || hashIdx + 3 > body.length) {
    throw new Error(`Invalid GDB RSP packet: missing '#cc' checksum terminator in '${raw.slice(0, 64)}'.`);
  }
  if (hashIdx + 3 !== body.length) {
    throw new Error(`Invalid GDB RSP packet: unexpected trailing bytes after '#cc' in '${raw.slice(0, 64)}'.`);
  }

  const payload = body.slice(1, hashIdx);
  const checksum = body.slice(hashIdx + 1, hashIdx + 3).toLowerCase();
  if (!/^[0-9a-f]{2}$/.test(checksum)) {
    throw new Error(`Invalid GDB RSP checksum format '${checksum}'.`);
  }

  const expected = computeGdbChecksum(payload);
  if (checksum !== expected) {
    throw new Error(`GDB RSP checksum mismatch: expected #${expected}, got #${checksum}.`);
  }

  return ack ? { payload, checksum, ack } : { payload, checksum };
}

/**
 * Creates a TCP socket {@link DebugProbeTransport} using `node:net`.
 */
export function createTcpGdbTransport(host: string, port: number): DebugProbeTransport {
  const socket = net.createConnection({ host, port });
  let readyState = 0;

  return {
    get readyState(): number {
      return readyState;
    },
    send(data: string | Uint8Array): void {
      if (readyState !== 1) {
        throw new Error(`TCP GDB transport is not connected (readyState=${readyState}).`);
      }
      if (typeof data === "string") {
        socket.write(data, "utf8");
      } else {
        socket.write(Buffer.from(data));
      }
    },
    close(): void {
      if (readyState === 3) return;
      readyState = 2;
      socket.end();
      socket.destroy();
    },
    onData(cb: (data: string | Uint8Array) => void): void {
      socket.on("data", (chunk: Buffer) => {
        cb(chunk);
      });
    },
    onOpen(cb: () => void): void {
      socket.on("connect", () => {
        readyState = 1;
        cb();
      });
    },
    onClose(cb: (err?: unknown) => void): void {
      socket.on("close", (hadError: boolean) => {
        readyState = 3;
        cb(hadError ? new Error("TCP GDB socket closed with error") : undefined);
      });
    },
    onError(cb: (err: unknown) => void): void {
      socket.on("error", (err: Error) => {
        cb(err);
      });
    },
  };
}

function normalizeAddress(addr: number | bigint | string): { num: number; hex: string } {
  let value: bigint;
  if (typeof addr === "bigint") {
    value = addr;
  } else if (typeof addr === "number") {
    if (!Number.isFinite(addr) || addr < 0 || !Number.isInteger(addr)) {
      throw new Error(`Invalid memory address: ${addr}`);
    }
    value = BigInt(addr);
  } else {
    const trimmed = addr.trim();
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      value = BigInt(trimmed);
    } else if (/^[0-9]+$/.test(trimmed)) {
      value = BigInt(trimmed);
    } else if (/^[0-9a-fA-F]+$/.test(trimmed)) {
      value = BigInt(`0x${trimmed}`);
    } else {
      throw new Error(`Invalid memory address '${addr}'.`);
    }
  }
  if (value < 0n) {
    throw new Error(`Memory address must be non-negative: ${addr}`);
  }
  const hex = value.toString(16);
  return { num: Number(value), hex };
}

function cleanHexPayload(hexInput: string): string {
  const cleaned = hexInput
    .trim()
    .replace(/^0x/i, "")
    .replace(/[\s_]+/g, "");
  if (cleaned.length === 0 || cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    throw new Error(`Invalid hex byte string: expected non-empty even-length hex digits.`);
  }
  return cleaned.toLowerCase();
}

function hexToBytes(hex: string): Uint8Array {
  const cleaned = cleanHexPayload(hex);
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function parseGdbErrorCode(payload: string): string | null {
  if (/^E[0-9a-fA-F]{2}$/.test(payload) || payload.startsWith("E.")) {
    return payload;
  }
  return null;
}

function parseStopReply(payload: string): GdbStopReply {
  if (payload === "OK") {
    return { raw: payload, kind: "ok", registers: {} };
  }
  if (/^S[0-9a-fA-F]{2}$/.test(payload)) {
    return {
      raw: payload,
      kind: "signal",
      signal: Number.parseInt(payload.slice(1, 3), 16),
      registers: {},
    };
  }
  if (/^T[0-9a-fA-F]{2}/.test(payload)) {
    const signal = Number.parseInt(payload.slice(1, 3), 16);
    const rest = payload.slice(3);
    const registers: Record<string, string> = {};
    let threadId: string | undefined;
    let reason: string | undefined;
    for (const part of rest.split(";")) {
      if (!part) continue;
      const colonIdx = part.indexOf(":");
      if (colonIdx === -1) continue;
      const k = part.slice(0, colonIdx);
      const v = part.slice(colonIdx + 1);
      if (k === "thread") {
        threadId = v;
      } else if (k === "swbreak" || k === "hwbreak" || k === "watch" || k === "rwatch" || k === "awatch") {
        reason = k;
      } else if (/^[0-9a-fA-F]+$/.test(k)) {
        registers[k.toLowerCase()] = v.toLowerCase();
      } else {
        registers[k] = v;
      }
    }
    return {
      raw: payload,
      kind: "thread_signal",
      signal,
      ...(threadId !== undefined ? { threadId } : {}),
      ...(reason !== undefined ? { reason } : {}),
      registers,
    };
  }
  if (/^W[0-9a-fA-F]{2}$/.test(payload)) {
    return {
      raw: payload,
      kind: "exited",
      signal: Number.parseInt(payload.slice(1, 3), 16),
      registers: {},
    };
  }
  if (/^X[0-9a-fA-F]{2}$/.test(payload)) {
    return {
      raw: payload,
      kind: "terminated",
      signal: Number.parseInt(payload.slice(1, 3), 16),
      registers: {},
    };
  }
  return { raw: payload, kind: "unknown", registers: {} };
}

/**
 * Parses Intel HEX (`:llaaaatt...cc`) text into contiguous {@link FirmwareSegment}s.
 */
export function parseIntelHex(ihexText: string): FirmwareSegment[] {
  const rawLines = ihexText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length === 0) {
    throw new Error("Intel HEX input is empty.");
  }

  let extendedLinearAddr = 0;
  let extendedSegmentAddr = 0;
  const chunks: Array<{ address: number; data: Uint8Array }> = [];
  let sawEof = false;

  for (let lineNo = 0; lineNo < rawLines.length; lineNo++) {
    const line = rawLines[lineNo]!;
    if (!line.startsWith(":")) {
      throw new Error(`Invalid Intel HEX record on line ${lineNo + 1}: missing ':' prefix.`);
    }
    const hexBody = line.slice(1);
    if (hexBody.length < 10 || hexBody.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hexBody)) {
      throw new Error(`Malformed Intel HEX record on line ${lineNo + 1}.`);
    }

    const bytes = hexToBytes(hexBody);
    const byteCount = bytes[0]!;
    const addrHi = bytes[1]!;
    const addrLo = bytes[2]!;
    const recordType = bytes[3]!;
    if (bytes.length !== byteCount + 5) {
      throw new Error(`Intel HEX byte count mismatch on line ${lineNo + 1}.`);
    }

    let sum = 0;
    for (let i = 0; i < bytes.length; i++) {
      sum = (sum + bytes[i]!) & 0xff;
    }
    if (sum !== 0) {
      throw new Error(`Intel HEX checksum mismatch on line ${lineNo + 1}.`);
    }

    const offset = (addrHi << 8) | addrLo;
    const payload = bytes.slice(4, 4 + byteCount);

    switch (recordType) {
      case 0x00: {
        const base = ((extendedLinearAddr << 16) >>> 0) + ((extendedSegmentAddr << 4) >>> 0);
        const absAddr = base + offset;
        chunks.push({ address: absAddr, data: payload });
        break;
      }
      case 0x01:
        sawEof = true;
        break;
      case 0x02:
        if (payload.length !== 2) throw new Error(`Invalid Intel HEX type 02 record on line ${lineNo + 1}.`);
        extendedSegmentAddr = (payload[0]! << 8) | payload[1]!;
        extendedLinearAddr = 0;
        break;
      case 0x04:
        if (payload.length !== 2) throw new Error(`Invalid Intel HEX type 04 record on line ${lineNo + 1}.`);
        extendedLinearAddr = (payload[0]! << 8) | payload[1]!;
        extendedSegmentAddr = 0;
        break;
      case 0x03:
      case 0x05:
        // Start address record; ignore for flash image payload
        break;
      default:
        throw new Error(`Unsupported Intel HEX record type 0x${recordType.toString(16)} on line ${lineNo + 1}.`);
    }

    if (sawEof) break;
  }

  return coalesceSegments(chunks);
}

function parseElfLoadSegments(elfBytes: Uint8Array): FirmwareSegment[] {
  if (
    elfBytes.length < 52 ||
    elfBytes[0] !== 0x7f ||
    elfBytes[1] !== 0x45 ||
    elfBytes[2] !== 0x4c ||
    elfBytes[3] !== 0x46
  ) {
    throw new Error("Invalid ELF header magic.");
  }

  const eiClass = elfBytes[4]!;
  const eiData = elfBytes[5]!;
  const littleEndian = eiData === 1;
  const view = new DataView(elfBytes.buffer, elfBytes.byteOffset, elfBytes.byteLength);
  const segments: Array<{ address: number; data: Uint8Array }> = [];

  if (eiClass === 1) {
    // ELF32
    const phoff = view.getUint32(28, littleEndian);
    const phentsize = view.getUint16(42, littleEndian);
    const phnum = view.getUint16(44, littleEndian);
    for (let i = 0; i < phnum; i++) {
      const off = phoff + i * phentsize;
      if (off + 32 > elfBytes.length) break;
      const pType = view.getUint32(off, littleEndian);
      if (pType !== 1) continue; // PT_LOAD
      const pOffset = view.getUint32(off + 4, littleEndian);
      const pVaddr = view.getUint32(off + 8, littleEndian);
      const pPaddr = view.getUint32(off + 12, littleEndian);
      const pFilesz = view.getUint32(off + 16, littleEndian);
      if (pFilesz === 0 || pOffset + pFilesz > elfBytes.length) continue;
      segments.push({
        address: pPaddr || pVaddr,
        data: elfBytes.slice(pOffset, pOffset + pFilesz),
      });
    }
  } else if (eiClass === 2) {
    // ELF64
    if (elfBytes.length < 64) throw new Error("Truncated ELF64 header.");
    const phoff = Number(view.getBigUint64(32, littleEndian));
    const phentsize = view.getUint16(54, littleEndian);
    const phnum = view.getUint16(56, littleEndian);
    for (let i = 0; i < phnum; i++) {
      const off = phoff + i * phentsize;
      if (off + 56 > elfBytes.length) break;
      const pType = view.getUint32(off, littleEndian);
      if (pType !== 1) continue; // PT_LOAD
      const pOffset = Number(view.getBigUint64(off + 8, littleEndian));
      const pVaddr = Number(view.getBigUint64(off + 16, littleEndian));
      const pPaddr = Number(view.getBigUint64(off + 24, littleEndian));
      const pFilesz = Number(view.getBigUint64(off + 32, littleEndian));
      if (pFilesz === 0 || pOffset + pFilesz > elfBytes.length) continue;
      segments.push({
        address: pPaddr || pVaddr,
        data: elfBytes.slice(pOffset, pOffset + pFilesz),
      });
    }
  } else {
    throw new Error(`Unsupported ELF class: ${eiClass}`);
  }

  if (segments.length === 0) {
    throw new Error("ELF image contains no non-empty PT_LOAD segments.");
  }
  return coalesceSegments(segments);
}

function coalesceSegments(raw: Array<{ address: number; data: Uint8Array }>): FirmwareSegment[] {
  if (raw.length === 0) return [];
  const sorted = [...raw].sort((a, b) => a.address - b.address);
  const merged: FirmwareSegment[] = [];

  for (const seg of sorted) {
    if (seg.data.length === 0) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.address + prev.data.length === seg.address) {
      const combined = new Uint8Array(prev.data.length + seg.data.length);
      combined.set(prev.data, 0);
      combined.set(seg.data, prev.data.length);
      merged[merged.length - 1] = { address: prev.address, data: combined };
    } else {
      merged.push({ address: seg.address, data: seg.data });
    }
  }
  return merged;
}

function resolveFirmwareSegments(imagePathOrHex: string | Uint8Array, baseAddress = 0x08000000): FirmwareSegment[] {
  if (imagePathOrHex instanceof Uint8Array) {
    if (imagePathOrHex.length === 0) {
      throw new Error("Firmware binary image is empty.");
    }
    return [{ address: baseAddress, data: imagePathOrHex }];
  }

  const trimmed = imagePathOrHex.trim();
  if (!trimmed) {
    throw new Error("Firmware image input is empty.");
  }

  // Inline Intel HEX
  if (trimmed.startsWith(":")) {
    return parseIntelHex(trimmed);
  }

  // Check if path exists on disk
  if (!trimmed.includes("\n") && fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
    const lower = trimmed.toLowerCase();
    if (lower.endsWith(".hex") || lower.endsWith(".ihex")) {
      return parseIntelHex(fs.readFileSync(trimmed, "utf8"));
    }
    const bytes = new Uint8Array(fs.readFileSync(trimmed));
    if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
      return parseElfLoadSegments(bytes);
    }
    if (bytes.length === 0) {
      throw new Error(`Firmware file '${trimmed}' is empty.`);
    }
    return [{ address: baseAddress, data: bytes }];
  }

  // Raw hex string (e.g. "00200020..." or "0x...")
  const noPrefix = trimmed.replace(/^0x/i, "").replace(/[\s_]+/g, "");
  if (/^[0-9a-fA-F]+$/.test(noPrefix) && noPrefix.length % 2 === 0) {
    return [{ address: baseAddress, data: hexToBytes(noPrefix) }];
  }

  throw new Error(`Firmware image '${trimmed.slice(0, 80)}' is neither a readable file, Intel HEX, nor raw hex.`);
}

function parseTargetInput(target: DebugProbeTarget | string): DebugProbeConnectionInfo {
  if (typeof target === "string") {
    const trimmed = target.trim();
    const schemeMatch = /^(probe-rs|openocd|gdb-rsp):\/\/([^:/]+)(?::(\d+))?$/i.exec(trimmed);
    if (schemeMatch) {
      const backend = schemeMatch[1]!.toLowerCase() as DebugProbeBackend;
      const host = schemeMatch[2]!;
      const port = schemeMatch[3] ? Number.parseInt(schemeMatch[3], 10) : defaultPortForBackend(backend);
      return { connected: false, backend, host, port, protocol: "swd" };
    }
    const hostPortMatch = /^([^:\s]+):(\d+)$/.exec(trimmed);
    if (hostPortMatch) {
      return {
        connected: false,
        backend: "gdb-rsp",
        host: hostPortMatch[1]!,
        port: Number.parseInt(hostPortMatch[2]!, 10),
        protocol: "swd",
      };
    }
    return {
      connected: false,
      backend: "gdb-rsp",
      host: "127.0.0.1",
      port: defaultPortForBackend("gdb-rsp"),
      chip: trimmed || undefined,
      protocol: "swd",
    };
  }

  const backend: DebugProbeBackend = target.backend ?? "gdb-rsp";
  return {
    connected: false,
    backend,
    host: target.host?.trim() || "127.0.0.1",
    port: target.port ?? defaultPortForBackend(backend),
    ...(target.chip ? { chip: target.chip } : {}),
    protocol: target.protocol ?? "swd",
    ...(target.speedKhz !== undefined ? { speedKhz: target.speedKhz } : {}),
    ...(target.rttControlBlockAddr !== undefined ? { rttControlBlockAddr: target.rttControlBlockAddr } : {}),
  };
}

interface PendingPacketWaiter {
  readonly resolve: (payload: string) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly collectConsole?: boolean | undefined;
  readonly consoleChunks: string[];
}

/**
 * Pure-TS Embedded Debug Probe client supporting `probe-rs`, `openocd`, and GDB-RSP targets.
 */
export class EmbeddedDebugProbe {
  private readonly transportFactory: DebugProbeTransportFactory;
  private readonly defaultTimeoutMs: number;
  private readonly sendAcks: boolean;
  private transport: DebugProbeTransport | null = null;
  private targetInfo: DebugProbeConnectionInfo | null = null;
  private rxBuffer = "";
  private targetRunning = false;
  private commandChain: Promise<unknown> = Promise.resolve();
  private activeWaiter: PendingPacketWaiter | null = null;
  private queuedPackets: string[] = [];

  constructor(options: EmbeddedDebugProbeOptions = {}) {
    this.transportFactory =
      options.transportFactory ??
      ((t) => {
        const backend = t.backend ?? "gdb-rsp";
        return createTcpGdbTransport(t.host ?? "127.0.0.1", t.port ?? defaultPortForBackend(backend));
      });
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5000;
    this.sendAcks = options.sendAcks ?? true;
  }

  public isConnected(): boolean {
    return this.transport !== null && this.transport.readyState === 1;
  }

  public getTarget(): DebugProbeConnectionInfo | null {
    return this.targetInfo ? { ...this.targetInfo, connected: this.isConnected() } : null;
  }

  public async connect(target: DebugProbeTarget | string = {}, timeoutMs?: number): Promise<DebugProbeConnectionInfo> {
    if (this.transport) {
      this.disconnect();
    }

    const parsed = parseTargetInput(target);
    const effectiveTimeout =
      timeoutMs ?? (typeof target === "object" ? target.timeoutMs : undefined) ?? this.defaultTimeoutMs;
    const transport = this.transportFactory({
      backend: parsed.backend,
      host: parsed.host,
      port: parsed.port,
      chip: parsed.chip,
      protocol: parsed.protocol,
      speedKhz: parsed.speedKhz,
      rttControlBlockAddr: parsed.rttControlBlockAddr,
      timeoutMs: effectiveTimeout,
    });

    this.transport = transport;
    this.rxBuffer = "";
    this.queuedPackets = [];
    this.targetRunning = false;

    transport.onData((chunk) => this.handleIncomingData(chunk));
    transport.onClose(() => {
      if (this.transport === transport) {
        this.rejectActiveWaiter(new Error("Debug probe transport closed."));
        this.transport = null;
      }
    });

    if (transport.readyState !== 1) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.disconnect();
          reject(
            new Error(
              `Timed out connecting to ${parsed.backend} probe at ${parsed.host}:${parsed.port} after ${effectiveTimeout}ms`,
            ),
          );
        }, effectiveTimeout);

        transport.onOpen(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        });

        transport.onError((err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.disconnect();
          reject(
            new Error(`Failed to connect to ${parsed.backend} probe at ${parsed.host}:${parsed.port}: ${String(err)}`),
          );
        });
      });
    }

    this.targetInfo = { ...parsed, connected: true };
    return this.targetInfo;
  }

  public disconnect(): void {
    this.rejectActiveWaiter(new Error("Debug probe disconnected."));
    this.queuedPackets = [];
    this.rxBuffer = "";
    this.targetRunning = false;
    if (this.transport) {
      try {
        this.transport.close();
      } catch {
        // Ignore teardown errors
      }
      this.transport = null;
    }
    this.targetInfo = null;
  }

  public async halt(timeoutMs = this.defaultTimeoutMs): Promise<GdbStopReply> {
    this.ensureConnected();
    const reply = this.targetRunning
      ? await this.sendRawAndAwaitPacket("\x03", timeoutMs)
      : await this.sendCommand("?", timeoutMs);
    const errCode = parseGdbErrorCode(reply);
    if (errCode) {
      throw new Error(`GDB halt failed with error ${errCode}.`);
    }
    this.targetRunning = false;
    return parseStopReply(reply);
  }

  public async resume(): Promise<{ resumed: boolean; command: string }> {
    this.ensureConnected();
    await this.enqueue(async () => {
      this.ensureConnected();
      this.transport!.send(encodeGdbPacket("c"));
      this.targetRunning = true;
    });
    return { resumed: true, command: "c" };
  }

  public async reset(options?: { haltAfterReset?: boolean | undefined; timeoutMs?: number | undefined }): Promise<{
    ok: boolean;
    halted: boolean;
    output: string;
  }> {
    this.ensureConnected();
    const haltAfterReset = options?.haltAfterReset ?? true;
    const cmdText = haltAfterReset ? "reset halt" : "reset";
    const hexCmd = bytesToHex(textEncoder.encode(cmdText));
    const res = await this.sendMonitorCommand(`qRcmd,${hexCmd}`, options?.timeoutMs ?? this.defaultTimeoutMs);
    if (res.payload === "") {
      return { ok: false, halted: false, output: res.consoleOutput };
    }
    const errCode = parseGdbErrorCode(res.payload);
    if (errCode) {
      throw new Error(`GDB reset failed with error ${errCode}.`);
    }
    this.targetRunning = !haltAfterReset;
    return {
      ok: res.payload === "OK" || res.consoleOutput.length > 0,
      halted: haltAfterReset,
      output: res.consoleOutput,
    };
  }

  public async readMemory(
    addr: number | bigint | string,
    length: number,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<MemoryReadResult> {
    this.ensureConnected();
    if (!Number.isInteger(length) || length <= 0) {
      throw new Error(`readMemory length must be a positive integer, got ${length}.`);
    }
    const norm = normalizeAddress(addr);
    const reply = await this.sendCommand(`m${norm.hex},${length.toString(16)}`, timeoutMs);
    const errCode = parseGdbErrorCode(reply);
    if (errCode) {
      throw new Error(`GDB readMemory(0x${norm.hex}, ${length}) failed with ${errCode}.`);
    }
    if (reply === "") {
      throw new Error(`Target does not support memory read command 'm'.`);
    }
    const bytes = hexToBytes(reply);
    return {
      address: norm.num,
      addressHex: `0x${norm.hex}`,
      length: bytes.length,
      hex: bytesToHex(bytes),
      bytes,
    };
  }

  public async writeMemory(
    addr: number | bigint | string,
    hexBytes: string | Uint8Array,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<MemoryWriteResult> {
    this.ensureConnected();
    const norm = normalizeAddress(addr);
    const cleanHex = typeof hexBytes === "string" ? cleanHexPayload(hexBytes) : bytesToHex(hexBytes);
    const byteLen = cleanHex.length / 2;
    if (byteLen === 0) {
      throw new Error("writeMemory requires at least 1 byte.");
    }
    const reply = await this.sendCommand(`M${norm.hex},${byteLen.toString(16)}:${cleanHex}`, timeoutMs);
    const errCode = parseGdbErrorCode(reply);
    if (errCode) {
      throw new Error(`GDB writeMemory(0x${norm.hex}, ${byteLen}) failed with ${errCode}.`);
    }
    if (reply !== "OK") {
      throw new Error(`GDB writeMemory(0x${norm.hex}) returned unexpected reply '${reply}'.`);
    }
    return {
      address: norm.num,
      addressHex: `0x${norm.hex}`,
      bytesWritten: byteLen,
    };
  }

  public async readRegisters(timeoutMs = this.defaultTimeoutMs): Promise<RegisterDumpResult> {
    this.ensureConnected();
    const reply = await this.sendCommand("g", timeoutMs);
    const errCode = parseGdbErrorCode(reply);
    if (errCode) {
      throw new Error(`GDB readRegisters failed with ${errCode}.`);
    }
    if (!reply || reply.length % 2 !== 0) {
      throw new Error(`Invalid register dump payload '${reply}'.`);
    }
    const bytes = hexToBytes(reply);
    const registers: number[] = [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let off = 0; off + 4 <= bytes.length; off += 4) {
      registers.push(view.getUint32(off, true));
    }
    const named: Record<string, number> = {};
    if (registers.length >= 16) {
      const count = Math.min(registers.length, ARM_CORTEX_M_REG_NAMES.length);
      for (let i = 0; i < count; i++) {
        named[ARM_CORTEX_M_REG_NAMES[i]!] = registers[i]!;
      }
    }
    return {
      rawHex: reply.toLowerCase(),
      registerCount: registers.length,
      registers,
      named,
    };
  }

  public async setBreakpoint(
    addr: number | bigint | string,
    opts?: { hardware?: boolean | undefined; kind?: number | undefined } | number,
  ): Promise<BreakpointResult> {
    this.ensureConnected();
    const norm = normalizeAddress(addr);
    const hardware = typeof opts === "object" ? Boolean(opts.hardware) : false;
    const kind = typeof opts === "number" ? opts : (opts?.kind ?? 2);
    const zType = hardware ? "Z1" : "Z0";
    const reply = await this.sendCommand(`${zType},${norm.hex},${kind}`, this.defaultTimeoutMs);
    const errCode = parseGdbErrorCode(reply);
    if (errCode) {
      throw new Error(`GDB setBreakpoint(0x${norm.hex}) failed with ${errCode}.`);
    }
    if (reply !== "OK") {
      throw new Error(`GDB setBreakpoint(0x${norm.hex}) returned unexpected reply '${reply}'.`);
    }
    return {
      address: norm.num,
      addressHex: `0x${norm.hex}`,
      type: hardware ? "hardware" : "software",
      kind,
      active: true,
    };
  }

  public async removeBreakpoint(
    addr: number | bigint | string,
    opts?: { hardware?: boolean | undefined; kind?: number | undefined } | number,
  ): Promise<{ address: number; addressHex: string; removed: boolean }> {
    this.ensureConnected();
    const norm = normalizeAddress(addr);
    const hardware = typeof opts === "object" ? Boolean(opts.hardware) : false;
    const kind = typeof opts === "number" ? opts : (opts?.kind ?? 2);
    const zType = hardware ? "z1" : "z0";
    const reply = await this.sendCommand(`${zType},${norm.hex},${kind}`, this.defaultTimeoutMs);
    const errCode = parseGdbErrorCode(reply);
    if (errCode) {
      throw new Error(`GDB removeBreakpoint(0x${norm.hex}) failed with ${errCode}.`);
    }
    if (reply !== "OK") {
      throw new Error(`GDB removeBreakpoint(0x${norm.hex}) returned unexpected reply '${reply}'.`);
    }
    return {
      address: norm.num,
      addressHex: `0x${norm.hex}`,
      removed: true,
    };
  }

  public async flashFirmware(
    imagePathOrHex: string | Uint8Array,
    opts: FlashFirmwareOptions = {},
  ): Promise<FlashFirmwareResult> {
    const baseAddress = opts.baseAddress ?? 0x08000000;
    const segments = resolveFirmwareSegments(imagePathOrHex, baseAddress);
    const hash = createHash("sha256");
    let totalBytes = 0;
    for (const seg of segments) {
      hash.update(seg.data);
      totalBytes += seg.data.length;
    }
    const sha256 = hash.digest("hex");
    const segmentSummaries = segments.map((s) => ({
      address: s.address,
      addressHex: `0x${s.address.toString(16)}`,
      length: s.data.length,
    }));

    if (opts.dryRun) {
      return {
        flashed: false,
        dryRun: true,
        verified: false,
        method: "dry-run",
        totalBytes,
        sha256,
        segments: segmentSummaries,
        resetAfterFlash: Boolean(opts.resetAfterFlash),
      };
    }

    this.ensureConnected();
    const chunkSize = Math.max(16, Math.min(4096, opts.chunkSize ?? 256));
    let method: "vflash" | "memory" = opts.useVFlash === false ? "memory" : "vflash";

    if (method === "vflash") {
      const first = segments[0]!;
      const eraseReply = await this.sendCommand(
        `vFlashErase:${first.address.toString(16)},${first.data.length.toString(16)}`,
        this.defaultTimeoutMs,
      );
      if (eraseReply === "") {
        method = "memory";
      } else {
        const errCode = parseGdbErrorCode(eraseReply);
        if (errCode) {
          throw new Error(`vFlashErase failed with ${errCode}.`);
        }
        if (eraseReply !== "OK") {
          throw new Error(`vFlashErase returned unexpected reply '${eraseReply}'.`);
        }
        // Erase remaining segments
        for (let i = 1; i < segments.length; i++) {
          const seg = segments[i]!;
          const rep = await this.sendCommand(
            `vFlashErase:${seg.address.toString(16)},${seg.data.length.toString(16)}`,
            this.defaultTimeoutMs,
          );
          const e = parseGdbErrorCode(rep);
          if (e || rep !== "OK") {
            throw new Error(`vFlashErase failed at 0x${seg.address.toString(16)}: '${rep}'.`);
          }
        }
        // Write all segments with vFlashWrite
        for (const seg of segments) {
          for (let off = 0; off < seg.data.length; off += chunkSize) {
            const slice = seg.data.subarray(off, Math.min(off + chunkSize, seg.data.length));
            const escaped = escapeGdbBinary(slice);
            const prefix = textEncoder.encode(`vFlashWrite:${(seg.address + off).toString(16)}:`);
            const combined = new Uint8Array(prefix.length + escaped.length);
            combined.set(prefix, 0);
            combined.set(escaped, prefix.length);
            const suffix = textEncoder.encode(`#${computeGdbChecksumBytes(combined)}`);
            const packetBytes = new Uint8Array(1 + combined.length + suffix.length);
            packetBytes[0] = 0x24; // '$'
            packetBytes.set(combined, 1);
            packetBytes.set(suffix, 1 + combined.length);
            const wRep = await this.sendRawAndAwaitPacket(packetBytes, this.defaultTimeoutMs);
            const e = parseGdbErrorCode(wRep);
            if (e || wRep !== "OK") {
              throw new Error(`vFlashWrite failed at 0x${(seg.address + off).toString(16)}: '${wRep}'.`);
            }
          }
        }
        const doneRep = await this.sendCommand("vFlashDone", this.defaultTimeoutMs);
        const doneErr = parseGdbErrorCode(doneRep);
        if (doneErr || doneRep !== "OK") {
          throw new Error(`vFlashDone failed: '${doneRep}'.`);
        }
      }
    }

    if (method === "memory") {
      for (const seg of segments) {
        for (let off = 0; off < seg.data.length; off += chunkSize) {
          const slice = seg.data.subarray(off, Math.min(off + chunkSize, seg.data.length));
          await this.writeMemory(seg.address + off, slice);
        }
      }
    }

    let verified = false;
    if (opts.verify) {
      for (const seg of segments) {
        for (let off = 0; off < seg.data.length; off += chunkSize) {
          const expected = seg.data.subarray(off, Math.min(off + chunkSize, seg.data.length));
          const readBack = await this.readMemory(seg.address + off, expected.length);
          if (readBack.bytes.length !== expected.length) {
            throw new Error(
              `Flash verification length mismatch at 0x${(seg.address + off).toString(16)}: expected ${expected.length}, got ${readBack.bytes.length}.`,
            );
          }
          for (let i = 0; i < expected.length; i++) {
            if (readBack.bytes[i] !== expected[i]) {
              throw new Error(
                `Flash verification byte mismatch at 0x${(seg.address + off + i).toString(16)}: expected 0x${expected[i]!.toString(16)}, got 0x${readBack.bytes[i]!.toString(16)}.`,
              );
            }
          }
        }
      }
      verified = true;
    }

    if (opts.resetAfterFlash) {
      await this.reset({ haltAfterReset: false });
    }

    return {
      flashed: true,
      dryRun: false,
      verified,
      method,
      totalBytes,
      sha256,
      segments: segmentSummaries,
      resetAfterFlash: Boolean(opts.resetAfterFlash),
    };
  }

  public async readRttChannel(
    channel = 0,
    maxBytes = 4096,
    opts?: { controlBlockAddr?: number | bigint | string | undefined; timeoutMs?: number | undefined },
  ): Promise<RttReadResult> {
    this.ensureConnected();
    if (!Number.isInteger(channel) || channel < 0) {
      throw new Error(`Invalid RTT channel ${channel}; must be a non-negative integer.`);
    }
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new Error(`Invalid RTT maxBytes ${maxBytes}; must be a positive integer.`);
    }

    const cbAddrInput = opts?.controlBlockAddr ?? this.targetInfo?.rttControlBlockAddr;
    if (cbAddrInput !== undefined) {
      return this.readRttFromControlBlock(cbAddrInput, channel, maxBytes, opts?.timeoutMs ?? this.defaultTimeoutMs);
    }

    const cmdHex = bytesToHex(textEncoder.encode(`rtt read ${channel} ${maxBytes}`));
    const res = await this.sendMonitorCommand(`qRcmd,${cmdHex}`, opts?.timeoutMs ?? this.defaultTimeoutMs);
    if (res.payload !== "OK" && res.payload !== "" && parseGdbErrorCode(res.payload)) {
      throw new Error(`RTT monitor command failed: ${res.payload}`);
    }
    const rawText = res.consoleOutput;
    const bytes = textEncoder.encode(rawText);
    const sliced = bytes.length > maxBytes ? bytes.subarray(0, maxBytes) : bytes;
    return {
      channel,
      byteCount: sliced.length,
      bytes: sliced,
      hex: bytesToHex(sliced),
      text: textDecoder.decode(sliced),
      source: "monitor",
    };
  }

  private async readRttFromControlBlock(
    cbAddrInput: number | bigint | string,
    channel: number,
    maxBytes: number,
    timeoutMs: number,
  ): Promise<RttReadResult> {
    const cbNorm = normalizeAddress(cbAddrInput);
    // SEGGER_RTT_CB header: 16-byte acID ("SEGGER RTT\0...") + i32 MaxNumUpBuffers + i32 MaxNumDownBuffers (24 bytes)
    const header = await this.readMemory(cbNorm.num, 24, timeoutMs);
    const magic = textDecoder.decode(header.bytes.subarray(0, 10));
    if (magic !== "SEGGER RTT") {
      throw new Error(`Invalid SEGGER RTT control block magic at ${cbNorm.hex}: '${magic}'.`);
    }
    const hdrView = new DataView(header.bytes.buffer, header.bytes.byteOffset, header.bytes.byteLength);
    const maxNumUp = hdrView.getInt32(16, true);
    if (channel >= maxNumUp) {
      throw new Error(`RTT up-channel ${channel} out of range (MaxNumUpBuffers=${maxNumUp}).`);
    }

    // SEGGER_RTT_BUFFER_UP (24 bytes): sName(4), pBuffer(4), SizeOfBuffer(4), WrOff(4), RdOff(4), Flags(4)
    const bufDescAddr = cbNorm.num + 24 + channel * 24;
    const desc = await this.readMemory(bufDescAddr, 24, timeoutMs);
    const descView = new DataView(desc.bytes.buffer, desc.bytes.byteOffset, desc.bytes.byteLength);
    const pBuffer = descView.getUint32(4, true);
    const sizeOfBuffer = descView.getUint32(8, true);
    const wrOff = descView.getUint32(12, true);
    const rdOff = descView.getUint32(16, true);

    if (pBuffer === 0 || sizeOfBuffer === 0 || wrOff === rdOff) {
      return {
        channel,
        byteCount: 0,
        bytes: new Uint8Array(0),
        hex: "",
        text: "",
        source: "control-block",
      };
    }

    let available: number;
    if (wrOff > rdOff) {
      available = wrOff - rdOff;
    } else {
      available = sizeOfBuffer - rdOff + wrOff;
    }
    const toRead = Math.min(available, maxBytes);
    const out = new Uint8Array(toRead);

    const firstChunkLen = Math.min(toRead, sizeOfBuffer - rdOff);
    const part1 = await this.readMemory(pBuffer + rdOff, firstChunkLen, timeoutMs);
    out.set(part1.bytes, 0);

    if (toRead > firstChunkLen) {
      const rem = toRead - firstChunkLen;
      const part2 = await this.readMemory(pBuffer, rem, timeoutMs);
      out.set(part2.bytes, firstChunkLen);
    }

    const newRdOff = (rdOff + toRead) % sizeOfBuffer;
    const rdBuf = new Uint8Array(4);
    new DataView(rdBuf.buffer).setUint32(0, newRdOff, true);
    await this.writeMemory(bufDescAddr + 16, rdBuf, timeoutMs);

    return {
      channel,
      byteCount: out.length,
      bytes: out,
      hex: bytesToHex(out),
      text: textDecoder.decode(out),
      source: "control-block",
    };
  }

  public async sendCommand(payload: string, timeoutMs = this.defaultTimeoutMs): Promise<string> {
    this.ensureConnected();
    return this.sendRawAndAwaitPacket(encodeGdbPacket(payload), timeoutMs);
  }

  private async sendMonitorCommand(
    payload: string,
    timeoutMs: number,
  ): Promise<{ payload: string; consoleOutput: string }> {
    return this.enqueue(async () => {
      this.ensureConnected();
      const packet = encodeGdbPacket(payload);
      return await this.awaitSinglePacket(packet, timeoutMs, true);
    });
  }

  private async sendRawAndAwaitPacket(raw: string | Uint8Array, timeoutMs: number): Promise<string> {
    return this.enqueue(async () => {
      this.ensureConnected();
      const res = await this.awaitSinglePacket(raw, timeoutMs, false);
      return res.payload;
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.commandChain.then(fn, fn);
    this.commandChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private awaitSinglePacket(
    rawOut: string | Uint8Array,
    timeoutMs: number,
    collectConsole: boolean,
  ): Promise<{ payload: string; consoleOutput: string }> {
    const queued = this.queuedPackets.shift();
    if (queued !== undefined && !collectConsole) {
      this.transport!.send(rawOut);
      return Promise.resolve({ payload: queued, consoleOutput: "" });
    }

    return new Promise((resolve, reject) => {
      const consoleChunks: string[] = [];
      const timer = setTimeout(() => {
        if (this.activeWaiter?.timer === timer) {
          this.activeWaiter = null;
        }
        reject(new Error(`GDB RSP command timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.activeWaiter = {
        collectConsole,
        consoleChunks,
        timer,
        resolve: (payload) => {
          resolve({
            payload,
            consoleOutput: consoleChunks.join(""),
          });
        },
        reject,
      };

      try {
        this.transport!.send(rawOut);
      } catch (err) {
        clearTimeout(timer);
        this.activeWaiter = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleIncomingData(chunk: string | Uint8Array): void {
    const str = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1");
    this.rxBuffer += str;

    while (this.rxBuffer.length > 0) {
      const first = this.rxBuffer[0]!;
      if (first === "+" || first === "-") {
        this.rxBuffer = this.rxBuffer.slice(1);
        continue;
      }

      const dollarIdx = this.rxBuffer.indexOf("$");
      if (dollarIdx === -1) {
        // Discard stray non-packet noise
        this.rxBuffer = "";
        return;
      }
      if (dollarIdx > 0) {
        this.rxBuffer = this.rxBuffer.slice(dollarIdx);
      }

      const hashIdx = this.rxBuffer.indexOf("#", 1);
      if (hashIdx === -1 || hashIdx + 3 > this.rxBuffer.length) {
        // Incomplete packet, wait for more chunks
        return;
      }

      const frame = this.rxBuffer.slice(0, hashIdx + 3);
      this.rxBuffer = this.rxBuffer.slice(hashIdx + 3);

      let decoded: DecodedGdbPacket;
      try {
        decoded = decodeGdbPacket(frame);
      } catch (err) {
        if (this.sendAcks && this.isConnected()) {
          try {
            this.transport!.send("-");
          } catch {
            // Ignore send errors
          }
        }
        this.rejectActiveWaiter(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (this.sendAcks && this.isConnected()) {
        try {
          this.transport!.send("+");
        } catch {
          // Ignore send errors
        }
      }

      this.dispatchDecodedPayload(decoded.payload);
    }
  }

  private dispatchDecodedPayload(payload: string): void {
    const waiter = this.activeWaiter;
    if (!waiter) {
      this.queuedPackets.push(payload);
      return;
    }

    if (waiter.collectConsole && payload.startsWith("O") && payload !== "OK" && payload.length > 1) {
      const hexPart = payload.slice(1);
      if (hexPart.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(hexPart)) {
        waiter.consoleChunks.push(textDecoder.decode(hexToBytes(hexPart)));
        return;
      }
    }

    clearTimeout(waiter.timer);
    this.activeWaiter = null;
    waiter.resolve(payload);
  }

  private rejectActiveWaiter(err: Error): void {
    const waiter = this.activeWaiter;
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.activeWaiter = null;
    waiter.reject(err);
  }

  private ensureConnected(): void {
    if (!this.isConnected()) {
      throw new Error("Debug probe is not connected. Call connect() first.");
    }
  }
}

function computeGdbChecksumBytes(bytes: Uint8Array): string {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) {
    sum = (sum + bytes[i]!) & 0xff;
  }
  return sum.toString(16).padStart(2, "0");
}
