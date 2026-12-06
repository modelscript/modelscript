// SPDX-License-Identifier: AGPL-3.0-or-later

import { extractSpeakerNetwork, lintFountainSource } from "./lints.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Key = 20,
  Struct = 23,
  Event = 24,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule: string;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const SCENE_HEADING_RE = /^(?:INT\.\/EXT\.|INT\/EXT|INT\.|EXT\.|EST\.|I\/E)(?:\s|$|\.)/i;
const TRANSITION_RE = /^(?:[A-Z0-9\s']+TO:|FADE\s+(?:IN|OUT)\.?|>\s*.+)$/;
const TITLE_KEY_RE = /^(Title|Credit|Author|Authors|Source|Draft date|Contact|Copyright|Notes|Revision)\s*:/i;

function offsetToPosition(source: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 0;
  let lastLineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, character: clamped - lastLineStart };
}

function positionToOffset(source: string, posOrOffset: LspPosition | number): number {
  if (typeof posOrOffset === "number") {
    return Math.max(0, Math.min(posOrOffset, source.length));
  }
  const lines = source.split("\n");
  let offset = 0;
  const targetLine = Math.max(0, Math.min(posOrOffset.line, lines.length - 1));
  for (let i = 0; i < targetLine; i++) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const lineText = lines[targetLine] ?? "";
  return offset + Math.max(0, Math.min(posOrOffset.character, lineText.length));
}

/**
 * Validates a Fountain screenplay and returns LSP diagnostics.
 */
export function validateFountain(source: string): LspDiagnostic[] {
  return lintFountainSource(source).map((d) => ({
    range: {
      start: offsetToPosition(source, d.startOffset),
      end: offsetToPosition(source, d.endOffset),
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "fountain",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols (sections, scene headings, and character cues).
 */
export function getFountainDocumentSymbols(source: string): LspDocumentSymbol[] {
  const lines = source.split(/\r?\n/);
  const symbols: LspDocumentSymbol[] = [];
  let currentSection: LspDocumentSymbol | null = null;
  let currentScene: LspDocumentSymbol | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;

    const range: LspRange = {
      start: { line: i, character: 0 },
      end: { line: i, character: raw.length },
    };

    if (trimmed.startsWith("#")) {
      const heading = trimmed.replace(/^#+\s*/, "").trim() || "(Untitled Section)";
      currentSection = {
        name: heading,
        detail: "Section",
        kind: LspSymbolKind.Module,
        range: { start: range.start, end: range.end },
        selectionRange: range,
        children: [],
      };
      symbols.push(currentSection);
      currentScene = null;
      continue;
    }

    const prevBlank = i === 0 || (lines[i - 1] ?? "").trim().length === 0;
    const nextNonBlank = i + 1 < lines.length && (lines[i + 1] ?? "").trim().length > 0;

    if ((trimmed.startsWith(".") && !trimmed.startsWith("..")) || (prevBlank && SCENE_HEADING_RE.test(trimmed))) {
      const sceneTitle = trimmed.startsWith(".") ? trimmed.slice(1).trim() : trimmed;
      currentScene = {
        name: sceneTitle || "(Empty Scene Heading)",
        detail: "Scene Heading",
        kind: LspSymbolKind.Namespace,
        range: { start: range.start, end: range.end },
        selectionRange: range,
        children: [],
      };
      if (currentSection?.children) {
        currentSection.children.push(currentScene);
        currentSection.range.end = range.end;
      } else {
        symbols.push(currentScene);
      }
      continue;
    }

    if (prevBlank && nextNonBlank && !TRANSITION_RE.test(trimmed) && !TITLE_KEY_RE.test(trimmed)) {
      const isForcedChar = trimmed.startsWith("@") && trimmed.length > 1;
      const base = trimmed
        .replace(/^@/, "")
        .replace(/\s*\([^)]*\)\s*$/, "")
        .replace(/\s*\^$/, "")
        .trim();
      if (isForcedChar || (/[A-Z]/.test(base) && base === base.toUpperCase() && !trimmed.startsWith("("))) {
        const charSym: LspDocumentSymbol = {
          name: base,
          detail: "Character Cue",
          kind: LspSymbolKind.Class,
          range,
          selectionRange: range,
        };
        if (currentScene?.children) {
          currentScene.children.push(charSym);
          currentScene.range.end = range.end;
        } else if (currentSection?.children) {
          currentSection.children.push(charSym);
        } else {
          symbols.push(charSym);
        }
      }
    }
  }

  return symbols;
}

/**
 * Returns Markdown hover information for Fountain elements at the cursor position.
 */
export function getFountainHover(source: string, position: LspPosition | number): LspHover | null {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const raw = lines[pos.line];
  if (raw === undefined) return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  const range: LspRange = {
    start: { line: pos.line, character: 0 },
    end: { line: pos.line, character: raw.length },
  };

  if (TITLE_KEY_RE.test(trimmed)) {
    const colonIdx = trimmed.indexOf(":");
    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    return {
      contents: {
        kind: "markdown",
        value: `**Fountain Title Page Key**: \`${key}\`\n\nValue: ${val || "_(multiline/empty)_"}`,
      },
      range,
    };
  }

  if (trimmed.startsWith("#")) {
    const depth = /^#+/.exec(trimmed)?.[0].length ?? 1;
    return {
      contents: {
        kind: "markdown",
        value: `**Fountain Section** (Level ${depth})\n\n${trimmed.slice(depth).trim()}`,
      },
      range,
    };
  }

  if ((trimmed.startsWith(".") && !trimmed.startsWith("..")) || SCENE_HEADING_RE.test(trimmed)) {
    const network = extractSpeakerNetwork(source);
    const sceneName = trimmed.startsWith(".") ? trimmed.slice(1).trim() : trimmed;
    const speakersInScene = network.characters.filter((c) => c.scenes.includes(sceneName)).map((c) => c.name);
    return {
      contents: {
        kind: "markdown",
        value: `**Scene Heading**\n\n\`${sceneName}\`\n\nSpeakers (${speakersInScene.length}): ${speakersInScene.join(", ") || "none"}`,
      },
      range,
    };
  }

  if (TRANSITION_RE.test(trimmed)) {
    return {
      contents: {
        kind: "markdown",
        value: `**Transition** (\`${trimmed}\`)`,
      },
      range,
    };
  }

  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    return {
      contents: {
        kind: "markdown",
        value: `**Parenthetical** (\`${trimmed}\`): actor direction inside dialogue.`,
      },
      range,
    };
  }

  const prevBlank = pos.line === 0 || (lines[pos.line - 1] ?? "").trim().length === 0;
  const nextNonBlank = pos.line + 1 < lines.length && (lines[pos.line + 1] ?? "").trim().length > 0;
  if (prevBlank && nextNonBlank) {
    const base = trimmed
      .replace(/^@/, "")
      .replace(/\s*\([^)]*\)\s*$/, "")
      .replace(/\s*\^$/, "")
      .trim();
    if (trimmed.startsWith("@") || (/[A-Z]/.test(base) && base === base.toUpperCase())) {
      const network = extractSpeakerNetwork(source);
      const stats = network.characters.find((c) => c.name === base.toUpperCase());
      const neighbors = network.edges
        .filter((e) => e.source === base.toUpperCase() || e.target === base.toUpperCase())
        .map((e) => (e.source === base.toUpperCase() ? e.target : e.source));
      return {
        contents: {
          kind: "markdown",
          value: `**Character Cue**: \`${base}\`\n\n- Speaking turns: ${stats?.turns ?? 1}\n- Scenes: ${stats?.scenes.length ?? 1}\n- Co-occurs with: ${neighbors.join(", ") || "none"}`,
        },
        range,
      };
    }
  }

  return null;
}

const FOUNTAIN_STATIC_COMPLETIONS: LspCompletionItem[] = [
  {
    label: "INT. ",
    kind: 14,
    detail: "Interior scene heading",
    documentation: "Standard interior scene heading prefix.",
  },
  {
    label: "EXT. ",
    kind: 14,
    detail: "Exterior scene heading",
    documentation: "Standard exterior scene heading prefix.",
  },
  {
    label: "INT./EXT. ",
    kind: 14,
    detail: "Interior/Exterior scene heading",
    documentation: "Combined interior and exterior scene heading.",
  },
  { label: "EST. ", kind: 14, detail: "Establishing shot", documentation: "Establishing shot scene heading." },
  { label: "CUT TO:", kind: 14, detail: "Transition", documentation: "Standard editorial cut transition." },
  { label: "DISSOLVE TO:", kind: 14, detail: "Transition", documentation: "Standard dissolve transition." },
  { label: "FADE OUT.", kind: 14, detail: "Transition", documentation: "Closing fade out transition." },
  { label: "Title: ", kind: 7, detail: "Title page key", documentation: "Screenplay title metadata." },
  { label: "Author: ", kind: 7, detail: "Title page key", documentation: "Screenplay author metadata." },
  { label: "Draft date: ", kind: 7, detail: "Title page key", documentation: "Screenplay draft date metadata." },
];

/**
 * Returns Fountain screenplay completions (scene prefixes, transitions, title keys, and script characters).
 */
export function getFountainCompletions(source: string, position: LspPosition | number): LspCompletionItem[] {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line] ?? "";
  const prefix = lineText.slice(0, pos.character).trimStart();

  const network = extractSpeakerNetwork(source);
  const charItems: LspCompletionItem[] = network.characters.map((ch) => ({
    label: ch.name,
    kind: 5,
    detail: `Character (${ch.turns} turn${ch.turns === 1 ? "" : "s"})`,
    documentation: `Appears in: ${ch.scenes.join(", ")}`,
  }));

  const all = [...FOUNTAIN_STATIC_COMPLETIONS, ...charItems];
  if (!prefix) return all;
  return all.filter((item) => item.label.toUpperCase().startsWith(prefix.toUpperCase()));
}
