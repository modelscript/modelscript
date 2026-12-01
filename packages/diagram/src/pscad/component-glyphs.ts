// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  breakerGlyph,
  converterBridgeGlyph,
  csmfBlockGlyph,
  faultGlyph,
  generatorGlyph,
  inverterIbrGlyph,
  loadGlyph,
  meterProbeGlyph,
  passiveBranchGlyph,
  pscadGroundGlyph,
  surgeArresterGlyph,
  transformerGlyph,
  transmissionLineGlyph,
  wirelessNetLabelGlyph,
} from "../glyphs.js";
import type { X6Markup } from "../polyglot-diagram-builder.js";
import { mirrorBuiltinMarkupHoriz, parseSvgXmlToMarkup } from "./svg-markup-parser.js";
import type { PscadComponentLike, PscadProjectLike, PscadViewportOptions, X6MarkupAttr } from "./types.js";

export interface ResolvedComponentGlyph {
  width: number;
  height: number;
  markup: X6Markup[] | undefined;
  attrs: Record<string, X6MarkupAttr> | undefined;
  hasCustomSvgDef: boolean;
}

export function resolveAnnotationGlyph(cmp: PscadComponentLike, cleanName: string): ResolvedComponentGlyph {
  const al1 = String(cmp.parameters["AL1"] ?? cmp.parameters["al1"] ?? "");
  const al2 = String(cmp.parameters["AL2"] ?? cmp.parameters["al2"] ?? "");
  const text1 = al1 || (al2 ? "" : cleanName.startsWith("annotation") ? "" : cleanName);
  const text2 = al2;
  const width = Math.max(cmp.width ?? 60, Math.max(text1.length, text2.length) * 7 + 10);
  const height = Math.max(cmp.height ?? 20, text2 ? 38 : 22);

  const markup: X6Markup[] = [
    { tagName: "rect", selector: "body" },
    { tagName: "text", selector: "line1" },
    ...(text2 ? [{ tagName: "text", selector: "line2" }] : []),
  ];
  const attrs: Record<string, X6MarkupAttr> = {
    body: {
      fill: "none",
      stroke: "none",
    },
    line1: {
      text: text1,
      fill: "var(--vscode-textLink-foreground, #0284c7)",
      fontSize: 9,
      fontWeight: "500",
      fontFamily: "system-ui, -apple-system, sans-serif",
      textAnchor: "middle",
      textVerticalAnchor: "middle",
      refX: 0.5,
      refY: 15,
    },
    ...(text2
      ? {
          line2: {
            text: text2,
            fill: "var(--vscode-textLink-foreground, #0284c7)",
            fontSize: 8.5,
            fontFamily: "system-ui, -apple-system, sans-serif",
            textAnchor: "middle",
            textVerticalAnchor: "middle",
            refX: 0.5,
            refY: 33,
          },
        }
      : {}),
  };

  return { width, height, markup, attrs, hasCustomSvgDef: false };
}

export function resolvePageNavGlyph(
  project: PscadProjectLike,
  cmp: PscadComponentLike,
  cleanDefn: string,
  parentCardWidth: number | undefined,
): ResolvedComponentGlyph {
  const rawDesc =
    project.definitions?.get(cleanDefn)?.description || project.definitions?.get(cmp.definitionName)?.description;

  let labelTitle = cleanDefn.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const lowerDef = cleanDefn.toLowerCase();
  if (lowerDef === "passive") labelTitle = "Passive Elements";
  else if (lowerDef === "csmf") labelTitle = "CSM Functions";
  else if (lowerDef === "machines") labelTitle = "Rotating Machines";
  else if (lowerDef === "logical") labelTitle = "Logic Circuits";
  else if (lowerDef === "data_recorders_readers") labelTitle = "Data Recorders & Readers";
  else if (lowerDef === "breakers_faults") labelTitle = "Breakers & Faults";
  else if (lowerDef === "hvdc_facts_pe") labelTitle = "Power Electronics/HVDC/FACTS";
  else if (lowerDef === "miscellaneous") labelTitle = "Miscellaneous models";
  else if (lowerDef === "sequencer") labelTitle = "Sequencers";
  else if (lowerDef === "transformers") labelTitle = "Power Transformers";
  else if (lowerDef === "pi_sections") labelTitle = "PI sections";
  else if (lowerDef === "imports_exports_labels") labelTitle = "Imports/Exports/Labels";
  else if (lowerDef === "io") labelTitle = "I/O Devices";
  else if (rawDesc && rawDesc.length <= 22 && !rawDesc.includes(",") && !rawDesc.includes(";")) {
    labelTitle = rawDesc;
  }

  const btnText = `More on ${labelTitle}`;
  const width =
    parentCardWidth !== undefined ? parentCardWidth - 24 : cmp.width && cmp.width > 80 ? Math.min(cmp.width, 220) : 220;
  const height = 24;

  const markup: X6Markup[] = [
    { tagName: "line", selector: "underline" },
    { tagName: "text", selector: "btnLabel" },
    { tagName: "rect", selector: "btnIconBg" },
    { tagName: "text", selector: "btnArrow" },
  ];
  const attrs: Record<string, X6MarkupAttr> = {
    underline: {
      x1: 2,
      y1: 20,
      x2: width - 34,
      y2: 20,
      stroke: "var(--vscode-widget-border, #94a3b8)",
      strokeWidth: 1.5,
    },
    btnLabel: {
      text: btnText,
      fill: "var(--vscode-editor-foreground, #1e293b)",
      fontSize: 9.5,
      fontWeight: "600",
      fontFamily: "system-ui, -apple-system, sans-serif",
      textAnchor: "start",
      textVerticalAnchor: "middle",
      refX: 4,
      refY: 0.45,
      cursor: "pointer",
    },
    btnIconBg: {
      x: width - 26,
      y: 1,
      width: 24,
      height: 22,
      fill: "var(--vscode-editorWidget-background, #e2e8f0)",
      stroke: "var(--vscode-widget-border, #94a3b8)",
      strokeWidth: 1.5,
      rx: 2,
      ry: 2,
      cursor: "pointer",
    },
    btnArrow: {
      text: "⇨",
      fill: "var(--vscode-editor-foreground, #475569)",
      fontSize: 13,
      fontWeight: "bold",
      fontFamily: "system-ui, -apple-system, sans-serif",
      textAnchor: "middle",
      textVerticalAnchor: "middle",
      refX: width - 14,
      refY: 0.5,
      cursor: "pointer",
    },
  };

  return { width, height, markup, attrs, hasCustomSvgDef: false };
}

export function resolveStandardComponentGlyph(opts: {
  project: PscadProjectLike;
  cmp: PscadComponentLike;
  defn: string;
  cleanName: string;
  cleanDefn: string;
  displayLabel: string;
  cellAngle: number;
  isLowDetail: boolean;
  options?: PscadViewportOptions | undefined;
}): ResolvedComponentGlyph {
  const { project, cmp, defn, cleanName, cleanDefn, displayLabel, cellAngle, isLowDetail, options } = opts;

  let width = cmp.width && cmp.width > 0 ? cmp.width : 60;
  let height = cmp.height && cmp.height > 0 ? cmp.height : 40;
  let markup: X6Markup[] | undefined = undefined;
  let attrs: Record<string, X6MarkupAttr> | undefined = undefined;
  let hasCustomSvgDef = false;

  const defGraphic = project.definitions?.get(cleanDefn) ?? project.definitions?.get(cmp.definitionName);
  let effParams = cmp.parameters;
  if (cleanDefn === "newpi") {
    effParams = { ...cmp.parameters, View: 1 };
    width = 116;
    height = 120;
  }

  const rawCleanroomSvg =
    options?.cleanroomIcons?.get(cmp.definitionName) ??
    options?.cleanroomIcons?.get(cleanDefn) ??
    options?.cleanroomIcons?.get(`master:${cleanDefn}`) ??
    options?.cleanroomIcons?.get(defn) ??
    options?.cleanroomIcons?.get(cleanDefn.toLowerCase());
  let cleanroomSvg = rawCleanroomSvg;
  if (cleanroomSvg && cleanroomSvg.includes("</svg>")) {
    const overlays: string[] = [];
    const lowerDef = cleanDefn.toLowerCase();
    if (lowerDef.includes("breaker") || lowerDef.includes("tbreak")) {
      const st = String(effParams["Status"] ?? effParams["status"] ?? effParams["Init"] ?? "closed").toLowerCase();
      const isOpen = st === "open" || st === "0" || st === "false";
      overlays.push(
        isOpen
          ? `<line x1="-7" y1="0" x2="6" y2="-8" stroke="#dc2626" stroke-width="2.4"/><circle cx="0" cy="-12" r="2.5" fill="#dc2626"/>`
          : `<line x1="-8" y1="0" x2="8" y2="0" stroke="#16a34a" stroke-width="2.4"/><circle cx="0" cy="-12" r="2.5" fill="#16a34a"/>`,
      );
    } else if (lowerDef.includes("xfmr") || lowerDef.includes("transformer") || lowerDef.includes("umec")) {
      const yd1 = String(effParams["YD1"] ?? "").toLowerCase();
      const yd2 = String(effParams["YD2"] ?? "").toLowerCase();
      if (yd1 || yd2) {
        const pGrp = yd1 === "1" || yd1.startsWith("d") ? "Δ" : "Y";
        const sGrp = yd2 === "0" || yd2.startsWith("y") ? "Y" : "Δ";
        overlays.push(
          `<text x="-9" y="3" text-anchor="middle" font-family="sans-serif" font-size="8" font-weight="700" fill="#0369a1">${pGrp}</text>`,
          `<text x="9" y="3" text-anchor="middle" font-family="sans-serif" font-size="8" font-weight="700" fill="#0369a1">${sGrp}</text>`,
        );
      }
    } else if (lowerDef.includes("slider") && effParams["Value"] !== undefined) {
      const v = Number(effParams["Value"]);
      const lo = Number(effParams["Min"] ?? 0);
      const hi = Number(effParams["Max"] ?? 100);
      if (Number.isFinite(v) && hi > lo) {
        const frac = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
        const cx = Math.round(-12 + frac * 24);
        overlays.push(`<circle cx="${cx}" cy="0" r="4.5" fill="#d97706"/>`);
      }
    }
    if (overlays.length > 0) {
      cleanroomSvg = cleanroomSvg.replace("</svg>", `${overlays.join("")}</svg>`);
    }
  }

  const vendorXml = !options?.cleanroomOnly ? defGraphic?.svgXml || defGraphic?.graphicsXml : undefined;
  const graphicXml = !isLowDetail ? vendorXml || cleanroomSvg : undefined;
  const parsedDef = graphicXml
    ? parseSvgXmlToMarkup(graphicXml, effParams, width, height, cellAngle, cmp.mirror ?? false, cleanDefn)
    : undefined;

  if (parsedDef) {
    hasCustomSvgDef = true;
    markup = parsedDef.markup;
    attrs = parsedDef.attrs;
  } else if (defn.includes("xfmr") || defn.includes("transformer")) {
    const defaultLeft = defn.includes("3p2w") ? -54 : -36;
    const defaultRight = 36;
    const p0x = cmp.ports?.[0]?.position?.x ?? defaultLeft;
    const p1x = cmp.ports?.[1]?.position?.x ?? defaultRight;
    const leftPortX = Math.min(p0x, p1x);
    const rightPortX = Math.max(p0x, p1x);
    const halfW = Math.max(36, Math.abs(leftPortX), Math.abs(rightPortX));
    width = halfW * 2;
    height = 52;
    const yd1 = String(cmp.parameters["YD1"] ?? "0").toLowerCase();
    const yd2 = String(cmp.parameters["YD2"] ?? "1").toLowerCase();
    const priGroup = yd1 === "1" || yd1.startsWith("d") ? "Δ" : "Y";
    const secGroup = yd2 === "0" || yd2.startsWith("y") ? "Y" : "Δ";
    markup = transformerGlyph({
      width,
      height,
      leftPortX,
      rightPortX,
      primaryGroup: priGroup,
      secondaryGroup: secGroup,
      label: displayLabel,
    });
  } else if (
    defn.includes("gen") ||
    defn.includes("source") ||
    defn.includes("sync_machine") ||
    defn.includes("ind_machine") ||
    defn.includes("dfig")
  ) {
    const portOffsetX = cmp.ports?.[0]?.position?.x ?? 36;
    const halfW = Math.max(36, Math.abs(portOffsetX));
    width = halfW * 2;
    height = 48;
    markup = generatorGlyph({ width, height, portOffsetX, label: displayLabel });
  } else if (defn.includes("fmu") || defn.includes("inverter") || defn.includes("ibr")) {
    const portOffsetX = cmp.ports?.[0]?.position?.x ?? -20;
    const modeRaw = String(cmp.parameters["control_mode"] ?? cmp.parameters["controlMode"] ?? "").toLowerCase();
    const badge = modeRaw === "grid_forming" ? "GFM" : defn.includes("bess") ? "BESS" : "IBR";
    width = 64;
    height = 48;
    markup = inverterIbrGlyph({ width, height, portOffsetX, badge, label: displayLabel });
  } else if (defn.includes("breaker") || defn.includes("switch")) {
    const statusStr = String(cmp.parameters["Status"] ?? cmp.parameters["status"] ?? "closed").toLowerCase();
    const p0x = Math.abs(cmp.ports?.[0]?.position?.x ?? 18);
    const halfW = Math.max(18, p0x);
    width = halfW * 2;
    height = 36;
    markup = breakerGlyph({
      width,
      height,
      isOpen: statusStr === "open" || statusStr === "0",
      label: displayLabel,
    });
  } else if (
    defn.includes("rlc") ||
    defn.includes("resistor") ||
    defn.includes("inductor") ||
    defn.includes("capacitor") ||
    defn.endsWith(":current_scaler")
  ) {
    const p0x = Math.abs(cmp.ports?.[0]?.position?.x ?? 18);
    const halfW = Math.max(18, p0x);
    width = halfW * 2;
    height = 36;
    const pKind = defn.includes("capacitor")
      ? "capacitor"
      : defn.includes("inductor")
        ? "inductor"
        : defn.includes("resistor") || defn.endsWith(":current_scaler")
          ? "resistor"
          : "rlc";
    const hasShuntC = cmp.parameters["C"] !== undefined || cmp.parameters["c"] !== undefined;
    markup = passiveBranchGlyph({ width, height, kind: pKind, hasShuntC, label: displayLabel });
  } else if (defn.includes("ground") || defn === "gnd" || defn.endsWith(":ground")) {
    width = 24;
    height = 36;
    markup = pscadGroundGlyph({ width, height, label: "" });
  } else if (defn.includes("fixed_load") || defn.endsWith(":load") || defn === "load") {
    width = 32;
    height = 36;
    markup = loadGlyph({ width, height, label: displayLabel });
  } else if (defn.includes("arrester") || defn.includes("mov")) {
    width = 36;
    height = 36;
    markup = surgeArresterGlyph({ width, height, label: displayLabel });
  } else if (defn.includes("tpflt") || defn.includes("fault")) {
    width = 36;
    height = 36;
    markup = faultGlyph({ width, height, label: displayLabel });
  } else if (defn.includes("vsc_pwm") || defn.includes("lcc_6pulse") || defn.includes("mmc")) {
    const badge = defn.includes("mmc") ? "MMC" : defn.includes("lcc") ? "LCC" : "VSC";
    markup = converterBridgeGlyph({ badge, label: displayLabel });
    width = 72;
    height = 60;
  } else if (defn.includes("tline") || defn.includes("cable")) {
    const p0x = Math.abs(cmp.ports?.[0]?.position?.x ?? 36);
    const halfW = Math.max(36, p0x);
    width = halfW * 2;
    height = 36;
    markup = transmissionLineGlyph({ width, height, isCable: defn.includes("cable"), label: displayLabel });
  } else if (defn.includes("pi_ctlr") || defn === "pi" || defn.endsWith(":pi")) {
    markup = csmfBlockGlyph({ kind: "pi", label: cleanName });
    width = 64;
    height = 42;
  } else if (defn.includes("realpole") || defn.includes("lag")) {
    markup = csmfBlockGlyph({ kind: "lag", label: cleanName });
    width = 64;
    height = 42;
  } else if (defn.includes("sum") || defn.endsWith(":add")) {
    markup = csmfBlockGlyph({ kind: "sum", label: cleanName });
    width = 44;
    height = 44;
  } else if (defn.includes("gain")) {
    markup = csmfBlockGlyph({ kind: "gain", label: cleanName });
    width = 52;
    height = 40;
  } else if (defn.includes("limit")) {
    markup = csmfBlockGlyph({ kind: "limit", label: cleanName });
    width = 64;
    height = 42;
  } else if (defn.includes("compar") || defn.includes("relay")) {
    markup = csmfBlockGlyph({ kind: "compar", label: cleanName });
    width = 64;
    height = 42;
  } else if (defn.includes("const")) {
    markup = csmfBlockGlyph({ kind: "const", label: cleanName });
    width = 64;
    height = 42;
  } else if (defn.includes("pll")) {
    markup = csmfBlockGlyph({ kind: "pll", label: displayLabel });
    width = 64;
    height = 42;
  } else if (defn.includes("pgb") || defn.includes("probe") || defn.includes("oscilloscope")) {
    markup = meterProbeGlyph({ kind: "pgb", label: String(cmp.parameters["Name"] ?? cmp.instanceName ?? "PGB") });
    width = 54;
    height = 34;
  } else if (defn.includes("multimeter") || defn.includes("voltmeter") || defn.includes("ammeter")) {
    const mKind = defn.includes("voltmeter") ? "voltmeter" : defn.includes("ammeter") ? "ammeter" : "multimeter";
    markup = meterProbeGlyph({
      kind: mKind,
      label: mKind === "voltmeter" ? "V" : mKind === "ammeter" ? "A" : "V/I/PQ",
    });
    width = 48;
    height = 44;
  } else if (
    defn.includes("datalabel") ||
    defn.includes("data_label") ||
    defn.includes("xnode") ||
    defn.includes("pin")
  ) {
    const isElec = defn.includes("xnode") || defn.includes("pin");
    markup = wirelessNetLabelGlyph({
      label: String(cmp.parameters["Name"] ?? cmp.parameters["name"] ?? cleanName),
      isElectrical: isElec,
    });
    width = 44;
    height = 24;
  }

  if (markup && cmp.mirror && !hasCustomSvgDef) {
    markup = mirrorBuiltinMarkupHoriz(markup, width);
  }

  return { width, height, markup, attrs, hasCustomSvgDef };
}
