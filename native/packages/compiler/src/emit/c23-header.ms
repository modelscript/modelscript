// SPDX-License-Identifier: AGPL-3.0-or-later
// C23 header emitter & backend configuration flags (`emit/c23-header.ms`).
// Extracted from legacy `emit/c23.ms` so `emit/c23-mir.ms` and `main.ms` have zero dependency on `C23State`.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import { CheckContext } from "../ir/symbols";
import {
  FieldInfo,
  StructInfo,
  TY_BOOL,
  TY_F32,
  TY_F32X4,
  TY_F64,
  TY_F64X2,
  TY_I16,
  TY_I32,
  TY_I32X4,
  TY_I64,
  TY_I8,
  TY_NEVER,
  TY_U64,
  TY_V128,
  TY_VOID,
} from "../ir/types";

let gC23StaticMemPages: i32 = 32;
let gC23EmitDebugLines: bool = false;

export function setC23StaticMemPages(pages: i32): void {
  if (pages > 0) gC23StaticMemPages = pages;
}

export function getC23StaticMemPages(): i32 {
  return gC23StaticMemPages;
}

export function setC23EmitDebugLines(on: bool): void {
  gC23EmitDebugLines = on;
}

export function getC23EmitDebugLines(): bool {
  return gC23EmitDebugLines;
}

function cTypeStr(ty: i32): u8* {
  switch (ty) {
    case TY_VOID:
    case TY_NEVER:
      return "void" as u8*;
    case TY_F64:
      return "double" as u8*;
    case TY_F32:
      return "float" as u8*;
    case TY_I64:
      return "int64_t" as u8*;
    case TY_U64:
      return "uint64_t" as u8*;
    case TY_V128:
      return "ms_v128" as u8*;
    case TY_F32X4:
      return "ms_f32x4" as u8*;
    case TY_F64X2:
      return "ms_f64x2" as u8*;
    case TY_I32X4:
      return "ms_i32x4" as u8*;
    case TY_I32:
    case TY_I8:
    case TY_I16:
    case TY_BOOL:
      return "int32_t" as u8*;
    default:
      return "uint32_t" as u8*;
  }
}

function writeSanitized(out: ByteBuffer, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) {
    out.writeString("anon" as u8*);
    return;
  }
  unsafe { let src = ptr as u8*;
  let i = 0;
  while (i < len) {
    let c = src[i] as i32;
    let isAlpha = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    let isDigit = c >= 48 && c <= 57;
    if (isAlpha || isDigit || c == 95) {
      out.writeByte(c);
    } else {
      out.writeByte(95); // '_'
    }
    i += 1;
  } }
}

export function emitC23Header(prog: AstNode, ctx: CheckContext): ByteBuffer {
  let out = new ByteBuffer(2048);
  out.writeString("#pragma once\n#include <stdint.h>\n#include <stdbool.h>\n\n" as u8*);
  out.writeString("#ifdef __cplusplus\nextern \"C\" {\n#endif\n\n" as u8*);

  let sPtr = ctx.firstStruct;
  while (sPtr != 0) {
    unsafe { let si = sPtr as StructInfo;
    if (si.nameLen > 0) {
      out.writeString("typedef struct " as u8*);
      writeSanitized(out, si.namePtr, si.nameLen);
      out.writeString(" {\n" as u8*);
      let fPtr = si.firstField;
      while (fPtr != 0) {
        let f = fPtr as FieldInfo;
        out.writeString("  " as u8*);
        out.writeString(cTypeStr(f.typeId));
        out.writeByte(32);
        writeSanitized(out, f.namePtr, f.nameLen);
        out.writeString(";\n" as u8*);
        fPtr = f.next;
      }
      out.writeString("} " as u8*);
      writeSanitized(out, si.namePtr, si.nameLen);
      out.writeString(";\n\n" as u8*);
    }
    sPtr = si.next; }
  }

  let d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && d.isExport() && !d.isDeclare() && d.nameLen > 0) {
      out.writeString(cTypeStr(d.resolvedType));
      out.writeByte(32);
      writeSanitized(out, d.namePtr, d.nameLen);
      out.writeByte(40);
      let p = d.firstChild;
      if (p == null) {
        out.writeString("void" as u8*);
      } else {
        let first = true;
        while (p != null) {
          if (!first) out.writeString(", " as u8*);
          first = false;
          out.writeString(cTypeStr(p.resolvedType));
          if (p.nameLen > 0) {
            out.writeByte(32);
            writeSanitized(out, p.namePtr, p.nameLen);
          }
          p = p.next;
        }
      }
      out.writeString(");\n" as u8*);
    }
    d = d.next;
  }

  out.writeString("\n#ifdef __cplusplus\n}\n#endif\n" as u8*);
  return out;
}
