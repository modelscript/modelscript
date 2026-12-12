// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Zero-Regex EPANET INP Parser.
 *
 * Ingests EPANET 2.x hydraulic network decks (.inp) with section streaming,
 * whitespace tokenization, inline comment stripping, and line/col tracking.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/epanet/wasm-parser";
import { cstLineText, groupAllCstTokensByLine } from "@modelscript/runtime";
import type {
  EpanetControl,
  EpanetFlowUnits,
  EpanetHeadLossModel,
  EpanetNetwork,
  EpanetParsedRule,
  EpanetRange,
  EpanetRuleAction,
  EpanetRuleCondition,
  EpanetRuleOperator,
  EpanetValveType,
} from "../types.js";

function parseEpanetTimeHours(token: string | undefined, unitToken?: string): number {
  if (!token) return 0;
  const trimmed = token.trim();
  let hours = 0;
  if (trimmed.includes(":")) {
    const parts = trimmed.split(":");
    const hh = parseFloat(parts[0] ?? "0") || 0;
    const mm = parseFloat(parts[1] ?? "0") || 0;
    const ss = parseFloat(parts[2] ?? "0") || 0;
    hours = hh + mm / 60.0 + ss / 3600.0;
  } else {
    hours = parseFloat(trimmed) || 0;
  }
  const u = unitToken?.toUpperCase();
  if (u === "PM" && hours < 12) hours += 12;
  else if (u === "AM" && hours >= 12) hours -= 12;
  return hours;
}

function parseRuleConditionTokens(conjunction: "IF" | "AND" | "OR", tokens: string[]): EpanetRuleCondition | null {
  if (tokens.length < 4) return null;
  const objTypeRaw = tokens[0]!.toUpperCase();
  const objectType = objTypeRaw as EpanetRuleCondition["objectType"];
  let idx = 1;
  let objectId: string | undefined;
  if (objectType !== "SYSTEM") {
    objectId = tokens[idx++];
  }
  const attribute = (tokens[idx++] ?? "").toUpperCase() as EpanetRuleCondition["attribute"];
  const opRaw = (tokens[idx++] ?? "").toUpperCase() as EpanetRuleOperator;
  const valToken = tokens[idx];
  const extraToken = tokens[idx + 1];
  if (!valToken) return null;

  let value: string | number = valToken;
  if (attribute === "CLOCKTIME" || attribute === "TIME") {
    value = parseEpanetTimeHours(valToken, extraToken);
  } else {
    const num = Number(valToken);
    if (!Number.isNaN(num) && valToken.trim() !== "") {
      value = num;
    } else {
      value = valToken.toUpperCase();
    }
  }

  return {
    conjunction,
    objectType,
    objectId,
    attribute,
    operator: opRaw,
    value,
  };
}

function parseRuleActionTokens(tokens: string[]): EpanetRuleAction | null {
  if (tokens.length < 5) return null;
  const objectType = tokens[0]!.toUpperCase() as EpanetRuleAction["objectType"];
  const objectId = tokens[1]!;
  const attribute = tokens[2]!.toUpperCase() as EpanetRuleAction["attribute"];
  // tokens[3] is "IS" or "="
  const valToken = tokens[4]!;
  const num = Number(valToken);
  const value: string | number = attribute === "SETTING" && !Number.isNaN(num) ? num : valToken.toUpperCase();
  return {
    objectType,
    objectId,
    attribute,
    value,
  };
}

function getEpanetWasmParser() {
  return getOrLoadLanguageWasmParser("epanet", import.meta.url, createWasmParserSync);
}

export function parseInp(source: string, filename?: string): EpanetNetwork {
  const cstTree = getEpanetWasmParser().parse(source);
  const cstLines = groupAllCstTokensByLine(cstTree?.rootNode);

  const net: EpanetNetwork = {
    junctions: [],
    reservoirs: [],
    tanks: [],
    pipes: [],
    pumps: [],
    valves: [],
    curves: [],
    patterns: [],
    emitters: [],
    demands: [],
    coordinates: [],
    vertices: [],
    statusOverrides: [],
    controls: [],
    rules: [],
    parsedRules: [],
    options: {
      units: "LPS",
      headloss: "H-W",
      specificGravity: 1.0,
      viscosity: 1.0,
      trials: 40,
      accuracy: 0.001,
      flowChange: 0.0,
      emitterExponent: 0.5,
    },
    filename,
  };

  let currentSection = "";
  let activeRule: EpanetParsedRule | null = null;
  let activeRuleBranch: "IF" | "THEN" | "ELSE" = "IF";

  for (const { row: lineIdx, tokens: cstTokens } of cstLines) {
    const rawLine = cstLineText(source, cstTokens);
    let currentOffset = Math.max(0, (cstTokens[0]?.startIndex ?? 0) - (cstTokens[0]?.startPosition?.column ?? 0));
    const lineLen = rawLine.length + 1; // + newline
    const lineNum = lineIdx + 1;

    // Strip comments
    let lineContent = rawLine;
    const semiIdx = lineContent.indexOf(";");
    if (semiIdx !== -1) {
      lineContent = lineContent.slice(0, semiIdx);
    }
    const trimmed = lineContent.trim();

    if (trimmed.length === 0) {
      currentOffset += lineLen;
      continue;
    }

    // Check for Section Header: [SECTION]
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      currentSection = trimmed.slice(1, -1).trim().toUpperCase();
      currentOffset += lineLen;
      continue;
    }

    // Tokenize fields by whitespace
    const tokens = trimmed.split(/\s+/);
    if (tokens.length === 0) {
      currentOffset += lineLen;
      continue;
    }

    const colNum = (cstTokens[0]?.startPosition?.column ?? 0) + 1;
    const range: EpanetRange = {
      startLine: lineNum,
      startColumn: Math.max(1, colNum),
      endLine: lineNum,
      endColumn: Math.max(1, colNum + tokens[0]!.length),
      startOffset: currentOffset,
      endOffset: currentOffset + rawLine.length,
    };
    const commentIdx = rawLine.indexOf(";");
    const codeSlice = commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine;
    const fieldRanges: EpanetRange[] = [];
    for (const m of codeSlice.matchAll(/\S+/g)) {
      const idx = m.index ?? 0;
      fieldRanges.push({
        startLine: lineNum,
        startColumn: idx + 1,
        endLine: lineNum,
        endColumn: idx + m[0].length + 1,
        startOffset: currentOffset + idx,
        endOffset: currentOffset + idx + m[0].length,
      });
    }

    switch (currentSection) {
      case "TITLE": {
        if (!net.title) {
          net.title = trimmed;
        } else {
          net.title += ` ${trimmed}`;
        }
        break;
      }

      case "JUNCTIONS": {
        const id = tokens[0]!;
        const elev = parseFloat(tokens[1] ?? "0") || 0;
        const demand = parseFloat(tokens[2] ?? "0") || 0;
        const patternId = tokens[3] && tokens[3] !== ";" ? tokens[3] : undefined;
        net.junctions.push({
          id,
          elevation: elev,
          demand,
          patternId,
          range,
          fieldRanges,
        });
        break;
      }

      case "RESERVOIRS": {
        const id = tokens[0]!;
        const head = parseFloat(tokens[1] ?? "0") || 0;
        const patternId = tokens[2] && tokens[2] !== ";" ? tokens[2] : undefined;
        net.reservoirs.push({
          id,
          totalHead: head,
          patternId,
          range,
          fieldRanges,
        });
        break;
      }

      case "TANKS": {
        const id = tokens[0]!;
        const elev = parseFloat(tokens[1] ?? "0") || 0;
        const initLvl = parseFloat(tokens[2] ?? "0") || 0;
        const minLvl = parseFloat(tokens[3] ?? "0") || 0;
        const maxLvl = parseFloat(tokens[4] ?? "0") || 0;
        const diam = parseFloat(tokens[5] ?? "0") || 0;
        const minVol = parseFloat(tokens[6] ?? "0") || 0;
        const volCurveId = tokens[7] && tokens[7] !== ";" ? tokens[7] : undefined;
        net.tanks.push({
          id,
          elevation: elev,
          initLevel: initLvl,
          minLevel: minLvl,
          maxLevel: maxLvl,
          diameter: diam,
          minVol,
          volCurveId,
          range,
          fieldRanges,
        });
        break;
      }

      case "PIPES": {
        const id = tokens[0]!;
        const n1 = tokens[1] ?? "";
        const n2 = tokens[2] ?? "";
        const len = parseFloat(tokens[3] ?? "0") || 0;
        const diam = parseFloat(tokens[4] ?? "0") || 0;
        const rough = parseFloat(tokens[5] ?? "100") || 100;
        const minorLoss = parseFloat(tokens[6] ?? "0") || 0;
        let status: "OPEN" | "CLOSED" | "CV" = "OPEN";
        const stStr = tokens[7]?.toUpperCase();
        if (stStr === "CLOSED") status = "CLOSED";
        else if (stStr === "CV") status = "CV";

        net.pipes.push({
          id,
          node1: n1,
          node2: n2,
          length: len,
          diameter: diam,
          roughness: rough,
          minorLoss,
          status,
          range,
          fieldRanges,
        });
        break;
      }

      case "PUMPS": {
        const id = tokens[0]!;
        const n1 = tokens[1] ?? "";
        const n2 = tokens[2] ?? "";
        let headCurveId: string | undefined;
        let power: number | undefined;
        let speed: number | undefined;
        let patternId: string | undefined;

        // e.g. "HEAD Curve1 SPEED 1.0 PATTERN Pat1" or "POWER 50"
        for (let i = 3; i < tokens.length; i++) {
          const t = tokens[i]!.toUpperCase();
          if (t === "HEAD" && i + 1 < tokens.length) {
            headCurveId = tokens[++i];
          } else if (t === "POWER" && i + 1 < tokens.length) {
            power = parseFloat(tokens[++i] ?? "0");
          } else if (t === "SPEED" && i + 1 < tokens.length) {
            speed = parseFloat(tokens[++i] ?? "1");
          } else if (t === "PATTERN" && i + 1 < tokens.length) {
            patternId = tokens[++i];
          }
        }

        net.pumps.push({
          id,
          node1: n1,
          node2: n2,
          headCurveId,
          power,
          speed,
          patternId,
          status: "OPEN",
          range,
          fieldRanges,
        });
        break;
      }

      case "VALVES": {
        const id = tokens[0]!;
        const n1 = tokens[1] ?? "";
        const n2 = tokens[2] ?? "";
        const diam = parseFloat(tokens[3] ?? "0") || 0;
        const type = (tokens[4]?.toUpperCase() ?? "PRV") as EpanetValveType;
        const rawSetting = tokens[5] ?? "0";
        const parsedSetting = parseFloat(rawSetting);
        const setting = Number.isNaN(parsedSetting) ? 0 : parsedSetting;
        const headlossCurveId = type === "GPV" && Number.isNaN(parsedSetting) ? rawSetting : undefined;
        const minorLoss = parseFloat(tokens[6] ?? "0") || 0;

        net.valves.push({
          id,
          node1: n1,
          node2: n2,
          diameter: diam,
          type,
          setting,
          headlossCurveId,
          minorLoss,
          range,
          fieldRanges,
        });
        break;
      }

      case "CURVES": {
        const id = tokens[0]!;
        const x = parseFloat(tokens[1] ?? "0") || 0;
        const y = parseFloat(tokens[2] ?? "0") || 0;

        const existingCurve = net.curves.find((c) => c.id === id);
        if (existingCurve) {
          existingCurve.points.push({ x, y });
        } else {
          net.curves.push({
            id,
            points: [{ x, y }],
            range,
          });
        }
        break;
      }

      case "PATTERNS": {
        const id = tokens[0]!;
        const multipliers: number[] = [];
        for (let i = 1; i < tokens.length; i++) {
          const val = parseFloat(tokens[i]!);
          if (!isNaN(val)) multipliers.push(val);
        }

        const existingPat = net.patterns.find((p) => p.id === id);
        if (existingPat) {
          existingPat.multipliers.push(...multipliers);
        } else {
          net.patterns.push({
            id,
            multipliers,
            range,
          });
        }
        break;
      }

      case "CONTROLS": {
        const linkKeyword = tokens[0]?.toUpperCase();
        if (
          (linkKeyword === "LINK" || linkKeyword === "PUMP" || linkKeyword === "VALVE" || linkKeyword === "PIPE") &&
          tokens.length >= 3
        ) {
          const linkId = tokens[1]!;
          const status = tokens[2]!.toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN";
          let conditionType: EpanetControl["conditionType"] = "NODE_HEAD";
          let nodeId: string | undefined;
          let operator: "ABOVE" | "BELOW" | undefined;
          let value = 0;

          if (tokens[3]?.toUpperCase() === "IF" && tokens[4]?.toUpperCase() === "NODE" && tokens.length >= 8) {
            nodeId = tokens[5]!;
            operator = tokens[6]!.toUpperCase() === "BELOW" ? "BELOW" : "ABOVE";
            value = parseFloat(tokens[7]!) || 0;
            conditionType = "TANK_LEVEL";
          } else if (tokens[3]?.toUpperCase() === "AT" && tokens[4]?.toUpperCase() === "TIME") {
            conditionType = "TIME";
            value = parseFloat(tokens[5]!) || 0;
          }

          net.controls ??= [];
          net.controls.push({
            linkId,
            status,
            conditionType,
            nodeId,
            operator,
            value,
            range,
          });
        }
        break;
      }

      case "RULES": {
        const kw = tokens[0]?.toUpperCase();
        if (kw === "RULE") {
          const ruleId = tokens[1] ?? `Rule_${(net.rules?.length ?? 0) + 1}`;
          activeRule = {
            id: ruleId,
            priority: 0,
            conditions: [],
            thenActions: [],
            elseActions: [],
            range,
          };
          activeRuleBranch = "IF";
          net.parsedRules ??= [];
          net.parsedRules.push(activeRule);
          net.rules ??= [];
          net.rules.push({
            id: ruleId,
            condition: tokens.slice(1).join(" "),
            action: "",
            range,
          });
        } else if (activeRule) {
          if (kw === "IF" || kw === "AND" || kw === "OR") {
            if (activeRuleBranch === "IF") {
              const cond = parseRuleConditionTokens(kw, tokens.slice(1));
              if (cond) activeRule.conditions.push(cond);
            } else {
              // AND inside THEN/ELSE chains another action
              const act = parseRuleActionTokens(tokens.slice(1));
              if (act) {
                if (activeRuleBranch === "THEN") activeRule.thenActions.push(act);
                else activeRule.elseActions.push(act);
              }
            }
          } else if (kw === "THEN") {
            activeRuleBranch = "THEN";
            const act = parseRuleActionTokens(tokens.slice(1));
            if (act) activeRule.thenActions.push(act);
          } else if (kw === "ELSE") {
            activeRuleBranch = "ELSE";
            const act = parseRuleActionTokens(tokens.slice(1));
            if (act) activeRule.elseActions.push(act);
          } else if (kw === "PRIORITY" && tokens[1]) {
            activeRule.priority = parseFloat(tokens[1]) || 0;
          }
        }
        break;
      }

      case "EMITTERS": {
        const nodeId = tokens[0]!;
        const flowCoeff = parseFloat(tokens[1] ?? "0") || 0;
        net.emitters ??= [];
        net.emitters.push({ nodeId, flowCoeff, range });
        break;
      }

      case "DEMANDS": {
        const nodeId = tokens[0]!;
        const baseDemand = parseFloat(tokens[1] ?? "0") || 0;
        const patternId = tokens[2] && tokens[2] !== ";" ? tokens[2] : undefined;
        net.demands ??= [];
        net.demands.push({ nodeId, baseDemand, patternId, range });
        break;
      }

      case "STATUS": {
        const linkId = tokens[0]!;
        const rawVal = tokens[1] ?? "";
        const upperVal = rawVal.toUpperCase();
        net.statusOverrides ??= [];
        if (upperVal === "OPEN" || upperVal === "CLOSED") {
          net.statusOverrides.push({ linkId, status: upperVal, range });
        } else {
          const setting = parseFloat(rawVal);
          if (!Number.isNaN(setting)) {
            net.statusOverrides.push({ linkId, setting, range });
          }
        }
        break;
      }

      case "COORDINATES": {
        const nodeId = tokens[0]!;
        const x = parseFloat(tokens[1] ?? "0") || 0;
        const y = parseFloat(tokens[2] ?? "0") || 0;
        net.coordinates ??= [];
        net.coordinates.push({ nodeId, x, y, range });
        break;
      }

      case "VERTICES": {
        const linkId = tokens[0]!;
        const x = parseFloat(tokens[1] ?? "0") || 0;
        const y = parseFloat(tokens[2] ?? "0") || 0;
        net.vertices ??= [];
        net.vertices.push({ linkId, x, y, range });
        break;
      }

      case "TIMES": {
        const key = tokens[0]?.toUpperCase();
        const val = tokens[1];
        if (key === "DURATION" && val) {
          net.options.durationHours = parseEpanetTimeHours(val, tokens[2]) || 24;
        } else if (key === "HYDRAULIC" && tokens[1]?.toUpperCase() === "TIMESTEP" && tokens[2]) {
          net.options.hydraulicStepHours = parseEpanetTimeHours(tokens[2], tokens[3]) || 1;
        } else if (key === "PATTERN" && tokens[1]?.toUpperCase() === "TIMESTEP" && tokens[2]) {
          net.options.patternStepHours = parseEpanetTimeHours(tokens[2], tokens[3]) || 1;
        }
        break;
      }

      case "OPTIONS": {
        const key = tokens[0]?.toUpperCase();
        const val = tokens[1];
        if (key === "UNITS" && val) {
          net.options.units = val.toUpperCase() as EpanetFlowUnits;
        } else if (key === "HEADLOSS" && val) {
          net.options.headloss = val.toUpperCase() as EpanetHeadLossModel;
        } else if (key === "ACCURACY" && val) {
          net.options.accuracy = parseFloat(val) || 0.001;
        } else if (key === "TRIALS" && val) {
          net.options.trials = parseInt(val, 10) || 40;
        } else if (key === "SPECIFIC" && tokens[1]?.toUpperCase() === "GRAVITY" && tokens[2]) {
          net.options.specificGravity = parseFloat(tokens[2]) || 1.0;
        } else if (key === "VISCOSITY" && val) {
          net.options.viscosity = parseFloat(val) || 1.0;
        } else if (key === "EMITTER" && tokens[1]?.toUpperCase() === "EXPONENT" && tokens[2]) {
          net.options.emitterExponent = parseFloat(tokens[2]) || 0.5;
        } else if (key === "UNBALANCED" && val) {
          net.options.unbalanced = val.toUpperCase() === "CONTINUE" ? "CONTINUE" : "STOP";
        } else if (key === "CHECKFREQ" && val) {
          net.options.checkFreq = parseInt(val, 10) || 2;
        } else if (key === "MAXCHECK" && val) {
          net.options.maxCheck = parseInt(val, 10) || 10;
        } else if (key === "DAMPLIMIT" && val) {
          net.options.dampLimit = parseFloat(val) || 0;
        } else if (key === "DEMAND" && tokens[1]?.toUpperCase() === "MODEL" && tokens[2]) {
          net.options.demandModel = tokens[2].toUpperCase() === "PDD" ? "PDD" : "DDA";
        } else if (key === "MINIMUM" && tokens[1]?.toUpperCase() === "PRESSURE" && tokens[2]) {
          net.options.pddMinPressure = parseFloat(tokens[2]) || 0;
        } else if (key === "REQUIRED" && tokens[1]?.toUpperCase() === "PRESSURE" && tokens[2]) {
          net.options.pddReqPressure = parseFloat(tokens[2]) || 20;
        } else if (key === "PRESSURE" && tokens[1]?.toUpperCase() === "EXPONENT" && tokens[2]) {
          net.options.pddPressureExponent = parseFloat(tokens[2]) || 0.5;
        }
        break;
      }
    }

    currentOffset += lineLen;
  }

  // Apply [STATUS] overrides to links
  for (const ov of net.statusOverrides ?? []) {
    const key = ov.linkId.toLowerCase();
    const pipe = net.pipes.find((p) => p.id.toLowerCase() === key);
    if (pipe && ov.status) {
      pipe.status = ov.status;
    }
    const pump = net.pumps.find((p) => p.id.toLowerCase() === key);
    if (pump) {
      if (ov.status) pump.status = ov.status;
      if (ov.setting !== undefined) pump.speed = ov.setting;
    }
    const valve = net.valves.find((v) => v.id.toLowerCase() === key);
    if (valve) {
      if (ov.status) valve.status = ov.status;
      if (ov.setting !== undefined) valve.setting = ov.setting;
    }
  }

  return net;
}

/**
 * Serializes an EpanetNetwork AST structure back into standard EPANET .inp format.
 */
export function serializeInp(net: EpanetNetwork): string {
  const out: string[] = [];

  if (net.title) {
    out.push("[TITLE]");
    out.push(net.title);
    out.push("");
  }

  if (net.junctions.length > 0) {
    out.push("[JUNCTIONS]");
    out.push(";ID              Elevation   Demand      Pattern");
    for (const j of net.junctions) {
      const pat = j.patternId ? ` ${j.patternId}` : "";
      out.push(`${j.id.padEnd(16, " ")} ${j.elevation.toFixed(2).padEnd(11, " ")} ${j.demand.toFixed(2)}${pat}`);
    }
    out.push("");
  }

  if (net.reservoirs.length > 0) {
    out.push("[RESERVOIRS]");
    out.push(";ID              Head        Pattern");
    for (const r of net.reservoirs) {
      const pat = r.patternId ? ` ${r.patternId}` : "";
      out.push(`${r.id.padEnd(16, " ")} ${r.totalHead.toFixed(2)}${pat}`);
    }
    out.push("");
  }

  if (net.tanks.length > 0) {
    out.push("[TANKS]");
    out.push(";ID              Elevation   InitLevel   MinLevel    MaxLevel    Diameter    MinVol      VolCurve");
    for (const t of net.tanks) {
      out.push(
        `${t.id.padEnd(16, " ")} ${t.elevation.toFixed(2).padEnd(11, " ")} ${t.initLevel.toFixed(2).padEnd(11, " ")} ${t.minLevel.toFixed(2).padEnd(11, " ")} ${t.maxLevel.toFixed(2).padEnd(11, " ")} ${t.diameter.toFixed(2).padEnd(11, " ")} ${(t.minVol ?? 0).toFixed(2)}`,
      );
    }
    out.push("");
  }

  if (net.pipes.length > 0) {
    out.push("[PIPES]");
    out.push(
      ";ID              Node1            Node2            Length      Diameter    Roughness   MinorLoss   Status",
    );
    for (const p of net.pipes) {
      out.push(
        `${p.id.padEnd(16, " ")} ${p.node1.padEnd(16, " ")} ${p.node2.padEnd(16, " ")} ${p.length.toFixed(1).padEnd(11, " ")} ${p.diameter.toFixed(1).padEnd(11, " ")} ${p.roughness.toFixed(1).padEnd(11, " ")} ${(p.minorLoss ?? 0).toFixed(2).padEnd(11, " ")} ${p.status ?? "Open"}`,
      );
    }
    out.push("");
  }

  if (net.pumps.length > 0) {
    out.push("[PUMPS]");
    out.push(";ID              Node1            Node2            Parameters");
    for (const pu of net.pumps) {
      const param =
        pu.power !== undefined
          ? `POWER ${pu.power.toFixed(2)}`
          : pu.headCurveId
            ? `HEAD ${pu.headCurveId}`
            : "POWER 50.0";
      out.push(`${pu.id.padEnd(16, " ")} ${pu.node1.padEnd(16, " ")} ${pu.node2.padEnd(16, " ")} ${param}`);
    }
    out.push("");
  }

  if (net.valves.length > 0) {
    out.push("[VALVES]");
    out.push(";ID              Node1            Node2            Diameter    Type   Setting     MinorLoss");
    for (const v of net.valves) {
      const settingStr = v.headlossCurveId ? v.headlossCurveId : v.setting.toFixed(2);
      out.push(
        `${v.id.padEnd(16, " ")} ${v.node1.padEnd(16, " ")} ${v.node2.padEnd(16, " ")} ${(v.diameter ?? 200).toFixed(1).padEnd(11, " ")} ${v.type.padEnd(6, " ")} ${settingStr.padEnd(11, " ")} ${(v.minorLoss ?? 0).toFixed(2)}`,
      );
    }
    out.push("");
  }

  if ((net.emitters?.length ?? 0) > 0) {
    out.push("[EMITTERS]");
    out.push(";Junction        Coefficient");
    for (const e of net.emitters!) {
      out.push(`${e.nodeId.padEnd(16, " ")} ${e.flowCoeff.toFixed(4)}`);
    }
    out.push("");
  }

  if ((net.demands?.length ?? 0) > 0) {
    out.push("[DEMANDS]");
    out.push(";Junction        Demand      Pattern");
    for (const d of net.demands!) {
      const pat = d.patternId ? ` ${d.patternId}` : "";
      out.push(`${d.nodeId.padEnd(16, " ")} ${d.baseDemand.toFixed(4).padEnd(11, " ")}${pat}`);
    }
    out.push("");
  }

  if (net.curves.length > 0) {
    out.push("[CURVES]");
    out.push(";ID              X-Value     Y-Value");
    for (const c of net.curves) {
      for (const pt of c.points) {
        out.push(`${c.id.padEnd(16, " ")} ${pt.x.toFixed(4).padEnd(11, " ")} ${pt.y.toFixed(4)}`);
      }
    }
    out.push("");
  }

  if (net.patterns.length > 0) {
    out.push("[PATTERNS]");
    out.push(";ID              Multipliers");
    for (const pat of net.patterns) {
      out.push(`${pat.id.padEnd(16, " ")} ${pat.multipliers.map((m) => m.toFixed(4)).join(" ")}`);
    }
    out.push("");
  }

  if ((net.controls?.length ?? 0) > 0) {
    out.push("[CONTROLS]");
    for (const ctrl of net.controls!) {
      if (ctrl.conditionType === "TIME" || ctrl.conditionType === "CLOCKTIME") {
        out.push(`LINK ${ctrl.linkId} ${ctrl.status} AT TIME ${ctrl.value}`);
      } else if (ctrl.nodeId && ctrl.operator) {
        out.push(`LINK ${ctrl.linkId} ${ctrl.status} IF NODE ${ctrl.nodeId} ${ctrl.operator} ${ctrl.value}`);
      }
    }
    out.push("");
  }

  if (
    net.options.durationHours !== undefined ||
    net.options.hydraulicStepHours !== undefined ||
    net.options.patternStepHours !== undefined
  ) {
    out.push("[TIMES]");
    if (net.options.durationHours !== undefined) out.push(`DURATION           ${net.options.durationHours}`);
    if (net.options.hydraulicStepHours !== undefined) {
      out.push(`HYDRAULIC TIMESTEP ${net.options.hydraulicStepHours}`);
    }
    if (net.options.patternStepHours !== undefined) {
      out.push(`PATTERN TIMESTEP   ${net.options.patternStepHours}`);
    }
    out.push("");
  }

  out.push("[OPTIONS]");
  out.push(`UNITS            ${net.options.units ?? "LPS"}`);
  out.push(`HEADLOSS         ${net.options.headloss ?? "H-W"}`);
  if (net.options.emitterExponent !== undefined && net.options.emitterExponent !== 0.5) {
    out.push(`EMITTER EXPONENT ${net.options.emitterExponent}`);
  }
  if (net.options.demandModel) {
    out.push(`DEMAND MODEL     ${net.options.demandModel}`);
    if (net.options.pddMinPressure !== undefined) out.push(`MINIMUM PRESSURE ${net.options.pddMinPressure}`);
    if (net.options.pddReqPressure !== undefined) out.push(`REQUIRED PRESSURE ${net.options.pddReqPressure}`);
    if (net.options.pddPressureExponent !== undefined) out.push(`PRESSURE EXPONENT ${net.options.pddPressureExponent}`);
  }
  out.push("");

  if ((net.coordinates?.length ?? 0) > 0) {
    out.push("[COORDINATES]");
    out.push(";Node            X-Coord     Y-Coord");
    for (const c of net.coordinates!) {
      out.push(`${c.nodeId.padEnd(16, " ")} ${c.x.toFixed(4).padEnd(11, " ")} ${c.y.toFixed(4)}`);
    }
    out.push("");
  }

  if ((net.vertices?.length ?? 0) > 0) {
    out.push("[VERTICES]");
    out.push(";Link            X-Coord     Y-Coord");
    for (const v of net.vertices!) {
      out.push(`${v.linkId.padEnd(16, " ")} ${v.x.toFixed(4).padEnd(11, " ")} ${v.y.toFixed(4)}`);
    }
    out.push("");
  }

  return out.join("\n");
}
