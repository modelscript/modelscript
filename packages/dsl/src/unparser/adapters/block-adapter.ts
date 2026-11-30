// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SyntaxNode } from "../../utils/cst-facade.js";
import { getNodeChildrenSafe, isNodeHealthy, isNodeMissing, nodeEndOffset, nodeStartOffset } from "../session.js";
import { CstTransaction } from "../transaction.js";

/**
 * Language-agnostic CST adapter for block-structured textual languages
 * (Modelica, SysML v2, OWL 2, OpenSCAD, GenericDSL).
 *
 * Inserts, updates, and deletes statements using CST node spans while remaining resilient
 * when a block's closing delimiter (`}`, `)`, `end`) is missing due to an in-progress edit.
 */
export class CstBlockAdapter {
  /**
   * Inserts `statementText` into a block/body CST node, inheriting indentation from existing
   * sibling statements and anchoring before the closing delimiter (or after the last healthy
   * child if the closing delimiter is `isMissing`).
   */
  static insertStatement(
    tx: CstTransaction,
    blockNode: SyntaxNode,
    statementText: string,
    options?: {
      closingDelimiterTokens?: ReadonlyArray<string> | undefined;
      beforeNode?: SyntaxNode | undefined;
      afterNode?: SyntaxNode | undefined;
    },
  ): void {
    const source = tx.session.text;
    const eol = tx.session.eol;
    const parentIndent = tx.session.lineIndentAt(nodeStartOffset(blockNode));
    const closingSet = new Set(options?.closingDelimiterTokens ?? ["}", ")", "end"]);

    const kids = getNodeChildrenSafe(blockNode);
    const healthyBodyKids = kids.filter(
      (c) =>
        isNodeHealthy(c) &&
        !closingSet.has(c.type) &&
        c.type !== "{" &&
        c.type !== "(" &&
        !closingSet.has(source.slice(nodeStartOffset(c), nodeEndOffset(c)).trim()),
    );
    const stmtIndent =
      healthyBodyKids.length > 0 ? tx.session.lineIndentAt(nodeStartOffset(healthyBodyKids[0]!)) : `${parentIndent}  `;

    const indentedStmt = statementText
      .split(/\r?\n/)
      .map((line) => (line.length > 0 ? `${stmtIndent}${line}` : line))
      .join(eol);

    if (options?.beforeNode) {
      let at = nodeStartOffset(options.beforeNode);
      while (at > 0 && (source[at - 1] === " " || source[at - 1] === "\t")) at--;
      tx.insertAt(at, `${indentedStmt}${eol}`);
      return;
    }

    if (options?.afterNode) {
      let at = nodeEndOffset(options.afterNode);
      while (at < source.length && (source[at] === " " || source[at] === "\t")) at++;
      if (source[at] === "\r") at++;
      if (source[at] === "\n") at++;
      tx.insertAt(at, `${indentedStmt}${eol}`);
      return;
    }

    // Anchor before the closing delimiter if healthy and present
    const lastKid = kids[kids.length - 1];
    if (
      lastKid &&
      !isNodeMissing(lastKid) &&
      (closingSet.has(lastKid.type) ||
        closingSet.has(source.slice(nodeStartOffset(lastKid), nodeEndOffset(lastKid)).trim()))
    ) {
      let at = nodeStartOffset(lastKid);
      while (at > nodeStartOffset(blockNode) && (source[at - 1] === " " || source[at - 1] === "\t")) at--;
      const needsLead = at > 0 && source[at - 1] !== "\n";
      tx.insertAt(at, `${needsLead ? eol : ""}${indentedStmt}${eol}`);
      return;
    }

    // Error-recovered unclosed block: insert after last healthy child (or block end)
    const anchor =
      healthyBodyKids.length > 0
        ? nodeEndOffset(healthyBodyKids[healthyBodyKids.length - 1]!)
        : nodeEndOffset(blockNode);
    tx.insertAt(anchor, `${eol}${indentedStmt}`);
  }

  /**
   * Deletes a statement CST node cleanly:
   * - Consumes an immediately following `;` token when the grammar places `;` outside `stmtNode`.
   * - Deletes the full line (including leading indent and trailing EOL) ONLY when the statement is
   *   the sole content on its spanned line(s).
   * - When sharing a line with sibling statements, block braces, or trailing comments, deletes only
   *   the statement's intra-line span without swallowing line breaks or enclosing delimiters.
   */
  static deleteStatement(
    tx: CstTransaction,
    stmtNode: SyntaxNode,
    options?: { consumeTrailingSemicolon?: boolean | undefined },
  ): void {
    const source = tx.session.text;
    const rawStart = nodeStartOffset(stmtNode);
    let stmtEnd = nodeEndOffset(stmtNode);

    if (options?.consumeTrailingSemicolon !== false) {
      const ownText = source.slice(rawStart, stmtEnd).trimEnd();
      if (!ownText.endsWith(";") && !ownText.endsWith("}")) {
        let scan = stmtEnd;
        while (scan < source.length) {
          const ch = source[scan];
          if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
            scan++;
            continue;
          }
          if (ch === "/" && source[scan + 1] === "*") {
            const closeIdx = source.indexOf("*/", scan + 2);
            if (closeIdx === -1) break;
            scan = closeIdx + 2;
            continue;
          }
          break;
        }
        if (scan < source.length && source[scan] === ";") {
          stmtEnd = scan + 1;
        }
      }
    }

    let leadStart = rawStart;
    while (leadStart > 0 && (source[leadStart - 1] === " " || source[leadStart - 1] === "\t")) {
      leadStart--;
    }
    const atLineStart = leadStart === 0 || source[leadStart - 1] === "\n";

    let trailEnd = stmtEnd;
    while (trailEnd < source.length && (source[trailEnd] === " " || source[trailEnd] === "\t")) {
      trailEnd++;
    }
    const atLineEnd = trailEnd === source.length || source[trailEnd] === "\r" || source[trailEnd] === "\n";

    if (atLineStart && atLineEnd) {
      let end = trailEnd;
      if (source[end] === "\r") end++;
      if (source[end] === "\r") end++;
      if (source[end] === "\n") end++;
      tx.deleteRange(leadStart, end);
      return;
    }

    // Shared line: keep leading indent (if code/comment remains after) and keep EOL (if code precedes)
    if (trailEnd > stmtEnd && !atLineEnd) {
      tx.deleteRange(rawStart, trailEnd);
      return;
    }
    if (!atLineStart && leadStart < rawStart) {
      tx.deleteRange(leadStart, stmtEnd);
      return;
    }
    tx.deleteRange(rawStart, stmtEnd);
  }
}
