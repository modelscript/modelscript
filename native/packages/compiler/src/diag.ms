// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured compiler diagnostics (`file:line:col: error: ...`).
import { alloc } from "@modelscript/std/mem/arena";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export const DIAG_FORMAT_TEXT: i32 = 0;
export const DIAG_FORMAT_JSON: i32 = 1;
export const DIAG_FORMAT_SARIF: i32 = 2;

class DiagRelated {
  file: String;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  msg: String;
  next: DiagRelated?;

  constructor(file: String, line: i32, col: i32, endLine: i32, endCol: i32, msg: String) {
    this.file = file;
    this.line = line;
    this.col = col;
    this.endLine = endLine;
    this.endCol = endCol;
    this.msg = msg;
    this.next = null;
  }
}

class DiagFix {
  file: String;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  replacement: String;
  title: String;
  next: DiagFix?;

  constructor(
    file: String,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    replacement: String,
    title: String
  ) {
    this.file = file;
    this.line = line;
    this.col = col;
    this.endLine = endLine;
    this.endCol = endCol;
    this.replacement = replacement;
    this.title = title;
    this.next = null;
  }
}

class DiagRecord {
  file: String;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  severity: String;
  msg: String;
  code: String;
  help: String;
  relatedHead: DiagRelated?;
  relatedTail: DiagRelated?;
  fixesHead: DiagFix?;
  fixesTail: DiagFix?;
  next: DiagRecord?;

  constructor(file: String, line: i32, col: i32, endLine: i32, endCol: i32, severity: String, msg: String) {
    this.file = file;
    this.line = line;
    this.col = col;
    this.endLine = endLine;
    this.endCol = endCol;
    this.severity = severity;
    this.msg = msg;
    this.code = String.new(0, 0);
    this.help = String.new(0, 0);
    this.relatedHead = null;
    this.relatedTail = null;
    this.fixesHead = null;
    this.fixesTail = null;
    this.next = null;
  }
}

function bufJsonEscapedStr(b: ByteBuffer, s: String): void {
  b.writeByte(34); // '"'
  if (s.isValid() && s.len > 0) {
    let data = s.data;
    let n = s.len;
    for (let i: isize = 0; i < n; i += 1) {
      unsafe { let c = data[i] as i32;
      if (c == 34) { b.writeByte(92); b.writeByte(34); }
      else if (c == 92) { b.writeByte(92); b.writeByte(92); }
      else if (c == 10) { b.writeByte(92); b.writeByte(110); }
      else if (c == 13) { b.writeByte(92); b.writeByte(114); }
      else if (c == 9) { b.writeByte(92); b.writeByte(116); }
      else if (c == 8) { b.writeByte(92); b.writeByte(98); }
      else if (c == 12) { b.writeByte(92); b.writeByte(102); }
      else if (c < 32) {
        let hi = (c >> 4) & 15;
        let lo = c & 15;
        b.writeString("\\u00" as u8*);
        b.writeByte((48 + hi if hi < 10 else 87 + hi) as u8);
        b.writeByte((48 + lo if lo < 10 else 87 + lo) as u8);
      } else {
        b.writeByte(c as u8);
      } }
    }
  }
  b.writeByte(34); // '"'
}

function cloneViewIntoArena(s: String): String {
  if (!s.isValid() || s.len <= 0) return String.new(0, 0);
  unsafe { let buf = alloc(s.len + 1) as u8*;
  copyBytes(buf as usize, s.data as usize, s.len);
  buf[s.len] = 0 as u8;
  return String.fromBytes(buf, s.len); }
}

function normalizeSeverityName(sev: String): String {
  if (sev.startsWith("warning")) return "warning";
  if (sev.startsWith("note")) return "note";
  return "error";
}

function writeSeverityWithCode(b: ByteBuffer, sev: String, code: String): void {
  if (code.isValid() && code.len > 0) {
    let sLen = sev.len as i32;
    unsafe {
      if (sLen >= 2 && sev.data[sLen - 2] == (':' as u8) && sev.data[sLen - 1] == (' ' as u8)) {
        b.writeBytes(sev.data, (sLen - 2) as isize);
      } else {
        b.writeView(sev);
      }
    }
    b.writeByte('[' as u8);
    b.writeView(code);
    b.writeString("]: " as u8*);
  } else {
    b.writeView(sev);
  }
}

class DiagnosticRegistry {
  public errorCount: i32;
  public warningCount: i32;
  public warningsAsErrors: bool;
  public format: i32;
  private files: Vector<String>;
  private fileSources: Vector<String>;
  private recordsHead: DiagRecord?;
  private recordsTail: DiagRecord?;

  constructor() {
    this.errorCount = 0;
    this.warningCount = 0;
    this.warningsAsErrors = false;
    this.format = DIAG_FORMAT_TEXT;
    this.files = new Vector<String>(16);
    this.fileSources = new Vector<String>(16);
    this.recordsHead = null;
    this.recordsTail = null;
  }

  public registerFile(path: String): i32 {
    unsafe { let copy = alloc(path.len + 1) as u8*;
    copyBytes(copy as usize, path.data as usize, path.len);
    copy[path.len] = 0 as u8;
    let files: Vector<String> = this.files;
    files.push(String.fromBytes(copy, path.len));
    return files.len as i32; }
  }

  // Stores a borrowed view of the file's source buffer (kept alive by the loader/AST).
  public registerFileSource(fileId: i32, srcPtr: usize, srcLen: i32): void {
    if (fileId <= 0 || srcPtr == 0 || srcLen <= 0) return;
    let sources: Vector<String> = this.fileSources;
    let idx = (fileId - 1) as isize;
    while (sources.len <= idx) {
      sources.push(String.new(0, 0));
    }
    sources.setUnchecked(idx, String.new(srcPtr, srcLen as isize));
  }

  public fileSourceForId(fileId: i32): String {
    let sources: Vector<String> = this.fileSources;
    let idx = (fileId - 1) as isize;
    if (idx >= 0 && idx < sources.len) return sources.getUnchecked(idx);
    return String.new(0, 0);
  }

  public filePathForId(fileId: i32): String {
    let files: Vector<String> = this.files;
    let idx = (fileId - 1) as isize;
    if (idx >= 0 && idx < files.len) return files.getUnchecked(idx);
    return String.new(0, 0);
  }

  public printFilePrefix(fileId: i32): void {
    let p = this.filePathForId(fileId);
    if (p.isValid() && p.len > 0) {
      let out = `${p}:`;
      printError(out.data as usize, out.len);
    }
  }

  public countError(): void {
    this.errorCount += 1;
  }

  public reset(): void {
    this.errorCount = 0;
    this.warningCount = 0;
  }

  public clearRecords(): void {
    this.recordsHead = null;
    this.recordsTail = null;
  }

  public recordCount(): i32 {
    let n: i32 = 0;
    let r = this.recordsHead;
    while (r != null) {
      n += 1;
      r = r.next;
    }
    return n;
  }

  public recordAt(idx: i32): DiagRecord? {
    if (idx < 0) return null;
    let i: i32 = 0;
    let r = this.recordsHead;
    while (r != null) {
      if (i == idx) return r;
      i += 1;
      r = r.next;
    }
    return null;
  }

  public formatStructuredInto(b: ByteBuffer): void {
    if (this.format == DIAG_FORMAT_TEXT) return;
    let r = this.recordsHead;
    let first = true;
    if (this.format == DIAG_FORMAT_JSON) {
      b.writeByte('[' as u8);
      while (r != null) {
        if (!first) b.writeByte(',' as u8);
        first = false;
        b.writeString("{\"file\":" as u8*);
        bufJsonEscapedStr(b, r.file);
        b.writeString(",\"line\":" as u8*);
        b.writeDecimalI32(r.line);
        b.writeString(",\"col\":" as u8*);
        b.writeDecimalI32(r.col);
        b.writeString(",\"endLine\":" as u8*);
        b.writeDecimalI32(r.endLine);
        b.writeString(",\"endCol\":" as u8*);
        b.writeDecimalI32(r.endCol);
        b.writeString(",\"severity\":" as u8*);
        bufJsonEscapedStr(b, r.severity);
        b.writeString(",\"message\":" as u8*);
        bufJsonEscapedStr(b, r.msg);
        b.writeString(",\"code\":" as u8*);
        bufJsonEscapedStr(b, r.code);
        b.writeString(",\"help\":" as u8*);
        bufJsonEscapedStr(b, r.help);
        b.writeString(",\"related\":[" as u8*);
        let rel = r.relatedHead;
        let firstRel = true;
        while (rel != null) {
          if (!firstRel) b.writeByte(',' as u8);
          firstRel = false;
          b.writeString("{\"file\":" as u8*);
          bufJsonEscapedStr(b, rel.file);
          b.writeString(",\"line\":" as u8*);
          b.writeDecimalI32(rel.line);
          b.writeString(",\"col\":" as u8*);
          b.writeDecimalI32(rel.col);
          b.writeString(",\"endLine\":" as u8*);
          b.writeDecimalI32(rel.endLine);
          b.writeString(",\"endCol\":" as u8*);
          b.writeDecimalI32(rel.endCol);
          b.writeString(",\"message\":" as u8*);
          bufJsonEscapedStr(b, rel.msg);
          b.writeByte('}' as u8);
          rel = rel.next;
        }
        b.writeString("],\"fixes\":[" as u8*);
        let fx = r.fixesHead;
        let firstFix = true;
        while (fx != null) {
          if (!firstFix) b.writeByte(',' as u8);
          firstFix = false;
          b.writeString("{\"file\":" as u8*);
          bufJsonEscapedStr(b, fx.file);
          b.writeString(",\"line\":" as u8*);
          b.writeDecimalI32(fx.line);
          b.writeString(",\"col\":" as u8*);
          b.writeDecimalI32(fx.col);
          b.writeString(",\"endLine\":" as u8*);
          b.writeDecimalI32(fx.endLine);
          b.writeString(",\"endCol\":" as u8*);
          b.writeDecimalI32(fx.endCol);
          b.writeString(",\"replacement\":" as u8*);
          bufJsonEscapedStr(b, fx.replacement);
          b.writeString(",\"title\":" as u8*);
          bufJsonEscapedStr(b, fx.title);
          b.writeByte('}' as u8);
          fx = fx.next;
        }
        b.writeString("]}" as u8*);
        r = r.next;
      }
      b.writeString("]\n" as u8*);
    } else {
      b.writeString("{\"$schema\":\"https://json.schemastore.org/sarif-2.1.0.json\",\"version\":\"2.1.0\",\"runs\":[{\"tool\":{\"driver\":{\"name\":\"msc\",\"version\":\"0.1.0\"}},\"results\":[" as u8*);
      while (r != null) {
        if (!first) b.writeByte(',' as u8);
        first = false;
        b.writeString("{\"level\":" as u8*);
        bufJsonEscapedStr(b, r.severity);
        if (r.code.isValid() && r.code.len > 0) {
          b.writeString(",\"ruleId\":" as u8*);
          bufJsonEscapedStr(b, r.code);
        }
        b.writeString(",\"message\":{\"text\":" as u8*);
        bufJsonEscapedStr(b, r.msg);
        b.writeString("},\"locations\":[{\"physicalLocation\":{\"artifactLocation\":{\"uri\":" as u8*);
        bufJsonEscapedStr(b, r.file);
        b.writeString("},\"region\":{\"startLine\":" as u8*);
        b.writeDecimalI32(r.line if r.line > 0 else 1);
        b.writeString(",\"startColumn\":" as u8*);
        b.writeDecimalI32(r.col if r.col > 0 else 1);
        if (r.endLine > 0 && r.endCol > 0) {
          b.writeString(",\"endLine\":" as u8*);
          b.writeDecimalI32(r.endLine);
          b.writeString(",\"endColumn\":" as u8*);
          b.writeDecimalI32(r.endCol);
        }
        b.writeString("}}}]}" as u8*);
        r = r.next;
      }
      b.writeString("]}]}\n" as u8*);
    }
  }

  public flushStructured(): void {
    if (this.format == DIAG_FORMAT_TEXT) return;
    let b = new ByteBuffer(512);
    this.formatStructuredInto(b);
    print(b.data as usize, b.len as usize);
    this.recordsHead = null;
    this.recordsTail = null;
  }

  public attachCode(code: String): void {
    if (!code.isValid() || code.len <= 0) return;
    let tail = this.recordsTail;
    if (tail != null) {
      tail.code = cloneViewIntoArena(code);
    }
  }

  public attachHelp(help: String): void {
    if (!help.isValid() || help.len <= 0) return;
    if (this.format != DIAG_FORMAT_TEXT) {
      let tail = this.recordsTail;
      if (tail != null) {
        tail.help = cloneViewIntoArena(help);
      }
      return;
    }
    let out = `  help: ${help}\n`;
    printError(out.data as usize, out.len);
  }

  public attachRelated(
    file: String,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    msg: String
  ): void {
    let safeMsg: String = msg if (msg.isValid() && msg.len > 0) else "";
    if (this.format != DIAG_FORMAT_TEXT) {
      let tail = this.recordsTail;
      if (tail == null) return;
      let rel = new DiagRelated(cloneViewIntoArena(file), line, col, endLine, endCol, cloneViewIntoArena(safeMsg));
      let rTail = tail.relatedTail;
      if (rTail == null) {
        tail.relatedHead = rel;
      } else {
        rTail.next = rel;
      }
      tail.relatedTail = rel;
      return;
    }
    this.emitDiagSpan(file, line, col, endLine, endCol, "note: " as u8*, safeMsg);
  }

  public attachFix(
    file: String,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    replacement: String,
    title: String
  ): void {
    let safeRepl: String = replacement if (replacement.isValid() && replacement.len > 0) else "";
    let safeTitle: String = title if (title.isValid() && title.len > 0) else "";
    if (this.format != DIAG_FORMAT_TEXT) {
      let tail = this.recordsTail;
      if (tail == null) return;
      let fx = new DiagFix(
        cloneViewIntoArena(file),
        line,
        col,
        endLine,
        endCol,
        cloneViewIntoArena(safeRepl),
        cloneViewIntoArena(safeTitle)
      );
      let fTail = tail.fixesTail;
      if (fTail == null) {
        tail.fixesHead = fx;
      } else {
        fTail.next = fx;
      }
      tail.fixesTail = fx;
      return;
    }
    if (safeTitle.len > 0) {
      let out = `  fix: ${safeTitle}\n`;
      printError(out.data as usize, out.len);
    }
  }

  private emitDiagSpanWithCode(
    file: String,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    severity: u8*,
    msg: String,
    code: String,
    help: String
  ): void {
    let sev = String.fromCString(severity as usize);
    let safeMsg: String = msg if (msg.isValid() && msg.len > 0) else "";
    if (this.format != DIAG_FORMAT_TEXT) {
      let rec = new DiagRecord(
        cloneViewIntoArena(file),
        line,
        col,
        endLine,
        endCol,
        normalizeSeverityName(sev),
        cloneViewIntoArena(safeMsg)
      );
      if (code.isValid() && code.len > 0) rec.code = cloneViewIntoArena(code);
      if (help.isValid() && help.len > 0) rec.help = cloneViewIntoArena(help);
      let tail = this.recordsTail;
      if (tail == null) {
        this.recordsHead = rec;
      } else {
        tail.next = rec;
      }
      this.recordsTail = rec;
      return;
    }
    let b = new ByteBuffer(128);
    if (file.isValid() && file.len > 0) {
      b.writeView(file);
      b.writeByte(':' as u8);
    }
    if (line > 0) {
      b.writeDecimalI32(line);
      b.writeByte(':' as u8);
      b.writeDecimalI32(col);
      if (endLine > 0 && endCol > 0) {
        b.writeByte('-' as u8);
        b.writeDecimalI32(endLine);
        b.writeByte(':' as u8);
        b.writeDecimalI32(endCol);
      }
      b.writeString(": " as u8*);
    }
    writeSeverityWithCode(b, sev, code);
    b.writeView(safeMsg);
    b.writeByte(10);
    let out = b.toView();
    printError(out.data as usize, out.len);
  }

  private emitDiagSpan(
    file: String,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    severity: u8*,
    msg: String
  ): void {
    this.emitDiagSpanWithCode(file, line, col, endLine, endCol, severity, msg, String.new(0, 0), String.new(0, 0));
  }

  private emitSourceSnippet(fileId: i32, line: i32, col: i32, endLine: i32, endCol: i32): void {
    if (this.format != DIAG_FORMAT_TEXT) return;
    if (line <= 0) return;
    let src = this.fileSourceForId(fileId);
    if (!src.isValid() || src.len <= 0) return;
    let data = src.data;
    let n = src.len;
    let curLine = 1;
    let i: isize = 0;
    unsafe { while (curLine < line && i < n) {
      if (data[i] == 10u8) curLine += 1;
      i += 1;
    } }
    if (curLine != line) return;
    let lineStart = i;
    unsafe { while (i < n && data[i] != 10u8) i += 1; }
    let lineEnd = i;
    unsafe { while (lineEnd > lineStart && (data[lineEnd - 1] == 13u8 || data[lineEnd - 1] == 10u8)) {
      lineEnd -= 1;
    } }
    let lineLen = lineEnd - lineStart;

    let gutterW = 1;
    let tmp = line;
    while (tmp >= 10) {
      gutterW += 1;
      tmp = tmp / 10;
    }

    let startCol = col if col > 0 else 1;
    let caretStart = (startCol - 1) as isize;
    let padEnd = caretStart;
    if (padEnd > lineLen) padEnd = lineLen;

    let caretLen: isize = 1;
    if (endLine == line && endCol > startCol) {
      caretLen = (endCol - startCol) as isize;
      if (caretStart < lineLen && caretStart + caretLen > lineLen) {
        caretLen = lineLen - caretStart;
      }
    } else if (endLine > line) {
      caretLen = lineLen - caretStart;
    }
    if (caretLen < 1) caretLen = 1;

    let b = new ByteBuffer(lineLen + gutterW * 3 + padEnd + caretLen + 16);
    // Blank gutter separator line: `   |\n`
    for (let g = 0; g < gutterW; g += 1) b.writeByte(32);
    b.writeString(" |\n" as u8*);
    // Source line: `<ln> | <source>\n`
    b.writeDecimalI32(line);
    b.writeString(" | " as u8*);
    unsafe { if (lineLen > 0) b.writeBytes(((data as usize) + (lineStart as usize)) as u8*, lineLen); }
    b.writeByte(10);
    // Caret underline line: `   | <spaces><^^^...>\n` (UTF-8 codepoint-aware)
    for (let g = 0; g < gutterW; g += 1) b.writeByte(32);
    b.writeString(" | " as u8*);
    for (let k: isize = 0; k < padEnd; k += 1) {
      unsafe { let chByte = data[lineStart + k];
      if ((chByte & 0xC0u8) == 0x80u8) continue;
      if (chByte == 9u8) b.writeByte(9);
      else b.writeByte(32); }
    }
    let cpCarets: isize = 0;
    for (let ci: isize = 0; ci < caretLen; ci += 1) {
      let idx = caretStart + ci;
      unsafe { if (idx < lineLen && (data[lineStart + idx] & 0xC0u8) == 0x80u8) continue; }
      cpCarets += 1;
    }
    if (cpCarets < 1) cpCarets = 1;
    for (let c: isize = 0; c < cpCarets; c += 1) b.writeByte(94); // '^'
    b.writeByte(10);

    let out = b.toView();
    printError(out.data as usize, out.len);
  }

  private emitDiag(file: String, line: i32, col: i32, severity: u8*, msg: String): void {
    this.emitDiagSpan(file, line, col, 0, 0, severity, msg);
  }

  public errorAt(file: String, line: i32, col: i32, msg: String): void {
    this.errorCount += 1;
    this.emitDiag(file, line, col, "error: " as u8*, msg);
  }

  public errorAtFileIdSpan(
    fileId: i32,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    severity: u8*,
    msg: String
  ): void {
    this.errorCount += 1;
    this.emitDiagSpan(this.filePathForId(fileId), line, col, endLine, endCol, severity, msg);
    this.emitSourceSnippet(fileId, line, col, endLine, endCol);
  }

  public errorAtFileIdSpanWithMeta(
    fileId: i32,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    severity: u8*,
    msg: String,
    code: String,
    help: String
  ): void {
    let sev = normalizeSeverityName(String.fromCString(severity as usize));
    let effSev = severity;
    if (sev.startsWith("warning")) {
      if (this.warningsAsErrors) {
        this.errorCount += 1;
        effSev = "error: " as u8*;
      } else {
        this.warningCount += 1;
      }
    } else if (!sev.startsWith("note")) {
      this.errorCount += 1;
    }
    this.emitDiagSpanWithCode(this.filePathForId(fileId), line, col, endLine, endCol, effSev, msg, code, help);
    this.emitSourceSnippet(fileId, line, col, endLine, endCol);
    if (this.format == DIAG_FORMAT_TEXT && help.isValid() && help.len > 0) {
      let out = `  help: ${help}\n`;
      printError(out.data as usize, out.len);
    }
  }

  public warningAt(file: String, line: i32, col: i32, msg: String): void {
    if (this.warningsAsErrors) {
      this.errorCount += 1;
      this.emitDiag(file, line, col, "error: " as u8*, msg);
      return;
    }
    this.warningCount += 1;
    this.emitDiag(file, line, col, "warning: " as u8*, msg);
  }

  public warningAtFileIdSpan(
    fileId: i32,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    msg: String
  ): void {
    let sev = "warning: " as u8*;
    if (this.warningsAsErrors) {
      this.errorCount += 1;
      sev = "error: " as u8*;
    } else {
      this.warningCount += 1;
    }
    this.emitDiagSpan(this.filePathForId(fileId), line, col, endLine, endCol, sev, msg);
    this.emitSourceSnippet(fileId, line, col, endLine, endCol);
  }

  public noteAtFileIdSpan(
    fileId: i32,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    msg: String
  ): void {
    this.emitDiagSpan(this.filePathForId(fileId), line, col, 0, 0, "note: " as u8*, msg);
    this.emitSourceSnippet(fileId, line, col, endLine, endCol);
  }
}

let gDiagRegistry: DiagnosticRegistry? = null;

function diagRegistry(): DiagnosticRegistry {
  let reg = gDiagRegistry ?? new DiagnosticRegistry();
  gDiagRegistry = reg;
  return reg;
}

// Registers a source path (copied) and returns its 1-based id for `AstNode.fileId`.
export function diagRegisterFile(path: String): i32 {
  let reg = diagRegistry();
  return reg.registerFile(path);
}

// Registers the source buffer for a 1-based file id (borrowed; must outlive diagnostics).
export function diagRegisterFileSource(fileId: i32, srcPtr: usize, srcLen: i32): void {
  let reg = diagRegistry();
  reg.registerFileSource(fileId, srcPtr, srcLen);
}

// Prints `<path>:` for a registered file id (no-op for 0 / unknown ids).
export function diagPrintFilePrefix(fileId: i32): void {
  let reg = diagRegistry();
  reg.printFilePrefix(fileId);
}

export function diagErrorCount(): i32 {
  let reg = diagRegistry();
  return reg.errorCount;
}

export function diagCountError(): void {
  let reg = diagRegistry();
  reg.countError();
}

export function diagReset(): void {
  let reg = diagRegistry();
  reg.reset();
}

export function diagErrorAt(file: String, line: i32, col: i32, msg: String): void {
  let reg = diagRegistry();
  reg.errorAt(file, line, col, msg);
}

export function diagWarnAt(file: String, line: i32, col: i32, msg: String): void {
  let reg = diagRegistry();
  reg.warningAt(file, line, col, msg);
}

export function diagErrorAtFileId(fileId: i32, line: i32, col: i32, msg: String): void {
  let reg = diagRegistry();
  reg.errorAtFileIdSpan(fileId, line, col, 0, 0, "error: " as u8*, msg);
}

export function diagErrorAtFileIdSpan(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  msg: String
): void {
  let reg = diagRegistry();
  reg.errorAtFileIdSpan(fileId, line, col, endLine, endCol, "error: " as u8*, msg);
}

export function diagErrorAtFileIdSpanSeverity(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  severity: u8*,
  msg: String
): void {
  let reg = diagRegistry();
  reg.errorAtFileIdSpan(fileId, line, col, endLine, endCol, severity, msg);
}

export function diagWarnAtFileId(fileId: i32, line: i32, col: i32, msg: String): void {
  let reg = diagRegistry();
  reg.warningAtFileIdSpan(fileId, line, col, 0, 0, msg);
}

export function diagWarnAtFileIdSpan(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  msg: String
): void {
  let reg = diagRegistry();
  reg.warningAtFileIdSpan(fileId, line, col, endLine, endCol, msg);
}

export function diagNoteAtFileIdSpan(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  msg: String
): void {
  let reg = diagRegistry();
  reg.noteAtFileIdSpan(fileId, line, col, endLine, endCol, msg);
}

export function diagFilePathForId(fileId: i32): String {
  let reg = diagRegistry();
  return reg.filePathForId(fileId);
}

export function diagWarningCount(): i32 {
  let reg = diagRegistry();
  return reg.warningCount;
}

export function diagSetWarningsAsErrors(enabled: bool): void {
  let reg = diagRegistry();
  reg.warningsAsErrors = enabled;
}

export function diagSetFormat(fmt: i32): void {
  let reg = diagRegistry();
  reg.format = fmt;
}

export function diagGetFormat(): i32 {
  let reg = diagRegistry();
  return reg.format;
}

export function diagFlushStructured(): void {
  let reg = diagRegistry();
  reg.flushStructured();
}

export function diagFormatStructuredToBuffer(b: ByteBuffer): void {
  let reg = diagRegistry();
  reg.formatStructuredInto(b);
}

export function diagErrorWithMeta(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  severity: u8*,
  msg: String,
  code: String,
  help: String
): void {
  let reg = diagRegistry();
  reg.errorAtFileIdSpanWithMeta(fileId, line, col, endLine, endCol, severity, msg, code, help);
}

export function diagErrorWithCode(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  msg: String,
  code: String
): void {
  let reg = diagRegistry();
  reg.errorAtFileIdSpanWithMeta(fileId, line, col, endLine, endCol, "error: " as u8*, msg, code, String.new(0, 0));
}

export function diagAttachCode(code: String): void {
  let reg = diagRegistry();
  reg.attachCode(code);
}

export function diagAttachHelp(help: String): void {
  let reg = diagRegistry();
  reg.attachHelp(help);
}

export function diagAttachRelated(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  msg: String
): void {
  let reg = diagRegistry();
  reg.attachRelated(reg.filePathForId(fileId), line, col, endLine, endCol, msg);
}

export function diagAttachRelatedAt(
  file: String,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  msg: String
): void {
  let reg = diagRegistry();
  reg.attachRelated(file, line, col, endLine, endCol, msg);
}

export function diagAttachFix(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  replacement: String,
  title: String
): void {
  let reg = diagRegistry();
  reg.attachFix(reg.filePathForId(fileId), line, col, endLine, endCol, replacement, title);
}

export function diagAttachFixAt(
  file: String,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  replacement: String,
  title: String
): void {
  let reg = diagRegistry();
  reg.attachFix(file, line, col, endLine, endCol, replacement, title);
}

export function diagClearRecords(): void {
  let reg = diagRegistry();
  reg.clearRecords();
}

export function diagRecordCount(): i32 {
  let reg = diagRegistry();
  return reg.recordCount();
}

export function diagRecordGetFile(idx: i32): String {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return String.new(0, 0);
  return r.file;
}

export function diagRecordGetLine(idx: i32): i32 {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return 0;
  return r.line;
}

export function diagRecordGetCol(idx: i32): i32 {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return 0;
  return r.col;
}

export function diagRecordGetEndLine(idx: i32): i32 {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return 0;
  return r.endLine;
}

export function diagRecordGetEndCol(idx: i32): i32 {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return 0;
  return r.endCol;
}

export function diagRecordGetSeverity(idx: i32): String {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return String.new(0, 0);
  return r.severity;
}

export function diagRecordGetMsg(idx: i32): String {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return String.new(0, 0);
  return r.msg;
}

export function diagRecordGetCode(idx: i32): String {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return String.new(0, 0);
  return r.code;
}

export function diagRecordGetHelp(idx: i32): String {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return String.new(0, 0);
  return r.help;
}

export function diagRecordRelatedCount(idx: i32): i32 {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return 0;
  let n: i32 = 0;
  let rel = r.relatedHead;
  while (rel != null) {
    n += 1;
    rel = rel.next;
  }
  return n;
}

export function diagRecordFixCount(idx: i32): i32 {
  let r = diagRegistry().recordAt(idx);
  if (r == null) return 0;
  let n: i32 = 0;
  let fx = r.fixesHead;
  while (fx != null) {
    n += 1;
    fx = fx.next;
  }
  return n;
}

export function diagError(msg: u8*): void {
  diagErrorAt(String.new(0, 0), 0, 0, String.fromCString(msg as usize));
}
