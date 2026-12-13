// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/swmm — High-Performance Zero-Regex Parser & Serializer for US EPA SWMM 5.x (.inp) Decks.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { cstLineText, groupAllCstTokensByLine } from "@modelscript/runtime";
import { createWasmParserSync } from "@modelscript/swmm/wasm-parser";
import type {
  SwmmCrossSection,
  SwmmDeck,
  SwmmFlowUnits,
  SwmmOutfall,
  SwmmRange,
  SwmmRoutingModel,
  SwmmWeir,
} from "../types.js";

function getSwmmWasmParser() {
  return getOrLoadLanguageWasmParser("swmm", import.meta.url, createWasmParserSync);
}

interface RawToken {
  text: string;
  startCol: number;
  endCol: number;
}

export function parseSwmm(source: string): SwmmDeck {
  const cstTree = getSwmmWasmParser().parse(source);
  const cstLines = groupAllCstTokensByLine(cstTree?.rootNode);
  const deck: SwmmDeck = {
    flowUnits: "CFS",
    routingModel: "DYNWAVE",
    options: {},
    junctions: new Map(),
    outfalls: new Map(),
    storage: new Map(),
    conduits: new Map(),
    pumps: new Map(),
    orifices: new Map(),
    weirs: new Map(),
    crossSections: new Map(),
    subcatchments: new Map(),
    duplicateNodes: [],
    duplicateLinks: [],
  };

  const seenNodes = new Set<string>();
  const seenLinks = new Set<string>();

  let currentSection = "";
  const titleLines: string[] = [];

  for (const { row: lineIdx, tokens: cstTokens } of cstLines) {
    const rawLine = cstLineText(source, cstTokens);
    const lineNum = lineIdx + 1;
    const lineStartOffset = Math.max(0, (cstTokens[0]?.startIndex ?? 0) - (cstTokens[0]?.startPosition?.column ?? 0));

    // Strip comments starting with ';'
    let cleanLine = rawLine;
    const commentIdx = rawLine.indexOf(";");
    if (commentIdx !== -1) {
      cleanLine = rawLine.slice(0, commentIdx);
    }

    const trimmed = cleanLine.trim();
    if (trimmed.length === 0) continue;

    // Check for section header [SECTION]
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      currentSection = trimmed.slice(1, -1).trim().toUpperCase();
      continue;
    }

    // Tokenize line non-regex
    const tokens = tokenizeLine(cleanLine);
    if (tokens.length === 0) continue;

    const makeRange = (startCol: number, endCol: number): SwmmRange => ({
      startLine: lineNum,
      startColumn: startCol,
      endLine: lineNum,
      endColumn: endCol,
      startOffset: lineStartOffset + startCol - 1,
      endOffset: lineStartOffset + endCol - 1,
    });

    const fullLineRange = makeRange(1, rawLine.length + 1);

    switch (currentSection) {
      case "TITLE":
        titleLines.push(trimmed);
        break;

      case "OPTIONS": {
        if (tokens.length >= 2) {
          const key = tokens[0]!.text.toUpperCase();
          const val = tokens[1]!.text;
          deck.options[key] = isNaN(Number(val)) ? val : Number(val);
          if (key === "FLOW_UNITS") {
            deck.flowUnits = val.toUpperCase() as SwmmFlowUnits;
          } else if (key === "FLOW_ROUTING") {
            deck.routingModel = val.toUpperCase() as SwmmRoutingModel;
          }
        }
        break;
      }

      case "JUNCTIONS": {
        // Name Elevation [MaxDepth] [InitDepth] [SurDepth] [Apond]
        if (tokens.length >= 2) {
          const id = tokens[0]!.text.toUpperCase();
          if (seenNodes.has(id)) {
            deck.duplicateNodes!.push({ id, range: fullLineRange });
          }
          seenNodes.add(id);
          const elev = parseFloat(tokens[1]!.text);
          const maxDepth = tokens.length > 2 ? parseFloat(tokens[2]!.text) : 0.0;
          const initDepth = tokens.length > 3 ? parseFloat(tokens[3]!.text) : 0.0;
          const surDepth = tokens.length > 4 ? parseFloat(tokens[4]!.text) : 0.0;
          const aPond = tokens.length > 5 ? parseFloat(tokens[5]!.text) : 0.0;

          deck.junctions.set(id, {
            id,
            elevation: isNaN(elev) ? 0.0 : elev,
            maxDepth: isNaN(maxDepth) ? 0.0 : maxDepth,
            initDepth: isNaN(initDepth) ? undefined : initDepth,
            surDepth: isNaN(surDepth) ? undefined : surDepth,
            aPond: isNaN(aPond) ? undefined : aPond,
            range: fullLineRange,
          });
        }
        break;
      }

      case "OUTFALLS": {
        // Name Elevation Type [StageData] [Gated]
        if (tokens.length >= 3) {
          const id = tokens[0]!.text.toUpperCase();
          if (seenNodes.has(id)) {
            deck.duplicateNodes!.push({ id, range: fullLineRange });
          }
          seenNodes.add(id);
          const elev = parseFloat(tokens[1]!.text);
          const typeStr = tokens[2]!.text.toUpperCase();
          const validTypes = ["FREE", "NORMAL", "FIXED", "TIDAL"];
          const type = (validTypes.includes(typeStr) ? typeStr : "FREE") as SwmmOutfall["type"];
          const stage = tokens.length > 3 ? parseFloat(tokens[3]!.text) : undefined;
          const gated = tokens.length > 4 && tokens[4]!.text.toUpperCase() === "YES";

          deck.outfalls.set(id, {
            id,
            elevation: isNaN(elev) ? 0.0 : elev,
            type,
            rawType: typeStr,
            stage: stage != null && !isNaN(stage) ? stage : undefined,
            gated,
            range: fullLineRange,
          });
        }
        break;
      }

      case "STORAGE": {
        // Name Elev MaxDepth InitDepth Shape [A B C | CurveName] [Apond]
        if (tokens.length >= 3) {
          const id = tokens[0]!.text.toUpperCase();
          if (seenNodes.has(id)) {
            deck.duplicateNodes!.push({ id, range: fullLineRange });
          }
          seenNodes.add(id);
          const elev = parseFloat(tokens[1]!.text);
          const maxDepth = parseFloat(tokens[2]!.text);
          const initDepth = tokens.length > 3 ? parseFloat(tokens[3]!.text) : 0.0;
          const shape = tokens.length > 4 ? tokens[4]!.text.toUpperCase() : "FUNCTIONAL";

          let funcA: number | undefined;
          let funcB: number | undefined;
          let funcC: number | undefined;
          let curveName: string | undefined;
          let aPond: number | undefined;

          if (shape === "FUNCTIONAL") {
            const pA = tokens.length > 5 ? parseFloat(tokens[5]!.text) : undefined;
            const pB = tokens.length > 6 ? parseFloat(tokens[6]!.text) : undefined;
            const pC = tokens.length > 7 ? parseFloat(tokens[7]!.text) : undefined;
            const pPond = tokens.length > 8 ? parseFloat(tokens[8]!.text) : undefined;
            if (pA != null && !isNaN(pA)) funcA = pA;
            if (pB != null && !isNaN(pB)) funcB = pB;
            if (pC != null && !isNaN(pC)) funcC = pC;
            if (pPond != null && !isNaN(pPond)) aPond = pPond;
          } else if (shape === "TABULAR" && tokens.length > 5) {
            curveName = tokens[5]!.text.toUpperCase();
            const pPond = tokens.length > 6 ? parseFloat(tokens[6]!.text) : undefined;
            if (pPond != null && !isNaN(pPond)) aPond = pPond;
          }

          deck.storage.set(id, {
            id,
            elevation: isNaN(elev) ? 0.0 : elev,
            maxDepth: isNaN(maxDepth) ? 0.0 : maxDepth,
            initDepth: isNaN(initDepth) ? undefined : initDepth,
            shape,
            funcA,
            funcB,
            funcC,
            curveName,
            aPond,
            range: fullLineRange,
          });
        }
        break;
      }

      case "CONDUITS": {
        // Name FromNode ToNode Length Roughness [InOffset] [OutOffset] [InitFlow] [MaxFlow]
        if (tokens.length >= 5) {
          const id = tokens[0]!.text.toUpperCase();
          if (seenLinks.has(id)) {
            deck.duplicateLinks!.push({ id, range: fullLineRange });
          }
          seenLinks.add(id);
          const inletNode = tokens[1]!.text.toUpperCase();
          const outletNode = tokens[2]!.text.toUpperCase();
          const length = parseFloat(tokens[3]!.text);
          const roughness = parseFloat(tokens[4]!.text);
          const inOffset = tokens.length > 5 ? parseFloat(tokens[5]!.text) : 0.0;
          const outOffset = tokens.length > 6 ? parseFloat(tokens[6]!.text) : 0.0;
          const initFlow = tokens.length > 7 ? parseFloat(tokens[7]!.text) : 0.0;
          const maxFlow = tokens.length > 8 ? parseFloat(tokens[8]!.text) : undefined;

          deck.conduits.set(id, {
            id,
            inletNode,
            outletNode,
            length: isNaN(length) ? 0.0 : length,
            roughness: isNaN(roughness) ? 0.013 : roughness,
            inOffset: isNaN(inOffset) ? undefined : inOffset,
            outOffset: isNaN(outOffset) ? undefined : outOffset,
            initFlow: isNaN(initFlow) ? undefined : initFlow,
            maxFlow: maxFlow != null && !isNaN(maxFlow) ? maxFlow : undefined,
            range: fullLineRange,
          });
        }
        break;
      }

      case "PUMPS": {
        // Name FromNode ToNode [PumpCurve] [Status] [Startup] [Shutoff]
        if (tokens.length >= 3) {
          const id = tokens[0]!.text.toUpperCase();
          if (seenLinks.has(id)) {
            deck.duplicateLinks!.push({ id, range: fullLineRange });
          }
          seenLinks.add(id);
          const inletNode = tokens[1]!.text.toUpperCase();
          const outletNode = tokens[2]!.text.toUpperCase();
          const curve = tokens.length > 3 ? tokens[3]!.text.toUpperCase() : undefined;
          const status = tokens.length > 4 && tokens[4]!.text.toUpperCase() === "OFF" ? "OFF" : "ON";
          const startupDepth = tokens.length > 5 ? parseFloat(tokens[5]!.text) : undefined;
          const shutoffDepth = tokens.length > 6 ? parseFloat(tokens[6]!.text) : undefined;

          deck.pumps.set(id, {
            id,
            inletNode,
            outletNode,
            pumpCurve: curve,
            initStatus: status,
            startupDepth: startupDepth != null && !isNaN(startupDepth) ? startupDepth : undefined,
            shutoffDepth: shutoffDepth != null && !isNaN(shutoffDepth) ? shutoffDepth : undefined,
            range: fullLineRange,
          });
        }
        break;
      }

      case "ORIFICES": {
        // Name FromNode ToNode Type Offset Cd [FlapGate] [Orate]
        if (tokens.length >= 6) {
          const id = tokens[0]!.text.toUpperCase();
          if (seenLinks.has(id)) {
            deck.duplicateLinks!.push({ id, range: fullLineRange });
          }
          seenLinks.add(id);
          const inletNode = tokens[1]!.text.toUpperCase();
          const outletNode = tokens[2]!.text.toUpperCase();
          const type = tokens[3]!.text.toUpperCase() === "BOTTOM" ? "BOTTOM" : "SIDE";
          const offset = parseFloat(tokens[4]!.text);
          const cd = parseFloat(tokens[5]!.text);
          const flapGate = tokens.length > 6 ? tokens[6]!.text.toUpperCase() === "YES" : undefined;
          const orate = tokens.length > 7 ? parseFloat(tokens[7]!.text) : undefined;

          deck.orifices.set(id, {
            id,
            inletNode,
            outletNode,
            type,
            offset: isNaN(offset) ? 0.0 : offset,
            dischargeCoeff: isNaN(cd) ? 0.65 : cd,
            flapGate,
            orate: orate != null && !isNaN(orate) ? orate : undefined,
            range: fullLineRange,
          });
        }
        break;
      }

      case "WEIRS": {
        // Name FromNode ToNode Type Offset Cd [FlapGate] [EndCon] [EndCoeff] [Surcharge] [RoadWidth] [RoadSurf]
        if (tokens.length >= 6) {
          const id = tokens[0]!.text.toUpperCase();
          if (seenLinks.has(id)) {
            deck.duplicateLinks!.push({ id, range: fullLineRange });
          }
          seenLinks.add(id);
          const inletNode = tokens[1]!.text.toUpperCase();
          const outletNode = tokens[2]!.text.toUpperCase();
          const typeStr = tokens[3]!.text.toUpperCase();
          const offset = parseFloat(tokens[4]!.text);
          const cd = parseFloat(tokens[5]!.text);
          const flapGate = tokens.length > 6 ? tokens[6]!.text.toUpperCase() === "YES" : undefined;
          const endCon = tokens.length > 7 ? parseInt(tokens[7]!.text, 10) : undefined;
          const endCoeff = tokens.length > 8 ? parseFloat(tokens[8]!.text) : undefined;
          const canSurcharge = tokens.length > 9 ? tokens[9]!.text.toUpperCase() === "YES" : undefined;
          const roadWidth = tokens.length > 10 ? parseFloat(tokens[10]!.text) : undefined;
          const roadSurf = tokens.length > 11 ? tokens[11]!.text.toUpperCase() : undefined;

          deck.weirs.set(id, {
            id,
            inletNode,
            outletNode,
            type: typeStr as SwmmWeir["type"],
            offset: isNaN(offset) ? 0.0 : offset,
            dischargeCoeff: isNaN(cd) ? 3.33 : cd,
            flapGate,
            endContractions: endCon != null && !isNaN(endCon) ? endCon : undefined,
            endCoeff: endCoeff != null && !isNaN(endCoeff) ? endCoeff : undefined,
            canSurcharge,
            roadWidth: roadWidth != null && !isNaN(roadWidth) ? roadWidth : undefined,
            roadSurf,
            range: fullLineRange,
          });
        }
        break;
      }

      case "XSECTIONS": {
        // Link Shape Geom1 [Geom2] [Geom3] [Geom4] [Barrels]
        if (tokens.length >= 3) {
          const linkId = tokens[0]!.text.toUpperCase();
          const shape = tokens[1]!.text.toUpperCase() as SwmmCrossSection["shape"];
          const geom1 = parseFloat(tokens[2]!.text);
          const geom2 = tokens.length > 3 ? parseFloat(tokens[3]!.text) : undefined;
          const geom3 = tokens.length > 4 ? parseFloat(tokens[4]!.text) : undefined;
          const geom4 = tokens.length > 5 ? parseFloat(tokens[5]!.text) : undefined;
          const barrels = tokens.length > 6 ? parseInt(tokens[6]!.text, 10) : 1;

          deck.crossSections.set(linkId, {
            linkId,
            shape,
            geom1: isNaN(geom1) ? 1.0 : geom1,
            geom2: geom2 != null && !isNaN(geom2) ? geom2 : undefined,
            geom3: geom3 != null && !isNaN(geom3) ? geom3 : undefined,
            geom4: geom4 != null && !isNaN(geom4) ? geom4 : undefined,
            barrels: isNaN(barrels) ? 1 : barrels,
            range: fullLineRange,
          });
        }
        break;
      }

      case "SUBCATCHMENTS": {
        // Name RainGage Outlet Area PctImperv Width PctSlope [CurbLen]
        if (tokens.length >= 7) {
          const id = tokens[0]!.text.toUpperCase();
          const rainGage = tokens[1]!.text;
          const outlet = tokens[2]!.text.toUpperCase();
          const area = parseFloat(tokens[3]!.text);
          const imperv = parseFloat(tokens[4]!.text);
          const width = parseFloat(tokens[5]!.text);
          const slope = parseFloat(tokens[6]!.text);
          const curbLen = tokens.length > 7 ? parseFloat(tokens[7]!.text) : undefined;

          deck.subcatchments.set(id, {
            id,
            rainGage,
            outlet,
            area: isNaN(area) ? 1.0 : area,
            impervPct: isNaN(imperv) ? 50.0 : imperv,
            width: isNaN(width) ? 100.0 : width,
            slopePct: isNaN(slope) ? 1.0 : slope,
            curbLen: curbLen != null && !isNaN(curbLen) ? curbLen : undefined,
            range: fullLineRange,
          });
        }
        break;
      }

      case "SUBAREAS": {
        // Subcatchment N-Imperv N-Perv S-Imperv S-Perv [PctZero] [RouteTo]
        if (tokens.length >= 5) {
          const id = tokens[0]!.text.toUpperCase();
          const sc = deck.subcatchments.get(id);
          if (sc) {
            const nImperv = parseFloat(tokens[1]!.text);
            const nPerv = parseFloat(tokens[2]!.text);
            const sImperv = parseFloat(tokens[3]!.text);
            const sPerv = parseFloat(tokens[4]!.text);
            if (!isNaN(nImperv)) sc.nImperv = nImperv;
            if (!isNaN(nPerv)) sc.nPerv = nPerv;
            if (!isNaN(sImperv)) sc.dstoreImperv = sImperv;
            if (!isNaN(sPerv)) sc.dstorePerv = sPerv;
          }
        }
        break;
      }

      case "INFLOWS": {
        // Node Parameter TimeSeries [Type] [Mfactor] [Sfactor] [Baseline] [Pattern]
        if (tokens.length >= 2) {
          const nodeId = tokens[0]!.text.toUpperCase();
          const constituent = tokens[1]!.text.toUpperCase();
          const timeSeries = tokens.length > 2 ? tokens[2]!.text : undefined;
          const type = tokens.length > 3 ? tokens[3]!.text.toUpperCase() : undefined;
          const mFactor = tokens.length > 4 ? parseFloat(tokens[4]!.text) : 1.0;
          const sFactor = tokens.length > 5 ? parseFloat(tokens[5]!.text) : 1.0;
          const baseline = tokens.length > 6 ? parseFloat(tokens[6]!.text) : 0.0;
          const pattern = tokens.length > 7 ? tokens[7]!.text : undefined;

          if (!deck.inflows) deck.inflows = new Map();
          const key = `${nodeId}:${constituent}`;
          const safeS = isNaN(sFactor) ? 1.0 : sFactor;
          const safeBase = isNaN(baseline) ? 0.0 : baseline;
          const effBase = Math.max(0.0, safeS * safeBase);
          const prev = deck.inflows.get(key);
          deck.inflows.set(key, {
            nodeId,
            constituent,
            timeSeries,
            type,
            mFactor: isNaN(mFactor) ? 1.0 : mFactor,
            sFactor: safeS,
            baseline: (prev?.baseline ?? 0.0) + effBase,
            pattern,
            range: fullLineRange,
          });
        }
        break;
      }

      case "RAINGAGES": {
        // Name Format Interval SCF Source [SeriesName/File]
        if (tokens.length >= 5) {
          if (!deck.rainGages) deck.rainGages = new Map();
          const id = tokens[0]!.text.toUpperCase();
          const format = tokens[1]!.text.toUpperCase();
          const intervalStr = tokens[2]!.text;
          let intervalHours = 1.0;
          if (intervalStr.includes(":")) {
            const parts = intervalStr.split(":");
            const hh = parseFloat(parts[0] ?? "0") || 0;
            const mm = parseFloat(parts[1] ?? "0") || 0;
            intervalHours = hh + mm / 60.0;
          } else {
            const parsed = parseFloat(intervalStr);
            if (!isNaN(parsed)) intervalHours = parsed;
          }
          const scf = parseFloat(tokens[3]!.text);
          const sourceType = tokens[4]!.text.toUpperCase();
          const tseries = tokens.length > 5 ? tokens[5]!.text.toUpperCase() : undefined;
          deck.rainGages.set(id, {
            id,
            format,
            intervalHours: intervalHours > 0 ? intervalHours : 1.0,
            scf: isNaN(scf) ? 1.0 : scf,
            sourceType,
            tseries,
            range: fullLineRange,
          });
        }
        break;
      }

      case "TIMESERIES": {
        // Name [Date] Time Value ...
        if (tokens.length >= 3) {
          if (!deck.timeSeries) deck.timeSeries = new Map();
          const id = tokens[0]!.text.toUpperCase();
          let list = deck.timeSeries.get(id);
          if (!list) {
            list = [];
            deck.timeSeries.set(id, list);
          }
          let idx = 1;
          // Skip optional MM/DD/YYYY date token
          if (tokens[idx]!.text.includes("/") && tokens.length >= 4) {
            idx++;
          }
          while (idx + 1 < tokens.length) {
            const timeTok = tokens[idx]!.text;
            const valTok = parseFloat(tokens[idx + 1]!.text);
            let timeHours = 0.0;
            if (timeTok.includes(":")) {
              const parts = timeTok.split(":");
              const hh = parseFloat(parts[0] ?? "0") || 0;
              const mm = parseFloat(parts[1] ?? "0") || 0;
              const ss = parseFloat(parts[2] ?? "0") || 0;
              timeHours = hh + mm / 60.0 + ss / 3600.0;
            } else {
              const parsed = parseFloat(timeTok);
              if (!isNaN(parsed)) timeHours = parsed;
            }
            if (!isNaN(valTok)) {
              list.push({ timeHours, value: valTok });
            }
            idx += 2;
          }
        }
        break;
      }

      case "INFILTRATION": {
        // Subcatchment MaxRate MinRate Decay DryTime MaxInfil
        if (tokens.length >= 4) {
          if (!deck.infiltration) deck.infiltration = new Map();
          const subcatchmentId = tokens[0]!.text.toUpperCase();
          const maxRate = parseFloat(tokens[1]!.text);
          const minRate = parseFloat(tokens[2]!.text);
          const decay = parseFloat(tokens[3]!.text);
          const dryTime = tokens.length > 4 ? parseFloat(tokens[4]!.text) : 7.0;
          const maxInfil = tokens.length > 5 ? parseFloat(tokens[5]!.text) : 0.0;
          deck.infiltration.set(subcatchmentId, {
            subcatchmentId,
            maxRate: isNaN(maxRate) ? 75.0 : maxRate,
            minRate: isNaN(minRate) ? 7.5 : minRate,
            decay: isNaN(decay) ? 3.0 : decay,
            dryTime: isNaN(dryTime) ? 7.0 : dryTime,
            maxInfil: isNaN(maxInfil) ? 0.0 : maxInfil,
            range: fullLineRange,
          });
        }
        break;
      }

      case "CURVES": {
        // Name [Type] X Y ...
        if (tokens.length >= 3) {
          if (!deck.curves) deck.curves = new Map();
          const id = tokens[0]!.text.toUpperCase();
          let curve = deck.curves.get(id);
          if (!curve) {
            curve = { id, points: [] };
            deck.curves.set(id, curve);
          }
          let idx = 1;
          if (isNaN(Number(tokens[1]!.text))) {
            curve.type = tokens[1]!.text.toUpperCase();
            idx = 2;
          }
          while (idx + 1 < tokens.length) {
            const x = parseFloat(tokens[idx]!.text);
            const y = parseFloat(tokens[idx + 1]!.text);
            if (!isNaN(x) && !isNaN(y)) {
              curve.points.push({ x, y });
            }
            idx += 2;
          }
        }
        break;
      }

      case "COORDINATES": {
        // Node X Y
        if (tokens.length >= 3) {
          if (!deck.coordinates) deck.coordinates = new Map();
          const nodeId = tokens[0]!.text.toUpperCase();
          const x = parseFloat(tokens[1]!.text);
          const y = parseFloat(tokens[2]!.text);
          if (!isNaN(x) && !isNaN(y)) {
            deck.coordinates.set(nodeId, { nodeId, x, y });
          }
        }
        break;
      }

      case "VERTICES": {
        // Link X Y
        if (tokens.length >= 3) {
          if (!deck.vertices) deck.vertices = new Map();
          const linkId = tokens[0]!.text.toUpperCase();
          const x = parseFloat(tokens[1]!.text);
          const y = parseFloat(tokens[2]!.text);
          if (!isNaN(x) && !isNaN(y)) {
            const list = deck.vertices.get(linkId) ?? [];
            list.push({ x, y });
            deck.vertices.set(linkId, list);
          }
        }
        break;
      }

      case "OUTLETS": {
        // Name FromNode ToNode Offset Type [Qcoeff Qexpon | CurveName] [Gated]
        if (tokens.length >= 5) {
          if (!deck.outlets) deck.outlets = new Map();
          const id = tokens[0]!.text.toUpperCase();
          const inletNode = tokens[1]!.text.toUpperCase();
          const outletNode = tokens[2]!.text.toUpperCase();
          const offset = parseFloat(tokens[3]!.text);
          const type = tokens[4]!.text.toUpperCase() as
            "FUNCTIONAL/DEPTH" | "FUNCTIONAL/HEAD" | "TABULAR/DEPTH" | "TABULAR/HEAD";
          const isFunc = type.startsWith("FUNCTIONAL");
          const coeff = isFunc && tokens.length > 5 ? parseFloat(tokens[5]!.text) : undefined;
          const expon = isFunc && tokens.length > 6 ? parseFloat(tokens[6]!.text) : undefined;
          const curveName = !isFunc && tokens.length > 5 ? tokens[5]!.text.toUpperCase() : undefined;
          deck.outlets.set(id, {
            id,
            inletNode,
            outletNode,
            offset: isNaN(offset) ? 0.0 : offset,
            type,
            coeff: coeff != null && !isNaN(coeff) ? coeff : undefined,
            expon: expon != null && !isNaN(expon) ? expon : undefined,
            curveName,
            range: fullLineRange,
          });
        }
        break;
      }

      case "LID_USAGE": {
        // Subcatchment LID Number Area Width InitSat FromImp ToPerv
        if (tokens.length >= 8) {
          if (!deck.lidUsage) deck.lidUsage = [];
          deck.lidUsage.push({
            subcatchmentId: tokens[0]!.text.toUpperCase(),
            lidProcess: tokens[1]!.text.toUpperCase(),
            number: parseFloat(tokens[2]!.text) || 1,
            area: parseFloat(tokens[3]!.text) || 0,
            width: parseFloat(tokens[4]!.text) || 0,
            initSat: parseFloat(tokens[5]!.text) || 0,
            fromImp: parseFloat(tokens[6]!.text) || 0,
            toPerv: parseFloat(tokens[7]!.text) || 0,
          });
        }
        break;
      }

      case "POLYGONS": {
        // Subcatchment X Y
        if (tokens.length >= 3) {
          if (!deck.polygons) deck.polygons = new Map();
          const subId = tokens[0]!.text.toUpperCase();
          const x = parseFloat(tokens[1]!.text);
          const y = parseFloat(tokens[2]!.text);
          if (!isNaN(x) && !isNaN(y)) {
            const list = deck.polygons.get(subId) ?? [];
            list.push({ x, y });
            deck.polygons.set(subId, list);
          }
        }
        break;
      }
    }
  }

  if (titleLines.length > 0) {
    deck.title = titleLines.join(" ");
  }

  const lastCstLine = cstLines[cstLines.length - 1];
  const lastLineLen = lastCstLine ? cstLineText(source, lastCstLine.tokens).length : 0;
  deck.range = {
    startLine: 1,
    startColumn: 1,
    endLine: (lastCstLine?.row ?? 0) + 1,
    endColumn: lastLineLen + 1,
    startOffset: 0,
    endOffset: source.length,
  };

  return deck;
}

function tokenizeLine(line: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;
  const len = line.length;

  while (i < len) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }

    const startCol = i + 1;
    let word = "";
    while (i < len && line[i] !== " " && line[i] !== "\t") {
      word += line[i];
      i++;
    }
    const endCol = i + 1;
    tokens.push({ text: word, startCol, endCol });
  }

  return tokens;
}

export function serializeSwmm(deck: SwmmDeck): string {
  const out: string[] = [];

  if (deck.title) {
    out.push("[TITLE]");
    out.push(`;; ${deck.title}`);
    out.push("");
  }

  out.push("[OPTIONS]");
  out.push(`FLOW_UNITS          ${deck.flowUnits}`);
  out.push(`FLOW_ROUTING        ${deck.routingModel}`);
  for (const [k, v] of Object.entries(deck.options)) {
    if (k !== "FLOW_UNITS" && k !== "FLOW_ROUTING") {
      out.push(`${k.padEnd(20, " ")} ${v}`);
    }
  }
  out.push("");

  if (deck.subcatchments.size > 0) {
    out.push("[SUBCATCHMENTS]");
    out.push(";;Name           RainGage         Outlet           Area       %Imperv    Width      %Slope     CurbLen");
    for (const [id, sc] of deck.subcatchments) {
      out.push(
        `${id.padEnd(16, " ")} ${(sc.rainGage ?? "GAGE1").padEnd(16, " ")} ${sc.outlet.padEnd(16, " ")} ${sc.area.toFixed(2).padEnd(10, " ")} ${sc.impervPct.toFixed(2).padEnd(10, " ")} ${sc.width.toFixed(2).padEnd(10, " ")} ${sc.slopePct.toFixed(2).padEnd(10, " ")} ${(sc.curbLen ?? 0).toFixed(2)}`,
      );
    }
    out.push("");
  }

  if (deck.junctions.size > 0) {
    out.push("[JUNCTIONS]");
    out.push(";;Name           Elevation  MaxDepth   InitDepth  SurDepth   Apond");
    for (const [id, j] of deck.junctions) {
      out.push(
        `${id.padEnd(16, " ")} ${j.elevation.toFixed(2).padEnd(10, " ")} ${j.maxDepth.toFixed(2).padEnd(10, " ")} ${(j.initDepth ?? 0).toFixed(2).padEnd(10, " ")} ${(j.surDepth ?? 0).toFixed(2)}`,
      );
    }
    out.push("");
  }

  if (deck.outfalls.size > 0) {
    out.push("[OUTFALLS]");
    out.push(";;Name           Elevation  Type       Stage Data       Gated");
    for (const [id, o] of deck.outfalls) {
      out.push(
        `${id.padEnd(16, " ")} ${o.elevation.toFixed(2).padEnd(10, " ")} ${o.type.padEnd(10, " ")} ${(o.stage ?? 0).toFixed(2).padEnd(16, " ")} ${o.gated ? "YES" : "NO"}`,
      );
    }
    out.push("");
  }

  if (deck.storage.size > 0) {
    out.push("[STORAGE]");
    out.push(";;Name           Elev.    MaxDepth   InitDepth  Shape      Curve Name/Params");
    for (const [id, st] of deck.storage) {
      const params =
        st.shape === "TABULAR"
          ? (st.curveName ?? "STORAGE_CURVE")
          : `${st.funcA ?? 1000} ${(st.funcB ?? 0).toString()} ${(st.funcC ?? 0).toString()}`;
      out.push(
        `${id.padEnd(16, " ")} ${st.elevation.toFixed(2).padEnd(8, " ")} ${st.maxDepth.toFixed(2).padEnd(10, " ")} ${(st.initDepth ?? 0).toFixed(2).padEnd(10, " ")} ${st.shape.padEnd(10, " ")} ${params}`,
      );
    }
    out.push("");
  }

  if (deck.conduits.size > 0) {
    out.push("[CONDUITS]");
    out.push(";;Name           From Node        To Node          Length     Roughness  InOffset   OutOffset");
    for (const [id, c] of deck.conduits) {
      out.push(
        `${id.padEnd(16, " ")} ${c.inletNode.padEnd(16, " ")} ${c.outletNode.padEnd(16, " ")} ${c.length.toFixed(2).padEnd(10, " ")} ${c.roughness.toFixed(4).padEnd(10, " ")} ${(c.inOffset ?? 0).toFixed(2).padEnd(10, " ")} ${(c.outOffset ?? 0).toFixed(2)}`,
      );
    }
    out.push("");
  }

  if (deck.pumps.size > 0) {
    out.push("[PUMPS]");
    out.push(";;Name           From Node        To Node          Pump Curve       Status   Startup    Shutoff");
    for (const [, p] of deck.pumps) {
      out.push(
        `${p.id.padEnd(16, " ")} ${p.inletNode.padEnd(16, " ")} ${p.outletNode.padEnd(16, " ")} ${(p.pumpCurve ?? "*").padEnd(16, " ")} ${(p.initStatus ?? "ON").padEnd(8, " ")} ${(p.startupDepth ?? 0).toFixed(2).padEnd(10, " ")} ${(p.shutoffDepth ?? 0).toFixed(2)}`,
      );
    }
    out.push("");
  }

  if (deck.orifices.size > 0) {
    out.push("[ORIFICES]");
    out.push(
      ";;Name           From Node        To Node          Type         Offset     Qcoeff     Gated      CloseTime",
    );
    for (const [, o] of deck.orifices) {
      out.push(
        `${o.id.padEnd(16, " ")} ${o.inletNode.padEnd(16, " ")} ${o.outletNode.padEnd(16, " ")} ${o.type.padEnd(12, " ")} ${o.offset.toFixed(2).padEnd(10, " ")} ${o.dischargeCoeff.toFixed(3).padEnd(10, " ")} ${(o.flapGate ? "YES" : "NO").padEnd(10, " ")} ${(o.orate ?? 0).toFixed(2)}`,
      );
    }
    out.push("");
  }

  if (deck.weirs.size > 0) {
    out.push("[WEIRS]");
    out.push(
      ";;Name           From Node        To Node          Type         CrestHt    Qcoeff     FlapGate   EndCon     EndCoeff   Surcharge",
    );
    for (const [, w] of deck.weirs) {
      out.push(
        `${w.id.padEnd(16, " ")} ${w.inletNode.padEnd(16, " ")} ${w.outletNode.padEnd(16, " ")} ${w.type.padEnd(12, " ")} ${w.offset.toFixed(2).padEnd(10, " ")} ${w.dischargeCoeff.toFixed(3).padEnd(10, " ")} ${(w.flapGate ? "YES" : "NO").padEnd(10, " ")} ${String(w.endContractions ?? 0).padEnd(10, " ")} ${(w.endCoeff ?? 0).toFixed(2).padEnd(10, " ")} ${w.canSurcharge ? "YES" : "NO"}`,
      );
    }
    out.push("");
  }

  if (deck.crossSections.size > 0) {
    out.push("[XSECTIONS]");
    out.push(";;Link           Shape        Geom1      Geom2      Geom3      Geom4      Barrels");
    for (const [id, x] of deck.crossSections) {
      out.push(
        `${id.padEnd(16, " ")} ${x.shape.padEnd(12, " ")} ${x.geom1.toFixed(2).padEnd(10, " ")} ${(x.geom2 ?? 0).toFixed(2).padEnd(10, " ")} ${(x.geom3 ?? 0).toFixed(2).padEnd(10, " ")} ${(x.geom4 ?? 0).toFixed(2).padEnd(10, " ")} ${x.barrels ?? 1}`,
      );
    }
    out.push("");
  }

  if (deck.inflows && deck.inflows.size > 0) {
    out.push("[INFLOWS]");
    out.push(";;Node           Constituent      Time Series      Type     Mfactor  Sfactor  Baseline Pat");
    for (const [, inf] of deck.inflows) {
      out.push(
        `${inf.nodeId.padEnd(16, " ")} ${inf.constituent.padEnd(16, " ")} ${(inf.timeSeries ?? '""').padEnd(16, " ")} ${(inf.type ?? "FLOW").padEnd(8, " ")} ${(inf.mFactor ?? 1).toFixed(2).padEnd(8, " ")} ${(inf.sFactor ?? 1).toFixed(2).padEnd(8, " ")} ${inf.baseline.toFixed(3).padEnd(8, " ")} ${inf.pattern ?? '""'}`,
      );
    }
    out.push("");
  }

  if (deck.coordinates && deck.coordinates.size > 0) {
    out.push("[COORDINATES]");
    out.push(";;Node           X-Coord            Y-Coord");
    for (const [, c] of deck.coordinates) {
      out.push(`${c.nodeId.padEnd(16, " ")} ${c.x.toFixed(3).padEnd(18, " ")} ${c.y.toFixed(3)}`);
    }
    out.push("");
  }

  return out.join("\n");
}
