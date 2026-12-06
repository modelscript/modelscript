// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/autoprotocol — Autoprotocol JSON Parser & Unit Extractor.
 *
 * Uses the native WebAssembly GLR JSON parser and structured extraction for
 * `refs` and `instructions` (`pipette`, `dispense`, `incubate`, `thermocycle`, `spin`, `absorbance`).
 */

import type {
  AutoprotocolDispenseColumn,
  AutoprotocolDocument,
  AutoprotocolInstruction,
  AutoprotocolRange,
  AutoprotocolThermocycleGroup,
  AutoprotocolThermocycleStep,
  AutoprotocolTransfer,
} from "../types.js";
import { getAutoprotocolWasmParser } from "./wasm-loader.js";

function offsetToLineCol(source: string, lineOffsets: number[], offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineOffsets[mid] ?? 0) <= clamped) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  const lineStart = lineOffsets[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    column: clamped - lineStart + 1,
  };
}

function makeRangeFromOffset(
  source: string,
  lineOffsets: number[],
  startOffset: number,
  endOffset: number,
): AutoprotocolRange {
  const s = offsetToLineCol(source, lineOffsets, startOffset);
  const e = offsetToLineCol(source, lineOffsets, Math.max(startOffset + 1, endOffset));
  return {
    startLine: s.line,
    startColumn: s.column,
    endLine: e.line,
    endColumn: e.column,
    startOffset,
    endOffset: Math.max(startOffset + 1, endOffset),
  };
}

export function parseVolumeUl(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const parts = raw.trim().split(":");
  const num = Number(parts[0]);
  if (!Number.isFinite(num)) return undefined;
  const unit = (parts[1] ?? "microliter").trim().toLowerCase();
  switch (unit) {
    case "nanoliter":
    case "nl":
      return num * 1e-3;
    case "microliter":
    case "ul":
    case "µl":
      return num;
    case "milliliter":
    case "ml":
      return num * 1e3;
    case "liter":
    case "l":
      return num * 1e6;
    default:
      return num;
  }
}

export function parseDurationS(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const parts = raw.trim().split(":");
  const num = Number(parts[0]);
  if (!Number.isFinite(num)) return undefined;
  const unit = (parts[1] ?? "second").trim().toLowerCase();
  switch (unit) {
    case "millisecond":
    case "ms":
      return num * 1e-3;
    case "second":
    case "s":
    case "sec":
      return num;
    case "minute":
    case "min":
    case "m":
      return num * 60;
    case "hour":
    case "hr":
    case "h":
      return num * 3600;
    default:
      return num;
  }
}

export function parseTemperatureC(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const parts = raw.trim().split(":");
  const num = Number(parts[0]);
  if (!Number.isFinite(num)) return undefined;
  const unit = (parts[1] ?? "celsius").trim().toLowerCase();
  switch (unit) {
    case "celsius":
    case "c":
    case "degc":
      return num;
    case "kelvin":
    case "k":
      return num - 273.15;
    case "fahrenheit":
    case "f":
      return ((num - 32) * 5) / 9;
    default:
      return num;
  }
}

export function whereToTemperatureC(where: string | undefined): number | undefined {
  if (!where) return undefined;
  switch (where.trim().toLowerCase()) {
    case "ambient":
      return 22.0;
    case "warm_30":
      return 30.0;
    case "warm_37":
      return 37.0;
    case "cold_4":
      return 4.0;
    case "cold_20":
      return -20.0;
    case "cold_80":
      return -80.0;
    case "cold_196":
      return -196.0;
    default:
      return undefined;
  }
}

function parseAccelerationG(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const parts = raw.trim().split(":");
  const num = Number(parts[0]);
  return Number.isFinite(num) ? num : undefined;
}

function parseWavelengthNm(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const parts = raw.trim().split(":");
  const num = Number(parts[0]);
  return Number.isFinite(num) ? num : undefined;
}

function splitWellRef(wellRef: string): { container: string; well: string } {
  const slashIdx = wellRef.indexOf("/");
  if (slashIdx < 0) return { container: wellRef.trim(), well: "0" };
  return {
    container: wellRef.slice(0, slashIdx).trim(),
    well: wellRef.slice(slashIdx + 1).trim(),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseAutoprotocol(source: string, sourceFile?: string): AutoprotocolDocument {
  // Validate with the native WASM GLR JSON parser when available
  try {
    const parser = getAutoprotocolWasmParser();
    const tree = parser.parse(source);
    if (tree && typeof (tree as { delete?: () => void }).delete === "function") {
      (tree as { delete: () => void }).delete();
    }
  } catch {
    // Allow fallback JSON parsing when WASM tables are unloaded in isolation
  }

  const lines = source.split(/\r?\n/);
  const lineOffsets: number[] = [];
  let off = 0;
  for (const l of lines) {
    lineOffsets.push(off);
    off += l.length + 1;
  }

  const doc: AutoprotocolDocument = {
    sourceFile,
    refs: new Map(),
    instructions: [],
  };

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(source);
  } catch (err) {
    doc.parseError = err instanceof Error ? err.message : String(err);
    return doc;
  }

  if (!isRecord(rawJson)) {
    doc.parseError = "Root Autoprotocol document must be a JSON object";
    return doc;
  }

  if (isRecord(rawJson["refs"])) {
    for (const [refName, refVal] of Object.entries(rawJson["refs"])) {
      const needle = `"${refName}"`;
      const idx = source.indexOf(needle);
      const range = idx >= 0 ? makeRangeFromOffset(source, lineOffsets, idx, idx + needle.length) : undefined;
      if (isRecord(refVal)) {
        const storeWhere =
          isRecord(refVal["store"]) && typeof refVal["store"]["where"] === "string"
            ? refVal["store"]["where"]
            : undefined;
        doc.refs.set(refName, {
          name: refName,
          type:
            typeof refVal["type"] === "string"
              ? refVal["type"]
              : typeof refVal["new"] === "string"
                ? refVal["new"]
                : undefined,
          id: typeof refVal["id"] === "string" ? refVal["id"] : undefined,
          isNew: typeof refVal["new"] === "string",
          discard: typeof refVal["discard"] === "boolean" ? refVal["discard"] : undefined,
          storeWhere,
          initialVolumeUl: parseVolumeUl(refVal["initial_volume"]),
          initialTemperatureC: whereToTemperatureC(storeWhere) ?? 22.0,
          range,
        });
      } else {
        doc.refs.set(refName, { name: refName, initialTemperatureC: 22.0, range });
      }
    }
  }

  let searchCursor = Math.max(0, source.indexOf('"instructions"'));
  if (Array.isArray(rawJson["instructions"])) {
    rawJson["instructions"].forEach((rawInst, index) => {
      if (!isRecord(rawInst)) return;
      const op = typeof rawInst["op"] === "string" ? rawInst["op"] : "unknown";
      const opNeedle = `"${op}"`;
      const foundIdx = source.indexOf(opNeedle, searchCursor);
      let range: AutoprotocolRange | undefined;
      if (foundIdx >= 0) {
        const braceStart = source.lastIndexOf("{", foundIdx);
        const startOff = braceStart >= 0 ? braceStart : foundIdx;
        range = makeRangeFromOffset(source, lineOffsets, startOff, foundIdx + opNeedle.length);
        searchCursor = foundIdx + opNeedle.length;
      }

      const refSet = new Set<string>();
      const objectName = typeof rawInst["object"] === "string" ? rawInst["object"] : undefined;
      if (objectName) refSet.add(objectName);

      const transfers: AutoprotocolTransfer[] = [];
      if (op === "pipette" && Array.isArray(rawInst["groups"])) {
        for (const grp of rawInst["groups"]) {
          if (!isRecord(grp)) continue;
          if (Array.isArray(grp["transfer"])) {
            for (const tr of grp["transfer"]) {
              if (!isRecord(tr)) continue;
              const fromRaw = typeof tr["from"] === "string" ? tr["from"] : "";
              const toRaw = typeof tr["to"] === "string" ? tr["to"] : "";
              const fromSplit = splitWellRef(fromRaw);
              const toSplit = splitWellRef(toRaw);
              if (fromSplit.container) refSet.add(fromSplit.container);
              if (toSplit.container) refSet.add(toSplit.container);
              const rawVol = tr["volume"] as string | number | undefined;
              transfers.push({
                from: fromRaw,
                fromContainer: fromSplit.container,
                fromWell: fromSplit.well,
                to: toRaw,
                toContainer: toSplit.container,
                toWell: toSplit.well,
                volumeUl: parseVolumeUl(rawVol),
                rawVolume: rawVol,
              });
            }
          }
          if (isRecord(grp["distribute"])) {
            const dist = grp["distribute"];
            const fromRaw = typeof dist["from"] === "string" ? dist["from"] : "";
            const fromSplit = splitWellRef(fromRaw);
            if (fromSplit.container) refSet.add(fromSplit.container);
            if (Array.isArray(dist["to"])) {
              for (const dest of dist["to"]) {
                if (!isRecord(dest)) continue;
                const toRaw = typeof dest["well"] === "string" ? dest["well"] : "";
                const toSplit = splitWellRef(toRaw);
                if (toSplit.container) refSet.add(toSplit.container);
                const rawVol = dest["volume"] as string | number | undefined;
                transfers.push({
                  from: fromRaw,
                  fromContainer: fromSplit.container,
                  fromWell: fromSplit.well,
                  to: toRaw,
                  toContainer: toSplit.container,
                  toWell: toSplit.well,
                  volumeUl: parseVolumeUl(rawVol),
                  rawVolume: rawVol,
                });
              }
            }
          }
          if (isRecord(grp["consolidate"])) {
            const cons = grp["consolidate"];
            const toRaw = typeof cons["to"] === "string" ? cons["to"] : "";
            const toSplit = splitWellRef(toRaw);
            if (toSplit.container) refSet.add(toSplit.container);
            if (Array.isArray(cons["from"])) {
              for (const src of cons["from"]) {
                if (!isRecord(src)) continue;
                const fromRaw = typeof src["well"] === "string" ? src["well"] : "";
                const fromSplit = splitWellRef(fromRaw);
                if (fromSplit.container) refSet.add(fromSplit.container);
                const rawVol = src["volume"] as string | number | undefined;
                transfers.push({
                  from: fromRaw,
                  fromContainer: fromSplit.container,
                  fromWell: fromSplit.well,
                  to: toRaw,
                  toContainer: toSplit.container,
                  toWell: toSplit.well,
                  volumeUl: parseVolumeUl(rawVol),
                  rawVolume: rawVol,
                });
              }
            }
          }
        }
      }

      const dispenseColumns: AutoprotocolDispenseColumn[] = [];
      if (Array.isArray(rawInst["columns"])) {
        for (const col of rawInst["columns"]) {
          if (!isRecord(col)) continue;
          const colNum = typeof col["column"] === "number" ? col["column"] : 0;
          const rawVol = col["volume"] as string | number | undefined;
          dispenseColumns.push({
            column: colNum,
            volumeUl: parseVolumeUl(rawVol),
            rawVolume: rawVol,
          });
        }
      }

      const thermoGroups: AutoprotocolThermocycleGroup[] = [];
      if (op === "thermocycle" && Array.isArray(rawInst["groups"])) {
        for (const grp of rawInst["groups"]) {
          if (!isRecord(grp)) continue;
          const cycles = typeof grp["cycles"] === "number" ? grp["cycles"] : 1;
          const steps: AutoprotocolThermocycleStep[] = [];
          if (Array.isArray(grp["steps"])) {
            for (const st of grp["steps"]) {
              if (!isRecord(st)) continue;
              const rawTemp = st["temperature"] as string | number | undefined;
              const rawDur = st["duration"] as string | number | undefined;
              steps.push({
                temperatureC: parseTemperatureC(rawTemp),
                rawTemperature: rawTemp,
                durationS: parseDurationS(rawDur),
                rawDuration: rawDur,
              });
            }
          }
          thermoGroups.push({ cycles, steps });
        }
      }

      const where = typeof rawInst["where"] === "string" ? rawInst["where"] : undefined;
      const rawVol = rawInst["volume"] as string | number | undefined;
      const rawDur = rawInst["duration"] as string | number | undefined;
      const rawTemp = rawInst["temperature"] as string | number | undefined;
      const temperatureC = parseTemperatureC(rawTemp) ?? whereToTemperatureC(where);

      const inst: AutoprotocolInstruction = {
        op,
        index,
        object: objectName,
        referencedContainers: [...refSet],
        transfers: transfers.length > 0 ? transfers : undefined,
        dispenseColumns: dispenseColumns.length > 0 ? dispenseColumns : undefined,
        reagent: typeof rawInst["reagent"] === "string" ? rawInst["reagent"] : undefined,
        volumeUl: parseVolumeUl(rawVol),
        rawVolume: rawVol,
        durationS: parseDurationS(rawDur),
        rawDuration: rawDur,
        temperatureC,
        rawTemperature: rawTemp,
        lidTemperatureC: parseTemperatureC(rawInst["lid_temperature"]),
        where,
        shaking: typeof rawInst["shaking"] === "boolean" ? rawInst["shaking"] : undefined,
        accelerationG: parseAccelerationG(rawInst["acceleration"]),
        wavelengthNm: parseWavelengthNm(rawInst["wavelength"]),
        wells: Array.isArray(rawInst["wells"])
          ? rawInst["wells"].filter((w): w is string => typeof w === "string")
          : undefined,
        dataref: typeof rawInst["dataref"] === "string" ? rawInst["dataref"] : undefined,
        groups: thermoGroups.length > 0 ? thermoGroups : undefined,
        range,
      };

      doc.instructions.push(inst);
    });
  }

  return doc;
}
