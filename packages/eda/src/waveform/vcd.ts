// SPDX-License-Identifier: AGPL-3.0-or-later

import { StlMonitor, type StlEvaluationResult, type StlFormula, type TrajectoryTrace } from "@modelscript/runtime";
import type { DigitalWaveform, DigitalWaveformSignal } from "../ir/types.js";

function normalizeBitString(val: string, width: number): string {
  const trimmed = val.trim().toUpperCase();
  if (width <= 1) {
    if (trimmed === "1" || trimmed === "0" || trimmed === "X" || trimmed === "Z") return trimmed;
    return "X";
  }
  if (trimmed.length >= width) return trimmed.slice(trimmed.length - width);
  const padChar = trimmed.startsWith("X") ? "X" : trimmed.startsWith("Z") ? "Z" : "0";
  return trimmed.padStart(width, padChar);
}

/**
 * Parses an IEEE 1364 Value Change Dump (VCD) string into a `DigitalWaveform`.
 */
export function parseVcd(vcdText: string): DigitalWaveform {
  const lines = vcdText.split(/\r?\n/);
  let timescale = "1ns";
  const varDefs: Array<{ idCode: string; name: string; width: number }> = [];
  let inDefs = true;

  const times: number[] = [];
  const signalHistory = new Map<string, string[]>();
  const currentVal = new Map<string, string>();
  let currentTimeIndex = -1;

  const ensureTimeSlot = (t: number): void => {
    if (times.length === 0 || times[times.length - 1] !== t) {
      times.push(t);
      currentTimeIndex = times.length - 1;
      for (const v of varDefs) {
        const arr = signalHistory.get(v.name)!;
        arr.push(currentVal.get(v.idCode) ?? (v.width > 1 ? "X".repeat(v.width) : "X"));
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;

    if (inDefs) {
      if (line.startsWith("$timescale")) {
        const inline = line.replace("$timescale", "").replace("$end", "").trim();
        if (inline) {
          timescale = inline;
        } else if (i + 1 < lines.length) {
          const next = lines[++i]!.replace("$end", "").trim();
          if (next) timescale = next;
        }
      } else if (line.startsWith("$var")) {
        // $var wire 4 ! data [3:0] $end
        const tokens = line.split(/\s+/);
        const width = Math.max(1, Number.parseInt(tokens[2] ?? "1", 10) || 1);
        const idCode = tokens[3] ?? "";
        const rawName = tokens[4] ?? `sig_${varDefs.length}`;
        if (idCode && !signalHistory.has(rawName)) {
          varDefs.push({ idCode, name: rawName, width });
          signalHistory.set(rawName, []);
          currentVal.set(idCode, width > 1 ? "X".repeat(width) : "X");
        }
      } else if (line.startsWith("$enddefinitions")) {
        inDefs = false;
      }
      continue;
    }

    if (line.startsWith("$")) continue;

    if (line.startsWith("#")) {
      const t = Number.parseFloat(line.slice(1));
      if (Number.isFinite(t)) ensureTimeSlot(t);
      continue;
    }

    if (currentTimeIndex < 0) ensureTimeSlot(0);

    if (/^[01xXzZ]/.test(line) && !line.includes(" ")) {
      const bit = line[0]!.toUpperCase();
      const idCode = line.slice(1);
      currentVal.set(idCode, bit);
      for (const v of varDefs) {
        if (v.idCode === idCode) {
          signalHistory.get(v.name)![currentTimeIndex] = normalizeBitString(bit, v.width);
        }
      }
    } else if (/^[bB]/.test(line)) {
      const spaceIdx = line.search(/\s+/);
      if (spaceIdx > 1) {
        const bits = line.slice(1, spaceIdx);
        const idCode = line.slice(spaceIdx).trim();
        currentVal.set(idCode, bits.toUpperCase());
        for (const v of varDefs) {
          if (v.idCode === idCode) {
            signalHistory.get(v.name)![currentTimeIndex] = normalizeBitString(bits, v.width);
          }
        }
      }
    }
  }

  const signals: DigitalWaveformSignal[] = varDefs.map((v) => ({
    name: v.name,
    width: v.width,
    values: signalHistory.get(v.name) ?? [],
  }));

  return { timescale, times, signals };
}

function makeVcdId(index: number): string {
  const base = 33; // '!'
  const span = 94; // '!' .. '~'
  let n = index;
  let out = "";
  do {
    out = String.fromCharCode(base + (n % span)) + out;
    n = Math.floor(n / span) - 1;
  } while (n >= 0);
  return out;
}

/**
 * Exports a `DigitalWaveform` into IEEE 1364 Value Change Dump (VCD) text.
 */
export function exportVcd(waveform: DigitalWaveform, moduleName = "top"): string {
  const lines: string[] = [];
  lines.push("$version ModelScript EDA VCD Exporter $end");
  lines.push(`$timescale ${waveform.timescale || "1ns"} $end`);
  lines.push(`$scope module ${moduleName} $end`);

  const ids = waveform.signals.map((sig, idx) => ({
    sig,
    id: makeVcdId(idx),
  }));

  for (const { sig, id } of ids) {
    lines.push(`$var wire ${sig.width} ${id} ${sig.name} $end`);
  }
  lines.push("$upscope $end");
  lines.push("$enddefinitions $end");

  const prev = new Map<string, string>();
  for (let ti = 0; ti < waveform.times.length; ti++) {
    const t = waveform.times[ti]!;
    const changes: string[] = [];
    for (const { sig, id } of ids) {
      const raw = sig.values[ti] ?? (sig.width > 1 ? "X".repeat(sig.width) : "X");
      const val = normalizeBitString(raw, sig.width);
      if (ti === 0 || prev.get(id) !== val) {
        prev.set(id, val);
        if (sig.width === 1) {
          changes.push(`${val.toLowerCase()}${id}`);
        } else {
          changes.push(`b${val.toLowerCase()} ${id}`);
        }
      }
    }
    if (ti === 0 || changes.length > 0) {
      lines.push(`#${t}`);
      lines.push(...changes);
    }
  }

  return lines.join("\n") + "\n";
}

function digitalValueToNumber(val: string): number {
  const clean = val.trim().toUpperCase();
  if (clean === "0") return 0;
  if (clean === "1") return 1;
  if (clean === "X" || clean === "Z") return 0.5;
  if (/^[01]+$/.test(clean)) {
    return Number.parseInt(clean, 2);
  }
  return 0.5;
}

/**
 * Parses a human-readable STL temporal property string such as
 * `always [0, 100] (sig >= 0)` or `eventually [0, 50] (out > 0.5)` into a structured `StlFormula`.
 */
export function parseStlFormulaText(text: string, defaultTMax = 100): StlFormula {
  const src = text.trim();
  if (!src) {
    throw new Error("STL formula cannot be empty.");
  }

  const unwrap = (s: string): string => {
    let t = s.trim();
    while (t.startsWith("(") && t.endsWith(")")) {
      let depth = 0;
      let matching = true;
      for (let i = 0; i < t.length; i++) {
        if (t[i] === "(") depth++;
        else if (t[i] === ")") depth--;
        if (depth === 0 && i < t.length - 1) {
          matching = false;
          break;
        }
      }
      if (!matching) break;
      t = t.slice(1, -1).trim();
    }
    return t;
  };

  const inner = unwrap(src);

  const unaryNot = /^(?:not\b|!)\s*(.+)$/i.exec(inner);
  if (unaryNot?.[1]) {
    return { kind: "not", child: parseStlFormulaText(unaryNot[1], defaultTMax) };
  }

  const temporalBracket = /^(always|G|eventually|F)\s*\[\s*([0-9.+-eE]+)\s*,\s*([0-9.+-eE]+)\s*\]\s*(.+)$/i.exec(inner);
  if (temporalBracket) {
    const kw = temporalBracket[1]!.toLowerCase();
    const t0 = Number.parseFloat(temporalBracket[2]!);
    const t1 = Number.parseFloat(temporalBracket[3]!);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) {
      throw new Error(`Invalid STL time interval [${temporalBracket[2]}, ${temporalBracket[3]}].`);
    }
    const kind = kw === "eventually" || kw === "f" ? "eventually" : "always";
    return {
      kind,
      interval: [t0, t1],
      child: parseStlFormulaText(temporalBracket[4]!, defaultTMax),
    };
  }

  const temporalBare = /^(always|G|eventually|F)\s+(.+)$/i.exec(inner);
  if (temporalBare?.[2]) {
    const kw = temporalBare[1]!.toLowerCase();
    const kind = kw === "eventually" || kw === "f" ? "eventually" : "always";
    return {
      kind,
      interval: [0, defaultTMax],
      child: parseStlFormulaText(temporalBare[2], defaultTMax),
    };
  }

  const pred = /^([A-Za-z_][\w.[\]:]*)\s*(>=|<=|>|<)\s*([0-9.+-eE]+)$/.exec(inner);
  if (pred) {
    const threshold = Number.parseFloat(pred[3]!);
    if (!Number.isFinite(threshold)) {
      throw new Error(`Invalid numeric threshold '${pred[3]}'.`);
    }
    return {
      kind: "predicate",
      signal: pred[1]!,
      op: pred[2] as ">=" | "<=" | ">" | "<",
      threshold,
    };
  }

  throw new Error(`Unsupported STL syntax: '${inner}'. Expected 'always [t0, t1] (sig >= val)'.`);
}

/**
 * Evaluates a Signal Temporal Logic (STL) formula quantitatively over a `DigitalWaveform`
 * using `@modelscript/runtime`'s `StlMonitor`.
 */
export function evaluateWaveformStl(waveform: DigitalWaveform, formula: StlFormula): StlEvaluationResult {
  const time = Float64Array.from(waveform.times);
  const signals: Record<string, Float64Array> = {};
  for (const sig of waveform.signals) {
    const arr = new Float64Array(time.length);
    for (let i = 0; i < time.length; i++) {
      arr[i] = digitalValueToNumber(sig.values[i] ?? "X");
    }
    signals[sig.name] = arr;
  }
  const trace: TrajectoryTrace = { time, signals };
  return StlMonitor.evaluate(formula, trace);
}
