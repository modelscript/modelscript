// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Structural diagram edits (add, delete, connect, disconnect, reconnect) and CST session transaction planning for PSS/E `.raw`/`.dyr`.
 */

import { CstDocumentSession, CstTransaction, type CstTextEdit } from "@modelscript/dsl/unparser";
import { extractFieldsFromCstTokens, parsePsseCstDocument } from "../parser/cst-tokens.js";
import { isLikelyDyrContent, parseDyr } from "../parser/dyr-parser.js";
import { parseRaw } from "../parser/raw-parser.js";
import type { SourceSpan } from "../types.js";
import {
  buildCanonicalMissingSectionBlock,
  computeEffectiveBusPositions,
  findNearestBusesInCase,
  findNearestBusInCase,
  findRawSectionInsertOffset,
  findSpansForPsseCellId,
  insertRawRecordInSection,
  isPsseAttachedEquipmentId,
  isPsseEdgeCellId,
  normalizePsseComponentKind,
  normalizeWireOrComponentCellId,
  stripPsseLibraryPrefix,
} from "./diagram-helpers.js";

/**
 * Pure CST transaction planner for PSS/E `.raw` structural diagram edits
 * (`deleteComponents`, `connect`, `disconnect`, `reconnect`, `addComponent`).
 * Emits exact surgical `CstTextEdit[]` directly from a live {@link CstDocumentSession}
 * with zero whole-file diffing.
 */
export function planPsseStructuralEditsOnSession(
  session: CstDocumentSession,
  actions: ReadonlyArray<{
    type: string;
    names?: string[] | undefined;
    source?: string | undefined;
    target?: string | undefined;
    id?: string | undefined;
    edgeId?: string | undefined;
    oldSource?: string | undefined;
    oldTarget?: string | undefined;
    newSource?: string | undefined;
    newTarget?: string | undefined;
    className?: string | undefined;
    x?: number | undefined;
    y?: number | undefined;
    parameters?: Record<string, unknown> | undefined;
    foreignLanguage?: string | undefined;
  }>,
): CstTextEdit[] | null {
  const sourceText = session.text;
  if (isLikelyDyrContent(sourceText)) return null;
  if (
    actions.length === 0 ||
    !actions.every(
      (a) =>
        a.type === "deleteComponents" ||
        a.type === "connect" ||
        a.type === "disconnect" ||
        a.type === "reconnect" ||
        a.type === "addComponent",
    )
  ) {
    return null;
  }

  const cstDoc = parsePsseCstDocument(sourceText, session.tree);
  const psseCase = parseRaw(sourceText, cstDoc);
  const tx = new CstTransaction(session);
  const deletedSpans = new Set<string>();
  const deletedKeys = new Set<string>();
  const allocatedCktsByPair = new Map<string, Set<string>>();

  const queueDeleteSpan = (span?: SourceSpan) => {
    if (!span || span.startOffset === undefined || span.endOffset === undefined) return;
    const key = `${span.startOffset}:${span.endOffset}`;
    if (deletedSpans.has(key)) return;
    deletedSpans.add(key);
    let end = span.endOffset;
    if (sourceText[end] === "\r") end++;
    if (sourceText[end] === "\n") end++;
    tx.deleteRange(span.startOffset, end);
  };

  const queueDeleteIds = (cellIds: string[]) => {
    for (const rawId of cellIds) {
      deletedKeys.add(rawId);
      deletedKeys.add(normalizeWireOrComponentCellId(rawId));
      for (const sp of findSpansForPsseCellId(psseCase, rawId)) {
        queueDeleteSpan(sp);
      }
    }
  };

  const patchFirstLineColumn = (span: SourceSpan | undefined, colIdx: number, newVal: string): boolean => {
    if (!span || span.startOffset === undefined) return false;
    const row = tx.session.offsetToPosition(span.startOffset).line;
    const cstLine = cstDoc.byRow.get(row);
    if (!cstLine) return false;
    const fields = extractFieldsFromCstTokens(cstLine.tokens, sourceText, "delimited");
    const f = fields[colIdx];
    if (!f || f.tokenType === "empty") return false;
    tx.replaceRange(f.startOffset, f.endOffset, newVal);
    return true;
  };

  const queueReconnectInPlace = (
    oldSource: string,
    oldTarget: string,
    newSource: string,
    newTarget: string,
    edgeId?: string,
  ): boolean => {
    const oldSrcBase = oldSource.split(".")[0] ?? oldSource;
    const oldTgtBase = oldTarget.split(".")[0] ?? oldTarget;
    const newSrcBase = newSource.split(".")[0] ?? newSource;
    const newTgtBase = newTarget.split(".")[0] ?? newTarget;
    const parseBus = (id: string) => (id.startsWith("bus_") ? Number.parseInt(id.slice(4), 10) : NaN);

    // 1. Reconnecting attached equipment lead (gen/load/shunt/swshunt <-> bus)
    const oldEquip = isPsseAttachedEquipmentId(oldSrcBase)
      ? oldSrcBase
      : isPsseAttachedEquipmentId(oldTgtBase)
        ? oldTgtBase
        : undefined;
    if (oldEquip) {
      const targetBusId = isPsseAttachedEquipmentId(oldSrcBase) ? parseBus(newTgtBase) : parseBus(newSrcBase);
      if (!Number.isFinite(targetBusId)) return false;
      const spans = findSpansForPsseCellId(psseCase, oldEquip);
      return spans.length > 0 && patchFirstLineColumn(spans[0], 0, String(targetBusId));
    }

    const oldIBus = parseBus(oldSrcBase);
    const oldJBus = parseBus(oldTgtBase);
    const newIBus = parseBus(newSrcBase);
    const newJBus = parseBus(newTgtBase);
    if (
      !Number.isFinite(oldIBus) ||
      !Number.isFinite(oldJBus) ||
      !Number.isFinite(newIBus) ||
      !Number.isFinite(newJBus)
    ) {
      return false;
    }

    // 2. Transformer reconnection (update I, J, or K in-place without destroying transformer parameters/windings)
    if (edgeId?.startsWith("xfmr_") || !edgeId?.startsWith("branch_")) {
      const isW3 = Boolean(edgeId?.endsWith("_w3"));
      const normEdge = isW3 && edgeId ? edgeId.slice(0, -3) : edgeId;
      const parts = normEdge?.startsWith("xfmr_") ? normEdge.split("_") : undefined;
      const ckt = parts?.[3]?.trim();
      const xf = psseCase.transformers.find((x) => {
        if (ckt && x.ckt.trim() !== ckt) return false;
        return (
          (x.i === oldIBus && (x.j === oldJBus || x.k === oldJBus)) ||
          (x.j === oldIBus && (x.i === oldJBus || x.k === oldJBus))
        );
      });
      if (xf?.span) {
        let patched = false;
        if (xf.i === oldIBus && newIBus !== xf.i) {
          patched = patchFirstLineColumn(xf.span, 0, String(newIBus)) || patched;
        }
        if (isW3 && xf.k === oldJBus && newJBus !== xf.k) {
          patched = patchFirstLineColumn(xf.span, 2, String(newJBus)) || patched;
        } else if (xf.j === oldJBus && newJBus !== xf.j) {
          patched = patchFirstLineColumn(xf.span, 1, String(newJBus)) || patched;
        } else if (xf.i === oldJBus && newJBus !== xf.i) {
          patched = patchFirstLineColumn(xf.span, 0, String(newJBus)) || patched;
        } else if (xf.j === oldIBus && newIBus !== xf.j) {
          patched = patchFirstLineColumn(xf.span, 1, String(newIBus)) || patched;
        }
        return patched;
      }
    }

    // 3. AC Branch reconnection (update I or J in-place, preserving sign on J if metered)
    const brParts =
      edgeId && (edgeId.startsWith("branch_") || edgeId.startsWith("line_")) ? edgeId.split("_") : undefined;
    const brCkt = brParts?.[3]?.trim();
    const br = psseCase.branches.find((b) => {
      if (brCkt && b.ckt.trim() !== brCkt) return false;
      return (b.i === oldIBus && Math.abs(b.j) === oldJBus) || (b.i === oldJBus && Math.abs(b.j) === oldIBus);
    });
    if (br?.span) {
      let patched = false;
      const signJ = br.j < 0 ? -1 : 1;
      if (br.i === oldIBus && newIBus !== br.i) {
        patched = patchFirstLineColumn(br.span, 0, String(newIBus)) || patched;
      } else if (br.i === oldJBus && newJBus !== br.i) {
        patched = patchFirstLineColumn(br.span, 0, String(newJBus)) || patched;
      }
      if (Math.abs(br.j) === oldJBus && newJBus !== Math.abs(br.j)) {
        patched = patchFirstLineColumn(br.span, 1, String(signJ * newJBus)) || patched;
      } else if (Math.abs(br.j) === oldIBus && newIBus !== Math.abs(br.j)) {
        patched = patchFirstLineColumn(br.span, 1, String(signJ * newIBus)) || patched;
      }
      return patched;
    }

    return false;
  };

  const queueDisconnect = (sourceCellId: string, targetCellId: string, edgeId?: string) => {
    const directEdgeId =
      edgeId && isPsseEdgeCellId(edgeId)
        ? edgeId
        : isPsseEdgeCellId(sourceCellId)
          ? sourceCellId
          : isPsseEdgeCellId(targetCellId)
            ? targetCellId
            : undefined;
    if (directEdgeId) {
      queueDeleteIds([directEdgeId]);
      return;
    }
    const srcBase = sourceCellId.split(".")[0] ?? sourceCellId;
    const tgtBase = targetCellId.split(".")[0] ?? targetCellId;
    if (isPsseAttachedEquipmentId(srcBase) && tgtBase.startsWith("bus_")) {
      queueDeleteIds([srcBase]);
      return;
    }
    if (isPsseAttachedEquipmentId(tgtBase) && srcBase.startsWith("bus_")) {
      queueDeleteIds([tgtBase]);
      return;
    }
    const iBus = srcBase.startsWith("bus_") ? Number.parseInt(srcBase.slice(4), 10) : NaN;
    const jBus = tgtBase.startsWith("bus_") ? Number.parseInt(tgtBase.slice(4), 10) : NaN;
    if (!Number.isFinite(iBus) || !Number.isFinite(jBus)) return;
    const toDelete: string[] = [];
    for (const b of psseCase.branches) {
      if ((b.i === iBus && Math.abs(b.j) === jBus) || (b.i === jBus && Math.abs(b.j) === iBus)) {
        toDelete.push(`branch_${b.i}_${Math.abs(b.j)}_${b.ckt.trim() || "1"}`);
      }
    }
    for (const t of psseCase.transformers) {
      if ((t.i === iBus && t.j === jBus) || (t.i === jBus && t.j === iBus)) {
        toDelete.push(`xfmr_${t.i}_${t.j}_${t.ckt.trim() || "1"}`);
      }
    }
    if (toDelete.length > 0) queueDeleteIds(toDelete);
  };

  const branchInsertOffset = findRawSectionInsertOffset(
    sourceText,
    /BEGIN (?:NON-TRANSFORMER )?BRANCH/i,
    /END OF (?:NON-TRANSFORMER )?BRANCH/i,
    4,
  );
  const newBranchLines: string[] = [];

  const queueConnect = (sourceCellId: string, targetCellId: string) => {
    const srcBase = sourceCellId.split(".")[0] ?? sourceCellId;
    const tgtBase = targetCellId.split(".")[0] ?? targetCellId;
    const iBus = srcBase.startsWith("bus_") ? Number.parseInt(srcBase.slice(4), 10) : NaN;
    const jBus = tgtBase.startsWith("bus_") ? Number.parseInt(tgtBase.slice(4), 10) : NaN;
    if (!Number.isFinite(iBus) || !Number.isFinite(jBus) || iBus === jBus) return;
    const pairKey = `${Math.min(iBus, jBus)}:${Math.max(iBus, jBus)}`;
    let used = allocatedCktsByPair.get(pairKey);
    if (!used) {
      used = new Set(
        psseCase.branches
          .filter((b) => (b.i === iBus && Math.abs(b.j) === jBus) || (b.i === jBus && Math.abs(b.j) === iBus))
          .map((b) => b.ckt.trim()),
      );
      allocatedCktsByPair.set(pairKey, used);
    }
    let ckt = 1;
    while (used.has(String(ckt))) ckt++;
    used.add(String(ckt));
    const record = `${iBus}, ${jBus}, '${String(ckt).padEnd(2)}', 0.01000, 0.05000, 0.02000, 100.00, 120.00, 140.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00`;
    if (branchInsertOffset !== null) {
      tx.insertAt(branchInsertOffset, `${record}\n`);
    } else {
      newBranchLines.push(record);
    }
  };

  const busInsertOffset = findRawSectionInsertOffset(sourceText, /BEGIN BUS/i, /END OF BUS/i, 0);
  const existingBusIds = [...psseCase.buses.keys()];
  let maxBusId = existingBusIds.length > 0 ? Math.max(...existingBusIds) : 0;
  const defaultBaseKv =
    (existingBusIds.length > 0 ? psseCase.buses.get(existingBusIds[existingBusIds.length - 1]!)?.baseKv : undefined) ||
    230.0;
  const effectiveBusPositions = computeEffectiveBusPositions(psseCase);
  const allocatedLoadCktsByBus = new Map<number, Set<string>>();
  const allocatedGenCktsByBus = new Map<number, Set<string>>();

  const paramNum = (params: Record<string, unknown> | undefined, key: string, fallback: number): number => {
    if (!params || !(key in params)) return fallback;
    const v = params[key];
    const n = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN;
    return Number.isFinite(n) ? n : fallback;
  };

  for (const act of actions) {
    if (act.type === "deleteComponents" && Array.isArray(act.names)) {
      queueDeleteIds(act.names);
    } else if (act.type === "connect" && act.source && act.target) {
      queueConnect(act.source, act.target);
    } else if (act.type === "disconnect" && act.source && act.target) {
      queueDisconnect(act.source, act.target, act.id);
    } else if (act.type === "reconnect" && act.oldSource && act.oldTarget && act.newSource && act.newTarget) {
      if (!queueReconnectInPlace(act.oldSource, act.oldTarget, act.newSource, act.newTarget, act.edgeId ?? act.id)) {
        return null;
      }
    } else if (act.type === "addComponent" && act.className) {
      const rawClass = act.className.trim();
      const rx = typeof act.x === "number" && Number.isFinite(act.x) ? Math.round(act.x) : 0;
      const ry = typeof act.y === "number" && Number.isFinite(act.y) ? Math.round(act.y) : 0;
      const hasPos =
        typeof act.x === "number" && Number.isFinite(act.x) && typeof act.y === "number" && Number.isFinite(act.y);
      const posSuffix = hasPos ? ` / @pos(${rx}, ${ry})` : "";

      if (act.foreignLanguage === "modelica" || act.foreignLanguage === "pscad") {
        const sep = sourceText.endsWith("\n") || sourceText.length === 0 ? "" : "\n";
        tx.insertAt(sourceText.length, `${sep}@! @polyglot ${rawClass} x=${rx} y=${ry}\n`);
        continue;
      }

      const normKind = normalizePsseComponentKind(rawClass);
      const cleanClass = stripPsseLibraryPrefix(rawClass);
      const p = act.parameters;

      if (busInsertOffset === null) {
        // Blank or headerless .raw file: let LSP scaffold full header
        return null;
      }

      if (normKind === "bus_pq" || normKind === "bus_pv" || normKind === "bus_slack") {
        const newBusId = ++maxBusId;
        const ide = Math.round(paramNum(p, "ide", normKind === "bus_slack" ? 3 : normKind === "bus_pv" ? 2 : 1));
        const busName = typeof p?.["name"] === "string" && p["name"].trim() ? p["name"].trim() : `BUS ${newBusId}`;
        const baseKv = paramNum(p, "baseKv", defaultBaseKv);
        const vm = paramNum(p, "vm", 1.0);
        const va = paramNum(p, "va", 0.0);
        const record = `${newBusId}, '${busName.padEnd(12)}', ${baseKv.toFixed(1)}, ${ide}, 1, 1, 1, ${vm.toFixed(4)}, ${va.toFixed(4)}${posSuffix}`;
        tx.insertAt(busInsertOffset, `${record}\n`);
        existingBusIds.push(newBusId);
        if (hasPos) effectiveBusPositions.set(newBusId, { x: rx, y: ry });
      } else if (normKind === "load") {
        if (existingBusIds.length === 0) return null;
        const loadOffset = findRawSectionInsertOffset(sourceText, /BEGIN LOAD/i, /END OF LOAD/i, 1);
        if (loadOffset === null) return null;
        const targetBus = findNearestBusInCase(
          psseCase,
          existingBusIds,
          effectiveBusPositions,
          rx,
          ry,
          hasPos,
          hasPos ? undefined : (id) => psseCase.buses.get(id)?.ide === 1,
        );
        let used = allocatedLoadCktsByBus.get(targetBus);
        if (!used) {
          used = new Set(psseCase.loads.filter((l) => l.i === targetBus).map((l) => l.id.trim()));
          allocatedLoadCktsByBus.set(targetBus, used);
        }
        let ckt = 1;
        while (used.has(String(ckt))) ckt++;
        used.add(String(ckt));
        const pl = paramNum(p, "pl", 50.0);
        const ql = paramNum(p, "ql", 15.0);
        const st = Math.round(paramNum(p, "status", 1));
        tx.insertAt(
          loadOffset,
          `${targetBus}, '${String(ckt).padEnd(2)}', ${st}, 1, 1, ${pl.toFixed(1)}, ${ql.toFixed(1)}, 0.0, 0.0, 0.0, 0.0, 1, 1, 0${posSuffix}\n`,
        );
      } else if (normKind === "generator") {
        if (existingBusIds.length === 0) return null;
        const genOffset = findRawSectionInsertOffset(sourceText, /BEGIN GENERATOR/i, /END OF GENERATOR/i, 3);
        if (genOffset === null) return null;
        const targetBus = findNearestBusInCase(
          psseCase,
          existingBusIds,
          effectiveBusPositions,
          rx,
          ry,
          hasPos,
          hasPos
            ? undefined
            : (id) => {
                const ide = psseCase.buses.get(id)?.ide;
                return ide === 2 || ide === 3;
              },
        );
        let used = allocatedGenCktsByBus.get(targetBus);
        if (!used) {
          used = new Set(psseCase.generators.filter((g) => g.i === targetBus).map((g) => g.id.trim()));
          allocatedGenCktsByBus.set(targetBus, used);
        }
        let ckt = 1;
        while (used.has(String(ckt))) ckt++;
        used.add(String(ckt));
        const pg = paramNum(p, "pg", 100.0);
        const qg = paramNum(p, "qg", 0.0);
        const qt = paramNum(p, "qt", 50.0);
        const qb = paramNum(p, "qb", -50.0);
        const vs = paramNum(p, "vs", 1.0);
        const mbase = paramNum(p, "mbase", 100.0);
        const stat = Math.round(paramNum(p, "stat", 1));
        const isPrimitiveGen =
          cleanClass.toLowerCase() === "psse:generator" || cleanClass.toLowerCase() === "generator";
        const modelTag = !isPrimitiveGen ? cleanClass.replace(/^psse:/i, "") : "";
        const trailing = [posSuffix ? posSuffix.slice(3) : "", modelTag ? `/* ${modelTag} */` : ""]
          .filter(Boolean)
          .join(" ");
        const tailStr = trailing ? ` / ${trailing}` : "";
        tx.insertAt(
          genOffset,
          `${targetBus}, '${String(ckt).padEnd(2)}', ${pg.toFixed(3)}, ${qg.toFixed(3)}, ${qt.toFixed(3)}, ${qb.toFixed(3)}, ${vs.toFixed(4)}, 0, ${mbase.toFixed(2)}, 0.00000, 0.20000, 0.00000, 0.00000, 1.0000, ${stat}, 100.0, 200.000, 0.000${tailStr}\n`,
        );
      } else {
        // Specialized drops or missing section terminators fall back to full section padding in addPsseDiagramComponent
        return null;
      }
    }
  }

  // Strip stale `@! @edge <key> vertices=...` annotations referencing deleted cells/edges
  if (deletedKeys.size > 0) {
    for (const cstLine of cstDoc.lines) {
      const m = /^@!\s*@edge\s+(\S+)\s+vertices=/i.exec(cstLine.line.trim());
      if (!m) continue;
      const key = m[1]!;
      const parts = key.split("__");
      const matchesDeleted =
        deletedKeys.has(key) || (parts.length === 2 && (deletedKeys.has(parts[0]!) || deletedKeys.has(parts[1]!)));
      if (matchesDeleted) {
        let end = cstLine.endOffset;
        if (sourceText[end] === "\r") end++;
        if (sourceText[end] === "\n") end++;
        tx.deleteRange(cstLine.startOffset, end);
      }
    }
  }

  if (newBranchLines.length > 0) {
    const qMatch = /\n[ \t]*Q[ \t]*(?:\/.*)?\r?\n?$/i.exec(sourceText);
    const insertPos = qMatch ? qMatch.index + 1 : sourceText.length;
    const prefixSep = !qMatch && !sourceText.endsWith("\n") && sourceText.length > 0 ? "\n" : "";
    const block = buildCanonicalMissingSectionBlock(sourceText, 4, newBranchLines.join("\n"));
    tx.insertAt(insertPos, `${prefixSep}${block}`);
  }

  return tx.commit().edits;
}

/**
 * Adds a PSS/E component (from the diagram palette or `PSSEDynamics` library)
 * to a `.raw` or `.dyr` document and returns the updated source text.
 */
export function addPsseDiagramComponent(
  sourceText: string,
  className: string,
  x?: number,
  y?: number,
  parameters?: Record<string, unknown>,
  options?: { omitPosComment?: boolean | undefined },
): string {
  const cleanClass = stripPsseLibraryPrefix(className);
  const lower = cleanClass.toLowerCase();
  const normKind = normalizePsseComponentKind(className);
  const hasPos = typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y);
  const rx = hasPos ? Math.round(x) : 0;
  const ry = hasPos ? Math.round(y) : 0;
  const posTag = hasPos && !options?.omitPosComment ? `@pos(${rx}, ${ry})` : "";
  const paramNum = (key: string, fallback: number): number => {
    if (!parameters || !(key in parameters)) return fallback;
    const v = parameters[key];
    const n = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN;
    return Number.isFinite(n) ? n : fallback;
  };

  if (isLikelyDyrContent(sourceText)) {
    const modelName = cleanClass.replace(/^psse:/i, "").toUpperCase() || "GENROU";
    const dyr = parseDyr(sourceText);
    const busNum = dyr.records[0]?.ibus ?? 1;
    const sep = sourceText.endsWith("\n") || sourceText.length === 0 ? "" : "\n";
    return `${sourceText}${sep}${busNum} '${modelName}' 1 5.0 0.05 0.1 5.0 0.5 1.8 1.7 0.3 0.5 0.25 0.1 0.3 / /* ${modelName} */${posTag ? ` ${posTag}` : ""}\n`;
  }

  let workingText = sourceText;
  const firstNonCommentLine = workingText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((t) => t.length > 0 && !t.startsWith("/") && !t.startsWith("@!"));
  const hasRawHeader = Boolean(firstNonCommentLine) && !/^(?:0(?:\s*\/.*)?|Q(?:\s*\/.*)?)$/i.test(firstNonCommentLine!);
  if (!hasRawHeader) {
    if (!firstNonCommentLine) {
      const sep = workingText.length === 0 || workingText.endsWith("\n") ? "" : "\n";
      workingText = `${workingText}${sep}0, 100.00, 33, 0, 1, 60.00 / PSS/E-33.0\nNEW PSS/E CASE\n\n0 / END OF BUS DATA\nQ\n`;
    } else {
      workingText = `0, 100.00, 33, 0, 1, 60.00 / PSS/E-33.0\nNEW PSS/E CASE\n\n0 / END OF BUS DATA\n${workingText}`;
    }
  }

  const psseCase = parseRaw(workingText);
  const existingBusIds = [...psseCase.buses.keys()];
  let maxBusId = existingBusIds.length > 0 ? Math.max(...existingBusIds) : 0;
  const defaultBusId = existingBusIds[existingBusIds.length - 1] ?? 1;
  const defaultBaseKv = (existingBusIds.length > 0 ? psseCase.buses.get(defaultBusId)?.baseKv : undefined) || 230.0;
  const effectiveBusPositions = computeEffectiveBusPositions(psseCase);

  const ensureBus = (ide: 1 | 2 | 3, bx: number, by: number): number => {
    const newId = ++maxBusId;
    const rbx = Math.round(bx);
    const rby = Math.round(by);
    const busPos = hasPos && !options?.omitPosComment ? ` / @pos(${rbx}, ${rby})` : "";
    const busRec = `${newId}, '${`BUS ${newId}`.padEnd(12)}', ${defaultBaseKv.toFixed(1)}, ${ide}, 1, 1, 1, 1.0000, 0.0000${busPos}`;
    workingText = insertRawRecordInSection(workingText, "BUS", /BEGIN BUS/i, /END OF BUS/i, busRec, true, 0);
    existingBusIds.push(newId);
    if (hasPos) effectiveBusPositions.set(newId, { x: rbx, y: rby });
    return newId;
  };

  if (normKind === "bus_pq" || normKind === "bus_pv" || normKind === "bus_slack") {
    const newBusId = maxBusId + 1;
    const ide = Math.round(paramNum("ide", normKind === "bus_slack" ? 3 : normKind === "bus_pv" ? 2 : 1));
    const busName =
      typeof parameters?.["name"] === "string" && parameters["name"].trim()
        ? parameters["name"].trim()
        : `BUS ${newBusId}`;
    const baseKv = paramNum("baseKv", defaultBaseKv);
    const vm = paramNum("vm", 1.0);
    const va = paramNum("va", 0.0);
    const posSuffix = posTag ? ` / ${posTag}` : "";
    const record = `${newBusId}, '${busName.padEnd(12)}', ${baseKv.toFixed(1)}, ${ide}, 1, 1, 1, ${vm.toFixed(4)}, ${va.toFixed(4)}${posSuffix}`;
    return insertRawRecordInSection(workingText, "BUS", /BEGIN BUS/i, /END OF BUS/i, record, true, 0);
  }

  if (normKind === "load") {
    const targetBus =
      existingBusIds.length > 0
        ? findNearestBusInCase(
            psseCase,
            existingBusIds,
            effectiveBusPositions,
            rx,
            ry,
            hasPos,
            hasPos ? undefined : (id) => psseCase.buses.get(id)?.ide === 1,
          )
        : ensureBus(1, rx, ry - 82);
    const existingIds = new Set(psseCase.loads.filter((l) => l.i === targetBus).map((l) => l.id.trim()));
    let ckt = 1;
    while (existingIds.has(String(ckt))) ckt++;
    const pl = paramNum("pl", 50.0);
    const ql = paramNum("ql", 15.0);
    const st = Math.round(paramNum("status", 1));
    const posSuffix = posTag ? ` / ${posTag}` : "";
    const record = `${targetBus}, '${String(ckt).padEnd(2)}', ${st}, 1, 1, ${pl.toFixed(1)}, ${ql.toFixed(1)}, 0.0, 0.0, 0.0, 0.0, 1, 1, 0${posSuffix}`;
    return insertRawRecordInSection(workingText, "LOAD", /BEGIN LOAD/i, /END OF LOAD/i, record, false, 1);
  }

  if (normKind === "fixed_shunt" || normKind === "switched_shunt") {
    const targetBus =
      existingBusIds.length > 0
        ? findNearestBusInCase(psseCase, existingBusIds, effectiveBusPositions, rx, ry, hasPos)
        : ensureBus(1, rx, ry - 82);
    if (normKind === "switched_shunt") {
      const posSuffix = posTag ? ` / ${posTag}` : "";
      const vswhi = paramNum("vswhi", 1.02);
      const vswlo = paramNum("vswlo", 0.98);
      const binit = paramNum("binit", 25.0);
      const stat = Math.round(paramNum("stat", 1));
      const record = `${targetBus}, 1, 1, ${stat}, ${vswhi.toFixed(4)}, ${vswlo.toFixed(4)}, 0, 100.0, '', 0.000, 1, ${binit.toFixed(3)}${posSuffix}`;
      return insertRawRecordInSection(
        workingText,
        "SWITCHED SHUNT",
        /BEGIN SWITCHED SHUNT/i,
        /END OF SWITCHED SHUNT/i,
        record,
        false,
        16,
      );
    }
    const existingIds = new Set(psseCase.fixedShunts.filter((s) => s.i === targetBus).map((s) => s.id.trim()));
    let ckt = 1;
    while (existingIds.has(String(ckt))) ckt++;
    const isPrimitiveFixedShunt = lower === "psse:fixed_shunt" || lower === "fixed_shunt" || lower === "fixedshunt";
    const modelTag = cleanClass.replace(/^psse:/i, "");
    const commentParts: string[] = [];
    if (posTag) commentParts.push(posTag);
    if (!isPrimitiveFixedShunt && modelTag) commentParts.push(`/* ${modelTag} */`);
    const trailingComment = commentParts.length > 0 ? ` / ${commentParts.join(" ")}` : "";
    const gl = paramNum("gl", 0.0);
    const bl = paramNum("bl", 25.0);
    const st = Math.round(paramNum("status", 1));
    const record = `${targetBus}, '${String(ckt).padEnd(2)}', ${st}, ${gl.toFixed(3)}, ${bl.toFixed(3)}${trailingComment}`;
    return insertRawRecordInSection(
      workingText,
      "FIXED SHUNT",
      /BEGIN FIXED SHUNT/i,
      /END OF FIXED SHUNT/i,
      record,
      false,
      2,
    );
  }

  if (normKind === "branch") {
    while (existingBusIds.length < 2) {
      ensureBus(existingBusIds.length === 0 ? 3 : 1, rx + (existingBusIds.length === 0 ? -100 : 100), ry);
    }
    const near = findNearestBusesInCase(psseCase, existingBusIds, effectiveBusPositions, rx, ry, hasPos, 2);
    const busA = near[0] ?? 1;
    const busB = near[1] ?? busA + 1;
    const existingCkts = new Set(
      psseCase.branches.filter((b) => b.i === busA && Math.abs(b.j) === busB).map((b) => b.ckt.trim()),
    );
    let ckt = 1;
    while (existingCkts.has(String(ckt))) ckt++;
    const r = paramNum("r", 0.01);
    const xVal = paramNum("x", 0.05);
    const bVal = paramNum("b", 0.02);
    const rateA = paramNum("rateA", 100.0);
    const st = Math.round(paramNum("st", 1));
    const record = `${busA}, ${busB}, '${String(ckt).padEnd(2)}', ${r.toFixed(5)}, ${xVal.toFixed(5)}, ${bVal.toFixed(5)}, ${rateA.toFixed(2)}, 120.00, 140.00, 0.00000, 0.00000, 0.00000, 0.00000, ${st}, 1, 0.00`;
    return insertRawRecordInSection(
      workingText,
      "BRANCH",
      /BEGIN (?:NON-TRANSFORMER )?BRANCH/i,
      /END OF (?:NON-TRANSFORMER )?BRANCH/i,
      record,
      false,
      4,
    );
  }

  if (normKind === "xfmr_2w" || normKind === "xfmr_3w") {
    const needed = normKind === "xfmr_3w" ? 3 : 2;
    while (existingBusIds.length < needed) {
      const offset = existingBusIds.length === 0 ? -100 : existingBusIds.length === 1 ? 100 : 0;
      const offsetY = existingBusIds.length === 2 ? 120 : 0;
      ensureBus(existingBusIds.length === 0 ? 3 : 1, rx + offset, ry + offsetY);
    }
    const near = findNearestBusesInCase(psseCase, existingBusIds, effectiveBusPositions, rx, ry, hasPos, needed);
    const busA = near[0] ?? 1;
    const busB = near[1] ?? busA + 1;
    const busK = needed === 3 ? (near[2] ?? busB + 1) : 0;
    const r12 = paramNum("r12", 0.002);
    const x12 = paramNum("x12", 0.08);
    const sbase12 = paramNum("sbase12", 100.0);
    const line2 =
      busK !== 0
        ? `${r12.toFixed(5)}, ${x12.toFixed(5)}, ${sbase12.toFixed(2)}, ${paramNum("r23", 0.002).toFixed(5)}, ${paramNum("x23", 0.08).toFixed(5)}, ${paramNum("sbase23", 100.0).toFixed(2)}, ${paramNum("r31", 0.002).toFixed(5)}, ${paramNum("x31", 0.08).toFixed(5)}, ${paramNum("sbase31", 100.0).toFixed(2)}`
        : `${r12.toFixed(5)}, ${x12.toFixed(5)}, ${sbase12.toFixed(2)}`;
    const recordLines = [
      `${busA}, ${busB}, ${busK}, '1 ', 1, 1, 1, 0.00000, 0.00000, 2, 'XFMR_${busA}_${busB}', 1`,
      line2,
      `1.00000, 0.000, 0.000, 100.00, 120.00, 140.00, 0, 0, 1.10000, 0.90000, 1.10000, 0.90000, 33, 0, 0.00000, 0.00000`,
      `1.00000, 0.000`,
    ];
    if (busK !== 0) {
      recordLines.push(`1.00000, 0.000`);
    }
    return insertRawRecordInSection(
      workingText,
      "TRANSFORMER",
      /BEGIN TRANSFORMER/i,
      /END OF TRANSFORMER/i,
      recordLines.join("\n"),
      false,
      5,
    );
  }

  if (normKind === "hvdc" || normKind === "vscdc") {
    while (existingBusIds.length < 2) {
      ensureBus(existingBusIds.length === 0 ? 3 : 1, rx + (existingBusIds.length === 0 ? -120 : 120), ry);
    }
    const near = findNearestBusesInCase(psseCase, existingBusIds, effectiveBusPositions, rx, ry, hasPos, 2);
    const busA = near[0] ?? 1;
    const busB = near[1] ?? busA + 1;
    if (normKind === "hvdc") {
      const name = `DC${psseCase.twoTerminalDc.length + 1}`;
      const setvl = paramNum("setvl", 100.0);
      const vschd = paramNum("vschd", 500.0);
      const record = [
        `'${name}', 1, 2.5000, ${setvl.toFixed(2)}, ${vschd.toFixed(2)}, 0.00, 0.00, 0.0000, 0, 0.0, 20.0, 1.0`,
        `${busA}, 1, 15.0, 25.0, 100.0, 50.0, 0.50, 0.0100, 0.1000, 1.000, 1.10, 0.90, 0.001, 0.000, 0`,
        `${busB}, 1, 18.0, 28.0, 100.0, 50.0, 0.50, 0.0100, 0.1000, 1.000, 1.10, 0.90, 0.001, 0.000, 0`,
      ].join("\n");
      return insertRawRecordInSection(
        workingText,
        "TWO-TERMINAL DC",
        /BEGIN TWO-TERMINAL DC/i,
        /END OF TWO-TERMINAL DC/i,
        record,
        false,
        7,
      );
    }
    const vscName = `VSC${psseCase.vscDc.length + 1}`;
    const record = [
      `'${vscName}', 1, 2.5000, 1, 1.0000`,
      `${busA}, 1, 100.0, 1.0000, 100.0, 100.0, 50.0, -50.0, 1, 0.0, 1.0`,
      `${busB}, 1, -100.0, 1.0000, 100.0, 100.0, 50.0, -50.0, 1, 0.0, 1.0`,
    ].join("\n");
    return insertRawRecordInSection(workingText, "VSC DC", /BEGIN VSC DC/i, /END OF VSC DC/i, record, false, 8);
  }

  // Default for `psse:generator` or any PSSEDynamics.* model: attach to nearest bus (or create Slack bus on blank file)
  const targetBus =
    existingBusIds.length > 0
      ? findNearestBusInCase(
          psseCase,
          existingBusIds,
          effectiveBusPositions,
          rx,
          ry,
          hasPos,
          hasPos
            ? undefined
            : (id) => {
                const ide = psseCase.buses.get(id)?.ide;
                return ide === 2 || ide === 3;
              },
        )
      : ensureBus(3, rx, ry + 82);
  const existingIds = new Set(psseCase.generators.filter((g) => g.i === targetBus).map((g) => g.id.trim()));
  let ckt = 1;
  while (existingIds.has(String(ckt))) ckt++;
  const isPrimitiveGenerator = lower === "psse:generator" || lower === "generator";
  const modelTag = cleanClass.replace(/^psse:/i, "");
  const commentParts: string[] = [];
  if (posTag) commentParts.push(posTag);
  if (!isPrimitiveGenerator && modelTag) commentParts.push(`/* ${modelTag} */`);
  const trailingComment = commentParts.length > 0 ? ` / ${commentParts.join(" ")}` : "";
  const pg = paramNum("pg", 100.0);
  const qg = paramNum("qg", 0.0);
  const qt = paramNum("qt", 50.0);
  const qb = paramNum("qb", -50.0);
  const vs = paramNum("vs", 1.0);
  const mbase = paramNum("mbase", 100.0);
  const stat = Math.round(paramNum("stat", 1));
  const record = `${targetBus}, '${String(ckt).padEnd(2)}', ${pg.toFixed(3)}, ${qg.toFixed(3)}, ${qt.toFixed(3)}, ${qb.toFixed(3)}, ${vs.toFixed(4)}, 0, ${mbase.toFixed(2)}, 0.00000, 0.20000, 0.00000, 0.00000, 1.0000, ${stat}, 100.0, 200.000, 0.000${trailingComment}`;
  return insertRawRecordInSection(workingText, "GENERATOR", /BEGIN GENERATOR/i, /END OF GENERATOR/i, record, false, 3);
}

/**
 * Deletes one or more PSS/E diagram components (buses, loads, generators, shunts, branches, transformers, or DYR records)
 * from a `.raw` or `.dyr` document and returns the updated source text.
 */
export function deletePsseDiagramComponents(sourceText: string, cellIds: string[]): string {
  if (cellIds.length === 0) return sourceText;

  if (isLikelyDyrContent(sourceText)) {
    const dyr = parseDyr(sourceText);
    const spanMap = new Map<string, { startOffset: number; endOffset: number }>();
    const addDyrSpan = (span?: SourceSpan) => {
      if (span && span.startOffset !== undefined && span.endOffset !== undefined) {
        spanMap.set(`${span.startOffset}:${span.endOffset}`, {
          startOffset: span.startOffset,
          endOffset: span.endOffset,
        });
      }
    };
    for (const rawId of cellIds) {
      let cellId = rawId;
      if (cellId.startsWith("wire_") && cellId.includes("_to_bus_")) {
        cellId = cellId.slice(5, cellId.indexOf("_to_bus_"));
      }
      if (cellId.startsWith("bus_")) {
        const busNum = Number.parseInt(cellId.slice(4), 10);
        for (const rec of dyr.records) {
          if (rec.ibus === busNum) addDyrSpan(rec.span);
        }
        continue;
      }
      if (!cellId.startsWith("dyr_") && !cellId.startsWith("gen_")) continue;
      const parts = cellId.split("_");
      const busNum = Number.parseInt(parts[1] ?? "0", 10);
      let id = parts[2];
      let model = parts.slice(3).join("_");
      if (cellId.startsWith("gen_") && parts.length >= 4) {
        model = parts[2] ?? "";
        id = parts.slice(3).join("_");
      } else if (cellId.startsWith("gen_") && parts.length === 3) {
        id = parts[2];
        model = "";
      }
      for (const rec of dyr.records) {
        if (rec.ibus === busNum && (!id || (rec.id.trim() || "1") === id) && (!model || rec.model.trim() === model)) {
          addDyrSpan(rec.span);
        }
      }
    }
    if (spanMap.size === 0) return sourceText;
    const spansToDelete = [...spanMap.values()].sort((a, b) => b.startOffset - a.startOffset);
    let out = sourceText;
    for (const sp of spansToDelete) {
      let end = sp.endOffset;
      if (out[end] === "\r") end++;
      if (out[end] === "\n") end++;
      out = out.slice(0, sp.startOffset) + out.slice(end);
    }
    return out;
  }

  const psseCase = parseRaw(sourceText);
  const spanMap = new Map<string, { startOffset: number; endOffset: number }>();
  const addSpan = (span?: SourceSpan) => {
    if (span && span.startOffset !== undefined && span.endOffset !== undefined) {
      spanMap.set(`${span.startOffset}:${span.endOffset}`, {
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
    }
  };

  // Reuse shared span resolver for buses, loads, gens, shunts, branches, transformers, HVDC, VSC-DC
  const normalizedIds = cellIds.map(normalizeWireOrComponentCellId);
  for (const cellId of normalizedIds) {
    for (const sp of findSpansForPsseCellId(psseCase, cellId)) {
      addSpan(sp);
    }
  }

  if (spanMap.size === 0) return sourceText;
  const sorted = [...spanMap.values()].sort((a, b) => b.startOffset - a.startOffset);
  let out = sourceText;
  for (const sp of sorted) {
    let end = sp.endOffset;
    if (out[end] === "\r") end++;
    if (out[end] === "\n") end++;
    out = out.slice(0, sp.startOffset) + out.slice(end);
  }

  // Strip stale `@! @edge <key> vertices=...` annotations referencing deleted cells/edges
  const deletedKeys = new Set<string>([...cellIds, ...normalizedIds]);
  if (out.includes("@edge")) {
    out = out
      .split("\n")
      .filter((line) => {
        const m = /^@!\s*@edge\s+(\S+)\s+vertices=/i.exec(line.trim());
        if (!m) return true;
        const key = m[1]!;
        if (deletedKeys.has(key)) return false;
        const parts = key.split("__");
        if (parts.length === 2 && (deletedKeys.has(parts[0]!) || deletedKeys.has(parts[1]!))) return false;
        return true;
      })
      .join("\n");
  }
  return out;
}

/**
 * Adds an AC branch connecting two buses in a PSS/E `.raw` document.
 */
export function connectPsseDiagramBuses(sourceText: string, sourceCellId: string, targetCellId: string): string {
  const srcBase = sourceCellId.split(".")[0] ?? sourceCellId;
  const tgtBase = targetCellId.split(".")[0] ?? targetCellId;
  const iBus = srcBase.startsWith("bus_") ? Number.parseInt(srcBase.slice(4), 10) : NaN;
  const jBus = tgtBase.startsWith("bus_") ? Number.parseInt(tgtBase.slice(4), 10) : NaN;
  if (!Number.isFinite(iBus) || !Number.isFinite(jBus) || iBus === jBus) return sourceText;

  const psseCase = parseRaw(sourceText);
  const existingCkts = new Set(
    psseCase.branches
      .filter((b) => (b.i === iBus && Math.abs(b.j) === jBus) || (b.i === jBus && Math.abs(b.j) === iBus))
      .map((b) => b.ckt.trim()),
  );
  let ckt = 1;
  while (existingCkts.has(String(ckt))) ckt++;
  const record = `${iBus}, ${jBus}, '${String(ckt).padEnd(2)}', 0.01000, 0.05000, 0.02000, 100.00, 120.00, 140.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00`;
  return insertRawRecordInSection(
    sourceText,
    "BRANCH",
    /BEGIN (?:NON-TRANSFORMER )?BRANCH/i,
    /END OF (?:NON-TRANSFORMER )?BRANCH/i,
    record,
    false,
    4,
  );
}

/**
 * Removes AC branches/transformers (or a specific edge/equipment lead) in a PSS/E `.raw` document.
 */
export function disconnectPsseDiagramBuses(
  sourceText: string,
  sourceCellId: string,
  targetCellId: string,
  edgeId?: string,
): string {
  const directEdgeId =
    edgeId && isPsseEdgeCellId(edgeId)
      ? edgeId
      : isPsseEdgeCellId(sourceCellId)
        ? sourceCellId
        : isPsseEdgeCellId(targetCellId)
          ? targetCellId
          : undefined;
  if (directEdgeId) {
    return deletePsseDiagramComponents(sourceText, [directEdgeId]);
  }

  const srcBase = sourceCellId.split(".")[0] ?? sourceCellId;
  const tgtBase = targetCellId.split(".")[0] ?? targetCellId;
  if (isPsseAttachedEquipmentId(srcBase) && tgtBase.startsWith("bus_")) {
    return deletePsseDiagramComponents(sourceText, [srcBase]);
  }
  if (isPsseAttachedEquipmentId(tgtBase) && srcBase.startsWith("bus_")) {
    return deletePsseDiagramComponents(sourceText, [tgtBase]);
  }

  const iBus = srcBase.startsWith("bus_") ? Number.parseInt(srcBase.slice(4), 10) : NaN;
  const jBus = tgtBase.startsWith("bus_") ? Number.parseInt(tgtBase.slice(4), 10) : NaN;
  if (!Number.isFinite(iBus) || !Number.isFinite(jBus)) return sourceText;

  const psseCase = parseRaw(sourceText);
  const toDelete: string[] = [];
  for (const b of psseCase.branches) {
    if ((b.i === iBus && Math.abs(b.j) === jBus) || (b.i === jBus && Math.abs(b.j) === iBus)) {
      toDelete.push(`branch_${b.i}_${Math.abs(b.j)}_${b.ckt.trim() || "1"}`);
    }
  }
  for (const t of psseCase.transformers) {
    if ((t.i === iBus && t.j === jBus) || (t.i === jBus && t.j === iBus)) {
      toDelete.push(`xfmr_${t.i}_${t.j}_${t.ckt.trim() || "1"}`);
    }
  }
  return toDelete.length > 0 ? deletePsseDiagramComponents(sourceText, toDelete) : sourceText;
}
