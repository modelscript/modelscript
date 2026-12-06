// SPDX-License-Identifier: AGPL-3.0-or-later

export interface ConlluSentenceRecord {
  readonly kind: "sentence";
  readonly sentenceIndex: number;
  readonly sentId: string | undefined;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface ConlluTokenRecord {
  readonly kind: "token";
  readonly sentenceIndex: number;
  readonly id: string;
  readonly numericId: number | null;
  readonly isEmptyNode: boolean;
  readonly form: string;
  readonly lemma: string;
  readonly upos: string;
  readonly xpos: string;
  readonly feats: string;
  readonly head: number | null;
  readonly deprel: string;
  readonly deps: string;
  readonly misc: string;
  readonly start: number;
  readonly end: number;
}

export interface ConlluMultiwordRecord {
  readonly kind: "multiword";
  readonly sentenceIndex: number;
  readonly id: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
  readonly form: string;
  readonly misc: string;
  readonly start: number;
  readonly end: number;
}

export interface ConlluDependencyEdgeRecord {
  readonly kind: "dependency-edge";
  readonly sentenceIndex: number;
  readonly head: number;
  readonly dependent: number;
  readonly deprel: string;
  readonly start: number;
  readonly end: number;
}

export interface ConlluStandoffDocument {
  readonly text: string;
  readonly sentences: ConlluSentenceRecord[];
  readonly tokens: ConlluTokenRecord[];
  readonly multiwords: ConlluMultiwordRecord[];
  readonly dependencyEdges: ConlluDependencyEdgeRecord[];
}

interface RawSentenceBlock {
  metadata: Record<string, string>;
  rows: string[][];
}

function hasSpaceAfterNo(misc: string): boolean {
  if (!misc || misc === "_") return false;
  return misc.split("|").includes("SpaceAfter=No");
}

function splitSentences(source: string): RawSentenceBlock[] {
  const blocks: RawSentenceBlock[] = [];
  let metadata: Record<string, string> = {};
  let rows: string[][] = [];

  const flush = (): void => {
    if (rows.length > 0 || Object.keys(metadata).length > 0) {
      blocks.push({ metadata, rows });
      metadata = {};
      rows = [];
    }
  };

  for (const rawLine of source.split(/\r?\n/)) {
    if (rawLine.trim() === "") {
      flush();
      continue;
    }
    if (rawLine.startsWith("#")) {
      const body = rawLine.slice(1).trim();
      const eqIdx = body.indexOf("=");
      if (eqIdx > 0) {
        const key = body.slice(0, eqIdx).trim();
        const val = body.slice(eqIdx + 1).trim();
        if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
          metadata[key] = val;
        }
      }
      continue;
    }
    const cols = rawLine.split("\t");
    if (cols.length >= 10) {
      rows.push(cols);
    }
  }
  flush();
  return blocks;
}

/**
 * Lowers a CoNLL-U document into standoff annotation records (`sentence`, `token`,
 * `multiword`, and `dependency-edge`) indexed by character offsets over reconstructed sentence text.
 */
export function lowerConlluToStandoffSpans(source: string): ConlluStandoffDocument {
  const blocks = splitSentences(source);
  const sentences: ConlluSentenceRecord[] = [];
  const tokens: ConlluTokenRecord[] = [];
  const multiwords: ConlluMultiwordRecord[] = [];
  const dependencyEdges: ConlluDependencyEdgeRecord[] = [];

  const docTextParts: string[] = [];
  let docOffset = 0;

  for (let sentIdx = 0; sentIdx < blocks.length; sentIdx++) {
    const block = blocks[sentIdx]!;
    if (sentIdx > 0) {
      docTextParts.push("\n");
      docOffset += 1;
    }

    const sentStart = docOffset;
    let cursor = sentStart;
    const sentTextParts: string[] = [];

    const mwtCovered = new Map<number, { start: number; end: number }>();
    const pendingEdges: Array<{ head: number; dependent: number; deprel: string }> = [];
    const regularTokenSpans = new Map<number, { start: number; end: number }>();

    let pendingSpace = false;

    for (const cols of block.rows) {
      const id = cols[0]!;
      const form = cols[1]!;
      const lemma = cols[2]!;
      const upos = cols[3]!;
      const xpos = cols[4]!;
      const feats = cols[5]!;
      const headStr = cols[6]!;
      const deprel = cols[7]!;
      const deps = cols[8]!;
      const misc = cols[9]!;

      const mwtMatch = /^(\d+)-(\d+)$/.exec(id);
      if (mwtMatch) {
        const rangeStart = Number.parseInt(mwtMatch[1]!, 10);
        const rangeEnd = Number.parseInt(mwtMatch[2]!, 10);

        if (pendingSpace) {
          sentTextParts.push(" ");
          cursor += 1;
        }

        const start = cursor;
        sentTextParts.push(form);
        cursor += form.length;
        const end = cursor;
        pendingSpace = !hasSpaceAfterNo(misc);

        multiwords.push({
          kind: "multiword",
          sentenceIndex: sentIdx,
          id,
          rangeStart,
          rangeEnd,
          form,
          misc,
          start,
          end,
        });

        for (let k = rangeStart; k <= rangeEnd; k++) {
          mwtCovered.set(k, { start, end });
        }
        continue;
      }

      const isEmptyNode = /^\d+\.\d+$/.test(id);
      const isRegular = /^\d+$/.test(id);
      const numericId = isRegular ? Number.parseInt(id, 10) : null;
      const head = /^\d+$/.test(headStr) ? Number.parseInt(headStr, 10) : null;

      let start = cursor;
      let end = cursor;

      if (isEmptyNode) {
        // Empty nodes occupy zero-width standoff span at the current surface cursor
        start = cursor;
        end = cursor;
      } else if (numericId !== null && mwtCovered.has(numericId)) {
        const span = mwtCovered.get(numericId)!;
        start = span.start;
        end = span.end;
      } else {
        if (pendingSpace) {
          sentTextParts.push(" ");
          cursor += 1;
        }
        start = cursor;
        sentTextParts.push(form);
        cursor += form.length;
        end = cursor;
        pendingSpace = !hasSpaceAfterNo(misc);
      }

      tokens.push({
        kind: "token",
        sentenceIndex: sentIdx,
        id,
        numericId,
        isEmptyNode,
        form,
        lemma,
        upos,
        xpos,
        feats,
        head,
        deprel,
        deps,
        misc,
        start,
        end,
      });

      if (numericId !== null) {
        regularTokenSpans.set(numericId, { start, end });
        if (head !== null) {
          pendingEdges.push({ head, dependent: numericId, deprel });
        }
      }
    }

    const sentText = sentTextParts.join("");
    const sentEnd = cursor;
    docTextParts.push(sentText);
    docOffset = sentEnd;

    for (const edge of pendingEdges) {
      const depSpan = regularTokenSpans.get(edge.dependent);
      if (!depSpan) continue;
      if (edge.head === 0) {
        dependencyEdges.push({
          kind: "dependency-edge",
          sentenceIndex: sentIdx,
          head: 0,
          dependent: edge.dependent,
          deprel: edge.deprel,
          start: depSpan.start,
          end: depSpan.end,
        });
      } else {
        const headSpan = regularTokenSpans.get(edge.head);
        const start = headSpan ? Math.min(headSpan.start, depSpan.start) : depSpan.start;
        const end = headSpan ? Math.max(headSpan.end, depSpan.end) : depSpan.end;
        dependencyEdges.push({
          kind: "dependency-edge",
          sentenceIndex: sentIdx,
          head: edge.head,
          dependent: edge.dependent,
          deprel: edge.deprel,
          start,
          end,
        });
      }
    }

    sentences.push({
      kind: "sentence",
      sentenceIndex: sentIdx,
      sentId: block.metadata["sent_id"],
      text: sentText,
      start: sentStart,
      end: sentEnd,
      metadata: block.metadata,
    });
  }

  return {
    text: docTextParts.join(""),
    sentences,
    tokens,
    multiwords,
    dependencyEdges,
  };
}
