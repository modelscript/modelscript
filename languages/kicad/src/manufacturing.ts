// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Manufacturing Outputs (BOM & Pick-and-Place Centroid).
 *
 * Extracts Bill of Materials (BOM) from parsed KiCad boards (`.kicad_pcb`) or
 * schematics (`.kicad_sch`) and Pick-and-Place (POS) centroid tables from
 * `.kicad_pcb` boards, with CSV formatters.
 */

import type { KiCadBoard, KiCadFootprint, KiCadSchematic } from "./types.js";

export interface KiCadBomOptions {
  excludeDnp?: boolean;
  groupByValueFootprint?: boolean;
}

export interface KiCadBomRow {
  refs: string[];
  quantity: number;
  value: string;
  footprint: string;
  dnp: boolean;
  properties: Record<string, string>;
}

export interface KiCadPosRow {
  ref: string;
  value: string;
  package: string;
  posXMm: number;
  posYMm: number;
  rotDeg: number;
  side: "top" | "bottom";
}

interface NormalizedBomItem {
  refDes: string;
  value: string;
  footprint: string;
  dnp: boolean;
  properties: Record<string, string>;
}

function compareNatural(a: string, b: string): number {
  const aParts = a.split(/(\d+)/);
  const bParts = b.split(/(\d+)/);
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i] ?? "";
    const bp = bParts[i] ?? "";
    if (ap === bp) continue;
    const aIsNum = /^\d+$/.test(ap);
    const bIsNum = /^\d+$/.test(bp);
    if (aIsNum && bIsNum) {
      const diff = Number(ap) - Number(bp);
      if (diff !== 0) return diff;
      if (ap.length !== bp.length) return ap.length - bp.length;
    } else {
      const cmp = ap.localeCompare(bp, "en", { sensitivity: "base" });
      if (cmp !== 0) return cmp;
      return ap < bp ? -1 : 1;
    }
  }
  return 0;
}

function isTruthyFlag(val: unknown): boolean {
  if (val === true) return true;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    return lower === "yes" || lower === "true" || lower === "1" || lower === "dnp";
  }
  return false;
}

function isFalsyFlag(val: unknown): boolean {
  if (val === false) return true;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    return lower === "no" || lower === "false" || lower === "0";
  }
  return false;
}

function readExtraProperties(target: object): Record<string, string> {
  const rec = target as Record<string, unknown>;
  const rawProps = rec["properties"];
  const out: Record<string, string> = {};
  if (rawProps && typeof rawProps === "object" && !Array.isArray(rawProps)) {
    for (const [k, v] of Object.entries(rawProps as Record<string, unknown>)) {
      if (typeof v === "string") {
        out[k] = v;
      } else if (typeof v === "number" || typeof v === "boolean") {
        out[k] = String(v);
      }
    }
  }
  return out;
}

function detectDnpFromCommon(target: object, props: Record<string, string>): boolean {
  const rec = target as Record<string, unknown>;
  if (rec["dnp"] === true) return true;
  if (rec["inBom"] === false) return true;
  if (rec["excludeFromBom"] === true) return true;

  if (
    isTruthyFlag(props["dnp"]) ||
    isTruthyFlag(props["DNP"]) ||
    isTruthyFlag(props["excludeFromBom"]) ||
    isTruthyFlag(props["exclude_from_bom"])
  ) {
    return true;
  }
  if (isFalsyFlag(props["in_bom"]) || isFalsyFlag(props["inBom"])) {
    return true;
  }

  const attrs = rec["attributes"];
  if (Array.isArray(attrs)) {
    for (const attr of attrs) {
      if (typeof attr === "string") {
        const lower = attr.trim().toLowerCase();
        if (lower === "dnp" || lower === "exclude_from_bom") return true;
      }
    }
  } else if (attrs && typeof attrs === "object") {
    const attrRec = attrs as Record<string, unknown>;
    if (
      isTruthyFlag(attrRec["dnp"]) ||
      isTruthyFlag(attrRec["excludeFromBom"]) ||
      isTruthyFlag(attrRec["exclude_from_bom"])
    ) {
      return true;
    }
  }

  return false;
}

function isPowerSymbolRef(refDes: string): boolean {
  return refDes.startsWith("#PWR") || refDes.startsWith("#FLG");
}

function normalizeFootprintBomItem(fp: KiCadFootprint): NormalizedBomItem | null {
  const refDes = fp.refDes.trim();
  if (!refDes || isPowerSymbolRef(refDes)) return null;

  const properties = readExtraProperties(fp);
  if (fp.mpn && properties["MPN"] === undefined) {
    properties["MPN"] = fp.mpn;
  }
  const dnp = fp.dnp === true || detectDnpFromCommon(fp, properties);
  return {
    refDes,
    value: fp.value,
    footprint: fp.libId,
    dnp,
    properties,
  };
}

function normalizeSchematicItems(sch: KiCadSchematic): NormalizedBomItem[] {
  const byRef = new Map<string, NormalizedBomItem>();
  for (const sym of sch.symbols) {
    const refDes = sym.refDes.trim();
    if (!refDes || isPowerSymbolRef(refDes)) continue;
    if (sym.libId.startsWith("power:") || sch.libSymbols[sym.libId]?.isPower) continue;

    const properties = readExtraProperties(sym);
    const dnp = sym.dnp === true || sym.inBom === false || detectDnpFromCommon(sym, properties);
    const footprint = sym.footprint ?? "";

    const existing = byRef.get(refDes);
    if (existing) {
      if (!existing.value && sym.value) existing.value = sym.value;
      if (!existing.footprint && footprint) existing.footprint = footprint;
      if (dnp) existing.dnp = true;
      for (const [k, v] of Object.entries(properties)) {
        if (existing.properties[k] === undefined) existing.properties[k] = v;
      }
    } else {
      byRef.set(refDes, {
        refDes,
        value: sym.value,
        footprint,
        dnp,
        properties,
      });
    }
  }
  return [...byRef.values()];
}

function normalizeBoardItems(board: KiCadBoard): NormalizedBomItem[] {
  const out: NormalizedBomItem[] = [];
  for (const fp of board.footprints) {
    const item = normalizeFootprintBomItem(fp);
    if (item) out.push(item);
  }
  return out;
}

/**
 * Extracts a grouped or ungrouped Bill of Materials (BOM) from a parsed
 * KiCad PCB (`KiCadBoard`) or schematic (`KiCadSchematic`).
 */
export function extractKiCadBom(source: KiCadBoard | KiCadSchematic, options?: KiCadBomOptions): KiCadBomRow[] {
  const excludeDnp = options?.excludeDnp === true;
  const groupByValueFootprint = options?.groupByValueFootprint !== false;

  const items = source.kind === "kicad_pcb" ? normalizeBoardItems(source) : normalizeSchematicItems(source);
  const filtered = excludeDnp ? items.filter((item) => !item.dnp) : items;

  if (!groupByValueFootprint) {
    const rows: KiCadBomRow[] = filtered.map((item) => ({
      refs: [item.refDes],
      quantity: 1,
      value: item.value,
      footprint: item.footprint,
      dnp: item.dnp,
      properties: { ...item.properties },
    }));
    rows.sort((a, b) => compareNatural(a.refs[0] ?? "", b.refs[0] ?? ""));
    return rows;
  }

  const grouped = new Map<string, KiCadBomRow>();
  for (const item of filtered) {
    const key = `${item.value}\0${item.footprint}\0${item.dnp ? "1" : "0"}`;
    let row = grouped.get(key);
    if (!row) {
      row = {
        refs: [],
        quantity: 0,
        value: item.value,
        footprint: item.footprint,
        dnp: item.dnp,
        properties: {},
      };
      grouped.set(key, row);
    }
    row.refs.push(item.refDes);
    row.quantity += 1;
    for (const [k, v] of Object.entries(item.properties)) {
      if (row.properties[k] === undefined) row.properties[k] = v;
    }
  }

  const rows = [...grouped.values()];
  for (const row of rows) {
    row.refs.sort(compareNatural);
  }
  rows.sort((a, b) => compareNatural(a.refs[0] ?? "", b.refs[0] ?? ""));
  return rows;
}

function csvQuote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Formats BOM rows as a standard CSV table (`Reference,Qty,Value,Footprint,DNP`).
 */
export function formatKiCadBomCsv(rows: readonly KiCadBomRow[]): string {
  const lines: string[] = ["Reference,Qty,Value,Footprint,DNP"];
  for (const row of rows) {
    lines.push(
      `${csvQuote(row.refs.join(","))},${row.quantity},${csvQuote(row.value)},${csvQuote(row.footprint)},${csvQuote(row.dnp ? "DNP" : "")}`,
    );
  }
  return lines.join("\n");
}

/**
 * Extracts Pick-and-Place (POS) centroid rows from a parsed `KiCadBoard`.
 */
export function extractKiCadPos(board: KiCadBoard): KiCadPosRow[] {
  const rows: KiCadPosRow[] = [];
  for (const fp of board.footprints) {
    const ref = fp.refDes.trim();
    if (!ref) continue;
    const side: "top" | "bottom" = fp.layer === "B.Cu" || fp.layer === "BottomCopper" ? "bottom" : "top";
    rows.push({
      ref,
      value: fp.value,
      package: fp.libId,
      posXMm: fp.at[0],
      posYMm: fp.at[1],
      rotDeg: fp.rotation,
      side,
    });
  }
  rows.sort((a, b) => compareNatural(a.ref, b.ref));
  return rows;
}

/**
 * Formats Pick-and-Place centroid rows as CSV (`Ref,Val,Package,PosX,PosY,Rot,Side`).
 */
export function formatKiCadPosCsv(rows: readonly KiCadPosRow[]): string {
  const lines: string[] = ["Ref,Val,Package,PosX,PosY,Rot,Side"];
  for (const row of rows) {
    lines.push(
      `${csvQuote(row.ref)},${csvQuote(row.value)},${csvQuote(row.package)},${row.posXMm.toFixed(4)},${row.posYMm.toFixed(4)},${row.rotDeg.toFixed(4)},${csvQuote(row.side)}`,
    );
  }
  return lines.join("\n");
}
