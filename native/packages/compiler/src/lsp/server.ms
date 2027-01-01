// SPDX-License-Identifier: AGPL-3.0-or-later
// Native Language Server Protocol (LSP) JSON-RPC server over stdio backed by the real compiler frontend,
// `@modelscript/query` WorkspaceIndex, incremental GLR parsing, and full query providers.
// Stage-0 compatible: zero generics, no `Class*` pointer arrays, linked lists & typed primitive pointers only.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { STDIN_DESCRIPTOR, readDescriptor } from "@modelscript/std/sys/pal";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { NodeKind } from "../ir/ast";
import {
  FunctionInfo,
  GlobalInfo,
  NewtypeInfo,
  StructInfo,
} from "../ir/types";
import { TextEdit } from "../parse/cst";
import { setAccumulateErrors, setCheckerExitOnError } from "../check/diag";
import {
  DIAG_FORMAT_JSON,
  diagRecordCount,
  diagRecordGetCol,
  diagRecordGetEndCol,
  diagRecordGetEndLine,
  diagRecordGetLine,
  diagRecordGetMsg,
  diagRecordGetSeverity,
  diagSetFormat,
} from "../diag";
import { collectInferParamCodeActionsForDoc } from "./code-actions-infer";
import {
  LSP_DIAG_ERROR,
  LSP_DIAG_INFO,
  LSP_DIAG_WARNING,
  LspDoc,
  LspSymbol,
  lspActiveCheckCtx,
  lspActiveProg,
  lspActiveSymbols,
  lspAnalyzeDoc,
  lspApplyIncrementalChanges,
  lspBuildFnSignature,
  lspBuildStructSignature,
  lspCancelRequest,
  lspDecodeJsonString,
  lspDocExtractWordAt,
  lspFindArrayFirst,
  lspFindArrayNext,
  lspFindDoc,
  lspFindEnclosingFn,
  lspFindLocalOrParam,
  lspFindObjectField,
  lspFindSymbolAcrossWorkspace,
  lspReadBool,
  lspReadI32,
  lspReadRawValue,
  lspReloadWatchedFile,
  lspRemoveDoc,
  lspSetWorkspaceRoot,
  lspUpsertDocFull,
  lspWriteJsonString,
  lspWriteRangeJson,
  lspWriteTypeName,
  lspWriteTypeNodeText,
} from "./workspace";
import {
  lspHandleCodeAction,
  lspHandleCompletion,
  lspHandleDocumentHighlight,
  lspHandleFoldingRange,
  lspHandleFormatting,
  lspHandleImplementation,
  lspHandleIncomingCalls,
  lspHandleInlayHints,
  lspHandleOutgoingCalls,
  lspHandlePrepareCallHierarchy,
  lspHandlePrepareRename,
  lspHandleReferences,
  lspHandleRename,
  lspHandleSemanticTokensFull,
  lspHandleSignatureHelp,
  lspHandleTypeDefinition,
  lspHandleWorkspaceSymbol,
  lspIsValidIdentifier,
  lspSemanticTokensLegendJson,
} from "./providers";

// WASI EINTR errno (negated when returned by readDescriptor).
const NEG_EINTR: i32 = -27;

// ---------------------------------------------------------------------------
// LSP Content-Length framing reader & writer over stdio
// ---------------------------------------------------------------------------

class LspReader {
  bufPtr: usize;
  bufCap: i32;
  bufStart: i32;
  bufEnd: i32;
  eof: bool;

  constructor(cap: i32) {
    let c = cap if cap > 4096 else 16384;
    this.bufPtr = alloc(c as usize);
    this.bufCap = c;
    this.bufStart = 0;
    this.bufEnd = 0;
    this.eof = false;
  }

  private compact(): void {
    if (this.bufStart <= 0) return;
    let avail = this.bufEnd - this.bufStart;
    if (avail > 0) {
      copyBytes(this.bufPtr, this.bufPtr + (this.bufStart as usize), avail as isize);
    }
    this.bufStart = 0;
    this.bufEnd = avail;
  }

  private fillMore(): i32 {
    if (this.eof) return 0;
    if (this.bufEnd >= this.bufCap) {
      this.compact();
      if (this.bufEnd >= this.bufCap) {
        let newCap = this.bufCap * 2;
        let newPtr = alloc(newCap as usize);
        let avail = this.bufEnd - this.bufStart;
        if (avail > 0) {
          copyBytes(newPtr, this.bufPtr + (this.bufStart as usize), avail as isize);
        }
        this.bufPtr = newPtr;
        this.bufCap = newCap;
        this.bufStart = 0;
        this.bufEnd = avail;
      }
    }
    let space = this.bufCap - this.bufEnd;
    if (space > 4096) space = 4096;
    while (true) {
      let n = readDescriptor(STDIN_DESCRIPTOR, this.bufPtr + (this.bufEnd as usize), space as usize);
      if (n == NEG_EINTR) continue;
      if (n <= 0) {
        this.eof = true;
        return 0;
      }
      this.bufEnd += n;
      return n;
    }
    return 0;
  }

  private findHeaderEnd(): i32 {
    unsafe { let b = this.bufPtr as u8*;
    let p = this.bufStart;
    while (p + 3 < this.bufEnd) {
      if (b[p] == 13u8 && b[p + 1] == 10u8 && b[p + 2] == 13u8 && b[p + 3] == 10u8) {
        return p;
      }
      p += 1;
    } }
    return -1;
  }

  private parseContentLength(hdrStart: i32, hdrEnd: i32): i32 {
    unsafe { let b = this.bufPtr as u8*;
    let prefix: String = "content-length:";
    let p = hdrStart;
    while (p < hdrEnd) {
      let lineEnd = p;
      while (lineEnd < hdrEnd && b[lineEnd] != 10u8) lineEnd += 1;
      let trimEnd = lineEnd;
      if (trimEnd > p && b[trimEnd - 1] == 13u8) trimEnd -= 1;
      if (trimEnd - p >= prefix.len as i32) {
        let matched = true;
        for (let k: isize = 0; k < prefix.len; k += 1) {
          let ch = b[p + (k as i32)] as i32;
          if (ch >= 65 && ch <= 90) ch += 32;
          if (ch != (prefix.data[k] as i32)) {
            matched = false;
            break;
          }
        }
        if (matched) {
          let vp = p + (prefix.len as i32);
          while (vp < trimEnd && (b[vp] == 32u8 || b[vp] == 9u8)) vp += 1;
          let acc: i32 = 0;
          let sawDigit = false;
          while (vp < trimEnd) {
            let d = b[vp] as i32;
            if (d < 48 || d > 57) break;
            sawDigit = true;
            acc = acc * 10 + (d - 48);
            vp += 1;
          }
          return acc if sawDigit else -1;
        }
      }
      p = lineEnd + 1;
    } }
    return -1;
  }

  readMessage(): String {
    while (true) {
      let hdrEnd = this.findHeaderEnd();
      if (hdrEnd >= 0) {
        let contentLen = this.parseContentLength(this.bufStart, hdrEnd);
        this.bufStart = hdrEnd + 4;
        if (contentLen < 0) {
          return String.new(0, 0);
        }
        unsafe { let bodyPtr = alloc((contentLen + 1) as usize) as u8*;
        let got: i32 = 0;
        let avail = this.bufEnd - this.bufStart;
        if (avail > 0) {
          let take = avail if avail < contentLen else contentLen;
          copyBytes(bodyPtr as usize, this.bufPtr + (this.bufStart as usize), take as isize);
          this.bufStart += take;
          got += take;
        }
        while (got < contentLen) {
          let want = contentLen - got;
          let n = readDescriptor(STDIN_DESCRIPTOR, (bodyPtr as usize) + (got as usize), want as usize);
          if (n == NEG_EINTR) continue;
          if (n <= 0) {
            this.eof = true;
            return String.new(0, 0);
          }
          got += n;
        }
        bodyPtr[contentLen] = 0u8;
        return String.fromBytes(bodyPtr, contentLen as isize); }
      }
      if (this.fillMore() <= 0) {
        return String.new(0, 0);
      }
    }
    return String.new(0, 0);
  }
}

function sendLspFrame(body: ByteBuffer): void {
  let hdr = new ByteBuffer(64);
  hdr.writeString("Content-Length: " as u8*);
  hdr.writeDecimalI32(body.len as i32);
  hdr.writeString("\r\n\r\n" as u8*);
  print(hdr.data as usize, hdr.len as usize);
  print(body.data as usize, body.len as usize);
}

function sendLspResult(rawId: String, resultJson: String): void {
  let b = new ByteBuffer(resultJson.len + 64);
  b.writeString("{\"jsonrpc\":\"2.0\",\"id\":" as u8*);
  b.writeView(rawId);
  b.writeString(",\"result\":" as u8*);
  b.writeView(resultJson);
  b.writeByte(125); // '}'
  sendLspFrame(b);
}

function sendLspError(rawId: String, code: i32, msg: String): void {
  let b = new ByteBuffer(msg.len + 96);
  b.writeString("{\"jsonrpc\":\"2.0\",\"id\":" as u8*);
  b.writeView(rawId);
  b.writeString(",\"error\":{\"code\":" as u8*);
  b.writeDecimalI32(code);
  b.writeString(",\"message\":" as u8*);
  lspWriteJsonString(b, msg);
  b.writeString("}}" as u8*);
  sendLspFrame(b);
}

function publishDiagnostics(doc: LspDoc): void {
  let b = new ByteBuffer(256);
  b.writeString("{\"jsonrpc\":\"2.0\",\"method\":\"textDocument/publishDiagnostics\",\"params\":{\"uri\":" as u8*);
  lspWriteJsonString(b, doc.uri);
  b.writeString(",\"diagnostics\":[" as u8*);
  let count = diagRecordCount();
  let first = true;
  for (let i = 0; i < count; i += 1) {
    let ln = diagRecordGetLine(i);
    let cl = diagRecordGetCol(i);
    let eln = diagRecordGetEndLine(i);
    let ecl = diagRecordGetEndCol(i);
    let sevStr = diagRecordGetSeverity(i);
    let msg = diagRecordGetMsg(i);
    let sev = LSP_DIAG_ERROR;
    if (sevStr.startsWith("warning")) sev = LSP_DIAG_WARNING;
    else if (sevStr.startsWith("note")) sev = LSP_DIAG_INFO;
    if (!first) b.writeByte(44); // ','
    first = false;
    b.writeString("{\"range\":" as u8*);
    lspWriteRangeJson(b, ln, cl, eln, ecl, 1);
    b.writeString(",\"severity\":" as u8*);
    b.writeDecimalI32(sev);
    b.writeString(",\"source\":\"msc\",\"message\":" as u8*);
    lspWriteJsonString(b, msg);
    b.writeByte(125); // '}'
  }
  b.writeString("]}}" as u8*);
  sendLspFrame(b);
}

function publishEmptyDiagnostics(uri: String): void {
  let b = new ByteBuffer(128);
  b.writeString("{\"jsonrpc\":\"2.0\",\"method\":\"textDocument/publishDiagnostics\",\"params\":{\"uri\":" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(",\"diagnostics\":[]}}" as u8*);
  sendLspFrame(b);
}

// ---------------------------------------------------------------------------
// Core request handlers (documentSymbol, hover, definition)
// ---------------------------------------------------------------------------

function handleDocumentSymbol(rawId: String, doc: LspDoc?): void {
  if (doc == null) {
    sendLspResult(rawId, "[]");
    return;
  }
  let b = new ByteBuffer(256);
  b.writeByte(91); // '['
  let sym = lspActiveSymbols(doc);
  let first = true;
  while (sym != null) {
    if (!first) b.writeByte(44); // ','
    first = false;
    b.writeString("{\"name\":" as u8*);
    lspWriteJsonString(b, sym.name);
    b.writeString(",\"kind\":" as u8*);
    b.writeDecimalI32(sym.lspKind);
    b.writeString(",\"range\":" as u8*);
    lspWriteRangeJson(b, sym.line, sym.col, sym.endLine, sym.endCol, sym.name.len as i32);
    b.writeString(",\"selectionRange\":" as u8*);
    lspWriteRangeJson(b, sym.line, sym.col, sym.line, sym.col + (sym.name.len as i32), sym.name.len as i32);
    b.writeByte(125); // '}'
    sym = sym.next;
  }
  b.writeByte(93); // ']'
  sendLspResult(rawId, b.toView());
}

function lspSendHoverText(rawId: String, text: String): void {
  let md = new ByteBuffer(text.len + 32);
  md.writeString("```modelscript\n" as u8*);
  md.writeView(text);
  md.writeString("\n```" as u8*);
  let res = new ByteBuffer(md.len + 64);
  res.writeString("{\"contents\":{\"kind\":\"markdown\",\"value\":" as u8*);
  lspWriteJsonString(res, md.toView());
  res.writeString("}}" as u8*);
  sendLspResult(rawId, res.toView());
}

function handleHover(rawId: String, doc: LspDoc?, line0: i32, col0: i32): void {
  if (doc == null) {
    sendLspResult(rawId, "null");
    return;
  }
  let word = lspDocExtractWordAt(doc, line0, col0);
  if (word.len <= 0) {
    sendLspResult(rawId, "null");
    return;
  }
  let sig = new ByteBuffer(128);
  let prog = lspActiveProg(doc);
  let ctx = lspActiveCheckCtx(doc);

  // 1. Check local parameter / let declaration inside enclosing function.
  if (prog != null) {
    let encFn = lspFindEnclosingFn(prog, line0 + 1);
    if (encFn != null) {
      let localNode = lspFindLocalOrParam(encFn, word);
      if (localNode != null) {
        if (localNode.kind == NodeKind.Param) sig.writeString("param " as u8*);
        else sig.writeString("let " as u8*);
        sig.writeView(word);
        sig.writeString(": " as u8*);
        if (localNode.resolvedType != 0 && ctx != null) {
          lspWriteTypeName(sig, ctx, localNode.resolvedType);
        } else if (localNode.typeNode != null) {
          lspWriteTypeNodeText(sig, localNode.typeNode);
        } else if (localNode.left != null && localNode.left.resolvedType != 0 && ctx != null) {
          lspWriteTypeName(sig, ctx, localNode.left.resolvedType);
        } else {
          sig.writeString("unknown" as u8*);
        }
        lspSendHoverText(rawId, sig.toView());
        return;
      }
    }
  }

  // 2. Check CheckContext top-level symbols.
  if (ctx != null) {
    let fPtr = ctx.findFunction(word.data as usize, word.len as i32);
    if (fPtr != 0) {
      unsafe { lspBuildFnSignature(sig, ctx, fPtr as FunctionInfo); }
      lspSendHoverText(rawId, sig.toView());
      return;
    }
    let stPtr = ctx.findStruct(word.data as usize, word.len as i32);
    if (stPtr != 0) {
      unsafe { lspBuildStructSignature(sig, ctx, stPtr as StructInfo); }
      lspSendHoverText(rawId, sig.toView());
      return;
    }
    let gPtr = ctx.findGlobal(word.data as usize, word.len as i32);
    if (gPtr != 0) {
      unsafe { let g = gPtr as GlobalInfo;
      sig.writeString("let " as u8*);
      sig.writeView(word);
      sig.writeString(": " as u8*);
      lspWriteTypeName(sig, ctx, g.typeId); }
      lspSendHoverText(rawId, sig.toView());
      return;
    }
    let ntPtr = ctx.findNewtype(word.data as usize, word.len as i32);
    if (ntPtr != 0) {
      unsafe { let nt = ntPtr as NewtypeInfo;
      sig.writeString("newtype " as u8*);
      sig.writeView(word);
      if (nt.baseType > 0) {
        sig.writeString(" = " as u8*);
        lspWriteTypeName(sig, ctx, nt.baseType);
      } }
      lspSendHoverText(rawId, sig.toView());
      return;
    }
  }

  // 3. Fallback to document symbol list (works even if checkCtx is null).
  let sym = lspActiveSymbols(doc);
  while (sym != null) {
    if (sym.name.equals(word)) {
      if (sym.nodeKind == NodeKind.Fn || sym.nodeKind == NodeKind.MacroFn) sig.writeString("function " as u8*);
      else if (sym.nodeKind == NodeKind.Struct) sig.writeString("struct " as u8*);
      else if (sym.nodeKind == NodeKind.Class) sig.writeString("class " as u8*);
      else if (sym.nodeKind == NodeKind.Enum) sig.writeString("enum " as u8*);
      else if (sym.nodeKind == NodeKind.Trait) sig.writeString("interface " as u8*);
      else if (sym.nodeKind == NodeKind.Newtype) sig.writeString("newtype " as u8*);
      else sig.writeString("let " as u8*);
      sig.writeView(sym.name);
      lspSendHoverText(rawId, sig.toView());
      return;
    }
    sym = sym.next;
  }

  // 4. Cross-file imported / workspace symbol hover.
  unsafe { let outDoc = alloc(sizeof(usize) as usize) as usize*;
  outDoc[0] = 0;
  let extSym = lspFindSymbolAcrossWorkspace(doc, word, outDoc);
  if (extSym != null && outDoc[0] != 0) {
    let targetDoc = outDoc[0] as LspDoc;
    let targetCtx = lspActiveCheckCtx(targetDoc);
    if (targetCtx != null && (extSym.nodeKind == NodeKind.Fn || extSym.nodeKind == NodeKind.MacroFn)) {
      let fp = targetCtx.findFunction(extSym.name.data as usize, extSym.name.len as i32);
      if (fp != 0) {
        lspBuildFnSignature(sig, targetCtx, fp as FunctionInfo);
        lspSendHoverText(rawId, sig.toView());
        return;
      }
    }
    if (extSym.nodeKind == NodeKind.Fn || extSym.nodeKind == NodeKind.MacroFn) sig.writeString("function " as u8*);
    else if (extSym.nodeKind == NodeKind.Struct) sig.writeString("struct " as u8*);
    else if (extSym.nodeKind == NodeKind.Class) sig.writeString("class " as u8*);
    else if (extSym.nodeKind == NodeKind.Enum) sig.writeString("enum " as u8*);
    else sig.writeString("let " as u8*);
    sig.writeView(extSym.name);
    lspSendHoverText(rawId, sig.toView());
    return;
  } }

  sendLspResult(rawId, "null");
}

function lspSendLocation(rawId: String, uri: String, line1: i32, col1: i32, endLine1: i32, endCol1: i32, nameLen: i32): void {
  let b = new ByteBuffer(uri.len + 128);
  b.writeString("{\"uri\":" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(",\"range\":" as u8*);
  lspWriteRangeJson(b, line1, col1, endLine1, endCol1, nameLen);
  b.writeByte(125); // '}'
  sendLspResult(rawId, b.toView());
}

function handleDefinition(rawId: String, doc: LspDoc?, line0: i32, col0: i32): void {
  if (doc == null) {
    sendLspResult(rawId, "null");
    return;
  }
  let word = lspDocExtractWordAt(doc, line0, col0);
  if (word.len <= 0) {
    sendLspResult(rawId, "null");
    return;
  }

  // 1. Locals / params in enclosing function.
  let prog = lspActiveProg(doc);
  if (prog != null) {
    let encFn = lspFindEnclosingFn(prog, line0 + 1);
    if (encFn != null) {
      let localNode = lspFindLocalOrParam(encFn, word);
      if (localNode != null && localNode.line > 0) {
        lspSendLocation(rawId, doc.uri, localNode.line, localNode.col, localNode.getEndLine(), localNode.getEndCol(), word.len as i32);
        return;
      }
    }
  }

  // 2. Top-level document symbols (exact pre-elaboration positions).
  let sym = lspActiveSymbols(doc);
  while (sym != null) {
    if (sym.name.equals(word) && sym.line > 0) {
      lspSendLocation(rawId, doc.uri, sym.line, sym.col, sym.endLine, sym.endCol, sym.name.len as i32);
      return;
    }
    sym = sym.next;
  }

  // 3. Fallback to CheckContext nodePtr.
  let ctx = lspActiveCheckCtx(doc);
  if (ctx != null) {
    let fPtr = ctx.findFunction(word.data as usize, word.len as i32);
    if (fPtr != 0) {
      unsafe { let fnNode = (fPtr as FunctionInfo).nodePtr;
      if (fnNode != null && fnNode.line > 0) {
        lspSendLocation(rawId, doc.uri, fnNode.line, fnNode.col, fnNode.getEndLine(), fnNode.getEndCol(), word.len as i32);
        return;
      } }
    }
    let stPtr = ctx.findStruct(word.data as usize, word.len as i32);
    if (stPtr != 0) {
      unsafe { let stNode = (stPtr as StructInfo).nodePtr;
      if (stNode != null && stNode.line > 0) {
        lspSendLocation(rawId, doc.uri, stNode.line, stNode.col, stNode.getEndLine(), stNode.getEndCol(), word.len as i32);
        return;
      } }
    }
    let gPtr = ctx.findGlobal(word.data as usize, word.len as i32);
    if (gPtr != 0) {
      unsafe { let gNode = (gPtr as GlobalInfo).nodePtr;
      if (gNode != null && gNode.line > 0) {
        lspSendLocation(rawId, doc.uri, gNode.line, gNode.col, gNode.getEndLine(), gNode.getEndCol(), word.len as i32);
        return;
      } }
    }
  }

  // 4. Cross-file import / workspace symbol lookup.
  unsafe { let outDoc = alloc(sizeof(usize) as usize) as usize*;
  outDoc[0] = 0;
  let extSym = lspFindSymbolAcrossWorkspace(doc, word, outDoc);
  if (extSym != null && outDoc[0] != 0) {
    let targetDoc = outDoc[0] as LspDoc;
    lspSendLocation(rawId, targetDoc.uri, extSym.line, extSym.col, extSym.endLine, extSym.endCol, extSym.name.len as i32);
    return;
  } }

  sendLspResult(rawId, "null");
}

// ---------------------------------------------------------------------------
// Param extraction helpers
// ---------------------------------------------------------------------------

function lspExtractDocFromParams(msg: String, paramsPos: isize, limit: isize, endBuf: i32*): LspDoc? {
  if (paramsPos < 0) return null;
  let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
  if (tdPos < 0) return null;
  let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
  if (uriPos < 0) return null;
  let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
  return lspFindDoc(uri);
}

function lspExtractPosFromParams(msg: String, paramsPos: isize, limit: isize, outLine0: i32*, outCol0: i32*): void {
  unsafe { outLine0[0] = 0;
  outCol0[0] = 0; }
  if (paramsPos < 0) return;
  let posPos = lspFindObjectField(msg, paramsPos, limit, "position");
  if (posPos < 0) return;
  let lp = lspFindObjectField(msg, posPos, limit, "line");
  let cp = lspFindObjectField(msg, posPos, limit, "character");
  unsafe { if (lp >= 0) outLine0[0] = lspReadI32(msg, lp, limit);
  if (cp >= 0) outCol0[0] = lspReadI32(msg, cp, limit); }
}

function lspBuildInitResultJson(): String {
  let b = new ByteBuffer(640);
  b.writeString("{\"capabilities\":{\"textDocumentSync\":2,\"hoverProvider\":true,\"definitionProvider\":true,\"typeDefinitionProvider\":true,\"implementationProvider\":true,\"callHierarchyProvider\":true,\"documentSymbolProvider\":true,\"completionProvider\":{\"triggerCharacters\":[\".\",\":\"]},\"signatureHelpProvider\":{\"triggerCharacters\":[\"(\",\",\"]},\"referencesProvider\":true,\"documentHighlightProvider\":true,\"renameProvider\":{\"prepareProvider\":true},\"inlayHintProvider\":true,\"semanticTokensProvider\":{\"legend\":" as u8*);
  b.writeView(lspSemanticTokensLegendJson());
  b.writeString(",\"full\":true},\"codeActionProvider\":true,\"foldingRangeProvider\":true,\"workspaceSymbolProvider\":true,\"documentFormattingProvider\":true},\"serverInfo\":{\"name\":\"msc-lsp\",\"version\":\"0.3.0\"}}" as u8*);
  return b.toView();
}

// ---------------------------------------------------------------------------
// Main JSON-RPC dispatch loop
// ---------------------------------------------------------------------------

export function runLspServer(): i32 {
  diagSetFormat(DIAG_FORMAT_JSON);
  setAccumulateErrors(1);
  setCheckerExitOnError(false);

  let reader = new LspReader(16384);
  unsafe { let endBuf = alloc(4) as i32*;
  let posBuf = alloc(8) as i32*;
  let linePtr = posBuf;
  let colPtr = (posBuf as usize + 4) as i32*;
  let shutdownRequested = false;

  while (true) {
    let msg = reader.readMessage();
    if (msg.len <= 0) {
      if (reader.eof) return 0;
      continue;
    }

    let limit = msg.len;
    let idPos = lspFindObjectField(msg, 0, limit, "id");
    let rawId: String = lspReadRawValue(msg, idPos, limit) if idPos >= 0 else String.new(0, 0);
    let hasId = idPos >= 0 && rawId.len > 0;

    let methodPos = lspFindObjectField(msg, 0, limit, "method");
    if (methodPos < 0) continue;
    let method = lspDecodeJsonString(msg, methodPos, limit, endBuf);
    let paramsPos = lspFindObjectField(msg, 0, limit, "params");

    if (method.equals("initialize")) {
      if (paramsPos >= 0) {
        let rootPos = lspFindObjectField(msg, paramsPos, limit, "rootUri");
        if (rootPos >= 0 && (msg.data[rootPos] as i32) == 34) {
          lspSetWorkspaceRoot(lspDecodeJsonString(msg, rootPos, limit, endBuf));
        } else {
          let wfPos = lspFindObjectField(msg, paramsPos, limit, "workspaceFolders");
          if (wfPos >= 0) {
            let f0 = lspFindArrayFirst(msg, wfPos, limit);
            if (f0 >= 0) {
              let fUriPos = lspFindObjectField(msg, f0, limit, "uri");
              if (fUriPos >= 0) lspSetWorkspaceRoot(lspDecodeJsonString(msg, fUriPos, limit, endBuf));
            }
          }
        }
      }
      if (hasId) {
        sendLspResult(rawId, lspBuildInitResultJson());
      }
    } else if (method.equals("initialized")) {
      // No-op notification.
    } else if (method.equals("$/cancelRequest")) {
      lspCancelRequest();
    } else if (method.equals("shutdown")) {
      shutdownRequested = true;
      if (hasId) sendLspResult(rawId, "null");
    } else if (method.equals("exit")) {
      return 0 if shutdownRequested else 1;
    } else if (method.equals("textDocument/didOpen")) {
      if (paramsPos >= 0) {
        let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
        if (tdPos >= 0) {
          let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
          let textPos = lspFindObjectField(msg, tdPos, limit, "text");
          let verPos = lspFindObjectField(msg, tdPos, limit, "version");
          if (uriPos >= 0 && textPos >= 0) {
            let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
            let text = lspDecodeJsonString(msg, textPos, limit, endBuf);
            let ver = lspReadI32(msg, verPos, limit) if verPos >= 0 else 1;
            let doc = lspUpsertDocFull(uri, text, ver);
            let noEdit = TextEdit { startByte: -1, oldEndByte: -1, newEndByte: -1 };
            lspAnalyzeDoc(doc, 0, 0, noEdit);
            publishDiagnostics(doc);
          }
        }
      }
    } else if (method.equals("textDocument/didChange")) {
      if (paramsPos >= 0) {
        let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
        let chPos = lspFindObjectField(msg, paramsPos, limit, "contentChanges");
        if (tdPos >= 0 && chPos >= 0) {
          let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
          let verPos = lspFindObjectField(msg, tdPos, limit, "version");
          if (uriPos >= 0) {
            let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
            let ver = lspReadI32(msg, verPos, limit) if verPos >= 0 else 0;
            let doc = lspFindDoc(uri);
            if (doc != null) {
              let prevPtr = doc.textPtr;
              let prevLen = doc.textLen;
              doc.version = ver;
              let pendingEdit = lspApplyIncrementalChanges(doc, msg, chPos, limit);
              lspAnalyzeDoc(doc, prevPtr, prevLen, pendingEdit);
              publishDiagnostics(doc);
            } else {
              let c0Pos = lspFindArrayFirst(msg, chPos, limit);
              if (c0Pos >= 0) {
                let textPos = lspFindObjectField(msg, c0Pos, limit, "text");
                if (textPos >= 0) {
                  let text = lspDecodeJsonString(msg, textPos, limit, endBuf);
                  let newDoc = lspUpsertDocFull(uri, text, ver);
                  let noEdit = TextEdit { startByte: -1, oldEndByte: -1, newEndByte: -1 };
                  lspAnalyzeDoc(newDoc, 0, 0, noEdit);
                  publishDiagnostics(newDoc);
                }
              }
            }
          }
        }
      }
    } else if (method.equals("textDocument/didClose")) {
      if (paramsPos >= 0) {
        let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
        if (tdPos >= 0) {
          let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
          if (uriPos >= 0) {
            let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
            lspRemoveDoc(uri);
            publishEmptyDiagnostics(uri);
          }
        }
      }
    } else if (method.equals("textDocument/documentSymbol")) {
      if (hasId) {
        handleDocumentSymbol(rawId, lspExtractDocFromParams(msg, paramsPos, limit, endBuf));
      }
    } else if (method.equals("textDocument/hover")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        handleHover(rawId, doc, linePtr[0], colPtr[0]);
      }
    } else if (method.equals("textDocument/definition")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        handleDefinition(rawId, doc, linePtr[0], colPtr[0]);
      }
    } else if (method.equals("textDocument/completion")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        sendLspResult(rawId, lspHandleCompletion(doc, linePtr[0], colPtr[0]));
      }
    } else if (method.equals("textDocument/signatureHelp")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        sendLspResult(rawId, lspHandleSignatureHelp(doc, linePtr[0], colPtr[0]));
      }
    } else if (method.equals("textDocument/references")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        let incDecl = true;
        if (paramsPos >= 0) {
          let ctxPos = lspFindObjectField(msg, paramsPos, limit, "context");
          if (ctxPos >= 0) {
            let idPos2 = lspFindObjectField(msg, ctxPos, limit, "includeDeclaration");
            if (idPos2 >= 0) incDecl = lspReadBool(msg, idPos2, limit, true);
          }
        }
        sendLspResult(rawId, lspHandleReferences(doc, linePtr[0], colPtr[0], incDecl));
      }
    } else if (method.equals("textDocument/documentHighlight")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        sendLspResult(rawId, lspHandleDocumentHighlight(doc, linePtr[0], colPtr[0]));
      }
    } else if (method.equals("textDocument/prepareRename")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        sendLspResult(rawId, lspHandlePrepareRename(doc, linePtr[0], colPtr[0]));
      }
    } else if (method.equals("textDocument/rename")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        let newName = String.new(0, 0);
        if (paramsPos >= 0) {
          let nnPos = lspFindObjectField(msg, paramsPos, limit, "newName");
          if (nnPos >= 0) newName = lspDecodeJsonString(msg, nnPos, limit, endBuf);
        }
        if (!lspIsValidIdentifier(newName)) {
          sendLspError(rawId, -32602, "Invalid identifier name for rename");
        } else {
          sendLspResult(rawId, lspHandleRename(doc, linePtr[0], colPtr[0], newName));
        }
      }
    } else if (method.equals("textDocument/inlayHint")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        let sl0 = 0;
        let el0 = -1;
        if (paramsPos >= 0) {
          let rPos = lspFindObjectField(msg, paramsPos, limit, "range");
          if (rPos >= 0) {
            let sPos = lspFindObjectField(msg, rPos, limit, "start");
            let ePos = lspFindObjectField(msg, rPos, limit, "end");
            if (sPos >= 0) {
              let lp = lspFindObjectField(msg, sPos, limit, "line");
              if (lp >= 0) sl0 = lspReadI32(msg, lp, limit);
            }
            if (ePos >= 0) {
              let lp = lspFindObjectField(msg, ePos, limit, "line");
              if (lp >= 0) el0 = lspReadI32(msg, lp, limit);
            }
          }
        }
        sendLspResult(rawId, lspHandleInlayHints(doc, sl0, el0));
      }
    } else if (method.equals("textDocument/semanticTokens/full")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        sendLspResult(rawId, lspHandleSemanticTokensFull(doc));
      }
    } else if (method.equals("textDocument/codeAction")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        let sl0 = 0;
        let el0 = 999999;
        if (paramsPos >= 0) {
          let rPos = lspFindObjectField(msg, paramsPos, limit, "range");
          if (rPos >= 0) {
            let sPos = lspFindObjectField(msg, rPos, limit, "start");
            let ePos = lspFindObjectField(msg, rPos, limit, "end");
            if (sPos >= 0) {
              let lp = lspFindObjectField(msg, sPos, limit, "line");
              if (lp >= 0) sl0 = lspReadI32(msg, lp, limit);
            }
            if (ePos >= 0) {
              let lp = lspFindObjectField(msg, ePos, limit, "line");
              if (lp >= 0) el0 = lspReadI32(msg, lp, limit);
            }
          }
        }
        sendLspResult(rawId, lspHandleCodeAction(doc, sl0, el0));
      }
    } else if (method.equals("textDocument/foldingRange")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        sendLspResult(rawId, lspHandleFoldingRange(doc));
      }
    } else if (method.equals("workspace/symbol")) {
      if (hasId) {
        let query = String.new(0, 0);
        if (paramsPos >= 0) {
          let qPos = lspFindObjectField(msg, paramsPos, limit, "query");
          if (qPos >= 0) query = lspDecodeJsonString(msg, qPos, limit, endBuf);
        }
        sendLspResult(rawId, lspHandleWorkspaceSymbol(query));
      }
    } else if (method.equals("textDocument/formatting")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        let tabSize = 2;
        let insertSpaces = true;
        if (paramsPos >= 0) {
          let optPos = lspFindObjectField(msg, paramsPos, limit, "options");
          if (optPos >= 0) {
            let tsPos = lspFindObjectField(msg, optPos, limit, "tabSize");
            let isPos = lspFindObjectField(msg, optPos, limit, "insertSpaces");
            if (tsPos >= 0) tabSize = lspReadI32(msg, tsPos, limit);
            if (isPos >= 0) insertSpaces = lspReadBool(msg, isPos, limit, true);
          }
        }
        sendLspResult(rawId, lspHandleFormatting(doc, tabSize, insertSpaces));
      }
    } else if (method.equals("textDocument/typeDefinition")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        sendLspResult(rawId, lspHandleTypeDefinition(doc, linePtr[0], colPtr[0]));
      }
    } else if (method.equals("textDocument/implementation")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        sendLspResult(rawId, lspHandleImplementation(doc, linePtr[0], colPtr[0]));
      }
    } else if (method.equals("textDocument/prepareCallHierarchy")) {
      if (hasId) {
        let doc = lspExtractDocFromParams(msg, paramsPos, limit, endBuf);
        lspExtractPosFromParams(msg, paramsPos, limit, linePtr, colPtr);
        sendLspResult(rawId, lspHandlePrepareCallHierarchy(doc, linePtr[0], colPtr[0]));
      }
    } else if (method.equals("callHierarchy/incomingCalls")) {
      if (hasId) {
        let itemUri = String.new(0, 0);
        let itemName = String.new(0, 0);
        if (paramsPos >= 0) {
          let itemPos = lspFindObjectField(msg, paramsPos, limit, "item");
          if (itemPos >= 0) {
            let uPos = lspFindObjectField(msg, itemPos, limit, "uri");
            let nPos = lspFindObjectField(msg, itemPos, limit, "name");
            if (uPos >= 0) itemUri = lspDecodeJsonString(msg, uPos, limit, endBuf);
            if (nPos >= 0) itemName = lspDecodeJsonString(msg, nPos, limit, endBuf);
          }
        }
        sendLspResult(rawId, lspHandleIncomingCalls(itemUri, itemName));
      }
    } else if (method.equals("callHierarchy/outgoingCalls")) {
      if (hasId) {
        let itemUri = String.new(0, 0);
        let itemName = String.new(0, 0);
        if (paramsPos >= 0) {
          let itemPos = lspFindObjectField(msg, paramsPos, limit, "item");
          if (itemPos >= 0) {
            let uPos = lspFindObjectField(msg, itemPos, limit, "uri");
            let nPos = lspFindObjectField(msg, itemPos, limit, "name");
            if (uPos >= 0) itemUri = lspDecodeJsonString(msg, uPos, limit, endBuf);
            if (nPos >= 0) itemName = lspDecodeJsonString(msg, nPos, limit, endBuf);
          }
        }
        sendLspResult(rawId, lspHandleOutgoingCalls(itemUri, itemName));
      }
    } else if (method.equals("workspace/didChangeWatchedFiles")) {
      if (paramsPos >= 0) {
        let chPos = lspFindObjectField(msg, paramsPos, limit, "changes");
        if (chPos >= 0) {
          let elemPos = lspFindArrayFirst(msg, chPos, limit);
          while (elemPos >= 0) {
            let uPos = lspFindObjectField(msg, elemPos, limit, "uri");
            let tPos = lspFindObjectField(msg, elemPos, limit, "type");
            if (uPos >= 0) {
              let fUri = lspDecodeJsonString(msg, uPos, limit, endBuf);
              let changeType = lspReadI32(msg, tPos, limit) if tPos >= 0 else 2;
              let status = lspReloadWatchedFile(fUri, changeType);
              if (status == 1) {
                publishEmptyDiagnostics(fUri);
              } else if (status == 2) {
                let reloaded = lspFindDoc(fUri);
                if (reloaded != null && !reloaded.isDiskLoaded) {
                  publishDiagnostics(reloaded);
                }
              }
            }
            elemPos = lspFindArrayNext(msg, elemPos, limit);
          }
        }
      }
    } else if (hasId) {
      sendLspError(rawId, -32601, "Method not found");
    }
  } }
  return 0;
}
