// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/physicell — PhysiCell / MultiCellDS XML Parser.
 *
 * Parses `<PhysiCell_settings>` and `<MultiCellDS>` documents using the native
 * WASM GLR XML parser, extracting `<domain>`, `<overall>`, `<microenvironment_setup>`,
 * `<cell_definitions>`, and `<user_parameters>`.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument, type XmlElement } from "@modelscript/dsl/xml";
import type {
  PhysiCellCellDefinition,
  PhysiCellCycle,
  PhysiCellCyclePhaseRate,
  PhysiCellDeathModel,
  PhysiCellDocument,
  PhysiCellDomain,
  PhysiCellMotility,
  PhysiCellOverall,
  PhysiCellRange,
  PhysiCellSecretion,
  PhysiCellSubstrate,
  PhysiCellUserParameter,
} from "../types.js";

export interface ParsePhysicellOptions {
  cstTree?: { rootNode?: unknown } | null | undefined;
}

function localName(tag: string): string {
  const idx = tag.indexOf(":");
  return (idx >= 0 ? tag.slice(idx + 1) : tag).toLowerCase();
}

function getAttr(elem: XmlElement, ...names: string[]): string | undefined {
  const targets = names.map((n) => n.toLowerCase());
  for (const attr of elem.attributes) {
    const loc = localName(attr.name);
    if (targets.includes(attr.name.toLowerCase()) || targets.includes(loc)) {
      return attr.value;
    }
  }
  return undefined;
}

function findChild(elem: XmlElement, name: string): XmlElement | undefined {
  const target = name.toLowerCase();
  return elem.children.find((c) => localName(c.name) === target);
}

function findChildren(elem: XmlElement, name: string): XmlElement[] {
  const target = name.toLowerCase();
  return elem.children.filter((c) => localName(c.name) === target);
}

function getNumericText(elem: XmlElement | undefined): number | undefined {
  if (!elem) return undefined;
  const raw = elem.text.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function getBoolText(elem: XmlElement | undefined): boolean | undefined {
  if (!elem) return undefined;
  const raw = elem.text.trim().toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return undefined;
}

function getBoolAttr(elem: XmlElement, ...names: string[]): boolean | undefined {
  const raw = getAttr(elem, ...names)
    ?.trim()
    .toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return undefined;
}

function computeRange(source: string, elem: XmlElement): PhysiCellRange {
  let line = 1;
  let col = 1;
  let startLine = 1;
  let startCol = 1;
  let endLine = 1;
  let endCol = 1;

  const start = elem.start;
  const end = elem.end;

  for (let i = 0; i < source.length; i++) {
    if (i === start) {
      startLine = line;
      startCol = col;
    }
    if (i === end) {
      endLine = line;
      endCol = col;
      break;
    }
    if (source.charCodeAt(i) === 10) {
      line++;
      col = 1;
    } else {
      col++;
    }
  }

  return {
    startLine,
    startColumn: startCol,
    endLine: Math.max(startLine, endLine),
    endColumn: Math.max(1, endCol),
    startOffset: start,
    endOffset: end,
  };
}

function parseXmlSafely(xmlContent: string, cstTree?: { rootNode?: unknown } | null): XmlDocument {
  let wasmParser: { parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null } | null = null;
  try {
    wasmParser = getOrLoadLanguageWasmParser("physicell", import.meta.url) as unknown as {
      parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null;
    };
  } catch {
    wasmParser = null;
  }
  return parseXmlWithWasmParser(xmlContent, wasmParser as never, cstTree as never);
}

function parseDomain(domainElem: XmlElement, source: string): PhysiCellDomain {
  return {
    xMin: getNumericText(findChild(domainElem, "x_min")),
    xMax: getNumericText(findChild(domainElem, "x_max")),
    yMin: getNumericText(findChild(domainElem, "y_min")),
    yMax: getNumericText(findChild(domainElem, "y_max")),
    zMin: getNumericText(findChild(domainElem, "z_min")),
    zMax: getNumericText(findChild(domainElem, "z_max")),
    dx: getNumericText(findChild(domainElem, "dx")),
    dy: getNumericText(findChild(domainElem, "dy")),
    dz: getNumericText(findChild(domainElem, "dz")),
    use2D: getBoolText(findChild(domainElem, "use_2d")),
    range: computeRange(source, domainElem),
  };
}

function parseOverall(overallElem: XmlElement, source: string): PhysiCellOverall {
  return {
    maxTime: getNumericText(findChild(overallElem, "max_time")),
    timeUnits: findChild(overallElem, "time_units")?.text.trim(),
    spaceUnits: findChild(overallElem, "space_units")?.text.trim(),
    dtDiffusion: getNumericText(findChild(overallElem, "dt_diffusion")),
    dtMechanics: getNumericText(findChild(overallElem, "dt_mechanics")),
    dtPhenotype: getNumericText(findChild(overallElem, "dt_phenotype")),
    ompNumThreads: getNumericText(findChild(overallElem, "omp_num_threads")),
    range: computeRange(source, overallElem),
  };
}

function parseSubstrate(varElem: XmlElement, idx: number, source: string): PhysiCellSubstrate {
  const id = getAttr(varElem, "ID", "id") ?? String(idx);
  const name = getAttr(varElem, "name") ?? `substrate_${idx}`;
  const units = getAttr(varElem, "units");

  const physSet = findChild(varElem, "physical_parameter_set") ?? varElem;
  const diffusionCoefficient = getNumericText(findChild(physSet, "diffusion_coefficient"));
  const decayRate = getNumericText(findChild(physSet, "decay_rate"));
  const initialCondition = getNumericText(findChild(varElem, "initial_condition"));
  const dirichletElem = findChild(varElem, "dirichlet_boundary_condition");

  return {
    id,
    name,
    units,
    diffusionCoefficient,
    decayRate,
    initialCondition,
    dirichletBoundaryEnabled: dirichletElem ? getBoolAttr(dirichletElem, "enabled") : undefined,
    dirichletBoundaryValue: getNumericText(dirichletElem),
    range: computeRange(source, varElem),
  };
}

function parseCellDefinition(cellElem: XmlElement, idx: number, source: string): PhysiCellCellDefinition {
  const id = getAttr(cellElem, "ID", "id") ?? String(idx);
  const name = getAttr(cellElem, "name") ?? `cell_${idx}`;
  const parentType = getAttr(cellElem, "parent_type");

  const phenotypeElem = findChild(cellElem, "phenotype") ?? cellElem;

  let cycle: PhysiCellCycle | undefined;
  const cycleElem = findChild(phenotypeElem, "cycle");
  if (cycleElem) {
    const phaseTransitionRates: PhysiCellCyclePhaseRate[] = [];
    const ratesElem = findChild(cycleElem, "phase_transition_rates") ?? findChild(cycleElem, "transition_rates");
    if (ratesElem) {
      for (const rateElem of findChildren(ratesElem, "rate")) {
        const startIndex = Number(getAttr(rateElem, "start_index") ?? "0");
        const endIndex = Number(getAttr(rateElem, "end_index") ?? "0");
        const rateVal = getNumericText(rateElem) ?? 0;
        const fixedDuration = getBoolAttr(rateElem, "fixed_duration");
        phaseTransitionRates.push({
          startIndex: Number.isFinite(startIndex) ? startIndex : 0,
          endIndex: Number.isFinite(endIndex) ? endIndex : 0,
          rate: rateVal,
          fixedDuration,
        });
      }
    }
    cycle = {
      code: getAttr(cycleElem, "code"),
      name: getAttr(cycleElem, "name"),
      phaseTransitionRates,
    };
  }

  const deathModels: PhysiCellDeathModel[] = [];
  const deathElem = findChild(phenotypeElem, "death");
  if (deathElem) {
    for (const modelElem of findChildren(deathElem, "model")) {
      const rateElem = findChild(modelElem, "death_rate") ?? findChild(modelElem, "rate");
      deathModels.push({
        code: getAttr(modelElem, "code"),
        name: getAttr(modelElem, "name") ?? "death",
        deathRate: getNumericText(rateElem),
        range: computeRange(source, modelElem),
      });
    }
  }

  let motility: PhysiCellMotility | undefined;
  const motilityElem = findChild(phenotypeElem, "motility");
  if (motilityElem) {
    const optElem = findChild(motilityElem, "options");
    const chemoElem = optElem ? findChild(optElem, "chemotaxis") : findChild(motilityElem, "chemotaxis");
    motility = {
      speed: getNumericText(findChild(motilityElem, "speed")),
      persistenceTime: getNumericText(findChild(motilityElem, "persistence_time")),
      migrationBias: getNumericText(findChild(motilityElem, "migration_bias")),
      enabled: optElem ? getBoolText(findChild(optElem, "enabled")) : undefined,
      use2D: optElem ? getBoolText(findChild(optElem, "use_2d")) : undefined,
      chemotaxisEnabled: chemoElem ? getBoolText(findChild(chemoElem, "enabled")) : undefined,
      chemotaxisSubstrate: chemoElem ? findChild(chemoElem, "substrate")?.text.trim() : undefined,
    };
  }

  const secretions: PhysiCellSecretion[] = [];
  const secretionElem = findChild(phenotypeElem, "secretion");
  if (secretionElem) {
    for (const subElem of findChildren(secretionElem, "substrate")) {
      const substrateName = getAttr(subElem, "name") ?? "";
      if (!substrateName) continue;
      secretions.push({
        substrateName,
        secretionRate: getNumericText(findChild(subElem, "secretion_rate")),
        secretionTarget: getNumericText(findChild(subElem, "secretion_target")),
        uptakeRate: getNumericText(findChild(subElem, "uptake_rate")),
        netExportRate: getNumericText(findChild(subElem, "net_export_rate")),
      });
    }
  }

  const volumeElem = findChild(phenotypeElem, "volume");
  const volumeTotal = volumeElem ? getNumericText(findChild(volumeElem, "total")) : undefined;
  const initialPopulation = getNumericText(findChild(cellElem, "initial_population"));

  return {
    id,
    name,
    parentType,
    initialPopulation,
    volumeTotal,
    cycle,
    deathModels,
    motility,
    secretions,
    range: computeRange(source, cellElem),
  };
}

export function parsePhysicell(
  xmlContent: string,
  sourceFile?: string,
  options?: ParsePhysicellOptions,
): PhysiCellDocument {
  const xmlDoc = parseXmlSafely(xmlContent, options?.cstTree);
  const root = xmlDoc.root;
  const rootTag = root ? localName(root.name) : undefined;
  const isKnownRoot = rootTag === "physicell_settings" || rootTag === "multicellds";

  const settingsElem =
    rootTag === "physicell_settings"
      ? root
      : root
        ? (findChild(root, "physicell_settings") ?? (rootTag === "multicellds" ? root : undefined))
        : undefined;

  const container = settingsElem ?? root;

  const domainElem = container ? findChild(container, "domain") : undefined;
  const domain = domainElem ? parseDomain(domainElem, xmlContent) : undefined;

  const overallElem = container ? findChild(container, "overall") : undefined;
  const overall = overallElem ? parseOverall(overallElem, xmlContent) : undefined;

  const substrates: PhysiCellSubstrate[] = [];
  const microElem = container
    ? (findChild(container, "microenvironment_setup") ?? findChild(container, "microenvironment"))
    : undefined;
  if (microElem) {
    const varElems = findChildren(microElem, "variable");
    for (let i = 0; i < varElems.length; i++) {
      substrates.push(parseSubstrate(varElems[i]!, i, xmlContent));
    }
  }

  const cellDefinitions: PhysiCellCellDefinition[] = [];
  const cellDefsElem = container ? findChild(container, "cell_definitions") : undefined;
  if (cellDefsElem) {
    const defs = findChildren(cellDefsElem, "cell_definition");
    for (let i = 0; i < defs.length; i++) {
      cellDefinitions.push(parseCellDefinition(defs[i]!, i, xmlContent));
    }
  }

  const userParameters = new Map<string, PhysiCellUserParameter>();
  const userParamsElem = container ? findChild(container, "user_parameters") : undefined;
  if (userParamsElem) {
    for (const pElem of userParamsElem.children) {
      const pName = pElem.name;
      const val = pElem.text.trim();
      const numVal = val !== "" ? Number(val) : NaN;
      userParameters.set(pName, {
        name: pName,
        value: val,
        numericValue: Number.isFinite(numVal) ? numVal : undefined,
        units: getAttr(pElem, "units"),
        type: getAttr(pElem, "type"),
        range: computeRange(xmlContent, pElem),
      });
    }
  }

  return {
    hasPhysiCellRoot: isKnownRoot,
    rootTagName: root?.name,
    version: root ? getAttr(root, "version") : undefined,
    domain,
    overall,
    substrates,
    cellDefinitions,
    userParameters,
    range: root ? computeRange(xmlContent, root) : undefined,
    sourceFile,
  };
}
