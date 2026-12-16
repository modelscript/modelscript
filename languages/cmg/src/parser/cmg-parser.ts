// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — Zero-Regex Linear Character-Scanning CMG Deck Parser & Serializer.
 *
 * Supports CMG IMEX (black-oil), GEM (compositional EOS), and STARS (thermal / reactive / dual-porosity)
 * `*KEYWORD` simulation decks.
 */

import type {
  CmgComponent,
  CmgDeck,
  CmgRange,
  CmgReaction,
  CmgSimulatorMode,
  CmgUndefinedWellReference,
  CmgUnitSystem,
  CmgWell,
  CmgWellPerforation,
} from "../types.js";

interface CmgToken {
  text: string;
  quoted: boolean;
  line: number;
  startColumn: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

interface CmgRecord {
  keyword: string;
  tokens: CmgToken[];
  range: CmgRange;
}

const TOP_LEVEL_KEYWORDS = new Set([
  "*RESULTS",
  "*TITLE1",
  "*TITLE2",
  "*TITLE3",
  "*TITLE",
  "*INUNIT",
  "*OUTUNIT",
  "*GRID",
  "*DI",
  "*DJ",
  "*DK",
  "*POR",
  "*PERMI",
  "*PERMJ",
  "*PERMK",
  "*DUALPOR",
  "*DUALPERM",
  "*DIFRAC",
  "*MODEL",
  "*COMPNAME",
  "*ZGLOBAL",
  "*MW",
  "*PCRIT",
  "*TCRIT",
  "*AC",
  "*TEMP",
  "*TEMPK",
  "*PRES",
  "*SW",
  "*ROCKCP",
  "*THERMAL",
  "*STEAM",
  "*REACTION",
  "*REACTANTS",
  "*PRODUCTS",
  "*STOREAC",
  "*STOPROD",
  "*EACT",
  "*FREQFAC",
  "*HREACT",
  "*WELL",
  "*PRODUCER",
  "*INJECTOR",
  "*PERF",
  "*OPERATE",
  "*STEAMQUAL",
  "*TINJW",
  "*INJTEMP",
  "*DATE",
  "*TIME",
  "*STOP",
  "*RUN",
  "*WSRF",
  "*OUTSRF",
]);

function isWhitespaceChar(code: number): boolean {
  return code === 32 || code === 9 || code === 13; // space, tab, \r
}

function isDigitChar(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isUnsignedIntString(str: string): boolean {
  if (str.length === 0) return false;
  for (let i = 0; i < str.length; i++) {
    if (!isDigitChar(str.charCodeAt(i))) return false;
  }
  return true;
}

function isNumericToken(text: string): boolean {
  if (text.length === 0) return false;
  let i = 0;
  const ch0 = text.charCodeAt(0);
  if (ch0 === 43 || ch0 === 45) i++; // + or -
  if (i >= text.length) return false;

  let hasDigits = false;
  let hasDot = false;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (isDigitChar(c)) {
      hasDigits = true;
      i++;
    } else if (c === 46 && !hasDot) {
      hasDot = true;
      i++;
    } else if ((c === 101 || c === 69 || c === 100 || c === 68) && hasDigits) {
      // exponent e/E/d/D
      i++;
      if (i < text.length && (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45)) {
        i++;
      }
      let expDigits = false;
      while (i < text.length && isDigitChar(text.charCodeAt(i))) {
        expDigits = true;
        i++;
      }
      return expDigits && i === text.length;
    } else {
      return false;
    }
  }
  return hasDigits;
}

function parseFiniteFloat(text: string): number | undefined {
  // Handle Fortran D exponent by replacing d/D with e without regex
  let normalized = text;
  const dIdx = text.indexOf("D");
  const dLowIdx = text.indexOf("d");
  if (dIdx !== -1) {
    normalized = text.slice(0, dIdx) + "e" + text.slice(dIdx + 1);
  } else if (dLowIdx !== -1) {
    normalized = text.slice(0, dLowIdx) + "e" + text.slice(dLowIdx + 1);
  }
  if (!isNumericToken(text)) return undefined;
  const v = Number.parseFloat(normalized);
  return Number.isFinite(v) ? v : undefined;
}

function expandRepeatToken(raw: string): string[] {
  if (raw.startsWith("*")) return [raw];
  const starIdx = raw.indexOf("*");
  if (starIdx > 0) {
    const countPart = raw.slice(0, starIdx);
    const valPart = raw.slice(starIdx + 1);
    if (isUnsignedIntString(countPart)) {
      const count = Number.parseInt(countPart, 10);
      if (count > 0 && count <= 50000) {
        const fill = valPart.length === 0 ? "1*" : valPart;
        return new Array<string>(count).fill(fill);
      }
    }
  }
  return [raw];
}

function scanTokens(source: string): CmgToken[] {
  const tokens: CmgToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStartOffset = 0;

  while (i < len) {
    const c = source.charCodeAt(i);

    if (c === 10) {
      // \n
      i++;
      line++;
      lineStartOffset = i;
      continue;
    }

    if (isWhitespaceChar(c) || c === 44) {
      // whitespace or comma separator
      i++;
      continue;
    }

    // Line comment starting with '**'
    if (c === 42 && i + 1 < len && source.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < len && source.charCodeAt(i) !== 10) {
        i++;
      }
      continue;
    }

    // Quoted string '...' or "..."
    if (c === 39 || c === 34) {
      const quoteChar = c;
      const startOffset = i;
      const startCol = i - lineStartOffset + 1;
      const startLine = line;
      i++;
      const textStart = i;
      while (i < len && source.charCodeAt(i) !== quoteChar && source.charCodeAt(i) !== 10) {
        i++;
      }
      const text = source.slice(textStart, i);
      if (i < len && source.charCodeAt(i) === quoteChar) {
        i++;
      }
      tokens.push({
        text,
        quoted: true,
        line: startLine,
        startColumn: startCol,
        endColumn: i - lineStartOffset + 1,
        startOffset,
        endOffset: i,
      });
      continue;
    }

    // Unquoted token
    const startOffset = i;
    const startCol = i - lineStartOffset + 1;
    while (i < len) {
      const ch = source.charCodeAt(i);
      if (ch === 10 || isWhitespaceChar(ch) || ch === 44 || ch === 39 || ch === 34) {
        break;
      }
      // Stop before inline ** comment if preceded by token? CMG comments start with **
      if (ch === 42 && i + 1 < len && source.charCodeAt(i + 1) === 42) {
        break;
      }
      i++;
    }
    const raw = source.slice(startOffset, i);
    const endCol = i - lineStartOffset + 1;
    const expanded = expandRepeatToken(raw);
    for (const part of expanded) {
      tokens.push({
        text: part,
        quoted: false,
        line,
        startColumn: startCol,
        endColumn: endCol,
        startOffset,
        endOffset: i,
      });
    }
  }

  return tokens;
}

function groupIntoRecords(tokens: CmgToken[]): CmgRecord[] {
  const records: CmgRecord[] = [];
  let current: CmgRecord | null = null;

  for (const tok of tokens) {
    if (!tok.quoted && tok.text.startsWith("*")) {
      const upper = tok.text.toUpperCase();
      const isOperateSubKeyword = current?.keyword === "*OPERATE" && upper === "*STEAM";
      if (!isOperateSubKeyword && TOP_LEVEL_KEYWORDS.has(upper)) {
        if (current) {
          records.push(current);
        }
        current = {
          keyword: upper,
          tokens: [],
          range: {
            startLine: tok.line,
            startColumn: tok.startColumn,
            endLine: tok.line,
            endColumn: tok.endColumn,
            startOffset: tok.startOffset,
            endOffset: tok.endOffset,
          },
        };
        continue;
      }
    }

    if (current) {
      current.tokens.push(tok);
      current.range.endLine = tok.line;
      current.range.endColumn = tok.endColumn;
      current.range.endOffset = tok.endOffset;
    }
  }

  if (current) {
    records.push(current);
  }

  return records;
}

function extractNumbers(tokens: CmgToken[]): number[] {
  const nums: number[] = [];
  for (const tok of tokens) {
    if (tok.quoted) continue;
    const v = parseFiniteFloat(tok.text);
    if (v !== undefined) {
      nums.push(v);
    }
  }
  return nums;
}

function meanOf(values: number[], fallback: number): number {
  if (values.length === 0) return fallback;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function hasSubKeyword(tokens: CmgToken[], kw: string): boolean {
  const target = kw.toUpperCase();
  for (const tok of tokens) {
    if (!tok.quoted && tok.text.toUpperCase() === target) return true;
  }
  return false;
}

function ensureComponent(components: CmgComponent[], index: number): CmgComponent {
  while (components.length <= index) {
    components.push({
      name: `COMP_${components.length + 1}`,
      moleFraction: 0,
    });
  }
  const comp = components[index];
  if (!comp) {
    const created: CmgComponent = { name: `COMP_${index + 1}`, moleFraction: 0 };
    components[index] = created;
    return created;
  }
  return comp;
}

function parseStoichTokens(tokens: CmgToken[], components: CmgComponent[]): Record<string, number> {
  const result: Record<string, number> = {};
  let posIdx = 0;
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) {
      i++;
      continue;
    }
    if (!tok.quoted && tok.text.startsWith("*")) {
      i++;
      continue;
    }
    const numVal = !tok.quoted ? parseFiniteFloat(tok.text) : undefined;
    if (numVal !== undefined) {
      if (numVal !== 0) {
        const compName = components[posIdx]?.name ?? `COMP_${posIdx + 1}`;
        result[compName] = numVal;
      }
      posIdx++;
      i++;
      continue;
    }
    // Named reactant/product followed by stoichiometric coefficient
    const nextTok = tokens[i + 1];
    const nextNum = nextTok && !nextTok.quoted ? parseFiniteFloat(nextTok.text) : undefined;
    if (nextNum !== undefined) {
      if (nextNum !== 0) {
        result[tok.text] = nextNum;
      }
      i += 2;
      continue;
    }
    // Named species without explicit coefficient -> 1.0
    result[tok.text] = 1.0;
    i++;
  }
  return result;
}

function padTwoDigits(n: number): string {
  const rounded = Math.floor(n);
  return rounded < 10 ? `0${rounded}` : `${rounded}`;
}

export function parseCmg(source: string, filename?: string): CmgDeck {
  const tokens = scanTokens(source);
  const records = groupIntoRecords(tokens);

  let title = "CMG Reservoir Simulation";
  let explicitMode: CmgSimulatorMode | undefined;
  let hasEosKeyword = false;
  let hasThermalKeyword = false;
  let units: CmgUnitSystem = "SI";
  let tempUnit: "C" | "F" | "K" = "C";
  let eos: "PR" | "SRK" | undefined;

  let ni = 1;
  let nj = 1;
  let nk = 1;
  let di = 100.0;
  let dj = 100.0;
  let dk = 20.0;
  let poro = 0.2;
  let explicitBasePoro = false;
  let matrixPoro: number | undefined;
  let fracturePoro: number | undefined;
  let permI = 100.0;
  let permJ = 100.0;
  let permK = 10.0;
  let dualPorosity = false;
  let dualPermeability = false;
  let fractureSpacing: { dx: number; dy: number; dz: number } | undefined;
  let gridRange: CmgRange | undefined;

  let diArray: number[] | undefined;
  let djArray: number[] | undefined;
  let dkArray: number[] | undefined;
  let poroArray: number[] | undefined;
  let permIArray: number[] | undefined;
  let permJArray: number[] | undefined;
  let permKArray: number[] | undefined;

  let initialPressure: number | undefined;
  let initialTemp: number | undefined;
  let initialSwat = 0.25;
  let rockHeatCapacity: number | undefined;

  const components: CmgComponent[] = [];
  const reactions: CmgReaction[] = [];
  const wells = new Map<string, CmgWell>();
  const dates: string[] = [];
  const rawKeywords: string[] = [];
  const undefinedWellReferences: CmgUndefinedWellReference[] = [];

  let activeWellName: string | null = null;
  let activeReaction: CmgReaction | null = null;

  for (const rec of records) {
    rawKeywords.push(rec.keyword);

    switch (rec.keyword) {
      case "*RESULTS": {
        if (hasSubKeyword(rec.tokens, "*IMEX")) explicitMode = "IMEX";
        else if (hasSubKeyword(rec.tokens, "*GEM")) explicitMode = "GEM";
        else if (hasSubKeyword(rec.tokens, "*STARS")) explicitMode = "STARS";
        break;
      }

      case "*TITLE":
      case "*TITLE1": {
        const titleParts = rec.tokens.map((t) => t.text).filter((s) => s.length > 0);
        if (titleParts.length > 0) {
          title = titleParts.join(" ");
        }
        break;
      }

      case "*INUNIT": {
        if (hasSubKeyword(rec.tokens, "*FIELD")) {
          units = "FIELD";
          tempUnit = "F";
        } else if (hasSubKeyword(rec.tokens, "*LAB")) {
          units = "LAB";
          tempUnit = "C";
        } else if (hasSubKeyword(rec.tokens, "*SI")) {
          units = "SI";
          tempUnit = hasSubKeyword(rec.tokens, "*K") || hasSubKeyword(rec.tokens, "*KELVIN") ? "K" : "C";
        }
        break;
      }

      case "*GRID": {
        gridRange = rec.range;
        const nums = extractNumbers(rec.tokens);
        if (nums.length >= 1 && nums[0] !== undefined) ni = Math.trunc(nums[0]);
        if (nums.length >= 2 && nums[1] !== undefined) nj = Math.trunc(nums[1]);
        if (nums.length >= 3 && nums[2] !== undefined) nk = Math.trunc(nums[2]);
        break;
      }

      case "*DI": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          di = meanOf(nums, di);
          if (nums.length > 1) diArray = nums;
        }
        break;
      }

      case "*DJ": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          dj = meanOf(nums, dj);
          if (nums.length > 1) djArray = nums;
        }
        break;
      }

      case "*DK": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          dk = meanOf(nums, dk);
          if (nums.length > 1) dkArray = nums;
        }
        break;
      }

      case "*POR": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          const val = meanOf(nums, poro);
          if (hasSubKeyword(rec.tokens, "*MATRIX")) {
            matrixPoro = val;
            if (!explicitBasePoro) poro = val;
          } else if (hasSubKeyword(rec.tokens, "*FRACTURE")) {
            fracturePoro = val;
            if (!explicitBasePoro && matrixPoro === undefined) poro = val;
          } else {
            poro = val;
            explicitBasePoro = true;
            if (nums.length > 1) poroArray = nums;
          }
        }
        break;
      }

      case "*PERMI": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          permI = meanOf(nums, permI);
          if (nums.length > 1) permIArray = nums;
        }
        break;
      }

      case "*PERMJ": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          permJ = meanOf(nums, permJ);
          if (nums.length > 1) permJArray = nums;
        }
        break;
      }

      case "*PERMK": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          permK = meanOf(nums, permK);
          if (nums.length > 1) permKArray = nums;
        }
        break;
      }

      case "*DUALPOR": {
        dualPorosity = true;
        break;
      }

      case "*DUALPERM": {
        dualPorosity = true;
        dualPermeability = true;
        break;
      }

      case "*DIFRAC": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length >= 3) {
          fractureSpacing = {
            dx: nums[0] ?? 1.0,
            dy: nums[1] ?? 1.0,
            dz: nums[2] ?? 1.0,
          };
        } else if (nums.length === 1 && nums[0] !== undefined) {
          fractureSpacing = { dx: nums[0], dy: nums[0], dz: nums[0] };
        } else if (nums.length === 2 && nums[0] !== undefined && nums[1] !== undefined) {
          fractureSpacing = { dx: nums[0], dy: nums[1], dz: nums[1] };
        }
        break;
      }

      case "*MODEL": {
        if (hasSubKeyword(rec.tokens, "*PR")) {
          eos = "PR";
          hasEosKeyword = true;
        } else if (hasSubKeyword(rec.tokens, "*SRK")) {
          eos = "SRK";
          hasEosKeyword = true;
        }
        break;
      }

      case "*COMPNAME": {
        let idx = 0;
        for (const tok of rec.tokens) {
          if (!tok.quoted && tok.text.startsWith("*")) continue;
          const comp = ensureComponent(components, idx);
          comp.name = tok.text;
          idx++;
        }
        break;
      }

      case "*ZGLOBAL": {
        const nums = extractNumbers(rec.tokens);
        for (let idx = 0; idx < nums.length; idx++) {
          const val = nums[idx];
          if (val !== undefined) {
            const comp = ensureComponent(components, idx);
            comp.moleFraction = val;
          }
        }
        break;
      }

      case "*MW": {
        const nums = extractNumbers(rec.tokens);
        for (let idx = 0; idx < nums.length; idx++) {
          const val = nums[idx];
          if (val !== undefined) ensureComponent(components, idx).mw = val;
        }
        break;
      }

      case "*PCRIT": {
        const nums = extractNumbers(rec.tokens);
        for (let idx = 0; idx < nums.length; idx++) {
          const val = nums[idx];
          if (val !== undefined) ensureComponent(components, idx).pc = val;
        }
        break;
      }

      case "*TCRIT": {
        const nums = extractNumbers(rec.tokens);
        for (let idx = 0; idx < nums.length; idx++) {
          const val = nums[idx];
          if (val !== undefined) ensureComponent(components, idx).tc = val;
        }
        break;
      }

      case "*AC": {
        const nums = extractNumbers(rec.tokens);
        for (let idx = 0; idx < nums.length; idx++) {
          const val = nums[idx];
          if (val !== undefined) ensureComponent(components, idx).acentric = val;
        }
        break;
      }

      case "*THERMAL":
      case "*STEAM": {
        hasThermalKeyword = true;
        break;
      }

      case "*TEMP":
      case "*TEMPK": {
        hasThermalKeyword = true;
        if (rec.keyword === "*TEMPK" || hasSubKeyword(rec.tokens, "*K") || hasSubKeyword(rec.tokens, "*KELVIN")) {
          tempUnit = "K";
        }
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          initialTemp = meanOf(nums, initialTemp ?? 60.0);
        }
        break;
      }

      case "*PRES": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          initialPressure = meanOf(nums, initialPressure ?? 20000.0);
        }
        break;
      }

      case "*SW": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0) {
          initialSwat = meanOf(nums, initialSwat);
        }
        break;
      }

      case "*ROCKCP": {
        hasThermalKeyword = true;
        const nums = extractNumbers(rec.tokens);
        if (nums.length > 0 && nums[0] !== undefined) {
          rockHeatCapacity = nums[0];
        }
        break;
      }

      case "*REACTION": {
        hasThermalKeyword = true;
        let rxnName = `Reaction_${reactions.length + 1}`;
        let idx = 0;
        while (idx < rec.tokens.length) {
          const tok = rec.tokens[idx];
          if (tok && (tok.quoted || !tok.text.startsWith("*"))) {
            if (!isNumericToken(tok.text) || tok.quoted) {
              rxnName = tok.text;
            }
            idx++;
            break;
          }
          idx++;
        }
        const rxn: CmgReaction = {
          name: rxnName,
          reactants: {},
          products: {},
          range: rec.range,
        };
        // Also parse inline sub-keywords if present on the *REACTION record
        for (let j = idx; j < rec.tokens.length; j++) {
          const t = rec.tokens[j];
          if (!t || t.quoted || !t.text.startsWith("*")) continue;
          const sub = t.text.toUpperCase();
          if (sub === "*REACTANTS" || sub === "*STOREAC") {
            const slice: CmgToken[] = [];
            for (let m = j + 1; m < rec.tokens.length; m++) {
              const nextT = rec.tokens[m];
              if (nextT && !nextT.quoted && nextT.text.startsWith("*")) break;
              if (nextT) slice.push(nextT);
            }
            Object.assign(rxn.reactants, parseStoichTokens(slice, components));
          } else if (sub === "*PRODUCTS" || sub === "*STOPROD") {
            const slice: CmgToken[] = [];
            for (let m = j + 1; m < rec.tokens.length; m++) {
              const nextT = rec.tokens[m];
              if (nextT && !nextT.quoted && nextT.text.startsWith("*")) break;
              if (nextT) slice.push(nextT);
            }
            Object.assign(rxn.products, parseStoichTokens(slice, components));
          } else if (sub === "*EACT") {
            const v = rec.tokens[j + 1] ? parseFiniteFloat(rec.tokens[j + 1]!.text) : undefined;
            if (v !== undefined) rxn.activationEnergy = v;
          } else if (sub === "*FREQFAC") {
            const v = rec.tokens[j + 1] ? parseFiniteFloat(rec.tokens[j + 1]!.text) : undefined;
            if (v !== undefined) rxn.frequencyFactor = v;
          } else if (sub === "*HREACT") {
            const v = rec.tokens[j + 1] ? parseFiniteFloat(rec.tokens[j + 1]!.text) : undefined;
            if (v !== undefined) rxn.enthalpy = v;
          }
        }
        reactions.push(rxn);
        activeReaction = rxn;
        break;
      }

      case "*REACTANTS":
      case "*STOREAC": {
        hasThermalKeyword = true;
        if (!activeReaction) {
          activeReaction = {
            name: `Reaction_${reactions.length + 1}`,
            reactants: {},
            products: {},
            range: rec.range,
          };
          reactions.push(activeReaction);
        }
        Object.assign(activeReaction.reactants, parseStoichTokens(rec.tokens, components));
        break;
      }

      case "*PRODUCTS":
      case "*STOPROD": {
        hasThermalKeyword = true;
        if (!activeReaction) {
          activeReaction = {
            name: `Reaction_${reactions.length + 1}`,
            reactants: {},
            products: {},
            range: rec.range,
          };
          reactions.push(activeReaction);
        }
        Object.assign(activeReaction.products, parseStoichTokens(rec.tokens, components));
        break;
      }

      case "*EACT": {
        if (activeReaction) {
          const nums = extractNumbers(rec.tokens);
          if (nums[0] !== undefined) activeReaction.activationEnergy = nums[0];
        }
        break;
      }

      case "*FREQFAC": {
        if (activeReaction) {
          const nums = extractNumbers(rec.tokens);
          if (nums[0] !== undefined) activeReaction.frequencyFactor = nums[0];
        }
        break;
      }

      case "*HREACT": {
        if (activeReaction) {
          const nums = extractNumbers(rec.tokens);
          if (nums[0] !== undefined) activeReaction.enthalpy = nums[0];
        }
        break;
      }

      case "*WELL": {
        // *WELL 'PROD1' or *WELL 1 'PROD1'
        let wellName: string | undefined;
        for (const tok of rec.tokens) {
          if (!tok.quoted && tok.text.startsWith("*")) continue;
          if (tok.quoted || !isNumericToken(tok.text)) {
            wellName = tok.text;
            break;
          }
        }
        if (wellName) {
          activeWellName = wellName;
          if (!wells.has(wellName)) {
            wells.set(wellName, {
              name: wellName,
              type: "PRODUCER",
              i: 1,
              j: 1,
              k1: 1,
              k2: 1,
              operateMode: "BHP",
              targetValue: units === "FIELD" ? 1500.0 : 10000.0,
              range: rec.range,
            });
          }
        }
        break;
      }

      case "*PRODUCER":
      case "*INJECTOR": {
        const wellType = rec.keyword === "*INJECTOR" ? "INJECTOR" : "PRODUCER";
        let wellName: string | undefined;
        for (const tok of rec.tokens) {
          if (!tok.quoted && tok.text.startsWith("*")) continue;
          if (tok.quoted || !isNumericToken(tok.text)) {
            wellName = tok.text;
            break;
          }
        }
        if (wellName) {
          activeWellName = wellName;
          const existing = wells.get(wellName);
          if (existing) {
            existing.type = wellType;
          } else {
            wells.set(wellName, {
              name: wellName,
              type: wellType,
              i: 1,
              j: 1,
              k1: 1,
              k2: 1,
              operateMode: "BHP",
              targetValue:
                wellType === "INJECTOR" ? (units === "FIELD" ? 4000.0 : 25000.0) : units === "FIELD" ? 1500.0 : 10000.0,
              range: rec.range,
            });
          }
        } else if (activeWellName) {
          const active = wells.get(activeWellName);
          if (active) active.type = wellType;
        }
        break;
      }

      case "*OPERATE": {
        let explicitWellName: string | undefined;
        let mode: CmgWell["operateMode"] = "BHP";
        let targetValue: number | undefined;

        for (let idx = 0; idx < rec.tokens.length; idx++) {
          const tok = rec.tokens[idx];
          if (!tok) continue;
          const upper = tok.text.toUpperCase();
          if (!tok.quoted && tok.text.startsWith("*")) {
            if (upper === "*BHP") mode = "BHP";
            else if (upper === "*STO") mode = "STO";
            else if (upper === "*STW") mode = "STW";
            else if (upper === "*STG") mode = "STG";
            else if (upper === "*STEAM") {
              mode = "STEAM";
              hasThermalKeyword = true;
            }
            continue;
          }
          const numVal = !tok.quoted ? parseFiniteFloat(tok.text) : undefined;
          if (numVal !== undefined) {
            if (targetValue === undefined) targetValue = numVal;
            continue;
          }
          if (upper === "BHP" || upper === "STO" || upper === "STW" || upper === "STG" || upper === "STEAM") {
            mode = upper;
            if (upper === "STEAM") hasThermalKeyword = true;
            continue;
          }
          if (!explicitWellName && idx === 0) {
            explicitWellName = tok.text;
          }
        }

        const targetName = explicitWellName ?? activeWellName;
        if (!targetName || !wells.has(targetName)) {
          undefinedWellReferences.push({
            wellName: targetName ?? "<unspecified>",
            keyword: "*OPERATE",
            range: rec.range,
          });
          break;
        }
        const well = wells.get(targetName)!;
        well.operateMode = mode;
        if (targetValue !== undefined) {
          well.targetValue = targetValue;
        }
        if (mode === "STEAM") {
          well.type = "INJECTOR";
        }
        break;
      }

      case "*STEAMQUAL": {
        hasThermalKeyword = true;
        const nums = extractNumbers(rec.tokens);
        if (nums[0] !== undefined && activeWellName) {
          const well = wells.get(activeWellName);
          if (well) well.steamQuality = nums[0];
        }
        break;
      }

      case "*TINJW":
      case "*INJTEMP": {
        hasThermalKeyword = true;
        const nums = extractNumbers(rec.tokens);
        if (nums[0] !== undefined && activeWellName) {
          const well = wells.get(activeWellName);
          if (well) well.injTemp = nums[0];
        }
        break;
      }

      case "*PERF": {
        let explicitWellName: string | undefined;
        const coordTokens: CmgToken[] = [];

        for (const tok of rec.tokens) {
          if (!tok.quoted && tok.text.startsWith("*")) continue;
          const isColonRange = !tok.quoted && tok.text.includes(":");
          const isNum = !tok.quoted && parseFiniteFloat(tok.text) !== undefined;
          if (!isNum && !isColonRange && coordTokens.length === 0 && !explicitWellName) {
            explicitWellName = tok.text;
          } else {
            coordTokens.push(tok);
          }
        }

        const targetName = explicitWellName ?? activeWellName;
        if (!targetName || !wells.has(targetName)) {
          undefinedWellReferences.push({
            wellName: targetName ?? "<unspecified>",
            keyword: "*PERF",
            range: rec.range,
          });
          break;
        }

        const well = wells.get(targetName)!;
        // Group coordTokens by source line (supports multi-line *PERF or single-line i j k1 k2)
        const byLine = new Map<number, CmgToken[]>();
        for (const ct of coordTokens) {
          const arr = byLine.get(ct.line) ?? [];
          arr.push(ct);
          byLine.set(ct.line, arr);
        }

        const parsedPerfs: CmgWellPerforation[] = [];
        for (const lineTokens of byLine.values()) {
          const vals: number[] = [];
          for (const lt of lineTokens) {
            if (!lt.quoted && lt.text.includes(":")) {
              const colonIdx = lt.text.indexOf(":");
              const a = parseFiniteFloat(lt.text.slice(0, colonIdx));
              const b = parseFiniteFloat(lt.text.slice(colonIdx + 1));
              if (a !== undefined) vals.push(Math.trunc(a));
              if (b !== undefined) vals.push(Math.trunc(b));
            } else {
              const n = parseFiniteFloat(lt.text);
              if (n !== undefined) vals.push(Math.trunc(n));
            }
          }
          if (vals.length >= 3) {
            const pi = vals[0]!;
            const pj = vals[1]!;
            const pk1 = vals[2]!;
            const pk2 = vals[3] !== undefined && lineTokens.length >= 4 ? vals[3]! : pk1;
            const firstTok = lineTokens[0];
            const lastTok = lineTokens[lineTokens.length - 1];
            parsedPerfs.push({
              i: pi,
              j: pj,
              k1: Math.min(pk1, pk2),
              k2: Math.max(pk1, pk2),
              range:
                firstTok && lastTok
                  ? {
                      startLine: firstTok.line,
                      startColumn: firstTok.startColumn,
                      endLine: lastTok.line,
                      endColumn: lastTok.endColumn,
                      startOffset: firstTok.startOffset,
                      endOffset: lastTok.endOffset,
                    }
                  : rec.range,
            });
          }
        }

        if (parsedPerfs.length > 0) {
          well.perforations = [...(well.perforations ?? []), ...parsedPerfs];
          const first = well.perforations[0]!;
          well.i = first.i;
          well.j = first.j;
          well.k1 = Math.min(...well.perforations.map((p) => p.k1));
          well.k2 = Math.max(...well.perforations.map((p) => p.k2));
        }
        break;
      }

      case "*DATE": {
        const nums = extractNumbers(rec.tokens);
        if (nums.length >= 3 && nums[0] !== undefined && nums[1] !== undefined && nums[2] !== undefined) {
          dates.push(`${Math.trunc(nums[0])}-${padTwoDigits(nums[1])}-${padTwoDigits(nums[2])}`);
        } else if (rec.tokens.length > 0) {
          dates.push(rec.tokens.map((t) => t.text).join("-"));
        }
        break;
      }

      default:
        break;
    }
  }

  const mode: CmgSimulatorMode = explicitMode ?? (hasEosKeyword ? "GEM" : hasThermalKeyword ? "STARS" : "IMEX");

  const defaultPressure = units === "FIELD" ? 3000.0 : 20000.0;
  const defaultTemp = units === "FIELD" ? 150.0 : tempUnit === "K" ? 333.15 : 60.0;

  return {
    title,
    mode,
    units,
    grid: {
      ni,
      nj,
      nk,
      di,
      dj,
      dk,
      poro,
      permI,
      permJ,
      permK,
      dualPorosity,
      dualPermeability,
      ...(fractureSpacing !== undefined ? { fractureSpacing } : {}),
      ...(matrixPoro !== undefined ? { matrixPoro } : {}),
      ...(fracturePoro !== undefined ? { fracturePoro } : {}),
      ...(diArray !== undefined ? { diArray } : {}),
      ...(djArray !== undefined ? { djArray } : {}),
      ...(dkArray !== undefined ? { dkArray } : {}),
      ...(poroArray !== undefined ? { poroArray } : {}),
      ...(permIArray !== undefined ? { permIArray } : {}),
      ...(permJArray !== undefined ? { permJArray } : {}),
      ...(permKArray !== undefined ? { permKArray } : {}),
      ...(gridRange !== undefined ? { range: gridRange } : {}),
    },
    ...(eos !== undefined ? { eos } : {}),
    components,
    reactions,
    initialPressure: initialPressure ?? defaultPressure,
    initialTemp: initialTemp ?? defaultTemp,
    initialSwat,
    tempUnit,
    ...(rockHeatCapacity !== undefined ? { rockHeatCapacity } : {}),
    wells,
    dates,
    rawKeywords,
    ...(undefinedWellReferences.length > 0 ? { undefinedWellReferences } : {}),
    ...(filename !== undefined ? { sourceFile: filename } : {}),
  };
}

export function serializeCmg(deck: CmgDeck): string {
  const lines: string[] = [];
  lines.push(`** CMG ${deck.mode} Reservoir Simulation Deck`);
  lines.push(`*RESULTS *SIMULATOR *${deck.mode}`);
  lines.push(`*TITLE1 '${deck.title}'`);
  lines.push(`*INUNIT *${deck.units}`);
  lines.push(``);

  lines.push(`*GRID *CART ${deck.grid.ni} ${deck.grid.nj} ${deck.grid.nk}`);
  lines.push(`*DI *CON ${deck.grid.di}`);
  lines.push(`*DJ *CON ${deck.grid.dj}`);
  lines.push(`*DK *CON ${deck.grid.dk}`);

  if (deck.grid.dualPermeability) lines.push(`*DUALPERM`);
  else if (deck.grid.dualPorosity) lines.push(`*DUALPOR`);

  if (deck.grid.fractureSpacing) {
    const fs = deck.grid.fractureSpacing;
    lines.push(`*DIFRAC *CON ${fs.dx} ${fs.dy} ${fs.dz}`);
  }

  if (deck.grid.matrixPoro !== undefined) {
    lines.push(`*POR *MATRIX *CON ${deck.grid.matrixPoro}`);
  }
  if (deck.grid.fracturePoro !== undefined) {
    lines.push(`*POR *FRACTURE *CON ${deck.grid.fracturePoro}`);
  }
  if (deck.grid.matrixPoro === undefined && deck.grid.fracturePoro === undefined) {
    lines.push(`*POR *CON ${deck.grid.poro}`);
  }
  lines.push(`*PERMI *CON ${deck.grid.permI}`);
  lines.push(`*PERMJ *CON ${deck.grid.permJ}`);
  lines.push(`*PERMK *CON ${deck.grid.permK}`);
  lines.push(``);

  if (deck.eos) {
    lines.push(`*MODEL *${deck.eos}`);
  }
  if (deck.components.length > 0) {
    lines.push(`*COMPNAME ${deck.components.map((c) => `'${c.name}'`).join(" ")}`);
    lines.push(`*ZGLOBAL ${deck.components.map((c) => c.moleFraction).join(" ")}`);
  }
  if (deck.rockHeatCapacity !== undefined) {
    lines.push(`*ROCKCP ${deck.rockHeatCapacity}`);
  }
  lines.push(`*PRES *CON ${deck.initialPressure}`);
  lines.push(`*TEMP *CON ${deck.initialTemp}`);
  lines.push(`*SW *CON ${deck.initialSwat}`);
  lines.push(``);

  for (const rxn of deck.reactions) {
    lines.push(`*REACTION '${rxn.name}'`);
    const rEntries = Object.entries(rxn.reactants);
    if (rEntries.length > 0) {
      lines.push(`*REACTANTS ${rEntries.map(([k, v]) => `'${k}' ${v}`).join(" ")}`);
    }
    const pEntries = Object.entries(rxn.products);
    if (pEntries.length > 0) {
      lines.push(`*PRODUCTS ${pEntries.map(([k, v]) => `'${k}' ${v}`).join(" ")}`);
    }
    if (rxn.frequencyFactor !== undefined) lines.push(`*FREQFAC ${rxn.frequencyFactor}`);
    if (rxn.activationEnergy !== undefined) lines.push(`*EACT ${rxn.activationEnergy}`);
    if (rxn.enthalpy !== undefined) lines.push(`*HREACT ${rxn.enthalpy}`);
  }

  for (const well of deck.wells.values()) {
    lines.push(`*WELL '${well.name}'`);
    lines.push(`*${well.type} '${well.name}'`);
    const bound = well.operateMode === "BHP" ? "*MIN" : "*MAX";
    lines.push(`*OPERATE ${bound} *${well.operateMode} ${well.targetValue}`);
    if (well.steamQuality !== undefined) lines.push(`*STEAMQUAL ${well.steamQuality}`);
    if (well.injTemp !== undefined) lines.push(`*TINJW ${well.injTemp}`);
    lines.push(`*PERF *GEO '${well.name}'`);
    lines.push(`  ${well.i} ${well.j} ${well.k1} ${well.k2}`);
  }

  for (const d of deck.dates) {
    const parts = d.split("-");
    if (parts.length === 3) {
      lines.push(
        `*DATE ${Number.parseInt(parts[0]!, 10)} ${Number.parseInt(parts[1]!, 10)} ${Number.parseInt(parts[2]!, 10)}`,
      );
    }
  }
  lines.push(`*STOP`);

  return lines.join("\n");
}
