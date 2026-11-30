// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Point, SyntaxNode } from "../utils/cst-facade.js";
import type {
  ChildDeletion,
  ChildInsertion,
  CstPatch,
  CstTextEdit,
  UnparseOptions,
  UnparsePosition,
  UnparseRange,
  UnparseResult,
} from "./types.js";

export type SyncTargetHandler = (
  root: SyntaxNode,
  targetSource: string,
  sourceNode: { name?: string; attributes?: { name: string; value?: unknown }[]; [key: string]: unknown },
) => { startIndex: number; endIndex: number; newText: string }[];

const SYNC_TARGET_HANDLERS = new Map<string, SyncTargetHandler>();

/**
 * Registers a custom CST synchronization handler for a target language.
 */
export function registerSyncTargetHandler(lang: string, handler: SyncTargetHandler): void {
  SYNC_TARGET_HANDLERS.set(lang.toLowerCase(), handler);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Converts a CST Point ({ row, column }) to an LSP UnparsePosition ({ line, character }).
 */
export function pointToPosition(point: Point): UnparsePosition {
  return {
    line: point.row,
    character: point.column,
  };
}

/**
 * Converts a SyntaxNode's start and end positions to an LSP UnparseRange.
 */
export function nodeToRange(node: SyntaxNode): UnparseRange {
  return {
    start: pointToPosition(node.startPosition),
    end: pointToPosition(node.endPosition),
  };
}

/**
 * Creates an LSP-compatible replacement TextEdit for a SyntaxNode.
 */
export function createReplaceEdit(node: SyntaxNode, newText: string): CstTextEdit {
  return {
    range: nodeToRange(node),
    newText,
  };
}

/**
 * Creates an LSP-compatible insertion TextEdit at a Point or Position.
 */
export function createInsertEdit(pointOrPos: Point | UnparsePosition, text: string): CstTextEdit {
  const pos: UnparsePosition = "row" in pointOrPos ? pointToPosition(pointOrPos) : pointOrPos;
  return {
    range: { start: pos, end: pos },
    newText: text,
  };
}

/**
 * Creates an LSP-compatible deletion TextEdit for a SyntaxNode.
 */
export function createDeleteEdit(node: SyntaxNode): CstTextEdit {
  return {
    range: nodeToRange(node),
    newText: "",
  };
}

/**
 * Generalized Concrete Syntax Tree (CST) Unparser and Surgical Patch Engine.
 */
export class CstUnparser {
  /**
   * Unparses a CST node to its source code representation.
   * If verbatimCleanNodes is true (default), returns the exact source text of the node.
   */
  static unparseNode(node: SyntaxNode, options?: UnparseOptions): string {
    if (!node) return "";
    const verbatim = options?.verbatimCleanNodes ?? true;
    if (verbatim && typeof node.text === "string" && node.text.length > 0) {
      return node.text;
    }
    // Fallback: concatenate child texts or return node text
    if (node.children && node.children.length > 0) {
      return node.children.map((c) => CstUnparser.unparseNode(c, options)).join("");
    }
    return node.text ?? "";
  }

  /**
   * Applies a declarative patch to a CST node and returns a surgical, minimal TextEdit.
   */
  static patchAndUnparse(patch: CstPatch, options?: UnparseOptions): UnparseResult {
    const target = patch.target;
    if (!target) {
      throw new Error("[CstUnparser.patchAndUnparse] target node is required.");
    }

    const sourceCode =
      (target.tree as unknown as { sourceCode?: string })?.sourceCode ??
      target.tree?.rootNode?.text ??
      (typeof target.text === "string" && target.startIndex === 0 ? target.text : "");

    // 1. Direct Node Replacement
    if (patch.replaceText !== undefined) {
      const edit = createReplaceEdit(target, patch.replaceText);
      return {
        text: patch.replaceText,
        edit,
        startIndex: target.startIndex,
        endIndex: target.endIndex,
      };
    }

    // Collect child replacements (including any fields resolved via childForFieldName)
    const childReplacements = new Map<SyntaxNode, string>(patch.replaceChildren ?? []);
    if (patch.fields) {
      for (const [fieldName, val] of Object.entries(patch.fields)) {
        const fieldNode = target.childForFieldName(fieldName);
        if (fieldNode) {
          childReplacements.set(fieldNode, val);
        }
      }
    }

    // 2. Single Child Replacement Fast-Path (Maximally surgical)
    if (
      childReplacements.size === 1 &&
      (!patch.insertChildren || patch.insertChildren.length === 0) &&
      (!patch.deleteChildren || patch.deleteChildren.length === 0)
    ) {
      const [singleChild, newChildText] = Array.from(childReplacements.entries())[0]!;
      const edit = createReplaceEdit(singleChild, newChildText);
      return {
        text: newChildText,
        edit,
        startIndex: singleChild.startIndex,
        endIndex: singleChild.endIndex,
      };
    }

    // 3. Single Child Deletion Fast-Path
    if (
      patch.deleteChildren &&
      patch.deleteChildren.length === 1 &&
      childReplacements.size === 0 &&
      (!patch.insertChildren || patch.insertChildren.length === 0)
    ) {
      return this.handleChildDeletions(target, patch.deleteChildren, sourceCode);
    }

    // 4. Single Child Insertion Fast-Path
    if (
      patch.insertChildren &&
      patch.insertChildren.length === 1 &&
      childReplacements.size === 0 &&
      (!patch.deleteChildren || patch.deleteChildren.length === 0)
    ) {
      return this.handleChildInsertions(target, patch.insertChildren, sourceCode, options);
    }

    // 5. Complex Multi-Mutation: Reconstruct target node text with hybrid verbatim slicing
    return this.reconstructNodeWithPatches(
      target,
      childReplacements,
      patch.insertChildren ?? [],
      patch.deleteChildren ?? [],
      sourceCode,
    );
  }

  /**
   * Handles deletion of one or more child nodes with clean delimiter handling (e.g. commas).
   */
  private static handleChildDeletions(
    target: SyntaxNode,
    deletions: (SyntaxNode | ChildDeletion)[],
    sourceCode: string,
  ): UnparseResult {
    // If single deletion:
    const firstDel = deletions[0]!;
    const delTarget =
      typeof firstDel === "object" && "target" in firstDel
        ? typeof firstDel.target === "function"
          ? (target.children.find(firstDel.target) ?? null)
          : firstDel.target
        : (firstDel as SyntaxNode);

    if (!delTarget) {
      return {
        text: target.text,
        edit: { range: nodeToRange(target), newText: target.text },
        startIndex: target.startIndex,
        endIndex: target.endIndex,
      };
    }

    let delStart = delTarget.startIndex;
    let delEnd = delTarget.endIndex;

    const cleanDelimiter =
      typeof firstDel === "object" && "cleanAdjacentDelimiter" in firstDel
        ? (firstDel.cleanAdjacentDelimiter ?? true)
        : true;

    if (cleanDelimiter && sourceCode.length > 0) {
      // Check for trailing delimiter (e.g. comma followed by optional spaces)
      let after = sourceCode.substring(delEnd);
      const trailingCommaMatch = after.match(/^\s*,[ \t]*/);
      if (trailingCommaMatch) {
        delEnd += trailingCommaMatch[0].length;
      } else {
        // If no trailing comma, check for leading delimiter (e.g. leading comma before this child)
        const before = sourceCode.substring(target.startIndex, delStart);
        const leadingCommaMatch = before.match(/,[ \t]*$/);
        if (leadingCommaMatch) {
          delStart = target.startIndex + (before.length - leadingCommaMatch[0].length);
        }
      }
    }

    // Compute range from delStart to delEnd
    const startPos = this.offsetToPosition(sourceCode, delStart, target.startPosition);
    const endPos = this.offsetToPosition(sourceCode, delEnd, target.startPosition);

    const edit: CstTextEdit = {
      range: { start: startPos, end: endPos },
      newText: "",
    };

    return {
      text: "",
      edit,
      startIndex: delStart,
      endIndex: delEnd,
    };
  }

  /**
   * Handles insertion of child content into a parent list or block node.
   */
  private static handleChildInsertions(
    target: SyntaxNode,
    insertions: ChildInsertion[],
    sourceCode: string,
    _options?: UnparseOptions,
  ): UnparseResult {
    const firstIns = insertions[0]!;
    const content = firstIns.content;
    const pos = firstIns.position ?? "end";
    const separator = firstIns.separator ?? ", ";

    // Inspect target's named children or arguments
    const namedKids =
      target.namedChildren ??
      target.children.filter((c) => {
        const nodeWithFn = c as unknown as { isNamed?: boolean | (() => boolean) };
        return typeof nodeWithFn.isNamed === "function" ? nodeWithFn.isNamed() : Boolean(c.isNamed);
      });

    if (namedKids.length === 0) {
      // Empty parent node: look for opening delimiter like '(' or '{'
      let insertOffset = target.startIndex;
      const targetText = target.text;
      const openParen = targetText.indexOf("(");
      const openBrace = targetText.indexOf("{");
      const openIdx = openParen !== -1 ? openParen : openBrace;

      if (openIdx !== -1) {
        insertOffset = target.startIndex + openIdx + 1;
      } else {
        insertOffset = target.endIndex;
      }

      const insertPos = this.offsetToPosition(sourceCode, insertOffset, target.startPosition);
      const edit: CstTextEdit = {
        range: { start: insertPos, end: insertPos },
        newText: content,
      };

      return {
        text: content,
        edit,
        startIndex: insertOffset,
        endIndex: insertOffset,
      };
    }

    if (pos === "start") {
      const firstChild = namedKids[0]!;
      const insertOffset = firstChild.startIndex;
      const insertPos = pointToPosition(firstChild.startPosition);
      const newText = `${content}${separator}`;
      const edit: CstTextEdit = {
        range: { start: insertPos, end: insertPos },
        newText,
      };
      return {
        text: newText,
        edit,
        startIndex: insertOffset,
        endIndex: insertOffset,
      };
    }

    if (pos === "end") {
      const lastChild = namedKids[namedKids.length - 1]!;
      const insertOffset = lastChild.endIndex;
      const insertPos = pointToPosition(lastChild.endPosition);
      const newText = `${separator}${content}`;
      const edit: CstTextEdit = {
        range: { start: insertPos, end: insertPos },
        newText,
      };
      return {
        text: newText,
        edit,
        startIndex: insertOffset,
        endIndex: insertOffset,
      };
    }

    // Relative to referenceChild
    if (firstIns.referenceChild) {
      const refNode =
        typeof firstIns.referenceChild === "function"
          ? (namedKids.find(firstIns.referenceChild) ?? null)
          : firstIns.referenceChild;

      if (refNode) {
        if (pos === "before") {
          const insertOffset = refNode.startIndex;
          const insertPos = pointToPosition(refNode.startPosition);
          const newText = `${content}${separator}`;
          const edit: CstTextEdit = {
            range: { start: insertPos, end: insertPos },
            newText,
          };
          return {
            text: newText,
            edit,
            startIndex: insertOffset,
            endIndex: insertOffset,
          };
        } else {
          // 'after'
          const insertOffset = refNode.endIndex;
          const insertPos = pointToPosition(refNode.endPosition);
          const newText = `${separator}${content}`;
          const edit: CstTextEdit = {
            range: { start: insertPos, end: insertPos },
            newText,
          };
          return {
            text: newText,
            edit,
            startIndex: insertOffset,
            endIndex: insertOffset,
          };
        }
      }
    }

    // Fallback: append at target.endIndex
    const insertPos = pointToPosition(target.endPosition);
    return {
      text: content,
      edit: { range: { start: insertPos, end: insertPos }, newText: content },
      startIndex: target.endIndex,
      endIndex: target.endIndex,
    };
  }

  /**
   * Multi-patch reconstruction preserving verbatim trivia between unchanged child nodes.
   */
  private static reconstructNodeWithPatches(
    target: SyntaxNode,
    replacements: Map<SyntaxNode, string>,
    insertions: ChildInsertion[],
    deletions: (SyntaxNode | ChildDeletion)[],
    sourceCode: string,
  ): UnparseResult {
    let result = "";
    let cursor = target.startIndex;

    const delSet = new Set<SyntaxNode>();
    for (const d of deletions) {
      const n =
        typeof d === "object" && "target" in d
          ? typeof d.target === "function"
            ? target.children.find(d.target)
            : d.target
          : (d as SyntaxNode);
      if (n) delSet.add(n);
    }

    const startIns = insertions.filter((ins) => ins.position === "start");
    const endIns = insertions.filter((ins) => !ins.position || ins.position === "end");
    const relBefore = new Map<SyntaxNode, ChildInsertion[]>();
    const relAfter = new Map<SyntaxNode, ChildInsertion[]>();

    for (const ins of insertions) {
      if (ins.position === "before" || ins.position === "after") {
        const refNode =
          typeof ins.referenceChild === "function"
            ? (target.children.find(ins.referenceChild) ?? null)
            : (ins.referenceChild ?? null);
        if (refNode) {
          const map = ins.position === "before" ? relBefore : relAfter;
          if (!map.has(refNode)) map.set(refNode, []);
          map.get(refNode)!.push(ins);
        }
      }
    }

    const peerTypes = new Set<string>();
    for (const n of delSet) {
      if (n.type) peerTypes.add(n.type);
    }
    const isListPeer = (ch: SyntaxNode): boolean =>
      delSet.has(ch) || Boolean(ch.type && ch.type !== "," && peerTypes.size > 0 && peerTypes.has(ch.type));

    const hasSurvivingPeerAfterIdx = (fromIdx: number): boolean => {
      for (let j = fromIdx + 1; j < target.children.length; j++) {
        const next = target.children[j]!;
        if (isListPeer(next) && !delSet.has(next)) return true;
      }
      return false;
    };

    let seenAnyListPeer = false;
    let emittedSurvivingPeer = false;
    let commaEmittedSincePeer = false;

    // Walk all immediate children in order
    for (let cIdx = 0; cIdx < target.children.length; cIdx++) {
      const child = target.children[cIdx]!;
      const childIsComma = child.type === "," || child.text === ",";
      const childIsPeer = isListPeer(child);

      // Start insertions before first child
      if (cIdx === 0 && startIns.length > 0) {
        if (child.startIndex > cursor) {
          result += sourceCode.substring(cursor, child.startIndex);
          cursor = child.startIndex;
        }
        for (const ins of startIns) {
          result += ins.content + (ins.separator ?? "\n  ");
        }
      }

      // If this child is a closing delimiter ('}' or 'end') and we have endIns:
      const isClosingChild =
        child.text === "}" ||
        child.type === "}" ||
        child.type === "end" ||
        child.text === "end" ||
        child.text?.startsWith("end ");
      if (isClosingChild && endIns.length > 0) {
        for (const ins of endIns) {
          result += (ins.separator ?? "\n  ") + ins.content;
        }
        endIns.length = 0; // consumed
      }

      // Handle explicit ',' token children inside comma-separated peer lists
      if (delSet.size > 0 && childIsComma && (seenAnyListPeer || hasSurvivingPeerAfterIdx(cIdx))) {
        const keepComma = emittedSurvivingPeer && hasSurvivingPeerAfterIdx(cIdx) && !commaEmittedSincePeer;
        if (keepComma) {
          if (child.startIndex > cursor) {
            result += sourceCode.substring(cursor, child.startIndex);
          }
          result += ",";
          cursor = child.endIndex;
          // Preserve spacing right after kept comma if the next child was deleted
          const nextChild = target.children[cIdx + 1];
          if (nextChild && delSet.has(nextChild) && nextChild.startIndex > cursor) {
            result += sourceCode.substring(cursor, nextChild.startIndex);
            cursor = nextChild.startIndex;
          }
          commaEmittedSincePeer = true;
        } else {
          // Drop redundant comma and adjacent horizontal spacing around it
          cursor = child.endIndex;
          while (cursor < target.endIndex && (sourceCode[cursor] === " " || sourceCode[cursor] === "\t")) {
            cursor++;
          }
        }
        continue;
      }

      if (child.startIndex > cursor) {
        const gap = sourceCode.substring(cursor, child.startIndex);
        if (delSet.size > 0 && seenAnyListPeer && gap.includes(",")) {
          const keepGapComma =
            emittedSurvivingPeer &&
            ((childIsPeer && !delSet.has(child)) || hasSurvivingPeerAfterIdx(cIdx)) &&
            !commaEmittedSincePeer;
          if (keepGapComma) {
            result += gap;
            commaEmittedSincePeer = true;
          } else {
            // Strip comma and surrounding horizontal space when adjacent list peer was deleted
            const stripped = gap.replace(/^[ \t]*,[ \t]*/, "");
            if (!(childIsPeer && delSet.has(child))) {
              result += stripped;
            }
          }
        } else if (!(childIsPeer && delSet.has(child))) {
          // Append verbatim trivia between previous child and this child
          result += gap;
        }
      }

      // 'before' insertions
      if (relBefore.has(child)) {
        for (const ins of relBefore.get(child)!) {
          result += ins.content + (ins.separator ?? "\n  ");
        }
      }

      if (delSet.has(child)) {
        seenAnyListPeer = true;
        // Skip deleted child
        cursor = child.endIndex;
      } else if (replacements.has(child)) {
        if (childIsPeer) {
          seenAnyListPeer = true;
          emittedSurvivingPeer = true;
          commaEmittedSincePeer = false;
        }
        result += replacements.get(child)!;
        cursor = child.endIndex;
      } else {
        if (childIsPeer) {
          seenAnyListPeer = true;
          emittedSurvivingPeer = true;
          commaEmittedSincePeer = false;
        }
        // Untouched child: emit verbatim from source
        result += sourceCode.substring(child.startIndex, child.endIndex);
        cursor = child.endIndex;
      }

      // 'after' insertions
      if (relAfter.has(child)) {
        for (const ins of relAfter.get(child)!) {
          result += (ins.separator ?? "\n  ") + ins.content;
        }
      }
    }

    // Handle end insertions before closing delimiter
    if (cursor < target.endIndex) {
      const remainingTrivia = sourceCode.substring(cursor, target.endIndex);
      if (endIns.length > 0) {
        const closeBraceIdx = remainingTrivia.lastIndexOf("}");
        const closeEndIdx = remainingTrivia.search(/\bend\s+[A-Za-z_]/);
        const splitIdx = closeBraceIdx !== -1 ? closeBraceIdx : closeEndIdx;

        if (splitIdx !== -1) {
          result += remainingTrivia.substring(0, splitIdx);
          for (const ins of endIns) {
            result += (ins.separator ?? "\n  ") + ins.content;
          }
          result += (insSeparator(endIns) ?? "\n") + remainingTrivia.substring(splitIdx).trimStart();
        } else {
          for (const ins of endIns) {
            result += (ins.separator ?? "\n  ") + ins.content;
          }
          result += remainingTrivia;
        }
      } else {
        result += remainingTrivia;
      }
    } else if (endIns.length > 0) {
      for (const ins of endIns) {
        result += (ins.separator ?? "\n  ") + ins.content;
      }
    }

    const edit = createReplaceEdit(target, result);
    return {
      text: result,
      edit,
      startIndex: target.startIndex,
      endIndex: target.endIndex,
    };
  }

  /**
   * Synchronizes changes from a PolyglotNode into an existing target source file.
   * If a target parser is available, it constructs a surgical CST patch that updates
   * attributes and inserts new definitions while preserving comments, annotations,
   * and unmanaged code blocks.
   */
  static syncTargetSource(
    targetSource: string,
    sourceNode: {
      name?: string;
      attributes?: Array<{ name: string; type?: string; value?: unknown }>;
      ports?: Array<{ name: string; type?: string; isConjugated?: boolean }>;
      components?: Array<{ name: string; typeSpecifier?: string; dimensions?: unknown; multiplicity?: unknown }>;
    },
    targetLang: string,
    targetParser?: {
      parse: (s: string) => {
        rootNode?: { type?: string; text: string; children?: unknown[]; startIndex: number; endIndex: number } | null;
      };
    },
  ): UnparseResult {
    if (!targetSource || targetSource.trim().length === 0 || !targetParser) {
      return {
        text: targetSource,
        edit: {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: targetSource,
        },
        startIndex: 0,
        endIndex: 0,
      };
    }

    try {
      interface SyncCstNode {
        type?: string;
        text: string;
        children?: SyncCstNode[];
        startIndex: number;
        endIndex: number;
      }
      const tree = targetParser.parse(targetSource);
      const root = tree.rootNode as SyncCstNode | null | undefined;
      if (!root) {
        return {
          text: targetSource,
          edit: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: targetSource },
          startIndex: 0,
          endIndex: 0,
        };
      }

      function findNodes(
        node: SyncCstNode | null | undefined,
        predicate: (n: SyncCstNode) => boolean,
        results: SyncCstNode[] = [],
      ): SyncCstNode[] {
        if (!node) return results;
        if (predicate(node)) results.push(node);
        for (const c of node.children || []) findNodes(c, predicate, results);
        return results;
      }

      interface TextPatch {
        startIndex: number;
        endIndex: number;
        newText: string;
      }

      function applyPatches(source: string, patches: TextPatch[]): string {
        const sorted = [...patches].sort((a, b) => b.startIndex - a.startIndex);
        let res = source;
        for (const p of sorted) {
          res = res.substring(0, p.startIndex) + p.newText + res.substring(p.endIndex);
        }
        return res;
      }

      const patches: TextPatch[] = [];

      if (targetLang === "sysml2" || targetLang === "sysml") {
        const defNodes = findNodes(
          root,
          (n) =>
            n.type === "PartDefinition" ||
            n.type === "ItemDefinition" ||
            n.type === "PackageDeclaration" ||
            n.text?.startsWith("part def") ||
            n.text?.startsWith("item def"),
        );
        const def =
          defNodes.find((d) => {
            const nameNode = findNodes(d, (n) => n.type === "Name" || n.type === "ID")[0];
            return nameNode && nameNode.text.trim() === sourceNode.name;
          }) ||
          defNodes[0] ||
          root;

        const existingAttrs = new Map<string, SyncCstNode>();
        const attrNodes = findNodes(def, (n) => n.type === "AttributeUsage" || n.text?.startsWith("attribute "));
        for (const a of attrNodes) {
          const nameNode = findNodes(a, (n) => n.type === "Name" || n.type === "ID")[0];
          const name = nameNode ? nameNode.text.trim() : a.text.match(/\battribute\s+([A-Za-z_]\w*)/)?.[1];
          if (name) existingAttrs.set(name, a);
        }

        const existingPorts = new Map<string, SyncCstNode>();
        const portNodes = findNodes(def, (n) => n.type === "PortUsage" || n.text?.startsWith("port "));
        for (const p of portNodes) {
          const nameNode = findNodes(p, (n) => n.type === "Name" || n.type === "ID")[0];
          const name = nameNode ? nameNode.text.trim() : p.text.match(/\bport\s+(?:~)?([A-Za-z_]\w*)/)?.[1];
          if (name) existingPorts.set(name, p);
        }

        const existingParts = new Map<string, SyncCstNode>();
        const partNodes = findNodes(def, (n) => n.type === "PartUsage" || n.text?.startsWith("part "));
        for (const p of partNodes) {
          const nameNode = findNodes(p, (n) => n.type === "Name" || n.type === "ID")[0];
          const name = nameNode ? nameNode.text.trim() : p.text.match(/\bpart\s+([A-Za-z_]\w*)/)?.[1];
          if (name) existingParts.set(name, p);
        }

        // Determine insertion offset: before closing brace of definition
        let insertOffset = def.endIndex;
        const closeBrace = findNodes(def, (n) => n.text === "}" || n.type === "}")[0];
        if (closeBrace) {
          insertOffset = closeBrace.startIndex;
        } else if (def.text && def.text.includes("}")) {
          insertOffset = def.startIndex + def.text.lastIndexOf("}");
        }

        const insertions: string[] = [];

        if (sourceNode.attributes) {
          for (const attr of sourceNode.attributes) {
            const existing = existingAttrs.get(attr.name);
            const valStr = attr.value !== undefined ? ` = ${attr.value}` : "";
            const expectedDecl = `attribute ${attr.name} : ${attr.type}${valStr};`;
            if (existing) {
              const featVal = findNodes(existing, (n) => n.type === "FeatureValue")[0];
              if (featVal && attr.value !== undefined) {
                patches.push({
                  startIndex: featVal.startIndex,
                  endIndex: featVal.endIndex,
                  newText: `= ${attr.value}`,
                });
              } else if (existing.text.trim() !== expectedDecl.trim()) {
                patches.push({
                  startIndex: existing.startIndex,
                  endIndex: existing.endIndex,
                  newText: expectedDecl,
                });
              }
            } else {
              insertions.push(`  attribute ${attr.name} : ${attr.type}${valStr};`);
            }
          }
        }

        if (sourceNode.ports) {
          for (const port of sourceNode.ports) {
            if (!existingPorts.has(port.name)) {
              const conjStr = port.isConjugated ? "~" : "";
              insertions.push(`  port ${conjStr}${port.name} : ${port.type};`);
            }
          }
        }

        if (sourceNode.components) {
          for (const comp of sourceNode.components) {
            if (!existingParts.has(comp.name)) {
              const dimStr = comp.dimensions || comp.multiplicity ? `[${comp.dimensions || comp.multiplicity}]` : "";
              insertions.push(`  part ${comp.name} : ${comp.typeSpecifier}${dimStr};`);
            }
          }
        }

        if (insertions.length > 0) {
          patches.push({
            startIndex: insertOffset,
            endIndex: insertOffset,
            newText: insertions.join("\n") + "\n",
          });
        }
      } else if (targetLang === "modelica") {
        const defNodes = findNodes(
          root,
          (n) => n.type === "class_definition" || n.text?.startsWith("model ") || n.text?.startsWith("block "),
        );
        const def =
          defNodes.find((d) => {
            const idNode = findNodes(d, (n) => n.type === "identifier")[0];
            return idNode && idNode.text.trim() === sourceNode.name;
          }) ||
          defNodes[0] ||
          root;

        const existingVars = new Map<string, SyncCstNode>();
        const compDecls = findNodes(
          def,
          (n) =>
            n.type === "component_declaration" ||
            n.text?.includes("parameter ") ||
            (n.text?.includes(";") && !n.text?.startsWith("model ") && !n.text?.startsWith("extends ")),
        );
        for (const cd of compDecls) {
          const idNode = findNodes(cd, (n) => n.type === "identifier")[0];
          const name = idNode ? idNode.text.trim() : cd.text.match(/\b([A-Za-z_]\w*)\s*(?:=|[;])/)?.[1];
          if (name && !name.startsWith("model") && !name.startsWith("extends") && !name.startsWith("equation")) {
            existingVars.set(name, cd);
          }
        }

        // Determine insertion offset: before closing "end" of definition
        let insertOffset = def.endIndex;
        const endNode = findNodes(def, (n) => n.type === "end" || n.text === "end")[0];
        if (endNode) {
          insertOffset = endNode.startIndex;
        } else if (def.text && /\bend\s+[A-Za-z_]/.test(def.text)) {
          const match = def.text.search(/\bend\s+[A-Za-z_]/);
          if (match !== -1) insertOffset = def.startIndex + match;
        }

        const insertions: string[] = [];

        if (sourceNode.attributes) {
          for (const attr of sourceNode.attributes) {
            const existing = existingVars.get(attr.name);
            const valStr = attr.value !== undefined ? ` = ${attr.value}` : "";
            const expectedDecl = `parameter ${attr.type} ${attr.name}${valStr};`;
            if (existing) {
              const modNode = findNodes(existing, (n) => n.type === "modification")[0];
              if (modNode && attr.value !== undefined) {
                patches.push({
                  startIndex: modNode.startIndex,
                  endIndex: modNode.endIndex,
                  newText: `= ${attr.value}`,
                });
              } else if (existing.text.trim() !== expectedDecl.trim()) {
                patches.push({
                  startIndex: existing.startIndex,
                  endIndex: existing.endIndex,
                  newText: expectedDecl,
                });
              }
            } else {
              insertions.push(`  parameter ${attr.type} ${attr.name}${valStr};`);
            }
          }
        }

        if (sourceNode.ports) {
          for (const port of sourceNode.ports) {
            if (!existingVars.has(port.name)) {
              insertions.push(`  ${port.type} ${port.name};`);
            }
          }
        }

        if (sourceNode.components) {
          for (const comp of sourceNode.components) {
            if (!existingVars.has(comp.name)) {
              const dimStr = comp.dimensions || comp.multiplicity ? `[${comp.dimensions || comp.multiplicity}]` : "";
              insertions.push(`  ${comp.typeSpecifier} ${comp.name}${dimStr};`);
            }
          }
        }

        if (insertions.length > 0) {
          patches.push({
            startIndex: insertOffset,
            endIndex: insertOffset,
            newText: insertions.join("\n") + "\n",
          });
        }
      } else {
        const customHandler = SYNC_TARGET_HANDLERS.get(targetLang.toLowerCase());
        if (customHandler) {
          patches.push(
            ...customHandler(root as unknown as Parameters<typeof customHandler>[0], targetSource, sourceNode),
          );
        } else if (sourceNode.attributes && sourceNode.attributes.length > 0) {
          // Generic grammar-agnostic fallback: locate attribute identifier tokens and patch adjacent literal values
          for (const attr of sourceNode.attributes) {
            if (attr.value === undefined) continue;
            const attrRegex = new RegExp(`(\\b${escapeRegExp(attr.name)}\\b\\s*(?:=|:)\\s*)([^;\\n,}\\)]+)`);
            const m = attrRegex.exec(targetSource);
            if (m && m[1] !== undefined && m[2] !== undefined) {
              const valStart = m.index + m[1].length;
              const valEnd = valStart + m[2].trimEnd().length;
              const newVal = String(attr.value);
              if (targetSource.slice(valStart, valEnd) !== newVal) {
                patches.push({ startIndex: valStart, endIndex: valEnd, newText: newVal });
              }
            }
          }
        }
      }

      if (patches.length > 0) {
        const fullText = applyPatches(targetSource, patches);
        return {
          text: fullText,
          edit: {
            range: {
              start: { line: 0, character: 0 },
              end: this.offsetToPosition(targetSource, targetSource.length),
            },
            newText: fullText,
          },
          startIndex: 0,
          endIndex: targetSource.length,
        };
      }
    } catch {
      // Fallback
    }

    return {
      text: targetSource,
      edit: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: targetSource },
      startIndex: 0,
      endIndex: 0,
    };
  }

  /**
   * Patches a declaration's value/initializer expression via CST node lookup and field-range resolution.
   * Used as the canonical intra-file writeback path for generic DSLs and language plugins.
   */
  static patchWritebackValue(
    source: string,
    rootNode: SyntaxNode | null | undefined,
    entry: {
      startOffset?: number | undefined;
      endOffset?: number | undefined;
      name?: string | undefined;
      fieldRanges?: Record<string, { startOffset: number; endOffset: number }> | undefined;
    },
    newValue: string,
    options?: {
      valueFields?: string[] | undefined;
      operators?: string[] | undefined;
      formatValue?: ((rawValue: string, newValue: string) => string) | undefined;
    },
  ): UnparseResult | null {
    const candidateFields = options?.valueFields?.length
      ? options.valueFields
      : [
          "value",
          "expression",
          "val",
          "modification",
          "initializer",
          "init",
          "binding",
          "defaultValue",
          "default",
          "assignedExpression",
          "ownedRelatedElement",
          "featureValue",
        ];
    const sortedOps = [...(options?.operators ?? [":=", "="])].sort((a, b) => b.length - a.length);

    const hasEntrySpan = entry.startOffset != null && entry.endOffset != null && entry.endOffset > entry.startOffset;
    const declNode =
      rootNode && hasEntrySpan ? this.findBestNodeForSpan(rootNode, entry.startOffset!, entry.endOffset!) : null;

    let rawStart: number | null = null;
    let rawEnd: number | null = null;

    if (declNode && typeof declNode.childForFieldName === "function") {
      for (const fieldName of candidateFields) {
        const fieldNode = declNode.childForFieldName(fieldName);
        if (fieldNode && fieldNode.endIndex > fieldNode.startIndex) {
          rawStart = fieldNode.startIndex;
          rawEnd = fieldNode.endIndex;
          break;
        }
      }
    }

    if ((rawStart === null || rawEnd === null) && entry.fieldRanges) {
      for (const fieldName of candidateFields) {
        const fr = entry.fieldRanges[fieldName];
        if (fr && fr.startOffset != null && fr.endOffset != null && fr.endOffset > fr.startOffset) {
          rawStart = fr.startOffset;
          rawEnd = fr.endOffset;
          break;
        }
      }
    }

    if (rawStart === null || rawEnd === null || rawEnd <= rawStart) {
      return null;
    }

    let valStart = rawStart;
    let valEnd = rawEnd;
    const valSlice = source.substring(valStart, valEnd);
    for (const op of sortedOps) {
      if (valSlice.startsWith(op)) {
        valStart += op.length;
        while (valStart < valEnd && /[ \t\r\n]/.test(source[valStart] ?? "")) {
          valStart++;
        }
        break;
      }
    }

    let trimmedEnd = valEnd;
    while (trimmedEnd > valStart && /[;}\r\n, \t]/.test(source[trimmedEnd - 1] ?? "")) {
      trimmedEnd--;
    }
    valEnd = trimmedEnd;
    if (valEnd <= valStart) {
      return null;
    }

    const rawVal = source.substring(valStart, valEnd);
    const replacement = options?.formatValue ? options.formatValue(rawVal, newValue) : newValue.trim();

    if (rootNode) {
      const exactNode = this.findBestNodeForSpan(declNode ?? rootNode, valStart, valEnd);
      if (exactNode && exactNode.startIndex === valStart && exactNode.endIndex === valEnd && exactNode.startPosition) {
        return CstUnparser.patchAndUnparse({
          target: exactNode,
          replaceText: replacement,
        });
      }
    }

    return {
      text: replacement,
      edit: {
        range: {
          start: this.offsetToPosition(source, valStart),
          end: this.offsetToPosition(source, valEnd),
        },
        newText: replacement,
      },
      startIndex: valStart,
      endIndex: valEnd,
    };
  }

  /**
   * Deletes a declaration using CST node boundaries:
   * - If the target is one declarator inside a multi-declarator clause (e.g. `Resistor R1, R2;`),
   *   deletes only that declarator and its adjacent `,` delimiter.
   * - If the target is the sole declarator inside an enclosing wrapper clause/statement
   *   (e.g. `component_clause` / `element` / `some_equation`), promotes up to the enclosing clause
   *   and consumes any trailing `;`.
   * - Expands to full-line deletion ONLY when the statement is the sole content on its line(s);
   *   preserves sibling statements, comments, and enclosing `{ ... }` braces on shared lines.
   */
  static deleteDeclaration(
    source: string,
    rootNode: SyntaxNode | null | undefined,
    entry: {
      startOffset?: number | undefined;
      endOffset?: number | undefined;
    },
  ): UnparseResult | null {
    if (entry.startOffset == null || entry.endOffset == null || entry.endOffset <= entry.startOffset) {
      return null;
    }

    const chain = rootNode ? this.findNodeChainForSpan(rootNode, entry.startOffset, entry.endOffset) : [];
    let declNode = chain.length > 0 ? chain[chain.length - 1]! : null;

    const PROMOTABLE_WRAPPER_TYPES = new Set([
      "declaration",
      "component_declaration",
      "component_declaration1",
      "component_list",
      "component_clause",
      "component_clause1",
      "element",
      "some_equation",
      "equation",
      "equation_statement",
      "statement",
      "connection_statement",
      "variable_declaration",
    ]);

    if (declNode && chain.length >= 2) {
      for (let i = chain.length - 2; i >= 0; i--) {
        const anc = chain[i]!;
        const ancType = (anc.type || "").toLowerCase();
        if (ancType === "error") break;

        // Check if `anc` is a multi-declarator container holding multiple siblings of `declNode.type`
        const kids = Array.isArray(anc.children) ? anc.children : [];
        if (declNode.type) {
          const sameTypeSiblings = kids.filter((k) => k && k.type === declNode!.type);
          if (sameTypeSiblings.length > 1) {
            return this.handleChildDeletions(anc, [declNode], source);
          }
        }

        if (!PROMOTABLE_WRAPPER_TYPES.has(ancType)) {
          break;
        }
        declNode = anc;
      }
    }

    let delStart = declNode && declNode.endIndex > declNode.startIndex ? declNode.startIndex : entry.startOffset;
    let delEnd = declNode && declNode.endIndex > declNode.startIndex ? declNode.endIndex : entry.endOffset;

    // Consume trailing `;` if the grammar placed `;` outside the promoted declaration/statement CST node
    const ownSlice = source.slice(delStart, delEnd).trimEnd();
    if (!ownSlice.endsWith(";") && !ownSlice.endsWith("}")) {
      let semiScan = delEnd;
      while (semiScan < source.length) {
        const ch = source[semiScan];
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
          semiScan++;
          continue;
        }
        if (ch === "/" && source[semiScan + 1] === "*") {
          const closeIdx = source.indexOf("*/", semiScan + 2);
          if (closeIdx === -1) break;
          semiScan = closeIdx + 2;
          continue;
        }
        break;
      }
      if (semiScan < source.length && source[semiScan] === ";") {
        delEnd = semiScan + 1;
      }
    }

    // Expand across whole-line declaration whitespace/newline ONLY when sole statement on those lines
    const lineStart = source.lastIndexOf("\n", Math.max(0, delStart - 1)) + 1;
    const leadingText = source.slice(lineStart, delStart);
    const atLineStart = /^[ \t]*$/.test(leadingText);

    let afterEnd = delEnd;
    while (afterEnd < source.length && (source[afterEnd] === " " || source[afterEnd] === "\t")) {
      afterEnd++;
    }
    const atLineEnd = afterEnd === source.length || source[afterEnd] === "\r" || source[afterEnd] === "\n";

    if (atLineStart && atLineEnd) {
      delStart = lineStart;
      if (source[afterEnd] === "\r" && source[afterEnd + 1] === "\r" && source[afterEnd + 2] === "\n") {
        delEnd = afterEnd + 3;
      } else if (source[afterEnd] === "\r" && source[afterEnd + 1] === "\n") {
        delEnd = afterEnd + 2;
      } else if (source[afterEnd] === "\n" || source[afterEnd] === "\r") {
        delEnd = afterEnd + 1;
      } else {
        delEnd = afterEnd;
      }
    } else if (!atLineEnd && afterEnd > delEnd) {
      delEnd = afterEnd;
    } else if (!atLineStart) {
      let trimPrev = delStart;
      while (trimPrev > lineStart && (source[trimPrev - 1] === " " || source[trimPrev - 1] === "\t")) {
        trimPrev--;
      }
      delStart = trimPrev;
    }

    if (declNode && declNode.startIndex === delStart && declNode.endIndex === delEnd && declNode.startPosition) {
      return CstUnparser.patchAndUnparse({
        target: declNode,
        replaceText: "",
      });
    }

    return {
      text: "",
      edit: {
        range: {
          start: this.offsetToPosition(source, delStart),
          end: this.offsetToPosition(source, delEnd),
        },
        newText: "",
      },
      startIndex: delStart,
      endIndex: delEnd,
    };
  }

  private static findNodeChainForSpan(root: SyntaxNode, startOffset: number, endOffset: number): SyntaxNode[] {
    if (root.startIndex > startOffset || root.endIndex < endOffset) return [];
    const chain: SyntaxNode[] = [root];
    let curr: SyntaxNode = root;
    for (;;) {
      const kids = Array.isArray(curr.children) ? curr.children : [];
      let nextMatch: SyntaxNode | null = null;
      for (const ch of kids) {
        if (!ch || ch.type === "ERROR") continue;
        if (ch.startIndex <= startOffset && ch.endIndex >= endOffset && ch.endIndex > ch.startIndex) {
          if (!nextMatch || ch.endIndex - ch.startIndex <= nextMatch.endIndex - nextMatch.startIndex) {
            nextMatch = ch;
          }
        }
      }
      if (!nextMatch || nextMatch === curr) break;
      chain.push(nextMatch);
      curr = nextMatch;
    }
    return chain;
  }

  private static findBestNodeForSpan(root: SyntaxNode, startOffset: number, endOffset: number): SyntaxNode | null {
    if (typeof root.descendantForIndex === "function") {
      try {
        const hit = root.descendantForIndex(startOffset, endOffset);
        if (hit && hit.startIndex <= startOffset && hit.endIndex >= endOffset) {
          return hit;
        }
      } catch {
        // Fallback to manual traversal below
      }
    }

    let best: SyntaxNode | null = root.startIndex <= startOffset && root.endIndex >= endOffset ? root : null;
    const stack: SyntaxNode[] = [root];
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (curr.startIndex > startOffset || curr.endIndex < endOffset) continue;
      if (!best || curr.endIndex - curr.startIndex <= best.endIndex - best.startIndex) {
        best = curr;
      }
      if (Array.isArray(curr.children)) {
        for (let i = curr.children.length - 1; i >= 0; i--) {
          const child = curr.children[i];
          if (child) stack.push(child);
        }
      }
    }
    return best;
  }

  /**
   * Helper to convert an absolute character offset into a { line, character } position.
   */
  private static offsetToPosition(source: string, offset: number, _hintPoint?: Point): UnparsePosition {
    let line = 0;
    let character = 0;
    for (let i = 0; i < offset && i < source.length; i++) {
      if (source[i] === "\r") {
        line++;
        character = 0;
        if (i + 1 < offset && i + 1 < source.length && source[i + 1] === "\n") {
          i++;
        }
      } else if (source[i] === "\n") {
        line++;
        character = 0;
      } else {
        character++;
      }
    }
    return { line, character };
  }
}

function insSeparator(insertions: ChildInsertion[]): string {
  return insertions[0]?.separator ?? "\n  ";
}
