// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Synopsys Liberty (`.lib`) NLDM Timing & Power Model Parser + Default 180nm Cleanroom Library.
 */

export interface NldmTable2D {
  /** Input transition slew breakpoints (ns). */
  index1: number[];
  /** Output capacitive load breakpoints (fF). */
  index2: number[];
  /** 2D delay or slew values [slewIdx][loadIdx] in ns. */
  values: number[][];
}

export interface LibertyTimingArc {
  relatedPin: string;
  timingType?: string | undefined;
  cellRise?: NldmTable2D | undefined;
  cellFall?: NldmTable2D | undefined;
  riseTransition?: NldmTable2D | undefined;
  fallTransition?: NldmTable2D | undefined;
  setupRising?: NldmTable2D | undefined;
  holdRising?: NldmTable2D | undefined;
}

export interface LibertyPin {
  name: string;
  direction: "input" | "output" | "inout";
  capacitanceFf: number;
  isClock?: boolean | undefined;
  timings: LibertyTimingArc[];
}

export interface LibertyCell {
  name: string;
  areaUm2: number;
  leakagePowerNw: number;
  pins: Record<string, LibertyPin>;
}

export interface LibertyLibrary {
  name: string;
  timeUnitNs: number;
  capUnitFf: number;
  nominalVoltageV: number;
  nominalTempC: number;
  cells: Record<string, LibertyCell>;
}

/**
 * Evaluates a 2D NLDM lookup table via clamped bilinear interpolation.
 */
export function bilinearLookupNldm(table: NldmTable2D, slewNs: number, loadFf: number): number {
  const ix1 = table.index1;
  const ix2 = table.index2;
  const vals = table.values;
  if (vals.length === 0 || vals[0]!.length === 0) return 0;
  if (ix1.length === 1 && ix2.length === 1) return vals[0]![0]!;

  const findBracket = (axis: readonly number[], x: number): [number, number, number] => {
    if (axis.length <= 1) return [0, 0, 0];
    if (x <= axis[0]!) return [0, 1, 0];
    const last = axis.length - 1;
    if (x >= axis[last]!) return [last - 1, last, 1];
    for (let i = 0; i < last; i++) {
      const a = axis[i]!;
      const b = axis[i + 1]!;
      if (x >= a && x <= b) {
        const span = Math.max(1e-12, b - a);
        return [i, i + 1, (x - a) / span];
      }
    }
    return [0, 1, 0];
  };

  const [r0, r1, ty] = findBracket(ix1, slewNs);
  const [c0, c1, tx] = findBracket(ix2, loadFf);

  const q00 = vals[r0]?.[c0] ?? 0;
  const q01 = vals[r0]?.[c1] ?? q00;
  const q10 = vals[r1]?.[c0] ?? q00;
  const q11 = vals[r1]?.[c1] ?? q01;

  const top = q00 + tx * (q01 - q00);
  const bot = q10 + tx * (q11 - q10);
  return top + ty * (bot - top);
}

function makeSimpleNldm(baseDelayNs: number, slewSlope: number, loadSlopePerFf: number): NldmTable2D {
  const index1 = [0.02, 0.1, 0.3];
  const index2 = [2.0, 10.0, 40.0];
  const values = index1.map((s) =>
    index2.map((c) => Number((baseDelayNs + s * slewSlope + c * loadSlopePerFf).toFixed(4))),
  );
  return { index1, index2, values };
}

function makeTimingArc(relatedPin: string, baseNs: number, loadSlope = 0.0045): LibertyTimingArc {
  const tbl = makeSimpleNldm(baseNs, 0.28, loadSlope);
  const trTbl = makeSimpleNldm(baseNs * 0.5, 0.35, loadSlope * 1.4);
  return {
    relatedPin,
    cellRise: tbl,
    cellFall: tbl,
    riseTransition: trTbl,
    fallTransition: trTbl,
  };
}

export const DEFAULT_CLEANROOM_LIBERTY: LibertyLibrary = {
  name: "cleanroom_180nm_tt_1v8_25c",
  timeUnitNs: 1,
  capUnitFf: 1,
  nominalVoltageV: 1.8,
  nominalTempC: 25,
  cells: {
    TIELO: {
      name: "TIELO",
      areaUm2: 0.448,
      leakagePowerNw: 0.2,
      pins: { Y: { name: "Y", direction: "output", capacitanceFf: 0, timings: [] } },
    },
    TIEHI: {
      name: "TIEHI",
      areaUm2: 0.448,
      leakagePowerNw: 0.2,
      pins: { Y: { name: "Y", direction: "output", capacitanceFf: 0, timings: [] } },
    },
    INV_X1: {
      name: "INV_X1",
      areaUm2: 1.12,
      leakagePowerNw: 0.6,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.2, timings: [] },
        Y: { name: "Y", direction: "output", capacitanceFf: 0, timings: [makeTimingArc("A", 0.045)] },
      },
    },
    INV_X2: {
      name: "INV_X2",
      areaUm2: 1.568,
      leakagePowerNw: 1.1,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 3.6, timings: [] },
        Y: { name: "Y", direction: "output", capacitanceFf: 0, timings: [makeTimingArc("A", 0.034)] },
      },
    },
    BUF_X1: {
      name: "BUF_X1",
      areaUm2: 1.568,
      leakagePowerNw: 1.1,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.4, timings: [] },
        Y: { name: "Y", direction: "output", capacitanceFf: 0, timings: [makeTimingArc("A", 0.075)] },
      },
    },
    BUF_X2: {
      name: "BUF_X2",
      areaUm2: 2.24,
      leakagePowerNw: 1.8,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 3.6, timings: [] },
        Y: { name: "Y", direction: "output", capacitanceFf: 0, timings: [makeTimingArc("A", 0.052)] },
      },
    },
    BUF_X4: {
      name: "BUF_X4",
      areaUm2: 3.584,
      leakagePowerNw: 3.2,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 5.8, timings: [] },
        Y: { name: "Y", direction: "output", capacitanceFf: 0, timings: [makeTimingArc("A", 0.042)] },
      },
    },
    NAND2_X1: {
      name: "NAND2_X1",
      areaUm2: 1.568,
      leakagePowerNw: 0.9,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.5, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.5, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.062), makeTimingArc("B", 0.068)],
        },
      },
    },
    NOR2_X1: {
      name: "NOR2_X1",
      areaUm2: 1.568,
      leakagePowerNw: 0.9,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.6, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.6, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.072), makeTimingArc("B", 0.078)],
        },
      },
    },
    AND2_X1: {
      name: "AND2_X1",
      areaUm2: 2.016,
      leakagePowerNw: 1.4,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.5, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.5, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.095), makeTimingArc("B", 0.102)],
        },
      },
    },
    OR2_X1: {
      name: "OR2_X1",
      areaUm2: 2.016,
      leakagePowerNw: 1.4,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.6, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.6, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.104), makeTimingArc("B", 0.11)],
        },
      },
    },
    NAND3_X1: {
      name: "NAND3_X1",
      areaUm2: 2.016,
      leakagePowerNw: 1.1,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.5, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.5, timings: [] },
        C: { name: "C", direction: "input", capacitanceFf: 2.5, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.076), makeTimingArc("B", 0.08), makeTimingArc("C", 0.084)],
        },
      },
    },
    NOR3_X1: {
      name: "NOR3_X1",
      areaUm2: 2.016,
      leakagePowerNw: 1.1,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.6, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.6, timings: [] },
        C: { name: "C", direction: "input", capacitanceFf: 2.6, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.086), makeTimingArc("B", 0.091), makeTimingArc("C", 0.096)],
        },
      },
    },
    AND3_X1: {
      name: "AND3_X1",
      areaUm2: 2.464,
      leakagePowerNw: 1.6,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.5, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.5, timings: [] },
        C: { name: "C", direction: "input", capacitanceFf: 2.5, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.108), makeTimingArc("B", 0.113), makeTimingArc("C", 0.118)],
        },
      },
    },
    OR3_X1: {
      name: "OR3_X1",
      areaUm2: 2.464,
      leakagePowerNw: 1.6,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 2.6, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.6, timings: [] },
        C: { name: "C", direction: "input", capacitanceFf: 2.6, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.118), makeTimingArc("B", 0.123), makeTimingArc("C", 0.128)],
        },
      },
    },
    XOR2_X1: {
      name: "XOR2_X1",
      areaUm2: 3.136,
      leakagePowerNw: 2.2,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 3.1, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 3.1, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.145), makeTimingArc("B", 0.15)],
        },
      },
    },
    XNOR2_X1: {
      name: "XNOR2_X1",
      areaUm2: 3.136,
      leakagePowerNw: 2.2,
      pins: {
        A: { name: "A", direction: "input", capacitanceFf: 3.1, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 3.1, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A", 0.148), makeTimingArc("B", 0.152)],
        },
      },
    },
    AOI21_X1: {
      name: "AOI21_X1",
      areaUm2: 2.24,
      leakagePowerNw: 1.3,
      pins: {
        A1: { name: "A1", direction: "input", capacitanceFf: 2.6, timings: [] },
        A2: { name: "A2", direction: "input", capacitanceFf: 2.6, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.6, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A1", 0.088), makeTimingArc("A2", 0.088), makeTimingArc("B", 0.082)],
        },
      },
    },
    OAI21_X1: {
      name: "OAI21_X1",
      areaUm2: 2.24,
      leakagePowerNw: 1.3,
      pins: {
        A1: { name: "A1", direction: "input", capacitanceFf: 2.6, timings: [] },
        A2: { name: "A2", direction: "input", capacitanceFf: 2.6, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.6, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("A1", 0.092), makeTimingArc("A2", 0.092), makeTimingArc("B", 0.085)],
        },
      },
    },
    MUX2_X1: {
      name: "MUX2_X1",
      areaUm2: 3.136,
      leakagePowerNw: 2.1,
      pins: {
        S: { name: "S", direction: "input", capacitanceFf: 3.0, timings: [] },
        A: { name: "A", direction: "input", capacitanceFf: 2.4, timings: [] },
        B: { name: "B", direction: "input", capacitanceFf: 2.4, timings: [] },
        Y: {
          name: "Y",
          direction: "output",
          capacitanceFf: 0,
          timings: [makeTimingArc("S", 0.135), makeTimingArc("A", 0.12), makeTimingArc("B", 0.12)],
        },
      },
    },
    SRAM_1RW: {
      name: "SRAM_1RW",
      areaUm2: 64.0,
      leakagePowerNw: 18.0,
      pins: {
        CLK: { name: "CLK", direction: "input", capacitanceFf: 6.0, isClock: true, timings: [] },
        WE: {
          name: "WE",
          direction: "input",
          capacitanceFf: 3.2,
          timings: [
            {
              relatedPin: "CLK",
              timingType: "setup_rising",
              setupRising: makeSimpleNldm(0.18, 0.25, 0),
              holdRising: makeSimpleNldm(0.06, 0.1, 0),
            },
          ],
        },
        RDATA: {
          name: "RDATA",
          direction: "output",
          capacitanceFf: 0,
          timings: [{ ...makeTimingArc("CLK", 0.32), timingType: "rising_edge" }],
        },
      },
    },
    PLA_ROM: {
      name: "PLA_ROM",
      areaUm2: 96.0,
      leakagePowerNw: 22.0,
      pins: {
        CLK: { name: "CLK", direction: "input", capacitanceFf: 6.0, isClock: true, timings: [] },
        EN: {
          name: "EN",
          direction: "input",
          capacitanceFf: 3.0,
          timings: [
            {
              relatedPin: "CLK",
              timingType: "setup_rising",
              setupRising: makeSimpleNldm(0.16, 0.22, 0),
              holdRising: makeSimpleNldm(0.05, 0.09, 0),
            },
          ],
        },
        OUT: {
          name: "OUT",
          direction: "output",
          capacitanceFf: 0,
          timings: [{ ...makeTimingArc("CLK", 0.28), timingType: "rising_edge" }],
        },
      },
    },
    DFF_X1: {
      name: "DFF_X1",
      areaUm2: 5.376,
      leakagePowerNw: 3.8,
      pins: {
        D: {
          name: "D",
          direction: "input",
          capacitanceFf: 2.8,
          timings: [
            {
              relatedPin: "CLK",
              timingType: "setup_rising",
              setupRising: makeSimpleNldm(0.14, 0.2, 0),
              holdRising: makeSimpleNldm(0.05, 0.1, 0),
            },
          ],
        },
        CLK: { name: "CLK", direction: "input", capacitanceFf: 3.5, isClock: true, timings: [] },
        Q: {
          name: "Q",
          direction: "output",
          capacitanceFf: 0,
          timings: [{ ...makeTimingArc("CLK", 0.18), timingType: "rising_edge" }],
        },
      },
    },
    DFFR_X1: {
      name: "DFFR_X1",
      areaUm2: 6.272,
      leakagePowerNw: 4.4,
      pins: {
        D: {
          name: "D",
          direction: "input",
          capacitanceFf: 2.8,
          timings: [
            {
              relatedPin: "CLK",
              timingType: "setup_rising",
              setupRising: makeSimpleNldm(0.15, 0.2, 0),
              holdRising: makeSimpleNldm(0.055, 0.1, 0),
            },
          ],
        },
        CLK: { name: "CLK", direction: "input", capacitanceFf: 3.5, isClock: true, timings: [] },
        RST: { name: "RST", direction: "input", capacitanceFf: 2.6, timings: [] },
        Q: {
          name: "Q",
          direction: "output",
          capacitanceFf: 0,
          timings: [{ ...makeTimingArc("CLK", 0.195), timingType: "rising_edge" }],
        },
      },
    },
  },
};

function parseNumList(str: string): number[] {
  return str
    .replace(/["\\]/g, " ")
    .split(/[,\s]+/)
    .map((s) => Number.parseFloat(s))
    .filter((n) => Number.isFinite(n));
}

function extractBalancedBlock(text: string, openBraceIdx: number): { body: string; endIdx: number } {
  let depth = 0;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return { body: text.slice(openBraceIdx + 1, i), endIdx: i };
      }
    }
  }
  return { body: text.slice(openBraceIdx + 1), endIdx: text.length - 1 };
}

function parseNldmBlock(body: string): NldmTable2D | undefined {
  const ix1Match = /index_1\s*\(\s*([^)]+)\)/.exec(body);
  const ix2Match = /index_2\s*\(\s*([^)]+)\)/.exec(body);
  const valMatch = /values\s*\(([\s\S]*?)\)\s*;/.exec(body);
  if (!valMatch?.[1]) return undefined;

  const index1 = ix1Match?.[1] ? parseNumList(ix1Match[1]) : [0.05];
  const index2 = ix2Match?.[1] ? parseNumList(ix2Match[1]) : [10];

  const rowStrings = [...valMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  const values = rowStrings.map((row) => parseNumList(row));
  if (values.length === 0) {
    const flat = parseNumList(valMatch[1]);
    if (flat.length > 0) values.push(flat);
  }
  return { index1, index2, values };
}

/**
 * Parses a Synopsys Liberty (`.lib`) file into `LibertyLibrary` with NLDM lookup tables.
 */
export function parseLiberty(text: string): LibertyLibrary {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const libMatch = /library\s*\(\s*"?([^")]+)"?\s*\)\s*\{/.exec(clean);
  const libName = libMatch?.[1]?.trim() ?? "custom_liberty";
  const nomVMatch = /nom_voltage\s*:\s*([0-9.]+)/.exec(clean);
  const nomTMatch = /nom_temperature\s*:\s*([0-9.-]+)/.exec(clean);
  const capMatch = /capacitive_load_unit\s*\(\s*([0-9.]+)\s*,\s*([a-zA-Z]+)\s*\)/.exec(clean);

  let capUnitFf = 1;
  if (capMatch) {
    const val = Number.parseFloat(capMatch[1]!) || 1;
    const unit = capMatch[2]!.toLowerCase();
    capUnitFf = unit === "pf" ? val * 1000 : val;
  }

  const cells: Record<string, LibertyCell> = {};
  const cellRe = /\bcell\s*\(\s*"?([^")]+)"?\s*\)\s*\{/g;
  let cm: RegExpExecArray | null;
  while ((cm = cellRe.exec(clean)) !== null) {
    const cellName = cm[1]!.trim();
    const braceIdx = cm.index + cm[0].length - 1;
    const { body: cellBody, endIdx } = extractBalancedBlock(clean, braceIdx);
    cellRe.lastIndex = endIdx + 1;

    const areaMatch = /\barea\s*:\s*([0-9.]+)/.exec(cellBody);
    const leakMatch = /\bcell_leakage_power\s*:\s*([0-9.eE+-]+)/.exec(cellBody);
    const pins: Record<string, LibertyPin> = {};

    const pinRe = /\bpin\s*\(\s*"?([^")]+)"?\s*\)\s*\{/g;
    let pm: RegExpExecArray | null;
    while ((pm = pinRe.exec(cellBody)) !== null) {
      const pinName = pm[1]!.trim();
      const pBrace = pm.index + pm[0].length - 1;
      const { body: pinBody, endIdx: pEnd } = extractBalancedBlock(cellBody, pBrace);
      pinRe.lastIndex = pEnd + 1;

      const dirMatch = /\bdirection\s*:\s*(input|output|inout)\b/.exec(pinBody);
      const capPinMatch = /\bcapacitance\s*:\s*([0-9.eE+-]+)/.exec(pinBody);
      const isClk = /\bclock\s*:\s*true\b/.test(pinBody);

      const timings: LibertyTimingArc[] = [];
      const timRe = /\btiming\s*\(\s*\)\s*\{/g;
      let tm: RegExpExecArray | null;
      while ((tm = timRe.exec(pinBody)) !== null) {
        const tBrace = tm.index + tm[0].length - 1;
        const { body: timBody, endIdx: tEnd } = extractBalancedBlock(pinBody, tBrace);
        timRe.lastIndex = tEnd + 1;

        const relMatch = /\brelated_pin\s*:\s*"?([^";\s]+)"?/.exec(timBody);
        const typeMatch = /\btiming_type\s*:\s*"?([^";\s]+)"?/.exec(timBody);
        const arc: LibertyTimingArc = {
          relatedPin: relMatch?.[1] ?? "",
          timingType: typeMatch?.[1],
        };

        const tableKeys = [
          ["cell_rise", "cellRise"],
          ["cell_fall", "cellFall"],
          ["rise_transition", "riseTransition"],
          ["fall_transition", "fallTransition"],
          ["setup_rising", "setupRising"],
          ["hold_rising", "holdRising"],
        ] as const;

        for (const [libKey, propKey] of tableKeys) {
          const tblRe = new RegExp(`\\b${libKey}\\s*\\([^)]*\\)\\s*\\{`);
          const km = tblRe.exec(timBody);
          if (km) {
            const kBrace = km.index + km[0].length - 1;
            const { body: tblBody } = extractBalancedBlock(timBody, kBrace);
            arc[propKey] = parseNldmBlock(tblBody);
          }
        }
        timings.push(arc);
      }

      pins[pinName] = {
        name: pinName,
        direction: (dirMatch?.[1] as "input" | "output" | "inout" | undefined) ?? "input",
        capacitanceFf: capPinMatch ? Number.parseFloat(capPinMatch[1]!) * capUnitFf : 2.0,
        isClock: isClk || undefined,
        timings,
      };
    }

    cells[cellName] = {
      name: cellName,
      areaUm2: areaMatch ? Number.parseFloat(areaMatch[1]!) : 2.0,
      leakagePowerNw: leakMatch ? Number.parseFloat(leakMatch[1]!) : 1.0,
      pins,
    };
  }

  return {
    name: libName,
    timeUnitNs: 1,
    capUnitFf,
    nominalVoltageV: nomVMatch ? Number.parseFloat(nomVMatch[1]!) : 1.8,
    nominalTempC: nomTMatch ? Number.parseFloat(nomTMatch[1]!) : 25,
    cells,
  };
}
