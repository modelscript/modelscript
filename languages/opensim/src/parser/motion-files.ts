// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/opensim — OpenSim Motion-Capture (.trc) & Coordinate/Force Storage (.mot / .sto) I/O.
 */

export interface TrcFrame {
  readonly frameNumber: number;
  readonly time: number;
  readonly markers: Record<string, [number, number, number]>;
}

export interface TrcData {
  readonly dataRate: number;
  readonly cameraRate: number;
  readonly numFrames: number;
  readonly numMarkers: number;
  readonly units: "mm" | "m";
  readonly origDataRate?: number | undefined;
  readonly origDataStartFrame?: number | undefined;
  readonly origNumFrames?: number | undefined;
  readonly markerNames: string[];
  readonly frames: TrcFrame[];
}

export interface MotData {
  readonly name: string;
  readonly nRows: number;
  readonly nColumns: number;
  readonly inDegrees: boolean;
  readonly columnHeaders: string[];
  readonly time: number[];
  readonly columns: Record<string, number[]>;
}

/**
 * Parses an OpenSim Track Row Column (`.trc`) 3D marker trajectory file.
 */
export function parseTrc(text: string): TrcData {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length < 6) {
    throw new Error("Invalid .trc file: expected at least 6 header/table lines.");
  }

  // Line 2: header keys, Line 3: header values
  const metaKeys = (lines[1] ?? "").trim().split(/\t+|\s+/);
  const metaVals = (lines[2] ?? "").trim().split(/\t+|\s+/);
  const meta = new Map<string, string>();
  for (let i = 0; i < metaKeys.length; i++) {
    meta.set(metaKeys[i]!.toLowerCase(), metaVals[i] ?? "");
  }

  const dataRate = Number(meta.get("datarate") ?? "100") || 100;
  const cameraRate = Number(meta.get("camerarate") ?? String(dataRate)) || dataRate;
  const numFrames = Number(meta.get("numframes") ?? "0") || 0;
  const numMarkers = Number(meta.get("nummarkers") ?? "0") || 0;
  const unitsRaw = (meta.get("units") ?? "mm").toLowerCase();
  const units: "mm" | "m" = unitsRaw === "m" || unitsRaw === "meters" ? "m" : "mm";

  // Line 4: Frame#  Time  Marker1   Marker2 ...
  const headerTokens = (lines[3] ?? "").trim().split(/\t+/);
  const markerNames = headerTokens
    .slice(2)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  // Line 5 (index 4): X1 Y1 Z1 ... (sub-headers), optional blank line at index 5
  let dataStartIdx = 5;
  while (dataStartIdx < lines.length && lines[dataStartIdx]!.trim() === "") {
    dataStartIdx++;
  }

  const frames: TrcFrame[] = [];
  for (let i = dataStartIdx; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const cols = line.split(/\t+|\s+/);
    if (cols.length < 2) continue;

    const frameNumber = Number(cols[0]);
    const time = Number(cols[1]);
    if (!Number.isFinite(frameNumber) || !Number.isFinite(time)) continue;

    const markers: Record<string, [number, number, number]> = {};
    for (let m = 0; m < markerNames.length; m++) {
      const base = 2 + m * 3;
      if (base + 2 < cols.length) {
        const x = Number(cols[base]);
        const y = Number(cols[base + 1]);
        const z = Number(cols[base + 2]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          markers[markerNames[m]!] = [x, y, z];
        }
      }
    }
    frames.push({ frameNumber, time, markers });
  }

  return {
    dataRate,
    cameraRate,
    numFrames: numFrames || frames.length,
    numMarkers: numMarkers || markerNames.length,
    units,
    markerNames,
    frames,
  };
}

/**
 * Serializes {@link TrcData} into a standard OpenSim `.trc` file string.
 */
export function serializeTrc(data: TrcData): string {
  const markerNames = data.markerNames;
  const line1 = `PathFileType\t4\t(X/Y/Z)\ttrajectory.trc`;
  const line2 = `DataRate\tCameraRate\tNumFrames\tNumMarkers\tUnits\tOrigDataRate\tOrigDataStartFrame\tOrigNumFrames`;
  const line3 = `${data.dataRate}\t${data.cameraRate}\t${data.frames.length}\t${markerNames.length}\t${data.units}\t${data.origDataRate ?? data.dataRate}\t${data.origDataStartFrame ?? 1}\t${data.origNumFrames ?? data.frames.length}`;
  const line4 = `Frame#\tTime\t${markerNames.map((m) => `${m}\t\t`).join("\t")}`;
  const subCols = markerNames.map((_, i) => `X${i + 1}\tY${i + 1}\tZ${i + 1}`).join("\t");
  const line5 = `\t\t${subCols}`;

  const rows = data.frames.map((f) => {
    const coords = markerNames.map((m) => {
      const p = f.markers[m] ?? [0, 0, 0];
      return `${p[0].toFixed(6)}\t${p[1].toFixed(6)}\t${p[2].toFixed(6)}`;
    });
    return `${f.frameNumber}\t${f.time.toFixed(6)}\t${coords.join("\t")}`;
  });

  return [line1, line2, line3, line4, line5, ...rows].join("\n") + "\n";
}

/**
 * Parses an OpenSim `.mot` or `.sto` coordinate/force trajectory file.
 */
export function parseMot(text: string): MotData {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let name = "motion";
  let nRows = 0;
  let nColumns = 0;
  let inDegrees = true;
  let headerEndIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.toLowerCase() === "endheader") {
      headerEndIdx = i;
      break;
    }
    if (i === 0 && line && !line.includes("=")) {
      name = line;
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx >= 0) {
      const k = line.slice(0, eqIdx).trim().toLowerCase();
      const v = line.slice(eqIdx + 1).trim();
      if (k === "name") name = v;
      else if (k === "nrows") nRows = Number(v) || 0;
      else if (k === "ncolumns") nColumns = Number(v) || 0;
      else if (k === "indegrees") inDegrees = v.toLowerCase() === "yes" || v.toLowerCase() === "true";
    }
  }

  let colHeaderIdx = headerEndIdx + 1;
  while (colHeaderIdx < lines.length && lines[colHeaderIdx]!.trim() === "") {
    colHeaderIdx++;
  }
  if (colHeaderIdx >= lines.length) {
    throw new Error("Invalid .mot/.sto file: missing column header row after endheader.");
  }

  const allHeaders = lines[colHeaderIdx]!.trim().split(/\t+|\s+/);
  const timeIdx = allHeaders.findIndex((h) => h.toLowerCase() === "time");
  const columnHeaders = allHeaders.filter((_, idx) => idx !== timeIdx);
  const time: number[] = [];
  const columns: Record<string, number[]> = {};
  for (const h of columnHeaders) {
    columns[h] = [];
  }

  for (let i = colHeaderIdx + 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const vals = line.split(/\t+|\s+/).map(Number);
    if (vals.length < allHeaders.length || vals.some((v) => !Number.isFinite(v))) continue;

    time.push(timeIdx >= 0 ? vals[timeIdx]! : vals[0]!);
    for (let c = 0; c < allHeaders.length; c++) {
      if (c === timeIdx) continue;
      const h = allHeaders[c]!;
      columns[h]!.push(vals[c]!);
    }
  }

  return {
    name,
    nRows: nRows || time.length,
    nColumns: nColumns || allHeaders.length,
    inDegrees,
    columnHeaders,
    time,
    columns,
  };
}

/**
 * Serializes {@link MotData} into a standard OpenSim `.mot` / `.sto` string.
 */
export function serializeMot(data: MotData): string {
  const allHeaders = ["time", ...data.columnHeaders];
  const headerLines = [
    data.name || "motion",
    "version=1",
    `nRows=${data.time.length}`,
    `nColumns=${allHeaders.length}`,
    `inDegrees=${data.inDegrees ? "yes" : "no"}`,
    "endheader",
    allHeaders.join("\t"),
  ];

  const rows = data.time.map((t, rowIdx) => {
    const vals = data.columnHeaders.map((h) => (data.columns[h]?.[rowIdx] ?? 0).toFixed(6));
    return `${t.toFixed(6)}\t${vals.join("\t")}`;
  });

  return [...headerLines, ...rows].join("\n") + "\n";
}
