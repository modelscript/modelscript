// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured compiler diagnostics (`file:line:col: error: ...`).
import { alloc } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/io";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";

class DiagnosticRegistry {
  public errorCount: i32;
  public warningCount: i32;
  public warningsAsErrors: bool;
  private files: Vector<StringView>;
  private fileSources: Vector<StringView>;

  constructor() {
    this.errorCount = 0;
    this.warningCount = 0;
    this.warningsAsErrors = false;
    this.files = new Vector<StringView>(16);
    this.fileSources = new Vector<StringView>(16);
  }

  public registerFile(path: StringView): i32 {
    let copy = alloc(path.len + 1) as u8*;
    copyBytes(copy as usize, path.data as usize, path.len);
    copy[path.len] = 0 as u8;
    let files: Vector<StringView> = this.files;
    files.push(StringView.fromBytes(copy, path.len));
    return files.len as i32;
  }

  // Stores a borrowed view of the file's source buffer (kept alive by the loader/AST).
  public registerFileSource(fileId: i32, srcPtr: usize, srcLen: i32): void {
    if (fileId <= 0 || srcPtr == 0 || srcLen <= 0) return;
    let sources: Vector<StringView> = this.fileSources;
    let idx = (fileId - 1) as isize;
    while (sources.len <= idx) {
      sources.push(StringView.new(0, 0));
    }
    sources.setUnchecked(idx, StringView.new(srcPtr, srcLen as isize));
  }

  public fileSourceForId(fileId: i32): StringView {
    let sources: Vector<StringView> = this.fileSources;
    let idx = (fileId - 1) as isize;
    if (idx >= 0 && idx < sources.len) return sources.getUnchecked(idx);
    return StringView.new(0, 0);
  }

  public filePathForId(fileId: i32): StringView {
    let files: Vector<StringView> = this.files;
    let idx = (fileId - 1) as isize;
    if (idx >= 0 && idx < files.len) return files.getUnchecked(idx);
    return StringView.new(0, 0);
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
    this.warningsAsErrors = false;
  }

  private emitDiagSpan(
    file: StringView,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    severity: u8*,
    msg: StringView
  ): void {
    let prefix: StringView = "";
    if (file.isValid() && file.len > 0) prefix = `${file}:`;
    let loc: StringView = "";
    if (line > 0) {
      if (endLine > 0 && endCol > 0) {
        loc = `${line}:${col}-${endLine}:${endCol}: `;
      } else {
        loc = `${line}:${col}: `;
      }
    }
    let sev = StringView.fromCString(severity as usize);
    let safeMsg: StringView = msg if (msg.isValid() && msg.len > 0) else "";
    let out = `${prefix}${loc}${sev}${safeMsg}\n`;
    printError(out.data as usize, out.len);
  }

  private emitSourceSnippet(fileId: i32, line: i32, col: i32, endLine: i32, endCol: i32): void {
    if (line <= 0) return;
    let src = this.fileSourceForId(fileId);
    if (!src.isValid() || src.len <= 0) return;
    let data = src.data;
    let n = src.len;
    let curLine = 1;
    let i: isize = 0;
    while (curLine < line && i < n) {
      if (data[i] == 10u8) curLine += 1;
      i += 1;
    }
    if (curLine != line) return;
    let lineStart = i;
    while (i < n && data[i] != 10u8) i += 1;
    let lineEnd = i;
    while (lineEnd > lineStart && (data[lineEnd - 1] == 13u8 || data[lineEnd - 1] == 10u8)) {
      lineEnd -= 1;
    }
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
    if (lineLen > 0) b.writeBytes(((data as usize) + (lineStart as usize)) as u8*, lineLen);
    b.writeByte(10);
    // Caret underline line: `   | <spaces><^^^...>\n`
    for (let g = 0; g < gutterW; g += 1) b.writeByte(32);
    b.writeString(" | " as u8*);
    for (let k: isize = 0; k < padEnd; k += 1) {
      if (data[lineStart + k] == 9u8) b.writeByte(9);
      else b.writeByte(32);
    }
    for (let c: isize = 0; c < caretLen; c += 1) b.writeByte(94); // '^'
    b.writeByte(10);

    let out = b.toView();
    printError(out.data as usize, out.len);
  }

  private emitDiag(file: StringView, line: i32, col: i32, severity: u8*, msg: StringView): void {
    this.emitDiagSpan(file, line, col, 0, 0, severity, msg);
  }

  public errorAt(file: StringView, line: i32, col: i32, msg: StringView): void {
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
    msg: StringView
  ): void {
    this.errorCount += 1;
    this.emitDiagSpan(this.filePathForId(fileId), line, col, endLine, endCol, severity, msg);
    this.emitSourceSnippet(fileId, line, col, endLine, endCol);
  }

  public warningAt(file: StringView, line: i32, col: i32, msg: StringView): void {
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
    msg: StringView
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
    msg: StringView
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
export function diagRegisterFile(path: StringView): i32 {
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

export function diagErrorAt(file: StringView, line: i32, col: i32, msg: StringView): void {
  let reg = diagRegistry();
  reg.errorAt(file, line, col, msg);
}

export function diagWarnAt(file: StringView, line: i32, col: i32, msg: StringView): void {
  let reg = diagRegistry();
  reg.warningAt(file, line, col, msg);
}

export function diagErrorAtFileId(fileId: i32, line: i32, col: i32, msg: StringView): void {
  let reg = diagRegistry();
  reg.errorAtFileIdSpan(fileId, line, col, 0, 0, "error: " as u8*, msg);
}

export function diagErrorAtFileIdSpan(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  msg: StringView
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
  msg: StringView
): void {
  let reg = diagRegistry();
  reg.errorAtFileIdSpan(fileId, line, col, endLine, endCol, severity, msg);
}

export function diagWarnAtFileId(fileId: i32, line: i32, col: i32, msg: StringView): void {
  let reg = diagRegistry();
  reg.warningAtFileIdSpan(fileId, line, col, 0, 0, msg);
}

export function diagWarnAtFileIdSpan(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  msg: StringView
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
  msg: StringView
): void {
  let reg = diagRegistry();
  reg.noteAtFileIdSpan(fileId, line, col, endLine, endCol, msg);
}

export function diagFilePathForId(fileId: i32): StringView {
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

export function diagError(msg: u8*): void {
  diagErrorAt(StringView.new(0, 0), 0, 0, StringView.fromCString(msg as usize));
}
