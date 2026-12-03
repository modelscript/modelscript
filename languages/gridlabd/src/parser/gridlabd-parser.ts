// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gridlabd — GridLAB-D (.glm) Parser & Unit Helpers.
 *
 * Parses .glm text into a structured GlmModel with exact source spans,
 * nested object hierarchies, modules, clock, schedules, classes, and directives.
 */

import type { GlmComplex, GlmModel, GlmModule, GlmObject } from "../types.js";
import { parseGridlabdViaWasm } from "./wasm-loader.js";

function unquote(val: string): string {
  const trimmed = val.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse a numeric value with optional unit (e.g. "2400 V" -> { value: 2400, unit: "V" }).
 */
export function parseGlmNumber(raw: string | undefined): { value: number; unit?: string | undefined } | null {
  if (!raw) return null;
  const trimmed = unquote(raw);
  const match = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:\s+([a-zA-Z%/°]+))?$/.exec(trimmed);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return { value, unit: match[2] };
}

/**
 * Parse a GridLAB-D complex value in rectangular form (e.g. "100+50j kVA" or "1200-300i").
 */
export function parseGlmComplex(raw: string | undefined): GlmComplex | null {
  if (!raw) return null;
  const trimmed = unquote(raw);
  const rectMatch =
    /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*([+-]\s*\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[ij](?:\s+([a-zA-Z%/°]+))?$/.exec(
      trimmed,
    );
  if (rectMatch) {
    const re = Number(rectMatch[1]);
    const im = Number(rectMatch[2]!.replace(/\s+/g, ""));
    if (Number.isFinite(re) && Number.isFinite(im)) {
      return { re, im, unit: rectMatch[3] };
    }
  }
  const realOnly = parseGlmNumber(trimmed);
  if (realOnly) {
    return { re: realOnly.value, im: 0, unit: realOnly.unit };
  }
  return null;
}

/**
 * Convert voltage string (e.g. "7.2 kV", "2400 V", "12470") to Volts.
 */
export function parseGlmVoltageV(raw: string | undefined): number | null {
  const parsed = parseGlmComplex(raw);
  if (!parsed) return null;
  const mag = Math.hypot(parsed.re, parsed.im);
  const unit = (parsed.unit ?? "V").toLowerCase();
  if (unit === "kv") return mag * 1e3;
  if (unit === "mv") return mag * 1e6;
  return mag;
}

/**
 * Convert power string (e.g. "100+50j kVA", "50000 W", "1.5 MW") to { pWatts, qVAr }.
 */
export function parseGlmPowerW(raw: string | undefined): { pWatts: number; qVAr: number } | null {
  const parsed = parseGlmComplex(raw);
  if (!parsed) return null;
  const unit = (parsed.unit ?? "VA").toLowerCase();
  let scale = 1;
  if (unit === "kva" || unit === "kw" || unit === "kvar") scale = 1e3;
  else if (unit === "mva" || unit === "mw" || unit === "mvar") scale = 1e6;
  return { pWatts: parsed.re * scale, qVAr: parsed.im * scale };
}

/**
 * Convert length string (e.g. "2000 ft", "0.5 mile", "100 m", "1.2 km") to miles.
 */
export function parseGlmLengthMiles(raw: string | undefined): number | null {
  const parsed = parseGlmNumber(raw);
  if (!parsed) return null;
  const unit = (parsed.unit ?? "ft").toLowerCase();
  if (unit === "mile" || unit === "miles" || unit === "mi") return parsed.value;
  if (unit === "ft" || unit === "feet" || unit === "foot") return parsed.value / 5280;
  if (unit === "km") return parsed.value * 0.621371;
  if (unit === "m") return parsed.value * 0.000621371;
  return parsed.value / 5280;
}

function registerObjectsRecursive(
  obj: GlmObject,
  allObjects: GlmObject[],
  objectsByName: Map<string, GlmObject>,
): void {
  allObjects.push(obj);
  if (obj.name) {
    objectsByName.set(obj.name, obj);
  }
  if (obj.id) {
    objectsByName.set(`${obj.className}:${obj.id}`, obj);
  }
  for (const child of obj.children) {
    if (!child.parent && obj.name) {
      child.parent = obj.name;
    }
    registerObjectsRecursive(child, allObjects, objectsByName);
  }
}

/**
 * Parse a GridLAB-D (.glm) source string into a structured GlmModel via `parser.wasm`.
 */
export function parseGridlabd(source: string): GlmModel {
  const { directives, clock, modules, classes, schedules, objects } = parseGridlabdViaWasm(source);

  const allObjects: GlmObject[] = [];
  const objectsByName = new Map<string, GlmObject>();
  for (const obj of objects) {
    registerObjectsRecursive(obj, allObjects, objectsByName);
  }

  const modulesByName = new Map<string, GlmModule>();
  for (const mod of modules) {
    modulesByName.set(mod.name, mod);
  }

  return {
    directives,
    clock,
    modules,
    classes,
    schedules,
    objects,
    allObjects,
    objectsByName,
    modulesByName,
  };
}
