// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — UnifiedWorkspace File Indexer.
 */

import type { DslIndexFileContext } from "@modelscript/dsl";
import { parseKiCadDocument } from "./parser/kicad-parser.js";
import { extractSchematicNetlist } from "./schematic-netlist.js";
import type { KiCadSymbolInstance } from "./types.js";

function deriveNameFromUri(uri: string): string {
  const filename = uri.split("/").pop() ?? "board.kicad_pcb";
  return filename.replace(/\.(kicad_pcb|kicad_sch|kicad_sym|kicad_mod)$/i, "");
}

function normalizeSafetyLevel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const up = trimmed.toUpperCase();
  const asilMatch = /^ASIL[-_\s]*([ABCD])$/.exec(up);
  if (asilMatch) return `ASIL-${asilMatch[1]}`;
  if (up === "QM") return "QM";
  const dalMatch = /^DAL[-_\s]*([ABCD])$/.exec(up);
  if (dalMatch) return `DAL-${dalMatch[1]}`;
  const silMatch = /^SIL[-_\s]*([1-4])$/.exec(up);
  if (silMatch) return `SIL-${silMatch[1]}`;
  return trimmed;
}

function readSymbolSafetyLevel(sym: KiCadSymbolInstance): string | undefined {
  const props = sym.properties;
  if (!props) return undefined;
  const direct = props["ASIL"] ?? props["asil"] ?? props["SafetyLevel"] ?? props["safetyLevel"];
  if (direct !== undefined) return normalizeSafetyLevel(direct);
  for (const [k, v] of Object.entries(props)) {
    const lk = k.toLowerCase();
    if (lk === "asil" || lk === "safetylevel" || lk === "safety_level") {
      return normalizeSafetyLevel(v);
    }
  }
  return undefined;
}

function parseFuseRatingA(value: string): number | undefined {
  const withUnit = /([0-9]+(?:\.[0-9]+)?)\s*(mA|kA|A)\b/i.exec(value);
  const plain = !withUnit ? /^\s*([0-9]+(?:\.[0-9]+)?)\s*$/.exec(value) : null;
  const m = withUnit ?? plain;
  if (!m) return undefined;
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num)) return undefined;
  const unit = (m[2] ?? "A").toLowerCase();
  if (unit === "ma") return num / 1000;
  if (unit === "ka") return num * 1000;
  return num;
}

export function canIndexKiCadFile(uri: string, text = ""): boolean {
  if (/\.(kicad_pcb|kicad_sch|kicad_sym|kicad_mod)$/i.test(uri)) return true;
  return /^\s*\(\s*(?:kicad_pcb|kicad_sch|kicad_symbol_lib|footprint)\b/.test(text);
}

export function indexKiCadFile(ctx: DslIndexFileContext): void {
  const doc = parseKiCadDocument(ctx.text);
  ctx.setParsedModel(doc);
  const title = deriveNameFromUri(ctx.uri);

  if (doc.kind === "kicad_pcb") {
    const rootId = ctx.addSymbol(
      title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        language: "kicad",
        documentKind: "kicad_pcb",
        footprintCount: doc.footprints.length,
        netCount: doc.nets.length,
        segmentCount: doc.segments.length,
      },
      { ruleName: "kicad_pcb", namePath: title },
    );

    for (const fp of doc.footprints) {
      const name = fp.refDes || fp.libId;
      ctx.addSymbol(
        name,
        "Component",
        rootId,
        fp.span?.startOffset ?? 0,
        fp.span?.endOffset ?? 0,
        { language: "kicad", libId: fp.libId, value: fp.value, layer: fp.layer, padCount: fp.pads.length },
        { ruleName: "kicad_footprint", namePath: `${title}.${name}` },
      );
    }

    for (const net of doc.nets) {
      if (!net.name) continue;
      ctx.addSymbol(
        net.name,
        "Variable",
        rootId,
        net.span?.startOffset ?? 0,
        net.span?.endOffset ?? 0,
        { language: "kicad", netId: net.id },
        { ruleName: "kicad_net", namePath: `${title}.net.${net.name}` },
      );
    }
    return;
  }

  if (doc.kind === "kicad_sch") {
    const rootId = ctx.addSymbol(
      title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        language: "kicad",
        documentKind: "kicad_sch",
        symbolCount: doc.symbols.length,
        wireCount: doc.wires.length,
      },
      { ruleName: "kicad_sch", namePath: title },
    );

    const netlistResult = extractSchematicNetlist(doc);
    const emittedPins = new Set<string>();

    for (const sym of doc.symbols) {
      if (
        sym.refDes.startsWith("#PWR") ||
        sym.refDes.startsWith("#FLG") ||
        (!sym.refDes && doc.libSymbols[sym.libId]?.isPower)
      ) {
        continue;
      }

      const name = sym.refDes || sym.libId;
      const safetyLevel = readSymbolSafetyLevel(sym);
      const pinPrefix = `${name}.`;
      const resolvedPins: Array<[string, string]> = [];
      const symNetSet = new Set<string>();

      for (const [pinKey, netName] of netlistResult.pinNetMap) {
        if (pinKey.startsWith(pinPrefix)) {
          const pinNo = pinKey.slice(pinPrefix.length);
          resolvedPins.push([pinNo, netName]);
          if (netName) symNetSet.add(netName);
        }
      }

      const symNets = Array.from(symNetSet);
      const isFuse = /^F\d+/i.test(sym.refDes) || /fuse/i.test(sym.libId);
      const ratingA = isFuse ? parseFuseRatingA(sym.value) : undefined;

      const symSymbolId = ctx.addSymbol(
        name,
        "Component",
        rootId,
        sym.span?.startOffset ?? 0,
        sym.span?.endOffset ?? 0,
        {
          language: "kicad",
          libId: sym.libId,
          value: sym.value,
          footprint: sym.footprint,
          nets: symNets,
          ...(safetyLevel ? { safetyLevel } : {}),
          ...(ratingA !== undefined ? { ratingA, role: "protection_limiter", sharedResources: [name] } : {}),
        },
        { ruleName: "kicad_symbol", namePath: `${title}.${name}` },
      );

      for (const [pinNo, netName] of resolvedPins) {
        const pinFullName = `${name}.${pinNo}`;
        if (emittedPins.has(pinFullName)) continue;
        emittedPins.add(pinFullName);
        ctx.addSymbol(
          pinFullName,
          "Pin",
          symSymbolId,
          sym.span?.startOffset ?? 0,
          sym.span?.endOffset ?? 0,
          {
            language: "kicad",
            connector: name,
            pin: pinNo,
            net: netName,
            isPort: true,
            role: "connector_pin",
            ...(safetyLevel ? { safetyLevel } : {}),
          },
          { ruleName: "Pin", namePath: `${title}.${name}.${pinNo}` },
        );
      }
    }

    for (const lbl of doc.labels) {
      if (lbl.kind !== "hierarchical_label" && lbl.kind !== "global_label") continue;
      if (!lbl.name) continue;
      ctx.addSymbol(
        lbl.name,
        "Port",
        rootId,
        0,
        0,
        {
          language: "kicad",
          labelKind: lbl.kind,
          net: lbl.name,
          nets: [lbl.name],
          isPort: true,
          role: "hierarchical_port",
          linkTargets: [lbl.name],
        },
        { ruleName: "HierarchicalLabel", namePath: `${title}.label.${lbl.name}` },
      );
    }
    return;
  }

  if (doc.kind === "kicad_symbol_lib") {
    const syms = Object.values(doc.symbols);
    const rootId = ctx.addSymbol(
      title,
      "Package",
      null,
      0,
      ctx.text.length,
      { language: "kicad", documentKind: "kicad_symbol_lib", symbolCount: syms.length },
      { ruleName: "kicad_symbol_lib", namePath: title },
    );
    for (const sym of syms) {
      ctx.addSymbol(
        sym.libId,
        "Component",
        rootId,
        0,
        0,
        { language: "kicad", pinCount: sym.pins.length, isPower: sym.isPower },
        { ruleName: "kicad_lib_symbol", namePath: `${title}.${sym.libId}` },
      );
    }
    return;
  }

  if (doc.kind === "footprint") {
    const fp = doc.footprint;
    const rootId = ctx.addSymbol(
      fp.libId || title,
      "Package",
      null,
      0,
      ctx.text.length,
      { language: "kicad", documentKind: "footprint", padCount: fp.pads.length },
      { ruleName: "kicad_footprint_doc", namePath: title },
    );
    for (const pad of fp.pads) {
      ctx.addSymbol(
        pad.number || "pad",
        "Variable",
        rootId,
        0,
        0,
        { language: "kicad", padType: pad.padType, shape: pad.shape },
        { ruleName: "kicad_pad", namePath: `${title}.${pad.number}` },
      );
    }
  }
}
