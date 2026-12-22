// SPDX-License-Identifier: AGPL-3.0-or-later
// Built-in Model Context Protocol (MCP) JSON-RPC 2.0 server over stdio (`msc mcp`).
// Reuses the compiler's real frontend, LSP workspace/providers, lint auto-fixer,
// and self-hosted POSIX spawn I/O to expose 7 semantic tools for AI coding agents.
// Stage-0 safe: zero generics, no `Class*` pointer arrays, explicit `: String` locals,
// strict `unsafe` blocks around pointer operations.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { readFileToStringView, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { STDIN_DESCRIPTOR, closeDescriptor, readDescriptor } from "@modelscript/std/sys/pal";
import {
  FileKind,
  openDirectory,
  pathKind,
  readDirectoryRaw,
  unlinkPath,
} from "@modelscript/std/sys/pal/wasi-fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  CONTRACT_DECREASES,
  CONTRACT_ENSURE,
  CONTRACT_IMPLEMENTS,
  CONTRACT_INVARIANT,
  CONTRACT_REQUIRE,
  NodeKind,
  astPoolInit,
} from "../ir/ast";
import {
  FunctionInfo,
  GlobalInfo,
  NewtypeInfo,
  StructInfo,
} from "../ir/types";
import { TextEdit } from "../parse/cst";
import { aotGlrLastArena, ensureAotTablesLoaded, parseWithAot } from "../parse/driver";
import {
  TK_ANDAND,
  TK_BANG,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { setLowerFileId } from "../syntax/helpers";
import { lowerGlrCstToAst } from "../syntax/lower";
import { setAccumulateErrors, setCheckerExitOnError } from "../check/diag";
import {
  DIAG_FORMAT_JSON,
  diagRegisterFile,
  diagRegisterFileSource,
  diagSetFormat,
} from "../diag";
import { ensureDirRecursive } from "../module/query-driver";
import { LintFix, LintFixList, applyLintFixes, collectLintFixesForSource } from "../passes/lint-fix";
import {
  LspDoc,
  lspActiveCheckCtx,
  lspActiveProg,
  lspActiveSymbols,
  lspAnalyzeDoc,
  lspBuildFnSignature,
  lspBuildStructSignature,
  lspDecodeJsonString,
  lspDocExtractWordAt,
  lspFindEnclosingFn,
  lspFindLocalOrParam,
  lspFindObjectField,
  lspFindSymbolAcrossWorkspace,
  lspFsPathToUri,
  lspPathDirname,
  lspReadBool,
  lspReadI32,
  lspReadRawValue,
  lspSetWorkspaceRoot,
  lspUpsertDocFull,
  lspWriteJsonString,
  lspWriteRangeJson,
  lspWriteTypeName,
  lspWriteTypeNodeText,
} from "../lsp/workspace";
import {
  lspHandleImplementation,
  lspHandleReferences,
  lspHandleRename,
  lspIsValidIdentifier,
} from "../lsp/providers";

@external("env", "ms_posix_spawn_io")
@alloc(NoRetain)
declare function msPosixSpawnIo(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argc: i32,
  cwdPtr: usize,
  cwdLen: i32,
  outPtr: usize,
  outLen: i32,
  errPtr: usize,
  errLen: i32
): i32;

@external("env", "ms_posix_waitpid")
@alloc(NoRetain)
declare function msPosixWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_self_exe")
@alloc(NoRetain)
declare function msPosixSelfExe(outPtr: usize, outCap: i32): i32;

const NEG_EINTR: i32 = -27;
const MCP_MAX_STDLIB_MATCHES: i32 = 50;
const MCP_MAX_ARGS: i32 = 16;

let gMcpTmpSeq: i32 = 0;

// ---------------------------------------------------------------------------
// String / byte helpers (Stage-0 safe)
// ---------------------------------------------------------------------------

function mcpCloneStr(s: String): String {
  if (!s.isValid() || s.len <= 0) return String.new(0, 0);
  unsafe {
    let buf = alloc((s.len + 1) as usize) as u8*;
    copyBytes(buf as usize, s.data as usize, s.len as isize);
    buf[s.len] = 0u8;
    return String.fromBytes(buf, s.len);
  }
}

function mcpTrimStr(s: String): String {
  if (!s.isValid() || s.len <= 0) return String.new(0, 0);
  let l: isize = 0;
  let r: isize = s.len;
  while (l < r) {
    let c = 0;
    unsafe { c = s.data[l] as i32; }
    if (c == 32 || c == 9 || c == 10 || c == 13) l += 1;
    else break;
  }
  while (r > l) {
    let c = 0;
    unsafe { c = s.data[r - 1] as i32; }
    if (c == 32 || c == 9 || c == 10 || c == 13) r -= 1;
    else break;
  }
  return s.slice(l, r);
}

function mcpContainsAsciiCI(hay: String, needle: String): bool {
  if (!needle.isValid() || needle.len <= 0) return true;
  if (!hay.isValid() || hay.len < needle.len) return false;
  let maxStart = hay.len - needle.len;
  let s: isize = 0;
  while (s <= maxStart) {
    let ok = true;
    let k: isize = 0;
    while (k < needle.len) {
      unsafe {
        let a = hay.data[s + k] as i32;
        let b = needle.data[k] as i32;
        if (a >= 65 && a <= 90) a += 32;
        if (b >= 65 && b <= 90) b += 32;
        if (a != b) {
          ok = false;
          break;
        }
      }
      k += 1;
    }
    if (ok) return true;
    s += 1;
  }
  return false;
}

function mcpPathJoin(dir: String, name: String): String {
  let b = new ByteBuffer(dir.len + name.len + 4);
  if (dir.len > 0) {
    b.writeView(dir);
    let last = 0;
    unsafe { last = dir.data[dir.len - 1] as i32; }
    if (last != 47) b.writeByte(47);
  }
  b.writeView(name);
  return mcpCloneStr(b.toView());
}

function mcpResolveSelfExe(): String {
  let buf = alloc(4096);
  unsafe {
    let n = msPosixSelfExe(buf, 4095);
    if (n <= 0) return String.new(0, 0);
    (buf as u8*)[n] = 0u8;
    return String.new(buf, n as isize);
  }
}

function mcpPushArg(argvBuf: u32*, argc: i32, s: String): i32 {
  if (argc >= MCP_MAX_ARGS) return argc;
  unsafe {
    argvBuf[argc * 2] = (s.data as usize) as u32;
    argvBuf[argc * 2 + 1] = s.len as u32;
  }
  return argc + 1;
}

function mcpWaitPid(pid: i32): i32 {
  if (pid < 0) return -1;
  unsafe {
    let statusSlot = alloc(4) as i32*;
    statusSlot[0] = 0;
    while (true) {
      let r = msPosixWaitpid(pid, statusSlot as usize);
      if (r == -4) continue;
      if (r < 0) return -1;
      break;
    }
    return statusSlot[0];
  }
}

function mcpNextTmpPath(prefix: String, suffix: String): String {
  gMcpTmpSeq += 1;
  let b = new ByteBuffer(64);
  b.writeString(".msc-cache/mcp/" as u8*);
  b.writeView(prefix);
  b.writeByte(95); // '_'
  b.writeDecimalI32(gMcpTmpSeq);
  b.writeView(suffix);
  return mcpCloneStr(b.toView());
}

function mcpUnlinkQuiet(path: String): void {
  if (!path.isValid() || path.len <= 0) return;
  let _ = unlinkPath(path.data as usize, path.len as usize);
}

class SpawnCapture {
  available: bool;
  exitCode: i32;
  stdout: String;
  stderr: String;

  constructor(available: bool, exitCode: i32, stdout: String, stderr: String) {
    this.available = available;
    this.exitCode = exitCode;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

function mcpSpawnSelfCapture(
  arg1: String,
  arg2: String,
  arg3: String,
  arg4: String,
  argCount: i32
): SpawnCapture {
  let selfExe = mcpResolveSelfExe();
  if (!selfExe.isValid() || selfExe.len <= 0) {
    return new SpawnCapture(false, -1, String.new(0, 0), String.new(0, 0));
  }
  let cacheDir: String = ".msc-cache/mcp";
  if (!ensureDirRecursive(cacheDir)) {
    let errMsg: String = "failed to create .msc-cache/mcp directory";
    return new SpawnCapture(true, -1, String.new(0, 0), errMsg);
  }
  let outPath = mcpNextTmpPath("cap", ".out");
  let errPath = mcpNextTmpPath("cap", ".err");

  let rc = -1;
  unsafe {
    let argv = alloc(((MCP_MAX_ARGS * 8) as usize)) as u32*;
    let n = 0;
    n = mcpPushArg(argv, n, selfExe);
    if (argCount >= 1) n = mcpPushArg(argv, n, arg1);
    if (argCount >= 2) n = mcpPushArg(argv, n, arg2);
    if (argCount >= 3) n = mcpPushArg(argv, n, arg3);
    if (argCount >= 4) n = mcpPushArg(argv, n, arg4);

    let pid = msPosixSpawnIo(
      selfExe.data as usize,
      selfExe.len as i32,
      argv as usize,
      n,
      0,
      0,
      outPath.data as usize,
      outPath.len as i32,
      errPath.data as usize,
      errPath.len as i32
    );
    rc = mcpWaitPid(pid);
  }

  let outRaw = readFileToStringView(outPath);
  let errRaw = readFileToStringView(errPath);
  mcpUnlinkQuiet(outPath);
  mcpUnlinkQuiet(errPath);

  let outStr: String = String.new(0, 0);
  if (outRaw.isValid() && outRaw.len > 0) outStr = outRaw;
  let errStr: String = String.new(0, 0);
  if (errRaw.isValid() && errRaw.len > 0) errStr = errRaw;
  return new SpawnCapture(true, rc, outStr, errStr);
}

// ---------------------------------------------------------------------------
// Stdio JSON-RPC 2.0 Reader/Writer (newline-delimited + Content-Length)
// ---------------------------------------------------------------------------

class McpReader {
  bufPtr: usize;
  bufCap: i32;
  bufStart: i32;
  bufEnd: i32;
  eof: bool;
  lastContentLengthFramed: bool;

  constructor(cap: i32) {
    let c = cap if cap > 4096 else 16384;
    this.bufPtr = alloc(c as usize);
    this.bufCap = c;
    this.bufStart = 0;
    this.bufEnd = 0;
    this.eof = false;
    this.lastContentLengthFramed = false;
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

  private startsWithHeaderPrefix(pos: i32): bool {
    let prefix: String = "content-length:";
    if (this.bufEnd - pos < prefix.len as i32) return false;
    unsafe {
      let b = this.bufPtr as u8*;
      let k: isize = 0;
      while (k < prefix.len) {
        let ch = b[pos + (k as i32)] as i32;
        if (ch >= 65 && ch <= 90) ch += 32;
        if (ch != (prefix.data[k] as i32)) return false;
        k += 1;
      }
    }
    return true;
  }

  private findHeaderEnd(startPos: i32): i32 {
    unsafe {
      let b = this.bufPtr as u8*;
      let p = startPos;
      while (p + 3 < this.bufEnd) {
        if (b[p] == 13u8 && b[p + 1] == 10u8 && b[p + 2] == 13u8 && b[p + 3] == 10u8) {
          return p;
        }
        p += 1;
      }
    }
    return -1;
  }

  private parseContentLength(hdrStart: i32, hdrEnd: i32): i32 {
    unsafe {
      let b = this.bufPtr as u8*;
      let prefix: String = "content-length:";
      let p = hdrStart;
      while (p < hdrEnd) {
        let lineEnd = p;
        while (lineEnd < hdrEnd && b[lineEnd] != 10u8) lineEnd += 1;
        let trimEnd = lineEnd;
        if (trimEnd > p && b[trimEnd - 1] == 13u8) trimEnd -= 1;
        if (trimEnd - p >= prefix.len as i32) {
          let matched = true;
          let k: isize = 0;
          while (k < prefix.len) {
            let ch = b[p + (k as i32)] as i32;
            if (ch >= 65 && ch <= 90) ch += 32;
            if (ch != (prefix.data[k] as i32)) {
              matched = false;
              break;
            }
            k += 1;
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
      }
    }
    return -1;
  }

  readMessage(): String {
    while (true) {
      // Skip leading blank whitespace/newlines between messages.
      unsafe {
        let b = this.bufPtr as u8*;
        while (this.bufStart < this.bufEnd) {
          let ch = b[this.bufStart] as i32;
          if (ch == 32 || ch == 9 || ch == 10 || ch == 13) {
            this.bufStart += 1;
          } else {
            break;
          }
        }
      }

      if (this.bufStart < this.bufEnd) {
        let firstByte = 0;
        unsafe { firstByte = (this.bufPtr as u8*)[this.bufStart] as i32; }

        // Tolerate LSP-style Content-Length framing if client sends it.
        if (firstByte == 67 || firstByte == 99) { // 'C' or 'c'
          let avail = this.bufEnd - this.bufStart;
          if (avail < 15 && !this.eof) {
            let _ = this.fillMore();
            continue;
          }
          if (this.startsWithHeaderPrefix(this.bufStart)) {
            let hdrEnd = this.findHeaderEnd(this.bufStart);
            if (hdrEnd < 0) {
              if (this.fillMore() <= 0) return String.new(0, 0);
              continue;
            }
            let contentLen = this.parseContentLength(this.bufStart, hdrEnd);
            this.bufStart = hdrEnd + 4;
            if (contentLen < 0) return String.new(0, 0);
            this.lastContentLengthFramed = true;
            unsafe {
              let bodyPtr = alloc((contentLen + 1) as usize) as u8*;
              let got: i32 = 0;
              let takeAvail = this.bufEnd - this.bufStart;
              if (takeAvail > 0) {
                let take = takeAvail if takeAvail < contentLen else contentLen;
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
              return String.fromBytes(bodyPtr, contentLen as isize);
            }
          }
        }

        // Default MCP 2024-11-05 stdio transport: newline-delimited JSON-RPC.
        let nlPos = -1;
        unsafe {
          let b = this.bufPtr as u8*;
          let p = this.bufStart;
          while (p < this.bufEnd) {
            if (b[p] == 10u8) {
              nlPos = p;
              break;
            }
            p += 1;
          }
        }
        if (nlPos >= 0) {
          this.lastContentLengthFramed = false;
          let lineEnd = nlPos;
          unsafe {
            if (lineEnd > this.bufStart && (this.bufPtr as u8*)[lineEnd - 1] == 13u8) {
              lineEnd -= 1;
            }
          }
          let lineLen = lineEnd - this.bufStart;
          unsafe {
            let linePtr = alloc((lineLen + 1) as usize) as u8*;
            if (lineLen > 0) {
              copyBytes(linePtr as usize, this.bufPtr + (this.bufStart as usize), lineLen as isize);
            }
            linePtr[lineLen] = 0u8;
            this.bufStart = nlPos + 1;
            if (lineLen > 0) return String.fromBytes(linePtr, lineLen as isize);
          }
          continue;
        }
        if (this.eof) {
          this.lastContentLengthFramed = false;
          let remEnd = this.bufEnd;
          unsafe {
            if (remEnd > this.bufStart && (this.bufPtr as u8*)[remEnd - 1] == 13u8) {
              remEnd -= 1;
            }
          }
          let remLen = remEnd - this.bufStart;
          if (remLen <= 0) return String.new(0, 0);
          unsafe {
            let linePtr = alloc((remLen + 1) as usize) as u8*;
            copyBytes(linePtr as usize, this.bufPtr + (this.bufStart as usize), remLen as isize);
            linePtr[remLen] = 0u8;
            this.bufStart = this.bufEnd;
            return String.fromBytes(linePtr, remLen as isize);
          }
        }
      }

      if (this.fillMore() <= 0) {
        if (this.bufStart < this.bufEnd) continue;
        return String.new(0, 0);
      }
    }
    return String.new(0, 0);
  }
}

function sendMcpFrame(body: ByteBuffer, useContentLength: bool): void {
  if (useContentLength) {
    let hdr = new ByteBuffer(64);
    hdr.writeString("Content-Length: " as u8*);
    hdr.writeDecimalI32(body.len as i32);
    hdr.writeString("\r\n\r\n" as u8*);
    print(hdr.data as usize, hdr.len as usize);
    print(body.data as usize, body.len as usize);
  } else {
    body.writeByte(10); // '\n'
    print(body.data as usize, body.len as usize);
  }
}

function sendMcpResult(rawId: String, resultJson: String, useContentLength: bool): void {
  let b = new ByteBuffer(resultJson.len + 64);
  b.writeString("{\"jsonrpc\":\"2.0\",\"id\":" as u8*);
  b.writeView(rawId);
  b.writeString(",\"result\":" as u8*);
  b.writeView(resultJson);
  b.writeByte(125); // '}'
  sendMcpFrame(b, useContentLength);
}

function sendMcpError(rawId: String, code: i32, msg: String, useContentLength: bool): void {
  let b = new ByteBuffer(msg.len + 96);
  b.writeString("{\"jsonrpc\":\"2.0\",\"id\":" as u8*);
  b.writeView(rawId);
  b.writeString(",\"error\":{\"code\":" as u8*);
  b.writeDecimalI32(code);
  b.writeString(",\"message\":" as u8*);
  lspWriteJsonString(b, msg);
  b.writeString("}}" as u8*);
  sendMcpFrame(b, useContentLength);
}

function sendMcpToolText(rawId: String, textPayload: String, isError: bool, useContentLength: bool): void {
  let b = new ByteBuffer(textPayload.len + 96);
  b.writeString("{\"content\":[{\"type\":\"text\",\"text\":" as u8*);
  lspWriteJsonString(b, textPayload);
  b.writeString("}],\"isError\":" as u8*);
  if (isError) b.writeString("true" as u8*);
  else b.writeString("false" as u8*);
  b.writeByte(125); // '}'
  sendMcpResult(rawId, b.toView(), useContentLength);
}

function mcpMakeErrorJson(errMsg: String): String {
  let b = new ByteBuffer(errMsg.len + 32);
  b.writeString("{\"error\":" as u8*);
  lspWriteJsonString(b, errMsg);
  b.writeByte(125);
  return b.toView();
}

// ---------------------------------------------------------------------------
// JSON argument extraction helpers
// ---------------------------------------------------------------------------

function mcpGetStringArg(msg: String, argsPos: isize, limit: isize, key: String, endBuf: i32*): String {
  if (argsPos < 0) return String.new(0, 0);
  let pos = lspFindObjectField(msg, argsPos, limit, key);
  if (pos < 0) return String.new(0, 0);
  return lspDecodeJsonString(msg, pos, limit, endBuf);
}

function mcpGetI32Arg(msg: String, argsPos: isize, limit: isize, key: String, defVal: i32): i32 {
  if (argsPos < 0) return defVal;
  let pos = lspFindObjectField(msg, argsPos, limit, key);
  if (pos < 0) return defVal;
  return lspReadI32(msg, pos, limit);
}

function mcpGetBoolArg(msg: String, argsPos: isize, limit: isize, key: String, defVal: bool): bool {
  if (argsPos < 0) return defVal;
  let pos = lspFindObjectField(msg, argsPos, limit, key);
  if (pos < 0) return defVal;
  return lspReadBool(msg, pos, limit, defVal);
}

// ---------------------------------------------------------------------------
// Shared document loader for LSP-backed MCP tools
// ---------------------------------------------------------------------------

function mcpLoadAndAnalyzeDoc(filePath: String): LspDoc? {
  let src = readFileToStringView(filePath);
  if (!src.isValid() || src.len < 0) return null;
  let dir = lspPathDirname(filePath);
  if (dir.len > 0) {
    lspSetWorkspaceRoot(lspFsPathToUri(dir));
  }
  let uri = lspFsPathToUri(filePath);
  let doc = lspUpsertDocFull(uri, src, 1);
  let noEdit = TextEdit { startByte: -1, oldEndByte: -1, newEndByte: -1 };
  lspAnalyzeDoc(doc, 0, 0, noEdit);
  return doc;
}

// ---------------------------------------------------------------------------
// Tool 1: ms_check ({ path })
// ---------------------------------------------------------------------------

function handleToolCheck(rawId: String, path: String, useContentLength: bool): void {
  if (!path.isValid() || path.len <= 0) {
    let eMsg: String = "missing required parameter 'path'";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let argCheck: String = "check";
  let argFmt: String = "--diag-format=json";
  let empty: String = "";
  let cap = mcpSpawnSelfCapture(argCheck, argFmt, path, empty, 3);
  if (!cap.available) {
    let eMsg: String = "ms_posix_self_exe unavailable on this host";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }

  let outTrim = mcpTrimStr(cap.stdout);
  let errTrim = mcpTrimStr(cap.stderr);
  let diagJson: String = "[]";
  if (outTrim.len > 0) {
    let c0 = 0;
    unsafe { c0 = outTrim.data[0] as i32; }
    if (c0 == 91) diagJson = outTrim; // '['
  } else if (errTrim.len > 0) {
    let c0 = 0;
    unsafe { c0 = errTrim.data[0] as i32; }
    if (c0 == 91) diagJson = errTrim;
  }

  let b = new ByteBuffer(diagJson.len + errTrim.len + path.len + 128);
  b.writeString("{\"path\":" as u8*);
  lspWriteJsonString(b, path);
  b.writeString(",\"exitCode\":" as u8*);
  b.writeDecimalI32(cap.exitCode);
  b.writeString(",\"ok\":" as u8*);
  if (cap.exitCode == 0) b.writeString("true" as u8*);
  else b.writeString("false" as u8*);
  b.writeString(",\"diagnostics\":" as u8*);
  b.writeView(diagJson);
  if (errTrim.len > 0) {
    b.writeString(",\"rawStderr\":" as u8*);
    lspWriteJsonString(b, errTrim);
  }
  b.writeByte(125);
  sendMcpToolText(rawId, b.toView(), false, useContentLength);
}

// ---------------------------------------------------------------------------
// Tool 2: ms_outline ({ path }) — compact body-stripped API skeleton
// ---------------------------------------------------------------------------

function outlineOpSymbol(op: i32): String {
  if (op == TK_PLUS) return "+";
  if (op == TK_MINUS) return "-";
  if (op == TK_STAR) return "*";
  if (op == TK_SLASH) return "/";
  if (op == TK_PERCENT) return "%";
  if (op == TK_EQEQ) return "==";
  if (op == TK_NEQ) return "!=";
  if (op == TK_LT) return "<";
  if (op == TK_LTE) return "<=";
  if (op == TK_GT) return ">";
  if (op == TK_GTE) return ">=";
  if (op == TK_ANDAND) return "&&";
  if (op == TK_OROR) return "||";
  return "?";
}

function writeOutlineExpr(b: ByteBuffer, e: AstNode?, depth: i32): void {
  if (e == null || depth > 20) return;
  let k = e.kind;
  if (k == NodeKind.Ident) {
    b.writeView(e.nameView());
  } else if (k == NodeKind.Int) {
    b.writeDecimalI32(e.intVal);
  } else if (k == NodeKind.Float) {
    b.writeDecimalI32(e.getFloatVal() as i32);
    b.writeString(".0" as u8*);
  } else if (k == NodeKind.Bool) {
    if (e.intVal != 0) b.writeString("true" as u8*);
    else b.writeString("false" as u8*);
  } else if (k == NodeKind.Str) {
    b.writeByte(34);
    b.writeView(e.nameView());
    b.writeByte(34);
  } else if (k == NodeKind.Null) {
    b.writeString("null" as u8*);
  } else if (k == NodeKind.Member) {
    writeOutlineExpr(b, e.left, depth + 1);
    b.writeByte(46);
    b.writeView(e.nameView());
  } else if (k == NodeKind.Index) {
    writeOutlineExpr(b, e.left, depth + 1);
    b.writeByte(91);
    writeOutlineExpr(b, e.right, depth + 1);
    b.writeByte(93);
  } else if (k == NodeKind.Unary) {
    if (e.op == TK_BANG) b.writeByte(33);
    else if (e.op == TK_MINUS) b.writeByte(45);
    writeOutlineExpr(b, e.left, depth + 1);
  } else if (k == NodeKind.Binary) {
    writeOutlineExpr(b, e.left, depth + 1);
    b.writeByte(32);
    b.writeView(outlineOpSymbol(e.op));
    b.writeByte(32);
    writeOutlineExpr(b, e.right, depth + 1);
  } else if (k == NodeKind.Call) {
    writeOutlineExpr(b, e.left, depth + 1);
    b.writeByte(40);
    let arg = e.firstChild;
    let first = true;
    while (arg != null) {
      if (!first) b.writeString(", " as u8*);
      writeOutlineExpr(b, arg, depth + 1);
      first = false;
      arg = arg.next;
    }
    b.writeByte(41);
  } else if (k == NodeKind.Block) {
    let st = e.firstChild;
    let first = true;
    while (st != null) {
      if (!first) b.writeString("; " as u8*);
      if (st.kind == NodeKind.ExprStmt && st.left != null) {
        writeOutlineExpr(b, st.left, depth + 1);
      } else {
        writeOutlineExpr(b, st, depth + 1);
      }
      first = false;
      st = st.next;
    }
  } else if (k == NodeKind.ExprStmt) {
    writeOutlineExpr(b, e.left, depth + 1);
  }
}

function outlineContractLabel(op: i32): String {
  if (op == CONTRACT_REQUIRE) return "require";
  if (op == CONTRACT_ENSURE) return "ensure";
  if (op == CONTRACT_INVARIANT) return "invariant";
  if (op == CONTRACT_DECREASES) return "decreases";
  if (op == CONTRACT_IMPLEMENTS) return "implements";
  return "contract";
}

function writeOutlineUnitAnns(b: ByteBuffer, annHead: AstNode?, indent: String): void {
  let cur = annHead;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.nameView().equals("unit")) {
      let uv = cur.extView();
      if (uv.len > 0) {
        b.writeView(indent);
        b.writeString("@unit(\"" as u8*);
        b.writeView(uv);
        b.writeString("\")\n" as u8*);
      }
    }
    cur = cur.next;
  }
}

function writeOutlineContracts(b: ByteBuffer, first: AstNode?, indent: String): void {
  let cur = first;
  while (cur != null) {
    if (cur.kind == NodeKind.Contract) {
      b.writeView(indent);
      b.writeView(outlineContractLabel(cur.op));
      b.writeByte(32);
      if (cur.left != null) {
        writeOutlineExpr(b, cur.left, 0);
      }
      b.writeByte(10);
    }
    cur = cur.next;
  }
}

function writeOutlineTypeNode(b: ByteBuffer, tn: AstNode?): void {
  if (tn == null) {
    b.writeString("unknown" as u8*);
    return;
  }
  if (tn.namePtr != 0 && tn.nameLen > 0) {
    unsafe { b.writeBytes(tn.namePtr as u8*, tn.nameLen as isize); }
  } else {
    b.writeString("unknown" as u8*);
  }
}

function writeOutlineFn(b: ByteBuffer, fnNode: AstNode, indent: String): void {
  let noIndent: String = "";
  let childIndent: String = "  ";
  if (indent.len > 0) childIndent = "    ";
  writeOutlineUnitAnns(b, fnNode.typeNode, indent);
  b.writeView(indent);
  if (fnNode.isExport()) b.writeString("export " as u8*);
  if (fnNode.isAsync()) b.writeString("async " as u8*);
  if (indent.len == 0) b.writeString("function " as u8*);
  b.writeView(fnNode.nameView());
  b.writeByte(40);
  let p = fnNode.firstChild;
  let pi = 0;
  while (p != null) {
    if (p.kind == NodeKind.Param) {
      if (pi > 0) b.writeString(", " as u8*);
      b.writeView(p.nameView());
      b.writeString(": " as u8*);
      writeOutlineTypeNode(b, p.typeNode);
      pi += 1;
    }
    p = p.next;
  }
  b.writeString("): " as u8*);
  if (fnNode.extra != null) writeOutlineTypeNode(b, fnNode.extra);
  else b.writeString("void" as u8*);
  if (fnNode.throwsType != null) {
    b.writeString(" throws " as u8*);
    writeOutlineTypeNode(b, fnNode.throwsType);
  }
  b.writeString(";\n" as u8*);
  let _ = noIndent;
  writeOutlineContracts(b, fnNode.typeNode, childIndent);
  let body = fnNode.right;
  if (body != null && body.kind == NodeKind.Block) {
    writeOutlineContracts(b, body.firstChild, childIndent);
  }
}

function writeOutlineStructOrClass(b: ByteBuffer, node: AstNode): void {
  let noIndent: String = "";
  let indent2: String = "  ";
  writeOutlineUnitAnns(b, node.extra, noIndent);
  if (node.isExport()) b.writeString("export " as u8*);
  if (node.kind == NodeKind.Class) b.writeString("class " as u8*);
  else b.writeString("struct " as u8*);
  b.writeView(node.nameView());
  b.writeString(" {\n" as u8*);
  writeOutlineContracts(b, node.firstChild, indent2);

  let mem = node.firstChild;
  while (mem != null) {
    if (mem.kind == NodeKind.Field) {
      let fAnn = mem.extra;
      while (fAnn != null) {
        if (fAnn.kind == NodeKind.Annotation && fAnn.nameView().equals("unit") && fAnn.extLen > 0) {
          b.writeString("  @unit(\"" as u8*);
          b.writeView(fAnn.extView());
          b.writeString("\")\n" as u8*);
        }
        fAnn = fAnn.next;
      }
      b.writeString("  " as u8*);
      b.writeView(mem.nameView());
      b.writeString(": " as u8*);
      writeOutlineTypeNode(b, mem.typeNode);
      b.writeString(";\n" as u8*);
    } else if (mem.kind == NodeKind.Fn) {
      writeOutlineFn(b, mem, indent2);
    }
    mem = mem.next;
  }
  b.writeString("}\n" as u8*);
}

function writeOutlineEnum(b: ByteBuffer, node: AstNode): void {
  if (node.isExport()) b.writeString("export " as u8*);
  b.writeString("enum " as u8*);
  b.writeView(node.nameView());
  b.writeString(" { " as u8*);
  let v = node.firstChild;
  let first = true;
  while (v != null) {
    if (!first) b.writeString(", " as u8*);
    b.writeView(v.nameView());
    first = false;
    v = v.next;
  }
  b.writeString(" }\n" as u8*);
}

function writeOutlineNewtype(b: ByteBuffer, node: AstNode): void {
  if (node.extLen > 0) {
    b.writeString("@unit(\"" as u8*);
    b.writeView(node.extView());
    b.writeString("\")\n" as u8*);
  }
  if (node.isExport()) b.writeString("export " as u8*);
  if (node.intVal == 1) b.writeString("type " as u8*);
  else b.writeString("newtype " as u8*);
  b.writeView(node.nameView());
  b.writeString(" = " as u8*);
  writeOutlineTypeNode(b, node.typeNode);
  b.writeString(";\n" as u8*);
}

function writeOutlineGlobal(b: ByteBuffer, node: AstNode): void {
  let noIndent: String = "";
  writeOutlineUnitAnns(b, node.extra, noIndent);
  if (node.isExport()) b.writeString("export " as u8*);
  b.writeString("const " as u8*);
  b.writeView(node.nameView());
  b.writeString(": " as u8*);
  writeOutlineTypeNode(b, node.typeNode);
  b.writeString(";\n" as u8*);
}

function writeOutlineTrait(b: ByteBuffer, node: AstNode): void {
  let indent2: String = "  ";
  if (node.isExport()) b.writeString("export " as u8*);
  b.writeString("trait " as u8*);
  b.writeView(node.nameView());
  b.writeString(" {\n" as u8*);
  let mem = node.firstChild;
  while (mem != null) {
    if (mem.kind == NodeKind.Fn) {
      writeOutlineFn(b, mem, indent2);
    }
    mem = mem.next;
  }
  b.writeString("}\n" as u8*);
}

function isOutlineDecl(kind: i32): bool {
  return (
    kind == NodeKind.Fn ||
    kind == NodeKind.Struct ||
    kind == NodeKind.Class ||
    kind == NodeKind.Enum ||
    kind == NodeKind.Newtype ||
    kind == NodeKind.GlobalLet ||
    kind == NodeKind.Trait
  );
}

function handleToolOutline(rawId: String, path: String, useContentLength: bool): void {
  if (!path.isValid() || path.len <= 0) {
    let eMsg: String = "missing required parameter 'path'";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let src = readFileToStringView(path);
  if (!src.isValid() || src.len < 0) {
    let eMsg: String = "failed to read file for outline";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  if (!ensureAotTablesLoaded()) {
    let eMsg: String = "failed to load grammar tables";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let fid = diagRegisterFile(path);
  diagRegisterFileSource(fid, src.data as usize, src.len as i32);
  let rootId = parseWithAot(src);
  if (rootId < 0) {
    let eMsg: String = "failed to parse file for outline";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  setLowerFileId(fid);
  let prog = lowerGlrCstToAst(aotGlrLastArena(), rootId, src.data as usize);

  let exportCount = 0;
  let scan = prog.firstChild;
  while (scan != null) {
    if (isOutlineDecl(scan.kind) && scan.isExport()) exportCount += 1;
    scan = scan.next;
  }
  let includeAll = exportCount == 0;

  let skel = new ByteBuffer(1024);
  let noIndent: String = "";
  let emitted = 0;
  let decl = prog.firstChild;
  while (decl != null) {
    if (isOutlineDecl(decl.kind) && (includeAll || decl.isExport())) {
      if (decl.kind == NodeKind.Fn) writeOutlineFn(skel, decl, noIndent);
      else if (decl.kind == NodeKind.Struct || decl.kind == NodeKind.Class) writeOutlineStructOrClass(skel, decl);
      else if (decl.kind == NodeKind.Enum) writeOutlineEnum(skel, decl);
      else if (decl.kind == NodeKind.Newtype) writeOutlineNewtype(skel, decl);
      else if (decl.kind == NodeKind.GlobalLet) writeOutlineGlobal(skel, decl);
      else if (decl.kind == NodeKind.Trait) writeOutlineTrait(skel, decl);
      emitted += 1;
    }
    decl = decl.next;
  }

  let skelView = skel.toView();
  let res = new ByteBuffer(skelView.len + path.len + 128);
  res.writeString("{\"path\":" as u8*);
  lspWriteJsonString(res, path);
  res.writeString(",\"exportedOnly\":" as u8*);
  if (!includeAll) res.writeString("true" as u8*);
  else res.writeString("false" as u8*);
  res.writeString(",\"declarations\":" as u8*);
  res.writeDecimalI32(emitted);
  res.writeString(",\"skeleton\":" as u8*);
  lspWriteJsonString(res, skelView);
  res.writeByte(125);
  sendMcpToolText(rawId, res.toView(), false, useContentLength);
}

// ---------------------------------------------------------------------------
// Tool 3: ms_search_stdlib ({ query }) — pure WASI directory/file scan
// ---------------------------------------------------------------------------

function resolveStdlibSrcRoot(): String {
  let c1: String = "packages/std/src";
  if (pathKind(c1.data as usize, c1.len as usize) == (FileKind.Directory as i32)) return c1;
  let c2: String = "native/packages/std/src";
  if (pathKind(c2.data as usize, c2.len as usize) == (FileKind.Directory as i32)) return c2;
  let c3: String = "../packages/std/src";
  if (pathKind(c3.data as usize, c3.len as usize) == (FileKind.Directory as i32)) return c3;
  let c4: String = "../../packages/std/src";
  if (pathKind(c4.data as usize, c4.len as usize) == (FileKind.Directory as i32)) return c4;
  return String.new(0, 0);
}

function mcpStdNamespaceFromPath(root: String, filePath: String): String {
  let start: isize = 0;
  if (filePath.len > root.len && filePath.startsWith(root)) {
    start = root.len;
    unsafe {
      if (start < filePath.len && (filePath.data[start] as i32) == 47) start += 1;
    }
  }
  let end = filePath.len;
  let ext: String = ".ms";
  if (end - start >= 3 && filePath.endsWith(ext)) {
    end -= 3;
  }
  let rel = filePath.slice(start, end);
  let idxSuffix: String = "/index";
  if (rel.len >= 6 && rel.endsWith(idxSuffix)) {
    rel = rel.slice(0, rel.len - 6);
  }
  let b = new ByteBuffer(rel.len + 24);
  b.writeString("@modelscript/std/" as u8*);
  b.writeView(rel);
  return mcpCloneStr(b.toView());
}

function mcpIsExportDeclLine(trimmed: String): bool {
  return (
    trimmed.startsWith("export function ") ||
    trimmed.startsWith("export async function ") ||
    trimmed.startsWith("export class ") ||
    trimmed.startsWith("export struct ") ||
    trimmed.startsWith("export enum ") ||
    trimmed.startsWith("export trait ") ||
    trimmed.startsWith("export interface ") ||
    trimmed.startsWith("export newtype ") ||
    trimmed.startsWith("export type ") ||
    trimmed.startsWith("export const ") ||
    trimmed.startsWith("export declare function ")
  );
}

function mcpWriteStdMatch(
  out: ByteBuffer,
  countPtr: i32*,
  ns: String,
  filePath: String,
  lineNum: i32,
  sig: String
): void {
  unsafe {
    if (countPtr[0] > 0) out.writeByte(44); // ','
    countPtr[0] = countPtr[0] + 1;
  }
  out.writeString("{\"namespace\":" as u8*);
  lspWriteJsonString(out, ns);
  out.writeString(",\"file\":" as u8*);
  lspWriteJsonString(out, filePath);
  out.writeString(",\"line\":" as u8*);
  out.writeDecimalI32(lineNum);
  out.writeString(",\"signature\":" as u8*);
  lspWriteJsonString(out, sig);
  out.writeByte(125);
}

function mcpScanStdFile(
  root: String,
  filePath: String,
  query: String,
  out: ByteBuffer,
  countPtr: i32*,
  truncPtr: i32*
): void {
  unsafe {
    if (countPtr[0] >= MCP_MAX_STDLIB_MATCHES) {
      truncPtr[0] = 1;
      return;
    }
  }
  let ns = mcpStdNamespaceFromPath(root, filePath);
  let nsMatches = mcpContainsAsciiCI(ns, query);

  let src = readFileToStringView(filePath);
  if (!src.isValid() || src.len <= 0) {
    if (nsMatches) {
      let nsKind: String = "namespace";
      mcpWriteStdMatch(out, countPtr, ns, filePath, 1, nsKind);
    }
    return;
  }

  let matchedAnyInFile = false;
  let lineNum = 1;
  let lineStart: isize = 0;
  let n = src.len;
  let i: isize = 0;
  while (i <= n) {
    let isEnd = i == n;
    if (!isEnd) {
      unsafe { isEnd = (src.data[i] as i32) == 10; }
    }
    if (isEnd) {
      let lineView = mcpTrimStr(src.slice(lineStart, i));
      if (mcpIsExportDeclLine(lineView)) {
        if (nsMatches || mcpContainsAsciiCI(lineView, query)) {
          unsafe {
            if (countPtr[0] >= MCP_MAX_STDLIB_MATCHES) {
              truncPtr[0] = 1;
              return;
            }
          }
          // Trim trailing '{' body opener for cleaner signature line.
          let sigEnd = lineView.len;
          unsafe {
            if (sigEnd > 0 && (lineView.data[sigEnd - 1] as i32) == 123) sigEnd -= 1;
          }
          let cleanSig = mcpTrimStr(lineView.slice(0, sigEnd));
          mcpWriteStdMatch(out, countPtr, ns, filePath, lineNum, cleanSig);
          matchedAnyInFile = true;
          if (query.len <= 0) return;
        }
      }
      lineStart = i + 1;
      lineNum += 1;
    }
    i += 1;
  }

  if (!matchedAnyInFile && nsMatches) {
    unsafe {
      if (countPtr[0] >= MCP_MAX_STDLIB_MATCHES) {
        truncPtr[0] = 1;
        return;
      }
    }
    let nsKind: String = "namespace";
    mcpWriteStdMatch(out, countPtr, ns, filePath, 1, nsKind);
  }
}

function mcpScanStdDir(
  root: String,
  dirPath: String,
  query: String,
  depth: i32,
  out: ByteBuffer,
  countPtr: i32*,
  truncPtr: i32*
): void {
  if (depth > 8) return;
  unsafe {
    if (countPtr[0] >= MCP_MAX_STDLIB_MATCHES) {
      truncPtr[0] = 1;
      return;
    }
  }
  let fd = openDirectory(dirPath.data as usize, dirPath.len as usize);
  if (fd < 0) return;

  let bufCap = 16384;
  unsafe {
    let buf = alloc(bufCap as usize) as u8*;
    let cookie: i64 = 0 as i64;
    let subPathsPtr = alloc((256 * sizeof(usize)) as usize) as usize*;
    let subPathsLen = alloc((256 * 4) as usize) as i32*;
    let subCount = 0;
    let subCap = 256;
    let filePathsPtr = alloc((256 * sizeof(usize)) as usize) as usize*;
    let filePathsLen = alloc((256 * 4) as usize) as i32*;
    let fileCount = 0;
    let fileCap = 256;

    while (true) {
      let used = readDirectoryRaw(fd, buf as usize, bufCap as usize, cookie);
      if (used <= 0) break;
      let off = 0;
      let advanced = false;
      while (off + 24 <= used) {
        let dNext = ((buf as usize) + (off as usize)) as i64*;
        let nextCookie = dNext[0];
        let dNamlen = (((buf as usize) + (off as usize) + 16) as u32*)[0] as i32;
        let dType = buf[off + 20] as i32;
        if (off + 24 + dNamlen > used) break;
        cookie = nextCookie;
        advanced = true;
        let nameStr = String.new((buf as usize) + (off as usize) + 24, dNamlen as isize);
        let isDot = nameStr.len == 1 && nameStr.data[0] == 46u8;
        let isDotDot = nameStr.len == 2 && nameStr.data[0] == 46u8 && nameStr.data[1] == 46u8;
        if (!isDot && !isDotDot && dNamlen > 0) {
          let child = mcpPathJoin(dirPath, nameStr);
          let kind = dType;
          if (kind != (FileKind.Directory as i32) && kind != (FileKind.Regular as i32)) {
            kind = pathKind(child.data as usize, child.len as usize);
          }
          if (kind == (FileKind.Directory as i32)) {
            if (subCount >= subCap) {
              let nc = subCap * 2;
              let pSz = sizeof(usize);
              let npp = alloc((nc as usize) * pSz) as usize*;
              copyBytes(npp as usize, subPathsPtr as usize, (subCap as usize) * pSz);
              subPathsPtr = npp;
              let npl = alloc((nc * 4) as usize) as i32*;
              copyBytes(npl as usize, subPathsLen as usize, (subCap * 4) as usize);
              subPathsLen = npl;
              subCap = nc;
            }
            subPathsPtr[subCount] = child.data as usize;
            subPathsLen[subCount] = child.len as i32;
            subCount += 1;
          } else if (nameStr.endsWith(".ms")) {
            if (fileCount >= fileCap) {
              let nc = fileCap * 2;
              let pSz = sizeof(usize);
              let npp = alloc((nc as usize) * pSz) as usize*;
              copyBytes(npp as usize, filePathsPtr as usize, (fileCap as usize) * pSz);
              filePathsPtr = npp;
              let npl = alloc((nc * 4) as usize) as i32*;
              copyBytes(npl as usize, filePathsLen as usize, (fileCap * 4) as usize);
              filePathsLen = npl;
              fileCap = nc;
            }
            filePathsPtr[fileCount] = child.data as usize;
            filePathsLen[fileCount] = child.len as i32;
            fileCount += 1;
          }
        }
        off += 24 + dNamlen;
      }
      if (!advanced) break;
    }
    let _ = closeDescriptor(fd);

    for (let fi = 0; fi < fileCount; fi += 1) {
      let fp = String.new(filePathsPtr[fi], filePathsLen[fi] as isize);
      mcpScanStdFile(root, fp, query, out, countPtr, truncPtr);
      if (countPtr[0] >= MCP_MAX_STDLIB_MATCHES) {
        truncPtr[0] = 1;
        return;
      }
    }
    for (let si = 0; si < subCount; si += 1) {
      let sp = String.new(subPathsPtr[si], subPathsLen[si] as isize);
      mcpScanStdDir(root, sp, query, depth + 1, out, countPtr, truncPtr);
      if (countPtr[0] >= MCP_MAX_STDLIB_MATCHES) {
        truncPtr[0] = 1;
        return;
      }
    }
  }
}

function handleToolSearchStdlib(rawId: String, query: String, useContentLength: bool): void {
  let root = resolveStdlibSrcRoot();
  if (!root.isValid() || root.len <= 0) {
    let eMsg: String = "could not locate packages/std/src directory";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let matchesBuf = new ByteBuffer(1024);
  unsafe {
    let countSlot = alloc(4) as i32*;
    let truncSlot = alloc(4) as i32*;
    countSlot[0] = 0;
    truncSlot[0] = 0;
    mcpScanStdDir(root, root, query, 0, matchesBuf, countSlot, truncSlot);

    let res = new ByteBuffer(matchesBuf.len + query.len + root.len + 128);
    res.writeString("{\"query\":" as u8*);
    lspWriteJsonString(res, query);
    res.writeString(",\"root\":" as u8*);
    lspWriteJsonString(res, root);
    res.writeString(",\"count\":" as u8*);
    res.writeDecimalI32(countSlot[0]);
    res.writeString(",\"truncated\":" as u8*);
    if (truncSlot[0] != 0) res.writeString("true" as u8*);
    else res.writeString("false" as u8*);
    res.writeString(",\"matches\":[" as u8*);
    res.writeView(matchesBuf.toView());
    res.writeString("]}" as u8*);
    sendMcpToolText(rawId, res.toView(), false, useContentLength);
  }
}

// ---------------------------------------------------------------------------
// Tool 4: ms_inspect_symbol ({ file, line, col })
// ---------------------------------------------------------------------------

function mcpComputeHoverSignature(doc: LspDoc, word: String, line0: i32): String {
  let sig = new ByteBuffer(128);
  let prog = lspActiveProg(doc);
  let ctx = lspActiveCheckCtx(doc);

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
        return sig.toView();
      }
    }
  }

  if (ctx != null) {
    let fPtr = ctx.findFunction(word.data as usize, word.len as i32);
    if (fPtr != 0) {
      unsafe { lspBuildFnSignature(sig, ctx, fPtr as FunctionInfo); }
      return sig.toView();
    }
    let stPtr = ctx.findStruct(word.data as usize, word.len as i32);
    if (stPtr != 0) {
      unsafe { lspBuildStructSignature(sig, ctx, stPtr as StructInfo); }
      return sig.toView();
    }
    let gPtr = ctx.findGlobal(word.data as usize, word.len as i32);
    if (gPtr != 0) {
      unsafe {
        let g = gPtr as GlobalInfo;
        sig.writeString("let " as u8*);
        sig.writeView(word);
        sig.writeString(": " as u8*);
        lspWriteTypeName(sig, ctx, g.typeId);
      }
      return sig.toView();
    }
    let ntPtr = ctx.findNewtype(word.data as usize, word.len as i32);
    if (ntPtr != 0) {
      unsafe {
        let nt = ntPtr as NewtypeInfo;
        sig.writeString("newtype " as u8*);
        sig.writeView(word);
        if (nt.baseType > 0) {
          sig.writeString(" = " as u8*);
          lspWriteTypeName(sig, ctx, nt.baseType);
        }
      }
      return sig.toView();
    }
  }

  let sym = lspActiveSymbols(doc);
  while (sym != null) {
    if (sym.name.equals(word)) {
      if (sym.nodeKind == NodeKind.Fn || sym.nodeKind == NodeKind.MacroFn) sig.writeString("function " as u8*);
      else if (sym.nodeKind == NodeKind.Struct) sig.writeString("struct " as u8*);
      else if (sym.nodeKind == NodeKind.Class) sig.writeString("class " as u8*);
      else if (sym.nodeKind == NodeKind.Enum) sig.writeString("enum " as u8*);
      else if (sym.nodeKind == NodeKind.Trait) sig.writeString("trait " as u8*);
      else if (sym.nodeKind == NodeKind.Newtype) sig.writeString("newtype " as u8*);
      else sig.writeString("let " as u8*);
      sig.writeView(sym.name);
      return sig.toView();
    }
    sym = sym.next;
  }

  unsafe {
    let outDoc = alloc(sizeof(usize) as usize) as usize*;
    outDoc[0] = 0;
    let extSym = lspFindSymbolAcrossWorkspace(doc, word, outDoc);
    if (extSym != null && outDoc[0] != 0) {
      let targetDoc = outDoc[0] as LspDoc;
      let targetCtx = lspActiveCheckCtx(targetDoc);
      if (targetCtx != null && (extSym.nodeKind == NodeKind.Fn || extSym.nodeKind == NodeKind.MacroFn)) {
        let fp = targetCtx.findFunction(extSym.name.data as usize, extSym.name.len as i32);
        if (fp != 0) {
          lspBuildFnSignature(sig, targetCtx, fp as FunctionInfo);
          return sig.toView();
        }
      }
      if (extSym.nodeKind == NodeKind.Fn || extSym.nodeKind == NodeKind.MacroFn) sig.writeString("function " as u8*);
      else if (extSym.nodeKind == NodeKind.Struct) sig.writeString("struct " as u8*);
      else if (extSym.nodeKind == NodeKind.Class) sig.writeString("class " as u8*);
      else if (extSym.nodeKind == NodeKind.Enum) sig.writeString("enum " as u8*);
      else sig.writeString("let " as u8*);
      sig.writeView(extSym.name);
      return sig.toView();
    }
  }
  return String.new(0, 0);
}

function mcpWriteLocationJson(
  b: ByteBuffer,
  uri: String,
  line1: i32,
  col1: i32,
  endLine1: i32,
  endCol1: i32,
  nameLen: i32
): void {
  b.writeString("{\"uri\":" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(",\"range\":" as u8*);
  lspWriteRangeJson(b, line1, col1, endLine1, endCol1, nameLen);
  b.writeByte(125);
}

function mcpComputeDefinitionJson(doc: LspDoc, word: String, line0: i32): String {
  let b = new ByteBuffer(128);
  let prog = lspActiveProg(doc);
  if (prog != null) {
    let encFn = lspFindEnclosingFn(prog, line0 + 1);
    if (encFn != null) {
      let localNode = lspFindLocalOrParam(encFn, word);
      if (localNode != null && localNode.line > 0) {
        mcpWriteLocationJson(b, doc.uri, localNode.line, localNode.col, localNode.getEndLine(), localNode.getEndCol(), word.len as i32);
        return b.toView();
      }
    }
  }

  let sym = lspActiveSymbols(doc);
  while (sym != null) {
    if (sym.name.equals(word) && sym.line > 0) {
      mcpWriteLocationJson(b, doc.uri, sym.line, sym.col, sym.endLine, sym.endCol, sym.name.len as i32);
      return b.toView();
    }
    sym = sym.next;
  }

  let ctx = lspActiveCheckCtx(doc);
  if (ctx != null) {
    let fPtr = ctx.findFunction(word.data as usize, word.len as i32);
    if (fPtr != 0) {
      unsafe {
        let fnNode = (fPtr as FunctionInfo).nodePtr;
        if (fnNode != null && fnNode.line > 0) {
          mcpWriteLocationJson(b, doc.uri, fnNode.line, fnNode.col, fnNode.getEndLine(), fnNode.getEndCol(), word.len as i32);
          return b.toView();
        }
      }
    }
    let stPtr = ctx.findStruct(word.data as usize, word.len as i32);
    if (stPtr != 0) {
      unsafe {
        let stNode = (stPtr as StructInfo).nodePtr;
        if (stNode != null && stNode.line > 0) {
          mcpWriteLocationJson(b, doc.uri, stNode.line, stNode.col, stNode.getEndLine(), stNode.getEndCol(), word.len as i32);
          return b.toView();
        }
      }
    }
    let gPtr = ctx.findGlobal(word.data as usize, word.len as i32);
    if (gPtr != 0) {
      unsafe {
        let gNode = (gPtr as GlobalInfo).nodePtr;
        if (gNode != null && gNode.line > 0) {
          mcpWriteLocationJson(b, doc.uri, gNode.line, gNode.col, gNode.getEndLine(), gNode.getEndCol(), word.len as i32);
          return b.toView();
        }
      }
    }
  }

  unsafe {
    let outDoc = alloc(sizeof(usize) as usize) as usize*;
    outDoc[0] = 0;
    let extSym = lspFindSymbolAcrossWorkspace(doc, word, outDoc);
    if (extSym != null && outDoc[0] != 0) {
      let targetDoc = outDoc[0] as LspDoc;
      mcpWriteLocationJson(b, targetDoc.uri, extSym.line, extSym.col, extSym.endLine, extSym.endCol, extSym.name.len as i32);
      return b.toView();
    }
  }
  return "null";
}

function handleToolInspectSymbol(rawId: String, file: String, line0: i32, col0: i32, useContentLength: bool): void {
  if (!file.isValid() || file.len <= 0) {
    let eMsg: String = "missing required parameter 'file'";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let ln = line0 if line0 >= 0 else 0;
  let cl = col0 if col0 >= 0 else 0;
  let doc = mcpLoadAndAnalyzeDoc(file);
  if (doc == null) {
    let eMsg: String = "failed to read file for inspect";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let word = lspDocExtractWordAt(doc, ln, cl);
  let sig = mcpComputeHoverSignature(doc, word, ln);
  let defJson = mcpComputeDefinitionJson(doc, word, ln);
  let refsJson = lspHandleReferences(doc, ln, cl, true);
  let implsJson = lspHandleImplementation(doc, ln, cl);

  let b = new ByteBuffer(sig.len + defJson.len + refsJson.len + implsJson.len + file.len + 160);
  b.writeString("{\"file\":" as u8*);
  lspWriteJsonString(b, file);
  b.writeString(",\"line\":" as u8*);
  b.writeDecimalI32(ln);
  b.writeString(",\"col\":" as u8*);
  b.writeDecimalI32(cl);
  b.writeString(",\"symbol\":" as u8*);
  if (word.len > 0) lspWriteJsonString(b, word);
  else b.writeString("null" as u8*);
  b.writeString(",\"signature\":" as u8*);
  if (sig.len > 0) lspWriteJsonString(b, sig);
  else b.writeString("null" as u8*);
  b.writeString(",\"definition\":" as u8*);
  b.writeView(defJson);
  b.writeString(",\"references\":" as u8*);
  b.writeView(refsJson);
  b.writeString(",\"implementations\":" as u8*);
  b.writeView(implsJson);
  b.writeByte(125);
  sendMcpToolText(rawId, b.toView(), false, useContentLength);
}

// ---------------------------------------------------------------------------
// Tool 5: ms_apply_fixes ({ path, dryRun? })
// ---------------------------------------------------------------------------

function writeFixesArrayJson(b: ByteBuffer, fixes: LintFixList): void {
  b.writeByte(91); // '['
  let cur: LintFix? = fixes.head;
  let first = true;
  while (cur != null) {
    if (!first) b.writeByte(44); // ','
    first = false;
    b.writeString("{\"rule\":" as u8*);
    lspWriteJsonString(b, cur.ruleCode);
    b.writeString(",\"message\":" as u8*);
    lspWriteJsonString(b, cur.message);
    b.writeString(",\"range\":" as u8*);
    lspWriteRangeJson(b, cur.startLine, cur.startCol, cur.endLine, cur.endCol, 0);
    b.writeString(",\"replacement\":" as u8*);
    lspWriteJsonString(b, cur.replacement);
    b.writeString(",\"safe\":" as u8*);
    if (cur.isSafe) b.writeString("true" as u8*);
    else b.writeString("false" as u8*);
    b.writeByte(125);
    cur = cur.next;
  }
  b.writeByte(93); // ']'
}

function handleToolApplyFixes(rawId: String, path: String, dryRun: bool, useContentLength: bool): void {
  if (!path.isValid() || path.len <= 0) {
    let eMsg: String = "missing required parameter 'path'";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let src = readFileToStringView(path);
  if (!src.isValid() || src.len < 0) {
    let eMsg: String = "failed to read file for apply_fixes";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  if (!ensureAotTablesLoaded()) {
    let eMsg: String = "failed to load grammar tables";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let entryFid = diagRegisterFile(path);
  diagRegisterFileSource(entryFid, src.data as usize, src.len as i32);
  let rootId = parseWithAot(src);
  if (rootId < 0) {
    let eMsg: String = "failed to parse file for apply_fixes";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  setLowerFileId(entryFid);
  let prog = lowerGlrCstToAst(aotGlrLastArena(), rootId, src.data as usize);
  let fixes = collectLintFixesForSource(prog, entryFid, src);

  let applied = false;
  let exitCode = 0;
  let output: String = String.new(0, 0);

  if (!dryRun && fixes.count > 0) {
    let argLint: String = "lint";
    let argFix: String = "--fix";
    let empty: String = "";
    let cap = mcpSpawnSelfCapture(argLint, argFix, path, empty, 3);
    if (cap.available) {
      exitCode = cap.exitCode;
      output = mcpTrimStr(cap.stdout);
      if (cap.exitCode == 0) applied = true;
    } else {
      let updated = applyLintFixes(src, fixes);
      let wr = writeFile(path.data as usize, path.len, updated.data as usize, updated.len);
      if (wr >= 0) {
        applied = true;
        exitCode = 0;
      } else {
        exitCode = 3;
        output = "failed to write fixed file";
      }
    }
  }

  let b = new ByteBuffer(256);
  b.writeString("{\"path\":" as u8*);
  lspWriteJsonString(b, path);
  b.writeString(",\"dryRun\":" as u8*);
  if (dryRun) b.writeString("true" as u8*);
  else b.writeString("false" as u8*);
  b.writeString(",\"applied\":" as u8*);
  if (applied) b.writeString("true" as u8*);
  else b.writeString("false" as u8*);
  b.writeString(",\"exitCode\":" as u8*);
  b.writeDecimalI32(exitCode);
  b.writeString(",\"editCount\":" as u8*);
  b.writeDecimalI32(fixes.count);
  b.writeString(",\"edits\":" as u8*);
  writeFixesArrayJson(b, fixes);
  if (output.len > 0) {
    b.writeString(",\"output\":" as u8*);
    lspWriteJsonString(b, output);
  }
  b.writeByte(125);
  sendMcpToolText(rawId, b.toView(), false, useContentLength);
}

// ---------------------------------------------------------------------------
// Tool 6: ms_refactor_rename ({ file, line, col, newName })
// ---------------------------------------------------------------------------

function handleToolRefactorRename(
  rawId: String,
  file: String,
  line0: i32,
  col0: i32,
  newName: String,
  useContentLength: bool
): void {
  if (!file.isValid() || file.len <= 0) {
    let eMsg: String = "missing required parameter 'file'";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  if (!lspIsValidIdentifier(newName)) {
    let eMsg: String = "invalid identifier for 'newName'";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let ln = line0 if line0 >= 0 else 0;
  let cl = col0 if col0 >= 0 else 0;
  let doc = mcpLoadAndAnalyzeDoc(file);
  if (doc == null) {
    let eMsg: String = "failed to read file for refactor_rename";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let editJson = lspHandleRename(doc, ln, cl, newName);
  let b = new ByteBuffer(editJson.len + file.len + newName.len + 128);
  b.writeString("{\"file\":" as u8*);
  lspWriteJsonString(b, file);
  b.writeString(",\"line\":" as u8*);
  b.writeDecimalI32(ln);
  b.writeString(",\"col\":" as u8*);
  b.writeDecimalI32(cl);
  b.writeString(",\"newName\":" as u8*);
  lspWriteJsonString(b, newName);
  b.writeString(",\"workspaceEdit\":" as u8*);
  b.writeView(editJson);
  b.writeByte(125);
  sendMcpToolText(rawId, b.toView(), false, useContentLength);
}

// ---------------------------------------------------------------------------
// Tool 7: ms_test ({ path })
// ---------------------------------------------------------------------------

function handleToolTest(rawId: String, path: String, useContentLength: bool): void {
  if (!path.isValid() || path.len <= 0) {
    let eMsg: String = "missing required parameter 'path'";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let argTest: String = "test";
  let argFmt: String = "--format=json";
  let empty: String = "";
  let cap = mcpSpawnSelfCapture(argTest, argFmt, path, empty, 3);
  if (!cap.available) {
    let eMsg: String = "ms_posix_self_exe unavailable on this host";
    sendMcpToolText(rawId, mcpMakeErrorJson(eMsg), true, useContentLength);
    return;
  }
  let outTrim = mcpTrimStr(cap.stdout);
  let errTrim = mcpTrimStr(cap.stderr);
  let hasJsonReport = false;
  if (outTrim.len > 0) {
    let c0 = 0;
    unsafe { c0 = outTrim.data[0] as i32; }
    if (c0 == 123) hasJsonReport = true; // '{'
  }

  let b = new ByteBuffer(outTrim.len + errTrim.len + path.len + 128);
  b.writeString("{\"path\":" as u8*);
  lspWriteJsonString(b, path);
  b.writeString(",\"exitCode\":" as u8*);
  b.writeDecimalI32(cap.exitCode);
  b.writeString(",\"ok\":" as u8*);
  if (cap.exitCode == 0) b.writeString("true" as u8*);
  else b.writeString("false" as u8*);
  b.writeString(",\"report\":" as u8*);
  if (hasJsonReport) {
    b.writeView(outTrim);
  } else {
    b.writeString("null" as u8*);
  }
  if (!hasJsonReport && outTrim.len > 0) {
    b.writeString(",\"rawStdout\":" as u8*);
    lspWriteJsonString(b, outTrim);
  }
  if (errTrim.len > 0) {
    b.writeString(",\"rawStderr\":" as u8*);
    lspWriteJsonString(b, errTrim);
  }
  b.writeByte(125);
  sendMcpToolText(rawId, b.toView(), false, useContentLength);
}

// ---------------------------------------------------------------------------
// MCP capabilities & tool catalog
// ---------------------------------------------------------------------------

function buildMcpInitResultJson(): String {
  return "{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"msc-mcp\",\"version\":\"0.1.0\"}}";
}

function buildToolsListJson(): String {
  let b = new ByteBuffer(2048);
  b.writeString("{\"tools\":[" as u8*);

  b.writeString("{\"name\":\"ms_check\",\"description\":\"Typecheck and diagnose a ModelScript file, returning structured JSON diagnostics.\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"path\":{\"type\":\"string\",\"description\":\"Path to the .ms file to check.\"}},\"required\":[\"path\"]}}," as u8*);

  b.writeString("{\"name\":\"ms_outline\",\"description\":\"Return a compact body-stripped API skeleton of a ModelScript file (exported types, methods, signatures, throws, contracts, @unit annotations).\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"path\":{\"type\":\"string\",\"description\":\"Path to the .ms file to outline.\"}},\"required\":[\"path\"]}}," as u8*);

  b.writeString("{\"name\":\"ms_search_stdlib\",\"description\":\"Search @modelscript/std/src/ namespaces and exported declarations by keyword or substring.\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"query\":{\"type\":\"string\",\"description\":\"Case-insensitive keyword or substring to search.\"}},\"required\":[\"query\"]}}," as u8*);

  b.writeString("{\"name\":\"ms_inspect_symbol\",\"description\":\"Inspect a symbol at a 0-based LSP line and column, returning resolved hover signature, definition location, references, and implementations.\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"file\":{\"type\":\"string\",\"description\":\"Path to the .ms source file.\"},\"line\":{\"type\":\"integer\",\"description\":\"0-based line number.\"},\"col\":{\"type\":\"integer\",\"description\":\"0-based column offset.\"}},\"required\":[\"file\",\"line\",\"col\"]}}," as u8*);

  b.writeString("{\"name\":\"ms_apply_fixes\",\"description\":\"Collect and optionally apply auto-fixable lint edits for a ModelScript file.\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"path\":{\"type\":\"string\",\"description\":\"Path to the .ms file to fix.\"},\"dryRun\":{\"type\":\"boolean\",\"description\":\"If true, return suggested edits without modifying the file.\"}},\"required\":[\"path\"]}}," as u8*);

  b.writeString("{\"name\":\"ms_refactor_rename\",\"description\":\"Compute a compiler-verified WorkspaceEdit JSON renaming the symbol at a 0-based LSP position.\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"file\":{\"type\":\"string\",\"description\":\"Path to the .ms source file.\"},\"line\":{\"type\":\"integer\",\"description\":\"0-based line number.\"},\"col\":{\"type\":\"integer\",\"description\":\"0-based column offset.\"},\"newName\":{\"type\":\"string\",\"description\":\"New valid ModelScript identifier.\"}},\"required\":[\"file\",\"line\",\"col\",\"newName\"]}}," as u8*);

  b.writeString("{\"name\":\"ms_test\",\"description\":\"Run ModelScript tests via `msc test --format=json` and return structured pass/fail JSON results.\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"path\":{\"type\":\"string\",\"description\":\"Path to a .test.ms file or test directory.\"}},\"required\":[\"path\"]}}" as u8*);

  b.writeString("]}" as u8*);
  return b.toView();
}

// ---------------------------------------------------------------------------
// Main stdio JSON-RPC dispatch loop
// ---------------------------------------------------------------------------

export function runMcpServer(): i32 {
  astPoolInit();
  diagSetFormat(DIAG_FORMAT_JSON);
  setAccumulateErrors(1);
  setCheckerExitOnError(false);

  let reader = new McpReader(16384);
  unsafe {
    let endBuf = alloc(4) as i32*;
    while (true) {
      let msg = reader.readMessage();
      if (msg.len <= 0) {
        if (reader.eof) return 0;
        continue;
      }
      let useCL = reader.lastContentLengthFramed;
      let limit = msg.len;

      let kId: String = "id";
      let kMethod: String = "method";
      let kParams: String = "params";
      let idPos = lspFindObjectField(msg, 0, limit, kId);
      let rawId: String = String.new(0, 0);
      if (idPos >= 0) rawId = lspReadRawValue(msg, idPos, limit);
      let hasId = idPos >= 0 && rawId.len > 0;

      let methodPos = lspFindObjectField(msg, 0, limit, kMethod);
      if (methodPos < 0) continue;
      let method = lspDecodeJsonString(msg, methodPos, limit, endBuf);
      let paramsPos = lspFindObjectField(msg, 0, limit, kParams);

      if (method.equals("initialize")) {
        if (hasId) sendMcpResult(rawId, buildMcpInitResultJson(), useCL);
      } else if (method.equals("notifications/initialized") || method.equals("initialized") || method.equals("$/cancelRequest")) {
        // No-op notification.
      } else if (method.equals("ping")) {
        if (hasId) {
          let emptyObj: String = "{}";
          sendMcpResult(rawId, emptyObj, useCL);
        }
      } else if (method.equals("tools/list")) {
        if (hasId) sendMcpResult(rawId, buildToolsListJson(), useCL);
      } else if (method.equals("tools/call")) {
        if (!hasId) continue;
        let kName: String = "name";
        let kArgs: String = "arguments";
        let toolName = mcpGetStringArg(msg, paramsPos, limit, kName, endBuf);
        let argsPos = -1;
        if (paramsPos >= 0) argsPos = lspFindObjectField(msg, paramsPos, limit, kArgs);

        let kPath: String = "path";
        let kQuery: String = "query";
        let kFile: String = "file";
        let kLine: String = "line";
        let kCol: String = "col";
        let kNewName: String = "newName";
        let kDryRun: String = "dryRun";

        if (toolName.equals("ms_check")) {
          let p = mcpGetStringArg(msg, argsPos, limit, kPath, endBuf);
          handleToolCheck(rawId, p, useCL);
        } else if (toolName.equals("ms_outline")) {
          let p = mcpGetStringArg(msg, argsPos, limit, kPath, endBuf);
          handleToolOutline(rawId, p, useCL);
        } else if (toolName.equals("ms_search_stdlib")) {
          let q = mcpGetStringArg(msg, argsPos, limit, kQuery, endBuf);
          handleToolSearchStdlib(rawId, q, useCL);
        } else if (toolName.equals("ms_inspect_symbol")) {
          let f = mcpGetStringArg(msg, argsPos, limit, kFile, endBuf);
          let ln = mcpGetI32Arg(msg, argsPos, limit, kLine, 0);
          let cl = mcpGetI32Arg(msg, argsPos, limit, kCol, 0);
          handleToolInspectSymbol(rawId, f, ln, cl, useCL);
        } else if (toolName.equals("ms_apply_fixes")) {
          let p = mcpGetStringArg(msg, argsPos, limit, kPath, endBuf);
          let dry = mcpGetBoolArg(msg, argsPos, limit, kDryRun, false);
          handleToolApplyFixes(rawId, p, dry, useCL);
        } else if (toolName.equals("ms_refactor_rename")) {
          let f = mcpGetStringArg(msg, argsPos, limit, kFile, endBuf);
          let ln = mcpGetI32Arg(msg, argsPos, limit, kLine, 0);
          let cl = mcpGetI32Arg(msg, argsPos, limit, kCol, 0);
          let nn = mcpGetStringArg(msg, argsPos, limit, kNewName, endBuf);
          handleToolRefactorRename(rawId, f, ln, cl, nn, useCL);
        } else if (toolName.equals("ms_test")) {
          let p = mcpGetStringArg(msg, argsPos, limit, kPath, endBuf);
          handleToolTest(rawId, p, useCL);
        } else {
          let errMsg: String = "Unknown tool";
          sendMcpError(rawId, -32602, errMsg, useCL);
        }
      } else if (hasId) {
        let errMsg: String = "Method not found";
        sendMcpError(rawId, -32601, errMsg, useCL);
      }
    }
  }
  return 0;
}
