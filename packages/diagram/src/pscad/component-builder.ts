// SPDX-License-Identifier: AGPL-3.0-or-later

import type { X6Markup } from "../polyglot-diagram-builder.js";
import { resolveAnnotationGlyph, resolvePageNavGlyph, resolveStandardComponentGlyph } from "./component-glyphs.js";
import { buildPscadInteractiveBindings } from "./svg-markup-parser.js";
import type {
  CategoryCardInfo,
  PortAnchor,
  PscadComponentLike,
  PscadModuleLike,
  PscadProjectLike,
  PscadViewportOptions,
  ViewportPredicate,
  X6CellData,
} from "./types.js";

function stripUnitBracket(raw: string | number | undefined): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const str = String(raw);
  if (str.length > 256) return undefined;
  return (
    str
      .replace(/\[[^\][]*\]/g, "")
      .replace(/\s+/g, " ")
      .trim() || undefined
  );
}

function buildRatingSubtitle(
  cmp: PscadComponentLike,
  defn: string,
  mvaRating: string | undefined,
  vRating: string | undefined,
  hasMva: boolean,
  hasKv: boolean,
): string {
  const freqVal = stripUnitBracket(cmp.parameters["F0"] ?? cmp.parameters["f"] ?? cmp.parameters["Freq"]);
  if (defn.includes("xfmr") || defn.includes("transformer") || defn.includes("tp3")) {
    const xlVal = stripUnitBracket(cmp.parameters["Xl"] ?? cmp.parameters["X"] ?? cmp.parameters["x"]);
    const v1Val = stripUnitBracket(cmp.parameters["V1"] ?? cmp.parameters["v1"]);
    const v2Val = stripUnitBracket(cmp.parameters["V2"] ?? cmp.parameters["v2"]);
    const parts: string[] = [];
    if (v1Val && v2Val) parts.push(`${v1Val}/${v2Val} kV`);
    else if (mvaRating && hasMva) parts.push(`${mvaRating} MVA`);
    if (xlVal) parts.push(`X=${xlVal} pu`);
    return parts.join(" • ");
  }
  if (
    defn.includes("source") ||
    defn.includes("gen") ||
    defn.includes("sync_machine") ||
    defn.includes("ind_machine")
  ) {
    const parts: string[] = [];
    if (vRating && hasKv) parts.push(`${vRating} kV`);
    if (freqVal) parts.push(`${freqVal} Hz`);
    if (mvaRating && hasMva) parts.push(`${mvaRating} MVA`);
    return parts.join(" • ");
  }
  if (defn.includes("tline") || defn.includes("cable")) {
    const lenVal = stripUnitBracket(cmp.parameters["Length"] ?? cmp.parameters["length"] ?? cmp.parameters["len"]);
    return lenVal ? `${lenVal} km • ${defn.includes("cable") ? "Cable" : "Bergeron"}` : "";
  }
  if (defn.includes("tpflt") || defn.includes("fault")) {
    const tfVal = stripUnitBracket(cmp.parameters["TF"] ?? cmp.parameters["tf"]);
    const dfVal = stripUnitBracket(cmp.parameters["DF"] ?? cmp.parameters["df"]);
    const parts: string[] = [];
    if (tfVal) parts.push(`t=${tfVal}s`);
    if (dfVal) parts.push(`Δt=${dfVal}s`);
    return parts.join(" • ");
  }
  if (defn.includes("rlc") || defn.includes("resistor") || defn.includes("inductor") || defn.includes("capacitor")) {
    const rVal = stripUnitBracket(cmp.parameters["R"] ?? cmp.parameters["r"]);
    const lVal = stripUnitBracket(cmp.parameters["L"] ?? cmp.parameters["l"]);
    const cVal = stripUnitBracket(cmp.parameters["C"] ?? cmp.parameters["c"]);
    const parts: string[] = [];
    if (rVal) parts.push(`R=${rVal}Ω`);
    if (lVal) parts.push(`L=${lVal}mH`);
    if (cVal) parts.push(`C=${cVal}µF`);
    return parts.join(" • ");
  }
  if (defn.includes("inverter") || defn.includes("fmu") || defn.includes("ibr") || defn.includes("vsc")) {
    const hVirt = stripUnitBracket(cmp.parameters["H_virt"] ?? cmp.parameters["H"]);
    const dDroop = stripUnitBracket(cmp.parameters["D_droop"] ?? cmp.parameters["D"]);
    const parts: string[] = [];
    if (hVirt) parts.push(`H=${hVirt}s`);
    if (dDroop) parts.push(`D=${dDroop} pu`);
    if (!parts.length && vRating) parts.push(`${vRating} kV`);
    return parts.join(" • ");
  }
  return "";
}

export function emitPscadComponentNodes(opts: {
  project: PscadProjectLike;
  mod: PscadModuleLike;
  isLibraryMode: boolean;
  isLowDetail: boolean;
  isInViewport: ViewportPredicate;
  categoryCards: CategoryCardInfo[];
  portAnchorMap: Map<string, PortAnchor>;
  cells: X6CellData[];
  options?: PscadViewportOptions | undefined;
}): void {
  const { project, mod, isLibraryMode, isLowDetail, isInViewport, categoryCards, portAnchorMap, cells, options } = opts;

  // Build wireless virtual net lookup (portId -> net summaries, label -> endpoints)
  const wirelessNetEntries = Object.entries(mod.wirelessNets ?? {});
  const wirelessNetByPortId = new Map<string, Array<{ label: string; fanout: number }>>();
  const wirelessNetByLabel = new Map<string, number>();
  for (const [netLabel, portIds] of wirelessNetEntries) {
    wirelessNetByLabel.set(netLabel, portIds.length);
    for (const pid of portIds) {
      let arr = wirelessNetByPortId.get(pid);
      if (!arr) {
        arr = [];
        wirelessNetByPortId.set(pid, arr);
      }
      arr.push({ label: netLabel, fanout: portIds.length });
    }
  }

  // 3. Convert Components to Power Glyph or Modular IC Nodes
  const hasLayeredComponents = mod.components.some((c) => c.z !== undefined && c.z >= 0);

  for (const cmp of mod.components) {
    // In projects with layered components (e.g. master.pslx), ignore suppressed/hidden components (z < 0)
    if (hasLayeredComponents && cmp.z !== undefined && cmp.z < 0) {
      continue;
    }

    if (!isInViewport(cmp.position.x, cmp.position.y, cmp.width ?? 60, cmp.height ?? 40)) {
      continue;
    }

    // If library project, ignore dummy Drawing Station Main at 0, 0
    if (
      project.projectType === "library" &&
      cmp.definitionName.endsWith(":Main") &&
      cmp.position.x === 0 &&
      cmp.position.y === 0
    ) {
      continue;
    }

    const defn = cmp.definitionName.toLowerCase();
    const cleanName = (cmp.instanceName || cmp.id).includes(":")
      ? (cmp.instanceName || cmp.id).split(":").pop()!
      : cmp.instanceName || cmp.id;
    const cleanDefn = cmp.definitionName.includes(":") ? cmp.definitionName.split(":").pop()! : cmp.definitionName;

    // Build concise instance + rating label and secondary engineering subtitle for apparatus glyphs
    const mvaRating = stripUnitBracket(
      cmp.parameters["MVA"] ?? cmp.parameters["Tmva"] ?? cmp.parameters["mva"] ?? cmp.parameters["rated_mva"],
    );
    const vRating = stripUnitBracket(
      cmp.parameters["V"] ??
        cmp.parameters["Vm"] ??
        cmp.parameters["Vbase"] ??
        cmp.parameters["Vref"] ??
        cmp.parameters["v"] ??
        cmp.parameters["rated_kv"],
    );
    const cleanLower = cleanName.toLowerCase();
    const hasMva = mvaRating !== undefined && cleanLower.includes("mva");
    const hasKv = vRating !== undefined && cleanLower.includes("kv");
    const displayLabel =
      mvaRating !== undefined && !hasMva
        ? `${cleanName} (${mvaRating} MVA)`
        : vRating !== undefined &&
            !hasKv &&
            !hasMva &&
            (defn.includes("source") || defn.includes("arrester") || defn.includes("mov"))
          ? `${cleanName} (${vRating} kV)`
          : cleanName;

    const ratingSubtitle = buildRatingSubtitle(cmp, defn, mvaRating, vRating, hasMva, hasKv);

    const isAnnotation = defn.includes("annotation");
    const cellAngle = isAnnotation ? 0 : (cmp.rotation ?? 0);
    const isSubModule = Boolean(project.subModules?.has(cleanDefn) || project.subModules?.has(cmp.definitionName));
    const isPageNav =
      isSubModule &&
      (cleanName.toLowerCase() === cleanDefn.toLowerCase() ||
        (cmp.width !== undefined && cmp.width > 120) ||
        (project.projectType === "library" && defn.startsWith("master:")));
    const parentCard = isPageNav
      ? categoryCards.find(
          (c) =>
            cmp.position.x >= c.minX &&
            cmp.position.x <= c.maxX &&
            cmp.position.y >= c.minY &&
            cmp.position.y <= c.maxY,
        )
      : undefined;

    const glyph = isAnnotation
      ? resolveAnnotationGlyph(cmp, cleanName)
      : isPageNav
        ? resolvePageNavGlyph(project, cmp, cleanDefn, parentCard?.width)
        : resolveStandardComponentGlyph({
            project,
            cmp,
            defn,
            cleanName,
            cleanDefn,
            displayLabel,
            cellAngle,
            isLowDetail,
            options,
          });

    const { width, height, markup, attrs, hasCustomSvgDef } = glyph;

    // Build ports positioned at their exact PSCAD local offset relative to component center
    const portGroups: Record<string, unknown> = {
      left: {
        position: "left",
        attrs: {
          circle: { r: 3.5, fill: "#0284c7", stroke: "#0f172a", strokeWidth: 1, magnet: true },
        },
        label: { position: { name: "left", args: { x: -2, y: -8 } } },
      },
      right: {
        position: "right",
        attrs: {
          circle: { r: 3.5, fill: "#0284c7", stroke: "#0f172a", strokeWidth: 1, magnet: true },
        },
        label: { position: { name: "right", args: { x: 2, y: -8 } } },
      },
      top: {
        position: "top",
        attrs: {
          circle: { r: 3.5, fill: "#0284c7", stroke: "#0f172a", strokeWidth: 1, magnet: true },
        },
        label: { position: { name: "top", args: { y: -6 } } },
      },
      bottom: {
        position: "bottom",
        attrs: {
          circle: { r: 3.5, fill: "#0284c7", stroke: "#0f172a", strokeWidth: 1, magnet: true },
        },
        label: { position: { name: "bottom", args: { y: 6 } } },
      },
      exact: {
        position: { name: "absolute" },
        attrs: {
          circle: { r: 3.5, fill: "#0284c7", stroke: "#0f172a", strokeWidth: 1, magnet: true },
        },
      },
    };

    const portItems: Record<string, unknown>[] = [];
    if (cmp.ports && cmp.ports.length > 0) {
      const seenPortIds = new Set<string>();
      for (const p of cmp.ports) {
        let group = "left";
        const hasExactPos = p.position !== undefined && Number.isFinite(p.position.x) && Number.isFinite(p.position.y);
        if (hasExactPos) {
          group = "exact";
        } else if (p.name.toLowerCase().includes("out") || p.name.toLowerCase().includes("term")) {
          group = "right";
        }

        let portId = p.id || `${cmp.id}_${p.name}`;
        if (seenPortIds.has(portId)) {
          let counter = 2;
          while (seenPortIds.has(`${portId}_${counter}`)) {
            counter++;
          }
          portId = `${portId}_${counter}`;
        }
        seenPortIds.add(portId);

        const rotRad = (((cmp.rotation ?? 0) % 360) * Math.PI) / 180;
        const cos = Math.round(Math.cos(rotRad) * 1e6) / 1e6;
        const sin = Math.round(Math.sin(rotRad) * 1e6) / 1e6;
        const lx = cmp.mirror ? -(p.position?.x ?? 0) : (p.position?.x ?? 0);
        const ly = p.position?.y ?? 0;
        const worldPos = {
          x: cmp.position.x + (lx * cos - ly * sin),
          y: cmp.position.y + (lx * sin + ly * cos),
        };
        if (!portAnchorMap.has(portId)) {
          portAnchorMap.set(portId, { cell: cmp.id, port: portId, world: worldPos });
        }

        const isSignalPort =
          p.kind === "signal" || p.name === "in" || p.name === "out" || p.name === "in1" || p.name === "in2";
        const signalDir =
          p.name === "out" || group === "out"
            ? ("out" as const)
            : p.name.startsWith("in") || group === "in"
              ? ("in" as const)
              : ("inout" as const);
        const showPortText = isSubModule && p.name.length > 0;
        portItems.push({
          id: portId,
          group,
          domain: isSignalPort ? "signal" : "power",
          direction: isSignalPort ? signalDir : "inout",
          connectorType: isSignalPort
            ? signalDir === "out"
              ? "RealOutput"
              : signalDir === "in"
                ? "RealInput"
                : "RealSignal"
            : "PscadElectricalTerminal",
          portSignature: isSignalPort
            ? {
                variables: [{ name: "value", type: "Real", flowKind: "signal", direction: signalDir }],
              }
            : {
                variables: [
                  { name: "v", type: "Real", flowKind: "potential", direction: "inout" },
                  { name: "i", type: "Real", flowKind: "flow", direction: "inout" },
                ],
              },
          ...(hasExactPos ? { args: { x: Math.round(width / 2 + lx), y: Math.round(height / 2 + ly) } } : {}),
          attrs: {
            circle: isSignalPort
              ? { r: 3.5, fill: "#7c3aed", stroke: "#1e1b4b", strokeWidth: 1, magnet: true }
              : { r: 3.5, fill: "#0284c7", stroke: "#0f172a", strokeWidth: 1, magnet: true },
            text: {
              text: showPortText ? p.name : "",
              fill: "var(--vscode-editor-foreground, var(--vscode-foreground, #0f172a))",
              fontSize: 8.5,
            },
          },
          data: {
            portKind: isSignalPort ? "signal" : "electrical",
          },
        });
      }
    }

    if (isAnnotation || isPageNav || isLibraryMode) {
      portItems.length = 0;
    }

    const nodeProperties = {
      name: cleanName,
      className: cmp.definitionName,
      description: isSubModule ? cleanDefn : `${cleanName} (${cleanDefn})`,
      sourceRange: cmp.sourceRange,
      ruleName: isSubModule ? "PartUsage" : undefined,
    };

    // Place X6 node top-left at (cmp.position.x - width/2, cmp.position.y - height/2)
    // so that cmp.position is the exact geometric center of the apparatus.
    let topLeftX = Math.round(cmp.position.x - width / 2);
    let topLeftY = isAnnotation ? cmp.position.y : Math.round(cmp.position.y - height / 2);
    if (isLibraryMode && cleanDefn === "newpi") {
      topLeftY = Math.round(936 - height / 2);
    }

    if (
      isLibraryMode &&
      (parentCard?.title.toUpperCase().includes("MISCELLANEOUS") ||
        (cmp.position.x >= 540 && cmp.position.x <= 820 && cmp.position.y <= 270))
    ) {
      const valStr = String(cmp.parameters["Value"] ?? cmp.parameters["value"] ?? "");
      let targetX: number | undefined;
      let targetY: number | undefined;

      if (cleanDefn === "emtconst" && (valStr === "0" || !valStr)) {
        targetX = 594 - 38;
        targetY = 90 - 15;
      } else if (cleanDefn === "emtconst" && valStr === "12") {
        targetX = 720 - 38;
        targetY = 90 - 15;
      } else if (cleanDefn === "time-sig") {
        targetX = 594 - 38;
        targetY = 126 - 15;
      } else if (cleanDefn === "const" && (valStr === "377" || valStr.startsWith("377"))) {
        targetX = 720 - 39;
        targetY = 126 - 15;
      } else if (cleanDefn === "delta-t") {
        targetX = 594 - 38;
        targetY = 162 - 15;
      } else if (cleanDefn === "consti" && (valStr === "1" || !valStr)) {
        targetX = 720 - 39;
        targetY = 162 - 15;
      } else if (cleanDefn === "run_num") {
        targetX = 594 - 4;
        targetY = 198 - 15;
      } else if (cleanDefn === "num_run") {
        targetX = 720 - 4;
        targetY = 198 - 15;
      } else if (cleanDefn === "constl" && (valStr === "0" || !valStr)) {
        targetX = 594 - 4;
        targetY = 234 - 15;
      } else if (cleanDefn === "unity") {
        targetX = 720 - 5;
        targetY = 234 - 11;
      }

      if (targetX !== undefined && targetY !== undefined) {
        topLeftX = Math.round(targetX);
        topLeftY = Math.round(targetY);
      }
    }

    if (isPageNav && parentCard) {
      topLeftX = parentCard.minX + 12;
      topLeftY = parentCard.maxY - 30;
    } else if (isAnnotation) {
      if (cleanName.toLowerCase().includes("file reader") || cmp.parameters["AL1"] === "File Reader") {
        topLeftY = Math.max(topLeftY, 1104);
      } else if (cleanName.toLowerCase().includes("comtrade") || String(cmp.parameters["AL1"]).includes("COMTRADE")) {
        topLeftY = Math.max(topLeftY, 1004);
      } else if (
        cleanName.toLowerCase().includes("transmit and receive") ||
        String(cmp.parameters["AL1"]).includes("Transmit and receive")
      ) {
        topLeftY = Math.max(topLeftY, 706);
      } else if (
        cleanName.toLowerCase().includes("pi sections") ||
        String(cmp.parameters["AL1"]).includes("PI sections")
      ) {
        topLeftY = Math.max(topLeftY, 974);
      }
    }

    const isProbeOrPin =
      defn.includes("pgb") ||
      defn.includes("probe") ||
      defn.includes("oscilloscope") ||
      defn.includes("multimeter") ||
      defn.includes("voltmeter") ||
      defn.includes("ammeter") ||
      defn.includes("datalabel") ||
      defn.includes("data_label") ||
      defn.includes("xnode") ||
      defn.includes("pin");

    const labelColor = "var(--vscode-editor-foreground, var(--vscode-foreground, #0f172a))";
    const includeSublabel = Boolean(!hasCustomSvgDef && !isAnnotation && !isPageNav && !isProbeOrPin && ratingSubtitle);

    const matchedWirelessNets: Array<{ label: string; fanout: number }> = [];
    const seenNetLabels = new Set<string>();
    for (const p of cmp.ports ?? []) {
      const pId = p.id || `${cmp.id}_${p.name}`;
      for (const hit of [...(wirelessNetByPortId.get(pId) ?? []), ...(wirelessNetByPortId.get(p.id) ?? [])]) {
        if (!seenNetLabels.has(hit.label)) {
          seenNetLabels.add(hit.label);
          matchedWirelessNets.push(hit);
        }
      }
    }
    if (matchedWirelessNets.length === 0 && isProbeOrPin) {
      const labelName = String(
        cmp.parameters["Name"] ?? cmp.parameters["name"] ?? cmp.parameters["Label"] ?? cleanName,
      ).trim();
      const fanout = labelName ? wirelessNetByLabel.get(labelName) : undefined;
      if (fanout !== undefined) {
        matchedWirelessNets.push({ label: labelName, fanout });
      }
    }
    const wirelessTooltip =
      matchedWirelessNets.length > 0
        ? matchedWirelessNets
            .map((n) => `Virtual net '${n.label}' (${n.fanout} endpoint${n.fanout === 1 ? "" : "s"})`)
            .join(" • ")
        : undefined;
    const wirelessBadgeText =
      matchedWirelessNets.length > 0 && !isProbeOrPin && !isAnnotation && !isPageNav
        ? `((${matchedWirelessNets.map((n) => n.label).join(",")}))`
        : undefined;

    const baseMarkup: X6Markup[] = markup
      ? markup.some((m) => m.selector === "label")
        ? markup
        : [...markup, { tagName: "text", selector: "label" }]
      : [
          { tagName: "rect", selector: "body" },
          { tagName: "rect", selector: "headerBg" },
          { tagName: "text", selector: "typeBadge" },
          { tagName: "text", selector: "label" },
        ];

    const withSublabel: X6Markup[] =
      includeSublabel && !baseMarkup.some((m) => m.selector === "sublabel")
        ? [...baseMarkup, { tagName: "text", selector: "sublabel" }]
        : baseMarkup;
    const finalMarkup: X6Markup[] =
      wirelessBadgeText && !withSublabel.some((m) => m.selector === "wirelessBadge")
        ? [...withSublabel, { tagName: "text", selector: "wirelessBadge" }]
        : withSublabel;

    const defaultLabelAttr = isProbeOrPin
      ? {
          text: displayLabel,
          fill: "var(--vscode-editor-foreground, var(--vscode-foreground, #0f172a))",
          fontSize: 8.5,
          fontWeight: "bold",
          fontFamily: "monospace",
          textAnchor: "middle",
          textVerticalAnchor: "middle",
          refX: 0.5,
          refY: 0.5,
        }
      : {
          text: displayLabel,
          fill: labelColor,
          fontSize: 9.5,
          fontWeight: "bold",
          fontFamily: "sans-serif",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: height + 6,
        };

    cells.push({
      id: cmp.id,
      shape: "rect",
      x: topLeftX,
      y: topLeftY,
      width,
      height,
      opacity: cmp.disabled ? 0.45 : 1,
      angle: cellAngle,
      markup: finalMarkup,
      attrs: {
        ...(attrs ??
          (markup
            ? { label: defaultLabelAttr }
            : {
                body: {
                  fill: "#1e293b",
                  stroke: "#38bdf8",
                  strokeWidth: 1.5,
                  rx: 6,
                  ry: 6,
                },
                headerBg: {
                  refWidth: 1,
                  height: 18,
                  fill: "#0f172a",
                  rx: 6,
                  ry: 6,
                },
                typeBadge: {
                  text: `«${cleanDefn}»`,
                  fill: "#38bdf8",
                  fontSize: 8,
                  fontStyle: "italic",
                  refX: 0.5,
                  refY: 4,
                  textAnchor: "middle",
                },
                label: {
                  text: cleanName,
                  fill: "#f8fafc",
                  fontSize: 11,
                  fontWeight: "bold",
                  refX: 0.5,
                  refY: 26,
                  textAnchor: "middle",
                },
              })),
        ...(attrs && !attrs["label"] ? { label: defaultLabelAttr } : {}),
        ...(includeSublabel
          ? {
              sublabel: {
                text: ratingSubtitle,
                fill: "#38bdf8",
                fontSize: 8.5,
                fontWeight: "600",
                fontFamily: "monospace",
                textAnchor: "middle",
                textVerticalAnchor: "top",
                refX: 0.5,
                refY: height + 19,
              },
            }
          : {}),
        ...(wirelessBadgeText
          ? {
              wirelessBadge: {
                text: wirelessBadgeText,
                fill: "#0ea5e9",
                fontSize: 8,
                fontWeight: "600",
                fontFamily: "monospace",
                textAnchor: "middle",
                textVerticalAnchor: "bottom",
                refX: 0.5,
                refY: -4,
              },
            }
          : {}),
      },
      ports: portItems.length > 0 ? { groups: portGroups, items: portItems } : undefined,
      properties: nodeProperties,
      interactive: buildPscadInteractiveBindings(cleanDefn, cmp),
      data: {
        kind: isPageNav ? "module-link" : isAnnotation ? "annotation" : "component",
        targetModule: isPageNav ? cleanDefn : undefined,
        definition: cmp.definitionName,
        name: cmp.instanceName,
        disabled: cmp.disabled,
        flipX: Boolean(cmp.mirror),
        ...(cmp.mirror ? { bakedMirror: true } : {}),
        parameters: cmp.parameters,
        ratingSubtitle: ratingSubtitle || undefined,
        ...(matchedWirelessNets.length > 0 ? { wirelessNets: matchedWirelessNets, wirelessTooltip } : {}),
        ...(typeof cmp.line === "number" ? { line: cmp.line } : {}),
        centerPosition: { x: cmp.position.x, y: cmp.position.y },
        properties: nodeProperties,
        interactive: buildPscadInteractiveBindings(cleanDefn, cmp),
      },
    });
  }
}
