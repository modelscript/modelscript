// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured lint auto-fix engine (`msc lint [--fix] [--dry-run] [--rule=<id>] [--disable-rule=<id>] [--warn-strict]`).
// Provides reusable `LintFix` / `LintFixList` APIs for both the CLI driver (`main.ms`)
// and LSP quick-fix code actions (`lsp/providers.ms`) without duplicating AST traversal.
import { alloc } from "@modelscript/std/mem/arena";
import { readFileToStringView, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind, astPoolInit } from "../ir/ast";
import {
  diagError,
  diagErrorCount,
  diagFilePathForId,
  diagFlushStructured,
  diagRegisterFile,
  diagRegisterFileSource,
} from "../diag";
import { aotGlrLastArena, ensureAotTablesLoaded, parseWithAot } from "../parse/driver";
import { setLowerFileId } from "../syntax/helpers";
import { lowerGlrCstToAst } from "../syntax/lower";
import {
  LINT_FIX_LET_TO_CONST,
  LINT_FIX_NONE,
  LINT_FIX_REMOVE_DOUBLE_BANG,
  LINT_FIX_REMOVE_IMPORT,
  LINT_FIX_REMOVE_SELF_ASSIGN,
  LINT_FIX_SIMPLIFY_BOOL_CMP_LHS,
  LINT_FIX_SIMPLIFY_BOOL_CMP_RHS,
  LINT_FIX_UNWRAP_CAST,
  LintFinding,
  collectLintFindings,
  lintRuleCode,
  setLintRuleFilter,
  setLintStrict,
} from "./lint";

export class LintFix {
  fileId: i32;
  ruleCode: String;
  startLine: i32;
  startCol: i32;
  endLine: i32;
  endCol: i32;
  replacement: String;
  message: String;
  isSafe: bool;
  next: LintFix?;
}

export class LintFixList {
  head: LintFix?;
  tail: LintFix?;
  count: i32;

  constructor() {
    this.head = null;
    this.tail = null;
    this.count = 0;
  }

  public push(fix: LintFix): void {
    fix.next = null;
    let tail = this.tail;
    if (tail == null) {
      this.head = fix;
      this.tail = fix;
    } else {
      tail.next = fix;
      this.tail = fix;
    }
    this.count += 1;
  }

  public at(idx: i32): LintFix? {
    if (idx < 0 || idx >= this.count) return null;
    let cur = this.head;
    let i = 0;
    while (cur != null) {
      if (i == idx) return cur;
      cur = cur.next;
      i += 1;
    }
    return null;
  }
}

class ResolvedEdit {
  startOff: i32;
  endOff: i32;
  fix: LintFix;
}

let gLastLintFixCount: i32 = 0;

export function getLastLintFixCount(): i32 {
  return gLastLintFixCount;
}

function isIdentByte(b: u8): bool {
  let c = b as i32;
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95;
}

function isWsByte(b: u8): bool {
  return b == (' ' as u8) || b == ('\t' as u8);
}

function isLineEndByte(b: u8): bool {
  return b == ('\n' as u8) || b == ('\r' as u8);
}

function lineColToOffset(src: String, line: i32, col: i32): i32 {
  if (!src.isValid() || src.len <= 0 || line <= 0 || col <= 0) return -1;
  let data = src.data;
  let n = src.len as i32;
  let curLine = 1;
  let i = 0;
  while (curLine < line && i < n) {
    unsafe { if (data[i] == ('\n' as u8)) curLine += 1; }
    i += 1;
  }
  if (curLine != line) return -1;
  let off = i + (col - 1);
  if (off < 0) off = 0;
  if (off > n) off = n;
  return off;
}

function offsetToLineCol(src: String, off: i32, outLine: i32*, outCol: i32*): void {
  let data = src.data;
  let n = src.len as i32;
  let target = off;
  if (target < 0) target = 0;
  if (target > n) target = n;
  let ln = 1;
  let cl = 1;
  for (let i = 0; i < target; i += 1) {
    unsafe { if (data[i] == ('\n' as u8)) {
      ln += 1;
      cl = 1;
    } else {
      cl += 1;
    } }
  }
  unsafe { outLine[0] = ln;
  outCol[0] = cl; }
}

function lineStartOffset(data: u8*, pos: i32): i32 {
  let i = pos;
  unsafe { while (i > 0 && data[i - 1] != ('\n' as u8)) i -= 1; }
  return i;
}

function lineEndWithNewlineOffset(data: u8*, n: i32, pos: i32): i32 {
  let i = pos;
  unsafe { while (i < n && data[i] != ('\n' as u8)) i += 1;
  if (i < n && data[i] == ('\n' as u8)) i += 1; }
  return i;
}

function matchLitAt(data: u8*, n: i32, pos: i32, lit: String): bool {
  let len = lit.len as i32;
  if (pos < 0 || pos + len > n) return false;
  for (let i = 0; i < len; i += 1) {
    unsafe { if (data[pos + i] != lit.data[i]) return false; }
  }
  return true;
}

function matchKeywordAt(data: u8*, n: i32, pos: i32, kw: String): bool {
  if (!matchLitAt(data, n, pos, kw)) return false;
  unsafe { if (pos > 0 && isIdentByte(data[pos - 1])) return false; }
  let after = pos + (kw.len as i32);
  unsafe { if (after < n && isIdentByte(data[after])) return false; }
  return true;
}

function skipSimpleExprBackward(data: u8*, endPos: i32): i32 {
  let i = endPos;
  unsafe { while (i > 0 && isWsByte(data[i - 1])) i -= 1; }
  if (i <= 0) return -1;
  while (i > 0) {
    unsafe { let ch = data[i - 1];
    if (ch == (')' as u8)) {
      let depth = 1;
      i -= 1;
      while (i > 0 && depth > 0) {
        i -= 1;
        if (data[i] == (')' as u8)) depth += 1;
        else if (data[i] == ('(' as u8)) depth -= 1;
      }
      if (depth != 0) return -1;
      // Allow callee name before `(`.
      if (i > 0 && isIdentByte(data[i - 1])) {
        while (i > 0 && isIdentByte(data[i - 1])) i -= 1;
        if (i > 0 && data[i - 1] == ('.' as u8)) {
          i -= 1;
          continue;
        }
      }
      break;
    } else if (isIdentByte(ch)) {
      while (i > 0 && isIdentByte(data[i - 1])) i -= 1;
      if (i > 0 && data[i - 1] == ('.' as u8)) {
        i -= 1;
        continue;
      }
      break;
    } else {
      return -1;
    } }
  }
  return i;
}

function skipSimpleExprForward(data: u8*, n: i32, startPos: i32): i32 {
  let i = startPos;
  unsafe { while (i < n && isWsByte(data[i])) i += 1; }
  if (i >= n) return -1;
  unsafe { if (data[i] == ('(' as u8)) {
    let depth = 1;
    i += 1;
    while (i < n && depth > 0) {
      if (data[i] == ('(' as u8)) depth += 1;
      else if (data[i] == (')' as u8)) depth -= 1;
      i += 1;
    }
    if (depth != 0) return -1;
    return i;
  }
  if (isIdentByte(data[i])) {
    while (i < n && isIdentByte(data[i])) i += 1;
    while (i < n) {
      if (data[i] == ('.' as u8)) {
        i += 1;
        if (i >= n || !isIdentByte(data[i])) break;
        while (i < n && isIdentByte(data[i])) i += 1;
      } else if (data[i] == ('(' as u8)) {
        let depth = 1;
        i += 1;
        while (i < n && depth > 0) {
          if (data[i] == ('(' as u8)) depth += 1;
          else if (data[i] == (')' as u8)) depth -= 1;
          i += 1;
        }
        if (depth != 0) return -1;
      } else {
        break;
      }
    }
    return i;
  } }
  return -1;
}

function needsParensForNegation(node: AstNode?): bool {
  if (node == null) return true;
  let k = node.kind;
  return !(
    k == NodeKind.Ident ||
    k == NodeKind.Member ||
    k == NodeKind.OptMember ||
    k == NodeKind.Call ||
    k == NodeKind.Index ||
    k == NodeKind.Bool ||
    k == NodeKind.Unary
  );
}

function makeFixFromOffsets(
  src: String,
  fileId: i32,
  ruleNum: i32,
  startOff: i32,
  endOff: i32,
  replacement: String,
  message: String,
  isSafe: bool
): LintFix? {
  if (startOff < 0 || endOff < startOff || endOff > (src.len as i32)) return null;
  unsafe { let slBuf = alloc(8) as i32*;
  let scBuf = ((slBuf as usize) + 4) as i32*;
  offsetToLineCol(src, startOff, slBuf, scBuf);
  let sl = slBuf[0];
  let sc = scBuf[0];
  offsetToLineCol(src, endOff, slBuf, scBuf);
  let el = slBuf[0];
  let ec = scBuf[0];
  return LintFix {
    fileId: fileId,
    ruleCode: lintRuleCode(ruleNum),
    startLine: sl,
    startCol: sc,
    endLine: el,
    endCol: ec,
    replacement: replacement,
    message: message,
    isSafe: isSafe,
    next: null,
  }; }
}

function hasExistingFixAtSpan(fixes: LintFixList, fileId: i32, ruleCode: String, startLine: i32, startCol: i32): bool {
  let cur = fixes.head;
  while (cur != null) {
    if (
      cur.fileId == fileId &&
      cur.startLine == startLine &&
      cur.startCol == startCol &&
      cur.ruleCode.equals(ruleCode)
    ) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function buildFixForFinding(f: LintFinding, src: String): LintFix? {
  if (!src.isValid() || src.len <= 0) return null;
  let data = src.data;
  let n = src.len as i32;
  let node = f.node;
  if (node == null) return null;

  switch (f.fixKind) {
    case LINT_FIX_REMOVE_IMPORT: {
      let imp = f.auxNode ?? node;
      let startOff = lineColToOffset(src, imp.line, imp.col);
      if (startOff < 0) return null;
      let ls = lineStartOffset(data, startOff);
      let le = lineEndWithNewlineOffset(data, n, startOff);
      // Only safely auto-remove single-line import statements with nothing else on the line.
      let semiSeen = false;
      for (let i = ls; i < startOff; i += 1) {
        unsafe { if (!isWsByte(data[i])) return null; }
      }
      for (let i = ls; i < le; i += 1) {
        unsafe { if (data[i] == (';' as u8)) {
          semiSeen = true;
          for (let j = i + 1; j < le; j += 1) {
            if (!isWsByte(data[j]) && !isLineEndByte(data[j])) return null;
          }
          break;
        } }
      }
      if (!semiSeen) return null;
      return makeFixFromOffsets(src, f.fileId, f.ruleNum, ls, le, "", "remove unused import", true);
    }

    case LINT_FIX_LET_TO_CONST: {
      let off = lineColToOffset(src, node.line, node.col);
      if (off < 0) return null;
      let scan = off;
      let limit = off + 128;
      if (limit > n) limit = n;
      unsafe { while (scan < limit && data[scan] != ('\n' as u8)) {
        if (matchKeywordAt(data, n, scan, "let")) {
          let after = scan + 3;
          if (after < n && isWsByte(data[after])) {
            return makeFixFromOffsets(src, f.fileId, f.ruleNum, scan, after, "const", "replace 'let' with 'const'", true);
          }
        }
        scan += 1;
      } }
      return null;
    }

    case LINT_FIX_UNWRAP_CAST: {
      let asOff = lineColToOffset(src, node.line, node.col);
      if (asOff < 0 || !matchKeywordAt(data, n, asOff, "as")) return null;
      let cutStart = asOff;
      unsafe { while (cutStart > 0 && isWsByte(data[cutStart - 1])) cutStart -= 1; }
      let p = asOff + 2;
      unsafe { while (p < n && isWsByte(data[p])) p += 1;
      if (p >= n || !isIdentByte(data[p])) return null;
      while (p < n && isIdentByte(data[p])) p += 1; }
      return makeFixFromOffsets(src, f.fileId, f.ruleNum, cutStart, p, "", "remove redundant cast", true);
    }

    case LINT_FIX_REMOVE_SELF_ASSIGN: {
      let stmt = f.auxNode ?? node;
      let off = lineColToOffset(src, stmt.line, stmt.col);
      if (off < 0) return null;
      let ls = lineStartOffset(data, off);
      let le = lineEndWithNewlineOffset(data, n, off);
      // Verify the statement occupies its own single line ending with `;`.
      for (let i = ls; i < off; i += 1) {
        unsafe { if (!isWsByte(data[i])) return null; }
      }
      let semiIdx = -1;
      let eqIdx = -1;
      for (let i = ls; i < le; i += 1) {
        unsafe { if (data[i] == ('=' as u8) && eqIdx < 0) eqIdx = i;
        if (data[i] == (';' as u8)) {
          semiIdx = i;
          break;
        } }
      }
      if (eqIdx < 0 || semiIdx < 0) return null;
      for (let i = semiIdx + 1; i < le; i += 1) {
        unsafe { if (!isWsByte(data[i]) && !isLineEndByte(data[i])) return null; }
      }
      return makeFixFromOffsets(src, f.fileId, f.ruleNum, ls, le, "", "remove self-assignment", true);
    }

    case LINT_FIX_SIMPLIFY_BOOL_CMP_RHS: {
      let opOff = lineColToOffset(src, node.line, node.col);
      if (opOff < 0) return null;
      let opLen = 0;
      if (matchLitAt(data, n, opOff, "==")) opLen = 2;
      else if (matchLitAt(data, n, opOff, "!=")) opLen = 2;
      else return null;
      let p = opOff + opLen;
      unsafe { while (p < n && isWsByte(data[p])) p += 1; }
      let litLen = 0;
      if (matchKeywordAt(data, n, p, "true")) litLen = 4;
      else if (matchKeywordAt(data, n, p, "false")) litLen = 5;
      else return null;
      let cmpEnd = p + litLen;
      if (!f.fixNegate) {
        let cutStart = opOff;
        unsafe { while (cutStart > 0 && isWsByte(data[cutStart - 1])) cutStart -= 1; }
        return makeFixFromOffsets(src, f.fileId, f.ruleNum, cutStart, cmpEnd, "", "remove redundant boolean comparison", true);
      }
      let lhsStart = skipSimpleExprBackward(data, opOff);
      if (lhsStart < 0) return null;
      let lhsEnd = opOff;
      unsafe { while (lhsEnd > lhsStart && isWsByte(data[lhsEnd - 1])) lhsEnd -= 1; }
      if (lhsEnd <= lhsStart) return null;
      let lhsView = String.new((data as usize) + (lhsStart as usize), (lhsEnd - lhsStart) as isize);
      let rep = `!${lhsView}`;
      if (needsParensForNegation(f.auxNode)) rep = `!(${lhsView})`;
      return makeFixFromOffsets(src, f.fileId, f.ruleNum, lhsStart, cmpEnd, rep, "simplify redundant boolean comparison", true);
    }

    case LINT_FIX_SIMPLIFY_BOOL_CMP_LHS: {
      let opOff = lineColToOffset(src, node.line, node.col);
      if (opOff < 0) return null;
      let opLen = 0;
      if (matchLitAt(data, n, opOff, "==")) opLen = 2;
      else if (matchLitAt(data, n, opOff, "!=")) opLen = 2;
      else return null;
      let p = opOff;
      unsafe { while (p > 0 && isWsByte(data[p - 1])) p -= 1; }
      let cmpStart = -1;
      if (p >= 4 && matchKeywordAt(data, n, p - 4, "true")) cmpStart = p - 4;
      else if (p >= 5 && matchKeywordAt(data, n, p - 5, "false")) cmpStart = p - 5;
      else return null;
      let rhsStart = opOff + opLen;
      unsafe { while (rhsStart < n && isWsByte(data[rhsStart])) rhsStart += 1; }
      if (!f.fixNegate) {
        return makeFixFromOffsets(src, f.fileId, f.ruleNum, cmpStart, rhsStart, "", "remove redundant boolean comparison", true);
      }
      let rhsEnd = skipSimpleExprForward(data, n, rhsStart);
      if (rhsEnd < 0 || rhsEnd <= rhsStart) return null;
      let rhsView = String.new((data as usize) + (rhsStart as usize), (rhsEnd - rhsStart) as isize);
      let rep = `!${rhsView}`;
      if (needsParensForNegation(f.auxNode)) rep = `!(${rhsView})`;
      return makeFixFromOffsets(src, f.fileId, f.ruleNum, cmpStart, rhsEnd, rep, "simplify redundant boolean comparison", true);
    }

    case LINT_FIX_REMOVE_DOUBLE_BANG: {
      let off = lineColToOffset(src, node.line, node.col);
      unsafe { if (off < 0 || off >= n || data[off] != ('!' as u8)) return null; }
      let p = off + 1;
      unsafe { while (p < n && isWsByte(data[p])) p += 1;
      if (p >= n || data[p] != ('!' as u8)) return null; }
      let endOff = p + 1;
      return makeFixFromOffsets(src, f.fileId, f.ruleNum, off, endOff, "", "remove redundant double negation '!!'", true);
    }

    default:
      return null;
  }
}

function collectFixesFromFindings(findings: LintFinding?, fileId: i32, src: String): LintFixList {
  let list = new LintFixList();
  let cur = findings;
  while (cur != null) {
    if (cur.fixKind != LINT_FIX_NONE && (fileId <= 0 || cur.fileId == fileId)) {
      let fix = buildFixForFinding(cur, src);
      if (fix != null) {
        if (!hasExistingFixAtSpan(list, fix.fileId, fix.ruleCode, fix.startLine, fix.startCol)) {
          list.push(fix);
        }
      }
    }
    cur = cur.next;
  }
  gLastLintFixCount = list.count;
  return list;
}

export function collectLintFixesForSource(prog: AstNode?, fileId: i32, src: String): LintFixList {
  if (prog == null || !src.isValid() || src.len <= 0) {
    gLastLintFixCount = 0;
    return new LintFixList();
  }
  let findings = collectLintFindings(prog, false);
  return collectFixesFromFindings(findings, fileId, src);
}

export function collectLintFixesForFile(prog: AstNode?, fileId: i32): LintFixList {
  if (prog == null || fileId <= 0) {
    gLastLintFixCount = 0;
    return new LintFixList();
  }
  let path = diagFilePathForId(fileId);
  if (!path.isValid() || path.len <= 0) {
    gLastLintFixCount = 0;
    return new LintFixList();
  }
  let src = readFileToStringView(path);
  if (!src.isValid() || src.len <= 0) {
    gLastLintFixCount = 0;
    return new LintFixList();
  }
  return collectLintFixesForSource(prog, fileId, src);
}

export function applyLintFixes(src: String, fixes: LintFixList): String {
  if (!src.isValid() || fixes.count <= 0) return src;
  let n = src.len as i32;
  let cap = fixes.count;
  let edits = alloc((cap as usize) * (sizeof(ResolvedEdit) as usize)) as usize;
  let editSz = sizeof(ResolvedEdit) as usize;
  let count = 0;

  let cur = fixes.head;
  while (cur != null) {
    let sOff = lineColToOffset(src, cur.startLine, cur.startCol);
    let eOff = lineColToOffset(src, cur.endLine, cur.endCol);
    if (sOff >= 0 && eOff >= sOff && eOff <= n) {
      unsafe { let slot = (edits + ((count as usize) * editSz)) as ResolvedEdit;
      slot.startOff = sOff;
      slot.endOff = eOff;
      slot.fix = cur; }
      count += 1;
    }
    cur = cur.next;
  }

  if (count <= 0) return src;

  // Insertion sort by `(startOff, endOff)` ascending.
  for (let i = 1; i < count; i += 1) {
    unsafe { let curSlot = (edits + ((i as usize) * editSz)) as ResolvedEdit;
    let keyS = curSlot.startOff;
    let keyE = curSlot.endOff;
    let keyF = curSlot.fix;
    let j = i - 1;
    while (j >= 0) {
      let prevSlot = (edits + ((j as usize) * editSz)) as ResolvedEdit;
      if (prevSlot.startOff < keyS || (prevSlot.startOff == keyS && prevSlot.endOff <= keyE)) {
        break;
      }
      let nextSlot = (edits + (((j + 1) as usize) * editSz)) as ResolvedEdit;
      nextSlot.startOff = prevSlot.startOff;
      nextSlot.endOff = prevSlot.endOff;
      nextSlot.fix = prevSlot.fix;
      j -= 1;
    }
    let insSlot = (edits + (((j + 1) as usize) * editSz)) as ResolvedEdit;
    insSlot.startOff = keyS;
    insSlot.endOff = keyE;
    insSlot.fix = keyF; }
  }

  // Single-pass forward build skipping overlapping edits.
  let out = new ByteBuffer((n as isize) + 64);
  let srcData = src.data as usize;
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    unsafe { let ed = (edits + ((i as usize) * editSz)) as ResolvedEdit;
    if (ed.startOff < cursor) continue;
    if (ed.startOff > cursor) {
      out.writeBytes((srcData + (cursor as usize)) as u8*, (ed.startOff - cursor) as isize);
    }
    let rep = ed.fix.replacement;
    if (rep.isValid() && rep.len > 0) {
      out.writeBytes(rep.data, rep.len);
    }
    cursor = ed.endOff; }
  }
  if (cursor < n) {
    unsafe { out.writeBytes((srcData + (cursor as usize)) as u8*, (n - cursor) as isize); }
  }
  return out.toView();
}

function findEntryFileId(prog: AstNode, inPath: String): i32 {
  let decl = prog.firstChild;
  while (decl != null) {
    if (decl.fileId > 0) {
      let p = diagFilePathForId(decl.fileId);
      if (p.isValid() && p.equals(inPath)) return decl.fileId;
    }
    decl = decl.next;
  }
  return 1;
}

function writeDryRunPreview(path: String, fixes: LintFixList): void {
  let cur = fixes.head;
  while (cur != null) {
    let line = `would fix [${cur.ruleCode}] ${path}:${cur.startLine}:${cur.startCol}-${cur.endLine}:${cur.endCol}: ${cur.message} -> "${cur.replacement}"\n`;
    print(line.data as usize, line.len);
    cur = cur.next;
  }
}

export function runLintCli(
  inPath: String,
  fixMode: bool,
  dryRunMode: bool,
  ruleFilter: String,
  disableRuleFilter: String,
  strictMode: bool
): i32 {
  setLintRuleFilter(ruleFilter, disableRuleFilter);
  setLintStrict(strictMode);
  astPoolInit();
  let src = readFileToStringView(inPath);
  if (!src.isValid() || src.len <= 0) {
    diagError("failed to read file for lint");
    diagFlushStructured();
    return 2;
  }
  if (!ensureAotTablesLoaded()) {
    diagError("failed to load grammar tables for lint");
    diagFlushStructured();
    return 2;
  }
  let entryFid = diagRegisterFile(inPath);
  diagRegisterFileSource(entryFid, src.data as usize, src.len as i32);
  let rootId = parseWithAot(src);
  if (rootId < 0) {
    diagError("failed to parse file for lint");
    diagFlushStructured();
    return 2;
  }
  setLowerFileId(entryFid);
  let prog = lowerGlrCstToAst(aotGlrLastArena(), rootId, src.data as usize);
  let findings = collectLintFindings(prog, true);
  let fixes = collectFixesFromFindings(findings, entryFid, src);

  if (dryRunMode) {
    if (fixes.count > 0) {
      writeDryRunPreview(inPath, fixes);
      let sum = `dry-run: ${fixes.count} fix(es) available for ${inPath} (no files modified)\n`;
      print(sum.data as usize, sum.len);
    } else {
      let sum = `dry-run: 0 auto-fixable lint warnings in ${inPath}\n`;
      print(sum.data as usize, sum.len);
    }
    diagFlushStructured();
    return 0;
  }

  if (fixMode) {
    if (fixes.count > 0 && src.isValid() && src.len > 0) {
      let updated = applyLintFixes(src, fixes);
      let wr = writeFile(inPath.data as usize, inPath.len, updated.data as usize, updated.len);
      if (wr < 0) {
        let err = `error: failed to write fixed file '${inPath}'\n`;
        printError(err.data as usize, err.len);
        diagFlushStructured();
        return 3;
      }
      let sum = `applied ${fixes.count} fix(es) to ${inPath}\n`;
      print(sum.data as usize, sum.len);
    } else {
      let sum = `no auto-fixable lint warnings in ${inPath}\n`;
      print(sum.data as usize, sum.len);
    }
    diagFlushStructured();
    return 0;
  }

  diagFlushStructured();
  if (diagErrorCount() > 0) return 2;
  return 0;
}
