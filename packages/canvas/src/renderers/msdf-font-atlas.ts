// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Built-in, zero-dependency, deterministic ASCII (32–126) stroke-vector SDF/MSDF font atlas
 * for WebGPU schematic text rendering (`SCHEMATIC_MSDF_TEXT_WGSL`).
 *
 * Rasterizes geometric stroke polylines for all 95 printable ASCII characters into a 16×6 grid
 * of 16×16 cells (256×96 RGBA `Uint8Array`), mapping signed distance `[-pxRange, +pxRange]`
 * into `[0, 255]` across R/G/B channels (`128` at the stroke boundary, `> 128` inside,
 * `< 128` outside) with `A = 255`.
 */

export interface MsdfGlyphMetric {
  readonly char: string;
  readonly code: number;
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
  /** Normalized horizontal cursor advance in em units (multiplied by `fontSize`). */
  readonly advance: number;
  /** Normalized quad width in em units. */
  readonly width: number;
  /** Normalized quad height in em units. */
  readonly height: number;
}

export interface MsdfFontAtlas {
  readonly width: number;
  readonly height: number;
  readonly cellSize: number;
  readonly pxRange: number;
  readonly pixels: Uint8Array;
  readonly glyphs: ReadonlyMap<string, MsdfGlyphMetric>;
}

type StrokePoint = readonly [number, number];
type StrokePolyline = readonly StrokePoint[];

interface GlyphStrokeSpec {
  readonly advance: number;
  readonly strokes: readonly StrokePolyline[];
}

const ATLAS_COLS = 16;
const ATLAS_ROWS = 6;
const CELL_SIZE = 16;
const ATLAS_WIDTH = ATLAS_COLS * CELL_SIZE; // 256
const ATLAS_HEIGHT = ATLAS_ROWS * CELL_SIZE; // 96
const PX_RANGE = 4;
const STROKE_HALF_WIDTH = 1.3;
const CELL_PADDING = 2.0;
const ACTIVE_SPAN = CELL_SIZE - CELL_PADDING * 2; // 12px active box inside 16×16 cell

/**
 * Geometric stroke polylines in normalized `[0, 1] × [0, 1]` cell-local coordinates
 * (top-down: `y = 0.14` cap top, `y = 0.38` x-height, `y = 0.80` baseline, `y = 0.92` descender).
 */
const ASCII_STROKE_SPECS: Record<number, GlyphStrokeSpec> = {
  // 32: ' '
  32: { advance: 0.52, strokes: [] },
  // 33: '!'
  33: {
    advance: 0.38,
    strokes: [
      [
        [0.5, 0.14],
        [0.5, 0.6],
      ],
      [
        [0.5, 0.77],
        [0.5, 0.8],
      ],
    ],
  },
  // 34: '"'
  34: {
    advance: 0.46,
    strokes: [
      [
        [0.37, 0.14],
        [0.37, 0.34],
      ],
      [
        [0.63, 0.14],
        [0.63, 0.34],
      ],
    ],
  },
  // 35: '#'
  35: {
    advance: 0.68,
    strokes: [
      [
        [0.37, 0.16],
        [0.29, 0.8],
      ],
      [
        [0.71, 0.16],
        [0.63, 0.8],
      ],
      [
        [0.18, 0.38],
        [0.82, 0.38],
      ],
      [
        [0.14, 0.6],
        [0.78, 0.6],
      ],
    ],
  },
  // 36: '$'
  36: {
    advance: 0.62,
    strokes: [
      [
        [0.75, 0.25],
        [0.64, 0.18],
        [0.36, 0.18],
        [0.24, 0.26],
        [0.24, 0.39],
        [0.36, 0.47],
        [0.64, 0.49],
        [0.76, 0.57],
        [0.76, 0.71],
        [0.64, 0.79],
        [0.35, 0.79],
        [0.23, 0.71],
      ],
      [
        [0.5, 0.1],
        [0.5, 0.87],
      ],
    ],
  },
  // 37: '%'
  37: {
    advance: 0.72,
    strokes: [
      [
        [0.22, 0.8],
        [0.78, 0.16],
      ],
      [
        [0.28, 0.16],
        [0.37, 0.16],
        [0.41, 0.23],
        [0.37, 0.32],
        [0.28, 0.32],
        [0.24, 0.23],
        [0.28, 0.16],
      ],
      [
        [0.63, 0.64],
        [0.72, 0.64],
        [0.76, 0.72],
        [0.72, 0.8],
        [0.63, 0.8],
        [0.59, 0.72],
        [0.63, 0.64],
      ],
    ],
  },
  // 38: '&'
  38: {
    advance: 0.68,
    strokes: [
      [
        [0.78, 0.8],
        [0.28, 0.38],
        [0.26, 0.23],
        [0.36, 0.15],
        [0.54, 0.15],
        [0.63, 0.24],
        [0.61, 0.36],
        [0.24, 0.56],
        [0.22, 0.71],
        [0.34, 0.8],
        [0.56, 0.8],
        [0.78, 0.58],
      ],
    ],
  },
  // 39: '''
  39: {
    advance: 0.34,
    strokes: [
      [
        [0.5, 0.14],
        [0.48, 0.34],
      ],
    ],
  },
  // 40: '('
  40: {
    advance: 0.44,
    strokes: [
      [
        [0.64, 0.12],
        [0.44, 0.28],
        [0.38, 0.49],
        [0.44, 0.7],
        [0.64, 0.86],
      ],
    ],
  },
  // 41: ')'
  41: {
    advance: 0.44,
    strokes: [
      [
        [0.36, 0.12],
        [0.56, 0.28],
        [0.62, 0.49],
        [0.56, 0.7],
        [0.36, 0.86],
      ],
    ],
  },
  // 42: '*'
  42: {
    advance: 0.56,
    strokes: [
      [
        [0.5, 0.22],
        [0.5, 0.66],
      ],
      [
        [0.28, 0.32],
        [0.72, 0.56],
      ],
      [
        [0.72, 0.32],
        [0.28, 0.56],
      ],
    ],
  },
  // 43: '+'
  43: {
    advance: 0.6,
    strokes: [
      [
        [0.2, 0.49],
        [0.8, 0.49],
      ],
      [
        [0.5, 0.21],
        [0.5, 0.77],
      ],
    ],
  },
  // 44: ','
  44: {
    advance: 0.36,
    strokes: [
      [
        [0.52, 0.72],
        [0.52, 0.8],
        [0.42, 0.9],
      ],
    ],
  },
  // 45: '-'
  45: {
    advance: 0.52,
    strokes: [
      [
        [0.22, 0.49],
        [0.78, 0.49],
      ],
    ],
  },
  // 46: '.'
  46: {
    advance: 0.36,
    strokes: [
      [
        [0.5, 0.77],
        [0.5, 0.8],
      ],
    ],
  },
  // 47: '/'
  47: {
    advance: 0.54,
    strokes: [
      [
        [0.24, 0.84],
        [0.76, 0.14],
      ],
    ],
  },
  // 48: '0'
  48: {
    advance: 0.62,
    strokes: [
      [
        [0.36, 0.15],
        [0.64, 0.15],
        [0.77, 0.27],
        [0.77, 0.68],
        [0.64, 0.8],
        [0.36, 0.8],
        [0.23, 0.68],
        [0.23, 0.27],
        [0.36, 0.15],
      ],
    ],
  },
  // 49: '1'
  49: {
    advance: 0.58,
    strokes: [
      [
        [0.32, 0.27],
        [0.52, 0.15],
        [0.52, 0.8],
      ],
      [
        [0.28, 0.8],
        [0.74, 0.8],
      ],
    ],
  },
  // 50: '2'
  50: {
    advance: 0.6,
    strokes: [
      [
        [0.23, 0.27],
        [0.35, 0.15],
        [0.65, 0.15],
        [0.77, 0.27],
        [0.77, 0.4],
        [0.23, 0.8],
        [0.79, 0.8],
      ],
    ],
  },
  // 51: '3'
  51: {
    advance: 0.6,
    strokes: [
      [
        [0.24, 0.23],
        [0.36, 0.15],
        [0.65, 0.15],
        [0.76, 0.25],
        [0.76, 0.37],
        [0.64, 0.46],
        [0.42, 0.46],
      ],
      [
        [0.64, 0.46],
        [0.77, 0.56],
        [0.77, 0.7],
        [0.65, 0.8],
        [0.35, 0.8],
        [0.23, 0.71],
      ],
    ],
  },
  // 52: '4'
  52: {
    advance: 0.62,
    strokes: [
      [
        [0.66, 0.8],
        [0.66, 0.15],
        [0.2, 0.59],
        [0.82, 0.59],
      ],
    ],
  },
  // 53: '5'
  53: {
    advance: 0.6,
    strokes: [
      [
        [0.75, 0.15],
        [0.26, 0.15],
        [0.24, 0.45],
        [0.64, 0.45],
        [0.77, 0.55],
        [0.77, 0.7],
        [0.64, 0.8],
        [0.35, 0.8],
        [0.23, 0.71],
      ],
    ],
  },
  // 54: '6'
  54: {
    advance: 0.6,
    strokes: [
      [
        [0.72, 0.22],
        [0.61, 0.15],
        [0.38, 0.15],
        [0.23, 0.29],
        [0.23, 0.69],
        [0.36, 0.8],
        [0.64, 0.8],
        [0.77, 0.69],
        [0.77, 0.55],
        [0.64, 0.45],
        [0.35, 0.45],
        [0.23, 0.54],
      ],
    ],
  },
  // 55: '7'
  55: {
    advance: 0.6,
    strokes: [
      [
        [0.22, 0.15],
        [0.78, 0.15],
        [0.38, 0.8],
      ],
    ],
  },
  // 56: '8'
  56: {
    advance: 0.6,
    strokes: [
      [
        [0.36, 0.45],
        [0.25, 0.36],
        [0.25, 0.24],
        [0.37, 0.15],
        [0.63, 0.15],
        [0.75, 0.24],
        [0.75, 0.36],
        [0.64, 0.45],
        [0.36, 0.45],
        [0.23, 0.55],
        [0.23, 0.7],
        [0.36, 0.8],
        [0.64, 0.8],
        [0.77, 0.7],
        [0.77, 0.55],
        [0.64, 0.45],
      ],
    ],
  },
  // 57: '9'
  57: {
    advance: 0.6,
    strokes: [
      [
        [0.28, 0.73],
        [0.39, 0.8],
        [0.62, 0.8],
        [0.77, 0.66],
        [0.77, 0.26],
        [0.64, 0.15],
        [0.36, 0.15],
        [0.23, 0.26],
        [0.23, 0.4],
        [0.36, 0.5],
        [0.65, 0.5],
        [0.77, 0.41],
      ],
    ],
  },
  // 58: ':'
  58: {
    advance: 0.38,
    strokes: [
      [
        [0.5, 0.38],
        [0.5, 0.41],
      ],
      [
        [0.5, 0.77],
        [0.5, 0.8],
      ],
    ],
  },
  // 59: ';'
  59: {
    advance: 0.38,
    strokes: [
      [
        [0.5, 0.38],
        [0.5, 0.41],
      ],
      [
        [0.52, 0.72],
        [0.52, 0.8],
        [0.42, 0.9],
      ],
    ],
  },
  // 60: '<'
  60: {
    advance: 0.6,
    strokes: [
      [
        [0.76, 0.22],
        [0.24, 0.49],
        [0.76, 0.76],
      ],
    ],
  },
  // 61: '='
  61: {
    advance: 0.6,
    strokes: [
      [
        [0.2, 0.38],
        [0.8, 0.38],
      ],
      [
        [0.2, 0.6],
        [0.8, 0.6],
      ],
    ],
  },
  // 62: '>'
  62: {
    advance: 0.6,
    strokes: [
      [
        [0.24, 0.22],
        [0.76, 0.49],
        [0.24, 0.76],
      ],
    ],
  },
  // 63: '?'
  63: {
    advance: 0.56,
    strokes: [
      [
        [0.24, 0.27],
        [0.36, 0.15],
        [0.64, 0.15],
        [0.76, 0.27],
        [0.76, 0.38],
        [0.5, 0.52],
        [0.5, 0.61],
      ],
      [
        [0.5, 0.77],
        [0.5, 0.8],
      ],
    ],
  },
  // 64: '@'
  64: {
    advance: 0.74,
    strokes: [
      [
        [0.65, 0.34],
        [0.65, 0.62],
        [0.52, 0.66],
        [0.38, 0.62],
        [0.36, 0.48],
        [0.4, 0.36],
        [0.54, 0.34],
        [0.65, 0.4],
      ],
      [
        [0.65, 0.62],
        [0.77, 0.62],
        [0.84, 0.48],
        [0.82, 0.27],
        [0.67, 0.15],
        [0.35, 0.15],
        [0.18, 0.29],
        [0.16, 0.56],
        [0.24, 0.76],
        [0.42, 0.84],
        [0.72, 0.84],
      ],
    ],
  },
  // 65: 'A'
  65: {
    advance: 0.64,
    strokes: [
      [
        [0.18, 0.8],
        [0.5, 0.15],
        [0.82, 0.8],
      ],
      [
        [0.28, 0.58],
        [0.72, 0.58],
      ],
    ],
  },
  // 66: 'B'
  66: {
    advance: 0.62,
    strokes: [
      [
        [0.24, 0.8],
        [0.24, 0.15],
        [0.62, 0.15],
        [0.75, 0.24],
        [0.75, 0.37],
        [0.62, 0.46],
        [0.24, 0.46],
      ],
      [
        [0.62, 0.46],
        [0.78, 0.56],
        [0.78, 0.7],
        [0.64, 0.8],
        [0.24, 0.8],
      ],
    ],
  },
  // 67: 'C'
  67: {
    advance: 0.62,
    strokes: [
      [
        [0.78, 0.27],
        [0.64, 0.15],
        [0.36, 0.15],
        [0.22, 0.29],
        [0.22, 0.66],
        [0.36, 0.8],
        [0.64, 0.8],
        [0.78, 0.68],
      ],
    ],
  },
  // 68: 'D'
  68: {
    advance: 0.64,
    strokes: [
      [
        [0.24, 0.15],
        [0.24, 0.8],
        [0.58, 0.8],
        [0.78, 0.64],
        [0.78, 0.31],
        [0.58, 0.15],
        [0.24, 0.15],
      ],
    ],
  },
  // 69: 'E'
  69: {
    advance: 0.58,
    strokes: [
      [
        [0.76, 0.15],
        [0.24, 0.15],
        [0.24, 0.8],
        [0.78, 0.8],
      ],
      [
        [0.24, 0.47],
        [0.66, 0.47],
      ],
    ],
  },
  // 70: 'F'
  70: {
    advance: 0.56,
    strokes: [
      [
        [0.76, 0.15],
        [0.24, 0.15],
        [0.24, 0.8],
      ],
      [
        [0.24, 0.47],
        [0.66, 0.47],
      ],
    ],
  },
  // 71: 'G'
  71: {
    advance: 0.64,
    strokes: [
      [
        [0.78, 0.27],
        [0.64, 0.15],
        [0.36, 0.15],
        [0.22, 0.29],
        [0.22, 0.66],
        [0.36, 0.8],
        [0.65, 0.8],
        [0.78, 0.68],
        [0.78, 0.5],
        [0.54, 0.5],
      ],
    ],
  },
  // 72: 'H'
  72: {
    advance: 0.64,
    strokes: [
      [
        [0.22, 0.15],
        [0.22, 0.8],
      ],
      [
        [0.78, 0.15],
        [0.78, 0.8],
      ],
      [
        [0.22, 0.47],
        [0.78, 0.47],
      ],
    ],
  },
  // 73: 'I'
  73: {
    advance: 0.42,
    strokes: [
      [
        [0.32, 0.15],
        [0.68, 0.15],
      ],
      [
        [0.5, 0.15],
        [0.5, 0.8],
      ],
      [
        [0.32, 0.8],
        [0.68, 0.8],
      ],
    ],
  },
  // 74: 'J'
  74: {
    advance: 0.52,
    strokes: [
      [
        [0.72, 0.15],
        [0.72, 0.66],
        [0.59, 0.8],
        [0.37, 0.8],
        [0.24, 0.68],
      ],
    ],
  },
  // 75: 'K'
  75: {
    advance: 0.62,
    strokes: [
      [
        [0.24, 0.15],
        [0.24, 0.8],
      ],
      [
        [0.76, 0.15],
        [0.24, 0.52],
      ],
      [
        [0.42, 0.4],
        [0.78, 0.8],
      ],
    ],
  },
  // 76: 'L'
  76: {
    advance: 0.56,
    strokes: [
      [
        [0.26, 0.15],
        [0.26, 0.8],
        [0.78, 0.8],
      ],
    ],
  },
  // 77: 'M'
  77: {
    advance: 0.72,
    strokes: [
      [
        [0.16, 0.8],
        [0.16, 0.15],
        [0.5, 0.56],
        [0.84, 0.15],
        [0.84, 0.8],
      ],
    ],
  },
  // 78: 'N'
  78: {
    advance: 0.64,
    strokes: [
      [
        [0.22, 0.8],
        [0.22, 0.15],
        [0.78, 0.8],
        [0.78, 0.15],
      ],
    ],
  },
  // 79: 'O'
  79: {
    advance: 0.66,
    strokes: [
      [
        [0.36, 0.15],
        [0.64, 0.15],
        [0.8, 0.3],
        [0.8, 0.65],
        [0.64, 0.8],
        [0.36, 0.8],
        [0.2, 0.65],
        [0.2, 0.3],
        [0.36, 0.15],
      ],
    ],
  },
  // 80: 'P'
  80: {
    advance: 0.6,
    strokes: [
      [
        [0.24, 0.8],
        [0.24, 0.15],
        [0.62, 0.15],
        [0.76, 0.25],
        [0.76, 0.41],
        [0.62, 0.51],
        [0.24, 0.51],
      ],
    ],
  },
  // 81: 'Q'
  81: {
    advance: 0.66,
    strokes: [
      [
        [0.36, 0.15],
        [0.64, 0.15],
        [0.8, 0.3],
        [0.8, 0.65],
        [0.64, 0.8],
        [0.36, 0.8],
        [0.2, 0.65],
        [0.2, 0.3],
        [0.36, 0.15],
      ],
      [
        [0.56, 0.62],
        [0.82, 0.87],
      ],
    ],
  },
  // 82: 'R'
  82: {
    advance: 0.62,
    strokes: [
      [
        [0.24, 0.8],
        [0.24, 0.15],
        [0.62, 0.15],
        [0.76, 0.25],
        [0.76, 0.4],
        [0.62, 0.5],
        [0.24, 0.5],
      ],
      [
        [0.52, 0.5],
        [0.78, 0.8],
      ],
    ],
  },
  // 83: 'S'
  83: {
    advance: 0.6,
    strokes: [
      [
        [0.76, 0.24],
        [0.64, 0.15],
        [0.36, 0.15],
        [0.23, 0.25],
        [0.23, 0.37],
        [0.36, 0.46],
        [0.64, 0.49],
        [0.77, 0.58],
        [0.77, 0.71],
        [0.64, 0.8],
        [0.35, 0.8],
        [0.22, 0.7],
      ],
    ],
  },
  // 84: 'T'
  84: {
    advance: 0.58,
    strokes: [
      [
        [0.16, 0.15],
        [0.84, 0.15],
      ],
      [
        [0.5, 0.15],
        [0.5, 0.8],
      ],
    ],
  },
  // 85: 'U'
  85: {
    advance: 0.64,
    strokes: [
      [
        [0.22, 0.15],
        [0.22, 0.65],
        [0.36, 0.8],
        [0.64, 0.8],
        [0.78, 0.65],
        [0.78, 0.15],
      ],
    ],
  },
  // 86: 'V'
  86: {
    advance: 0.62,
    strokes: [
      [
        [0.18, 0.15],
        [0.5, 0.8],
        [0.82, 0.15],
      ],
    ],
  },
  // 87: 'W'
  87: {
    advance: 0.74,
    strokes: [
      [
        [0.14, 0.15],
        [0.31, 0.8],
        [0.5, 0.38],
        [0.69, 0.8],
        [0.86, 0.15],
      ],
    ],
  },
  // 88: 'X'
  88: {
    advance: 0.62,
    strokes: [
      [
        [0.2, 0.15],
        [0.8, 0.8],
      ],
      [
        [0.8, 0.15],
        [0.2, 0.8],
      ],
    ],
  },
  // 89: 'Y'
  89: {
    advance: 0.6,
    strokes: [
      [
        [0.2, 0.15],
        [0.5, 0.49],
        [0.8, 0.15],
      ],
      [
        [0.5, 0.49],
        [0.5, 0.8],
      ],
    ],
  },
  // 90: 'Z'
  90: {
    advance: 0.6,
    strokes: [
      [
        [0.22, 0.15],
        [0.78, 0.15],
        [0.22, 0.8],
        [0.78, 0.8],
      ],
    ],
  },
  // 91: '['
  91: {
    advance: 0.42,
    strokes: [
      [
        [0.64, 0.12],
        [0.42, 0.12],
        [0.42, 0.86],
        [0.64, 0.86],
      ],
    ],
  },
  // 92: '\'
  92: {
    advance: 0.54,
    strokes: [
      [
        [0.24, 0.14],
        [0.76, 0.84],
      ],
    ],
  },
  // 93: ']'
  93: {
    advance: 0.42,
    strokes: [
      [
        [0.36, 0.12],
        [0.58, 0.12],
        [0.58, 0.86],
        [0.36, 0.86],
      ],
    ],
  },
  // 94: '^'
  94: {
    advance: 0.54,
    strokes: [
      [
        [0.24, 0.42],
        [0.5, 0.16],
        [0.76, 0.42],
      ],
    ],
  },
  // 95: '_'
  95: {
    advance: 0.58,
    strokes: [
      [
        [0.14, 0.86],
        [0.86, 0.86],
      ],
    ],
  },
  // 96: '`'
  96: {
    advance: 0.4,
    strokes: [
      [
        [0.38, 0.14],
        [0.58, 0.28],
      ],
    ],
  },
  // 97: 'a'
  97: {
    advance: 0.56,
    strokes: [
      [
        [0.27, 0.41],
        [0.4, 0.35],
        [0.64, 0.35],
        [0.74, 0.45],
        [0.74, 0.8],
      ],
      [
        [0.74, 0.56],
        [0.35, 0.56],
        [0.23, 0.64],
        [0.23, 0.73],
        [0.35, 0.8],
        [0.62, 0.8],
        [0.74, 0.72],
      ],
    ],
  },
  // 98: 'b'
  98: {
    advance: 0.58,
    strokes: [
      [
        [0.24, 0.14],
        [0.24, 0.8],
      ],
      [
        [0.24, 0.45],
        [0.37, 0.35],
        [0.63, 0.35],
        [0.76, 0.47],
        [0.76, 0.68],
        [0.63, 0.8],
        [0.37, 0.8],
        [0.24, 0.7],
      ],
    ],
  },
  // 99: 'c'
  99: {
    advance: 0.54,
    strokes: [
      [
        [0.75, 0.43],
        [0.63, 0.35],
        [0.37, 0.35],
        [0.24, 0.47],
        [0.24, 0.68],
        [0.37, 0.8],
        [0.63, 0.8],
        [0.75, 0.72],
      ],
    ],
  },
  // 100: 'd'
  100: {
    advance: 0.58,
    strokes: [
      [
        [0.76, 0.14],
        [0.76, 0.8],
      ],
      [
        [0.76, 0.45],
        [0.63, 0.35],
        [0.37, 0.35],
        [0.24, 0.47],
        [0.24, 0.68],
        [0.37, 0.8],
        [0.63, 0.8],
        [0.76, 0.7],
      ],
    ],
  },
  // 101: 'e'
  101: {
    advance: 0.56,
    strokes: [
      [
        [0.24, 0.56],
        [0.76, 0.56],
        [0.76, 0.46],
        [0.63, 0.35],
        [0.37, 0.35],
        [0.24, 0.47],
        [0.24, 0.68],
        [0.37, 0.8],
        [0.64, 0.8],
        [0.74, 0.73],
      ],
    ],
  },
  // 102: 'f'
  102: {
    advance: 0.44,
    strokes: [
      [
        [0.72, 0.16],
        [0.58, 0.14],
        [0.46, 0.23],
        [0.46, 0.8],
      ],
      [
        [0.26, 0.4],
        [0.68, 0.4],
      ],
    ],
  },
  // 103: 'g'
  103: {
    advance: 0.58,
    strokes: [
      [
        [0.75, 0.35],
        [0.75, 0.82],
        [0.62, 0.92],
        [0.35, 0.92],
        [0.25, 0.85],
      ],
      [
        [0.75, 0.45],
        [0.63, 0.35],
        [0.37, 0.35],
        [0.24, 0.47],
        [0.24, 0.66],
        [0.37, 0.77],
        [0.63, 0.77],
        [0.75, 0.67],
      ],
    ],
  },
  // 104: 'h'
  104: {
    advance: 0.58,
    strokes: [
      [
        [0.24, 0.14],
        [0.24, 0.8],
      ],
      [
        [0.24, 0.47],
        [0.38, 0.35],
        [0.62, 0.35],
        [0.75, 0.46],
        [0.75, 0.8],
      ],
    ],
  },
  // 105: 'i'
  105: {
    advance: 0.36,
    strokes: [
      [
        [0.5, 0.16],
        [0.5, 0.19],
      ],
      [
        [0.5, 0.36],
        [0.5, 0.8],
      ],
    ],
  },
  // 106: 'j'
  106: {
    advance: 0.38,
    strokes: [
      [
        [0.58, 0.16],
        [0.58, 0.19],
      ],
      [
        [0.58, 0.36],
        [0.58, 0.82],
        [0.46, 0.92],
        [0.3, 0.9],
      ],
    ],
  },
  // 107: 'k'
  107: {
    advance: 0.54,
    strokes: [
      [
        [0.26, 0.14],
        [0.26, 0.8],
      ],
      [
        [0.74, 0.36],
        [0.26, 0.6],
      ],
      [
        [0.44, 0.51],
        [0.76, 0.8],
      ],
    ],
  },
  // 108: 'l'
  108: {
    advance: 0.36,
    strokes: [
      [
        [0.46, 0.14],
        [0.46, 0.74],
        [0.58, 0.8],
      ],
    ],
  },
  // 109: 'm'
  109: {
    advance: 0.74,
    strokes: [
      [
        [0.15, 0.8],
        [0.15, 0.35],
      ],
      [
        [0.15, 0.45],
        [0.27, 0.35],
        [0.41, 0.35],
        [0.5, 0.45],
        [0.5, 0.8],
      ],
      [
        [0.5, 0.45],
        [0.62, 0.35],
        [0.76, 0.35],
        [0.85, 0.45],
        [0.85, 0.8],
      ],
    ],
  },
  // 110: 'n'
  110: {
    advance: 0.58,
    strokes: [
      [
        [0.24, 0.8],
        [0.24, 0.35],
      ],
      [
        [0.24, 0.47],
        [0.38, 0.35],
        [0.62, 0.35],
        [0.75, 0.46],
        [0.75, 0.8],
      ],
    ],
  },
  // 111: 'o'
  111: {
    advance: 0.58,
    strokes: [
      [
        [0.37, 0.35],
        [0.63, 0.35],
        [0.76, 0.47],
        [0.76, 0.68],
        [0.63, 0.8],
        [0.37, 0.8],
        [0.24, 0.68],
        [0.24, 0.47],
        [0.37, 0.35],
      ],
    ],
  },
  // 112: 'p'
  112: {
    advance: 0.58,
    strokes: [
      [
        [0.24, 0.35],
        [0.24, 0.92],
      ],
      [
        [0.24, 0.45],
        [0.37, 0.35],
        [0.63, 0.35],
        [0.76, 0.47],
        [0.76, 0.68],
        [0.63, 0.8],
        [0.37, 0.8],
        [0.24, 0.7],
      ],
    ],
  },
  // 113: 'q'
  113: {
    advance: 0.58,
    strokes: [
      [
        [0.76, 0.35],
        [0.76, 0.92],
      ],
      [
        [0.76, 0.45],
        [0.63, 0.35],
        [0.37, 0.35],
        [0.24, 0.47],
        [0.24, 0.68],
        [0.37, 0.8],
        [0.63, 0.8],
        [0.76, 0.7],
      ],
    ],
  },
  // 114: 'r'
  114: {
    advance: 0.44,
    strokes: [
      [
        [0.3, 0.8],
        [0.3, 0.35],
      ],
      [
        [0.3, 0.5],
        [0.44, 0.36],
        [0.64, 0.35],
        [0.74, 0.42],
      ],
    ],
  },
  // 115: 's'
  115: {
    advance: 0.54,
    strokes: [
      [
        [0.72, 0.42],
        [0.61, 0.35],
        [0.36, 0.35],
        [0.25, 0.42],
        [0.25, 0.51],
        [0.38, 0.56],
        [0.62, 0.58],
        [0.74, 0.65],
        [0.74, 0.73],
        [0.62, 0.8],
        [0.36, 0.8],
        [0.24, 0.73],
      ],
    ],
  },
  // 116: 't'
  116: {
    advance: 0.44,
    strokes: [
      [
        [0.45, 0.18],
        [0.45, 0.72],
        [0.56, 0.8],
        [0.7, 0.78],
      ],
      [
        [0.26, 0.37],
        [0.68, 0.37],
      ],
    ],
  },
  // 117: 'u'
  117: {
    advance: 0.58,
    strokes: [
      [
        [0.24, 0.35],
        [0.24, 0.68],
        [0.37, 0.8],
        [0.62, 0.8],
        [0.75, 0.68],
      ],
      [
        [0.75, 0.35],
        [0.75, 0.8],
      ],
    ],
  },
  // 118: 'v'
  118: {
    advance: 0.54,
    strokes: [
      [
        [0.22, 0.35],
        [0.5, 0.8],
        [0.78, 0.35],
      ],
    ],
  },
  // 119: 'w'
  119: {
    advance: 0.72,
    strokes: [
      [
        [0.16, 0.35],
        [0.33, 0.8],
        [0.5, 0.48],
        [0.67, 0.8],
        [0.84, 0.35],
      ],
    ],
  },
  // 120: 'x'
  120: {
    advance: 0.54,
    strokes: [
      [
        [0.24, 0.35],
        [0.76, 0.8],
      ],
      [
        [0.76, 0.35],
        [0.24, 0.8],
      ],
    ],
  },
  // 121: 'y'
  121: {
    advance: 0.54,
    strokes: [
      [
        [0.22, 0.35],
        [0.5, 0.78],
      ],
      [
        [0.78, 0.35],
        [0.42, 0.92],
        [0.26, 0.92],
      ],
    ],
  },
  // 122: 'z'
  122: {
    advance: 0.54,
    strokes: [
      [
        [0.24, 0.35],
        [0.76, 0.35],
        [0.24, 0.8],
        [0.76, 0.8],
      ],
    ],
  },
  // 123: '{'
  123: {
    advance: 0.48,
    strokes: [
      [
        [0.66, 0.12],
        [0.5, 0.16],
        [0.48, 0.41],
        [0.34, 0.49],
        [0.48, 0.57],
        [0.5, 0.82],
        [0.66, 0.86],
      ],
    ],
  },
  // 124: '|'
  124: {
    advance: 0.36,
    strokes: [
      [
        [0.5, 0.1],
        [0.5, 0.88],
      ],
    ],
  },
  // 125: '}'
  125: {
    advance: 0.48,
    strokes: [
      [
        [0.34, 0.12],
        [0.5, 0.16],
        [0.52, 0.41],
        [0.66, 0.49],
        [0.52, 0.57],
        [0.5, 0.82],
        [0.34, 0.86],
      ],
    ],
  },
  // 126: '~'
  126: {
    advance: 0.6,
    strokes: [
      [
        [0.18, 0.52],
        [0.32, 0.4],
        [0.46, 0.44],
        [0.56, 0.56],
        [0.7, 0.58],
        [0.82, 0.46],
      ],
    ],
  },
};

function distancePointToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-10) {
    return Math.hypot(wx, wy);
  }
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq));
  const cx = ax + t * vx;
  const cy = ay + t * vy;
  return Math.hypot(px - cx, py - cy);
}

function minDistanceToStrokes(px: number, py: number, strokes: readonly StrokePolyline[]): number {
  let minDist = Infinity;
  for (let s = 0; s < strokes.length; s++) {
    const poly = strokes[s]!;
    if (poly.length === 0) continue;
    if (poly.length === 1) {
      const pt = poly[0]!;
      const d = Math.hypot(px - (CELL_PADDING + pt[0] * ACTIVE_SPAN), py - (CELL_PADDING + pt[1] * ACTIVE_SPAN));
      if (d < minDist) minDist = d;
      continue;
    }
    for (let i = 0; i < poly.length - 1; i++) {
      const a = poly[i]!;
      const b = poly[i + 1]!;
      const d = distancePointToSegment(
        px,
        py,
        CELL_PADDING + a[0] * ACTIVE_SPAN,
        CELL_PADDING + a[1] * ACTIVE_SPAN,
        CELL_PADDING + b[0] * ACTIVE_SPAN,
        CELL_PADDING + b[1] * ACTIVE_SPAN,
      );
      if (d < minDist) minDist = d;
    }
  }
  return minDist;
}

/**
 * Builds the deterministic built-in ASCII (32–126) stroke-vector SDF/MSDF font atlas
 * (`256×96` RGBA `Uint8Array` arranged as 16×6 cells of 16×16 pixels).
 */
export function buildBuiltinMsdfFontAtlas(): MsdfFontAtlas {
  const pixels = new Uint8Array(ATLAS_WIDTH * ATLAS_HEIGHT * 4);
  // Initialize alpha channel to 255 across the entire atlas (including the trailing unused cell).
  for (let i = 3; i < pixels.length; i += 4) {
    pixels[i] = 255;
  }

  const glyphs = new Map<string, MsdfGlyphMetric>();

  for (let code = 32; code <= 126; code++) {
    const char = String.fromCharCode(code);
    const spec = ASCII_STROKE_SPECS[code] ?? { advance: 0.6, strokes: [] };
    const index = code - 32;
    const col = index % ATLAS_COLS;
    const row = Math.floor(index / ATLAS_COLS);
    const cellX = col * CELL_SIZE;
    const cellY = row * CELL_SIZE;

    for (let y = 0; y < CELL_SIZE; y++) {
      const py = y + 0.5;
      for (let x = 0; x < CELL_SIZE; x++) {
        const px = x + 0.5;
        let byteVal = 0;
        if (spec.strokes.length > 0) {
          const minDist = minDistanceToStrokes(px, py, spec.strokes);
          const signedDist = STROKE_HALF_WIDTH - minDist;
          const norm = Math.max(0, Math.min(1, 0.5 + signedDist / (2 * PX_RANGE)));
          byteVal = Math.round(norm * 255);
        }
        const offset = ((cellY + y) * ATLAS_WIDTH + (cellX + x)) * 4;
        pixels[offset] = byteVal;
        pixels[offset + 1] = byteVal;
        pixels[offset + 2] = byteVal;
        pixels[offset + 3] = 255;
      }
    }

    glyphs.set(char, {
      char,
      code,
      u0: (cellX + 0.5) / ATLAS_WIDTH,
      v0: (cellY + 0.5) / ATLAS_HEIGHT,
      u1: (cellX + CELL_SIZE - 0.5) / ATLAS_WIDTH,
      v1: (cellY + CELL_SIZE - 0.5) / ATLAS_HEIGHT,
      advance: spec.advance,
      width: 1,
      height: 1,
    });
  }

  return {
    width: ATLAS_WIDTH,
    height: ATLAS_HEIGHT,
    cellSize: CELL_SIZE,
    pxRange: PX_RANGE,
    pixels,
    glyphs,
  };
}

let cachedBuiltinMsdfFontAtlas: MsdfFontAtlas | null = null;

/**
 * Returns the memoized built-in ASCII (32–126) stroke-vector MSDF font atlas.
 */
export function getBuiltinMsdfFontAtlas(): MsdfFontAtlas {
  if (!cachedBuiltinMsdfFontAtlas) {
    cachedBuiltinMsdfFontAtlas = buildBuiltinMsdfFontAtlas();
  }
  return cachedBuiltinMsdfFontAtlas;
}
