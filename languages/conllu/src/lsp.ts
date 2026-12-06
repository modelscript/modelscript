// SPDX-License-Identifier: AGPL-3.0-or-later

import { UD_UPOS_SET, UD_UPOS_TAGS } from "./lints.js";

export interface ConlluLspPosition {
  line: number;
  character: number;
}

export interface ConlluLspRange {
  start: ConlluLspPosition;
  end: ConlluLspPosition;
}

export interface ConlluLspLocation {
  uri: string;
  range: ConlluLspRange;
}

export enum ConlluLspSymbolKind {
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
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

export interface ConlluLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: ConlluLspSymbolKind;
  range: ConlluLspRange;
  selectionRange: ConlluLspRange;
  children?: ConlluLspDocumentSymbol[] | undefined;
}

export interface ConlluLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: ConlluLspRange | undefined;
}

export interface ConlluLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const CONLLU_COLUMNS: ReadonlyArray<{ name: string; description: string }> = [
  {
    name: "ID",
    description:
      "Word index, integer starting at 1 for each new sentence; may be a range (MWT) or decimal (empty node).",
  },
  { name: "FORM", description: "Word form or punctuation symbol." },
  { name: "LEMMA", description: "Lemma or stem of word form." },
  { name: "UPOS", description: "Universal part-of-speech tag (one of 17 UD v2 tags, or `_` for multiword tokens)." },
  { name: "XPOS", description: "Language-specific part-of-speech tag; underscore if not available." },
  {
    name: "FEATS",
    description: "List of morphological features from the universal feature inventory (`Key=Val|...`), or `_`.",
  },
  { name: "HEAD", description: "Head of the current word, which is either a value of `ID` or `0` (root)." },
  {
    name: "DEPREL",
    description: "Universal dependency relation to the `HEAD` (`root` iff `HEAD = 0`) or a defined subtype.",
  },
  { name: "DEPS", description: "Enhanced dependency graph in the form of a list of `head:deprel` pairs, or `_`." },
  { name: "MISC", description: "Any other annotation (e.g., `SpaceAfter=No`), or `_`." },
];

const UPOS_DESCRIPTIONS: Readonly<Record<string, string>> = {
  ADJ: "Adjective: word that typically modifies nouns and specifies their properties or attributes.",
  ADP: "Adposition: cover term for prepositions and postpositions.",
  ADV: "Adverb: word that typically modifies verbs for categories such as time, place, direction, or manner.",
  AUX: "Auxiliary: function word that accompanies the lexical verb of a verb phrase.",
  CCONJ: "Coordinating conjunction: links words or larger constituents without subordinating one to the other.",
  DET: "Determiner: word that modifies a noun or noun phrase to express reference.",
  INTJ: "Interjection: word typically used as an exclamation or part of an exclamation.",
  NOUN: "Noun: part of speech denoting a person, place, thing, animal, or idea.",
  NUM: "Numeral: word, functioning most typically as a determiner, adjective, or pronoun, expressing a number.",
  PART: "Particle: function word that must be associated with another word or phrase to impart meaning.",
  PRON: "Pronoun: word that substitutes for nouns or noun phrases.",
  PROPN: "Proper noun: noun (or nominal content word) that is the name (or part of the name) of a specific entity.",
  PUNCT: "Punctuation: non-alphabetical character and character groups used to delimit linguistic units.",
  SCONJ: "Subordinating conjunction: conjunction that links constructions by making one a constituent of the other.",
  SYM: "Symbol: word-like entity that differs from ordinary words by form, function, or both.",
  VERB: "Verb: member of the syntactic class of words that typically signal events and actions.",
  X: "Other: used for words that for some reason cannot be assigned a real part-of-speech category.",
};

const UD_DEPRELS: ReadonlyArray<{ rel: string; desc: string }> = [
  { rel: "root", desc: "Root of the sentence (paired with HEAD = 0)" },
  { rel: "nsubj", desc: "Nominal subject" },
  { rel: "obj", desc: "Direct object" },
  { rel: "iobj", desc: "Indirect object" },
  { rel: "csubj", desc: "Clausal subject" },
  { rel: "ccomp", desc: "Clausal complement" },
  { rel: "xcomp", desc: "Open clausal complement" },
  { rel: "obl", desc: "Oblique nominal" },
  { rel: "advcl", desc: "Adverbial clause modifier" },
  { rel: "advmod", desc: "Adverbial modifier" },
  { rel: "aux", desc: "Auxiliary" },
  { rel: "cop", desc: "Copula" },
  { rel: "mark", desc: "Marker introducing a subordinate clause" },
  { rel: "nmod", desc: "Nominal modifier" },
  { rel: "appos", desc: "Appositional modifier" },
  { rel: "nummod", desc: "Numeric modifier" },
  { rel: "acl", desc: "Clausal modifier of noun (adnominal clause)" },
  { rel: "amod", desc: "Adjectival modifier" },
  { rel: "det", desc: "Determiner" },
  { rel: "case", desc: "Case marking (preposition/postposition)" },
  { rel: "conj", desc: "Conjunct" },
  { rel: "cc", desc: "Coordinating conjunction" },
  { rel: "compound", desc: "Compound" },
  { rel: "fixed", desc: "Fixed multiword expression" },
  { rel: "flat", desc: "Flat multiword expression" },
  { rel: "punct", desc: "Punctuation" },
  { rel: "dep", desc: "Unspecified dependency" },
];

interface ParsedLineInfo {
  lineIndex: number;
  raw: string;
  kind: "blank" | "metadata" | "comment" | "token";
  metaKey?: string | undefined;
  metaVal?: string | undefined;
  columns?: string[] | undefined;
  colRanges?: Array<{ startChar: number; endChar: number }> | undefined;
}

interface ParsedSentenceBlock {
  index: number;
  startLine: number;
  endLine: number;
  endChar: number;
  sentId?: string | undefined;
  text?: string | undefined;
  lines: ParsedLineInfo[];
}

function parseLinesAndSentences(text: string): {
  lineInfos: ParsedLineInfo[];
  sentences: ParsedSentenceBlock[];
} {
  const rawLines = text.split(/\r?\n/);
  const lineInfos: ParsedLineInfo[] = [];
  const sentences: ParsedSentenceBlock[] = [];

  let activeLines: ParsedLineInfo[] = [];
  let sentStartLine = 0;

  const flush = (): void => {
    if (activeLines.length === 0) return;
    const last = activeLines[activeLines.length - 1]!;
    let sentId: string | undefined;
    let sentText: string | undefined;
    for (const l of activeLines) {
      if (l.metaKey === "sent_id") sentId = l.metaVal;
      else if (l.metaKey === "text") sentText = l.metaVal;
    }
    sentences.push({
      index: sentences.length,
      startLine: sentStartLine,
      endLine: last.lineIndex,
      endChar: last.raw.length,
      sentId,
      text: sentText,
      lines: activeLines,
    });
    activeLines = [];
  };

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    if (raw.trim() === "") {
      lineInfos.push({ lineIndex: i, raw, kind: "blank" });
      flush();
      continue;
    }
    if (activeLines.length === 0) sentStartLine = i;

    if (raw.startsWith("#")) {
      const body = raw.slice(1).trim();
      const eqIdx = body.indexOf("=");
      if (eqIdx > 0) {
        const key = body.slice(0, eqIdx).trim();
        const val = body.slice(eqIdx + 1).trim();
        if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
          const info: ParsedLineInfo = { lineIndex: i, raw, kind: "metadata", metaKey: key, metaVal: val };
          lineInfos.push(info);
          activeLines.push(info);
          continue;
        }
      }
      const info: ParsedLineInfo = { lineIndex: i, raw, kind: "comment" };
      lineInfos.push(info);
      activeLines.push(info);
      continue;
    }

    const columns = raw.split("\t");
    const colRanges: Array<{ startChar: number; endChar: number }> = [];
    let ch = 0;
    for (const col of columns) {
      colRanges.push({ startChar: ch, endChar: ch + col.length });
      ch += col.length + 1;
    }
    const info: ParsedLineInfo = { lineIndex: i, raw, kind: "token", columns, colRanges };
    lineInfos.push(info);
    activeLines.push(info);
  }
  flush();

  return { lineInfos, sentences };
}

/**
 * Extracts hierarchical LSP DocumentSymbols for CoNLL-U sentences, metadata comments, and tokens.
 */
export function getConlluDocumentSymbols(text: string): ConlluLspDocumentSymbol[] {
  if (!text.trim()) return [];
  const { sentences } = parseLinesAndSentences(text);

  return sentences.map((sent) => {
    const children: ConlluLspDocumentSymbol[] = [];
    for (const l of sent.lines) {
      const lr: ConlluLspRange = {
        start: { line: l.lineIndex, character: 0 },
        end: { line: l.lineIndex, character: l.raw.length },
      };
      if (l.kind === "metadata" && l.metaKey) {
        children.push({
          name: `# ${l.metaKey}`,
          detail: l.metaVal ?? "",
          kind: ConlluLspSymbolKind.Property,
          range: lr,
          selectionRange: lr,
        });
      } else if (l.kind === "token" && l.columns) {
        const id = l.columns[0] ?? "";
        const form = l.columns[1] ?? "";
        const upos = l.columns[3] ?? "_";
        const head = l.columns[6] ?? "_";
        const deprel = l.columns[7] ?? "_";
        children.push({
          name: `${id}: ${form}`,
          detail: `${upos} (${deprel} -> ${head})`,
          kind: ConlluLspSymbolKind.Variable,
          range: lr,
          selectionRange: lr,
        });
      }
    }

    const sentRange: ConlluLspRange = {
      start: { line: sent.startLine, character: 0 },
      end: { line: sent.endLine, character: sent.endChar },
    };
    const firstLine = sent.lines[0];
    const selRange: ConlluLspRange = firstLine
      ? {
          start: { line: firstLine.lineIndex, character: 0 },
          end: { line: firstLine.lineIndex, character: firstLine.raw.length },
        }
      : sentRange;

    return {
      name: sent.sentId ? `Sentence ${sent.sentId}` : `Sentence #${sent.index + 1}`,
      ...(sent.text ? { detail: sent.text } : {}),
      kind: ConlluLspSymbolKind.Module,
      range: sentRange,
      selectionRange: selRange,
      ...(children.length > 0 ? { children } : {}),
    };
  });
}

function findColumnIndexAtChar(line: ParsedLineInfo, character: number): number {
  if (!line.colRanges) return 0;
  for (let i = 0; i < line.colRanges.length; i++) {
    const r = line.colRanges[i]!;
    if (character >= r.startChar && character <= r.endChar) {
      return i;
    }
  }
  return Math.max(0, line.colRanges.length - 1);
}

/**
 * Provides column-aware CoNLL-U hover documentation (column schema, UD v2 UPOS tags,
 * dependency head resolution, and sentence metadata).
 */
export function getConlluHover(text: string, position: ConlluLspPosition): ConlluLspHover | null {
  if (!text.trim()) return null;
  const { lineInfos, sentences } = parseLinesAndSentences(text);
  const line = lineInfos[position.line];
  if (!line || line.kind === "blank") return null;

  const lineRange: ConlluLspRange = {
    start: { line: line.lineIndex, character: 0 },
    end: { line: line.lineIndex, character: line.raw.length },
  };

  if (line.kind === "metadata" && line.metaKey) {
    return {
      contents: {
        kind: "markdown",
        value: `### CoNLL-U Metadata \`${line.metaKey}\`\n\n**Value:** \`${line.metaVal ?? ""}\``,
      },
      range: lineRange,
    };
  }

  if (line.kind === "comment") {
    return {
      contents: {
        kind: "markdown",
        value: `### CoNLL-U Comment\n\n\`${line.raw}\``,
      },
      range: lineRange,
    };
  }

  const cols = line.columns ?? [];
  const colIdx = findColumnIndexAtChar(line, position.character);
  const colMeta = CONLLU_COLUMNS[colIdx];
  const cellValue = cols[colIdx] ?? "";
  const colSpan = line.colRanges?.[colIdx];
  const cellRange: ConlluLspRange = colSpan
    ? {
        start: { line: line.lineIndex, character: colSpan.startChar },
        end: { line: line.lineIndex, character: colSpan.endChar },
      }
    : lineRange;

  const md: string[] = [];
  if (colMeta) {
    md.push(`### Column ${colIdx + 1}: **${colMeta.name}** = \`${cellValue}\``);
    md.push(colMeta.description);
  } else {
    md.push(`### Extra Column ${colIdx + 1}: \`${cellValue}\``);
  }

  if (colIdx === 3 && cellValue !== "_") {
    const desc = UPOS_DESCRIPTIONS[cellValue];
    md.push(
      desc
        ? `**UD v2 UPOS \`${cellValue}\`:** ${desc}`
        : `**Warning:** \`${cellValue}\` is not one of the 17 canonical UD v2 UPOS tags.`,
    );
  }

  if (colIdx === 6) {
    if (cellValue === "0") {
      md.push("**Head Target:** `0` (Sentence ROOT)");
    } else if (/^\d+$/.test(cellValue)) {
      const sent = sentences.find((s) => line.lineIndex >= s.startLine && line.lineIndex <= s.endLine);
      const headLine = sent?.lines.find((l) => l.kind === "token" && l.columns?.[0] === cellValue);
      if (headLine?.columns) {
        md.push(`**Head Token #${cellValue}:** \`${headLine.columns[1] ?? ""}\` (${headLine.columns[3] ?? "_"})`);
      }
    }
  }

  if (colIdx === 7 && cellValue !== "_") {
    const baseRel = cellValue.split(":")[0] ?? cellValue;
    const relMeta = UD_DEPRELS.find((d) => d.rel === baseRel);
    if (relMeta) {
      md.push(`**UD v2 Relation \`${cellValue}\`:** ${relMeta.desc}`);
    }
  }

  const id = cols[0] ?? "";
  const form = cols[1] ?? "";
  const lemma = cols[2] ?? "";
  const upos = cols[3] ?? "";
  const head = cols[6] ?? "";
  const deprel = cols[7] ?? "";
  md.push(
    `**Token Summary:** \`#${id}\` **${form}** (lemma \`${lemma}\`, UPOS \`${upos}\`, \`${deprel}\` -> \`${head}\`)`,
  );

  return {
    contents: { kind: "markdown", value: md.join("\n\n") },
    range: cellRange,
  };
}

/**
 * Provides column-aware CoNLL-U completions (17 UD v2 UPOS tags, dependency relations,
 * morphological features, sentence head IDs, and metadata comment keys).
 */
export function getConlluCompletions(text: string, position: ConlluLspPosition): ConlluLspCompletionItem[] {
  const { lineInfos, sentences } = parseLinesAndSentences(text);
  const line = lineInfos[position.line];

  if (line && (line.kind === "metadata" || line.kind === "comment" || line.raw.trimStart().startsWith("#"))) {
    return [
      { label: "sent_id", kind: 10, detail: "Sentence identifier", insertText: "sent_id = " },
      { label: "text", kind: 10, detail: "Original untokenized sentence text", insertText: "text = " },
      { label: "newdoc id", kind: 10, detail: "Start of a new document", insertText: "newdoc id = " },
      { label: "newpar id", kind: 10, detail: "Start of a new paragraph", insertText: "newpar id = " },
    ];
  }

  if (line && line.kind === "token") {
    const beforeCursor = line.raw.slice(0, position.character);
    const colIdx = beforeCursor.split("\t").length - 1;

    if (colIdx === 3) {
      return UD_UPOS_TAGS.map((tag) => ({
        label: tag,
        kind: 22,
        detail: "UD v2 UPOS tag",
        ...(UPOS_DESCRIPTIONS[tag] !== undefined ? { documentation: UPOS_DESCRIPTIONS[tag] } : {}),
        insertText: tag,
      }));
    }

    if (colIdx === 6) {
      const sent = sentences.find((s) => line.lineIndex >= s.startLine && line.lineIndex <= s.endLine);
      const items: ConlluLspCompletionItem[] = [
        { label: "0", kind: 16, detail: "Sentence ROOT (HEAD = 0)", insertText: "0" },
      ];
      for (const l of sent?.lines ?? []) {
        if (l.kind === "token" && l.columns && /^\d+$/.test(l.columns[0] ?? "")) {
          const tid = l.columns[0]!;
          items.push({
            label: tid,
            kind: 13,
            detail: `${l.columns[1] ?? ""} (${l.columns[3] ?? "_"})`,
            insertText: tid,
          });
        }
      }
      return items;
    }

    if (colIdx === 7) {
      return UD_DEPRELS.map((d) => ({
        label: d.rel,
        kind: 22,
        detail: d.desc,
        insertText: d.rel,
      }));
    }

    if (colIdx === 5) {
      return [
        "Case=Nom",
        "Case=Acc",
        "Case=Gen",
        "Case=Dat",
        "Number=Sing",
        "Number=Plur",
        "Tense=Pres",
        "Tense=Past",
        "VerbForm=Fin",
        "VerbForm=Inf",
        "Definite=Def",
        "Mood=Ind",
        "Person=3",
        "_",
      ].map((feat) => ({
        label: feat,
        kind: 10,
        detail: "UD morphological feature",
        insertText: feat,
      }));
    }

    if (colIdx === 9) {
      return [
        { label: "SpaceAfter=No", kind: 10, detail: "No whitespace follows this token", insertText: "SpaceAfter=No" },
        { label: "_", kind: 21, detail: "Unspecified MISC value", insertText: "_" },
      ];
    }
  }

  const fallback: ConlluLspCompletionItem[] = UD_UPOS_TAGS.map((tag) => ({
    label: tag,
    kind: 22,
    detail: `UD v2 UPOS tag${UD_UPOS_SET.has(tag) ? "" : ""}`,
    ...(UPOS_DESCRIPTIONS[tag] !== undefined ? { documentation: UPOS_DESCRIPTIONS[tag] } : {}),
    insertText: tag,
  }));
  fallback.push(
    { label: "# sent_id = ", kind: 14, detail: "Sentence ID metadata comment", insertText: "# sent_id = " },
    { label: "# text = ", kind: 14, detail: "Sentence text metadata comment", insertText: "# text = " },
  );
  return fallback;
}

/**
 * Resolves Go-to-Definition from a token's `HEAD` cell to its head token line in the same sentence.
 */
export function getConlluDefinition(
  text: string,
  position: ConlluLspPosition,
  uri = "file:///treebank.conllu",
): ConlluLspLocation | null {
  if (!text.trim()) return null;
  const { lineInfos, sentences } = parseLinesAndSentences(text);
  const line = lineInfos[position.line];
  if (!line || line.kind !== "token" || !line.columns) return null;

  const colIdx = findColumnIndexAtChar(line, position.character);
  if (colIdx !== 6) return null;

  const headStr = line.columns[6] ?? "";
  if (!/^\d+$/.test(headStr) || headStr === "0") return null;

  const sent = sentences.find((s) => line.lineIndex >= s.startLine && line.lineIndex <= s.endLine);
  const target = sent?.lines.find((l) => l.kind === "token" && l.columns?.[0] === headStr);
  if (!target) return null;

  return {
    uri,
    range: {
      start: { line: target.lineIndex, character: 0 },
      end: { line: target.lineIndex, character: target.raw.length },
    },
  };
}
