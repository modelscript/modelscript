// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured compiler diagnostics (`file:line:col: error: ...`).
import { alloc } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/io";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { StringView } from "@modelscript/std/text/string-view";

class DiagnosticRegistry {
  public errorCount: i32;
  public warningCount: i32;
  public warningsAsErrors: bool;
  private files: Vector<StringView>;

  constructor() {
    this.errorCount = 0;
    this.warningCount = 0;
    this.warningsAsErrors = false;
    this.files = new Vector<StringView>(16);
  }

  public registerFile(path: StringView): i32 {
    let copy = alloc(path.len + 1) as u8*;
    copyBytes(copy as usize, path.data as usize, path.len);
    copy[path.len] = 0 as u8;
    let files: Vector<StringView> = this.files;
    files.push(StringView.fromBytes(copy, path.len));
    return files.len as i32;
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

  private emitDiag(file: StringView, line: i32, col: i32, severity: u8*, msg: StringView): void {
    this.emitDiagSpan(file, line, col, 0, 0, severity, msg);
  }

  public errorAt(file: StringView, line: i32, col: i32, msg: StringView): void {
    this.errorCount += 1;
    this.emitDiag(file, line, col, "error: " as u8*, msg);
  }

  public errorAtSpan(
    file: StringView,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    severity: u8*,
    msg: StringView
  ): void {
    this.errorCount += 1;
    this.emitDiagSpan(file, line, col, endLine, endCol, severity, msg);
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

  public warningAtSpan(
    file: StringView,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    msg: StringView
  ): void {
    if (this.warningsAsErrors) {
      this.errorCount += 1;
      this.emitDiagSpan(file, line, col, endLine, endCol, "error: " as u8*, msg);
      return;
    }
    this.warningCount += 1;
    this.emitDiagSpan(file, line, col, endLine, endCol, "warning: " as u8*, msg);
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
  reg.errorAt(reg.filePathForId(fileId), line, col, msg);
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
  reg.errorAtSpan(reg.filePathForId(fileId), line, col, endLine, endCol, "error: " as u8*, msg);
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
  reg.errorAtSpan(reg.filePathForId(fileId), line, col, endLine, endCol, severity, msg);
}

export function diagWarnAtFileId(fileId: i32, line: i32, col: i32, msg: StringView): void {
  let reg = diagRegistry();
  reg.warningAt(reg.filePathForId(fileId), line, col, msg);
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
  reg.warningAtSpan(reg.filePathForId(fileId), line, col, endLine, endCol, msg);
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
