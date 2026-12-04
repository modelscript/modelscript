// SPDX-License-Identifier: AGPL-3.0-or-later

export interface KiCadTransformEdit {
  mode: "translate" | "rotate" | "scale";
  delta?: [number, number, number] | undefined;
  newPosition?: [number, number, number] | undefined;
  newRotation?: [number, number, number] | undefined;
  refdes?: string | undefined;
  boardScale?: number | undefined;
}

export interface KiCadPatchResult {
  applied: boolean;
  updatedSource: string;
  replacedRange?: { startOffset: number; endOffset: number } | undefined;
  newText?: string | undefined;
  locked?: boolean | undefined;
  lockReason?: string | undefined;
}

interface SexpToken {
  kind: "lparen" | "rparen" | "atom";
  value: string;
  start: number;
  end: number;
}

function tokenizeSexp(source: string): SexpToken[] {
  const tokens: SexpToken[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === ";") {
      // S-expression line comment
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      let val = "";
      while (i < n) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < n) {
          val += source[i + 1]!;
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        val += c;
        i++;
      }
      tokens.push({ kind: "atom", value: val, start, end: i });
      continue;
    }
    const start = i;
    while (i < n && !/\s|\(|\)|"|;/.test(source[i]!)) {
      i++;
    }
    tokens.push({ kind: "atom", value: source.slice(start, i), start, end: i });
  }
  return tokens;
}

interface SexpSpan {
  head: string;
  start: number;
  end: number;
  headEnd: number;
  directChildren: SexpSpan[];
  atoms: SexpToken[];
}

function parseSexpBlock(tokens: SexpToken[], openIdx: number): { span: SexpSpan; nextIdx: number } {
  const openTok = tokens[openIdx]!;
  let i = openIdx + 1;
  let head = "";
  let headEnd = openTok.end;
  const directChildren: SexpSpan[] = [];
  const atoms: SexpToken[] = [];

  if (i < tokens.length && tokens[i]!.kind === "atom") {
    head = tokens[i]!.value;
    headEnd = tokens[i]!.end;
    i++;
  }

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === "rparen") {
      return {
        span: { head, start: openTok.start, end: tok.end, headEnd, directChildren, atoms },
        nextIdx: i + 1,
      };
    }
    if (tok.kind === "lparen") {
      const child = parseSexpBlock(tokens, i);
      directChildren.push(child.span);
      i = child.nextIdx;
      continue;
    }
    atoms.push(tok);
    i++;
  }

  const lastEnd = tokens[tokens.length - 1]?.end ?? openTok.end;
  return {
    span: { head, start: openTok.start, end: lastEnd, headEnd, directChildren, atoms },
    nextIdx: tokens.length,
  };
}

function collectFootprintBlocks(root: SexpSpan): SexpSpan[] {
  const results: SexpSpan[] = [];
  const stack: SexpSpan[] = [root];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    const h = curr.head.toLowerCase();
    if (h === "footprint" || h === "module") {
      results.push(curr);
      continue;
    }
    for (let i = curr.directChildren.length - 1; i >= 0; i--) {
      stack.push(curr.directChildren[i]!);
    }
  }
  return results;
}

function extractFootprintRefdes(fp: SexpSpan): string {
  for (const child of fp.directChildren) {
    const h = child.head.toLowerCase();
    if (h === "property") {
      const key = child.atoms[0]?.value?.toLowerCase();
      if (key === "reference") {
        return child.atoms[1]?.value ?? "";
      }
    }
    if (h === "fp_text") {
      const kind = child.atoms[0]?.value?.toLowerCase();
      if (kind === "reference") {
        return child.atoms[1]?.value ?? "";
      }
    }
  }
  return "";
}

function formatKiCadNum(v: number): string {
  const rounded = Number(v.toFixed(4));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/**
 * Patches a KiCad PCB footprint's direct `(at x y [angle])` S-expression from a 3D gizmo edit.
 */
export function patchKiCadFootprintTransform(
  source: string,
  componentName: string,
  edit: KiCadTransformEdit,
): KiCadPatchResult {
  if (!source.trim() || !componentName.trim()) {
    return { applied: false, updatedSource: source };
  }

  if (edit.mode === "scale") {
    return {
      applied: false,
      updatedSource: source,
      locked: true,
      lockReason: "KiCad PCB footprints cannot be scaled.",
    };
  }

  const targetRefdes = (edit.refdes || componentName.replace(/^(?:pcb_fp_|fp_)/i, "")).trim();
  if (!targetRefdes) {
    return { applied: false, updatedSource: source };
  }

  const tokens = tokenizeSexp(source);
  const footprints: SexpSpan[] = [];
  let idx = 0;
  while (idx < tokens.length) {
    if (tokens[idx]!.kind === "lparen") {
      const parsed = parseSexpBlock(tokens, idx);
      footprints.push(...collectFootprintBlocks(parsed.span));
      idx = parsed.nextIdx;
    } else {
      idx++;
    }
  }

  const fp = footprints.find((cand) => extractFootprintRefdes(cand) === targetRefdes);
  if (!fp) {
    return { applied: false, updatedSource: source };
  }

  const atChild = fp.directChildren.find((c) => c.head.toLowerCase() === "at");
  const scale = edit.boardScale && edit.boardScale > 0 ? edit.boardScale : 1;

  const curX = atChild ? Number(atChild.atoms[0]?.value ?? 0) : 0;
  const curY = atChild ? Number(atChild.atoms[1]?.value ?? 0) : 0;
  const hasAngle = Boolean(atChild && atChild.atoms[2] !== undefined);
  const curAngle = hasAngle ? Number(atChild!.atoms[2]!.value) : 0;

  let newX = curX;
  let newY = curY;
  let newAngle = curAngle;

  if (edit.mode === "translate") {
    const dx = edit.delta?.[0] ?? 0;
    const dz = edit.delta?.[2] ?? 0;
    if (edit.delta) {
      newX = curX + dx / scale;
      newY = curY + dz / scale;
    } else if (edit.newPosition) {
      newX = edit.newPosition[0] / scale;
      newY = edit.newPosition[2] / scale;
    }
  } else if (edit.mode === "rotate") {
    const deltaYDeg = edit.delta?.[1] ?? 0;
    if (edit.delta) {
      newAngle = (((curAngle - deltaYDeg) % 360) + 360) % 360;
    } else if (edit.newRotation) {
      newAngle = ((-edit.newRotation[1] % 360) + 360) % 360;
    }
  }

  const includeAngle = hasAngle || Math.abs(newAngle) > 1e-4;
  const newText = `(at ${formatKiCadNum(newX)} ${formatKiCadNum(newY)}${
    includeAngle ? ` ${formatKiCadNum(newAngle)}` : ""
  })`;

  if (atChild) {
    const updatedSource = source.slice(0, atChild.start) + newText + source.slice(atChild.end);
    return {
      applied: updatedSource !== source,
      updatedSource,
      replacedRange: { startOffset: atChild.start, endOffset: atChild.end },
      newText,
    };
  }

  const insertAt = fp.atoms[0]?.end ?? fp.headEnd;
  const insertion = ` ${newText}`;
  const updatedSource = source.slice(0, insertAt) + insertion + source.slice(insertAt);
  return {
    applied: true,
    updatedSource,
    replacedRange: { startOffset: insertAt, endOffset: insertAt },
    newText: insertion,
  };
}
