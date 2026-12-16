// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Halliburton Landmark Nexus Parser & Serializer.
 *
 * Parses `.fcs` master control files and structured ASCII Nexus reservoir + surface network decks
 * (`TITLE`, `ENGLISH`/`METRIC`/`LAB`, `NX`/`NY`/`NZ`/`GRID`, `DX`/`DY`/`DZ`, `PORO`, `KX`/`KY`/`KZ`,
 * `PERMX`/`PERMY`/`PERMZ`, `PRESSURE`/`PINIT`, `WELLSPEC`, `NODES`, `CONNS`, `WELLHEAD`, `CONSTRAINTS`, `TIME`).
 */

import type {
  NexusDeck,
  NexusNode,
  NexusNodeType,
  NexusRange,
  NexusUnitSystem,
  NexusWellCompletion,
  NexusWellSpec,
} from "../types.js";

const FCS_FILE_KEYWORDS = new Set([
  "RUNCONTROL_FILE",
  "GRID_FILE",
  "WELLS_FILE",
  "SURFACE_FILE",
  "RECURRENT_FILE",
  "NET_FILE",
  "NETWORK_FILE",
  "PVT_FILE",
  "RELPERM_FILE",
  "EQUIL_FILE",
  "ROCK_FILE",
  "PROPS_FILE",
  "INITIAL_FILE",
  "RUNCONTROL",
  "INCLUDE",
]);

const TOP_LEVEL_KEYWORDS = new Set([
  "TITLE",
  "ENGLISH",
  "METRIC",
  "LAB",
  "RUNCONTROL",
  "GRID",
  "NETWORK",
  "NX",
  "NY",
  "NZ",
  "DX",
  "DY",
  "DZ",
  "PORO",
  "KX",
  "KY",
  "KZ",
  "PERMX",
  "PERMY",
  "PERMZ",
  "PRESSURE",
  "PINIT",
  "SW",
  "SWAT",
  "SWINIT",
  "WELLSPEC",
  "ENDWELLSPEC",
  "NODES",
  "ENDNODES",
  "CONNS",
  "ENDCONNS",
  "WELLHEAD",
  "ENDWELLHEAD",
  "CONSTRAINTS",
  "ENDCONSTRAINTS",
  "TIME",
  "END",
  ...FCS_FILE_KEYWORDS,
]);

function stripBangComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "!" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function tokenizeLine(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === ",") {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

function isNaToken(tok: string | undefined): boolean {
  if (!tok) return true;
  const u = tok.toUpperCase();
  return u === "NA" || u === "*" || u === "-";
}

function parseOptionalNumber(tok: string | undefined): number | undefined {
  if (isNaToken(tok)) return undefined;
  const n = Number(tok);
  return Number.isFinite(n) ? n : undefined;
}

function parseNumberOrDefault(tok: string | undefined, fallback: number): number {
  const n = parseOptionalNumber(tok);
  return n !== undefined ? n : fallback;
}

function isNumericToken(tok: string | undefined): boolean {
  if (!tok) return false;
  return !Number.isNaN(Number(tok)) && Number.isFinite(Number(tok));
}

function makeRange(lineNum: number, lineLen: number, startOffset: number): NexusRange {
  return {
    startLine: lineNum,
    startColumn: 1,
    endLine: lineNum,
    endColumn: Math.max(1, lineLen + 1),
    startOffset,
    endOffset: startOffset + lineLen,
  };
}

function normalizeNodeType(raw: string | undefined): NexusNodeType {
  const u = (raw ?? "JUNCTION").toUpperCase();
  if (u === "WELLHEAD" || u === "WELL") return "WELLHEAD";
  if (u === "MANIFOLD") return "MANIFOLD";
  if (u === "SEPARATOR" || u === "SEP") return "SEPARATOR";
  if (u === "SINK") return "SINK";
  return "JUNCTION";
}

function extractKeyValuePairs(tokens: string[]): { positional: string[]; kv: Record<string, string> } {
  const positional: string[] = [];
  const kv: Record<string, string> = {};
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0 && eqIdx < tok.length - 1) {
      const k = tok.slice(0, eqIdx).toUpperCase();
      const v = tok.slice(eqIdx + 1);
      kv[k] = v;
    } else if (tok === "=" && positional.length > 0 && i + 1 < tokens.length) {
      const k = positional.pop()!.toUpperCase();
      kv[k] = tokens[i + 1]!;
      i++;
    } else {
      positional.push(tok);
    }
  }
  return { positional, kv };
}

function extractScalarValue(tokensAfterKw: string[]): number | undefined {
  for (const tok of tokensAfterKw) {
    const upper = tok.toUpperCase();
    if (upper === "CON" || upper === "VALUE" || upper === "=") continue;
    const starIdx = tok.indexOf("*");
    if (starIdx > 0) {
      const rhs = tok.slice(starIdx + 1);
      const n = parseOptionalNumber(rhs);
      if (n !== undefined) return n;
    }
    const n = parseOptionalNumber(tok);
    if (n !== undefined) return n;
  }
  return undefined;
}

export function parseNexus(
  source: string,
  filename?: string,
  fileResolver?: (filePath: string) => string | undefined,
): NexusDeck {
  const deck: NexusDeck = {
    title: "Nexus Coupled Field Simulation",
    units: "ENGLISH",
    fcsFiles: {},
    grid: {
      nx: 10,
      ny: 10,
      nz: 3,
      dx: 100.0,
      dy: 100.0,
      dz: 20.0,
      poro: 0.2,
      permX: 100.0,
      permY: 100.0,
      permZ: 10.0,
    },
    initialPressure: 4000.0,
    initialSwat: 0.2,
    wells: new Map<string, NexusWellSpec>(),
    network: {
      nodes: new Map<string, NexusNode>(),
      connections: [],
      wellheads: new Map<string, string>(),
      constraints: [],
    },
    timeSteps: [],
    rawKeywords: [],
    sourceFile: filename,
  };

  let explicitInitialPressure = false;
  const visited = new Set<string>();
  if (filename) visited.add(filename);

  function parseSingleSource(src: string): void {
    const lines = src.split(/\r?\n/);
    let lineOffset = 0;

    let activeTable: "WELLSPEC" | "NODES" | "CONNS" | "WELLHEAD" | "CONSTRAINTS" | "TIME" | null = null;
    let activeWellName: string | null = null;
    let activeHeaders: string[] | null = null;
    let pendingScalarKeyword: string | null = null;
    let expectTitleNextLine = false;

    for (let idx = 0; idx < lines.length; idx++) {
      const rawLine = lines[idx] ?? "";
      const lineNum = idx + 1;
      const cleanLine = stripBangComment(rawLine);
      const trimmed = cleanLine.trim();
      const range = makeRange(lineNum, rawLine.length, lineOffset);

      if (trimmed.length === 0) {
        lineOffset += rawLine.length + 1;
        continue;
      }

      const tokens = tokenizeLine(trimmed);
      if (tokens.length === 0) {
        lineOffset += rawLine.length + 1;
        continue;
      }

      if (expectTitleNextLine) {
        const firstUpper = tokens[0]!.toUpperCase();
        if (!TOP_LEVEL_KEYWORDS.has(firstUpper)) {
          deck.title = trimmed;
          expectTitleNextLine = false;
          lineOffset += rawLine.length + 1;
          continue;
        }
        expectTitleNextLine = false;
      }

      const firstUpper = tokens[0]!.toUpperCase();

      // Handle pending scalar value on next line (e.g. `DX\n  100.0`)
      if (pendingScalarKeyword && !TOP_LEVEL_KEYWORDS.has(firstUpper)) {
        const val = extractScalarValue(tokens);
        if (val !== undefined) {
          applyScalarProperty(pendingScalarKeyword, val, range);
          pendingScalarKeyword = null;
          lineOffset += rawLine.length + 1;
          continue;
        }
        pendingScalarKeyword = null;
      }

      // Check if a top-level keyword starts here
      if (TOP_LEVEL_KEYWORDS.has(firstUpper)) {
        // Closing block markers
        if (
          firstUpper === "ENDWELLSPEC" ||
          firstUpper === "ENDNODES" ||
          firstUpper === "ENDCONNS" ||
          firstUpper === "ENDWELLHEAD" ||
          firstUpper === "ENDCONSTRAINTS" ||
          firstUpper === "END"
        ) {
          deck.rawKeywords.push(firstUpper);
          activeTable = null;
          activeWellName = null;
          activeHeaders = null;
          pendingScalarKeyword = null;
          lineOffset += rawLine.length + 1;
          continue;
        }

        // Check `RUNCONTROL` when used as `.fcs` file reference vs section keyword
        if (firstUpper === "RUNCONTROL" && tokens.length >= 2 && !isNumericToken(tokens[1])) {
          const targetFile = tokens[1] === "=" ? tokens[2] : tokens[1];
          if (targetFile) {
            deck.rawKeywords.push("RUNCONTROL");
            deck.fcsFiles["RUNCONTROL"] = targetFile;
            if (fileResolver && !visited.has(targetFile)) {
              visited.add(targetFile);
              const sub = fileResolver(targetFile);
              if (sub !== undefined) parseSingleSource(sub);
            }
            activeTable = null;
            lineOffset += rawLine.length + 1;
            continue;
          }
        }

        if (FCS_FILE_KEYWORDS.has(firstUpper) && firstUpper !== "RUNCONTROL") {
          deck.rawKeywords.push(firstUpper);
          const { positional, kv } = extractKeyValuePairs(tokens);
          const targetFile = kv[firstUpper] ?? positional[1];
          if (targetFile) {
            deck.fcsFiles[firstUpper] = targetFile;
            if (fileResolver && !visited.has(targetFile)) {
              visited.add(targetFile);
              const sub = fileResolver(targetFile);
              if (sub !== undefined) parseSingleSource(sub);
            }
          }
          activeTable = null;
          lineOffset += rawLine.length + 1;
          continue;
        }

        deck.rawKeywords.push(firstUpper);
        pendingScalarKeyword = null;

        if (firstUpper === "TITLE") {
          activeTable = null;
          const rest = trimmed.slice(tokens[0]!.length).trim();
          if (rest.length > 0) {
            deck.title = rest.replace(/^['"]|['"]$/g, "");
          } else {
            expectTitleNextLine = true;
          }
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "ENGLISH" || firstUpper === "METRIC" || firstUpper === "LAB") {
          activeTable = null;
          deck.units = firstUpper as NexusUnitSystem;
          if (!explicitInitialPressure) {
            deck.initialPressure = firstUpper === "ENGLISH" ? 4000.0 : firstUpper === "METRIC" ? 275.0 : 200.0;
          }
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "RUNCONTROL" || firstUpper === "NETWORK") {
          activeTable = null;
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "GRID") {
          activeTable = null;
          const nums = tokens
            .slice(1)
            .map((t) => parseOptionalNumber(t))
            .filter((n): n is number => n !== undefined);
          if (nums.length >= 3) {
            deck.grid.nx = Math.trunc(nums[0]!);
            deck.grid.ny = Math.trunc(nums[1]!);
            deck.grid.nz = Math.trunc(nums[2]!);
            deck.grid.range = range;
          }
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (
          firstUpper === "NX" ||
          firstUpper === "NY" ||
          firstUpper === "NZ" ||
          firstUpper === "DX" ||
          firstUpper === "DY" ||
          firstUpper === "DZ" ||
          firstUpper === "PORO" ||
          firstUpper === "KX" ||
          firstUpper === "KY" ||
          firstUpper === "KZ" ||
          firstUpper === "PERMX" ||
          firstUpper === "PERMY" ||
          firstUpper === "PERMZ" ||
          firstUpper === "PRESSURE" ||
          firstUpper === "PINIT" ||
          firstUpper === "SW" ||
          firstUpper === "SWAT" ||
          firstUpper === "SWINIT"
        ) {
          activeTable = null;
          const val = extractScalarValue(tokens.slice(1));
          if (val !== undefined) {
            applyScalarProperty(firstUpper, val, range);
          } else {
            pendingScalarKeyword = firstUpper;
          }
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "WELLSPEC") {
          activeTable = "WELLSPEC";
          activeHeaders = null;
          activeWellName = tokens[1] ?? null;
          if (activeWellName && !deck.wells.has(activeWellName)) {
            deck.wells.set(activeWellName, {
              name: activeWellName,
              completions: [],
              range,
            });
          }
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "NODES") {
          activeTable = "NODES";
          activeHeaders = null;
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "CONNS") {
          activeTable = "CONNS";
          activeHeaders = null;
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "WELLHEAD") {
          activeTable = "WELLHEAD";
          activeHeaders = null;
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "CONSTRAINTS") {
          activeTable = "CONSTRAINTS";
          activeHeaders = null;
          lineOffset += rawLine.length + 1;
          continue;
        }

        if (firstUpper === "TIME") {
          activeTable = "TIME";
          for (const tok of tokens.slice(1)) {
            const n = parseOptionalNumber(tok);
            if (n !== undefined) deck.timeSteps.push(n);
          }
          lineOffset += rawLine.length + 1;
          continue;
        }
      }

      // Inside an active table block
      if (activeTable === "TIME") {
        for (const tok of tokens) {
          const n = parseOptionalNumber(tok);
          if (n !== undefined) deck.timeSteps.push(n);
        }
        lineOffset += rawLine.length + 1;
        continue;
      }

      if (activeTable === "WELLSPEC") {
        if (isWellspecHeader(tokens)) {
          activeHeaders = tokens.map((t) => t.toUpperCase());
        } else {
          parseWellspecRow(tokens, range);
        }
        lineOffset += rawLine.length + 1;
        continue;
      }

      if (activeTable === "NODES") {
        if (isNodesHeader(tokens)) {
          activeHeaders = tokens.map((t) => t.toUpperCase());
        } else {
          parseNodeRow(tokens, range);
        }
        lineOffset += rawLine.length + 1;
        continue;
      }

      if (activeTable === "CONNS") {
        if (isConnsHeader(tokens)) {
          activeHeaders = tokens.map((t) => t.toUpperCase());
        } else {
          parseConnRow(tokens, range);
        }
        lineOffset += rawLine.length + 1;
        continue;
      }

      if (activeTable === "WELLHEAD") {
        if (isWellheadHeader(tokens)) {
          activeHeaders = tokens.map((t) => t.toUpperCase());
        } else {
          parseWellheadRow(tokens);
        }
        lineOffset += rawLine.length + 1;
        continue;
      }

      if (activeTable === "CONSTRAINTS") {
        if (isConstraintsHeader(tokens)) {
          activeHeaders = tokens.map((t) => t.toUpperCase());
        } else {
          parseConstraintRow(tokens, range);
        }
        lineOffset += rawLine.length + 1;
        continue;
      }

      // Generic `.fcs`-style `<KEY>_FILE <path>` outside predefined list
      if (firstUpper.endsWith("_FILE") && tokens.length >= 2) {
        const targetFile = tokens[1] === "=" ? tokens[2] : tokens[1];
        if (targetFile) {
          deck.rawKeywords.push(firstUpper);
          deck.fcsFiles[firstUpper] = targetFile;
          if (fileResolver && !visited.has(targetFile)) {
            visited.add(targetFile);
            const sub = fileResolver(targetFile);
            if (sub !== undefined) parseSingleSource(sub);
          }
        }
      }

      lineOffset += rawLine.length + 1;
    }

    function applyScalarProperty(kw: string, val: number, range: NexusRange): void {
      if (kw === "NX") {
        deck.grid.nx = val;
        deck.grid.range = range;
      } else if (kw === "NY") {
        deck.grid.ny = val;
        deck.grid.range = range;
      } else if (kw === "NZ") {
        deck.grid.nz = val;
        deck.grid.range = range;
      } else if (kw === "DX") {
        deck.grid.dx = val;
        deck.grid.range = range;
      } else if (kw === "DY") {
        deck.grid.dy = val;
        deck.grid.range = range;
      } else if (kw === "DZ") {
        deck.grid.dz = val;
        deck.grid.range = range;
      } else if (kw === "PORO") {
        deck.grid.poro = val;
        deck.grid.range = range;
      } else if (kw === "KX" || kw === "PERMX") {
        deck.grid.permX = val;
        deck.grid.range = range;
      } else if (kw === "KY" || kw === "PERMY") {
        deck.grid.permY = val;
        deck.grid.range = range;
      } else if (kw === "KZ" || kw === "PERMZ") {
        deck.grid.permZ = val;
        deck.grid.range = range;
      } else if (kw === "PRESSURE" || kw === "PINIT") {
        deck.initialPressure = val;
        explicitInitialPressure = true;
      } else if (kw === "SW" || kw === "SWAT" || kw === "SWINIT") {
        deck.initialSwat = val;
      }
    }

    function parseWellspecRow(tokens: string[], range: NexusRange): void {
      const { positional, kv } = extractKeyValuePairs(tokens);
      let wellName = activeWellName;
      let startCol = 0;

      if (!wellName && positional.length > 0 && !isNumericToken(positional[0])) {
        wellName = positional[0]!;
        startCol = 1;
      }
      if (!wellName) wellName = "WELL1";

      let iVal = 1;
      let jVal = 1;
      let kVal = 1;
      let radius: number | undefined;
      let skin: number | undefined;
      let wi: number | undefined;

      if (activeHeaders) {
        for (let c = 0; c < activeHeaders.length && c < positional.length; c++) {
          const h = activeHeaders[c]!;
          const v = positional[c];
          if (h === "WELL" || h === "NAME" || h === "WELLNAME") {
            if (v && !isNaToken(v)) wellName = v;
          } else if (h === "IW" || h === "I") {
            iVal = Math.trunc(parseNumberOrDefault(v, iVal));
          } else if (h === "JW" || h === "J") {
            jVal = Math.trunc(parseNumberOrDefault(v, jVal));
          } else if (h === "L" || h === "K") {
            kVal = Math.trunc(parseNumberOrDefault(v, kVal));
          } else if (h === "RAD" || h === "RADW" || h === "RADIUS") {
            radius = parseOptionalNumber(v);
          } else if (h === "SKIN") {
            skin = parseOptionalNumber(v);
          } else if (h === "WI" || h === "KH") {
            wi = parseOptionalNumber(v);
          }
        }
      } else {
        iVal = Math.trunc(parseNumberOrDefault(positional[startCol], 1));
        jVal = Math.trunc(parseNumberOrDefault(positional[startCol + 1], 1));
        kVal = Math.trunc(parseNumberOrDefault(positional[startCol + 2], 1));
        radius = parseOptionalNumber(positional[startCol + 3]);
        skin = parseOptionalNumber(positional[startCol + 4]);
        wi = parseOptionalNumber(positional[startCol + 5]);
      }

      if (kv["IW"] || kv["I"]) iVal = Math.trunc(parseNumberOrDefault(kv["IW"] ?? kv["I"], iVal));
      if (kv["JW"] || kv["J"]) jVal = Math.trunc(parseNumberOrDefault(kv["JW"] ?? kv["J"], jVal));
      if (kv["L"] || kv["K"]) kVal = Math.trunc(parseNumberOrDefault(kv["L"] ?? kv["K"], kVal));
      if (kv["RADW"] || kv["RAD"] || kv["RADIUS"])
        radius = parseOptionalNumber(kv["RADW"] ?? kv["RAD"] ?? kv["RADIUS"]);
      if (kv["SKIN"]) skin = parseOptionalNumber(kv["SKIN"]);
      if (kv["WI"]) wi = parseOptionalNumber(kv["WI"]);

      const completion: NexusWellCompletion = {
        i: iVal,
        j: jVal,
        k: kVal,
        ...(radius !== undefined ? { radius } : {}),
        ...(skin !== undefined ? { skin } : {}),
        ...(wi !== undefined ? { wi } : {}),
        range,
      };

      const existing = deck.wells.get(wellName);
      if (existing) {
        existing.completions.push(completion);
      } else {
        deck.wells.set(wellName, {
          name: wellName,
          completions: [completion],
          range,
        });
      }
    }

    function parseNodeRow(tokens: string[], range: NexusRange): void {
      const { positional, kv } = extractKeyValuePairs(tokens);
      if (positional.length === 0) return;

      let name = positional[0]!;
      let type = normalizeNodeType(positional[1]);
      let depth: number | undefined = parseOptionalNumber(positional[2]);
      let fixedPressure: number | undefined = parseOptionalNumber(positional[3]);

      if (activeHeaders) {
        depth = undefined;
        fixedPressure = undefined;
        for (let c = 0; c < activeHeaders.length && c < positional.length; c++) {
          const h = activeHeaders[c]!;
          const v = positional[c];
          if (h === "NAME" || h === "NODE") {
            if (v) name = v;
          } else if (h === "TYPE") {
            type = normalizeNodeType(v);
          } else if (h === "DEPTH") {
            depth = parseOptionalNumber(v);
          } else if (h === "PFIXED" || h === "PRESSURE" || h === "P" || h === "FIXEDPRESSURE") {
            fixedPressure = parseOptionalNumber(v);
          }
        }
      }

      if (kv["TYPE"]) type = normalizeNodeType(kv["TYPE"]);
      if (kv["DEPTH"]) depth = parseOptionalNumber(kv["DEPTH"]);
      if (kv["PFIXED"] || kv["PRESSURE"] || kv["P"]) {
        fixedPressure = parseOptionalNumber(kv["PFIXED"] ?? kv["PRESSURE"] ?? kv["P"]);
      }

      deck.network.nodes.set(name, {
        name,
        type,
        ...(depth !== undefined ? { depth } : {}),
        ...(fixedPressure !== undefined ? { fixedPressure } : {}),
        range,
      });
    }

    function parseConnRow(tokens: string[], range: NexusRange): void {
      const { positional, kv } = extractKeyValuePairs(tokens);
      if (positional.length < 3 && !kv["DIAM"] && !kv["DIAMETER"]) return;

      let name = positional[0] ?? `CONN_${deck.network.connections.length + 1}`;
      let fromNode = positional[1] ?? "";
      let toNode = positional[2] ?? "";
      let diameter = parseNumberOrDefault(positional[3], 0);
      let length = parseNumberOrDefault(positional[4], 0);
      let roughness = parseOptionalNumber(positional[5]);
      let chokeDiameter = parseOptionalNumber(positional[6]);

      if (activeHeaders) {
        roughness = undefined;
        chokeDiameter = undefined;
        for (let c = 0; c < activeHeaders.length && c < positional.length; c++) {
          const h = activeHeaders[c]!;
          const v = positional[c];
          if (h === "NAME" || h === "CONN") {
            if (v) name = v;
          } else if (h === "NODEIN" || h === "FROM" || h === "FROMNODE" || h === "IN") {
            if (v) fromNode = v;
          } else if (h === "NODEOUT" || h === "TO" || h === "TONODE" || h === "OUT") {
            if (v) toNode = v;
          } else if (h === "DIAM" || h === "DIAMETER" || h === "ID") {
            diameter = parseNumberOrDefault(v, 0);
          } else if (h === "LENGTH" || h === "LEN") {
            length = parseNumberOrDefault(v, 0);
          } else if (h === "ROUGH" || h === "ROUGHNESS") {
            roughness = parseOptionalNumber(v);
          } else if (h === "CHOKE" || h === "CHOKEDIAMETER" || h === "CHOKE_DIAM") {
            chokeDiameter = parseOptionalNumber(v);
          }
        }
      }

      if (kv["FROM"] || kv["NODEIN"]) fromNode = kv["FROM"] ?? kv["NODEIN"]!;
      if (kv["TO"] || kv["NODEOUT"]) toNode = kv["TO"] ?? kv["NODEOUT"]!;
      if (kv["DIAM"] || kv["DIAMETER"]) diameter = parseNumberOrDefault(kv["DIAM"] ?? kv["DIAMETER"], diameter);
      if (kv["LENGTH"] || kv["LEN"]) length = parseNumberOrDefault(kv["LENGTH"] ?? kv["LEN"], length);
      if (kv["ROUGH"] || kv["ROUGHNESS"]) roughness = parseOptionalNumber(kv["ROUGH"] ?? kv["ROUGHNESS"]);
      if (kv["CHOKE"] || kv["CHOKEDIAMETER"]) {
        chokeDiameter = parseOptionalNumber(kv["CHOKE"] ?? kv["CHOKEDIAMETER"]);
      }

      deck.network.connections.push({
        name,
        fromNode,
        toNode,
        diameter,
        length,
        ...(roughness !== undefined ? { roughness } : {}),
        ...(chokeDiameter !== undefined ? { chokeDiameter } : {}),
        range,
      });
    }

    function parseWellheadRow(tokens: string[]): void {
      const { positional, kv } = extractKeyValuePairs(tokens);
      let well = positional[0];
      let node = positional[1];

      if (activeHeaders) {
        for (let c = 0; c < activeHeaders.length && c < positional.length; c++) {
          const h = activeHeaders[c]!;
          const v = positional[c];
          if (h === "WELL" || h === "WELLNAME") well = v;
          if (h === "NODE" || h === "NODENAME" || h === "WELLHEAD") node = v;
        }
      }
      if (kv["WELL"]) well = kv["WELL"];
      if (kv["NODE"]) node = kv["NODE"];

      if (well && node) {
        deck.network.wellheads.set(well, node);
      }
    }

    function parseConstraintRow(tokens: string[], range: NexusRange): void {
      const { positional, kv } = extractKeyValuePairs(tokens);
      if (positional.length === 0) return;

      let target = positional[0]!;
      let maxRate = parseOptionalNumber(positional[1]);
      let minPressure = parseOptionalNumber(positional[2]);
      let maxPressure = parseOptionalNumber(positional[3]);

      if (activeHeaders) {
        maxRate = undefined;
        minPressure = undefined;
        maxPressure = undefined;
        for (let c = 0; c < activeHeaders.length && c < positional.length; c++) {
          const h = activeHeaders[c]!;
          const v = positional[c];
          if (h === "TARGET" || h === "WELL" || h === "NODE" || h === "NAME") {
            if (v) target = v;
          } else if (h === "MAXRATE" || h === "QMAX" || h === "QOMAX") {
            maxRate = parseOptionalNumber(v);
          } else if (h === "MINP" || h === "PMIN" || h === "MINPRESSURE") {
            minPressure = parseOptionalNumber(v);
          } else if (h === "MAXP" || h === "PMAX" || h === "MAXPRESSURE") {
            maxPressure = parseOptionalNumber(v);
          }
        }
      }

      if (kv["MAXRATE"] || kv["QMAX"]) maxRate = parseOptionalNumber(kv["MAXRATE"] ?? kv["QMAX"]);
      if (kv["MINP"] || kv["PMIN"] || kv["MINPRESSURE"]) {
        minPressure = parseOptionalNumber(kv["MINP"] ?? kv["PMIN"] ?? kv["MINPRESSURE"]);
      }
      if (kv["MAXP"] || kv["PMAX"] || kv["MAXPRESSURE"]) {
        maxPressure = parseOptionalNumber(kv["MAXP"] ?? kv["PMAX"] ?? kv["MAXPRESSURE"]);
      }

      deck.network.constraints.push({
        target,
        ...(maxRate !== undefined ? { maxRate } : {}),
        ...(minPressure !== undefined ? { minPressure } : {}),
        ...(maxPressure !== undefined ? { maxPressure } : {}),
        range,
      });
    }
  }

  parseSingleSource(source);
  return deck;
}

function isWellspecHeader(tokens: string[]): boolean {
  const upper = tokens.map((t) => t.toUpperCase());
  return (
    upper.includes("IW") ||
    upper.includes("JW") ||
    upper.includes("RADW") ||
    (upper.includes("I") && upper.includes("J") && (upper.includes("K") || upper.includes("L")))
  );
}

function isNodesHeader(tokens: string[]): boolean {
  const upper = tokens.map((t) => t.toUpperCase());
  return upper.includes("NAME") && upper.includes("TYPE");
}

function isConnsHeader(tokens: string[]): boolean {
  const upper = tokens.map((t) => t.toUpperCase());
  return (
    upper.includes("NODEIN") ||
    upper.includes("NODEOUT") ||
    (upper.includes("FROM") && upper.includes("TO")) ||
    (upper.includes("DIAM") && upper.includes("LENGTH")) ||
    (upper.includes("DIAMETER") && upper.includes("LENGTH"))
  );
}

function isWellheadHeader(tokens: string[]): boolean {
  const upper = tokens.map((t) => t.toUpperCase());
  return upper.includes("WELL") && (upper.includes("NODE") || upper.includes("WELLHEAD"));
}

function isConstraintsHeader(tokens: string[]): boolean {
  const upper = tokens.map((t) => t.toUpperCase());
  return upper.includes("TARGET") || upper.includes("MAXRATE") || upper.includes("MINP") || upper.includes("MAXP");
}

/**
 * Serializes a `NexusDeck` back into structured Nexus ASCII deck format.
 */
export function serializeNexus(deck: NexusDeck): string {
  const lines: string[] = [];
  lines.push(`! ====================================================================`);
  lines.push(`! Halliburton Nexus Coupled Reservoir & Surface Network Deck`);
  lines.push(`! ====================================================================`);
  lines.push(`TITLE ${deck.title}`);
  lines.push(`${deck.units}`);
  lines.push(``);

  for (const [key, val] of Object.entries(deck.fcsFiles)) {
    lines.push(`${key} ${val}`);
  }
  if (Object.keys(deck.fcsFiles).length > 0) lines.push(``);

  lines.push(`GRID`);
  lines.push(`NX ${deck.grid.nx}`);
  lines.push(`NY ${deck.grid.ny}`);
  lines.push(`NZ ${deck.grid.nz}`);
  lines.push(`DX CON ${deck.grid.dx}`);
  lines.push(`DY CON ${deck.grid.dy}`);
  lines.push(`DZ CON ${deck.grid.dz}`);
  lines.push(`PORO CON ${deck.grid.poro}`);
  lines.push(`KX CON ${deck.grid.permX}`);
  lines.push(`KY CON ${deck.grid.permY}`);
  lines.push(`KZ CON ${deck.grid.permZ}`);
  lines.push(`PRESSURE CON ${deck.initialPressure}`);
  lines.push(`SW CON ${deck.initialSwat}`);
  lines.push(``);

  for (const well of deck.wells.values()) {
    lines.push(`WELLSPEC ${well.name}`);
    lines.push(`  IW JW L RADW SKIN WI`);
    for (const c of well.completions) {
      lines.push(`  ${c.i} ${c.j} ${c.k} ${c.radius ?? 0.25} ${c.skin ?? 0.0} ${c.wi !== undefined ? c.wi : "NA"}`);
    }
    lines.push(`ENDWELLSPEC`);
  }
  lines.push(``);

  if (deck.network.nodes.size > 0) {
    lines.push(`NODES`);
    lines.push(`  NAME TYPE DEPTH PFIXED`);
    for (const n of deck.network.nodes.values()) {
      lines.push(`  ${n.name} ${n.type} ${n.depth ?? 0.0} ${n.fixedPressure !== undefined ? n.fixedPressure : "NA"}`);
    }
    lines.push(`ENDNODES`);
  }

  if (deck.network.connections.length > 0) {
    lines.push(`CONNS`);
    lines.push(`  NAME NODEIN NODEOUT DIAM LENGTH ROUGH CHOKE`);
    for (const c of deck.network.connections) {
      lines.push(
        `  ${c.name} ${c.fromNode} ${c.toNode} ${c.diameter} ${c.length} ${c.roughness ?? 0.00015} ${
          c.chokeDiameter !== undefined ? c.chokeDiameter : "NA"
        }`,
      );
    }
    lines.push(`ENDCONNS`);
  }

  if (deck.network.wellheads.size > 0) {
    lines.push(`WELLHEAD`);
    lines.push(`  WELL NODE`);
    for (const [w, n] of deck.network.wellheads.entries()) {
      lines.push(`  ${w} ${n}`);
    }
    lines.push(`ENDWELLHEAD`);
  }

  if (deck.network.constraints.length > 0) {
    lines.push(`CONSTRAINTS`);
    lines.push(`  TARGET MAXRATE MINP MAXP`);
    for (const con of deck.network.constraints) {
      lines.push(`  ${con.target} ${con.maxRate ?? "NA"} ${con.minPressure ?? "NA"} ${con.maxPressure ?? "NA"}`);
    }
    lines.push(`ENDCONSTRAINTS`);
  }

  if (deck.timeSteps.length > 0) {
    lines.push(`TIME ${deck.timeSteps.join(" ")}`);
  }

  lines.push(`END`);
  return lines.join("\n");
}
