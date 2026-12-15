// SPDX-License-Identifier: AGPL-3.0-or-later
// WIT (WebAssembly Interface Types) & MCP Tool Schema Emitters from `meta language` rules.
import { arenaInit } from "../stage0/arena";
import { NK_ASSIGN, NK_IDENT } from "../stage0/ast";
import { Buf, bufByte, bufI32, bufLen, bufNew, bufStr } from "../src/buf";
import { reloc, SymBlockHeader, symLitEq, SymNode } from "./sym";

function findRulesFirstExpr(symPtr: usize, symCount: i32, baseDelta: usize): usize {
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    if (symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "rules")) {
      return hdr.firstExpr;
    }
  }
  return 0;
}

function bufKebab(b: usize, ptr: usize, len: i32): void {
  let p: ptr<u8> = ptr as ptr<u8>;
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = p[i] as i32;
    if (c == 95) {
      bufByte(b, 45);
    } else if (c >= 65 && c <= 90) {
      if (i > 0) {
        let prev: i32 = p[i - 1] as i32;
        if (prev >= 97 && prev <= 122) bufByte(b, 45);
      }
      bufByte(b, c + 32);
    } else {
      bufByte(b, c);
    }
  }
}

function copyBufOut(out: usize, outBufPtr: usize, outCap: i32): i32 {
  let ob: Buf = changetype<Buf>(out);
  if (ob.len > outCap) return -2;
  let copyLen: i32 = ob.len;
  let outP: ptr<u8> = outBufPtr as ptr<u8>;
  for (let j: i32 = 0; j < copyLen; j++) {
    outP[j] = ob.data[j];
  }
  return copyLen;
}

// Emit WebAssembly Interface Type (WIT) world definition for the language parser.
@unsafe
export fn emitWitIdl(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);
  let out: usize = bufNew(65536);
  bufStr(out, "// Wasm Interface Type (WIT) IDL for modelscript:lang\n");
  bufStr(out, "package modelscript:lang;\n\n");
  bufStr(out, "world language-runner {\n");
  bufStr(out, "  export parse: func(source: string) -> u32;\n");
  bufStr(out, "  export get-node-first-child: func(node: u32) -> u32;\n");
  bufStr(out, "  export get-node-next-sibling: func(node: u32) -> u32;\n");
  bufStr(out, "  export get-node-type: func(node: u32) -> u32;\n");
  bufStr(out, "  export get-node-start: func(node: u32) -> u32;\n");
  bufStr(out, "  export get-node-end: func(node: u32) -> u32;\n");

  let cur: usize = findRulesFirstExpr(symPtr, symCount, baseDelta);
  while (cur != 0) {
    let stmt: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
    if (stmt.kind == NK_ASSIGN && stmt.leftPtr != 0) {
      let lhs: SymNode = changetype<SymNode>(reloc(stmt.leftPtr, baseDelta));
      if (lhs.kind == NK_IDENT && lhs.nameLen > 0) {
        bufStr(out, "  export parse-");
        bufKebab(out, reloc(lhs.namePtr, baseDelta), lhs.nameLen);
        bufStr(out, ": func(node: u32) -> u32;\n");
      }
    }
    cur = stmt.nextPtr;
  }

  bufStr(out, "}\n");
  return copyBufOut(out, outBufPtr, outCap);
}

// Emit Model Context Protocol (MCP) tool schema JSON describing the language's parse/lint/format tools.
@unsafe
export fn emitMcpSchemaJson(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);
  let ruleCount: i32 = 0;
  let cur: usize = findRulesFirstExpr(symPtr, symCount, baseDelta);
  while (cur != 0) {
    let stmt: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
    if (stmt.kind == NK_ASSIGN) ruleCount += 1;
    cur = stmt.nextPtr;
  }

  let out: usize = bufNew(16384);
  bufStr(out, "{\"name\":\"modelscript\",\"ruleCount\":");
  bufI32(out, ruleCount);
  bufStr(out, ",\"tools\":[");
  bufStr(out, "{\"name\":\"parse\",\"description\":\"Parse source using generated GLR parser\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"source\":{\"type\":\"string\"}},\"required\":[\"source\"]}},");
  bufStr(out, "{\"name\":\"lint\",\"description\":\"Run CodeGraph diagnostics\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"source\":{\"type\":\"string\"}},\"required\":[\"source\"]}},");
  bufStr(out, "{\"name\":\"format\",\"description\":\"Format source via CST unparser\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"source\":{\"type\":\"string\"}},\"required\":[\"source\"]}}");
  bufStr(out, "]}\n");
  return copyBufOut(out, outBufPtr, outCap);
}
