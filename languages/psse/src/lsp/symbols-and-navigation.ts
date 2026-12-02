// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Document symbols, Go-to-Definition, Find References, and TGG cross-language navigation for PSS/E LSP.
 */

import type { UnifiedWorkspace } from "@modelscript/runtime";
import { findCompanionPsseDyr, findCompanionPsseRaw } from "../builtins.js";
import { isLikelyDyrContent, parseDyr } from "../parser/dyr-parser.js";
import { parseSeq } from "../parser/seq-parser.js";
import type { PsseCase } from "../types.js";
import {
  findSeqRecordRange,
  fullCstDocRange,
  getCachedCstDoc,
  getCachedRawParse,
  getColumnIndexAtCursor,
  getSpaceSeparatedTokenIndexAtCursor,
  psseOffsetToPosition,
  resolveTargetBusAtPosition,
  spanToRange,
} from "./cache-and-utils.js";
import {
  DEFAULT_RANGE,
  LspSymbolKind,
  type LspDocumentSymbol,
  type LspLocation,
  type LspPosition,
  type LspRange,
} from "./types.js";

/**
 * Extracts document symbols for buses, loads, generators, branches, transformers, or `.dyr` dynamic models.
 */
export function getPsseDocumentSymbols(content: string, uri: string = "model.raw"): LspDocumentSymbol[] {
  try {
    const cstDoc = getCachedCstDoc(content, uri);
    const docRange = fullCstDocRange(cstDoc);

    if (uri.toLowerCase().endsWith(".seq")) {
      const seq = parseSeq(content, cstDoc);
      const children: LspDocumentSymbol[] = [];

      for (const g of seq.generators) {
        const r = g.span ? spanToRange(g.span, cstDoc) : findSeqRecordRange(cstDoc, content, g.i);
        children.push({
          name: `Seq Machine Bus ${g.i} [${g.id.trim() || "1"}]`,
          detail: `X1: ${g.zxpos.toFixed(4)} | X2: ${g.zxneg.toFixed(4)} | X0: ${g.zx0.toFixed(4)} p.u.`,
          kind: LspSymbolKind.Class,
          range: r,
          selectionRange: r,
        });
      }

      for (const br of seq.branches) {
        const r = br.span ? spanToRange(br.span, cstDoc) : findSeqRecordRange(cstDoc, content, br.i);
        children.push({
          name: `Seq Branch ${br.i} -> ${br.j} [${br.ckt.trim() || "1"}]`,
          detail: `R0: ${br.r0.toFixed(4)} | X0: ${br.x0.toFixed(4)} | B0: ${br.b0.toFixed(4)} p.u.`,
          kind: LspSymbolKind.Property,
          range: r,
          selectionRange: r,
        });
      }

      for (const xf of seq.transformers) {
        const r = xf.span ? spanToRange(xf.span, cstDoc) : findSeqRecordRange(cstDoc, content, xf.i);
        children.push({
          name: `Seq Xfmr ${xf.i} -> ${xf.j} [${xf.ckt.trim() || "1"}]`,
          detail: `CC: ${xf.cc} | R01: ${xf.r01.toFixed(4)} | X01: ${xf.x01.toFixed(4)} p.u.`,
          kind: LspSymbolKind.Constructor,
          range: r,
          selectionRange: r,
        });
      }

      return [
        {
          name: "PSS/E Sequence Data",
          detail: `Machines: ${seq.generators.length} | Branches: ${seq.branches.length} | Xfmrs: ${seq.transformers.length}`,
          kind: LspSymbolKind.Package,
          range: docRange,
          selectionRange: children[0]?.selectionRange ?? DEFAULT_RANGE,
          children: children.length > 0 ? children : undefined,
        },
      ];
    }

    if (uri.toLowerCase().endsWith(".dyr") || isLikelyDyrContent(content)) {
      const dyr = parseDyr(content);
      const children: LspDocumentSymbol[] = dyr.records.map((rec) => {
        const r = spanToRange(rec.span, cstDoc);
        const paramSummary = Object.entries(rec.namedParams)
          .slice(0, 4)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
        return {
          name: `${rec.model} @ Bus ${rec.ibus} [${rec.id}]`,
          detail: `${rec.category.toUpperCase()} | ${paramSummary || `${rec.con.length} CONs`}`,
          kind:
            rec.category === "generator"
              ? LspSymbolKind.Class
              : rec.category === "exciter"
                ? LspSymbolKind.Interface
                : LspSymbolKind.Function,
          range: r,
          selectionRange: r,
        };
      });
      return [
        {
          name: `PSS/E Dynamic Data (${dyr.records.length} models)`,
          detail: `Gens: ${dyr.generatorsByBusId.size} | Exciters: ${dyr.excitersByBusId.size} | Govs: ${dyr.governorsByBusId.size}`,
          kind: LspSymbolKind.Package,
          range: docRange,
          selectionRange: children[0]?.selectionRange ?? DEFAULT_RANGE,
          children,
        },
      ];
    }

    const { psseCase } = getCachedRawParse(content, uri);
    const children: LspDocumentSymbol[] = [];

    // Buses
    for (const [busNum, bus] of psseCase.buses) {
      const r = spanToRange(bus.span, cstDoc);
      children.push({
        name: `Bus ${busNum} (${bus.name})`,
        detail: `Type: ${bus.ide === 3 ? "Slack" : bus.ide === 2 ? "PV" : "PQ"} | Base: ${bus.baseKv} kV | V: ${bus.vm.toFixed(3)} p.u.`,
        kind: LspSymbolKind.Interface,
        range: r,
        selectionRange: r,
      });
    }

    // Loads
    for (const load of psseCase.loads) {
      const r = spanToRange(load.span, cstDoc);
      children.push({
        name: `Load Bus ${load.i} [${load.id.trim()}]`,
        detail: `P: ${load.pl.toFixed(1)} MW | Q: ${load.ql.toFixed(1)} Mvar`,
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      });
    }

    // Generators
    for (const gen of psseCase.generators) {
      const r = spanToRange(gen.span, cstDoc);
      children.push({
        name: `Gen Bus ${gen.i} [${gen.id.trim()}]`,
        detail: `Pg: ${gen.pg.toFixed(1)} MW | Qg: ${gen.qg.toFixed(1)} Mvar | Vset: ${gen.vs.toFixed(3)} p.u.`,
        kind: LspSymbolKind.Class,
        range: r,
        selectionRange: r,
      });
    }

    // Branches / Lines
    for (const br of psseCase.branches) {
      const r = spanToRange(br.span, cstDoc);
      children.push({
        name: `Line ${br.i} -> ${br.j} [${br.ckt.trim()}]`,
        detail: `R: ${br.r.toFixed(4)} | X: ${br.x.toFixed(4)} | RateA: ${br.rateA} MVA`,
        kind: LspSymbolKind.Property,
        range: r,
        selectionRange: r,
      });
    }

    // Transformers
    for (const xf of psseCase.transformers) {
      const r = spanToRange(xf.span, cstDoc, xf.k !== 0 ? 4 : 3);
      children.push({
        name: `Xfmr ${xf.i} -> ${xf.j}${xf.k !== 0 ? ` -> ${xf.k}` : ""} [${xf.ckt.trim()}]`,
        detail: `Ratio: ${xf.windv1.toFixed(3)} / ${xf.windv2.toFixed(3)} | Sbase: ${xf.sbase12} MVA`,
        kind: LspSymbolKind.Constructor,
        range: r,
        selectionRange: r,
      });
    }

    const headerRange = spanToRange(psseCase.header.span, cstDoc);

    return [
      {
        name: psseCase.title1 || `PSS/E Grid (Rev ${psseCase.header.rev})`,
        detail: `Base MVA: ${psseCase.header.sbase} | Buses: ${psseCase.buses.size} | Gens: ${psseCase.generators.length} | Lines: ${psseCase.branches.length}`,
        kind: LspSymbolKind.Package,
        range: docRange,
        selectionRange: headerRange,
        children: children.length > 0 ? children : undefined,
      },
    ];
  } catch {
    return [];
  }
}

function collectPsseCrossLanguagePeers(
  workspace: UnifiedWorkspace,
  uri: string,
  candidateNames: readonly string[],
): LspLocation[] {
  const uIdx = workspace.getIndex();
  workspace.syncTggCorrespondences(uIdx);
  const out: LspLocation[] = [];
  const seen = new Set<string>();
  const pushSym = (sym: {
    resourceId?: string | undefined;
    documentUri?: string | undefined;
    fieldRanges?: Record<string, { startOffset: number; endOffset: number }> | undefined;
    startOffset: number;
    endOffset: number;
  }) => {
    const symUri = sym.resourceId || sym.documentUri || "";
    if (!symUri) return;
    const docText = workspace.getDocument(symUri)?.text ?? "";
    const nameRange = sym.fieldRanges?.["name"];
    const startOff = nameRange?.startOffset ?? sym.startOffset ?? 0;
    const endOff = nameRange?.endOffset ?? sym.endOffset ?? startOff;
    const range: LspRange = {
      start: psseOffsetToPosition(docText, startOff),
      end: psseOffsetToPosition(docText, Math.max(startOff, endOff)),
    };
    const key = `${symUri}:${range.start.line}:${range.start.character}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ uri: symUri, range });
    }
  };

  const indexer = workspace.tggCorrespondenceIndexer;
  const candidateLowers = new Set(candidateNames.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const matchedSymIds = new Set<number>();
  for (const name of candidateNames) {
    if (!name) continue;
    for (const symId of uIdx.byName.get(name) ?? []) {
      matchedSymIds.add(symId);
    }
  }
  if (candidateLowers.size > 0) {
    for (const [symName, ids] of uIdx.byName.entries()) {
      if (candidateLowers.has(symName.toLowerCase())) {
        for (const symId of ids) {
          matchedSymIds.add(symId);
        }
      }
    }
  }

  for (const symId of matchedSymIds) {
    const sym = uIdx.symbols.get(symId);
    if (!sym) continue;
    if ((sym.resourceId || sym.documentUri || "") === uri) {
      for (const slot of indexer.getSlotsForSymbol(symId)) {
        const rec = indexer.hypergraph.getRecord(slot);
        if (!rec || rec.isRemoved) continue;
        for (const memberId of Object.values(rec.domainNodes)) {
          if (typeof memberId === "number" && memberId !== symId) {
            const peer = uIdx.symbols.get(memberId);
            if (peer) pushSym(peer);
          }
        }
      }
    } else if (sym.language !== "psse" && workspace.tggProjectionTable.canResolveAs("psse", sym)) {
      pushSym(sym);
    }
  }

  return out;
}

/**
 * Resolves Go-to-Definition for bus references in Loads, Shunts, Generators, Branches, Transformers,
 * cross-file jumps between `.raw` and companion `.dyr` files, and TGG cross-language counterparts.
 */
export function getPsseDefinition(
  content: string,
  position: LspPosition,
  uri: string = "model.raw",
  workspace?: UnifiedWorkspace,
): LspLocation | undefined {
  try {
    const cstDoc = getCachedCstDoc(content, uri);
    const targetLine1 = position.line + 1;

    if (workspace && !workspace.getNativeFileIndex(uri)) {
      workspace.indexDocumentText(uri, content, "psse");
    }

    // Cross-file jump from .dyr record -> companion .raw Bus declaration or TGG counterpart (e.g. Modelica GENROU wrapper)
    if (uri.toLowerCase().endsWith(".dyr") || isLikelyDyrContent(content)) {
      const dyr = parseDyr(content);
      const rec = dyr.records.find((r) => r.span?.line === targetLine1);
      if (!rec) return undefined;
      const tokIdx = getSpaceSeparatedTokenIndexAtCursor(cstDoc.byRow.get(position.line), content, position.character);
      // Clicking on model name token (e.g. 'GENROU') jumps to TGG Modelica/SysML2/PSCAD model definition if present
      if (workspace && tokIdx === 1) {
        const modelPeers = collectPsseCrossLanguagePeers(workspace, uri, [
          rec.model,
          `${rec.model}_${rec.ibus}_${rec.id.trim() || "1"}`,
        ]);
        if (modelPeers.length > 0) return modelPeers[0];
      }
      const companion = workspace ? findCompanionPsseRaw(workspace, uri) : undefined;
      if (companion) {
        const bus = companion.psseCase.buses.get(rec.ibus);
        if (bus?.span) {
          const busLine = Math.max(0, bus.span.line - 1);
          const busStartCol = Math.max(0, (bus.span.column ?? 1) - 1);
          const busEndCol = busStartCol + String(rec.ibus).length;
          return {
            uri: companion.uri,
            range: {
              start: { line: busLine, character: busStartCol },
              end: { line: busLine, character: busEndCol },
            },
          };
        }
      }
      if (workspace) {
        const fallbackPeers = collectPsseCrossLanguagePeers(workspace, uri, [
          rec.model,
          `${rec.model}_${rec.ibus}_${rec.id.trim() || "1"}`,
        ]);
        if (fallbackPeers.length > 0) return fallbackPeers[0];
      }
      return undefined;
    }

    const { psseCase } = getCachedRawParse(content, uri);
    const colIdx = getColumnIndexAtCursor(cstDoc.byRow.get(position.line), content, position.character);

    // Header line jump to cross-language case wrapper (Modelica / SysML2) if aligned
    if (workspace && psseCase.header.span?.line === targetLine1) {
      const stem = (uri.split("/").pop() || "case").replace(/\.(raw|dyr|seq)$/i, "");
      const peers = collectPsseCrossLanguagePeers(workspace, uri, [stem, psseCase.title1?.trim() ?? ""]);
      if (peers.length > 0) return peers[0];
    }

    // Cross-file jump from .raw Generator ID (column 1) -> companion .dyr generator model
    if (colIdx === 1 && workspace) {
      const gen = psseCase.generators.find((g) => g.span?.line === targetLine1);
      if (gen) {
        const companionDyr = findCompanionPsseDyr(workspace, uri);
        const genIdClean = gen.id.trim() || "1";
        const dyrRec =
          companionDyr?.dyr.generatorsByBusId.get(`${gen.i}:${genIdClean}`) ??
          companionDyr?.dyr.generatorsByBusId.get(`${gen.i}_${genIdClean}`) ??
          companionDyr?.dyr.generatorsByBusId.get(String(gen.i));
        if (companionDyr && dyrRec?.span) {
          const lineIdx = Math.max(0, dyrRec.span.line - 1);
          const startCol = Math.max(0, dyrRec.span.column - 1);
          const spanLen = Math.max(1, dyrRec.span.endOffset - dyrRec.span.startOffset);
          return {
            uri: companionDyr.uri,
            range: {
              start: { line: lineIdx, character: startCol },
              end: { line: lineIdx, character: startCol + spanLen },
            },
          };
        }
      }
    }

    const busNum = resolveTargetBusAtPosition(psseCase, cstDoc, content, position);
    if (busNum === undefined) return undefined;
    const bus = psseCase.buses.get(busNum);
    if (!bus?.span) return undefined;
    if (workspace && bus.span.line === targetLine1) {
      const busPeers = collectPsseCrossLanguagePeers(workspace, uri, [bus.name.trim(), `Bus_${busNum}`]);
      if (busPeers.length > 0) return busPeers[0];
    }
    return {
      uri,
      range: spanToRange(bus.span, cstDoc),
    };
  } catch {
    return undefined;
  }
}

/**
 * Finds all references (Bus declaration + Loads, Shunts, Generators, Branches, Transformers, companion `.dyr` records,
 * and cross-language TGG counterparts) for a Bus or dynamic model.
 */
export function getPsseReferences(
  content: string,
  position: LspPosition,
  uri: string = "model.raw",
  workspace?: UnifiedWorkspace,
): LspLocation[] {
  try {
    const cstDoc = getCachedCstDoc(content, uri);
    const isDyr = uri.toLowerCase().endsWith(".dyr") || isLikelyDyrContent(content);

    if (workspace && !workspace.getNativeFileIndex(uri)) {
      workspace.indexDocumentText(uri, content, "psse");
    }

    let busNum: number | undefined;
    let rawCase: PsseCase | undefined;
    const rawUri = uri;

    if (isDyr) {
      const dyr = parseDyr(content);
      const targetLine1 = position.line + 1;
      const rec = dyr.records.find((r) => r.span?.line === targetLine1);
      if (!rec) return [];
      busNum = rec.ibus;
      const locations: LspLocation[] = [];
      for (const r of dyr.records) {
        if (r.ibus === busNum && r.span) {
          locations.push({ uri, range: spanToRange(r.span, cstDoc) });
        }
      }
      const companionRaw = workspace ? findCompanionPsseRaw(workspace, uri) : undefined;
      if (companionRaw) {
        const cBus = companionRaw.psseCase.buses.get(busNum);
        if (cBus?.span) {
          const lineIdx = Math.max(0, cBus.span.line - 1);
          const startCol = Math.max(0, cBus.span.column - 1);
          const spanLen = Math.max(1, cBus.span.endOffset - cBus.span.startOffset);
          locations.unshift({
            uri: companionRaw.uri,
            range: {
              start: { line: lineIdx, character: startCol },
              end: { line: lineIdx, character: startCol + spanLen },
            },
          });
        }
      }
      if (workspace) {
        locations.push(
          ...collectPsseCrossLanguagePeers(workspace, uri, [
            rec.model,
            `${rec.model}_${rec.ibus}_${rec.id.trim() || "1"}`,
          ]),
        );
      }
      return locations;
    }

    rawCase = getCachedRawParse(content, uri).psseCase;
    busNum = resolveTargetBusAtPosition(rawCase, cstDoc, content, position);
    if (busNum === undefined) return [];

    const locations: LspLocation[] = [];
    const bus = rawCase.buses.get(busNum);
    if (bus?.span) {
      locations.push({ uri: rawUri, range: spanToRange(bus.span, cstDoc) });
    }
    for (const load of rawCase.loads) {
      if (load.i === busNum && load.span) {
        locations.push({ uri: rawUri, range: spanToRange(load.span, cstDoc) });
      }
    }
    for (const shunt of rawCase.fixedShunts) {
      if (shunt.i === busNum && shunt.span) {
        locations.push({ uri: rawUri, range: spanToRange(shunt.span, cstDoc) });
      }
    }
    for (const gen of rawCase.generators) {
      if ((gen.i === busNum || gen.ireg === busNum) && gen.span) {
        locations.push({ uri: rawUri, range: spanToRange(gen.span, cstDoc) });
      }
    }
    for (const br of rawCase.branches) {
      if ((br.i === busNum || Math.abs(br.j) === busNum) && br.span) {
        locations.push({ uri: rawUri, range: spanToRange(br.span, cstDoc) });
      }
    }
    for (const xf of rawCase.transformers) {
      if ((xf.i === busNum || xf.j === busNum || xf.k === busNum) && xf.span) {
        locations.push({ uri: rawUri, range: spanToRange(xf.span, cstDoc, xf.k !== 0 ? 4 : 3) });
      }
    }
    for (const sw of rawCase.switchedShunts) {
      if (sw.i === busNum && sw.span) {
        locations.push({ uri: rawUri, range: spanToRange(sw.span, cstDoc) });
      }
    }

    // Include cross-file references in companion .dyr file when workspace is provided
    const companionDyr = workspace ? findCompanionPsseDyr(workspace, uri) : undefined;
    if (companionDyr) {
      for (const r of companionDyr.dyr.records) {
        if (r.ibus === busNum && r.span) {
          const lineIdx = Math.max(0, r.span.line - 1);
          const startCol = Math.max(0, r.span.column - 1);
          const spanLen = Math.max(1, r.span.endOffset - r.span.startOffset);
          locations.push({
            uri: companionDyr.uri,
            range: {
              start: { line: lineIdx, character: startCol },
              end: { line: lineIdx, character: startCol + spanLen },
            },
          });
        }
      }
    }

    if (workspace && bus) {
      locations.push(...collectPsseCrossLanguagePeers(workspace, uri, [bus.name.trim(), `Bus_${busNum}`]));
    }

    return locations;
  } catch {
    return [];
  }
}
