// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — InfoWorks WS Pro CSV Snapshot Importer.
 *
 * Uses `@modelscript/dsl` `TableArena.fromCsv()` to parse InfoWorks WS Pro
 * CSV exports (`wn_node`, `wn_pipe`, `wn_pump`, `wn_valve`, `wn_reservoir`, `wn_tank`)
 * directly into columnar slabs before materializing an `EpanetNetwork`.
 */

import { defineSections, positionalRow, sectionField, TableArena } from "@modelscript/dsl";
import type { EpanetNetwork } from "../types.js";
import { parseWaterGemsDatabase, type DatabaseTableRows, type WaterGemsImportOptions } from "./watergems-sqlite.js";

const INFOWORKS_CSV_SCHEMAS = defineSections({
  NODE: positionalRow([
    sectionField("id", "identifier"),
    sectionField("elevation", "f64"),
    sectionField("demand", "f64", { optional: true, default: 0 }),
    sectionField("x", "f64", { optional: true, default: 0 }),
    sectionField("y", "f64", { optional: true, default: 0 }),
  ]),
  PIPE: positionalRow([
    sectionField("id", "identifier"),
    sectionField("node1", "identifier"),
    sectionField("node2", "identifier"),
    sectionField("length", "f64"),
    sectionField("diameter", "f64"),
    sectionField("roughness", "f64", { optional: true, default: 120 }),
  ]),
  RESERVOIR: positionalRow([sectionField("id", "identifier"), sectionField("head", "f64")]),
  TANK: positionalRow([
    sectionField("id", "identifier"),
    sectionField("elevation", "f64"),
    sectionField("initLevel", "f64"),
    sectionField("minLevel", "f64"),
    sectionField("maxLevel", "f64"),
    sectionField("diameter", "f64"),
  ]),
});

function arenaCsvToRows(
  csvText: string,
  schemaKey: keyof typeof INFOWORKS_CSV_SCHEMAS,
): Array<Record<string, unknown>> {
  const arena = TableArena.fromCsv(csvText, INFOWORKS_CSV_SCHEMAS[schemaKey], { defaultSection: "CSV" });
  const slab = arena.slabs.get("CSV");
  if (!slab) return [];
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < slab.rowCount; i++) {
    const r: Record<string, unknown> = {};
    for (const [k, arr] of slab.strCols.entries()) r[k] = arr[i];
    for (const [k, arr] of slab.f64Cols.entries()) r[k] = arr[i];
    rows.push(r);
  }
  return rows;
}

export function parseInfoWorksCsvTables(
  csvTables: {
    nodesCsv?: string | undefined;
    pipesCsv?: string | undefined;
    reservoirsCsv?: string | undefined;
    tanksCsv?: string | undefined;
  },
  options?: WaterGemsImportOptions,
): EpanetNetwork {
  const dbRows: DatabaseTableRows = {};
  if (csvTables.nodesCsv) dbRows["Junction"] = arenaCsvToRows(csvTables.nodesCsv, "NODE");
  if (csvTables.pipesCsv) dbRows["Pipe"] = arenaCsvToRows(csvTables.pipesCsv, "PIPE");
  if (csvTables.reservoirsCsv) dbRows["Reservoir"] = arenaCsvToRows(csvTables.reservoirsCsv, "RESERVOIR");
  if (csvTables.tanksCsv) dbRows["Tank"] = arenaCsvToRows(csvTables.tanksCsv, "TANK");
  return parseWaterGemsDatabase(dbRows, options);
}
