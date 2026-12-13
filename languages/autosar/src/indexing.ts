// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseArxml } from "./parser/index.js";
import type {
  AutosarModel,
  AutosarPackage,
  AutosarPdu,
  AutosarSignal,
  AutosarSwComponent,
  SourceRange,
} from "./types.js";

function computeLineOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function rangeToOffsets(
  range: SourceRange | undefined,
  lineOffsets: number[],
  textLen: number,
): { startOffset: number; endOffset: number } {
  if (!range) return { startOffset: 0, endOffset: 0 };
  const sLine = Math.max(1, Math.min(lineOffsets.length, range.startLine));
  const eLine = Math.max(1, Math.min(lineOffsets.length, range.endLine));
  const startOffset = Math.min(textLen, (lineOffsets[sLine - 1] ?? 0) + Math.max(0, range.startColumn - 1));
  const endOffset = Math.min(textLen, (lineOffsets[eLine - 1] ?? 0) + Math.max(0, range.endColumn - 1));
  return { startOffset, endOffset: Math.max(startOffset, endOffset) };
}

/**
 * Declarative per-file indexer for AUTOSAR Classic and Adaptive ARXML architectures.
 * Indexes packages, software component types, port prototypes, runnables, interfaces, signals, and PDUs.
 */
export function indexAutosarDocument(ctx: DslIndexFileContext): void {
  const lineOffsets = computeLineOffsets(ctx.text);
  const textLen = ctx.text.length;

  const record = (
    name: string,
    kind: string,
    parentId: number | null,
    namePath: string[],
    metadata: Record<string, unknown> = {},
    ruleName: string = kind,
    range?: SourceRange,
  ): number => {
    const { startOffset, endOffset } = rangeToOffsets(range, lineOffsets, textLen);
    return ctx.addSymbol(
      name,
      kind,
      parentId,
      startOffset,
      endOffset,
      {
        ...metadata,
        ...(range ? { line: range.startLine } : {}),
      },
      {
        ruleName,
        namePath: namePath.join("."),
      },
    );
  };

  try {
    const model = parseArxml(ctx.text);
    ctx.setParsedModel<AutosarModel>(model);

    const indexedComponents = new Set<AutosarSwComponent>();
    const indexedPdus = new Set<AutosarPdu>();
    const indexedSignals = new Set<AutosarSignal>();
    const indexedSignalNames = new Set<string>();

    const indexSwComponent = (swc: AutosarSwComponent, parentId: number | null, swcPath: string[]) => {
      indexedComponents.add(swc);
      const swcId = record(
        swc.shortName,
        "Class",
        parentId,
        swcPath,
        { swcKind: swc.kind, role: "swc" },
        "SwComponent",
        swc.range,
      );

      for (const [portName, port] of swc.ports) {
        record(
          portName,
          "Component",
          swcId,
          [...swcPath, portName],
          {
            direction: port.direction,
            interfaceRef: port.interfaceRef,
            linkTargets: [portName],
            isPort: true,
          },
          "PortPrototype",
          port.range,
        );
      }

      if (swc.internalBehavior?.runnables) {
        for (const runnable of swc.internalBehavior.runnables.values()) {
          record(
            runnable.shortName,
            "Function",
            swcId,
            [...swcPath, runnable.shortName],
            {
              ...(runnable.symbol ? { symbol: runnable.symbol } : {}),
              linkTargets: [runnable.symbol ?? runnable.shortName],
              role: "runnable",
            },
            "RunnableEntity",
            runnable.range,
          );
        }
      }
    };

    const pduMappingBySignal = new Map<string, AutosarSignal>();
    for (const pdu of model.pdus.values()) {
      for (const mappedSig of pdu.signals) {
        if (!pduMappingBySignal.has(mappedSig.shortName)) {
          pduMappingBySignal.set(mappedSig.shortName, mappedSig);
        }
      }
    }

    const indexSignal = (sig: AutosarSignal, parentId: number | null, pathPrefix: string[]) => {
      indexedSignals.add(sig);
      indexedSignalNames.add(sig.shortName);
      const pduMap = pduMappingBySignal.get(sig.shortName);
      const startBit = pduMap ? pduMap.startBit : sig.startBit > 0 ? sig.startBit : undefined;
      const bitLength = sig.length ?? pduMap?.length;
      const byteOrder = sig.byteOrder ?? pduMap?.byteOrder;
      record(
        sig.shortName,
        "Variable",
        parentId,
        [...pathPrefix, sig.shortName],
        {
          linkTargets: [sig.shortName],
          role: "signal",
          bitLength,
          ...(startBit !== undefined ? { startBit } : {}),
          ...(byteOrder ? { byteOrder } : {}),
          ...(sig.dataType ? { typeName: sig.dataType } : {}),
        },
        "ISignal",
        sig.range,
      );
    };

    const indexPdu = (pdu: AutosarPdu, parentId: number | null, pathPrefix: string[]) => {
      indexedPdus.add(pdu);
      const pduPath = [...pathPrefix, pdu.shortName];
      const pduId = record(
        pdu.shortName,
        "Interface",
        parentId,
        pduPath,
        {
          role: "pdu",
          byteLength: pdu.byteLength,
        },
        "ISignalIPdu",
        pdu.range,
      );
      for (const mappedSig of pdu.signals) {
        if (!model.signals?.has(mappedSig.shortName) && !indexedSignalNames.has(mappedSig.shortName)) {
          indexSignal(mappedSig, pduId, pduPath);
        }
      }
    };

    const indexPackage = (pkg: AutosarPackage, parentId: number | null, pathPrefix: string[]) => {
      const currentPath = [...pathPrefix, pkg.shortName];
      const pkgId = record(pkg.shortName, "Package", parentId, currentPath, {}, "Package", pkg.range);

      for (const [elName, el] of pkg.elements) {
        if ("kind" in el && typeof el.kind === "string" && el.kind.includes("SW-COMPONENT")) {
          const swc = el as AutosarSwComponent;
          indexSwComponent(swc, pkgId, [...currentPath, elName]);
        } else if ("byteLength" in el && "signals" in el) {
          indexPdu(el as AutosarPdu, pkgId, currentPath);
        } else if ("length" in el && "startBit" in el && !("frameId" in el)) {
          indexSignal(el as AutosarSignal, pkgId, currentPath);
        } else {
          record(elName, "Interface", pkgId, [...currentPath, elName], {}, "Interface", el.range);
        }
      }

      for (const sub of pkg.subPackages.values()) {
        indexPackage(sub, pkgId, currentPath);
      }
    };

    for (const pkg of model.packages.values()) {
      indexPackage(pkg, null, []);
    }

    for (const swc of model.components.values()) {
      if (!indexedComponents.has(swc)) {
        indexSwComponent(swc, null, [swc.shortName]);
      }
    }

    for (const sig of model.signals?.values() ?? []) {
      if (!indexedSignals.has(sig)) {
        indexSignal(sig, null, []);
      }
    }

    for (const pdu of model.pdus.values()) {
      if (!indexedPdus.has(pdu)) {
        indexPdu(pdu, null, []);
      }
    }
  } catch {
    // Return empty index on failure
  }
}

/**
 * Retrieves a parsed `AutosarModel` from `UnifiedWorkspace` for `uri`.
 */
export function getAutosarModel(workspace: UnifiedWorkspace, uri: string): AutosarModel | undefined {
  return workspace.getParsedModel<AutosarModel>(uri);
}
