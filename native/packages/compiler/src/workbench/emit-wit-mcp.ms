// SPDX-License-Identifier: AGPL-3.0-or-later
// WIT (WebAssembly Interface Types) & MCP Tool Schema Emitters from `meta language` rules.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { SymbolicBlockHeader, SymbolicNode, reloc, symLitEq } from "../grammar/sym";
import { NodeKind } from "../ir/ast";

function ewmFindRulesFirstExpr(symPtr: usize, symCount: i32, baseDelta: usize): usize {
  if (symPtr == 0 || symCount <= 0) return 0;
  unsafe {
    let relSymPtr: usize = symPtr + baseDelta;
    for (let i: i32 = 0; i < symCount; i += 1) {
      let hdr = (relSymPtr + ((i * 24) as usize)) as SymbolicBlockHeader;
      if (symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "rules" as usize)) {
        return hdr.firstExpr;
      }
    }
  }
  return 0;
}

function ewmWriteKebab(outBuf: ByteBuffer, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  unsafe {
    let p = ptr as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = p[i] as i32;
      if (c == 95) {
        outBuf.writeByte(45);
      } else if (c >= 65 && c <= 90) {
        if (i > 0) {
          let prev: i32 = p[i - 1] as i32;
          if (prev >= 97 && prev <= 122) outBuf.writeByte(45);
        }
        outBuf.writeByte(c + 32);
      } else {
        outBuf.writeByte(c);
      }
    }
  }
}

function ewmCopyOut(src: ByteBuffer, outBufPtr: usize, outCap: i32): i32 {
  if (src.len > (outCap as isize)) return -2;
  let copyLen: i32 = src.len as i32;
  unsafe {
    let outP = outBufPtr as u8*;
    for (let j: i32 = 0; j < copyLen; j += 1) {
      outP[j] = src.data[j];
    }
  }
  return copyLen;
}

// Emit WebAssembly Interface Type (WIT) world definition into a ByteBuffer.
export function emitWitIdlToBuf(
  symPtr: usize,
  symCount: i32,
  baseDelta: usize,
  outBuf: ByteBuffer
): i32 {
  let startLen: isize = outBuf.len;
  unsafe {
    outBuf.writeString("// Wasm Interface Type (WIT) IDL for modelscript:lang\n" as u8*);
    outBuf.writeString("package modelscript:lang;\n\n" as u8*);
    outBuf.writeString("world language-runner {\n" as u8*);
    outBuf.writeString("  export parse: func(source: string) -> u32;\n" as u8*);
    outBuf.writeString("  export get-node-first-child: func(node: u32) -> u32;\n" as u8*);
    outBuf.writeString("  export get-node-next-sibling: func(node: u32) -> u32;\n" as u8*);
    outBuf.writeString("  export get-node-type: func(node: u32) -> u32;\n" as u8*);
    outBuf.writeString("  export get-node-start: func(node: u32) -> u32;\n" as u8*);
    outBuf.writeString("  export get-node-end: func(node: u32) -> u32;\n" as u8*);

    let curAddr: usize = ewmFindRulesFirstExpr(symPtr, symCount, baseDelta);
    while (curAddr != 0) {
      let stmt = reloc(curAddr, baseDelta) as SymbolicNode;
      if (stmt.kind == (NodeKind.Assign as i32) && stmt.leftPtr != 0) {
        let lhs = reloc(stmt.leftPtr, baseDelta) as SymbolicNode;
        if (lhs.kind == (NodeKind.Ident as i32) && lhs.nameLen > 0) {
          outBuf.writeString("  export parse-" as u8*);
          ewmWriteKebab(outBuf, reloc(lhs.namePtr, baseDelta), lhs.nameLen);
          outBuf.writeString(": func(node: u32) -> u32;\n" as u8*);
        }
      }
      let nxt = stmt.next;
      if (nxt == null) break;
      curAddr = nxt as usize;
    }

    outBuf.writeString("}\n" as u8*);
  }
  return (outBuf.len - startLen) as i32;
}

// Emit WIT world definition directly for explicit rule names (zero symbolic-table setup needed).
export function emitWitRuleInterface(
  pkgName: u8*,
  worldName: u8*,
  ruleNamePtrs: usize*,
  ruleNameLens: i32*,
  ruleCount: i32,
  outBuf: ByteBuffer
): i32 {
  let startLen: isize = outBuf.len;
  unsafe {
    outBuf.writeString("package " as u8*);
    outBuf.writeString(pkgName);
    outBuf.writeString(";\n\nworld " as u8*);
    outBuf.writeString(worldName);
    outBuf.writeString(" {\n" as u8*);
    outBuf.writeString("  export parse: func(source: string) -> u32;\n" as u8*);
    for (let i: i32 = 0; i < ruleCount; i += 1) {
      if (ruleNamePtrs[i] != 0 && ruleNameLens[i] > 0) {
        outBuf.writeString("  export parse-" as u8*);
        ewmWriteKebab(outBuf, ruleNamePtrs[i], ruleNameLens[i]);
        outBuf.writeString(": func(node: u32) -> u32;\n" as u8*);
      }
    }
    outBuf.writeString("}\n" as u8*);
  }
  return (outBuf.len - startLen) as i32;
}

// Emit WebAssembly Interface Type (WIT) world definition into raw buffer.
export function emitWitIdl(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  let tmp = new ByteBuffer(4096);
  emitWitIdlToBuf(symPtr, symCount, baseDelta, tmp);
  return ewmCopyOut(tmp, outBufPtr, outCap);
}

// Emit Model Context Protocol (MCP) tool schema JSON into a ByteBuffer.
export function emitMcpSchemaJsonToBuf(
  symPtr: usize,
  symCount: i32,
  baseDelta: usize,
  outBuf: ByteBuffer
): i32 {
  let startLen: isize = outBuf.len;
  let ruleCount: i32 = 0;
  unsafe {
    let curAddr: usize = ewmFindRulesFirstExpr(symPtr, symCount, baseDelta);
    while (curAddr != 0) {
      let stmt = reloc(curAddr, baseDelta) as SymbolicNode;
      if (stmt.kind == (NodeKind.Assign as i32)) ruleCount += 1;
      let nxt = stmt.next;
      if (nxt == null) break;
      curAddr = nxt as usize;
    }

    outBuf.writeString("{\"name\":\"modelscript\",\"ruleCount\":" as u8*);
    outBuf.writeDecimalI32(ruleCount);
    outBuf.writeString(",\"tools\":[" as u8*);
    outBuf.writeString("{\"name\":\"parse\",\"description\":\"Parse source using generated GLR parser\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"source\":{\"type\":\"string\"}},\"required\":[\"source\"]}}," as u8*);
    outBuf.writeString("{\"name\":\"lint\",\"description\":\"Run CodeGraph diagnostics\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"source\":{\"type\":\"string\"}},\"required\":[\"source\"]}}," as u8*);
    outBuf.writeString("{\"name\":\"format\",\"description\":\"Format source via CST unparser\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"source\":{\"type\":\"string\"}},\"required\":[\"source\"]}}" as u8*);
    outBuf.writeString("]}\n" as u8*);
  }
  return (outBuf.len - startLen) as i32;
}

// Emit MCP tool schema JSON into raw buffer.
export function emitMcpSchemaJson(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  let tmp = new ByteBuffer(2048);
  emitMcpSchemaJsonToBuf(symPtr, symCount, baseDelta, tmp);
  return ewmCopyOut(tmp, outBufPtr, outCap);
}
