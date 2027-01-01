// SPDX-License-Identifier: AGPL-3.0-or-later
// LSP code action helpers for stamping inferred parameter types into source.
// Stage-0 safe: zero generics, no `Class*` pointer arrays, explicit switch breaks.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { getInferredFnRecordHead } from "../passes/infer-params";
import { LspDoc, lspWriteJsonString, lspWriteRange0Json } from "./workspace";

export function writeInferParamCodeActionJson(
  b: ByteBuffer,
  firstPtr: i32*,
  uri: String,
  kind: String,
  title: String,
  line0: i32,
  col0: i32,
  inferredType: String
): void {
  unsafe {
    if (firstPtr[0] == 0) b.writeByte(44); // ','
    firstPtr[0] = 0;
  }
  let nb = new ByteBuffer(inferredType.len + 4);
  nb.writeString(": " as u8*);
  nb.writeView(inferredType);

  b.writeString("{\"title\":" as u8*);
  lspWriteJsonString(b, title);
  b.writeString(",\"kind\":" as u8*);
  lspWriteJsonString(b, kind);
  b.writeString(",\"edit\":{\"changes\":{" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(":[{\"range\":" as u8*);
  lspWriteRange0Json(b, line0, col0, line0, col0);
  b.writeString(",\"newText\":" as u8*);
  lspWriteJsonString(b, nb.toView());
  b.writeString("}]}}}" as u8*);
}

export function buildInferParamCodeAction(
  uri: String,
  fnName: String,
  paramName: String,
  inferredType: String,
  line0: i32,
  endCol0: i32
): String {
  let tb = new ByteBuffer(128);
  tb.writeString("Add inferred parameter type ': " as u8*);
  tb.writeView(inferredType);
  tb.writeString("' to '" as u8*);
  tb.writeView(paramName);
  tb.writeString("' in '" as u8*);
  tb.writeView(fnName);
  tb.writeByte(39);

  let nb = new ByteBuffer(inferredType.len + 4);
  nb.writeString(": " as u8*);
  nb.writeView(inferredType);

  let b = new ByteBuffer(256);
  b.writeString("{\"title\":" as u8*);
  lspWriteJsonString(b, tb.toView());
  b.writeString(",\"kind\":\"refactor.rewrite\",\"edit\":{\"changes\":{" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(":[{\"range\":" as u8*);
  lspWriteRange0Json(b, line0, endCol0, line0, endCol0);
  b.writeString(",\"newText\":" as u8*);
  lspWriteJsonString(b, nb.toView());
  b.writeString("}]}}}" as u8*);
  return b.toView();
}

export function buildInferParamQuickFixAction(
  uri: String,
  paramName: String,
  inferredType: String,
  line0: i32,
  endCol0: i32
): String {
  let tb = new ByteBuffer(128);
  tb.writeString("Insert parameter type ': " as u8*);
  tb.writeView(inferredType);
  tb.writeString("' for '" as u8*);
  tb.writeView(paramName);
  tb.writeByte(39);

  let nb = new ByteBuffer(inferredType.len + 4);
  nb.writeString(": " as u8*);
  nb.writeView(inferredType);

  let b = new ByteBuffer(256);
  b.writeString("{\"title\":" as u8*);
  lspWriteJsonString(b, tb.toView());
  b.writeString(",\"kind\":\"quickfix\",\"edit\":{\"changes\":{" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(":[{\"range\":" as u8*);
  lspWriteRange0Json(b, line0, endCol0, line0, endCol0);
  b.writeString(",\"newText\":" as u8*);
  lspWriteJsonString(b, nb.toView());
  b.writeString("}]}}}" as u8*);
  return b.toView();
}

// Matches `gLspExtraCodeActionHook` signature from `lsp/providers.ms`:
//   fn(docPtr: usize, reqStartLine0: i32, reqEndLine0: i32, outBufPtr: usize, firstPtr: i32*): void
export function collectInferParamCodeActionsForDoc(
  docPtr: usize,
  reqStartLine0: i32,
  reqEndLine0: i32,
  outBufPtr: usize,
  firstPtr: i32*
): void {
  if (docPtr == 0 || outBufPtr == 0) return;
  unsafe {
    let doc = docPtr as LspDoc;
    let outBuf = outBufPtr as ByteBuffer;
    let rec = getInferredFnRecordHead();
    while (rec != null) {
      let p = rec.params;
      while (p != null) {
        if (!p.hadType && !p.ambiguous && p.inferredTypeStr.len > 0 && p.line > 0) {
          let line0 = p.line - 1;
          if (line0 >= reqStartLine0 && (reqEndLine0 < reqStartLine0 || line0 <= reqEndLine0)) {
            let startCol0 = (p.col - 1) if p.col > 0 else 0;
            let endCol0 = startCol0 + (p.paramName.len as i32);
            let tb = new ByteBuffer(128);
            tb.writeString("Add inferred parameter type ': " as u8*);
            tb.writeView(p.inferredTypeStr);
            tb.writeString("' to '" as u8*);
            tb.writeView(p.paramName);
            tb.writeString("' in '" as u8*);
            tb.writeView(rec.fnName);
            tb.writeByte(39);
            writeInferParamCodeActionJson(
              outBuf,
              firstPtr,
              doc.uri,
              String.fromCString("refactor.rewrite" as usize),
              tb.toView(),
              line0,
              endCol0,
              p.inferredTypeStr
            );
          }
        }
        p = p.next;
      }
      rec = rec.next;
    }
  }
}
