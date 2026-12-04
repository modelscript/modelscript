// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure-JS WebAssembly binary Data-section patcher for static GLR parse tables.
 *
 * Replaces or appends an active linear-memory Data segment at the address exported
 * by `__parse_tables_base` (reserved via `memory.data(TOTAL_BYTES, 4)` in AssemblyScript).
 * This allows `asc` and `wasm-opt` to compile large grammars without parsing huge array
 * literals or string literals, while delivering 1.00x raw binary tables with zero runtime
 * decoding and zero duplicate linear memory.
 */

interface WasmSection {
  id: number;
  sectionStart: number;
  payloadStart: number;
  payloadEnd: number;
}

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const;

function readUleb128(buf: Uint8Array, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let p = pos;
  while (p < buf.length) {
    const byte = buf[p++]!;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, next: p };
    }
    shift += 7;
    if (shift > 35) throw new Error("Invalid ULEB128 in WASM binary");
  }
  throw new Error("Unexpected EOF while reading ULEB128");
}

function readSleb128(buf: Uint8Array, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let p = pos;
  let byte = 0;
  while (p < buf.length) {
    byte = buf[p++]!;
    result |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) {
      if (shift < 32 && (byte & 0x40) !== 0) {
        result |= -(1 << shift);
      }
      return { value: result | 0, next: p };
    }
    if (shift > 35) throw new Error("Invalid SLEB128 in WASM binary");
  }
  throw new Error("Unexpected EOF while reading SLEB128");
}

function writeUleb128(value: number): Uint8Array {
  let v = value >>> 0;
  const out: number[] = [];
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return new Uint8Array(out);
}

function writeSleb128(value: number): Uint8Array {
  let v = value | 0;
  const out: number[] = [];
  while (true) {
    const byte = v & 0x7f;
    v >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((v === 0 && !signBit) || (v === -1 && signBit)) {
      out.push(byte);
      break;
    }
    out.push(byte | 0x80);
  }
  return new Uint8Array(out);
}

function readName(buf: Uint8Array, pos: number): { name: string; next: number } {
  const { value: len, next } = readUleb128(buf, pos);
  const name = new TextDecoder().decode(buf.subarray(next, next + len));
  return { name, next: next + len };
}

function skipInitExpr(buf: Uint8Array, pos: number): { next: number; i32Const?: number | undefined } {
  let p = pos;
  let i32Const: number | undefined;
  while (p < buf.length) {
    const op = buf[p++]!;
    if (op === 0x0b) {
      return { next: p, i32Const };
    }
    if (op === 0x41) {
      const { value, next } = readSleb128(buf, p);
      i32Const = value;
      p = next;
    } else if (op === 0x42) {
      while (p < buf.length && (buf[p++]! & 0x80) !== 0) {
        // skip i64.const LEB128 bytes
      }
    } else if (op === 0x43) {
      p += 4;
    } else if (op === 0x44) {
      p += 8;
    } else if (op === 0x23) {
      p = readUleb128(buf, p).next;
    } else if (op === 0xd0 || op === 0xd2) {
      p = readUleb128(buf, p).next;
    } else if (op === 0xfd) {
      const subOp = readUleb128(buf, p);
      p = subOp.next;
      if (subOp.value === 12) p += 16;
    } else {
      throw new Error(`Unsupported init_expr opcode 0x${op.toString(16)} in WASM binary`);
    }
  }
  throw new Error("Unterminated init_expr in WASM binary");
}

function parseSections(wasmBytes: Uint8Array): WasmSection[] {
  if (wasmBytes.length < 8) {
    throw new Error("Invalid WASM binary: too short");
  }
  for (let i = 0; i < 8; i++) {
    if (wasmBytes[i] !== WASM_MAGIC[i]) {
      throw new Error("Invalid WASM binary: bad magic/version header");
    }
  }
  const sections: WasmSection[] = [];
  let p = 8;
  while (p < wasmBytes.length) {
    const sectionStart = p;
    const id = wasmBytes[p++]!;
    const { value: len, next: payloadStart } = readUleb128(wasmBytes, p);
    const payloadEnd = payloadStart + len;
    if (payloadEnd > wasmBytes.length) {
      throw new Error(`Invalid WASM binary: section ${id} overflows EOF`);
    }
    sections.push({ id, sectionStart, payloadStart, payloadEnd });
    p = payloadEnd;
  }
  return sections;
}

function countImportedGlobals(buf: Uint8Array, sec: WasmSection | undefined): number {
  if (!sec) return 0;
  let p = sec.payloadStart;
  const { value: count, next } = readUleb128(buf, p);
  p = next;
  let globalImports = 0;
  for (let i = 0; i < count; i++) {
    p = readName(buf, p).next;
    p = readName(buf, p).next;
    const kind = buf[p++]!;
    if (kind === 0x00) {
      p = readUleb128(buf, p).next;
    } else if (kind === 0x01) {
      p++;
      const flags = buf[p++]!;
      p = readUleb128(buf, p).next;
      if (flags & 0x01) p = readUleb128(buf, p).next;
    } else if (kind === 0x02) {
      const flags = buf[p++]!;
      p = readUleb128(buf, p).next;
      if (flags & 0x01) p = readUleb128(buf, p).next;
    } else if (kind === 0x03) {
      p += 2;
      globalImports++;
    } else if (kind === 0x04) {
      p++;
      p = readUleb128(buf, p).next;
    } else {
      throw new Error(`Unsupported import kind 0x${kind.toString(16)} in WASM binary`);
    }
  }
  return globalImports;
}

function findExportedGlobalIndex(buf: Uint8Array, sec: WasmSection | undefined, exportName: string): number {
  if (!sec) {
    throw new Error(`WASM binary has no Export section (looking for '${exportName}')`);
  }
  let p = sec.payloadStart;
  const { value: count, next } = readUleb128(buf, p);
  p = next;
  for (let i = 0; i < count; i++) {
    const { name, next: afterName } = readName(buf, p);
    const kind = buf[afterName]!;
    const { value: idx, next: afterIdx } = readUleb128(buf, afterName + 1);
    p = afterIdx;
    if (kind === 0x03 && name === exportName) {
      return idx;
    }
  }
  throw new Error(`Exported global '${exportName}' not found in WASM binary`);
}

function readLocalGlobalI32Const(buf: Uint8Array, sec: WasmSection | undefined, localIdx: number): number {
  if (!sec) {
    throw new Error("WASM binary has no Global section");
  }
  let p = sec.payloadStart;
  const { value: count, next } = readUleb128(buf, p);
  p = next;
  if (localIdx < 0 || localIdx >= count) {
    throw new Error(`Global index ${localIdx} out of range (count=${count})`);
  }
  for (let i = 0; i < count; i++) {
    p += 2; // valtype + mutability
    const init = skipInitExpr(buf, p);
    p = init.next;
    if (i === localIdx) {
      if (init.i32Const === undefined) {
        throw new Error(`Exported global at local index ${localIdx} is not an i32.const`);
      }
      return init.i32Const >>> 0;
    }
  }
  throw new Error(`Global index ${localIdx} not found`);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encodeSection(id: number, payload: Uint8Array): Uint8Array {
  const lenBytes = writeUleb128(payload.length);
  const out = new Uint8Array(1 + lenBytes.length + payload.length);
  out[0] = id;
  out.set(lenBytes, 1);
  out.set(payload, 1 + lenBytes.length);
  return out;
}

function buildActiveDataSegment(baseAddr: number, blob: Uint8Array): Uint8Array {
  const addrBytes = writeSleb128(baseAddr | 0);
  const lenBytes = writeUleb128(blob.length);
  return concatBytes([new Uint8Array([0x00, 0x41]), addrBytes, new Uint8Array([0x0b]), lenBytes, blob]);
}

/**
 * Patches `blob` into `wasmBytes` at the static linear-memory offset exported by `exportName`.
 *
 * - If an existing active Data segment already covers `[baseAddr, baseAddr + blob.length)`,
 *   overwrites the bytes in place (zero framing changes).
 * - If an existing active Data segment starts at `baseAddr` with fewer bytes (trimmed zeros),
 *   replaces that segment's payload with `blob`.
 * - Otherwise (e.g., `asc --optimize` or `wasm-opt` stripped the all-zero reservation),
 *   appends a new active Data segment at `baseAddr` (creating the Data section if absent
 *   and updating DataCount section 12 if present).
 */
export function patchWasmStaticTables(
  wasmBytes: Uint8Array,
  blob: Uint8Array,
  exportName = "__parse_tables_base",
): Uint8Array {
  if (blob.length === 0) return wasmBytes;

  const sections = parseSections(wasmBytes);
  const importSec = sections.find((s) => s.id === 2);
  const globalSec = sections.find((s) => s.id === 6);
  const exportSec = sections.find((s) => s.id === 7);
  const dataSec = sections.find((s) => s.id === 11);
  const dataCountSec = sections.find((s) => s.id === 12);

  const importedGlobals = countImportedGlobals(wasmBytes, importSec);
  const exportedGlobalIdx = findExportedGlobalIndex(wasmBytes, exportSec, exportName);
  const baseAddr = readLocalGlobalI32Const(wasmBytes, globalSec, exportedGlobalIdx - importedGlobals);

  if (dataSec) {
    let p = dataSec.payloadStart;
    const { value: segCount, next: segListStart } = readUleb128(wasmBytes, p);
    p = segListStart;

    let replaceSegStart = -1;
    let replaceSegEnd = -1;

    for (let i = 0; i < segCount; i++) {
      const segStart = p;
      const flags = readUleb128(wasmBytes, p);
      p = flags.next;
      let segAddr: number | undefined;
      if (flags.value === 0) {
        const init = skipInitExpr(wasmBytes, p);
        p = init.next;
        segAddr = init.i32Const !== undefined ? init.i32Const >>> 0 : undefined;
      } else if (flags.value === 1) {
        // passive segment: no memidx or offset expr
      } else if (flags.value === 2) {
        p = readUleb128(wasmBytes, p).next; // memidx
        p = skipInitExpr(wasmBytes, p).next;
      } else {
        throw new Error(`Unsupported WASM data segment flags ${flags.value}`);
      }
      const { value: segLen, next: dataOffset } = readUleb128(wasmBytes, p);
      const segEnd = dataOffset + segLen;
      p = segEnd;

      if (flags.value === 0 && segAddr !== undefined) {
        if (segAddr <= baseAddr && segAddr + segLen >= baseAddr + blob.length) {
          const out = new Uint8Array(wasmBytes);
          out.set(blob, dataOffset + (baseAddr - segAddr));
          return out;
        }
        if (segAddr === baseAddr && segLen < blob.length) {
          replaceSegStart = segStart;
          replaceSegEnd = segEnd;
        }
      }
    }

    const newSeg = buildActiveDataSegment(baseAddr, blob);
    if (replaceSegStart !== -1) {
      const newPayload = concatBytes([
        wasmBytes.subarray(dataSec.payloadStart, replaceSegStart),
        newSeg,
        wasmBytes.subarray(replaceSegEnd, dataSec.payloadEnd),
      ]);
      const newDataSection = encodeSection(11, newPayload);
      return concatBytes([
        wasmBytes.subarray(0, dataSec.sectionStart),
        newDataSection,
        wasmBytes.subarray(dataSec.payloadEnd),
      ]);
    }

    const newSegCount = segCount + 1;
    const newDataPayload = concatBytes([
      writeUleb128(newSegCount),
      wasmBytes.subarray(segListStart, dataSec.payloadEnd),
      newSeg,
    ]);
    const newDataSection = encodeSection(11, newDataPayload);

    const parts: Uint8Array[] = [];
    let cursor = 0;
    for (const sec of sections) {
      if (sec === dataCountSec) {
        parts.push(wasmBytes.subarray(cursor, sec.sectionStart));
        parts.push(encodeSection(12, writeUleb128(newSegCount)));
        cursor = sec.payloadEnd;
      } else if (sec === dataSec) {
        parts.push(wasmBytes.subarray(cursor, sec.sectionStart));
        parts.push(newDataSection);
        cursor = sec.payloadEnd;
      }
    }
    parts.push(wasmBytes.subarray(cursor));
    return concatBytes(parts);
  }

  const newDataPayload = concatBytes([writeUleb128(1), buildActiveDataSegment(baseAddr, blob)]);
  const newDataSection = encodeSection(11, newDataPayload);

  // Insert in canonical WASM order: after Code (10), or after last non-custom section
  let insertOffset = wasmBytes.length;
  for (const sec of sections) {
    if (sec.id === 10) {
      insertOffset = sec.payloadEnd;
    }
  }
  if (insertOffset === wasmBytes.length) {
    for (let i = sections.length - 1; i >= 0; i--) {
      if (sections[i]!.id !== 0) {
        insertOffset = sections[i]!.payloadEnd;
        break;
      }
    }
  }

  const parts: Uint8Array[] = [];
  let cursor = 0;
  for (const sec of sections) {
    if (sec === dataCountSec) {
      parts.push(wasmBytes.subarray(cursor, sec.sectionStart));
      parts.push(encodeSection(12, writeUleb128(1)));
      cursor = sec.payloadEnd;
    }
  }
  parts.push(wasmBytes.subarray(cursor, insertOffset));
  parts.push(newDataSection);
  parts.push(wasmBytes.subarray(insertOffset));
  return concatBytes(parts);
}
