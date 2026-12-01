// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Field-aware Hover documentation, Completions, and Inlay Hints for PSS/E `.raw` and `.dyr` documents.
 */

import type { UnifiedWorkspace } from "@modelscript/runtime";
import { findCompanionPsseDyr, findCompanionPsseRaw } from "../builtins.js";
import { DYR_MODEL_SCHEMAS, isLikelyDyrContent, parseDyr } from "../parser/dyr-parser.js";
import {
  getCachedCstDoc,
  getCachedRawParse,
  getColumnIndexAtCursor,
  getSpaceSeparatedTokenIndexAtCursor,
  spanToRange,
} from "./cache-and-utils.js";
import type { LspCompletionItem, LspHover, LspInlayHint, LspPosition, LspRange } from "./types.js";

const BUS_FIELD_DOCS: readonly string[] = [
  "I — Bus number (1 to 999997)",
  "NAME — Alphanumeric bus identifier (up to 12 chars)",
  "BASKV — Bus base voltage in kV",
  "IDE — Bus type code (1 = PQ Load, 2 = PV Generator, 3 = Swing/Slack, 4 = Isolated)",
  "AREA — Area number",
  "ZONE — Loss zone number",
  "OWNER — Owner number",
  "VM — Bus voltage magnitude in p.u.",
  "VA — Bus voltage phase angle in degrees",
  "NVHI — Normal high voltage limit (p.u.)",
  "NVLO — Normal low voltage limit (p.u.)",
  "EVHI — Emergency high voltage limit (p.u.)",
  "EVLO — Emergency low voltage limit (p.u.)",
];

const LOAD_FIELD_DOCS: readonly string[] = [
  "I — Bus number where load is connected",
  "ID — Two-character load circuit identifier",
  "STATUS — Load in-service status (1 = in-service, 0 = out-of-service)",
  "AREA — Area number",
  "ZONE — Zone number",
  "PL — Constant power active load (MW)",
  "QL — Constant power reactive load (Mvar)",
  "IP — Constant current active load (MW at 1.0 p.u. V)",
  "IQ — Constant current reactive load (Mvar at 1.0 p.u. V)",
  "YP — Constant admittance active load (MW at 1.0 p.u. V)",
  "YQ — Constant admittance reactive load (Mvar at 1.0 p.u. V)",
  "OWNER — Owner number",
  "SCALE — Load scaling flag",
  "INTRPT — Interruptible load flag",
];

const GEN_FIELD_DOCS: readonly string[] = [
  "I — Generator terminal bus number",
  "ID — Machine circuit identifier",
  "PG — Active power output (MW)",
  "QG — Reactive power output (Mvar)",
  "QT — Maximum reactive power limit Qmax (Mvar)",
  "QB — Minimum reactive power limit Qmin (Mvar)",
  "VS — Regulated voltage setpoint (p.u.)",
  "IREG — Remote regulated bus number (0 = terminal bus)",
  "MBASE — Machine MVA base (MVA)",
  "ZR — Machine armature resistance R_a (p.u. on MBASE)",
  "ZX — Machine unsaturated subtransient/transient reactance X'_d (p.u. on MBASE)",
  "RT — Step-up transformer resistance (p.u.)",
  "XT — Step-up transformer reactance (p.u.)",
  "GTAP — Step-up transformer off-nominal turns ratio",
  "STAT — Machine status (1 = online, 0 = offline)",
  "RMPCT — Percent of total Mvar required to hold voltage at bus",
  "PT — Maximum active power output Pmax (MW)",
  "PB — Minimum active power output Pmin (MW)",
];

const BRANCH_FIELD_DOCS: readonly string[] = [
  "I — Branch FROM bus number",
  "J — Branch TO bus number",
  "CKT — Parallel circuit identifier",
  "R — Positive-sequence series resistance (p.u.)",
  "X — Positive-sequence series reactance (p.u.)",
  "B — Total line charging susceptance (p.u.)",
  "RATEA — Normal thermal rating Rate A (MVA)",
  "RATEB — Emergency thermal rating Rate B (MVA)",
  "RATEC — Contingency thermal rating Rate C (MVA)",
  "GI — Line shunt conductance at FROM bus (p.u.)",
  "BI — Line shunt susceptance at FROM bus (p.u.)",
  "GJ — Line shunt conductance at TO bus (p.u.)",
  "BJ — Line shunt susceptance at TO bus (p.u.)",
  "ST — Branch status (1 = closed/in-service, 0 = open)",
  "MET — Metered end flag (1 = FROM bus, 2 = TO bus)",
  "LEN — Line length",
];

const HEADER_FIELD_DOCS: readonly string[] = [
  "IC — Case change code (0 = base case, 1 = add data to working case)",
  "SBASE — System MVA base (typically 100.0 MVA)",
  "REV — PSS/E Raw Data File format revision number (e.g. 33, 34, 35)",
  "XFRRAT — Transformer rating units code (0 = MVA, >0 = current)",
  "NXFRAT — Non-transformer branch rating units code (0 = MVA, >0 = current)",
  "BASFRQ — System nominal base frequency in Hz (60.0 or 50.0 Hz)",
];

const FIXED_SHUNT_FIELD_DOCS: readonly string[] = [
  "I — Bus number where fixed shunt is connected",
  "ID — Two-character shunt circuit identifier",
  "STATUS — Shunt status (1 = in-service, 0 = out-of-service)",
  "GL — Active shunt conductance to ground in MW at V = 1.0 p.u.",
  "BL — Reactive shunt susceptance in Mvar at V = 1.0 p.u. (+ = capacitor, - = reactor)",
];

const XFMR_LINE_FIELD_DOCS: readonly (readonly string[])[] = [
  [
    "I — Winding 1 bus number",
    "J — Winding 2 bus number",
    "K — Winding 3 bus number (0 for two-winding transformer)",
    "CKT — Circuit identifier",
    "CW — Winding data I/O code (1 = off-nominal turns ratio in p.u. of bus base kV, 2 = winding voltage in kV)",
    "CZ — Impedance data I/O code (1 = p.u. on system MVA base, 2 = p.u. on winding MVA base, 3 = load loss in W & |Z|)",
    "CM — Magnetizing admittance I/O code (1 = p.u. on system base, 2 = no-load loss in W & exciting current)",
    "MAG1 — Magnetizing conductance G_m (p.u. or W)",
    "MAG2 — Magnetizing susceptance B_m (p.u. or p.u. current)",
    "NMETR — Non-metered end code (1 = winding 1, 2 = winding 2)",
    "NAME — Alphanumeric transformer name",
    "STAT — Transformer status (1 = in-service, 0 = out-of-service)",
  ],
  [
    "R1-2 — Winding 1 to 2 leakage resistance (p.u.)",
    "X1-2 — Winding 1 to 2 leakage reactance (p.u.)",
    "SBASE1-2 — Winding 1 to 2 MVA base (MVA)",
    "R2-3 — Winding 2 to 3 leakage resistance (p.u., 3-winding only)",
    "X2-3 — Winding 2 to 3 leakage reactance (p.u., 3-winding only)",
    "SBASE2-3 — Winding 2 to 3 MVA base (MVA, 3-winding only)",
    "R3-1 — Winding 3 to 1 leakage resistance (p.u., 3-winding only)",
    "X3-1 — Winding 3 to 1 leakage reactance (p.u., 3-winding only)",
    "SBASE3-1 — Winding 3 to 1 MVA base (MVA, 3-winding only)",
    "VMSTAR — Star-point bus voltage magnitude (p.u., 3-winding only)",
    "ANSTAR — Star-point bus voltage angle (deg, 3-winding only)",
  ],
  [
    "WINDV1 — Winding 1 off-nominal turns ratio (p.u. or kV)",
    "NOMV1 — Winding 1 nominal voltage in kV (0.0 = bus base kV)",
    "ANG1 — Winding 1 phase shift angle in degrees",
    "RATA1 — Winding 1 normal thermal rating Rate A (MVA)",
    "RATB1 — Winding 1 emergency thermal rating Rate B (MVA)",
    "RATC1 — Winding 1 contingency thermal rating Rate C (MVA)",
    "COD1 — Winding 1 tap/phase control mode (0 = fixed, 1 = voltage control, 2 = Mvar control, 3 = MW phase shifter)",
    "CONT1 — Controlled bus number for Winding 1 tap changer",
    "RMA1 — Upper tap ratio / phase shift limit",
    "RMI1 — Lower tap ratio / phase shift limit",
    "VMA1 — Upper regulated voltage / flow band limit",
    "VMI1 — Lower regulated voltage / flow band limit",
    "NTP1 — Number of tap positions (e.g. 33)",
    "TAB1 — Transformer impedance correction table number",
    "CR1 — Load drop compensation resistance (p.u.)",
    "CX1 — Load drop compensation reactance (p.u.)",
  ],
  [
    "WINDV2 — Winding 2 off-nominal turns ratio (p.u. or kV)",
    "NOMV2 — Winding 2 nominal voltage in kV (0.0 = bus base kV)",
  ],
  [
    "WINDV3 — Winding 3 off-nominal turns ratio (p.u. or kV)",
    "NOMV3 — Winding 3 nominal voltage in kV (0.0 = bus base kV)",
    "ANG3 — Winding 3 phase shift angle in degrees",
    "RATA3 — Winding 3 normal thermal rating Rate A (MVA)",
    "RATB3 — Winding 3 emergency thermal rating Rate B (MVA)",
    "RATC3 — Winding 3 contingency thermal rating Rate C (MVA)",
  ],
];

const AREA_FIELD_DOCS: readonly string[] = [
  "I — Area number (1 to 9999)",
  "ISW — Area slack bus number for area interchange control",
  "PDES — Desired net area interchange export in MW",
  "PTOL — Area interchange tolerance bandwidth in MW",
  "ARNAME — Alphanumeric area name",
];

const SW_SHUNT_FIELD_DOCS: readonly string[] = [
  "I — Bus number where switched shunt is connected",
  "MODSW — Control mode (0 = locked, 1 = discrete V, 2 = continuous V, 3 = reactive power)",
  "ADJM — Adjustment method (0 = sequential, 1 =nearest combination)",
  "STAT — Switched shunt status (1 = in-service, 0 = out-of-service)",
  "VSWHI — Controlled voltage upper band limit (p.u.)",
  "VSWLO — Controlled voltage lower band limit (p.u.)",
  "SWREM — Remotely regulated bus number (0 = local bus)",
  "RMPCT — Percent of total Mvar required to hold voltage at bus",
  "RMIDNT — Regulated element name",
  "BINIT — Initial switched shunt susceptance in Mvar at V = 1.0 p.u.",
  "N1 — Number of steps in switched shunt block 1",
  "B1 — Susceptance per step in block 1 (Mvar)",
];

/**
 * Contextual, section- and field-aware hover documentation for PSS/E `.raw` and `.dyr` records.
 */
export function getPsseHover(
  content: string,
  position: LspPosition,
  uri: string = "model.raw",
  workspace?: UnifiedWorkspace,
): LspHover | undefined {
  try {
    const cstDoc = getCachedCstDoc(content, uri);
    const cstLine = cstDoc.byRow.get(position.line);
    const line = cstLine?.line ?? "";
    const targetLine1 = position.line + 1;

    // 0. Check if this is a .dyr dynamic model file
    if (uri.toLowerCase().endsWith(".dyr") || isLikelyDyrContent(content)) {
      const dyr = parseDyr(content);
      const companionRaw = workspace ? findCompanionPsseRaw(workspace, uri)?.psseCase : undefined;
      for (const rec of dyr.records) {
        if (rec.span?.line === targetLine1) {
          const schema = DYR_MODEL_SCHEMAS[rec.model];
          const tokIdx = getSpaceSeparatedTokenIndexAtCursor(cstLine, content, position.character);
          const headerLen =
            rec.headerKind === "usrmdl"
              ? 10
              : rec.headerKind === "branch"
                ? 4
                : rec.headerKind === "bus" || rec.deviceName
                  ? 2
                  : 3;
          const iconCount = rec.icons?.length ?? 0;
          const activeIconIdx = tokIdx >= headerLen && tokIdx < headerLen + iconCount ? tokIdx - headerLen : -1;
          const activeConIdx = tokIdx >= headerLen + iconCount ? tokIdx - (headerLen + iconCount) : -1;

          const iconLines: string[] = [];
          if (rec.icons && rec.icons.length > 0) {
            for (let i = 0; i < rec.icons.length; i++) {
              const im = schema?.icons?.[i];
              const marker = i === activeIconIdx ? " **(Active)**" : "";
              iconLines.push(
                `- **\`${im ? im.name : `ICON(${i + 1})`}\`**${im ? ` (${im.description})` : ""}: \`${rec.icons[i]}\`${marker}`,
              );
            }
          }

          const paramLines: string[] = [];
          if (schema) {
            for (let i = 0; i < schema.params.length && i < rec.con.length; i++) {
              const p = schema.params[i]!;
              const marker = i === activeConIdx ? " **(Active)**" : "";
              const bounds = p.min !== undefined || p.max !== undefined ? ` [${p.min ?? "-∞"}, ${p.max ?? "+∞"}]` : "";
              paramLines.push(`- **\`${p.name}\`** (${p.description}): \`${rec.con[i]}\` ${p.unit}${bounds}${marker}`);
            }
          } else {
            for (let i = 0; i < rec.con.length; i++) {
              const marker = i === activeConIdx ? " **(Active)**" : "";
              paramLines.push(`- **\`CON(${i + 1})\`**: \`${rec.con[i]}\`${marker}`);
            }
          }
          const activeParam =
            activeIconIdx >= 0 && schema?.icons?.[activeIconIdx]
              ? `\n\n**Active ICON (\`ICON(${activeIconIdx + 1})\`)**: \`${schema.icons[activeIconIdx]!.name}\` = \`${rec.icons?.[activeIconIdx]}\` — ${schema.icons[activeIconIdx]!.description}`
              : activeConIdx >= 0 && schema?.params[activeConIdx]
                ? `\n\n**Active Parameter (\`CON(${activeConIdx + 1})\`)**: \`${schema.params[activeConIdx]!.name}\` = \`${rec.con[activeConIdx]}\` ${schema.params[activeConIdx]!.unit} — ${schema.params[activeConIdx]!.description}`
                : "";
          const rawBus = companionRaw?.buses.get(rec.ibus);
          const rawGen = companionRaw?.generators.find((g) => g.i === rec.ibus && g.id.trim() === rec.id.trim());
          const rawContext = rawBus
            ? `\n- **Connected \`.raw\` Bus**: \`${rec.ibus}\` (${rawBus.name}, ${rawBus.baseKv} kV)${rawGen ? ` — Gen \`${rawGen.id.trim()}\`: $P_g = ${rawGen.pg.toFixed(1)}$ MW, $M_{\\text{base}} = ${rawGen.mbase}$ MVA` : ""}`
            : "";
          const stdBadge = schema?.standardRef ? `\n- **Reference**: ${schema.standardRef}` : "";
          const headerId = rec.deviceName
            ? `- **Device**: \`${rec.deviceName}\``
            : rec.jbus && rec.jbus > 0
              ? `- **Branch**: \`${rec.ibus}\` — \`${rec.jbus}\` | **CKT**: \`${rec.id}\``
              : `- **Bus (\`IBUS\`)**: \`${rec.ibus}\` | **Machine ID**: \`${rec.id}\``;
          const allParamLines = [...iconLines, ...paramLines].join("\n");
          return {
            contents: {
              kind: "markdown",
              value: `### PSS/E Dynamic Model \`${rec.model}\` — ${schema?.title ?? rec.category.toUpperCase()}\n${headerId}${stdBadge}${rawContext}\n${schema ? `\n_${schema.description}_\n\n` : "\n"}${allParamLines}${activeParam}`,
            },
            range: spanToRange(rec.span, cstDoc),
          };
        }
      }
      return undefined;
    }

    const { psseCase } = getCachedRawParse(content, uri);
    const companionDyr = psseCase.dyr ?? (workspace ? findCompanionPsseDyr(workspace, uri)?.dyr : undefined);
    const colIdx = getColumnIndexAtCursor(cstLine, content, position.character);

    // 1. Header line
    if (psseCase.header.span?.line === targetLine1) {
      const fieldDoc = HEADER_FIELD_DOCS[colIdx] ? `\n\n**Active Field**: \`${HEADER_FIELD_DOCS[colIdx]}\`` : "";
      return {
        contents: {
          kind: "markdown",
          value: `### PSS/E Case Identification Header\n- **System MVA Base (\`SBASE\`)**: ${psseCase.header.sbase} MVA\n- **Format Revision (\`REV\`)**: v${psseCase.header.rev}\n- **Base Frequency (\`BASFRQ\`)**: ${psseCase.header.basfrq} Hz\n- **Title 1**: ${psseCase.title1 || "N/A"}\n- **Title 2**: ${psseCase.title2 || "N/A"}${fieldDoc}`,
        },
        range: spanToRange(psseCase.header.span, cstDoc),
      };
    }

    // 2. Exact match on Bus Data record
    for (const [busNum, bus] of psseCase.buses) {
      if (bus.span?.line === targetLine1) {
        const typeStr =
          bus.ide === 3
            ? "Swing / Slack (3)"
            : bus.ide === 2
              ? "PV Generator (2)"
              : bus.ide === 4
                ? "Isolated (4)"
                : "PQ Load (1)";
        const fieldDoc = BUS_FIELD_DOCS[colIdx] ? `\n\n**Active Field**: \`${BUS_FIELD_DOCS[colIdx]}\`` : "";
        const dyrModels = companionDyr?.records.filter((r) => r.ibus === busNum) ?? [];
        const dyrDoc =
          dyrModels.length > 0
            ? `\n- **Dynamic Models (\`.dyr\`)**: ${dyrModels.map((r) => `\`${r.model}\` (${r.category})`).join(", ")}`
            : "";
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E Bus \`${busNum}\` (${bus.name})\n- **Type**: \`${typeStr}\`\n- **Base Voltage**: ${bus.baseKv} kV\n- **Voltage Magnitude**: ${bus.vm.toFixed(4)} p.u. (${(bus.vm * bus.baseKv).toFixed(2)} kV)\n- **Voltage Angle**: ${bus.va.toFixed(2)}°\n- **Normal / Emergency Limits**: [${(bus.nvlo ?? 0.95).toFixed(2)}, ${(bus.nvhi ?? 1.05).toFixed(2)}] / [${(bus.evlo ?? 0.9).toFixed(2)}, ${(bus.evhi ?? 1.1).toFixed(2)}] p.u.\n- **Area / Zone / Owner**: ${bus.area} / ${bus.zone} / ${bus.owner}${dyrDoc}${fieldDoc}`,
          },
          range: spanToRange(bus.span, cstDoc),
        };
      }
    }

    // 3. Exact match on Load Data record
    for (const load of psseCase.loads) {
      if (load.span?.line === targetLine1) {
        const bus = psseCase.buses.get(load.i);
        const fieldDoc = LOAD_FIELD_DOCS[colIdx] ? `\n\n**Active Field**: \`${LOAD_FIELD_DOCS[colIdx]}\`` : "";
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E Load \`${load.id.trim()}\` at Bus \`${load.i}\` (${bus?.name ?? "Unknown"})\n- **Status**: ${load.status === 1 ? "In-Service (1)" : "Out-of-Service (0)"}\n- **Constant Power (P / Q)**: ${load.pl.toFixed(2)} MW / ${load.ql.toFixed(2)} Mvar\n- **Constant Current (IP / IQ)**: ${load.ip.toFixed(2)} MW / ${load.iq.toFixed(2)} Mvar\n- **Constant Admittance (YP / YQ)**: ${load.yp.toFixed(2)} MW / ${load.yq.toFixed(2)} Mvar${fieldDoc}`,
          },
          range: spanToRange(load.span, cstDoc),
        };
      }
    }

    // 4. Exact match on Fixed Shunt Data record
    for (const shunt of psseCase.fixedShunts) {
      if (shunt.span?.line === targetLine1) {
        const bus = psseCase.buses.get(shunt.i);
        const fieldDoc = FIXED_SHUNT_FIELD_DOCS[colIdx]
          ? `\n\n**Active Field**: \`${FIXED_SHUNT_FIELD_DOCS[colIdx]}\``
          : "";
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E Fixed Shunt \`${shunt.id.trim()}\` at Bus \`${shunt.i}\` (${bus?.name ?? "Unknown"})\n- **Status**: ${shunt.status === 1 ? "In-Service (1)" : "Out-of-Service (0)"}\n- **Active Conductance (\`GL\`)**: ${shunt.gl.toFixed(2)} MW\n- **Reactive Susceptance (\`BL\`)**: ${shunt.bl.toFixed(2)} Mvar (${shunt.bl >= 0 ? "Capacitor Bank" : "Shunt Reactor"})${fieldDoc}`,
          },
          range: spanToRange(shunt.span, cstDoc),
        };
      }
    }

    // 5. Exact match on Generator Data record
    for (const gen of psseCase.generators) {
      if (gen.span?.line === targetLine1) {
        const bus = psseCase.buses.get(gen.i);
        const fieldDoc = GEN_FIELD_DOCS[colIdx] ? `\n\n**Active Field**: \`${GEN_FIELD_DOCS[colIdx]}\`` : "";
        const genIdClean = gen.id.trim() || "1";
        const keyColon = `${gen.i}:${genIdClean}`;
        const keyUnder = `${gen.i}_${genIdClean}`;
        const genDyr =
          companionDyr?.generatorsByBusId.get(keyColon) ??
          companionDyr?.generatorsByBusId.get(keyUnder) ??
          companionDyr?.generatorsByBusId.get(String(gen.i));
        const excDyr =
          companionDyr?.excitersByBusId.get(keyColon) ??
          companionDyr?.excitersByBusId.get(keyUnder) ??
          companionDyr?.excitersByBusId.get(String(gen.i));
        const govDyr =
          companionDyr?.governorsByBusId.get(keyColon) ??
          companionDyr?.governorsByBusId.get(keyUnder) ??
          companionDyr?.governorsByBusId.get(String(gen.i));
        const pssDyr =
          companionDyr?.stabilizersByBusId.get(keyColon) ??
          companionDyr?.stabilizersByBusId.get(keyUnder) ??
          companionDyr?.stabilizersByBusId.get(String(gen.i));
        const dyrParts = [
          genDyr ? `Gen: \`${genDyr.model}\` ($H=${genDyr.namedParams["H"] ?? "?"}$s)` : "",
          excDyr ? `AVR: \`${excDyr.model}\`` : "",
          govDyr ? `Gov: \`${govDyr.model}\`` : "",
          pssDyr ? `PSS: \`${pssDyr.model}\`` : "",
        ].filter(Boolean);
        const dyrDoc = dyrParts.length > 0 ? `\n- **Dynamic Stack (\`.dyr\`)**: ${dyrParts.join(" | ")}` : "";
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E Synchronous Generator \`${gen.id.trim()}\` at Bus \`${gen.i}\` (${bus?.name ?? "Unknown"})\n- **Status**: ${gen.stat === 1 ? "Online (1)" : "Offline (0)"}\n- **Scheduled Output**: ${gen.pg.toFixed(2)} MW, ${gen.qg.toFixed(2)} Mvar\n- **Reactive Limits**: [${gen.qb.toFixed(1)}, ${gen.qt.toFixed(1)}] Mvar\n- **Active Limits**: [${gen.pb.toFixed(1)}, ${gen.pt.toFixed(1)}] MW\n- **Voltage Setpoint (\`VS\`)**: ${gen.vs.toFixed(4)} p.u.\n- **Machine Base & Transient Impedance**: ${gen.mbase} MVA, $Z = ${gen.zr} + j${gen.zx}$ p.u.${dyrDoc}${fieldDoc}`,
          },
          range: spanToRange(gen.span, cstDoc),
        };
      }
    }

    // 6. Exact match on Branch Data record
    for (const br of psseCase.branches) {
      if (br.span?.line === targetLine1) {
        const fromBus = psseCase.buses.get(br.i);
        const toBus = psseCase.buses.get(br.j);
        const zMag = Math.sqrt(br.r * br.r + br.x * br.x);
        const xrRatio = br.r > 0 ? (br.x / br.r).toFixed(2) : "∞";
        const fieldDoc = BRANCH_FIELD_DOCS[colIdx] ? `\n\n**Active Field**: \`${BRANCH_FIELD_DOCS[colIdx]}\`` : "";
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E AC Transmission Branch \`${br.i}\` (${fromBus?.name ?? "?"}) → \`${br.j}\` (${toBus?.name ?? "?"}) [Ckt \`${br.ckt.trim()}\`]\n- **Status**: ${br.st === 1 ? "Closed / In-Service (1)" : "Open (0)"}\n- **Series Impedance**: $R = ${br.r.toFixed(5)}$, $X = ${br.x.toFixed(5)}$ p.u. ($|Z| = ${zMag.toFixed(5)}$ p.u., $X/R = ${xrRatio}$)\n- **Line Charging (\`B\`)**: ${br.b.toFixed(5)} p.u.\n- **Thermal Ratings (A / B / C)**: ${br.rateA} / ${br.rateB} / ${br.rateC} MVA${fieldDoc}`,
          },
          range: spanToRange(br.span, cstDoc),
        };
      }
    }

    // 7. Exact match on Transformer Data record (4 or 5 lines)
    for (const xf of psseCase.transformers) {
      const nLines = xf.k !== 0 ? 5 : 4;
      if (xf.span && targetLine1 >= xf.span.line && targetLine1 < xf.span.line + nLines) {
        const subLineIdx = targetLine1 - xf.span.line;
        const xfFieldList = XFMR_LINE_FIELD_DOCS[subLineIdx];
        const fieldDoc = xfFieldList?.[colIdx]
          ? `\n\n**Active Field (Line ${subLineIdx + 1})**: \`${xfFieldList[colIdx]}\``
          : "";
        const fromBus = psseCase.buses.get(xf.i);
        const toBus = psseCase.buses.get(xf.j);
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E Transformer \`${xf.i}\` (${fromBus?.name ?? "?"}) → \`${xf.j}\` (${toBus?.name ?? "?"}) [Ckt \`${xf.ckt.trim()}\`]\n- **Status**: ${xf.stat === 1 ? "In-Service (1)" : "Out-of-Service (0)"}\n- **Leakage Impedance**: $R_{12} = ${xf.r12.toFixed(5)}$, $X_{12} = ${xf.x12.toFixed(5)}$ p.u. on ${xf.sbase12} MVA\n- **Off-Nominal Tap Ratio**: ${xf.windv1.toFixed(4)} : ${xf.windv2.toFixed(4)} (Phase Shift: ${xf.ang1.toFixed(2)}°)\n- **Ratings (A / B / C)**: ${xf.rata1} / ${xf.ratb1} / ${xf.ratc1} MVA${fieldDoc}`,
          },
          range: spanToRange(xf.span, cstDoc, nLines - 1),
        };
      }
    }

    // 8. Exact match on Area Interchange record
    for (const area of psseCase.areas) {
      if (area.span?.line === targetLine1) {
        const fieldDoc = AREA_FIELD_DOCS[colIdx] ? `\n\n**Active Field**: \`${AREA_FIELD_DOCS[colIdx]}\`` : "";
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E Area \`${area.i}\` (${area.arname})\n- **Area Slack Bus (\`ISW\`)**: Bus \`${area.isw}\`\n- **Desired Net Export (\`PDES\`)**: ${area.pdes.toFixed(1)} MW (±${area.ptol.toFixed(1)} MW)${fieldDoc}`,
          },
          range: spanToRange(area.span, cstDoc),
        };
      }
    }

    // 9. Exact match on Switched Shunt record
    for (const sw of psseCase.switchedShunts) {
      if (sw.span?.line === targetLine1) {
        const bus = psseCase.buses.get(sw.i);
        const fieldDoc = SW_SHUNT_FIELD_DOCS[colIdx] ? `\n\n**Active Field**: \`${SW_SHUNT_FIELD_DOCS[colIdx]}\`` : "";
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E Switched Shunt at Bus \`${sw.i}\` (${bus?.name ?? "Unknown"})\n- **Status**: ${sw.stat === 1 ? "In-Service (1)" : "Out-of-Service (0)"} | **Mode (\`MODSW\`)**: ${sw.modsw}\n- **Voltage Band**: [${sw.vswlo.toFixed(3)}, ${sw.vswhi.toFixed(3)}] p.u.\n- **Initial Susceptance (\`BINIT\`)**: ${sw.binit.toFixed(2)} Mvar${fieldDoc}`,
          },
          range: spanToRange(sw.span, cstDoc),
        };
      }
    }

    // Fallback: match quoted bus name on line
    for (const [busNum, bus] of psseCase.buses) {
      if (bus.name && line.includes(bus.name)) {
        const typeStr = bus.ide === 3 ? "Swing / Slack" : bus.ide === 2 ? "PV Generator" : "PQ Load";
        return {
          contents: {
            kind: "markdown",
            value: `### PSS/E Bus \`${busNum}\` (${bus.name})\n- **Type**: \`${typeStr}\`\n- **Base Voltage**: ${bus.baseKv} kV\n- **Voltage Mag**: ${bus.vm.toFixed(4)} p.u.\n- **Voltage Angle**: ${bus.va.toFixed(2)}°`,
          },
        };
      }
    }

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Provides context-aware completions for PSS/E `.raw` bus numbers, section terminators, and `.dyr` dynamic models.
 */
export function getPsseCompletions(
  content: string,
  position: LspPosition,
  uri: string = "model.raw",
): LspCompletionItem[] {
  const MAX_COMPLETIONS = 200;
  const cstDoc = getCachedCstDoc(content, uri);
  const lineText = cstDoc.byRow.get(position.line)?.line ?? "";
  const prefixMatch = /[A-Za-z0-9_/-]*$/.exec(lineText.slice(0, position.character));
  const prefix = (prefixMatch?.[0] ?? "").toLowerCase();
  const matchesPrefix = (label: string, detail?: string): boolean => {
    if (!prefix) return true;
    const l = label.toLowerCase();
    return l.startsWith(prefix) || l.includes(prefix) || (detail ? detail.toLowerCase().includes(prefix) : false);
  };

  const items: LspCompletionItem[] = [];
  const isDyr = uri.toLowerCase().endsWith(".dyr") || isLikelyDyrContent(content);

  const pushDyrSchemas = () => {
    for (const schema of Object.values(DYR_MODEL_SCHEMAS)) {
      if (items.length >= MAX_COMPLETIONS) break;
      if (!matchesPrefix(schema.model, schema.title)) continue;
      const paramNames = schema.params.map((p) => p.name).join(", ");
      items.push({
        label: schema.model,
        kind: 7, // Class
        detail: `${schema.title} (${schema.category})`,
        documentation: `${schema.description}\nParameters: ${paramNames}`,
        insertText: `'${schema.model}'`,
      });
    }
  };

  if (isDyr) {
    pushDyrSchemas();
    return items.slice(0, MAX_COMPLETIONS);
  }

  // 1. Standard PSS/E v33 section terminators (high priority in .raw files)
  const sectionTerminators = [
    "0 / END OF BUS DATA, BEGIN LOAD DATA",
    "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
    "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
    "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
    "0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA",
    "0 / END OF TRANSFORMER DATA, BEGIN AREA DATA",
    "0 / END OF AREA DATA, BEGIN TWO-TERMINAL DC DATA",
    "0 / END OF TWO-TERMINAL DC DATA, BEGIN VSC DC LINE DATA",
    "0 / END OF VSC DC LINE DATA, BEGIN SWITCHED SHUNT DATA",
    "0 / END OF SWITCHED SHUNT DATA",
  ];
  for (const sentinel of sectionTerminators) {
    if (items.length >= MAX_COMPLETIONS) break;
    if (!matchesPrefix(sentinel)) continue;
    items.push({
      label: sentinel,
      kind: 14, // Keyword
      detail: "PSS/E Section Delimiter",
      insertText: sentinel,
    });
  }

  // 2. Bus completions from current .raw file (cached & capped)
  if (items.length < MAX_COMPLETIONS) {
    try {
      const { psseCase } = getCachedRawParse(content, uri);
      for (const [busNum, bus] of psseCase.buses) {
        if (items.length >= MAX_COMPLETIONS) break;
        const label = String(busNum);
        const detail = `Bus ${busNum} — ${bus.name} (${bus.baseKv} kV)`;
        if (!matchesPrefix(label, detail)) continue;
        const role = bus.ide === 3 ? "Slack" : bus.ide === 2 ? "PV" : "PQ";
        items.push({
          label,
          kind: 12, // Value
          detail: `Bus ${busNum} — ${bus.name} (${bus.baseKv} kV, ${role})`,
          documentation: `Bus ${busNum} ('${bus.name}'), Base ${bus.baseKv} kV, V = ${bus.vm.toFixed(4)} p.u. ∠ ${bus.va.toFixed(2)}°`,
          insertText: label,
        });
      }
    } catch {}
  }

  // 3. Remaining slots up to 200 can include dynamic model completions
  pushDyrSchemas();

  return items.slice(0, MAX_COMPLETIONS);
}

/**
 * Generates inline parameter hints for PSS/E `.raw` and `.dyr` files so engineers
 * can read dense positional CSV/space-separated records without counting columns.
 */
export function getPsseInlayHints(content: string, uri: string = "model.raw", range?: LspRange): LspInlayHint[] {
  const hints: LspInlayHint[] = [];
  const startLine = range ? Math.max(0, range.start.line) : 0;
  const endLine = range ? Math.max(startLine, range.end.line) : Number.MAX_SAFE_INTEGER;
  const MAX_UNRANGED_HINTS = 1000;
  const inRange = (lineIdx: number): boolean => lineIdx >= startLine && lineIdx <= endLine;
  const limitReached = (): boolean => !range && hints.length >= MAX_UNRANGED_HINTS;

  try {
    const cstDoc = getCachedCstDoc(content, uri);
    if (uri.toLowerCase().endsWith(".dyr") || isLikelyDyrContent(content)) {
      const dyr = parseDyr(content);
      for (const rec of dyr.records) {
        if (limitReached()) break;
        if (!rec.span) continue;
        const lineIdx = Math.max(0, rec.span.line - 1);
        if (!inRange(lineIdx)) continue;
        const schema = DYR_MODEL_SCHEMAS[rec.model];
        if (!schema) continue;
        const lineText = cstDoc.byRow.get(lineIdx)?.line ?? "";
        const summaryParts: string[] = [];
        if (rec.icons && rec.icons.length > 0 && schema.icons) {
          const maxIcons = Math.min(2, schema.icons.length, rec.icons.length);
          for (let i = 0; i < maxIcons; i++) {
            summaryParts.push(`${schema.icons[i]!.name}=${rec.icons[i]}`);
          }
        }
        const maxHints = Math.min(4, schema.params.length, rec.con.length);
        for (let i = 0; i < maxHints; i++) {
          summaryParts.push(`${schema.params[i]!.name}=${rec.con[i]}`);
        }
        if (summaryParts.length > 0) {
          hints.push({
            position: { line: lineIdx, character: lineText.length },
            label: `  /* ${summaryParts.join(", ")} */`,
            kind: 2,
            paddingLeft: true,
          });
        }
      }
      return hints;
    }

    const { psseCase } = getCachedRawParse(content, uri);
    for (const [, bus] of psseCase.buses) {
      if (limitReached()) break;
      if (!bus.span) continue;
      const lineIdx = Math.max(0, bus.span.line - 1);
      if (!inRange(lineIdx)) continue;
      const lineText = cstDoc.byRow.get(lineIdx)?.line ?? "";
      const role = bus.ide === 3 ? "Slack" : bus.ide === 2 ? "PV" : bus.ide === 4 ? "Iso" : "PQ";
      hints.push({
        position: { line: lineIdx, character: lineText.length },
        label: `  /* ${bus.baseKv}kV ${role} V=${bus.vm.toFixed(3)}pu ∠${bus.va.toFixed(1)}° */`,
        kind: 2,
        paddingLeft: true,
      });
    }
    for (const g of psseCase.generators) {
      if (limitReached()) break;
      if (!g.span) continue;
      const lineIdx = Math.max(0, g.span.line - 1);
      if (!inRange(lineIdx)) continue;
      const lineText = cstDoc.byRow.get(lineIdx)?.line ?? "";
      hints.push({
        position: { line: lineIdx, character: lineText.length },
        label: `  /* Pg=${g.pg.toFixed(1)}MW Qg=${g.qg.toFixed(1)}Mvar Vs=${g.vs.toFixed(3)}pu */`,
        kind: 2,
        paddingLeft: true,
      });
    }
    for (const l of psseCase.loads) {
      if (limitReached()) break;
      if (!l.span) continue;
      const lineIdx = Math.max(0, l.span.line - 1);
      if (!inRange(lineIdx)) continue;
      const lineText = cstDoc.byRow.get(lineIdx)?.line ?? "";
      hints.push({
        position: { line: lineIdx, character: lineText.length },
        label: `  /* Pl=${l.pl.toFixed(1)}MW Ql=${l.ql.toFixed(1)}Mvar */`,
        kind: 2,
        paddingLeft: true,
      });
    }
    for (const br of psseCase.branches) {
      if (limitReached()) break;
      if (!br.span) continue;
      const lineIdx = Math.max(0, br.span.line - 1);
      if (!inRange(lineIdx)) continue;
      const lineText = cstDoc.byRow.get(lineIdx)?.line ?? "";
      hints.push({
        position: { line: lineIdx, character: lineText.length },
        label: `  /* X=${br.x.toFixed(4)}pu RateA=${br.rateA}MVA */`,
        kind: 2,
        paddingLeft: true,
      });
    }
  } catch {}
  return hints;
}
