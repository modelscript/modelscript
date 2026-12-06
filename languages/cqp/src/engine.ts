// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseCqpSource,
  type CqpAtomNode,
  type CqpBoolNode,
  type CqpQuantifiedItem,
  type CqpQueryAst,
  type CqpSequenceNode,
} from "./ast.js";
import { lintCqpModel, type CqpLintOptions } from "./lints.js";

/**
 * Represents a single corpus token with positional attributes (`word`, `pos`, `lemma`, etc.)
 * and optional structural region markers (e.g. `s: 1`, `p: 1`).
 */
export interface CqpToken {
  readonly word: string;
  readonly pos?: string | undefined;
  readonly lemma?: string | undefined;
  readonly [attr: string]: string | number | boolean | undefined;
}

export interface CqpMatch {
  readonly start: number;
  readonly end: number;
  readonly tokens: readonly CqpToken[];
  readonly captures: Readonly<Record<string, readonly CqpToken[]>>;
}

export interface CqpExecuteOptions extends CqpLintOptions {
  /** Skip semantic lint validation (e.g., to allow custom `within` tags without listing them). */
  allowUnknownWithinTags?: boolean | undefined;
}

type TokenPredicate = (token: CqpToken) => boolean;

function compileRegex(pattern: string, flags: string): RegExp {
  const reFlags = flags.includes("c") ? "i" : "";
  return new RegExp(`^(?:${pattern})$`, reFlags);
}

function compileBoolNode(node: CqpBoolNode): TokenPredicate {
  switch (node.kind) {
    case "or": {
      const preds = node.items.map(compileBoolNode);
      return (tok) => preds.some((p) => p(tok));
    }
    case "and": {
      const preds = node.items.map(compileBoolNode);
      return (tok) => preds.every((p) => p(tok));
    }
    case "not": {
      const inner = compileBoolNode(node.inner);
      return (tok) => !inner(tok);
    }
    case "attr": {
      const re = compileRegex(node.pattern, node.flags);
      const isNeg = node.op === "!=";
      return (tok) => {
        const raw = tok[node.attr];
        if (raw === undefined || raw === null) {
          return isNeg;
        }
        const matched = re.test(String(raw));
        return isNeg ? !matched : matched;
      };
    }
  }
}

interface MatchState {
  pos: number;
  captures: Record<string, [number, number]>;
}

function matchAtom(
  atom: CqpAtomNode,
  tokens: readonly CqpToken[],
  pos: number,
  maxEnd: number,
  captures: Record<string, [number, number]>,
): MatchState[] {
  switch (atom.kind) {
    case "token": {
      if (pos >= maxEnd) return [];
      const tok = tokens[pos]!;
      const pred = atom.expr ? compileBoolNode(atom.expr) : () => true;
      return pred(tok) ? [{ pos: pos + 1, captures }] : [];
    }
    case "word": {
      if (pos >= maxEnd) return [];
      const tok = tokens[pos]!;
      const re = compileRegex(atom.pattern, "");
      return re.test(tok.word) ? [{ pos: pos + 1, captures }] : [];
    }
    case "group": {
      return matchBranches(atom.branches, tokens, pos, maxEnd, captures);
    }
    case "capture": {
      const results = matchAtom(atom.target, tokens, pos, maxEnd, captures);
      return results.map((res) => ({
        pos: res.pos,
        captures: {
          ...res.captures,
          [atom.label]: [pos, res.pos],
        },
      }));
    }
  }
}

function matchQuantifiedItem(
  item: CqpQuantifiedItem,
  tokens: readonly CqpToken[],
  pos: number,
  maxEnd: number,
  captures: Record<string, [number, number]>,
): MatchState[] {
  const min = item.quantifier?.min ?? 1;
  const max = item.quantifier?.max ?? (item.quantifier ? Infinity : 1);
  const captureLabel = item.atom.kind === "capture" ? item.atom.label : undefined;
  const innerAtom = item.atom.kind === "capture" ? item.atom.target : item.atom;

  const layers: MatchState[][] = [[{ pos, captures }]];
  const upperLimit = Number.isFinite(max) ? max : maxEnd - pos;

  for (let rep = 1; rep <= upperLimit; rep++) {
    const prevLayer = layers[rep - 1]!;
    if (prevLayer.length === 0) break;
    const nextLayer: MatchState[] = [];
    const seenPositions = new Set<number>();
    for (const st of prevLayer) {
      const advanced = matchAtom(innerAtom, tokens, st.pos, maxEnd, st.captures);
      for (const nx of advanced) {
        if (nx.pos === st.pos && !Number.isFinite(max)) continue;
        if (!seenPositions.has(nx.pos)) {
          seenPositions.add(nx.pos);
          nextLayer.push(nx);
        }
      }
    }
    if (nextLayer.length === 0) break;
    layers.push(nextLayer);
  }

  const out: MatchState[] = [];
  for (let rep = layers.length - 1; rep >= min; rep--) {
    const layer = layers[rep];
    if (!layer) continue;
    for (const st of layer) {
      if (captureLabel && rep > 0) {
        out.push({
          pos: st.pos,
          captures: {
            ...st.captures,
            [captureLabel]: [pos, st.pos],
          },
        });
      } else {
        out.push(st);
      }
    }
  }
  return out;
}

function matchSequence(
  seq: CqpSequenceNode,
  itemIndex: number,
  tokens: readonly CqpToken[],
  pos: number,
  maxEnd: number,
  captures: Record<string, [number, number]>,
): MatchState[] {
  if (itemIndex >= seq.items.length) {
    return [{ pos, captures }];
  }
  const item = seq.items[itemIndex]!;
  const candidates = matchQuantifiedItem(item, tokens, pos, maxEnd, captures);
  const out: MatchState[] = [];
  for (const st of candidates) {
    out.push(...matchSequence(seq, itemIndex + 1, tokens, st.pos, maxEnd, st.captures));
  }
  return out;
}

function matchBranches(
  branches: readonly CqpSequenceNode[],
  tokens: readonly CqpToken[],
  pos: number,
  maxEnd: number,
  captures: Record<string, [number, number]>,
): MatchState[] {
  const out: MatchState[] = [];
  for (const br of branches) {
    out.push(...matchSequence(br, 0, tokens, pos, maxEnd, captures));
  }
  return out;
}

function computeRegionEnd(tokens: readonly CqpToken[], start: number, withinTag: string | undefined): number {
  if (!withinTag) return tokens.length;
  const startMarker = tokens[start]?.[withinTag];
  if (startMarker === undefined) return tokens.length;
  let end = start + 1;
  while (end < tokens.length && tokens[end]?.[withinTag] === startMarker) {
    end++;
  }
  return end;
}

function runCompiledAst(ast: CqpQueryAst, tokens: readonly CqpToken[]): CqpMatch[] {
  const matches: CqpMatch[] = [];
  const withinTag = ast.within?.tag;

  let i = 0;
  while (i < tokens.length) {
    const regionEnd = computeRegionEnd(tokens, i, withinTag);
    const states = matchBranches(ast.branches, tokens, i, regionEnd, {});
    const best = states.find((st) => st.pos > i) ?? states[0];
    if (best && best.pos > i) {
      const capTokens: Record<string, readonly CqpToken[]> = {};
      for (const [label, [s, e]] of Object.entries(best.captures)) {
        capTokens[label] = tokens.slice(s, e);
      }
      matches.push({
        start: i,
        end: best.pos,
        tokens: tokens.slice(i, best.pos),
        captures: capTokens,
      });
      i = best.pos;
    } else {
      i++;
    }
  }

  return matches;
}

/**
 * Compiles and executes a CQP query string against a sequence of corpus `CqpToken`s.
 *
 * Returns non-overlapping leftmost-longest matches with resolved named captures (`a:[...]`)
 * and structural `within` boundary enforcement when tokens carry matching region attributes.
 */
export function executeCqpQuery(
  query: string,
  tokens: readonly CqpToken[],
  options: CqpExecuteOptions = {},
): CqpMatch[] {
  const model = parseCqpSource(query);
  const diags = lintCqpModel(model, options).filter((d) => !(options.allowUnknownWithinTags && d.code === "CQP2001"));
  if (diags.length > 0) {
    throw new Error(`Invalid CQP query (${diags[0]!.code}): ${diags[0]!.message}`);
  }
  const firstQuery = model.queries[0];
  if (!firstQuery) return [];
  return runCompiledAst(firstQuery, tokens);
}
