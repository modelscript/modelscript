// SPDX-License-Identifier: AGPL-3.0-or-later

import { FountainErrorCode } from "./errors.js";

export interface FountainSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: FountainSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => FountainSyntaxNode | null) | undefined;
}

export interface FountainLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly line?: number | undefined;
}

export interface SpeakerNode {
  readonly name: string;
  readonly turns: number;
  readonly lines: number;
  readonly scenes: readonly string[];
}

export interface SpeakerEdge {
  readonly source: string;
  readonly target: string;
  readonly scenes: readonly string[];
  readonly weight: number;
}

export interface SpeakerNetwork {
  readonly characters: readonly SpeakerNode[];
  readonly turnCounts: Readonly<Record<string, number>>;
  readonly edges: readonly SpeakerEdge[];
}

interface LineRecord {
  readonly lineNumber: number;
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const SCENE_PREFIX_ONLY_RE = /^(?:INT\.\/EXT\.|INT\/EXT|INT\.|EXT\.|EST\.|I\/E)\s*[-–—]*\s*$/i;
const SCENE_HEADING_RE = /^(?:INT\.\/EXT\.|INT\/EXT|INT\.|EXT\.|EST\.|I\/E)(?:\s|$|\.)/i;
const TRANSITION_RE = /^(?:[A-Z0-9\s']+TO:|FADE\s+(?:IN|OUT)\.?|>\s*.+)$/;
const KNOWN_TITLE_KEY_RE = /^(Title|Credit|Author|Authors|Source|Draft date|Contact|Copyright|Notes|Revision)\s*:/i;

function splitLinesWithOffsets(source: string): LineRecord[] {
  const records: LineRecord[] = [];
  let offset = 0;
  let lineNumber = 1;
  const parts = source.split("\n");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    const raw = part.endsWith("\r") ? part.slice(0, -1) : part;
    records.push({
      lineNumber,
      raw,
      startOffset: offset,
      endOffset: offset + raw.length,
    });
    offset += part.length + 1;
    lineNumber++;
  }
  return records;
}

function normalizeCharacterName(rawLine: string): string {
  let name = rawLine.trim();
  if (name.startsWith("@")) name = name.slice(1).trim();
  if (name.endsWith("^")) name = name.slice(0, -1).trim();
  // Strip parenthetical extensions like (V.O.), (O.S.), (CONT'D)
  name = name.replace(/\s*\([^)]*\)\s*$/, "").trim();
  return name.toUpperCase();
}

function isLikelyCharacterCue(rawLine: string, prevBlankOrStart: boolean, nextNonBlank: boolean): boolean {
  const trimmed = rawLine.trim();
  if (!prevBlankOrStart || !nextNonBlank) return false;
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("@")) return trimmed.slice(1).trim().length > 0;
  if (trimmed.startsWith("#") || trimmed.startsWith("=") || trimmed.startsWith(".") || trimmed.startsWith(">")) {
    return false;
  }
  if (SCENE_HEADING_RE.test(trimmed) || TRANSITION_RE.test(trimmed)) return false;
  if (trimmed.startsWith("(") && trimmed.endsWith(")")) return false;
  // Must contain at least one uppercase letter and no lowercase letters (outside optional (...) extension)
  const base = trimmed
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/\s*\^$/, "")
    .trim();
  if (base.length === 0) return false;
  if (!/[A-Z]/.test(base)) return false;
  return base === base.toUpperCase();
}

function isSceneHeading(rawLine: string, prevBlankOrStart: boolean): { isScene: boolean; malformed: boolean } {
  const trimmed = rawLine.trim();
  if (trimmed.startsWith(".") && !trimmed.startsWith("..")) {
    const body = trimmed.slice(1).trim();
    return { isScene: true, malformed: body.length === 0 };
  }
  if (prevBlankOrStart && SCENE_HEADING_RE.test(trimmed)) {
    const malformed = SCENE_PREFIX_ONLY_RE.test(trimmed);
    return { isScene: true, malformed };
  }
  return { isScene: false, malformed: false };
}

function getChildren(node: FountainSyntaxNode): FountainSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: FountainSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: FountainSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function textOf(node: FountainSyntaxNode, sourceText?: string): string {
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset);
  }
  if (node.text !== undefined) return node.text;
  return getChildren(node)
    .map((c) => textOf(c, sourceText))
    .join("");
}

function collectParseErrors(
  rootNode: FountainSyntaxNode,
  sourceText: string | undefined,
  diagnostics: FountainLintDiagnostic[],
): void {
  const walk = (n: FountainSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const { startOffset, endOffset } = spanOf(n);
      diagnostics.push({
        code: FountainErrorCode.PARSE_ERROR.code,
        rule: FountainErrorCode.PARSE_ERROR.rule,
        severity: FountainErrorCode.PARSE_ERROR.severity,
        message: FountainErrorCode.PARSE_ERROR.message(textOf(n, sourceText).trim().slice(0, 32)),
        startOffset,
        endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (hasErr && !diagnostics.some((d) => d.code === FountainErrorCode.PARSE_ERROR.code)) {
    const { startOffset, endOffset } = spanOf(rootNode);
    diagnostics.push({
      code: FountainErrorCode.PARSE_ERROR.code,
      rule: FountainErrorCode.PARSE_ERROR.rule,
      severity: FountainErrorCode.PARSE_ERROR.severity,
      message: FountainErrorCode.PARSE_ERROR.message("document"),
      startOffset,
      endOffset,
    });
  }
}

function validateFountainLines(source: string, diagnostics: FountainLintDiagnostic[]): void {
  const lines = splitLinesWithOffsets(source);

  // 1. Check title page block at top of document (before first blank line)
  let bodyStartIdx = 0;
  let inTitleBlock = false;
  const firstNonBlankIdx = lines.findIndex((l) => l.raw.trim().length > 0);
  if (firstNonBlankIdx >= 0) {
    const firstTrimmed = lines[firstNonBlankIdx]!.raw.trim();
    if (firstTrimmed.startsWith(":") || KNOWN_TITLE_KEY_RE.test(firstTrimmed)) {
      inTitleBlock = true;
    }
  }

  if (inTitleBlock && firstNonBlankIdx >= 0) {
    let i = firstNonBlankIdx;
    while (i < lines.length && lines[i]!.raw.trim().length > 0) {
      const rec = lines[i]!;
      const raw = rec.raw;
      const trimmed = raw.trim();
      const isIndented = /^[ \t]+/.test(raw);
      if (!isIndented) {
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx === 0) {
          diagnostics.push({
            code: FountainErrorCode.EMPTY_TITLE_KEY.code,
            rule: FountainErrorCode.EMPTY_TITLE_KEY.rule,
            severity: FountainErrorCode.EMPTY_TITLE_KEY.severity,
            message: FountainErrorCode.EMPTY_TITLE_KEY.message(trimmed),
            startOffset: rec.startOffset,
            endOffset: rec.endOffset,
            line: rec.lineNumber,
          });
        } else if (colonIdx > 0) {
          const val = trimmed.slice(colonIdx + 1).trim();
          const hasContinuation = i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1]!.raw);
          if (val.length === 0 && !hasContinuation) {
            diagnostics.push({
              code: FountainErrorCode.EMPTY_TITLE_KEY.code,
              rule: FountainErrorCode.EMPTY_TITLE_KEY.rule,
              severity: FountainErrorCode.EMPTY_TITLE_KEY.severity,
              message: FountainErrorCode.EMPTY_TITLE_KEY.message(trimmed),
              startOffset: rec.startOffset,
              endOffset: rec.endOffset,
              line: rec.lineNumber,
            });
          }
        }
      }
      i++;
    }
    bodyStartIdx = i;
  }

  // 2. Scan body lines for scene headings, character cues, parentheticals, and orphan dialogue
  let inDialogueBlock = false;
  let sawOrphanParenthetical = false;

  for (let i = bodyStartIdx; i < lines.length; i++) {
    const rec = lines[i]!;
    const trimmed = rec.raw.trim();
    if (trimmed.length === 0) {
      inDialogueBlock = false;
      sawOrphanParenthetical = false;
      continue;
    }

    const prevBlankOrStart = i === bodyStartIdx || lines[i - 1]!.raw.trim().length === 0;
    const nextNonBlank = i + 1 < lines.length && lines[i + 1]!.raw.trim().length > 0;

    if (trimmed.startsWith("#") || trimmed.startsWith("=")) {
      inDialogueBlock = false;
      sawOrphanParenthetical = false;
      continue;
    }

    const sceneCheck = isSceneHeading(rec.raw, prevBlankOrStart);
    if (sceneCheck.isScene) {
      inDialogueBlock = false;
      sawOrphanParenthetical = false;
      if (sceneCheck.malformed) {
        diagnostics.push({
          code: FountainErrorCode.MALFORMED_SCENE_HEADING.code,
          rule: FountainErrorCode.MALFORMED_SCENE_HEADING.rule,
          severity: FountainErrorCode.MALFORMED_SCENE_HEADING.severity,
          message: FountainErrorCode.MALFORMED_SCENE_HEADING.message(trimmed),
          startOffset: rec.startOffset,
          endOffset: rec.endOffset,
          line: rec.lineNumber,
        });
      }
      continue;
    }

    if (prevBlankOrStart && TRANSITION_RE.test(trimmed)) {
      inDialogueBlock = false;
      sawOrphanParenthetical = false;
      continue;
    }

    if (trimmed === "@") {
      // Empty forced character cue followed by text leaves dialogue without a valid character name
      inDialogueBlock = false;
      sawOrphanParenthetical = true;
      continue;
    }

    if (isLikelyCharacterCue(rec.raw, prevBlankOrStart, nextNonBlank)) {
      inDialogueBlock = true;
      sawOrphanParenthetical = false;
      continue;
    }

    if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
      if (!inDialogueBlock) {
        diagnostics.push({
          code: FountainErrorCode.ORPHAN_DIALOGUE.code,
          rule: FountainErrorCode.ORPHAN_DIALOGUE.rule,
          severity: FountainErrorCode.ORPHAN_DIALOGUE.severity,
          message: FountainErrorCode.ORPHAN_DIALOGUE.message(trimmed),
          startOffset: rec.startOffset,
          endOffset: rec.endOffset,
          line: rec.lineNumber,
        });
        sawOrphanParenthetical = true;
      }
      continue;
    }

    if (!inDialogueBlock && sawOrphanParenthetical) {
      diagnostics.push({
        code: FountainErrorCode.ORPHAN_DIALOGUE.code,
        rule: FountainErrorCode.ORPHAN_DIALOGUE.rule,
        severity: FountainErrorCode.ORPHAN_DIALOGUE.severity,
        message: FountainErrorCode.ORPHAN_DIALOGUE.message(trimmed),
        startOffset: rec.startOffset,
        endOffset: rec.endOffset,
        line: rec.lineNumber,
      });
    }
  }
}

/**
 * Extracts character dialogue turn counts and scene co-occurrence edges from a Fountain screenplay.
 */
export function extractSpeakerNetwork(source: string): SpeakerNetwork {
  const lines = splitLinesWithOffsets(source);
  const turnCounts: Record<string, number> = {};
  const lineCounts: Record<string, number> = {};
  const charScenes = new Map<string, Set<string>>();
  const sceneSpeakers = new Map<string, Set<string>>();

  // Skip title block if present
  let bodyStartIdx = 0;
  const firstNonBlankIdx = lines.findIndex((l) => l.raw.trim().length > 0);
  if (firstNonBlankIdx >= 0 && KNOWN_TITLE_KEY_RE.test(lines[firstNonBlankIdx]!.raw.trim())) {
    let i = firstNonBlankIdx;
    while (i < lines.length && lines[i]!.raw.trim().length > 0) i++;
    bodyStartIdx = i;
  }

  let currentScene = "(Opening)";
  let currentSpeaker: string | null = null;

  for (let i = bodyStartIdx; i < lines.length; i++) {
    const rec = lines[i]!;
    const trimmed = rec.raw.trim();
    if (trimmed.length === 0) {
      currentSpeaker = null;
      continue;
    }

    const prevBlankOrStart = i === bodyStartIdx || lines[i - 1]!.raw.trim().length === 0;
    const nextNonBlank = i + 1 < lines.length && lines[i + 1]!.raw.trim().length > 0;

    if (trimmed.startsWith("#") || trimmed.startsWith("=")) {
      currentSpeaker = null;
      continue;
    }

    const sceneCheck = isSceneHeading(rec.raw, prevBlankOrStart);
    if (sceneCheck.isScene) {
      currentScene = trimmed.startsWith(".") ? trimmed.slice(1).trim() || "(Untitled Scene)" : trimmed;
      currentSpeaker = null;
      if (!sceneSpeakers.has(currentScene)) {
        sceneSpeakers.set(currentScene, new Set());
      }
      continue;
    }

    if (prevBlankOrStart && TRANSITION_RE.test(trimmed)) {
      currentSpeaker = null;
      continue;
    }

    if (isLikelyCharacterCue(rec.raw, prevBlankOrStart, nextNonBlank)) {
      const speaker = normalizeCharacterName(trimmed);
      currentSpeaker = speaker;
      turnCounts[speaker] = (turnCounts[speaker] ?? 0) + 1;
      lineCounts[speaker] = lineCounts[speaker] ?? 0;

      let cSet = charScenes.get(speaker);
      if (!cSet) {
        cSet = new Set<string>();
        charScenes.set(speaker, cSet);
      }
      cSet.add(currentScene);

      let sSet = sceneSpeakers.get(currentScene);
      if (!sSet) {
        sSet = new Set<string>();
        sceneSpeakers.set(currentScene, sSet);
      }
      sSet.add(speaker);
      continue;
    }

    if (currentSpeaker !== null && !(trimmed.startsWith("(") && trimmed.endsWith(")"))) {
      lineCounts[currentSpeaker] = (lineCounts[currentSpeaker] ?? 0) + 1;
    }
  }

  const characters: SpeakerNode[] = Object.keys(turnCounts)
    .sort()
    .map((name) => ({
      name,
      turns: turnCounts[name] ?? 0,
      lines: lineCounts[name] ?? 0,
      scenes: [...(charScenes.get(name) ?? [])],
    }));

  const edgeMap = new Map<string, { source: string; target: string; scenes: Set<string> }>();
  for (const [scene, speakersSet] of sceneSpeakers.entries()) {
    const speakers = [...speakersSet].sort();
    for (let a = 0; a < speakers.length; a++) {
      for (let b = a + 1; b < speakers.length; b++) {
        const src = speakers[a]!;
        const tgt = speakers[b]!;
        const key = `${src}\u0000${tgt}`;
        let edge = edgeMap.get(key);
        if (!edge) {
          edge = { source: src, target: tgt, scenes: new Set<string>() };
          edgeMap.set(key, edge);
        }
        edge.scenes.add(scene);
      }
    }
  }

  const edges: SpeakerEdge[] = [...edgeMap.values()]
    .map((e) => ({
      source: e.source,
      target: e.target,
      scenes: [...e.scenes],
      weight: e.scenes.size,
    }))
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));

  return { characters, turnCounts, edges };
}

/**
 * Lints a parsed Fountain CST document.
 */
export function lintFountainDocument(rootNode: FountainSyntaxNode, sourceText?: string): FountainLintDiagnostic[] {
  const diagnostics: FountainLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const resolved = sourceText ?? textOf(rootNode);
  validateFountainLines(resolved, diagnostics);
  return diagnostics;
}

/**
 * Pure-source Fountain screenplay linter.
 */
export function lintFountainSource(sourceText: string): FountainLintDiagnostic[] {
  const diagnostics: FountainLintDiagnostic[] = [];
  validateFountainLines(sourceText, diagnostics);
  return diagnostics;
}
