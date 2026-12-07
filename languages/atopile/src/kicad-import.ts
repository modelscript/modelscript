// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/atopile — KiCad (`.kicad_pcb`) & Diode Zener (`.zen`) Reverse Importer.
 *
 * Self-contained reverse translator converting:
 *   1. KiCad `.kicad_pcb` S-expressions -> canonical `.ato` source (`kicadToAtopile`)
 *   2. Diode Zener `.zen` (Starlark) source -> canonical `.ato` source (`zenerToAtopile`)
 *
 * Emits explicit `TranslationLossReport` diagnostics detailing unmapped footprints,
 * approximated values, unrouted PCB layout constructs, dropped properties, and
 * unsupported dynamic Starlark constructs.
 */

// ── Public Types ──

export interface TranslationLossEntry {
  category:
    | "unmapped_footprint"
    | "dropped_property"
    | "approximated_value"
    | "unrouted_layout_detail"
    | "unsupported_construct";
  element: string;
  reason: string;
  severity: "warning" | "info";
}

export interface TranslationLossReport {
  fidelityScore: number;
  totalElements: number;
  lossCount: number;
  losses: TranslationLossEntry[];
}

export interface KiCadToAtopileResult {
  atopileSource: string;
  moduleName: string;
  componentCount: number;
  netCount: number;
  lossReport: TranslationLossReport;
}

export interface ZenerToAtopileResult {
  atopileSource: string;
  moduleName: string;
  componentCount: number;
  netCount: number;
  lossReport: TranslationLossReport;
}

export interface KiCadToAtopileOptions {
  moduleName?: string | undefined;
}

export interface ZenerToAtopileOptions {
  moduleName?: string | undefined;
}

// ── Internal Model & Shared Emitter ──

type ComponentArchetype = "Resistor" | "Capacitor" | "Inductor" | "LED" | "Diode" | "Component";

interface NormalizedPinConnection {
  pin: string;
  net: string;
}

interface NormalizedComponent {
  instName: string;
  archetype: ComponentArchetype;
  pins: string[];
  value?: string | undefined;
  footprint?: string | undefined;
  mpn?: string | undefined;
  connections: NormalizedPinConnection[];
}

const ATO_KEYWORDS = new Set([
  "module",
  "component",
  "interface",
  "signal",
  "pin",
  "new",
  "from",
  "import",
  "assert",
  "within",
  "to",
  "pass",
]);

function sanitizeIdentifier(raw: string, digitPrefix: string, used?: Set<string>): string {
  const trimmed = raw.trim();
  let cleaned = trimmed.replace(/[^A-Za-z0-9_]+/g, "_").replace(/_+$/g, "");
  if (!trimmed.startsWith("_")) {
    cleaned = cleaned.replace(/^_+/, "");
  }
  if (cleaned.length === 0) {
    cleaned = digitPrefix.replace(/_+$/, "") || "item";
  }
  if (/^[0-9]/.test(cleaned)) {
    cleaned = `${digitPrefix}${cleaned}`;
  }
  if (ATO_KEYWORDS.has(cleaned)) {
    cleaned = `${cleaned}_item`;
  }
  if (!used) return cleaned;

  let candidate = cleaned;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${cleaned}_${suffix}`;
    suffix++;
  }
  used.add(candidate);
  return candidate;
}

function escapeAtoString(raw: string): string {
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function inferComponentArchetype(
  refDes: string,
  footprint: string,
  value: string,
  padCount: number,
): ComponentArchetype {
  if (padCount > 2) return "Component";

  const prefixMatch = /^([A-Za-z]+)/.exec(refDes.trim());
  const prefix = prefixMatch?.[1]?.toUpperCase() ?? "";
  const fpUpper = footprint.toUpperCase();
  const valUpper = value.toUpperCase();

  if (
    prefix === "LED" ||
    prefix === "LD" ||
    (prefix === "D" && (fpUpper.includes("LED") || valUpper.includes("LED"))) ||
    fpUpper.includes("LED")
  ) {
    return "LED";
  }
  if (prefix === "R") return "Resistor";
  if (prefix === "C") return "Capacitor";
  if (prefix === "L") return "Inductor";
  if (prefix === "D") return "Diode";

  if (fpUpper.includes("RESISTOR") || /\bR_\d{4}\b/.test(fpUpper)) return "Resistor";
  if (fpUpper.includes("CAPACITOR") || /\bC_\d{4}\b/.test(fpUpper) || fpUpper.includes("CP_")) return "Capacitor";
  if (fpUpper.includes("INDUCTOR") || /\bL_\d{4}\b/.test(fpUpper)) return "Inductor";
  if (fpUpper.includes("DIODE") || fpUpper.includes("SOD-") || fpUpper.includes("DO-")) return "Diode";

  return "Component";
}

function buildLossReport(totalElements: number, losses: TranslationLossEntry[]): TranslationLossReport {
  let warningCount = 0;
  let infoCount = 0;
  for (const loss of losses) {
    if (loss.severity === "warning") warningCount++;
    else infoCount++;
  }
  const penalty = warningCount * 8 + infoCount * 3;
  const fidelityScore = losses.length === 0 ? 100 : Math.max(0, Math.min(100, Math.round(100 - penalty)));
  return {
    fidelityScore,
    totalElements: Math.max(totalElements, losses.length),
    lossCount: losses.length,
    losses,
  };
}

function emitAtopileSource(
  moduleName: string,
  signals: readonly string[],
  components: readonly NormalizedComponent[],
): string {
  const lines: string[] = [];
  const usedBlockNames = new Set<string>([moduleName]);
  const componentTypeByInst = new Map<string, string>();

  // Emit `component Component_<Inst>:` definitions for generic/multi-pin components
  // so that `parseAtopile`, `lintAtopile`, and `elaborateAtopile` preserve exact pinouts.
  for (const comp of components) {
    if (comp.archetype !== "Component") {
      componentTypeByInst.set(comp.instName, comp.archetype);
      continue;
    }
    const typeName = sanitizeIdentifier(`Component_${comp.instName}`, "Component_", usedBlockNames);
    componentTypeByInst.set(comp.instName, typeName);
    lines.push(`component ${typeName}:`);
    if (comp.pins.length === 0) {
      lines.push("    pass");
    } else {
      for (const pinName of comp.pins) {
        lines.push(`    pin ${pinName}`);
      }
    }
    lines.push("");
  }

  lines.push(`module ${moduleName}:`);

  if (signals.length === 0 && components.length === 0) {
    lines.push("    pass");
    return `${lines.join("\n")}\n`;
  }

  for (const sig of signals) {
    lines.push(`    signal ${sig}`);
  }
  if (signals.length > 0 && components.length > 0) {
    lines.push("");
  }

  for (const comp of components) {
    const typeName = componentTypeByInst.get(comp.instName) ?? comp.archetype;
    lines.push(`    ${comp.instName} = new ${typeName}`);
    if (comp.value !== undefined && comp.value.length > 0) {
      lines.push(`    ${comp.instName}.value = "${escapeAtoString(comp.value)}"`);
    }
    if (comp.footprint !== undefined && comp.footprint.length > 0) {
      lines.push(`    ${comp.instName}.footprint = "${escapeAtoString(comp.footprint)}"`);
    }
    if (comp.mpn !== undefined && comp.mpn.length > 0) {
      lines.push(`    ${comp.instName}.mpn = "${escapeAtoString(comp.mpn)}"`);
    }
  }

  const hasConnections = components.some((c) => c.connections.length > 0);
  if (hasConnections) {
    lines.push("");
    for (const comp of components) {
      for (const conn of comp.connections) {
        lines.push(`    ${comp.instName}.${conn.pin} ~ ${conn.net}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

// ── KiCad S-Expression Scanner ──

interface SExprAtom {
  kind: "atom";
  value: string;
  quoted: boolean;
}

interface SExprList {
  kind: "list";
  items: SExpr[];
}

type SExpr = SExprAtom | SExprList;

function parseSexpr(source: string): SExpr[] {
  const root: SExprList = { kind: "list", items: [] };
  const stack: SExprList[] = [root];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }

    if (ch === "(") {
      const list: SExprList = { kind: "list", items: [] };
      stack[stack.length - 1]!.items.push(list);
      stack.push(list);
      i++;
      continue;
    }

    if (ch === ")") {
      if (stack.length > 1) {
        stack.pop();
      }
      i++;
      continue;
    }

    if (ch === '"') {
      i++; // skip opening quote
      let str = "";
      while (i < len) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < len) {
          const next = source[i + 1]!;
          if (next === "n") str += "\n";
          else if (next === "r") str += "\r";
          else if (next === "t") str += "\t";
          else str += next;
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        str += c;
        i++;
      }
      stack[stack.length - 1]!.items.push({ kind: "atom", value: str, quoted: true });
      continue;
    }

    // Unquoted atom
    const start = i;
    while (i < len) {
      const c = source[i]!;
      if (c === "(" || c === ")" || c === '"' || c === " " || c === "\t" || c === "\n" || c === "\r") {
        break;
      }
      i++;
    }
    stack[stack.length - 1]!.items.push({
      kind: "atom",
      value: source.slice(start, i),
      quoted: false,
    });
  }

  return root.items;
}

function listHead(expr: SExpr): string | undefined {
  if (expr.kind !== "list" || expr.items.length === 0) return undefined;
  const first = expr.items[0]!;
  return first.kind === "atom" ? first.value : undefined;
}

function atomValue(expr: SExpr | undefined): string | undefined {
  return expr && expr.kind === "atom" ? expr.value : undefined;
}

function findChildList(parent: SExprList, head: string): SExprList | undefined {
  for (let i = 1; i < parent.items.length; i++) {
    const item = parent.items[i]!;
    if (item.kind === "list" && listHead(item) === head) {
      return item;
    }
  }
  return undefined;
}

interface ParsedKiCadFootprint {
  footprint: string;
  refDes: string;
  value: string;
  mpn: string;
  pads: Array<{ num: string; netId: number; netName: string }>;
  extraProperties: Array<{ key: string; value: string }>;
}

const STANDARD_KICAD_PROPERTIES = new Set([
  "reference",
  "value",
  "footprint",
  "mpn",
  "manufacturer_part_number",
  "manufacturer part number",
  "datasheet",
  "description",
  "ki_fp_filters",
  "ki_keywords",
  "ki_locked",
]);

function parseKiCadFootprint(fpList: SExprList): ParsedKiCadFootprint {
  const footprint = atomValue(fpList.items[1]) ?? "";
  let refDes = "";
  let value = "";
  let mpn = "";
  let resolvedFootprint = footprint;
  const pads: Array<{ num: string; netId: number; netName: string }> = [];
  const extraProperties: Array<{ key: string; value: string }> = [];

  for (let i = 1; i < fpList.items.length; i++) {
    const child = fpList.items[i]!;
    if (child.kind !== "list") continue;
    const head = listHead(child);

    if (head === "fp_text") {
      const kind = atomValue(child.items[1])?.toLowerCase();
      const textVal = atomValue(child.items[2]) ?? "";
      if (kind === "reference" && !refDes) refDes = textVal;
      else if (kind === "value" && !value) value = textVal;
    } else if (head === "property") {
      const propKey = atomValue(child.items[1]) ?? "";
      const propVal = atomValue(child.items[2]) ?? "";
      const lowerKey = propKey.toLowerCase();
      if (lowerKey === "reference") {
        refDes = propVal;
      } else if (lowerKey === "value") {
        value = propVal;
      } else if (
        lowerKey === "mpn" ||
        lowerKey === "manufacturer_part_number" ||
        lowerKey === "manufacturer part number"
      ) {
        mpn = propVal;
      } else if (lowerKey === "footprint") {
        if (!resolvedFootprint) resolvedFootprint = propVal;
      } else if (!STANDARD_KICAD_PROPERTIES.has(lowerKey) && propVal.trim().length > 0 && propVal.trim() !== "~") {
        extraProperties.push({ key: propKey, value: propVal });
      }
    } else if (head === "pad") {
      const padNum = atomValue(child.items[1]) ?? "";
      const netChild = findChildList(child, "net");
      const netIdRaw = atomValue(netChild?.items[1]);
      const netId = netIdRaw !== undefined ? Number.parseInt(netIdRaw, 10) : 0;
      const netName = atomValue(netChild?.items[2]) ?? "";
      pads.push({
        num: padNum,
        netId: Number.isFinite(netId) ? netId : 0,
        netName,
      });
    }
  }

  return {
    footprint: resolvedFootprint,
    refDes,
    value,
    mpn,
    pads,
    extraProperties,
  };
}

function mapTwoPinPadName(padNum: string, index: number): "p1" | "p2" {
  const upper = padNum.trim().toUpperCase();
  if (upper === "1" || upper === "A" || upper === "+" || upper === "ANODE" || upper === "P1") {
    return "p1";
  }
  if (upper === "2" || upper === "K" || upper === "C" || upper === "-" || upper === "CATHODE" || upper === "P2") {
    return "p2";
  }
  return index === 0 ? "p1" : "p2";
}

/**
 * Reverse-imports a KiCad `.kicad_pcb` S-expression board file into canonical
 * `@modelscript/atopile` `.ato` source with a structured `TranslationLossReport`.
 */
export function kicadToAtopile(kicadPcbSexpr: string, options?: KiCadToAtopileOptions): KiCadToAtopileResult {
  const topNodes = parseSexpr(kicadPcbSexpr);
  let boardNodes = topNodes;
  const kicadPcbRoot = topNodes.find((n): n is SExprList => n.kind === "list" && listHead(n) === "kicad_pcb");
  if (kicadPcbRoot) {
    boardNodes = kicadPcbRoot.items.slice(1);
  }

  let derivedTitle = "";
  const rawNetNames: string[] = [];
  const rawNetSeen = new Set<string>();
  const rawFootprints: ParsedKiCadFootprint[] = [];

  let segmentCount = 0;
  let viaCount = 0;
  let zoneCount = 0;
  let graphicCount = 0;

  const addRawNet = (netId: number, netName: string): void => {
    const trimmed = netName.trim();
    if (netId === 0 || trimmed.length === 0) return;
    if (!rawNetSeen.has(trimmed)) {
      rawNetSeen.add(trimmed);
      rawNetNames.push(trimmed);
    }
  };

  for (const node of boardNodes) {
    if (node.kind !== "list") continue;
    const head = listHead(node);

    if (head === "title_block") {
      const titleNode = findChildList(node, "title");
      const title = atomValue(titleNode?.items[1]);
      if (title && title.trim().length > 0) {
        derivedTitle = title.trim();
      }
    } else if (head === "net") {
      const idStr = atomValue(node.items[1]) ?? "0";
      const netId = Number.parseInt(idStr, 10);
      const netName = atomValue(node.items[2]) ?? "";
      addRawNet(Number.isFinite(netId) ? netId : 0, netName);
    } else if (head === "footprint" || head === "module") {
      const fp = parseKiCadFootprint(node);
      rawFootprints.push(fp);
      for (const pad of fp.pads) {
        addRawNet(pad.netId, pad.netName);
      }
    } else if (head === "segment" || head === "arc") {
      segmentCount++;
    } else if (head === "via") {
      viaCount++;
    } else if (head === "zone") {
      zoneCount++;
    } else if (
      head === "gr_text" ||
      head === "gr_line" ||
      head === "gr_rect" ||
      head === "gr_circle" ||
      head === "gr_arc" ||
      head === "gr_poly"
    ) {
      graphicCount++;
    }
  }

  const moduleName = sanitizeIdentifier(options?.moduleName ?? (derivedTitle || "KiCadBoard"), "Mod_");

  const usedSignals = new Set<string>();
  const rawNetToSignal = new Map<string, string>();
  const signals: string[] = [];

  for (const rawNet of rawNetNames) {
    const sig = sanitizeIdentifier(rawNet, "net_", usedSignals);
    rawNetToSignal.set(rawNet, sig);
    signals.push(sig);
  }

  const usedInstances = new Set<string>(signals);
  const losses: TranslationLossEntry[] = [];
  const components: NormalizedComponent[] = [];

  for (let idx = 0; idx < rawFootprints.length; idx++) {
    const fp = rawFootprints[idx]!;
    const rawRef = fp.refDes.trim() || `COMP${idx + 1}`;
    const instName = sanitizeIdentifier(rawRef, "comp_", usedInstances);

    // Collect distinct non-empty pad entries
    const uniquePads: Array<{ num: string; netName: string }> = [];
    const seenPadNums = new Set<string>();
    for (const pad of fp.pads) {
      const pNum = pad.num.trim();
      const connected = pad.netId !== 0 && pad.netName.trim().length > 0;
      if (pNum.length === 0 && !connected) continue;
      const effectiveNum = pNum.length > 0 ? pNum : String(uniquePads.length + 1);
      if (seenPadNums.has(effectiveNum)) continue;
      seenPadNums.add(effectiveNum);
      uniquePads.push({
        num: effectiveNum,
        netName: connected ? pad.netName.trim() : "",
      });
    }

    const connectedPadCount = uniquePads.filter((p) => p.netName.length > 0).length;
    const effectivePadCount = Math.max(uniquePads.length, connectedPadCount);
    const archetype = inferComponentArchetype(rawRef, fp.footprint, fp.value, effectivePadCount);

    const rawVal = fp.value.trim();
    const hasValidValue = rawVal.length > 0 && rawVal !== "~";
    if (!hasValidValue) {
      losses.push({
        category: "approximated_value",
        element: rawRef,
        reason: `Component '${rawRef}' is missing an explicit electrical value (got '${rawVal || "<empty>"}').`,
        severity: "warning",
      });
    }

    if (archetype === "Component") {
      losses.push({
        category: "unmapped_footprint",
        element: rawRef,
        reason: `Footprint '${fp.footprint || "<unspecified>"}' for '${rawRef}' does not map to a 2-pin primitive; emitted generic Component.`,
        severity: "warning",
      });
    }

    for (const extra of fp.extraProperties) {
      losses.push({
        category: "dropped_property",
        element: `${rawRef}.${extra.key}`,
        reason: `KiCad footprint property '${extra.key}'='${extra.value}' has no direct '.ato' field.`,
        severity: "info",
      });
    }

    const pins: string[] = [];
    const connections: NormalizedPinConnection[] = [];

    if (archetype === "Component") {
      const usedPins = new Set<string>();
      for (const pad of uniquePads) {
        const pinName = sanitizeIdentifier(`pin_${pad.num}`, "pin_", usedPins);
        pins.push(pinName);
        if (pad.netName.length > 0) {
          const sig = rawNetToSignal.get(pad.netName);
          if (sig) {
            connections.push({ pin: pinName, net: sig });
          }
        }
      }
    } else {
      pins.push("p1", "p2");
      const usedTwoPins = new Set<"p1" | "p2">();
      for (let pIdx = 0; pIdx < uniquePads.length; pIdx++) {
        const pad = uniquePads[pIdx]!;
        if (pad.netName.length === 0) continue;
        const sig = rawNetToSignal.get(pad.netName);
        if (!sig) continue;
        let targetPin = mapTwoPinPadName(pad.num, pIdx);
        if (usedTwoPins.has(targetPin)) {
          targetPin = targetPin === "p1" ? "p2" : "p1";
        }
        usedTwoPins.add(targetPin);
        connections.push({ pin: targetPin, net: sig });
      }
    }

    components.push({
      instName,
      archetype,
      pins,
      ...(hasValidValue ? { value: rawVal } : {}),
      ...(fp.footprint.trim().length > 0 ? { footprint: fp.footprint.trim() } : {}),
      ...(fp.mpn.trim().length > 0 ? { mpn: fp.mpn.trim() } : {}),
      connections,
    });
  }

  // Record layout-only constructs that cannot be represented in `.ato` netlist code
  let layoutGroups = 0;
  if (segmentCount > 0) {
    layoutGroups++;
    losses.push({
      category: "unrouted_layout_detail",
      element: "segment",
      reason: `Dropped ${segmentCount} routed copper trace segment(s) during PCB-to-atopile reverse import.`,
      severity: "info",
    });
  }
  if (viaCount > 0) {
    layoutGroups++;
    losses.push({
      category: "unrouted_layout_detail",
      element: "via",
      reason: `Dropped ${viaCount} PCB via(s) during PCB-to-atopile reverse import.`,
      severity: "info",
    });
  }
  if (zoneCount > 0) {
    layoutGroups++;
    losses.push({
      category: "unrouted_layout_detail",
      element: "zone",
      reason: `Dropped ${zoneCount} copper pour zone(s) during PCB-to-atopile reverse import.`,
      severity: "info",
    });
  }
  if (graphicCount > 0) {
    layoutGroups++;
    losses.push({
      category: "unrouted_layout_detail",
      element: "gr_graphics",
      reason: `Dropped ${graphicCount} board graphic primitive(s) (gr_text/gr_line/etc.) during reverse import.`,
      severity: "info",
    });
  }

  const atopileSource = emitAtopileSource(moduleName, signals, components);
  const lossReport = buildLossReport(components.length + signals.length + layoutGroups, losses);

  return {
    atopileSource,
    moduleName,
    componentCount: components.length,
    netCount: signals.length,
    lossReport,
  };
}

// ── Diode Zener (.zen / Starlark) Bridge ──

interface StarlarkStatement {
  text: string;
  indent: number;
  line: number;
}

function splitStarlarkStatements(source: string): StarlarkStatement[] {
  const statements: StarlarkStatement[] = [];
  const len = source.length;
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let current = "";
  let currentIndent = 0;
  let currentStartLine = 1;
  let atLineStart = true;
  let line = 1;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      statements.push({ text: trimmed, indent: currentIndent, line: currentStartLine });
    }
    current = "";
  };

  while (i < len) {
    const ch = source[i]!;

    // Track leading indentation of a new logical statement
    if (atLineStart && current.length === 0) {
      let ind = 0;
      while (i < len && (source[i] === " " || source[i] === "\t")) {
        ind += source[i] === "\t" ? 4 : 1;
        i++;
      }
      if (i >= len) break;
      if (source[i] === "\n" || source[i] === "\r") {
        if (source[i] === "\r" && source[i + 1] === "\n") i++;
        i++;
        line++;
        continue;
      }
      if (source[i] === "#") {
        while (i < len && source[i] !== "\n") i++;
        continue;
      }
      currentIndent = ind;
      currentStartLine = line;
      atLineStart = false;
      continue;
    }

    // Comments outside strings
    if (ch === "#") {
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    // String literals (single, double, or triple quoted)
    if (ch === '"' || ch === "'") {
      const triple = source.slice(i, i + 3) === ch.repeat(3);
      const quote = triple ? ch.repeat(3) : ch;
      current += quote;
      i += quote.length;
      while (i < len) {
        if (triple) {
          if (source.slice(i, i + 3) === quote) {
            current += quote;
            i += 3;
            break;
          }
          if (source[i] === "\n") line++;
          current += source[i]!;
          i++;
        } else {
          const sc = source[i]!;
          if (sc === "\\" && i + 1 < len) {
            current += sc + source[i + 1]!;
            i += 2;
            continue;
          }
          current += sc;
          i++;
          if (sc === "\n") line++;
          if (sc === quote) break;
        }
      }
      continue;
    }

    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;

    const atTopDepth = parenDepth === 0 && bracketDepth === 0 && braceDepth === 0;

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && source[i + 1] === "\n") i++;
      i++;
      line++;
      if (atTopDepth) {
        flush();
        atLineStart = true;
      } else {
        current += " ";
      }
      continue;
    }

    if (ch === ";" && atTopDepth) {
      i++;
      flush();
      continue;
    }

    current += ch;
    i++;
  }

  flush();
  return statements;
}

function splitTopLevel(input: string, separator: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"' || ch === "'") {
      const triple = input.slice(i, i + 3) === ch.repeat(3);
      const quote = triple ? ch.repeat(3) : ch;
      i += quote.length;
      while (i < input.length) {
        if (triple) {
          if (input.slice(i, i + 3) === quote) {
            i += 3;
            break;
          }
          i++;
        } else {
          if (input[i] === "\\" && i + 1 < input.length) {
            i += 2;
            continue;
          }
          const c = input[i]!;
          i++;
          if (c === quote) break;
        }
      }
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;

    if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      input.slice(i, i + separator.length) === separator
    ) {
      parts.push(input.slice(start, i).trim());
      i += separator.length;
      start = i;
      continue;
    }
    i++;
  }

  const tail = input.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function unquoteStarlark(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if ((s.startsWith('"""') && s.endsWith('"""')) || (s.startsWith("'''") && s.endsWith("'''"))) {
    return s.slice(3, -3);
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  }
  return undefined;
}

interface ParsedCall {
  callee: string;
  positional: string[];
  kwargs: Record<string, string>;
}

function parseStarlarkCall(expr: string): ParsedCall | undefined {
  const m = /^([A-Za-z_][A-Za-z0-9_.]*)\s*\(([\s\S]*)\)$/.exec(expr.trim());
  if (!m) return undefined;
  const callee = m[1]!;
  const body = m[2]!.trim();
  const positional: string[] = [];
  const kwargs: Record<string, string> = {};

  if (body.length === 0) return { callee, positional, kwargs };

  const args = splitTopLevel(body, ",");
  for (const arg of args) {
    const eqParts = splitTopLevel(arg, "=");
    if (eqParts.length >= 2 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(eqParts[0]!)) {
      kwargs[eqParts[0]!] = eqParts.slice(1).join("=").trim();
    } else {
      positional.push(arg);
    }
  }
  return { callee, positional, kwargs };
}

function parseStarlarkDict(expr: string): Array<[string, string]> {
  const s = expr.trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return [];
  const inner = s.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const entries = splitTopLevel(inner, ",");
  const result: Array<[string, string]> = [];
  for (const entry of entries) {
    const kv = splitTopLevel(entry, ":");
    if (kv.length < 2) continue;
    const rawKey = unquoteStarlark(kv[0]) ?? kv[0]!.trim();
    const valExpr = kv.slice(1).join(":").trim();
    if (rawKey.length > 0 && valExpr.length > 0) {
      result.push([rawKey, valExpr]);
    }
  }
  return result;
}

function containsStarlarkComprehension(expr: string): boolean {
  // Scan outside string literals for `[... for ... in ...]` or `{... for ... in ...}`
  let stripped = "";
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === '"' || ch === "'") {
      const triple = expr.slice(i, i + 3) === ch.repeat(3);
      const quote = triple ? ch.repeat(3) : ch;
      i += quote.length;
      while (i < expr.length) {
        if (triple) {
          if (expr.slice(i, i + 3) === quote) {
            i += 3;
            break;
          }
          i++;
        } else {
          if (expr[i] === "\\" && i + 1 < expr.length) {
            i += 2;
            continue;
          }
          const c = expr[i]!;
          i++;
          if (c === quote) break;
        }
      }
      stripped += '""';
      continue;
    }
    stripped += ch;
    i++;
  }
  return /[[{][^\]}]*\bfor\b[^\]}]*\bin\b[^\]}]*[\]}]/.test(stripped);
}

const ZENER_PRIMITIVE_TYPES = new Set<ComponentArchetype>(["Resistor", "Capacitor", "Inductor", "LED", "Diode"]);

const RESERVED_PIN_NAMES = new Set(["value", "footprint", "mpn"]);

/**
 * Reverse-imports a Diode Zener (`.zen`, Starlark-based) hardware description
 * into canonical `@modelscript/atopile` `.ato` source with a `TranslationLossReport`.
 */
export function zenerToAtopile(zenerSource: string, options?: ZenerToAtopileOptions): ZenerToAtopileResult {
  const statements = splitStarlarkStatements(zenerSource);
  const losses: TranslationLossEntry[] = [];

  let derivedModuleName = "";
  const usedSignals = new Set<string>();
  const signals: string[] = [];
  const rawNetToSignal = new Map<string, string>();
  const varToSignal = new Map<string, string>();

  const ensureSignal = (rawName: string): string => {
    const trimmed = rawName.trim();
    const existing = rawNetToSignal.get(trimmed);
    if (existing) return existing;
    const sig = sanitizeIdentifier(trimmed, "net_", usedSignals);
    rawNetToSignal.set(trimmed, sig);
    signals.push(sig);
    return sig;
  };

  const resolveNetExpr = (expr: string): string => {
    const unquoted = unquoteStarlark(expr);
    if (unquoted !== undefined) {
      return ensureSignal(unquoted);
    }
    const trimmed = expr.trim();
    const mapped = varToSignal.get(trimmed);
    if (mapped) return mapped;
    const sig = ensureSignal(trimmed);
    varToSignal.set(trimmed, sig);
    return sig;
  };

  interface PendingZenerComp {
    rawName: string;
    archetype: ComponentArchetype;
    value?: string | undefined;
    footprint?: string | undefined;
    mpn?: string | undefined;
    pins: string[];
    connections: Array<{ pin: string; net: string }>;
    extraKwargs: Array<{ key: string; value: string }>;
  }

  const pendingComps: PendingZenerComp[] = [];
  let autoCompSeq = 1;
  let skipBlockIndent: number | null = null;

  for (const stmt of statements) {
    if (skipBlockIndent !== null) {
      if (stmt.indent > skipBlockIndent) {
        continue;
      }
      skipBlockIndent = null;
    }

    const text = stmt.text;

    // Detect unsupported Starlark control flow / module constructs
    if (/^for\s+/.test(text)) {
      losses.push({
        category: "unsupported_construct",
        element: `line ${stmt.line}: ${text.slice(0, 48)}`,
        reason: "Dynamic Starlark 'for' loop cannot be directly represented in static '.ato' syntax.",
        severity: "warning",
      });
      if (text.endsWith(":")) skipBlockIndent = stmt.indent;
      continue;
    }
    if (/^(?:if|elif|else)\b/.test(text)) {
      losses.push({
        category: "unsupported_construct",
        element: `line ${stmt.line}: ${text.slice(0, 48)}`,
        reason: "Conditional Starlark 'if/else' branch cannot be statically evaluated in '.ato' translation.",
        severity: "warning",
      });
      if (text.endsWith(":")) skipBlockIndent = stmt.indent;
      continue;
    }
    if (/^def\s+/.test(text)) {
      losses.push({
        category: "unsupported_construct",
        element: `line ${stmt.line}: ${text.slice(0, 48)}`,
        reason: "Starlark function definition 'def' has no direct '.ato' equivalent.",
        severity: "warning",
      });
      if (text.endsWith(":")) skipBlockIndent = stmt.indent;
      continue;
    }
    if (/^load\s*\(/.test(text)) {
      losses.push({
        category: "unsupported_construct",
        element: `line ${stmt.line}: ${text.slice(0, 48)}`,
        reason: "External Starlark 'load(...)' dependency import was not resolved.",
        severity: "warning",
      });
      continue;
    }
    if (containsStarlarkComprehension(text)) {
      losses.push({
        category: "unsupported_construct",
        element: `line ${stmt.line}: ${text.slice(0, 48)}`,
        reason: "Starlark list/dict comprehension cannot be expanded statically into '.ato'.",
        severity: "warning",
      });
      continue;
    }

    // Assignment or bare expression
    let lhsVar: string | undefined;
    let rhsExpr = text;
    const assignEq = splitTopLevel(text, "=");
    if (assignEq.length >= 2 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(assignEq[0]!)) {
      lhsVar = assignEq[0]!;
      rhsExpr = assignEq.slice(1).join("=").trim();
    }

    if (lhsVar === "module_name") {
      const val = unquoteStarlark(rhsExpr);
      if (val) derivedModuleName = val;
      continue;
    }

    const call = parseStarlarkCall(rhsExpr);
    if (!call) continue;

    if (call.callee === "Module") {
      const modName = unquoteStarlark(call.kwargs["name"] ?? call.positional[0]);
      if (modName) derivedModuleName = modName;
      continue;
    }

    if (call.callee === "Net" || call.callee === "Power" || call.callee === "Ground") {
      const explicitName = unquoteStarlark(call.kwargs["name"] ?? call.positional[0]);
      const rawNet = explicitName ?? lhsVar ?? `${call.callee.toLowerCase()}_net`;
      const sig = ensureSignal(rawNet);
      if (lhsVar) {
        varToSignal.set(lhsVar, sig);
      }
      continue;
    }

    if (call.callee === "io") {
      const explicitName = unquoteStarlark(call.kwargs["name"] ?? call.positional[0]);
      const rawNet = explicitName ?? lhsVar ?? "io_net";
      const sig = ensureSignal(rawNet);
      if (lhsVar) {
        varToSignal.set(lhsVar, sig);
      }
      continue;
    }

    if (ZENER_PRIMITIVE_TYPES.has(call.callee as ComponentArchetype)) {
      const archetype = call.callee as ComponentArchetype;
      const explicitName = unquoteStarlark(call.kwargs["name"] ?? call.positional[0]);
      const rawName = explicitName ?? lhsVar ?? `${archetype.charAt(0)}${autoCompSeq++}`;
      const value = unquoteStarlark(
        call.kwargs["value"] ?? call.kwargs["resistance"] ?? call.kwargs["capacitance"] ?? call.kwargs["inductance"],
      );
      const footprint = unquoteStarlark(call.kwargs["footprint"] ?? call.kwargs["package"]);
      const mpn = unquoteStarlark(call.kwargs["mpn"]);

      const p1Expr =
        call.kwargs["P1"] ?? call.kwargs["p1"] ?? call.kwargs["A"] ?? call.kwargs["anode"] ?? call.kwargs["1"];
      const p2Expr =
        call.kwargs["P2"] ??
        call.kwargs["p2"] ??
        call.kwargs["K"] ??
        call.kwargs["C"] ??
        call.kwargs["cathode"] ??
        call.kwargs["2"];

      const connections: Array<{ pin: string; net: string }> = [];
      if (p1Expr) connections.push({ pin: "p1", net: resolveNetExpr(p1Expr) });
      if (p2Expr) connections.push({ pin: "p2", net: resolveNetExpr(p2Expr) });

      const knownPrimKeys = new Set([
        "name",
        "value",
        "resistance",
        "capacitance",
        "inductance",
        "footprint",
        "package",
        "mpn",
        "P1",
        "p1",
        "P2",
        "p2",
        "A",
        "anode",
        "K",
        "C",
        "cathode",
        "1",
        "2",
      ]);
      const extraKwargs: Array<{ key: string; value: string }> = [];
      for (const [k, v] of Object.entries(call.kwargs)) {
        if (!knownPrimKeys.has(k)) {
          extraKwargs.push({ key: k, value: v });
        }
      }

      pendingComps.push({
        rawName,
        archetype,
        value,
        footprint,
        mpn,
        pins: ["p1", "p2"],
        connections,
        extraKwargs,
      });
      continue;
    }

    if (call.callee === "Component") {
      const explicitName = unquoteStarlark(call.kwargs["name"] ?? call.positional[0]);
      const rawName = explicitName ?? lhsVar ?? `U${autoCompSeq++}`;
      const footprint = unquoteStarlark(call.kwargs["footprint"] ?? call.kwargs["package"]);
      const value = unquoteStarlark(call.kwargs["value"]);
      const mpn = unquoteStarlark(call.kwargs["mpn"]);

      const pins: string[] = [];
      const connections: Array<{ pin: string; net: string }> = [];
      const usedPins = new Set<string>();
      const pinsExpr = call.kwargs["pins"];
      if (pinsExpr) {
        const entries = parseStarlarkDict(pinsExpr);
        for (const [rawPin, netExpr] of entries) {
          const basePin = /^\d/.test(rawPin.trim())
            ? `pin_${rawPin.trim()}`
            : RESERVED_PIN_NAMES.has(rawPin.trim())
              ? `pin_${rawPin.trim()}`
              : rawPin.trim();
          const pinName = sanitizeIdentifier(basePin, "pin_", usedPins);
          pins.push(pinName);
          connections.push({ pin: pinName, net: resolveNetExpr(netExpr) });
        }
      }

      const knownCompKeys = new Set(["name", "footprint", "package", "value", "mpn", "pins"]);
      const extraKwargs: Array<{ key: string; value: string }> = [];
      for (const [k, v] of Object.entries(call.kwargs)) {
        if (!knownCompKeys.has(k)) {
          extraKwargs.push({ key: k, value: v });
        }
      }

      pendingComps.push({
        rawName,
        archetype: "Component",
        value,
        footprint,
        mpn,
        pins,
        connections,
        extraKwargs,
      });
    }
  }

  const moduleName = sanitizeIdentifier(options?.moduleName ?? (derivedModuleName || "ZenerModule"), "Mod_");
  const usedInstances = new Set<string>(signals);
  const components: NormalizedComponent[] = [];

  for (const comp of pendingComps) {
    const instName = sanitizeIdentifier(comp.rawName, "comp_", usedInstances);
    const hasValidValue = comp.value !== undefined && comp.value.trim().length > 0 && comp.value.trim() !== "~";
    if (!hasValidValue) {
      losses.push({
        category: "approximated_value",
        element: comp.rawName,
        reason: `Zener component '${comp.rawName}' has no explicit value.`,
        severity: "warning",
      });
    }
    if (comp.archetype === "Component" && (!comp.footprint || comp.footprint.trim().length === 0)) {
      losses.push({
        category: "unmapped_footprint",
        element: comp.rawName,
        reason: `Zener generic Component '${comp.rawName}' has no explicit footprint.`,
        severity: "warning",
      });
    }
    for (const extra of comp.extraKwargs) {
      losses.push({
        category: "dropped_property",
        element: `${comp.rawName}.${extra.key}`,
        reason: `Zener keyword argument '${extra.key}=${extra.value}' has no direct '.ato' field.`,
        severity: "info",
      });
    }

    components.push({
      instName,
      archetype: comp.archetype,
      pins: comp.pins,
      ...(hasValidValue ? { value: comp.value!.trim() } : {}),
      ...(comp.footprint && comp.footprint.trim().length > 0 ? { footprint: comp.footprint.trim() } : {}),
      ...(comp.mpn && comp.mpn.trim().length > 0 ? { mpn: comp.mpn.trim() } : {}),
      connections: comp.connections,
    });
  }

  const atopileSource = emitAtopileSource(moduleName, signals, components);
  const lossReport = buildLossReport(components.length + signals.length, losses);

  return {
    atopileSource,
    moduleName,
    componentCount: components.length,
    netCount: signals.length,
    lossReport,
  };
}
