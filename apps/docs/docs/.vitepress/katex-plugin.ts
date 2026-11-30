// SPDX-License-Identifier: AGPL-3.0-or-later

import katex from "katex";
import type MarkdownIt from "markdown-it";

type RuleInlineFn = Parameters<MarkdownIt["inline"]["ruler"]["after"]>[2];
type StateInline = Parameters<RuleInlineFn>[0];
type RuleBlockFn = Parameters<MarkdownIt["block"]["ruler"]["after"]>[2];
type StateBlock = Parameters<RuleBlockFn>[0];

function isValidDelim(state: StateInline, pos: number): { canOpen: boolean; canClose: boolean } {
  const max = state.posMax;
  const prevChar = pos > 0 ? state.src.charCodeAt(pos - 1) : -1;
  const nextChar = pos + 1 <= max ? state.src.charCodeAt(pos + 1) : -1;

  let canOpen = true;
  let canClose = true;

  // Opening '$' cannot be followed by whitespace; closing '$' cannot be preceded by whitespace
  // or followed by an ASCII digit (avoids matching currency like "$10 and $20").
  if (prevChar === 0x20 /* ' ' */ || prevChar === 0x09 /* '\t' */ || (nextChar >= 0x30 && nextChar <= 0x39)) {
    canClose = false;
  }
  if (nextChar === 0x20 /* ' ' */ || nextChar === 0x09 /* '\t' */) {
    canOpen = false;
  }
  return { canOpen, canClose };
}

function mathInlineRule(state: StateInline, silent: boolean): boolean {
  if (state.src[state.pos] !== "$") return false;

  const firstDelim = isValidDelim(state, state.pos);
  if (!firstDelim.canOpen) {
    if (!silent) state.pending += "$";
    state.pos += 1;
    return true;
  }

  const start = state.pos + 1;
  let match = start;
  while ((match = state.src.indexOf("$", match)) !== -1) {
    let pos = match - 1;
    while (state.src[pos] === "\\") pos -= 1;
    if ((match - pos) % 2 === 1) break;
    match += 1;
  }

  if (match === -1) {
    if (!silent) state.pending += "$";
    state.pos = start;
    return true;
  }

  if (match - start === 0) {
    if (!silent) state.pending += "$$";
    state.pos = start + 1;
    return true;
  }

  const secondDelim = isValidDelim(state, match);
  if (!secondDelim.canClose) {
    if (!silent) state.pending += "$";
    state.pos = start;
    return true;
  }

  if (!silent) {
    const token = state.push("math_inline", "math", 0);
    token.markup = "$";
    token.content = state.src.slice(start, match);
  }

  state.pos = match + 1;
  return true;
}

function mathBlockRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  let pos = state.bMarks[startLine]! + state.tShift[startLine]!;
  let max = state.eMarks[startLine]!;

  if (pos + 2 > max || state.src.slice(pos, pos + 2) !== "$$") return false;
  pos += 2;

  let firstLine = state.src.slice(pos, max);
  let nextLine = startLine;
  let found = false;
  let lastLine = "";

  if (silent) return true;

  if (firstLine.trim().endsWith("$$")) {
    firstLine = firstLine.trim().slice(0, -2);
    found = true;
  }

  while (!found) {
    nextLine += 1;
    if (nextLine >= endLine) break;
    pos = state.bMarks[nextLine]! + state.tShift[nextLine]!;
    max = state.eMarks[nextLine]!;
    if (pos < max && state.tShift[nextLine]! < state.blkIndent) break;
    const lineText = state.src.slice(pos, max);
    if (lineText.trim().endsWith("$$")) {
      const lastPos = state.src.slice(0, max).lastIndexOf("$$");
      lastLine = state.src.slice(pos, lastPos);
      found = true;
    }
  }

  state.line = nextLine + 1;
  const token = state.push("math_block", "math", 0);
  token.block = true;
  token.content =
    (firstLine && firstLine.trim() ? firstLine + "\n" : "") +
    state.getLines(startLine + 1, nextLine, state.tShift[startLine]!, true) +
    (lastLine && lastLine.trim() ? lastLine : "");
  token.map = [startLine, state.line];
  token.markup = "$$";
  return true;
}

export function katexMarkdownPlugin(md: MarkdownIt): void {
  md.inline.ruler.after("escape", "math_inline", mathInlineRule);
  md.block.ruler.after("blockquote", "math_block", mathBlockRule, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  });

  md.renderer.rules["math_inline"] = (tokens, idx) => {
    const tex = tokens[idx]?.content ?? "";
    const html = katex.renderToString(tex, { displayMode: false, throwOnError: false, strict: false });
    return `<span class="vp-katex-inline" v-pre>${html}</span>`;
  };

  md.renderer.rules["math_block"] = (tokens, idx) => {
    const tex = tokens[idx]?.content ?? "";
    const html = katex.renderToString(tex, { displayMode: true, throwOnError: false, strict: false });
    return `<div class="vp-katex-block" v-pre>${html}</div>\n`;
  };
}
