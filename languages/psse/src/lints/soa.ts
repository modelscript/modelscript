// SPDX-License-Identifier: AGPL-3.0-or-later

import { PsseErrorCode } from "../errors.js";
import type { PsseSoaTables } from "../parser/raw-soa.js";
import type { PsseDiagnostic, SourceSpan } from "../types.js";

export interface PsseSoaTablesWithSpans extends PsseSoaTables {
  headerSpan?: SourceSpan | undefined;
  busSpans?: readonly SourceSpan[] | undefined;
  genSpans?: readonly SourceSpan[] | undefined;
  branchSpans?: readonly SourceSpan[] | undefined;
}

type SoaSpanTarget = "header" | "bus" | "gen" | "branch";

interface IndexedSoaSpans {
  headerSpan?: SourceSpan | undefined;
  busSpans: SourceSpan[];
  genSpans: SourceSpan[];
  branchSpans: SourceSpan[];
}

const DEFAULT_SOA_SPAN: SourceSpan = { startOffset: 0, endOffset: 1, line: 1, column: 1 };

function normalizeSpan(span?: SourceSpan, fallback?: SourceSpan): SourceSpan {
  const s = span ?? fallback ?? DEFAULT_SOA_SPAN;
  const startOffset = Math.max(0, s.startOffset);
  const endOffset = s.endOffset > startOffset ? s.endOffset : startOffset + 1;
  return {
    startOffset,
    endOffset,
    line: Math.max(1, s.line),
    column: Math.max(1, s.column),
  };
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "/" || (ch === "@" && line[i + 1] === "!")) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function splitFirstTokens(data: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < data.length && out.length < 5) {
    while (i < data.length && (data[i] === " " || data[i] === "\t" || data[i] === ",")) i++;
    if (i >= data.length) break;
    const ch = data[i]!;
    if (ch === "'" || ch === '"') {
      i++;
      const start = i;
      while (i < data.length && data[i] !== ch) i++;
      out.push(data.slice(start, i));
      if (i < data.length) i++;
    } else {
      const start = i;
      while (i < data.length && data[i] !== " " && data[i] !== "\t" && data[i] !== ",") i++;
      out.push(data.slice(start, i));
    }
  }
  return out;
}

function indexRawRecordSpans(sourceText: string, rev: number): IndexedSoaSpans {
  const busSpans: SourceSpan[] = [];
  const genSpans: SourceSpan[] = [];
  const branchSpans: SourceSpan[] = [];
  let headerSpan: SourceSpan | undefined;

  const lines = sourceText.split("\n");
  let offset = 0;
  let headerRow = -1;
  let titleLeft = 0;
  let section = 0;

  for (let row = 0; row < lines.length; row++) {
    const rawWithCr = lines[row]!;
    const lineLen = rawWithCr.endsWith("\r") ? rawWithCr.length - 1 : rawWithCr.length;
    const line = rawWithCr.slice(0, lineLen);
    const lineStart = offset;
    offset += rawWithCr.length + 1;

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("@!") || trimmed.startsWith("/")) continue;

    const data = stripInlineComment(line).trim();
    if (!data) continue;

    const makeLineSpan = (): SourceSpan => {
      const leadWs = line.length - line.trimStart().length;
      const startOffset = lineStart + leadWs;
      const endOffset = Math.max(startOffset + 1, lineStart + line.trimEnd().length);
      return { startOffset, endOffset, line: row + 1, column: leadWs + 1 };
    };

    if (headerRow < 0) {
      headerRow = row;
      headerSpan = makeLineSpan();
      titleLeft = 2;
      continue;
    }

    const tokens = splitFirstTokens(data);
    const t0 = tokens[0]?.trim() ?? "";
    const t0Upper = t0.toUpperCase();
    const isEndFile = t0Upper === "Q";
    const isEndSection = t0 === "0" && (tokens.length === 1 || line.includes("/"));

    if (titleLeft > 0) {
      titleLeft--;
      const n0 = Number(t0);
      const n2 = tokens[2] !== undefined ? Number(tokens[2]) : NaN;
      const n3 = tokens[3] !== undefined ? Number(tokens[3]) : NaN;
      const looksLikeBus =
        Number.isInteger(n0) &&
        n0 > 0 &&
        Number.isFinite(n2) &&
        n2 >= 0 &&
        (n3 === 1 || n3 === 2 || n3 === 3 || n3 === 4);
      if (!isEndFile && !isEndSection && !looksLikeBus && row <= headerRow + 2) {
        continue;
      }
      titleLeft = 0;
    }

    if (isEndFile) break;
    if (isEndSection) {
      const upper = line.toUpperCase();
      if (upper.includes("BEGIN LOAD")) section = 1;
      else if (upper.includes("BEGIN FIXED SHUNT")) section = 2;
      else if (upper.includes("BEGIN GENERATOR")) section = 3;
      else if (upper.includes("BEGIN SYSTEM SWITCHING DEVICE")) section = 20;
      else if (upper.includes("BEGIN BRANCH") || upper.includes("BEGIN NON-TRANSFORMER")) section = 4;
      else if (upper.includes("BEGIN TRANSFORMER")) section = 5;
      else if (section === 1 && rev <= 30) section = 3;
      else if (section === 20) section = 5;
      else section++;
      continue;
    }

    if (section === 0) {
      if (Number(t0) > 0) busSpans.push(makeLineSpan());
    } else if (section === 3) {
      if (Number(t0) > 0) genSpans.push(makeLineSpan());
    } else if (section === 4) {
      const j = Number(tokens[1] ?? 0);
      if (Number(t0) > 0 && j !== 0) branchSpans.push(makeLineSpan());
    }
  }

  return { headerSpan, busSpans, genSpans, branchSpans };
}

/**
 * Zero-GC fast-path linter operating directly on `PsseSoaTables` contiguous typed arrays
 * (`Int32Array` / `Float64Array` / `Uint8Array`) for 50k–100k+ bus MMWG/WECC RAW decks.
 *
 * Covers high-signal bus, generator, branch, and island-topology checks (`P1001`, `P1002`,
 * `P2001`–`P2006`, `P2008`, `P3001`, `P3003`, `P4001`, `P4002`, `P4004`, `P4005`, `P4007`, `P6001`)
 * without allocating per-record JavaScript objects.
 */
export function lintPsseSoa(soa: PsseSoaTables, sourceText?: string): PsseDiagnostic[] {
  const diagnostics: PsseDiagnostic[] = [];
  const soaWithSpans = soa as PsseSoaTablesWithSpans;
  let indexedSpans: IndexedSoaSpans | undefined;

  const resolveTargetSpan = (kind: SoaSpanTarget, index: number): SourceSpan => {
    if (kind === "bus" && soaWithSpans.busSpans?.[index]) return normalizeSpan(soaWithSpans.busSpans[index]);
    if (kind === "gen" && soaWithSpans.genSpans?.[index]) return normalizeSpan(soaWithSpans.genSpans[index]);
    if (kind === "branch" && soaWithSpans.branchSpans?.[index]) return normalizeSpan(soaWithSpans.branchSpans[index]);
    if (kind === "header" && soaWithSpans.headerSpan) return normalizeSpan(soaWithSpans.headerSpan);

    if (sourceText !== undefined) {
      indexedSpans ??= indexRawRecordSpans(sourceText, soa.header.rev);
      if (kind === "bus") return normalizeSpan(indexedSpans.busSpans[index], indexedSpans.headerSpan);
      if (kind === "gen") return normalizeSpan(indexedSpans.genSpans[index], indexedSpans.headerSpan);
      if (kind === "branch") return normalizeSpan(indexedSpans.branchSpans[index], indexedSpans.headerSpan);
      return normalizeSpan(indexedSpans.headerSpan, indexedSpans.busSpans[0]);
    }

    return normalizeSpan(soaWithSpans.headerSpan);
  };

  const push = (
    severity: "error" | "warning" | "info",
    code: string,
    message: string,
    kind: SoaSpanTarget,
    index = 0,
  ) => {
    const span = resolveTargetSpan(kind, index);
    diagnostics.push({
      severity,
      code,
      message,
      startOffset: span.startOffset,
      endOffset: span.endOffset,
      line: span.line,
      column: span.column,
    });
  };

  const {
    nBuses,
    busId,
    busIde,
    busBaseKv,
    busVm,
    busIndexById,
    nGenerators,
    genBus,
    genStat,
    genPg,
    genQt,
    genQb,
    genVs,
    nBranches,
    brFrom,
    brTo,
    brR,
    brX,
    brB,
    brRateA,
    brSt,
  } = soa;

  // 1. Bus voltage bounds & slack count (P2002, P2003, P2004, P2005)
  let swingCount = 0;
  let secondSwingIdx = 0;
  for (let i = 0; i < nBuses; i++) {
    const ide = busIde[i]!;
    if (ide === 3) {
      swingCount++;
      if (swingCount === 2) secondSwingIdx = i;
    }
    if (ide !== 4) {
      const vm = busVm[i]!;
      const id = busId[i]!;
      if (vm < 0.8 || vm > 1.2) {
        push(
          PsseErrorCode.VOLTAGE_OUT_OF_BOUNDS.severity,
          PsseErrorCode.VOLTAGE_OUT_OF_BOUNDS.code,
          PsseErrorCode.VOLTAGE_OUT_OF_BOUNDS.message(id, vm),
          "bus",
          i,
        );
      } else if (vm < 0.9 || vm > 1.1) {
        push(
          PsseErrorCode.SUBSTATION_VOLTAGE_VIOLATION_NERC.severity,
          PsseErrorCode.SUBSTATION_VOLTAGE_VIOLATION_NERC.code,
          PsseErrorCode.SUBSTATION_VOLTAGE_VIOLATION_NERC.message(id, vm),
          "bus",
          i,
        );
      }
    }
  }
  if (swingCount === 0 && nBuses > 0) {
    push(
      PsseErrorCode.MISSING_SLACK_BUS.severity,
      PsseErrorCode.MISSING_SLACK_BUS.code,
      PsseErrorCode.MISSING_SLACK_BUS.message(),
      "header",
      0,
    );
  } else if (swingCount > 1) {
    push(
      PsseErrorCode.MULTIPLE_SLACK_BUSES.severity,
      PsseErrorCode.MULTIPLE_SLACK_BUSES.code,
      PsseErrorCode.MULTIPLE_SLACK_BUSES.message(swingCount),
      "bus",
      secondSwingIdx,
    );
  }

  // 2. Generators (P1001, P1002, P2006, P2008, P3001, P3003)
  for (let g = 0; g < nGenerators; g++) {
    const bId = genBus[g]!;
    const bIdx = busIndexById.get(bId);
    const stat = genStat[g]!;
    const gId = String(g + 1);
    if (bIdx === undefined) {
      push(
        PsseErrorCode.BUS_NOT_FOUND.severity,
        PsseErrorCode.BUS_NOT_FOUND.code,
        PsseErrorCode.BUS_NOT_FOUND.message("Generator", gId, "", bId),
        "gen",
        g,
      );
      continue;
    }
    const ide = busIde[bIdx]!;
    if (stat === 1) {
      if (ide === 4) {
        push(
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.severity,
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.code,
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.message(bId, `generator '${gId}'`),
          "gen",
          g,
        );
      } else if (ide === 1) {
        push(
          PsseErrorCode.GENERATOR_ON_PQ_BUS.severity,
          PsseErrorCode.GENERATOR_ON_PQ_BUS.code,
          PsseErrorCode.GENERATOR_ON_PQ_BUS.message(gId, bId),
          "gen",
          g,
        );
      }
      const pg = genPg[g]!;
      if (pg < 0) {
        push(
          PsseErrorCode.GENERATOR_NEGATIVE_POWER.severity,
          PsseErrorCode.GENERATOR_NEGATIVE_POWER.code,
          PsseErrorCode.GENERATOR_NEGATIVE_POWER.message(gId, bId, pg),
          "gen",
          g,
        );
      }
      const vs = genVs[g]!;
      if (vs < 0.8 || vs > 1.2) {
        push(
          PsseErrorCode.GENERATOR_SCHEDULED_VOLTAGE_BOUNDS.severity,
          PsseErrorCode.GENERATOR_SCHEDULED_VOLTAGE_BOUNDS.code,
          PsseErrorCode.GENERATOR_SCHEDULED_VOLTAGE_BOUNDS.message(gId, vs),
          "gen",
          g,
        );
      }
    }
    const qb = genQb[g]!;
    const qt = genQt[g]!;
    if (qb > qt) {
      push(
        PsseErrorCode.GENERATOR_REACTIVE_LIMITS_INVERTED.severity,
        PsseErrorCode.GENERATOR_REACTIVE_LIMITS_INVERTED.code,
        PsseErrorCode.GENERATOR_REACTIVE_LIMITS_INVERTED.message(gId, bId, qb, qt),
        "gen",
        g,
      );
    }
  }

  // 3. Branches & CSR degree count (P1001, P2006, P4001, P4002, P4004, P4005, P4007)
  const degree = new Int32Array(nBuses);
  for (let e = 0; e < nBranches; e++) {
    const uId = brFrom[e]!;
    const vId = Math.abs(brTo[e]!);
    const uIdx = busIndexById.get(uId);
    const vIdx = busIndexById.get(vId);
    const ckt = String(e + 1);
    if (uIdx === undefined) {
      push(
        PsseErrorCode.BUS_NOT_FOUND.severity,
        PsseErrorCode.BUS_NOT_FOUND.code,
        PsseErrorCode.BUS_NOT_FOUND.message("Branch", ckt, "'from' ", uId),
        "branch",
        e,
      );
    }
    if (vIdx === undefined) {
      push(
        PsseErrorCode.BUS_NOT_FOUND.severity,
        PsseErrorCode.BUS_NOT_FOUND.code,
        PsseErrorCode.BUS_NOT_FOUND.message("Branch", ckt, "'to' ", vId),
        "branch",
        e,
      );
    }
    const st = brSt[e]!;
    const r = brR[e]!;
    const x = brX[e]!;
    const b = brB[e]!;
    const rateA = brRateA[e]!;

    if (st === 1 && uIdx !== undefined && vIdx !== undefined) {
      if (busIde[uIdx] === 4) {
        push(
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.severity,
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.code,
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.message(uId, `branch '${ckt}'`),
          "branch",
          e,
        );
      }
      if (busIde[vIdx] === 4) {
        push(
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.severity,
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.code,
          PsseErrorCode.TYPE4_BUS_WITH_INSERVICE_EQUIPMENT.message(vId, `branch '${ckt}'`),
          "branch",
          e,
        );
      }
      if (busIde[uIdx] !== 4 && busIde[vIdx] !== 4 && uIdx !== vIdx) {
        degree[uIdx]!++;
        degree[vIdx]!++;
      }
      const uKv = busBaseKv[uIdx]!;
      const vKv = busBaseKv[vIdx]!;
      if (uKv > 0 && vKv > 0 && Math.abs(uKv - vKv) > 0.01) {
        push(
          PsseErrorCode.BRANCH_BASE_KV_MISMATCH.severity,
          PsseErrorCode.BRANCH_BASE_KV_MISMATCH.code,
          PsseErrorCode.BRANCH_BASE_KV_MISMATCH.message(ckt, uId, uKv, vId, vKv),
          "branch",
          e,
        );
      }
      if (rateA <= 0) {
        push(
          PsseErrorCode.BRANCH_THERMAL_RATING_ZERO.severity,
          PsseErrorCode.BRANCH_THERMAL_RATING_ZERO.code,
          PsseErrorCode.BRANCH_THERMAL_RATING_ZERO.message(ckt, uId, vId),
          "branch",
          e,
        );
      }
    }

    if (x === 0) {
      push(
        PsseErrorCode.BRANCH_INVALID_REACTANCE.severity,
        PsseErrorCode.BRANCH_INVALID_REACTANCE.code,
        PsseErrorCode.BRANCH_INVALID_REACTANCE.message(ckt, uId, vId, x),
        "branch",
        e,
      );
    } else if (Math.abs(x) < 1e-5 && Math.abs(r) < 1e-5) {
      push(
        PsseErrorCode.BRANCH_EXTREME_IMPEDANCE.severity,
        PsseErrorCode.BRANCH_EXTREME_IMPEDANCE.code,
        PsseErrorCode.BRANCH_EXTREME_IMPEDANCE.message(ckt, uId, vId, `near-zero impedance (R=${r}, X=${x})`),
        "branch",
        e,
      );
    }
    if (r < 0) {
      push(
        PsseErrorCode.BRANCH_EXTREME_IMPEDANCE.severity,
        PsseErrorCode.BRANCH_EXTREME_IMPEDANCE.code,
        PsseErrorCode.BRANCH_EXTREME_IMPEDANCE.message(ckt, uId, vId, `negative resistance R = ${r} p.u.`),
        "branch",
        e,
      );
    }
    if (b > 5.0) {
      push(
        PsseErrorCode.LINE_CHARGING_MVAR_SUSPECT.severity,
        PsseErrorCode.LINE_CHARGING_MVAR_SUSPECT.code,
        PsseErrorCode.LINE_CHARGING_MVAR_SUSPECT.message(ckt, uId, vId, b),
        "branch",
        e,
      );
    }
  }

  // 4. Isolated buses (P2001) & typed-array CSR BFS island detection (P6001)
  if (!soa.hasComplexRecords) {
    const offsets = new Int32Array(nBuses + 1);
    for (let i = 0; i < nBuses; i++) {
      offsets[i + 1] = offsets[i]! + degree[i]!;
      if (busIde[i] !== 4 && degree[i] === 0) {
        push(
          PsseErrorCode.ISOLATED_BUS.severity,
          PsseErrorCode.ISOLATED_BUS.code,
          PsseErrorCode.ISOLATED_BUS.message(busId[i]!, String(busId[i]!)),
          "bus",
          i,
        );
      }
    }
    const totalEdges2 = offsets[nBuses]!;
    const adj = new Int32Array(totalEdges2);
    const cursor = offsets.slice(0, nBuses);
    for (let e = 0; e < nBranches; e++) {
      if (brSt[e] !== 1) continue;
      const u = busIndexById.get(brFrom[e]!);
      const v = busIndexById.get(Math.abs(brTo[e]!));
      if (u === undefined || v === undefined || u === v || busIde[u] === 4 || busIde[v] === 4) continue;
      adj[cursor[u]!++] = v;
      adj[cursor[v]!++] = u;
    }

    const visited = new Uint8Array(nBuses);
    const queue = new Int32Array(nBuses);
    for (let start = 0; start < nBuses; start++) {
      if (busIde[start] === 4 || visited[start]) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      let hasSlack = false;
      while (head < tail) {
        const u = queue[head++]!;
        if (busIde[u] === 3) hasSlack = true;
        const end = offsets[u + 1]!;
        for (let p = offsets[u]!; p < end; p++) {
          const v = adj[p]!;
          if (!visited[v]) {
            visited[v] = 1;
            queue[tail++] = v;
          }
        }
      }
      if (tail > 1 && !hasSlack && swingCount > 0) {
        push(
          PsseErrorCode.UNANCHORED_ENERGIZED_ISLAND.severity,
          PsseErrorCode.UNANCHORED_ENERGIZED_ISLAND.code,
          PsseErrorCode.UNANCHORED_ENERGIZED_ISLAND.message(tail, busId[start]!),
          "bus",
          start,
        );
      }
    }
  }

  return diagnostics;
}
