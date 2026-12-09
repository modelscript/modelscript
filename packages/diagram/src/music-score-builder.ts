// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — Music Score Engraving SVG Builder & MEI / Humdrum Parsers.
 *
 * Pure headless SVG music notation renderer supporting:
 *   - 5-line treble (`G2`) and bass (`F4`) staves (including multi-staff grand staff)
 *   - Vector SVG clef paths (treble G-clef & bass F-clef)
 *   - Time signatures, key signatures, barlines, double final barlines, measure numbers
 *   - Filled/hollow noteheads (whole, half, quarter, eighth, sixteenth), stems, flags, dots
 *   - Ledger lines above/below staff & accidentals (`#`, `b`, `n`)
 *   - Rests & chord stacking
 *   - Counterpoint violation highlights (e.g., parallel fifths/octaves in red)
 *   - Light/dark themes
 *   - `parseMeiToScoreInput(xml)` and `parseHumdrumToScoreInput(krn)`
 */

import { escapeXml } from "./utils/xml.js";

// ============================================================================
// Public Types
// ============================================================================

export type MusicScoreTheme = "light" | "dark";
export type MusicScoreClef = "treble" | "bass";

export interface MusicScoreNote {
  readonly id?: string | undefined;
  /** Pitch string such as `"C4"`, `"F#4"`, `"Bb3"`, or `"c'4"`. */
  readonly pitch?: string | undefined;
  /** Pitch letter name (`"c"`..`"g"`, case-insensitive). */
  readonly pname?: string | undefined;
  /** Scientific pitch octave (e.g., `4` for middle C). */
  readonly oct?: number | undefined;
  /** Accidental symbol (`"#"` | `"b"` | `"n"`). */
  readonly accidental?: "#" | "b" | "n" | undefined;
  /** Duration name or reciprocal (`"whole"`, `"half"`, `"quarter"`, `"eighth"`, `"sixteenth"`, `"1"`, `"2"`, `"4"`, `"8"`, `"16"`). */
  readonly duration?: string | number | undefined;
  /** Number of augmentation dots. */
  readonly dots?: number | undefined;
  /** True when this event is a rest rather than a pitched note. */
  readonly rest?: boolean | undefined;
  /** Optional voice identifier. */
  readonly voice?: number | string | undefined;
  /** Optional 1-based staff number. */
  readonly staff?: number | undefined;
  /** Optional lyric syllable. */
  readonly lyric?: string | undefined;
  /** Optional simultaneous chord pitches. */
  readonly chordNotes?: readonly MusicScoreNote[] | undefined;
}

export interface MusicScoreStaffSlice {
  readonly staffNumber: number;
  readonly clef?: MusicScoreClef | undefined;
  readonly notes: readonly MusicScoreNote[];
}

export interface MusicScoreCounterpointViolation {
  readonly kind: string;
  readonly measure: number;
  readonly beat?: number | undefined;
  readonly noteIds?: readonly string[] | undefined;
  readonly noteIndices?: readonly number[] | undefined;
  readonly message?: string | undefined;
}

export interface MusicScoreMeasure {
  readonly number: number;
  readonly clef?: MusicScoreClef | undefined;
  readonly timeSignature?: string | undefined;
  readonly keySignature?: string | undefined;
  readonly notes: readonly MusicScoreNote[];
  readonly staves?: readonly MusicScoreStaffSlice[] | undefined;
}

export interface MusicScoreInput {
  readonly title?: string | undefined;
  readonly composer?: string | undefined;
  readonly clef?: MusicScoreClef | undefined;
  readonly timeSignature?: string | undefined;
  readonly keySignature?: string | undefined;
  readonly measures: readonly MusicScoreMeasure[];
  readonly violations?: readonly MusicScoreCounterpointViolation[] | undefined;
  readonly theme?: MusicScoreTheme | undefined;
}

export interface MusicScoreSvgOptions {
  readonly theme?: MusicScoreTheme | undefined;
  readonly title?: string | undefined;
  readonly width?: number | undefined;
  readonly measureWidth?: number | undefined;
  readonly detectCounterpoint?: boolean | undefined;
}

// ============================================================================
// Theme Palette
// ============================================================================

interface MusicScorePalette {
  bg: string;
  headerBg: string;
  border: string;
  fg: string;
  muted: string;
  staffLine: string;
  noteFill: string;
  accent: string;
  violation: string;
  violationBg: string;
}

function getScorePalette(theme: MusicScoreTheme): MusicScorePalette {
  if (theme === "dark") {
    return {
      bg: "#0f172a",
      headerBg: "#1e293b",
      border: "#334155",
      fg: "#f8fafc",
      muted: "#94a3b8",
      staffLine: "#64748b",
      noteFill: "#f8fafc",
      accent: "#38bdf8",
      violation: "#fb7185",
      violationBg: "rgba(251, 113, 133, 0.18)",
    };
  }
  return {
    bg: "#ffffff",
    headerBg: "#f8fafc",
    border: "#cbd5e1",
    fg: "#0f172a",
    muted: "#475569",
    staffLine: "#475569",
    noteFill: "#0f172a",
    accent: "#0284c7",
    violation: "#e11d48",
    violationBg: "rgba(225, 29, 72, 0.12)",
  };
}

// ============================================================================
// Pitch & Duration Utilities
// ============================================================================

const LETTER_TO_DIATONIC: Record<string, number> = {
  c: 0,
  d: 1,
  e: 2,
  f: 3,
  g: 4,
  a: 5,
  b: 6,
};

const LETTER_TO_SEMITONE: Record<string, number> = {
  c: 0,
  d: 2,
  e: 4,
  f: 5,
  g: 7,
  a: 9,
  b: 11,
};

interface ResolvedPitch {
  letter: string;
  octave: number;
  accidental: "#" | "b" | "n" | undefined;
  diatonicIndex: number;
  midi: number;
}

function normalizeAccidental(raw: string | undefined): "#" | "b" | "n" | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "#" || lower === "s" || lower === "sharp" || lower === "♯") return "#";
  if (lower === "b" || lower === "f" || lower === "-" || lower === "flat" || lower === "♭") return "b";
  if (lower === "n" || lower === "nat" || lower === "natural" || lower === "♮") return "n";
  return undefined;
}

function resolveNotePitch(note: MusicScoreNote): ResolvedPitch | undefined {
  if (note.rest) return undefined;

  let letter = note.pname?.trim().toLowerCase();
  let octave = note.oct;
  let accidental = normalizeAccidental(note.accidental);

  if ((!letter || octave === undefined) && note.pitch) {
    const match = /^\s*([a-gA-G])([#b♯♭n-]?)(-?\d+)\s*$/.exec(note.pitch);
    if (match) {
      letter = letter ?? match[1]!.toLowerCase();
      if (!accidental && match[2]) {
        accidental = normalizeAccidental(match[2]);
      }
      if (octave === undefined) {
        octave = Number.parseInt(match[3]!, 10);
      }
    }
  }

  if (!letter || !(letter in LETTER_TO_DIATONIC)) return undefined;
  const oct = octave !== undefined && Number.isFinite(octave) ? octave : 4;
  const diatonic = oct * 7 + (LETTER_TO_DIATONIC[letter] ?? 0);
  const accSemitone = accidental === "#" ? 1 : accidental === "b" ? -1 : 0;
  const midi = (oct + 1) * 12 + (LETTER_TO_SEMITONE[letter] ?? 0) + accSemitone;

  return {
    letter,
    octave: oct,
    accidental,
    diatonicIndex: diatonic,
    midi,
  };
}

type CanonicalDuration = "whole" | "half" | "quarter" | "eighth" | "sixteenth";

function normalizeDuration(raw: string | number | undefined): CanonicalDuration {
  if (raw === undefined) return "quarter";
  const s = String(raw).trim().toLowerCase();
  switch (s) {
    case "1":
    case "whole":
    case "breve":
    case "long":
      return "whole";
    case "2":
    case "half":
      return "half";
    case "4":
    case "quarter":
      return "quarter";
    case "8":
    case "eighth":
      return "eighth";
    case "16":
    case "32":
    case "sixteenth":
      return "sixteenth";
    default:
      return "quarter";
  }
}

function durationBeats(dur: CanonicalDuration, dots = 0): number {
  const base = dur === "whole" ? 4 : dur === "half" ? 2 : dur === "quarter" ? 1 : dur === "eighth" ? 0.5 : 0.25;
  let total = base;
  let add = base * 0.5;
  for (let i = 0; i < dots; i++) {
    total += add;
    add *= 0.5;
  }
  return total;
}

// ============================================================================
// Auto-Counterpoint Detection (Optional)
// ============================================================================

function detectParallelViolations(measures: readonly MusicScoreMeasure[]): MusicScoreCounterpointViolation[] {
  const detected: MusicScoreCounterpointViolation[] = [];
  for (const m of measures) {
    const staves = m.staves && m.staves.length >= 2 ? m.staves : undefined;
    if (!staves) continue;
    const upper = staves[0]!.notes;
    const lower = staves[1]!.notes;
    const count = Math.min(upper.length, lower.length);
    for (let i = 1; i < count; i++) {
      const prevU = resolveNotePitch(upper[i - 1]!);
      const currU = resolveNotePitch(upper[i]!);
      const prevL = resolveNotePitch(lower[i - 1]!);
      const currL = resolveNotePitch(lower[i]!);
      if (!prevU || !currU || !prevL || !currL) continue;

      const uMotion = currU.midi - prevU.midi;
      const lMotion = currL.midi - prevL.midi;
      if (uMotion === 0 || lMotion === 0) continue; // oblique/static is not parallel motion
      if (Math.sign(uMotion) !== Math.sign(lMotion)) continue;

      const prevInt = Math.abs(prevU.midi - prevL.midi) % 12;
      const currInt = Math.abs(currU.midi - currL.midi) % 12;
      if (prevInt === 7 && currInt === 7) {
        detected.push({
          kind: "parallel-fifths",
          measure: m.number,
          noteIndices: [i - 1, i],
          message: `Parallel fifths in m.${m.number}`,
        });
      } else if (prevInt === 0 && currInt === 0) {
        detected.push({
          kind: "parallel-octaves",
          measure: m.number,
          noteIndices: [i - 1, i],
          message: `Parallel octaves in m.${m.number}`,
        });
      }
    }
  }
  return detected;
}

// ============================================================================
// SVG Staff & Engraving Primitives
// ============================================================================

const STAFF_LINE_GAP = 10;
const HALF_STEP_Y = STAFF_LINE_GAP / 2; // 5px
const STAFF_HEIGHT = STAFF_LINE_GAP * 4; // 40px

function diatonicToY(diatonicIndex: number, staffTopY: number, clef: MusicScoreClef): number {
  // Bottom line of treble staff is E4 (4*7 + 2 = 30); bottom line of bass staff is G2 (2*7 + 4 = 18)
  const bottomLineDiatonic = clef === "bass" ? 18 : 30;
  const stepsAboveBottom = diatonicIndex - bottomLineDiatonic;
  return staffTopY + STAFF_HEIGHT - stepsAboveBottom * HALF_STEP_Y;
}

function renderClefSvg(clef: MusicScoreClef, x: number, staffTopY: number, color: string): string {
  if (clef === "bass") {
    // F4 clef: curved hook anchored on the 4th line (staffTopY + 10) + two dots flanking 4th line
    const fLineY = staffTopY + STAFF_LINE_GAP;
    return (
      `<g data-clef="bass" aria-label="Bass clef">` +
      `<circle cx="${(x + 7).toFixed(1)}" cy="${(fLineY + 1).toFixed(1)}" r="3.4" fill="${color}"/>` +
      `<path d="M ${(x + 6.5).toFixed(1)} ${(fLineY + 1).toFixed(1)} C ${(x + 6.5).toFixed(1)} ${(staffTopY - 3).toFixed(1)}, ${(x + 21).toFixed(1)} ${(staffTopY - 2).toFixed(1)}, ${(x + 21).toFixed(1)} ${(fLineY + 6).toFixed(1)} C ${(x + 21).toFixed(1)} ${(staffTopY + 26).toFixed(1)}, ${(x + 11).toFixed(1)} ${(staffTopY + 35).toFixed(1)}, ${(x + 3).toFixed(1)} ${(staffTopY + 39).toFixed(1)}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round"/>` +
      `<circle cx="${(x + 26.5).toFixed(1)}" cy="${(fLineY - 4.5).toFixed(1)}" r="2.1" fill="${color}"/>` +
      `<circle cx="${(x + 26.5).toFixed(1)}" cy="${(fLineY + 4.5).toFixed(1)}" r="2.1" fill="${color}"/>` +
      `</g>`
    );
  }

  // Treble G2 clef anchored around 2nd line from bottom (staffTopY + 30)
  const gLineY = staffTopY + 3 * STAFF_LINE_GAP;
  return (
    `<g data-clef="treble" aria-label="Treble clef">` +
    `<path d="M ${(x + 15).toFixed(1)} ${(staffTopY + 47).toFixed(1)} C ${(x + 10).toFixed(1)} ${(staffTopY + 49).toFixed(1)}, ${(x + 7).toFixed(1)} ${(staffTopY + 44).toFixed(1)}, ${(x + 10).toFixed(1)} ${(staffTopY + 40).toFixed(1)} ` +
    `M ${(x + 15).toFixed(1)} ${(staffTopY + 47).toFixed(1)} L ${(x + 17).toFixed(1)} ${(staffTopY - 12).toFixed(1)} ` +
    `C ${(x + 18).toFixed(1)} ${(staffTopY - 17).toFixed(1)}, ${(x + 24).toFixed(1)} ${(staffTopY - 14).toFixed(1)}, ${(x + 22).toFixed(1)} ${(staffTopY - 4).toFixed(1)} ` +
    `C ${(x + 20).toFixed(1)} ${(staffTopY + 7).toFixed(1)}, ${(x + 5).toFixed(1)} ${(staffTopY + 15).toFixed(1)}, ${(x + 5).toFixed(1)} ${(staffTopY + 26).toFixed(1)} ` +
    `C ${(x + 5).toFixed(1)} ${(staffTopY + 36).toFixed(1)}, ${(x + 14).toFixed(1)} ${(staffTopY + 39).toFixed(1)}, ${(x + 21).toFixed(1)} ${(staffTopY + 34).toFixed(1)} ` +
    `C ${(x + 26).toFixed(1)} ${(staffTopY + 30).toFixed(1)}, ${(x + 25).toFixed(1)} ${(gLineY - 6).toFixed(1)}, ${(x + 18).toFixed(1)} ${(gLineY - 6).toFixed(1)} ` +
    `C ${(x + 12).toFixed(1)} ${(gLineY - 6).toFixed(1)}, ${(x + 10).toFixed(1)} ${(gLineY + 1).toFixed(1)}, ${(x + 15).toFixed(1)} ${(gLineY + 4).toFixed(1)}" ` +
    `fill="none" stroke="${color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</g>`
  );
}

function renderTimeSignatureSvg(timeSig: string, x: number, staffTopY: number, color: string): string {
  const parts = timeSig.split("/");
  const num = parts[0]?.trim() || "4";
  const den = parts[1]?.trim() || "4";
  return (
    `<g data-element="time-signature" data-meter="${escapeXml(timeSig)}">` +
    `<text x="${x.toFixed(1)}" y="${(staffTopY + 16.5).toFixed(1)}" text-anchor="middle" font-family="Georgia, serif" font-size="18" font-weight="700" fill="${color}">${escapeXml(num)}</text>` +
    `<text x="${x.toFixed(1)}" y="${(staffTopY + 36.5).toFixed(1)}" text-anchor="middle" font-family="Georgia, serif" font-size="18" font-weight="700" fill="${color}">${escapeXml(den)}</text>` +
    `</g>`
  );
}

function renderAccidentalSvg(acc: "#" | "b" | "n", x: number, y: number, color: string): string {
  const glyph = acc === "#" ? "♯" : acc === "b" ? "♭" : "♮";
  return `<text x="${x.toFixed(1)}" y="${(y + 4.5).toFixed(1)}" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-size="15" font-weight="700" data-accidental="${escapeXml(acc)}" fill="${color}">${glyph}</text>`;
}

function renderLedgerLinesSvg(noteY: number, x: number, staffTopY: number, stroke: string): string {
  const lines: string[] = [];
  const x1 = x - 9;
  const x2 = x + 9;
  if (noteY <= staffTopY - STAFF_LINE_GAP) {
    for (let ly = staffTopY - STAFF_LINE_GAP; ly >= noteY - 0.5; ly -= STAFF_LINE_GAP) {
      lines.push(
        `<line x1="${x1.toFixed(1)}" y1="${ly.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${ly.toFixed(1)}" stroke="${stroke}" stroke-width="1.3" data-ledger-line="above"/>`,
      );
    }
  } else if (noteY >= staffTopY + STAFF_HEIGHT + STAFF_LINE_GAP) {
    for (let ly = staffTopY + STAFF_HEIGHT + STAFF_LINE_GAP; ly <= noteY + 0.5; ly += STAFF_LINE_GAP) {
      lines.push(
        `<line x1="${x1.toFixed(1)}" y1="${ly.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${ly.toFixed(1)}" stroke="${stroke}" stroke-width="1.3" data-ledger-line="below"/>`,
      );
    }
  }
  return lines.join("");
}

function renderRestSvg(dur: CanonicalDuration, x: number, staffTopY: number, color: string): string {
  if (dur === "whole") {
    return `<rect x="${(x - 6).toFixed(1)}" y="${(staffTopY + STAFF_LINE_GAP).toFixed(1)}" width="12" height="5" fill="${color}" data-rest="whole"/>`;
  }
  if (dur === "half") {
    return `<rect x="${(x - 6).toFixed(1)}" y="${(staffTopY + 2 * STAFF_LINE_GAP - 5).toFixed(1)}" width="12" height="5" fill="${color}" data-rest="half"/>`;
  }
  if (dur === "eighth" || dur === "sixteenth") {
    return (
      `<g data-rest="${dur}">` +
      `<circle cx="${(x - 2).toFixed(1)}" cy="${(staffTopY + 16).toFixed(1)}" r="2.4" fill="${color}"/>` +
      `<path d="M ${(x - 2).toFixed(1)} ${(staffTopY + 16).toFixed(1)} Q ${(x + 4).toFixed(1)} ${(staffTopY + 18).toFixed(1)} ${(x - 1).toFixed(1)} ${(staffTopY + 31).toFixed(1)}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round"/>` +
      `</g>`
    );
  }
  // Quarter rest stylized zig-zag
  return `<path d="M ${(x - 2).toFixed(1)} ${(staffTopY + 10).toFixed(1)} L ${(x + 3).toFixed(1)} ${(staffTopY + 16).toFixed(1)} L ${(x - 3).toFixed(1)} ${(staffTopY + 22).toFixed(1)} L ${(x + 3).toFixed(1)} ${(staffTopY + 28).toFixed(1)} Q ${(x - 2).toFixed(1)} ${(staffTopY + 31).toFixed(1)} ${(x + 1).toFixed(1)} ${(staffTopY + 35).toFixed(1)}" fill="none" stroke="${color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" data-rest="quarter"/>`;
}

function renderNoteEventSvg(
  note: MusicScoreNote,
  x: number,
  staffTopY: number,
  clef: MusicScoreClef,
  color: string,
  bgFill: string,
  staffLineStroke: string,
  isViolated: boolean,
): { svg: string; ys: number[] } {
  const dur = normalizeDuration(note.duration);
  const dots = note.dots ?? 0;

  if (note.rest) {
    return { svg: renderRestSvg(dur, x, staffTopY, color), ys: [] };
  }

  const subNotes = note.chordNotes && note.chordNotes.length > 0 ? [note, ...note.chordNotes] : [note];
  const resolvedList = subNotes
    .map((sn) => ({ sn, pitch: resolveNotePitch(sn) }))
    .filter((item): item is { sn: MusicScoreNote; pitch: ResolvedPitch } => Boolean(item.pitch));

  if (resolvedList.length === 0) {
    return { svg: "", ys: [] };
  }

  const parts: string[] = [];
  const ys: number[] = [];
  const isHollow = dur === "whole" || dur === "half";
  const hasStem = dur !== "whole";

  for (const { sn, pitch } of resolvedList) {
    const y = diatonicToY(pitch.diatonicIndex, staffTopY, clef);
    ys.push(y);

    const ledger = renderLedgerLinesSvg(y, x, staffTopY, staffLineStroke);
    if (ledger) parts.push(ledger);

    if (pitch.accidental) {
      parts.push(renderAccidentalSvg(pitch.accidental, x - 13, y, color));
    }

    const headFill = isHollow ? bgFill : color;
    const headRx = dur === "whole" ? 6.8 : 5.6;
    const headRy = dur === "whole" ? 4.4 : 4.0;
    const transform = dur === "whole" ? "" : ` transform="rotate(-18 ${x.toFixed(1)} ${y.toFixed(1)})"`;
    const noteIdAttr = sn.id ? ` data-note-id="${escapeXml(sn.id)}"` : "";
    const pitchLabel = `${pitch.letter.toUpperCase()}${pitch.accidental ?? ""}${pitch.octave}`;
    parts.push(
      `<ellipse cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" rx="${headRx}" ry="${headRy}" fill="${headFill}" stroke="${color}" stroke-width="1.7"${transform} data-pitch="${escapeXml(pitchLabel)}" data-duration="${dur}"${noteIdAttr}/>`,
    );

    if (dots > 0) {
      const dotY = Math.round((y - staffTopY) / HALF_STEP_Y) % 2 === 0 ? y - 2.5 : y;
      for (let d = 0; d < dots; d++) {
        parts.push(`<circle cx="${(x + 9.5 + d * 4.5).toFixed(1)}" cy="${dotY.toFixed(1)}" r="1.9" fill="${color}"/>`);
      }
    }
  }

  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const midStaffY = staffTopY + 2 * STAFF_LINE_GAP;
  const avgY = (minY + maxY) * 0.5;
  const stemUp = avgY >= midStaffY;

  if (hasStem) {
    const stemX = stemUp ? x + 5.1 : x - 5.1;
    const stemStartY = stemUp ? maxY : minY;
    const stemEndY = stemUp ? minY - 30 : maxY + 30;
    parts.push(
      `<line x1="${stemX.toFixed(1)}" y1="${stemStartY.toFixed(1)}" x2="${stemX.toFixed(1)}" y2="${stemEndY.toFixed(1)}" stroke="${color}" stroke-width="1.5" data-stem="${stemUp ? "up" : "down"}"/>`,
    );

    if (dur === "eighth" || dur === "sixteenth") {
      const dir = stemUp ? 1 : -1;
      parts.push(
        `<path d="M ${stemX.toFixed(1)} ${stemEndY.toFixed(1)} Q ${(stemX + 8).toFixed(1)} ${(stemEndY + dir * 7).toFixed(1)} ${(stemX + 6).toFixed(1)} ${(stemEndY + dir * 16).toFixed(1)}" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" data-flag="1"/>`,
      );
      if (dur === "sixteenth") {
        parts.push(
          `<path d="M ${stemX.toFixed(1)} ${(stemEndY + dir * 6).toFixed(1)} Q ${(stemX + 8).toFixed(1)} ${(stemEndY + dir * 13).toFixed(1)} ${(stemX + 6).toFixed(1)} ${(stemEndY + dir * 22).toFixed(1)}" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" data-flag="2"/>`,
        );
      }
    }
  }

  if (note.lyric) {
    parts.push(
      `<text x="${x.toFixed(1)}" y="${(staffTopY + STAFF_HEIGHT + 24).toFixed(1)}" text-anchor="middle" font-family="Georgia, serif" font-size="11" fill="${color}">${escapeXml(note.lyric)}</text>`,
    );
  }

  if (isViolated) {
    parts.push(
      `<rect x="${(x - 12).toFixed(1)}" y="${(minY - 12).toFixed(1)}" width="24" height="${(maxY - minY + 24).toFixed(1)}" rx="5" fill="none" stroke="${color}" stroke-width="1.5" stroke-dasharray="3 2" data-violation-highlight="true"/>`,
    );
  }

  return { svg: `<g class="music-note-event">${parts.join("")}</g>`, ys };
}

// ============================================================================
// Main SVG Builder
// ============================================================================

export function buildMusicScoreSvg(input: MusicScoreInput, options?: MusicScoreSvgOptions): string {
  const theme: MusicScoreTheme = options?.theme ?? input.theme ?? "light";
  const palette = getScorePalette(theme);
  const title = options?.title ?? input.title ?? "Music Score";
  const defaultClef: MusicScoreClef = input.clef ?? "treble";
  const timeSignature = input.timeSignature ?? input.measures[0]?.timeSignature ?? "4/4";

  const violations: MusicScoreCounterpointViolation[] = [
    ...(input.violations ?? []),
    ...(options?.detectCounterpoint ? detectParallelViolations(input.measures) : []),
  ];

  // Determine staff count (1 for single staff, or max staves across measures)
  const staffCount = Math.max(1, ...input.measures.map((m) => (m.staves && m.staves.length > 0 ? m.staves.length : 1)));

  // Determine clef per staff index (0-based)
  const staffClefs: MusicScoreClef[] = [];
  for (let s = 0; s < staffCount; s++) {
    let resolved: MusicScoreClef | undefined;
    for (const m of input.measures) {
      const sliceClef = m.staves?.[s]?.clef;
      if (sliceClef) {
        resolved = sliceClef;
        break;
      }
    }
    staffClefs.push(resolved ?? (s === 0 ? defaultClef : "bass"));
  }

  const measureCount = Math.max(1, input.measures.length);
  const headerHeight = input.composer ? 58 : 44;
  const padX = 24;
  const clefAreaWidth = 76;
  const staffSpacing = 88;
  const firstStaffTopY = headerHeight + 36;
  const lastStaffBottomY = firstStaffTopY + (staffCount - 1) * staffSpacing + STAFF_HEIGHT;
  const violationFooterHeight = violations.length > 0 ? 34 : 18;
  const totalHeight = lastStaffBottomY + 40 + violationFooterHeight;

  const measureWidth = options?.measureWidth ?? 170;
  const computedWidth = padX * 2 + clefAreaWidth + measureCount * measureWidth;
  const totalWidth = Math.max(options?.width ?? 0, computedWidth, 440);
  const usableMeasuresWidth = totalWidth - padX * 2 - clefAreaWidth;
  const actualMeasureWidth = usableMeasuresWidth / measureCount;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${totalHeight}" width="${totalWidth}" height="${totalHeight}" data-diagram="music-score" data-theme="${theme}" role="img" aria-label="${escapeXml(title)}">`,
    `<rect x="0" y="0" width="${totalWidth}" height="${totalHeight}" rx="8" fill="${palette.bg}" stroke="${palette.border}" stroke-width="1"/>`,
    `<rect x="0" y="0" width="${totalWidth}" height="${headerHeight}" rx="8" fill="${palette.headerBg}"/>`,
    `<line x1="0" y1="${headerHeight}" x2="${totalWidth}" y2="${headerHeight}" stroke="${palette.border}" stroke-width="1"/>`,
    `<text x="${padX}" y="27" font-family="Georgia, 'Times New Roman', serif" font-size="16" font-weight="700" fill="${palette.fg}">${escapeXml(title)}</text>`,
  ];

  if (input.composer) {
    parts.push(
      `<text x="${totalWidth - padX}" y="44" text-anchor="end" font-family="Georgia, 'Times New Roman', serif" font-size="12" font-style="italic" fill="${palette.muted}">${escapeXml(input.composer)}</text>`,
    );
  }

  // Render continuous 5-line staves + initial clefs + initial time signature
  const staffLeftX = padX;
  const staffRightX = totalWidth - padX;
  for (let s = 0; s < staffCount; s++) {
    const topY = firstStaffTopY + s * staffSpacing;
    const clef = staffClefs[s] ?? defaultClef;
    parts.push(`<g data-staff-index="${s + 1}" data-clef="${clef}">`);
    for (let line = 0; line < 5; line++) {
      const ly = topY + line * STAFF_LINE_GAP;
      parts.push(
        `<line x1="${staffLeftX}" y1="${ly}" x2="${staffRightX}" y2="${ly}" stroke="${palette.staffLine}" stroke-width="1.2"/>`,
      );
    }
    parts.push(renderClefSvg(clef, staffLeftX + 6, topY, palette.fg));
    parts.push(renderTimeSignatureSvg(timeSignature, staffLeftX + 52, topY, palette.fg));
    parts.push(`</g>`);
  }

  // System left barline (and grand-staff brace barline when >=2 staves)
  parts.push(
    `<line x1="${staffLeftX}" y1="${firstStaffTopY}" x2="${staffLeftX}" y2="${lastStaffBottomY}" stroke="${palette.fg}" stroke-width="${staffCount > 1 ? 2.6 : 1.5}"/>`,
  );

  // Build violation lookup by measure number
  const violationsByMeasure = new Map<number, MusicScoreCounterpointViolation[]>();
  for (const v of violations) {
    const arr = violationsByMeasure.get(v.measure) ?? [];
    arr.push(v);
    violationsByMeasure.set(v.measure, arr);
  }

  // Render each measure
  const notesStartX = staffLeftX + clefAreaWidth;
  if (input.measures.length === 0) {
    parts.push(
      `<text x="${(totalWidth * 0.5).toFixed(1)}" y="${(firstStaffTopY + 25).toFixed(1)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="12" fill="${palette.muted}">Empty score — no measures provided</text>`,
    );
  }

  for (let mIdx = 0; mIdx < input.measures.length; mIdx++) {
    const measure = input.measures[mIdx]!;
    const mx0 = notesStartX + mIdx * actualMeasureWidth;
    const mx1 = mx0 + actualMeasureWidth;
    const isLast = mIdx === input.measures.length - 1;
    const measureViolations = violationsByMeasure.get(measure.number) ?? [];
    const violatedIds = new Set<string>();
    const violatedIndices = new Set<number>();
    for (const mv of measureViolations) {
      for (const nid of mv.noteIds ?? []) violatedIds.add(nid);
      for (const nidx of mv.noteIndices ?? []) violatedIndices.add(nidx);
    }

    parts.push(`<g data-measure-number="${measure.number}">`);
    parts.push(
      `<text x="${(mx0 + 4).toFixed(1)}" y="${(firstStaffTopY - 14).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10.5" font-weight="700" fill="${palette.muted}">${measure.number}</text>`,
    );

    if (measureViolations.length > 0) {
      const badgeLabel = measureViolations.map((v) => v.message ?? v.kind).join("; ");
      parts.push(
        `<rect x="${(mx0 + 2).toFixed(1)}" y="${(firstStaffTopY - 8).toFixed(1)}" width="${(actualMeasureWidth - 4).toFixed(1)}" height="${(lastStaffBottomY - firstStaffTopY + 16).toFixed(1)}" rx="6" fill="${palette.violationBg}" stroke="${palette.violation}" stroke-width="1.2" stroke-dasharray="4 3" data-violation-measure="${measure.number}"/>` +
          `<text x="${(mx0 + actualMeasureWidth * 0.5).toFixed(1)}" y="${(firstStaffTopY - 14).toFixed(1)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="10" font-weight="700" fill="${palette.violation}">${escapeXml(badgeLabel)}</text>`,
      );
    }

    const slices: readonly MusicScoreStaffSlice[] =
      measure.staves && measure.staves.length > 0
        ? measure.staves
        : [{ staffNumber: 1, clef: measure.clef ?? staffClefs[0] ?? defaultClef, notes: measure.notes }];

    for (let sIdx = 0; sIdx < slices.length; sIdx++) {
      const slice = slices[sIdx]!;
      const topY = firstStaffTopY + sIdx * staffSpacing;
      const clef = slice.clef ?? staffClefs[sIdx] ?? defaultClef;
      const notes = slice.notes;
      const innerPad = 24;
      const slotSpan = Math.max(24, actualMeasureWidth - innerPad * 2);

      for (let nIdx = 0; nIdx < notes.length; nIdx++) {
        const note = notes[nIdx]!;
        const nx =
          notes.length === 1
            ? mx0 + actualMeasureWidth * 0.45
            : mx0 + innerPad + (nIdx / Math.max(1, notes.length)) * slotSpan + 10;
        const isViolated =
          (note.id ? violatedIds.has(note.id) : false) ||
          violatedIndices.has(nIdx) ||
          (measureViolations.length > 0 && violatedIds.size === 0 && violatedIndices.size === 0);
        const noteColor = isViolated ? palette.violation : palette.noteFill;
        const rendered = renderNoteEventSvg(note, nx, topY, clef, noteColor, palette.bg, palette.staffLine, isViolated);
        if (rendered.svg) parts.push(rendered.svg);
      }
    }

    // Measure barline (double barline on final measure)
    if (isLast) {
      parts.push(
        `<line x1="${(mx1 - 5).toFixed(1)}" y1="${firstStaffTopY}" x2="${(mx1 - 5).toFixed(1)}" y2="${lastStaffBottomY}" stroke="${palette.fg}" stroke-width="1.2"/>` +
          `<line x1="${mx1.toFixed(1)}" y1="${firstStaffTopY}" x2="${mx1.toFixed(1)}" y2="${lastStaffBottomY}" stroke="${palette.fg}" stroke-width="3.2" data-barline="final"/>`,
      );
    } else {
      parts.push(
        `<line x1="${mx1.toFixed(1)}" y1="${firstStaffTopY}" x2="${mx1.toFixed(1)}" y2="${lastStaffBottomY}" stroke="${palette.staffLine}" stroke-width="1.3" data-barline="measure"/>`,
      );
    }
    parts.push(`</g>`);
  }

  if (violations.length > 0) {
    const summaryText = `Counterpoint alerts (${violations.length}): ${violations
      .map((v) => v.message ?? `${v.kind} (m.${v.measure})`)
      .join(" · ")}`;
    parts.push(
      `<text x="${padX}" y="${(totalHeight - 12).toFixed(1)}" font-family="system-ui, sans-serif" font-size="11.5" font-weight="600" fill="${palette.violation}" data-element="violation-summary">${escapeXml(summaryText)}</text>`,
    );
  }

  parts.push(`</svg>`);
  return parts.join("");
}

// ============================================================================
// MEI XML Parser (`parseMeiToScoreInput`)
// ============================================================================

function parseXmlAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(attrText)) !== null) {
    attrs[m[1]!] = m[2] ?? m[3] ?? "";
  }
  return attrs;
}

function parseMeiClef(shape: string | undefined): MusicScoreClef {
  if (!shape) return "treble";
  return shape.trim().toUpperCase() === "F" ? "bass" : "treble";
}

function parseMeiNoteTag(attrs: Record<string, string>, staffNum: number): MusicScoreNote {
  const oct = attrs["oct"] !== undefined ? Number.parseInt(attrs["oct"], 10) : undefined;
  const dots = attrs["dots"] !== undefined ? Number.parseInt(attrs["dots"], 10) : undefined;
  const accid = normalizeAccidental(attrs["accid"] ?? attrs["accid.ges"]);
  return {
    ...(attrs["xml:id"] ? { id: attrs["xml:id"] } : {}),
    ...(attrs["pname"] ? { pname: attrs["pname"].toLowerCase() } : {}),
    ...(oct !== undefined && Number.isFinite(oct) ? { oct } : {}),
    ...(accid ? { accidental: accid } : {}),
    ...(attrs["dur"] ? { duration: attrs["dur"] } : {}),
    ...(dots !== undefined && Number.isFinite(dots) ? { dots } : {}),
    staff: staffNum,
  };
}

function extractMeiEvents(xmlSnippet: string, defaultStaff: number): MusicScoreNote[] {
  const events: MusicScoreNote[] = [];
  // Scan <chord ...>...</chord>, <note .../>, and <rest .../> in document order
  const tokenRegex = /<chord\b([^>]*)>([\s\S]*?)<\/chord>|<(note|rest)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\3>)/gi;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(xmlSnippet)) !== null) {
    if (m[1] !== undefined) {
      const chordAttrs = parseXmlAttributes(m[1]);
      const chordBody = m[2] ?? "";
      const chordNotes: MusicScoreNote[] = [];
      const noteRegex = /<note\b([^>]*?)(?:\/>|>[\s\S]*?<\/note>)/gi;
      let nm: RegExpExecArray | null;
      while ((nm = noteRegex.exec(chordBody)) !== null) {
        chordNotes.push(parseMeiNoteTag(parseXmlAttributes(nm[1] ?? ""), defaultStaff));
      }
      if (chordNotes.length > 0) {
        const primary = chordNotes[0]!;
        const dots = chordAttrs["dots"] !== undefined ? Number.parseInt(chordAttrs["dots"], 10) : primary.dots;
        events.push({
          ...primary,
          duration: chordAttrs["dur"] ?? primary.duration,
          ...(dots !== undefined && Number.isFinite(dots) ? { dots } : {}),
          chordNotes: chordNotes.slice(1),
        });
      }
      continue;
    }

    const tag = (m[3] ?? "").toLowerCase();
    const attrs = parseXmlAttributes(m[4] ?? "");
    const inner = m[5] ?? "";
    if (tag === "rest") {
      events.push({
        rest: true,
        duration: attrs["dur"] ?? "4",
        ...(attrs["dots"] !== undefined ? { dots: Number.parseInt(attrs["dots"], 10) } : {}),
        staff: defaultStaff,
      });
    } else if (tag === "note") {
      const parsed = parseMeiNoteTag(attrs, defaultStaff);
      let acc = parsed.accidental;
      if (!acc && inner) {
        const accMatch = /<accid\b([^>]*)/i.exec(inner);
        if (accMatch) {
          const accAttrs = parseXmlAttributes(accMatch[1] ?? "");
          acc = normalizeAccidental(accAttrs["accid"] ?? accAttrs["accid.ges"]);
        }
      }
      events.push({
        ...parsed,
        ...(acc ? { accidental: acc } : {}),
      });
    }
  }
  return events;
}

function stripXmlTagsLoop(input: string): string {
  let out = input;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<[^>]+>/g, "");
  } while (out !== prev);
  return out;
}

export function parseMeiToScoreInput(xml: string, fallbackTitle?: string): MusicScoreInput {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(xml);
  const rawTitle = titleMatch ? stripXmlTagsLoop(titleMatch[1]!).trim() : "";
  const title = rawTitle || fallbackTitle || "MEI Score";

  const composerMatch = /<(?:composer|persName)\b[^>]*>([\s\S]*?)<\/(?:composer|persName)>/i.exec(xml);
  const composer = composerMatch ? stripXmlTagsLoop(composerMatch[1]!).trim() : undefined;

  let timeSignature = "4/4";
  let defaultClef: MusicScoreClef = "treble";
  let keySignature: string | undefined;

  const scoreDefMatch = /<scoreDef\b([^>]*)>/i.exec(xml);
  if (scoreDefMatch) {
    const attrs = parseXmlAttributes(scoreDefMatch[1] ?? "");
    if (attrs["meter.count"] && attrs["meter.unit"]) {
      timeSignature = `${attrs["meter.count"]}/${attrs["meter.unit"]}`;
    }
    if (attrs["clef.shape"]) {
      defaultClef = parseMeiClef(attrs["clef.shape"]);
    }
    if (attrs["key.sig"]) {
      keySignature = attrs["key.sig"];
    }
  }

  const staffClefs = new Map<number, MusicScoreClef>();
  const staffDefRegex = /<staffDef\b([^>]*)/gi;
  let sdMatch: RegExpExecArray | null;
  while ((sdMatch = staffDefRegex.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(sdMatch[1] ?? "");
    const n = Number.parseInt(attrs["n"] ?? "1", 10);
    if (Number.isFinite(n)) {
      staffClefs.set(n, attrs["clef.shape"] ? parseMeiClef(attrs["clef.shape"]) : n === 2 ? "bass" : defaultClef);
    }
  }

  const measures: MusicScoreMeasure[] = [];
  const measureRegex = /<measure\b([^>]*)>([\s\S]*?)<\/measure>/gi;
  let mm: RegExpExecArray | null;
  let autoNum = 1;
  while ((mm = measureRegex.exec(xml)) !== null) {
    const mAttrs = parseXmlAttributes(mm[1] ?? "");
    const measureBody = mm[2] ?? "";
    const parsedNum = mAttrs["n"] ? Number.parseInt(mAttrs["n"], 10) : autoNum;
    const measureNum = Number.isFinite(parsedNum) ? parsedNum : autoNum;
    autoNum = measureNum + 1;

    const staves: MusicScoreStaffSlice[] = [];
    const staffRegex = /<staff\b([^>]*)>([\s\S]*?)<\/staff>/gi;
    let sm: RegExpExecArray | null;
    while ((sm = staffRegex.exec(measureBody)) !== null) {
      const sAttrs = parseXmlAttributes(sm[1] ?? "");
      const sNum = Number.parseInt(sAttrs["n"] ?? "1", 10);
      const staffNumber = Number.isFinite(sNum) ? sNum : 1;
      const clef = staffClefs.get(staffNumber) ?? (staffNumber === 2 ? "bass" : defaultClef);
      const notes = extractMeiEvents(sm[2] ?? "", staffNumber);
      staves.push({ staffNumber, clef, notes });
    }

    if (staves.length > 0) {
      staves.sort((a, b) => a.staffNumber - b.staffNumber);
      measures.push({
        number: measureNum,
        clef: staves[0]!.clef,
        timeSignature,
        notes: staves[0]!.notes,
        ...(staves.length > 1 ? { staves } : {}),
      });
    } else {
      const notes = extractMeiEvents(measureBody, 1);
      measures.push({
        number: measureNum,
        clef: staffClefs.get(1) ?? defaultClef,
        timeSignature,
        notes,
      });
    }
  }

  // Fallback if an MEI excerpt contains notes outside <measure>
  if (measures.length === 0) {
    const looseNotes = extractMeiEvents(xml, 1);
    if (looseNotes.length > 0) {
      measures.push({
        number: 1,
        clef: staffClefs.get(1) ?? defaultClef,
        timeSignature,
        notes: looseNotes,
      });
    }
  }

  return {
    title,
    ...(composer ? { composer } : {}),
    clef: staffClefs.get(1) ?? defaultClef,
    timeSignature,
    ...(keySignature ? { keySignature } : {}),
    measures,
  };
}

// ============================================================================
// Humdrum **kern Parser (`parseHumdrumToScoreInput`)
// ============================================================================

function parseKernNoteToken(token: string, staffNumber: number): MusicScoreNote | undefined {
  const cleaned = token.replace(/^[({[<]+|[)}\]>LJlk;:'"`~^]+$/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned.startsWith("!") || cleaned.startsWith("*") || cleaned.startsWith("=")) {
    return undefined;
  }

  // Handle Humdrum chord subtokens (space-separated)
  if (cleaned.includes(" ")) {
    const parts = cleaned
      .split(/\s+/)
      .map((sub) => parseKernNoteToken(sub, staffNumber))
      .filter((n): n is MusicScoreNote => Boolean(n));
    if (parts.length === 0) return undefined;
    return {
      ...parts[0]!,
      ...(parts.length > 1 ? { chordNotes: parts.slice(1) } : {}),
    };
  }

  const durMatch = /^(\d+)(\.*)(.*)$/.exec(cleaned);
  if (!durMatch) return undefined;

  const durNum = durMatch[1]!;
  const dots = durMatch[2]!.length;
  const body = durMatch[3] ?? "";

  if (body.includes("r")) {
    return {
      rest: true,
      duration: durNum,
      ...(dots > 0 ? { dots } : {}),
      staff: staffNumber,
    };
  }

  const pitchMatch = /^([a-gA-G])\1*([#n-]?)/.exec(body);
  if (!pitchMatch) return undefined;

  const letterSeqMatch = /^([a-g]+|[A-G]+)/.exec(body);
  if (!letterSeqMatch) return undefined;
  const letters = letterSeqMatch[1]!;
  const firstChar = letters[0]!;
  const isUpper = firstChar >= "A" && firstChar <= "G";
  const pname = firstChar.toLowerCase();
  const count = letters.length;
  // Humdrum octave convention: C = C3, CC = C2, CCC = C1; c = c4, cc = c5, ccc = c6
  const oct = isUpper ? 4 - count : 3 + count;

  const restBody = body.slice(letters.length);
  const accChar = restBody.includes("#")
    ? "#"
    : restBody.includes("-")
      ? "b"
      : restBody.includes("n")
        ? "n"
        : undefined;

  return {
    pname,
    oct,
    ...(accChar ? { accidental: accChar } : {}),
    duration: durNum,
    ...(dots > 0 ? { dots } : {}),
    staff: staffNumber,
  };
}

export function parseHumdrumToScoreInput(krn: string, fallbackTitle?: string): MusicScoreInput {
  const lines = krn.split(/\r?\n/);
  let title = fallbackTitle ?? "Humdrum **kern Score";
  let composer: string | undefined;
  let timeSignature = "4/4";

  let spineCount = 1;
  const kernSpineIndices: number[] = [];
  const spineClefs = new Map<number, MusicScoreClef>();

  interface RawMeasure {
    number: number;
    spineNotes: Map<number, MusicScoreNote[]>;
  }

  const rawMeasures: RawMeasure[] = [];
  let currentMeasure: RawMeasure | undefined;
  let nextMeasureNum = 1;

  const ensureMeasure = (num?: number): RawMeasure => {
    if (!currentMeasure) {
      currentMeasure = { number: num ?? nextMeasureNum, spineNotes: new Map() };
      nextMeasureNum = currentMeasure.number + 1;
      rawMeasures.push(currentMeasure);
    }
    return currentMeasure;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;

    if (line.startsWith("!!")) {
      const otl = /^!!\s*OTL\s*:\s*(.+)$/.exec(line);
      if (otl?.[1]) title = otl[1].trim();
      const com = /^!!\s*COM\s*:\s*(.+)$/.exec(line);
      if (com?.[1]) composer = com[1].trim();
      continue;
    }

    if (line.startsWith("!")) continue;

    const cols = line.split("\t");
    if (cols.some((c) => c.trim().startsWith("**"))) {
      spineCount = cols.length;
      kernSpineIndices.length = 0;
      cols.forEach((c, idx) => {
        if (c.trim() === "**kern") kernSpineIndices.push(idx);
      });
      if (kernSpineIndices.length === 0) {
        for (let i = 0; i < spineCount; i++) kernSpineIndices.push(i);
      }
      continue;
    }

    if (cols.every((c) => c.trim() === "*-")) {
      continue;
    }

    if (line.startsWith("*")) {
      cols.forEach((c, idx) => {
        const trimmed = c.trim();
        if (trimmed === "*clefF4" || trimmed === "*clefF3") {
          spineClefs.set(idx, "bass");
        } else if (trimmed === "*clefG2" || trimmed === "*clefG1") {
          spineClefs.set(idx, "treble");
        } else if (/^\*M\d+\/\d+/.test(trimmed)) {
          timeSignature = trimmed.slice(2);
        }
      });
      continue;
    }

    if (line.startsWith("=")) {
      const firstBar = cols[0]?.trim() ?? "=";
      if (firstBar.startsWith("==")) continue; // double bar / end barline
      const numMatch = /^=+(\d+)/.exec(firstBar);
      const barNum = numMatch ? Number.parseInt(numMatch[1]!, 10) : nextMeasureNum;
      currentMeasure = { number: barNum, spineNotes: new Map() };
      nextMeasureNum = barNum + 1;
      rawMeasures.push(currentMeasure);
      continue;
    }

    const activeMeasure = ensureMeasure();
    const activeSpines = kernSpineIndices.length > 0 ? kernSpineIndices : [0];
    for (let sPos = 0; sPos < activeSpines.length; sPos++) {
      const colIdx = activeSpines[sPos]!;
      const cell = cols[colIdx]?.trim();
      if (!cell || cell === ".") continue;
      const parsed = parseKernNoteToken(cell, sPos + 1);
      if (parsed) {
        const list = activeMeasure.spineNotes.get(colIdx) ?? [];
        list.push(parsed);
        activeMeasure.spineNotes.set(colIdx, list);
      }
    }
  }

  // Order staves so treble appears above bass in grand-staff notation
  const activeSpines = kernSpineIndices.length > 0 ? [...kernSpineIndices] : [0];
  activeSpines.sort((a, b) => {
    const ca = spineClefs.get(a) ?? "treble";
    const cb = spineClefs.get(b) ?? "treble";
    if (ca === cb) return a - b;
    return ca === "treble" ? -1 : 1;
  });

  const measures: MusicScoreMeasure[] = rawMeasures
    .filter((rm) => Array.from(rm.spineNotes.values()).some((arr) => arr.length > 0))
    .map((rm) => {
      if (activeSpines.length <= 1) {
        const colIdx = activeSpines[0] ?? 0;
        const clef = spineClefs.get(colIdx) ?? "treble";
        return {
          number: rm.number,
          clef,
          timeSignature,
          notes: rm.spineNotes.get(colIdx) ?? [],
        };
      }
      const staves: MusicScoreStaffSlice[] = activeSpines.map((colIdx, idx) => ({
        staffNumber: idx + 1,
        clef: spineClefs.get(colIdx) ?? (idx === 0 ? "treble" : "bass"),
        notes: rm.spineNotes.get(colIdx) ?? [],
      }));
      return {
        number: rm.number,
        clef: staves[0]!.clef,
        timeSignature,
        notes: staves[0]!.notes,
        staves,
      };
    });

  return {
    title,
    ...(composer ? { composer } : {}),
    clef: spineClefs.get(activeSpines[0] ?? 0) ?? "treble",
    timeSignature,
    measures,
  };
}

export { durationBeats, normalizeDuration };
