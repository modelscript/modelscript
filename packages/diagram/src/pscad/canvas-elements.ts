// SPDX-License-Identifier: AGPL-3.0-or-later

import { busbarGlyph } from "../glyphs.js";
import type { X6Markup } from "../polyglot-diagram-builder.js";
import { wrapStickyText } from "./svg-markup-parser.js";
import type {
  BusRenderInfo,
  CategoryCardInfo,
  PortAnchor,
  PscadModuleLike,
  PscadProjectLike,
  ViewportPredicate,
  X6CellData,
  X6MarkupAttr,
} from "./types.js";

export function emitPscadBusNodes(
  mod: PscadModuleLike,
  isInViewport: ViewportPredicate,
  portAnchorMap: Map<string, PortAnchor>,
  cells: X6CellData[],
  busInfoMap?: Map<string, BusRenderInfo>,
): void {
  for (const bus of mod.buses) {
    const v0 = bus.vertices && bus.vertices.length >= 2 ? bus.vertices[0]! : undefined;
    const v1 = bus.vertices && bus.vertices.length >= 2 ? bus.vertices[bus.vertices.length - 1]! : undefined;
    const isVertical = Boolean(v0 && v1 && Math.abs(v1.y - v0.y) > Math.abs(v1.x - v0.x));
    const width = isVertical ? 14 : (bus.length ?? 80);
    const height = isVertical ? Math.max(20, Math.abs(v1!.y - v0!.y)) : 14;
    const busX = isVertical ? Math.min(v0!.x, v1!.x) - width / 2 : v0 && v1 ? Math.min(v0.x, v1.x) : bus.position.x;
    const busY = isVertical ? Math.min(v0!.y, v1!.y) : (v0 ? v0.y : bus.position.y) - height / 2;
    const anchorX = isVertical ? Math.round((v0!.x + v1!.x) / 2) : busX;
    const anchorY = isVertical ? busY : v0 ? v0.y : bus.position.y;
    if (!isInViewport(busX, busY, width, height)) continue;
    const vbase = bus.voltageBaseKv ?? 230;
    const color = vbase >= 200 ? "#dc2626" : vbase >= 69 ? "#d97706" : "#0284c7";
    const busInId = `${bus.id}_in`;
    const busOutId = `${bus.id}_out`;
    const busMidId = `${bus.id}_mid`;
    const busPortId = `${bus.id}_bus`;

    portAnchorMap.set(busInId, {
      cell: bus.id,
      port: busInId,
      world: { x: anchorX, y: anchorY },
    });
    portAnchorMap.set(busOutId, {
      cell: bus.id,
      port: busOutId,
      world: isVertical ? { x: anchorX, y: busY + height } : { x: busX + width, y: anchorY },
    });
    portAnchorMap.set(busMidId, {
      cell: bus.id,
      port: busMidId,
      world: isVertical
        ? { x: anchorX, y: busY + Math.round(height / 2) }
        : { x: busX + Math.round(width / 2), y: anchorY },
    });
    portAnchorMap.set(busPortId, {
      cell: bus.id,
      port: busInId,
      world: { x: anchorX, y: anchorY },
    });
    portAnchorMap.set(bus.id, {
      cell: bus.id,
      port: busInId,
      world: { x: anchorX, y: anchorY },
    });

    const busProps = {
      name: bus.name,
      className: "Bus",
      description: `${bus.name} (${vbase} kV)`,
      sourceRange: bus.sourceRange,
    };

    const busPortSig = {
      variables: [
        { name: "v", type: "Real", flowKind: "potential", direction: "inout" },
        { name: "i", type: "Real", flowKind: "flow", direction: "inout" },
      ],
    };

    const portItems: Record<string, unknown>[] = [
      {
        id: busInId,
        group: "busIn",
        domain: "power",
        connectorType: "PscadElectricalTerminal",
        portSignature: busPortSig,
      },
      {
        id: busOutId,
        group: "busOut",
        domain: "power",
        connectorType: "PscadElectricalTerminal",
        portSignature: busPortSig,
      },
      {
        id: busMidId,
        group: "busMid",
        domain: "power",
        connectorType: "PscadElectricalTerminal",
        portSignature: busPortSig,
      },
      {
        id: busPortId,
        group: "busIn",
        domain: "power",
        connectorType: "PscadElectricalTerminal",
        portSignature: busPortSig,
      },
    ];

    busInfoMap?.set(bus.id, {
      id: bus.id,
      isVertical,
      x: busX,
      y: busY,
      width,
      height,
      axisCoord: isVertical ? anchorX : anchorY,
      color,
      portItems,
      portSig: busPortSig,
    });

    cells.push({
      id: bus.id,
      shape: "rect",
      x: busX,
      y: busY,
      width,
      height,
      markup: busbarGlyph({ length: isVertical ? height : width, voltageBaseKv: vbase, label: bus.name }),
      attrs: {
        busbar: isVertical ? { fill: color, x: 4, y: 0, width: 6, height } : { fill: color, width },
        busLabel: {
          text: `${bus.name} (${vbase} kV)`,
          fill: color,
          fontSize: 9.5,
          fontWeight: "bold",
          fontFamily: "monospace",
          textAnchor: "middle",
          textVerticalAnchor: "bottom",
          refX: width / 2,
          refY: -10,
        },
        label: { text: "", fill: "none", fontSize: 0 },
      },
      ports: {
        groups: {
          busIn: {
            position: { name: "absolute", args: isVertical ? { x: width / 2, y: 0 } : { x: 0, y: height / 2 } },
            attrs: {
              circle: { r: 3.5, fill: color, stroke: "#0f172a", strokeWidth: 1, magnet: true },
            },
          },
          busOut: {
            position: {
              name: "absolute",
              args: isVertical ? { x: width / 2, y: height } : { x: width, y: height / 2 },
            },
            attrs: {
              circle: { r: 3.5, fill: color, stroke: "#0f172a", strokeWidth: 1, magnet: true },
            },
          },
          busMid: {
            position: {
              name: "absolute",
              args: isVertical
                ? { x: width / 2, y: Math.round(height / 2) }
                : { x: Math.round(width / 2), y: height / 2 },
            },
            attrs: {
              circle: { r: 3.5, fill: color, stroke: "#0f172a", strokeWidth: 1, magnet: true },
            },
          },
          exact: {
            position: { name: "absolute" },
            attrs: {
              circle: { r: 2.5, fill: color, stroke: "#0f172a", strokeWidth: 0.8, magnet: true },
            },
          },
        },
        items: portItems,
      },
      properties: busProps,
      data: {
        kind: "bus",
        name: bus.name,
        vbase,
        centerPosition: isVertical ? { x: anchorX, y: busY + height / 2 } : { x: bus.position.x, y: bus.position.y },
        ...(typeof bus.line === "number" ? { line: bus.line } : {}),
        properties: busProps,
      },
    });
  }
}

export function emitPscadCategoryCards(
  mod: PscadModuleLike,
  cells: X6CellData[],
): {
  categoryCards: CategoryCardInfo[];
  consumedStickyIds: Set<string>;
  consumedLineIds: Set<string>;
} {
  const consumedStickyIds = new Set<string>();
  const consumedLineIds = new Set<string>();
  const categoryCards: CategoryCardInfo[] = [];

  if (mod.stickies && mod.lines) {
    for (const s of mod.stickies) {
      const sx = s.position.x;
      const sy = s.position.y;
      const sw = s.width;
      const sh = s.height;

      const cardLines = mod.lines.filter((l) => {
        const lx1 = Math.min(l.x1, l.x2);
        const lx2 = Math.max(l.x1, l.x2);
        const ly1 = Math.min(l.y1, l.y2);
        const ly2 = Math.max(l.y1, l.y2);
        return lx1 >= sx - 2 && lx2 <= sx + sw + 2 && ly1 >= sy - 2 && ly2 <= sy + 380;
      });

      if (cardLines.length >= 3) {
        const ys = cardLines.flatMap((l) => [l.y1, l.y2]);
        const minY = Math.min(sy, ...ys);
        const maxY = Math.max(sy + sh, ...ys);
        const xs = cardLines.flatMap((l) => [l.x1, l.x2]);
        const minX = Math.min(sx, ...xs);
        const maxX = Math.max(sx + sw, ...xs);
        const cardWidth = maxX - minX;
        const cardHeight = maxY - minY;
        const headerH = sh > 0 ? sh : 54;
        const titleLines = s.text
          .split(/\r?\n/)
          .map((t) => t.trim())
          .filter(Boolean);
        const isMultiLine = titleLines.length > 1;

        categoryCards.push({
          id: `card_${s.id}`,
          minX,
          maxX,
          minY,
          maxY,
          width: cardWidth,
          height: cardHeight,
          title: s.text,
        });

        const cardMarkup: X6Markup[] = [
          { tagName: "rect", selector: "body" },
          { tagName: "rect", selector: "headerBg" },
          { tagName: "line", selector: "headerDivider" },
        ];
        const cardAttrs: Record<string, X6MarkupAttr> = {
          body: {
            fill: "var(--vscode-editor-background, #ffffff)",
            stroke: "var(--vscode-widget-border, #cbd5e1)",
            strokeWidth: 1.5,
            rx: 0,
            ry: 0,
          },
          headerBg: {
            x: 0,
            y: 0,
            width: cardWidth,
            height: headerH,
            fill: "var(--vscode-editorWidget-background, #e0e0e0)",
            rx: 0,
            ry: 0,
          },
          headerDivider: {
            x1: 0,
            y1: headerH,
            x2: cardWidth,
            y2: headerH,
            stroke: "var(--vscode-widget-border, #cbd5e1)",
            strokeWidth: 1.5,
          },
        };

        if (isMultiLine) {
          cardMarkup.push({ tagName: "text", selector: "headerTitle1" });
          cardMarkup.push({ tagName: "text", selector: "headerTitle2" });
          cardAttrs["headerTitle1"] = {
            text: titleLines[0],
            fill: "var(--vscode-editor-foreground, #0f172a)",
            fontSize: 10,
            fontWeight: "700",
            fontFamily: "system-ui, -apple-system, sans-serif",
            textAnchor: "middle",
            textVerticalAnchor: "middle",
            refX: 0.5,
            refY: 20,
          };
          cardAttrs["headerTitle2"] = {
            text: titleLines[1],
            fill: "var(--vscode-editor-foreground, #0f172a)",
            fontSize: 10,
            fontWeight: "700",
            fontFamily: "system-ui, -apple-system, sans-serif",
            textAnchor: "middle",
            textVerticalAnchor: "middle",
            refX: 0.5,
            refY: 36,
          };
        } else {
          cardMarkup.push({ tagName: "text", selector: "headerTitle" });
          cardAttrs["headerTitle"] = {
            text: s.text,
            fill: "var(--vscode-editor-foreground, #0f172a)",
            fontSize: 11,
            fontWeight: "700",
            fontFamily: "system-ui, -apple-system, sans-serif",
            textAnchor: "middle",
            textVerticalAnchor: "middle",
            refX: 0.5,
            refY: Math.round(headerH / 2),
          };
        }

        cells.push({
          id: `card_${s.id}`,
          shape: "rect",
          x: minX,
          y: minY,
          width: cardWidth,
          height: cardHeight,
          zIndex: -10,
          markup: cardMarkup,
          attrs: cardAttrs,
          data: {
            kind: "category-card",
            title: s.text,
          },
        });

        consumedStickyIds.add(s.id);
        for (const l of cardLines) {
          consumedLineIds.add(l.id);
        }
      }
    }
  }

  return { categoryCards, consumedStickyIds, consumedLineIds };
}

export function emitPscadWireEdges(opts: {
  mod: PscadModuleLike;
  hasViewport: boolean;
  isLibraryMode: boolean;
  isInViewport: ViewportPredicate;
  portAnchorMap: Map<string, PortAnchor>;
  busInfoMap?: Map<string, BusRenderInfo>;
  cells: X6CellData[];
}): void {
  const { mod, hasViewport, isLibraryMode, isInViewport, portAnchorMap, busInfoMap, cells } = opts;

  const signalPortIdSet = new Set<string>();
  for (const cmp of mod.components) {
    const d = cmp.definitionName.toLowerCase();
    const isControlBlock =
      d.includes("pi_ctlr") ||
      d.includes("realpole") ||
      d.includes("lag") ||
      d.includes("sum") ||
      d.includes("gain") ||
      d.includes("limit") ||
      d.includes("compar") ||
      d.includes("const") ||
      d.includes("pgb") ||
      d.includes("datalabel") ||
      d.includes("tfaultn") ||
      d.includes("tbreakn") ||
      d.includes("fault_sw") ||
      d.includes("slider") ||
      d.includes("switch") ||
      d.includes("sequencer") ||
      d.includes("logic") ||
      d.includes("csmf") ||
      d.includes("unity");
    for (const p of cmp.ports ?? []) {
      const pName = p.name.toLowerCase();
      if (
        isControlBlock ||
        p.kind === "signal" ||
        pName === "sig" ||
        pName === "signl" ||
        pName === "is" ||
        pName === "y"
      ) {
        signalPortIdSet.add(p.id);
      }
    }
  }

  const createBusTapAnchor = (bus: BusRenderInfo, pt: { x: number; y: number }): PortAnchor => {
    const offset = bus.isVertical
      ? Math.max(0, Math.min(bus.height, Math.round(pt.y - bus.y)))
      : Math.max(0, Math.min(bus.width, Math.round(pt.x - bus.x)));
    const tapPortId = `${bus.id}_tap_${offset}`;
    if (!bus.portItems.some((item) => item["id"] === tapPortId)) {
      bus.portItems.push({
        id: tapPortId,
        group: "exact",
        domain: "power",
        connectorType: "PscadElectricalTerminal",
        portSignature: bus.portSig,
        args: bus.isVertical
          ? { x: Math.round(bus.width / 2), y: offset }
          : { x: offset, y: Math.round(bus.height / 2) },
      });
    }
    return {
      cell: bus.id,
      port: tapPortId,
      world: bus.isVertical ? { x: bus.axisCoord, y: bus.y + offset } : { x: bus.x + offset, y: bus.axisCoord },
    };
  };

  const resolveBusTapAnchor = (pt: { x: number; y: number }, preferredId?: string): PortAnchor | undefined => {
    if (!busInfoMap || busInfoMap.size === 0) return undefined;
    if (preferredId) {
      const normalizedId = preferredId.replace(/_(bus|in|out|mid)$/i, "");
      const prefBus = busInfoMap.get(preferredId) ?? busInfoMap.get(normalizedId);
      if (prefBus) {
        const perpDist = prefBus.isVertical ? Math.abs(pt.x - prefBus.axisCoord) : Math.abs(pt.y - prefBus.axisCoord);
        const alongMin = prefBus.isVertical ? prefBus.y - 16 : prefBus.x - 16;
        const alongMax = prefBus.isVertical ? prefBus.y + prefBus.height + 16 : prefBus.x + prefBus.width + 16;
        const alongCoord = prefBus.isVertical ? pt.y : pt.x;
        if (perpDist <= 16 && alongCoord >= alongMin && alongCoord <= alongMax) {
          return createBusTapAnchor(prefBus, pt);
        }
      }
    }
    let bestBus: BusRenderInfo | undefined;
    let bestPerp = 14;
    for (const bus of busInfoMap.values()) {
      const perpDist = bus.isVertical ? Math.abs(pt.x - bus.axisCoord) : Math.abs(pt.y - bus.axisCoord);
      if (perpDist > bestPerp) continue;
      const alongMin = bus.isVertical ? bus.y - 14 : bus.x - 14;
      const alongMax = bus.isVertical ? bus.y + bus.height + 14 : bus.x + bus.width + 14;
      const alongCoord = bus.isVertical ? pt.y : pt.x;
      if (alongCoord >= alongMin && alongCoord <= alongMax) {
        bestPerp = perpDist;
        bestBus = bus;
      }
    }
    return bestBus ? createBusTapAnchor(bestBus, pt) : undefined;
  };

  const findNearestPortAnchor = (pt: { x: number; y: number }, preferredId?: string) => {
    if (preferredId) {
      let bestCellAnchor: PortAnchor | undefined;
      let bestCellDist = Infinity;
      for (const anchor of portAnchorMap.values()) {
        if (anchor.cell === preferredId) {
          const d = Math.hypot(pt.x - anchor.world.x, pt.y - anchor.world.y);
          if (d < bestCellDist) {
            bestCellDist = d;
            bestCellAnchor = anchor;
          }
        }
      }
      if (bestCellAnchor && bestCellDist <= 25.0) {
        return bestCellAnchor;
      }
      const direct = portAnchorMap.get(preferredId);
      if (direct && Math.hypot(pt.x - direct.world.x, pt.y - direct.world.y) <= 28.0) {
        return direct;
      }
    }
    let best: PortAnchor | undefined;
    let bestDist = 15.0;
    for (const anchor of portAnchorMap.values()) {
      const d = Math.hypot(pt.x - anchor.world.x, pt.y - anchor.world.y);
      if (d <= bestDist) {
        bestDist = d;
        best = anchor;
      }
    }
    return best;
  };

  for (const wire of mod.wires) {
    if (wire.vertices.length >= 2) {
      const firstPt = wire.vertices[0]!;
      const lastPt = wire.vertices[wire.vertices.length - 1]!;
      if (
        hasViewport &&
        !isInViewport(firstPt.x, firstPt.y) &&
        !isInViewport(lastPt.x, lastPt.y) &&
        !wire.vertices.some((v) => isInViewport(v.x, v.y))
      ) {
        continue;
      }
      const srcAnchor =
        resolveBusTapAnchor(firstPt, wire.startPortId) ?? findNearestPortAnchor(firstPt, wire.startPortId);
      const tgtAnchor = resolveBusTapAnchor(lastPt, wire.endPortId) ?? findNearestPortAnchor(lastPt, wire.endPortId);
      const midVertices = wire.vertices.slice(1, -1).map((v) => ({ x: v.x, y: v.y }));
      if (midVertices.length > 0 && srcAnchor) {
        const v0 = midVertices[0]!;
        if (firstPt.x === v0.x && Math.abs(srcAnchor.world.x - firstPt.x) <= 12) {
          v0.x = srcAnchor.world.x;
        } else if (firstPt.y === v0.y && Math.abs(srcAnchor.world.y - firstPt.y) <= 12) {
          v0.y = srcAnchor.world.y;
        }
      }
      if (midVertices.length > 0 && tgtAnchor) {
        const vLast = midVertices[midVertices.length - 1]!;
        if (lastPt.x === vLast.x && Math.abs(tgtAnchor.world.x - lastPt.x) <= 12) {
          vLast.x = tgtAnchor.world.x;
        } else if (lastPt.y === vLast.y && Math.abs(tgtAnchor.world.y - lastPt.y) <= 12) {
          vLast.y = tgtAnchor.world.y;
        }
      }

      const portIdsLower = (wire.connectedPortIds ?? []).map((pid) => pid.toLowerCase());
      const isSignalWire =
        (wire.connectedPortIds ?? []).some((pid) => signalPortIdSet.has(pid)) ||
        portIdsLower.some((pid) => pid.includes("sig") || pid.includes("signl"));
      const isLogicalWire = portIdsLower.some(
        (pid) => pid.includes("logic") || pid.includes("bool") || pid.includes("trip") || pid.includes("brk"),
      );
      const isIntWire = portIdsLower.some((pid) => pid.includes("int") || pid.includes("idx") || pid.includes("step"));
      const isRealWire = portIdsLower.some((pid) => pid.includes("real") || pid.includes("flt"));
      const isCard3BusWire = wire.id === "2041187102";
      const wireStroke = isCard3BusWire
        ? "#64748b"
        : isLogicalWire
          ? "#8b5cf6"
          : isIntWire
            ? "#f59e0b"
            : isRealWire
              ? "#16a34a"
              : isSignalWire
                ? "#7c3aed"
                : "#0284c7";
      const wireSda = isCard3BusWire || isLibraryMode ? undefined : isSignalWire ? "4,2" : undefined;
      const wireMarker =
        isCard3BusWire || isLibraryMode ? null : isSignalWire ? { name: "block", width: 6, height: 5 } : null;

      cells.push({
        id: wire.id,
        shape: "edge",
        source: srcAnchor ? { cell: srcAnchor.cell, port: srcAnchor.port } : { x: firstPt.x, y: firstPt.y },
        target: tgtAnchor ? { cell: tgtAnchor.cell, port: tgtAnchor.port } : { x: lastPt.x, y: lastPt.y },
        vertices: midVertices,
        router: { name: "normal" },
        attrs: {
          line: {
            stroke: wireStroke,
            strokeWidth: isSignalWire || isCard3BusWire ? 1.5 : 2.5,
            strokeDasharray: wireSda,
            targetMarker: wireMarker,
          },
        },
        data: {
          kind: "wire",
          wireId: wire.id,
          wireKind: isSignalWire ? "signal" : "electrical",
          connectedPorts: wire.connectedPortIds ?? [],
          sourcePoint: { x: firstPt.x, y: firstPt.y },
          targetPoint: { x: lastPt.x, y: lastPt.y },
          ...(typeof wire.line === "number" ? { line: wire.line } : {}),
          sourceRange: wire.sourceRange,
        },
      });
    }
  }
}

export function emitPscadJunctions(
  project: PscadProjectLike,
  mod: PscadModuleLike,
  isLowDetail: boolean,
  isInViewport: ViewportPredicate,
  cells: X6CellData[],
): void {
  if (!isLowDetail && project.projectType !== "library" && mod.junctions && mod.junctions.length > 0) {
    for (let idx = 0; idx < mod.junctions.length; idx++) {
      const j = mod.junctions[idx]!;
      if (!isInViewport(j.x, j.y, 5, 5)) continue;
      cells.push({
        id: `solder_dot_${j.x}_${j.y}_${idx}`,
        shape: "circle",
        x: j.x - 2.5,
        y: j.y - 2.5,
        width: 5,
        height: 5,
        markup: [{ tagName: "circle", selector: "dot" }],
        attrs: {
          dot: {
            cx: 2.5,
            cy: 2.5,
            r: 2.5,
            fill: "var(--vscode-editor-foreground, #0f172a)",
            stroke: "none",
          },
        },
        data: {
          kind: "junction",
          position: { x: j.x, y: j.y },
        },
      });
    }
  }
}

export function emitPscadStickiesAndPlots(opts: {
  mod: PscadModuleLike;
  isInViewport: ViewportPredicate;
  consumedStickyIds: Set<string>;
  consumedLineIds: Set<string>;
  cells: X6CellData[];
}): void {
  const { mod, isInViewport, consumedStickyIds, consumedLineIds, cells } = opts;

  if (mod.stickies) {
    for (const sticky of mod.stickies) {
      if (consumedStickyIds.has(sticky.id)) continue;
      if (!isInViewport(sticky.position.x, sticky.position.y, sticky.width, sticky.height)) continue;
      const isBanner = sticky.width > 400;
      const isTitle = sticky.height <= 40;
      const padX = 24;
      const maxTextWidth = Math.max(40, sticky.width - padX);
      let fontSize = isTitle ? 11.5 : isBanner ? 11.5 : 11;
      if (isTitle) {
        while (wrapStickyText(sticky.text, maxTextWidth, fontSize, true).includes("\n") && fontSize > 9.0) {
          fontSize -= 0.5;
        }
      }
      const wrappedText = wrapStickyText(sticky.text, maxTextWidth, fontSize, isTitle);
      const lineCount = wrappedText.split("\n").length;
      const boxHeight = Math.max(sticky.height, lineCount * Math.ceil(fontSize * 1.4) + 12);
      cells.push({
        id: sticky.id,
        shape: "rect",
        x: sticky.position.x,
        y: sticky.position.y,
        width: sticky.width,
        height: boxHeight,
        attrs: {
          body: {
            fill: isBanner ? "#fffbeb" : isTitle ? "#fef3c7" : "#fffdf0",
            stroke: isBanner ? "#f59e0b" : isTitle ? "#d97706" : "#cbd5e1",
            strokeWidth: isBanner ? 1.5 : 1,
            rx: isBanner ? 6 : 4,
            ry: isBanner ? 6 : 4,
          },
          label: {
            text: wrappedText,
            fill: "#1e293b",
            fontSize,
            fontWeight: isTitle ? "bold" : "normal",
            fontFamily: "system-ui, -apple-system, sans-serif",
            textAnchor: isTitle ? "middle" : "start",
            textVerticalAnchor: isTitle ? "middle" : "top",
            refX: isTitle ? 0.5 : 12,
            refY: isTitle ? 0.5 : 10,
          },
        },
        data: {
          kind: "sticky",
          text: wrappedText,
          rawText: sticky.text,
        },
      });
    }
  }

  if (mod.graphFrames && mod.graphFrames.length > 0) {
    for (const gf of mod.graphFrames) {
      if (!gf.position || !gf.width || !gf.height) continue;
      if (!isInViewport(gf.position.x, gf.position.y, gf.width, gf.height)) continue;
      const gw = Math.max(120, gf.width);
      const gh = Math.max(80, gf.height);
      const headerH = 24;
      const plotX = 44;
      const plotY = headerH + 14;
      const plotW = Math.max(40, gw - plotX - 16);
      const plotH = Math.max(24, gh - plotY - 26);
      const curveList = (gf.curveNames && gf.curveNames.length > 0 ? gf.curveNames : gf.curves).slice(0, 4);
      const legendText = curveList.length > 0 ? curveList.join(" · ") : "Plot";
      const yMaxStr = gf.max !== undefined ? String(gf.max) : "1.0";
      const yMinStr = gf.min !== undefined ? String(gf.min) : "-1.0";
      const xAxisLabel = gf.xLabel || "Time [s]";
      const midY = Math.round(plotY + plotH / 2);

      cells.push({
        id: `graph_${gf.id}`,
        shape: "rect",
        x: gf.position.x,
        y: gf.position.y,
        width: gw,
        height: gh,
        zIndex: -2,
        markup: [
          { tagName: "rect", selector: "body" },
          { tagName: "rect", selector: "headerBg" },
          { tagName: "text", selector: "title" },
          { tagName: "text", selector: "legend" },
          { tagName: "rect", selector: "plotBg" },
          { tagName: "line", selector: "gridH1" },
          { tagName: "line", selector: "gridH2" },
          { tagName: "line", selector: "gridV1" },
          { tagName: "line", selector: "gridV2" },
          { tagName: "text", selector: "yMax" },
          { tagName: "text", selector: "yMin" },
          { tagName: "text", selector: "xLabel" },
        ],
        attrs: {
          body: {
            width: gw,
            height: gh,
            fill: "var(--vscode-editor-background, #ffffff)",
            stroke: "var(--vscode-widget-border, #94a3b8)",
            strokeWidth: 1.2,
            rx: 5,
            ry: 5,
          },
          headerBg: {
            x: 0,
            y: 0,
            width: gw,
            height: headerH,
            fill: "var(--vscode-editorWidget-background, #f1f5f9)",
            stroke: "var(--vscode-widget-border, #cbd5e1)",
            strokeWidth: 1,
            rx: 5,
            ry: 5,
          },
          title: {
            text: gf.title,
            fill: "var(--vscode-editor-foreground, #0f172a)",
            fontSize: 10.5,
            fontWeight: "bold",
            fontFamily: "system-ui, -apple-system, sans-serif",
            textAnchor: "start",
            textVerticalAnchor: "middle",
            refX: 10,
            refY: Math.round(headerH / 2),
          },
          legend: {
            text: legendText,
            fill: "#0284c7",
            fontSize: 9.5,
            fontWeight: "600",
            fontFamily: "monospace",
            textAnchor: "end",
            textVerticalAnchor: "middle",
            refX: gw - 10,
            refY: Math.round(headerH / 2),
          },
          plotBg: {
            x: plotX,
            y: plotY,
            width: plotW,
            height: plotH,
            fill: "var(--vscode-editor-background, #f8fafc)",
            stroke: "#cbd5e1",
            strokeWidth: 1,
          },
          gridH1: {
            x1: plotX,
            y1: midY,
            x2: plotX + plotW,
            y2: midY,
            stroke: "#cbd5e1",
            strokeWidth: 0.75,
            strokeDasharray: "3,3",
          },
          gridH2: {
            x1: plotX,
            y1: Math.round(plotY + plotH * 0.25),
            x2: plotX + plotW,
            y2: Math.round(plotY + plotH * 0.25),
            stroke: "#e2e8f0",
            strokeWidth: 0.75,
            strokeDasharray: "2,3",
          },
          gridV1: {
            x1: Math.round(plotX + plotW * 0.33),
            y1: plotY,
            x2: Math.round(plotX + plotW * 0.33),
            y2: plotY + plotH,
            stroke: "#e2e8f0",
            strokeWidth: 0.75,
            strokeDasharray: "2,3",
          },
          gridV2: {
            x1: Math.round(plotX + plotW * 0.66),
            y1: plotY,
            x2: Math.round(plotX + plotW * 0.66),
            y2: plotY + plotH,
            stroke: "#e2e8f0",
            strokeWidth: 0.75,
            strokeDasharray: "2,3",
          },
          yMax: {
            text: yMaxStr,
            fill: "#64748b",
            fontSize: 8.5,
            fontFamily: "monospace",
            textAnchor: "end",
            textVerticalAnchor: "top",
            refX: plotX - 5,
            refY: plotY,
          },
          yMin: {
            text: yMinStr,
            fill: "#64748b",
            fontSize: 8.5,
            fontFamily: "monospace",
            textAnchor: "end",
            textVerticalAnchor: "bottom",
            refX: plotX - 5,
            refY: plotY + plotH,
          },
          xLabel: {
            text: xAxisLabel,
            fill: "#64748b",
            fontSize: 9,
            fontFamily: "system-ui, -apple-system, sans-serif",
            textAnchor: "middle",
            textVerticalAnchor: "top",
            refX: Math.round(plotX + plotW / 2),
            refY: plotY + plotH + 6,
          },
        },
        data: {
          kind: "graphframe",
          title: gf.title,
          curves: gf.curves,
          curveNames: curveList,
        },
      });
    }
  }

  if (mod.lines && mod.lines.length > 0) {
    for (const line of mod.lines) {
      if (consumedLineIds.has(line.id)) continue;
      if (!isInViewport(line.x1, line.y1) && !isInViewport(line.x2, line.y2)) continue;
      const isDivider = line.classId?.toLowerCase() === "divider";
      cells.push({
        id: line.id,
        shape: "edge",
        source: { x: line.x1, y: line.y1 },
        target: { x: line.x2, y: line.y2 },
        attrs: {
          line: {
            stroke: isDivider ? "#475569" : "#64748b",
            strokeWidth: isDivider ? 1.5 : 1,
            targetMarker: null,
          },
        },
        data: {
          kind: "divider",
          classId: line.classId,
          sourcePoint: { x: line.x1, y: line.y1 },
          targetPoint: { x: line.x2, y: line.y2 },
        },
      });
    }
  }
}
