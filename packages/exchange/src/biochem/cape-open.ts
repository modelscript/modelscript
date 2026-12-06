// SPDX-License-Identifier: AGPL-3.0-or-later

import { escapeXml } from "./xml-utils.js";

/**
 * Official CAPE-OPEN Process Modeling Component (PMC) Category IDs (CATIDs).
 */
export const CAPE_OPEN_CATEGORY_IDS = {
  THERMO_PROPERTY_PACKAGE: "678c09a1-7d66-11d2-a67d-00105a42887f",
  THERMO_SYSTEM: "678c09a3-7d66-11d2-a67d-00105a42887f",
  UNIT_OPERATION: "678c09a5-7d66-11d2-a67d-00105a42887f",
  MATERIAL_OBJECT: "678c09a4-7d66-11d2-a67d-00105a42887f",
} as const;

export type CapeOpenVersion = "1.1" | "1.2";

export interface CapeOpenMetadata {
  name: string;
  description?: string | undefined;
  capeVersion?: CapeOpenVersion | undefined;
  componentVersion?: string | undefined;
  clsid?: string | undefined;
  progId?: string | undefined;
  vendor?: string | undefined;
  about?: string | undefined;
  helpUrl?: string | undefined;
  categories?: readonly string[] | undefined;
}

export interface CapeOpenCompound {
  id: string;
  name: string;
  formula?: string | undefined;
  molecularWeight?: number | undefined;
  boilingPoint?: number | undefined;
  casNumber?: string | undefined;
}

export interface CapeOpenPhaseState {
  phaseLabel: string;
  phaseFraction: number;
  composition: Record<string, number>;
  properties?: Record<string, number[]> | undefined;
}

export interface CapeOpenMaterialObject {
  id: string;
  compounds: readonly string[];
  temperature: number;
  pressure: number;
  composition: Record<string, number>;
  basis?: "mole" | "mass" | undefined;
  totalFlow?: number | undefined;
  phases?: Record<string, CapeOpenPhaseState> | undefined;
}

export type CapeOpenFlashType = "TP" | "PH" | "PS" | "PVF" | "TVF";

export interface CapeOpenFlashSpec {
  flashType: CapeOpenFlashType;
  temperature?: number | undefined;
  pressure?: number | undefined;
  enthalpy?: number | undefined;
  entropy?: number | undefined;
  vaporFraction?: number | undefined;
  solutionType?: "Unspecified" | "Normal" | "Retrograde" | undefined;
}

export interface CapeOpenEquilibriumResult {
  converged: boolean;
  temperature: number;
  pressure: number;
  vaporFraction: number;
  phases: Record<string, CapeOpenPhaseState>;
}

export interface CapeOpenPropertyPackage {
  readonly metadata: CapeOpenMetadata;
  getCompoundList(): CapeOpenCompound[];
  getPhaseList(): string[];
  calcSinglePhaseProp(
    props: readonly string[],
    phaseLabel: string,
    material: CapeOpenMaterialObject,
  ): Record<string, number[]>;
  calcEquilibrium(specification: CapeOpenFlashSpec, material: CapeOpenMaterialObject): CapeOpenEquilibriumResult;
}

export interface CapeOpenPort {
  name: string;
  description?: string | undefined;
  direction: "inlet" | "outlet" | "unspecified";
  portType: "material" | "energy" | "information";
  connectedObject?: CapeOpenMaterialObject | undefined;
}

export interface CapeOpenParameter {
  name: string;
  description?: string | undefined;
  value: number | string | boolean;
  unit?: string | undefined;
  mode?: "input" | "output" | "inputOutput" | undefined;
  minValue?: number | undefined;
  maxValue?: number | undefined;
}

export interface CapeOpenUnitOperationValidation {
  valid: boolean;
  message: string;
}

export interface CapeOpenUnitOperation {
  readonly metadata: CapeOpenMetadata;
  ports: CapeOpenPort[];
  parameters: CapeOpenParameter[];
  validate(): CapeOpenUnitOperationValidation;
  calculate(): void | Promise<void>;
}

export interface CapeOpenThermoEvaluator {
  evaluateSinglePhaseProp?:
    | ((
        props: readonly string[],
        phaseLabel: string,
        material: CapeOpenMaterialObject,
        compounds: readonly CapeOpenCompound[],
      ) => Record<string, number[]>)
    | undefined;
  evaluateEquilibrium?:
    | ((
        spec: CapeOpenFlashSpec,
        material: CapeOpenMaterialObject,
        compounds: readonly CapeOpenCompound[],
      ) => CapeOpenEquilibriumResult)
    | undefined;
}

export interface CapeOpenPropertyPackageConfig extends CapeOpenThermoEvaluator {
  metadata: CapeOpenMetadata;
  compounds: readonly CapeOpenCompound[];
  phases?: readonly string[] | undefined;
  evaluator?: CapeOpenThermoEvaluator | undefined;
}

const GAS_CONSTANT_J_MOL_K = 8.314462618;

function validateMaterialInput(material: CapeOpenMaterialObject, validCompounds: ReadonlySet<string>): void {
  if (!Number.isFinite(material.temperature) || material.temperature <= 0) {
    throw new Error(`CAPE-OPEN invalid material temperature: ${material.temperature} K`);
  }
  if (!Number.isFinite(material.pressure) || material.pressure <= 0) {
    throw new Error(`CAPE-OPEN invalid material pressure: ${material.pressure} Pa`);
  }
  if (material.compounds.length === 0) {
    throw new Error("CAPE-OPEN material object must declare at least one compound.");
  }
  for (const compId of material.compounds) {
    if (!validCompounds.has(compId)) {
      throw new Error(`CAPE-OPEN unknown compound '${compId}' in material object.`);
    }
  }
}

function defaultSinglePhaseEval(
  props: readonly string[],
  phaseLabel: string,
  material: CapeOpenMaterialObject,
  compounds: readonly CapeOpenCompound[],
): Record<string, number[]> {
  const compoundById = new Map(compounds.map((c) => [c.id, c]));
  const result: Record<string, number[]> = {};
  const t = material.temperature;
  const p = material.pressure;
  const isVapor = phaseLabel.toLowerCase() === "vapor";

  let meanMw = 0;
  for (const id of material.compounds) {
    const frac = material.composition[id] ?? 0;
    const mw = compoundById.get(id)?.molecularWeight ?? 18.01528;
    meanMw += frac * mw;
  }

  for (const prop of props) {
    const key = prop.toLowerCase();
    if (key === "molecularweight") {
      result[prop] = [meanMw];
    } else if (key === "density") {
      // Ideal gas molar density (mol/m3) for vapor, nominal condensed density for liquid
      const molarDensity = isVapor ? p / (GAS_CONSTANT_J_MOL_K * t) : 55500;
      result[prop] = [molarDensity];
    } else if (key === "enthalpy") {
      const cp = isVapor ? 33.6 : 75.3;
      result[prop] = [cp * (t - 298.15)];
    } else if (key === "fugacitycoefficient") {
      result[prop] = material.compounds.map(() => (isVapor ? 1.0 : 0.5));
    } else {
      result[prop] = material.compounds.map(() => 0);
    }
  }

  return result;
}

function defaultEquilibriumEval(spec: CapeOpenFlashSpec, material: CapeOpenMaterialObject): CapeOpenEquilibriumResult {
  const temperature = spec.temperature ?? material.temperature;
  const pressure = spec.pressure ?? material.pressure;
  const vaporFraction = spec.vaporFraction ?? (temperature >= 373.15 ? 1.0 : 0.0);
  const liquidFraction = 1 - vaporFraction;

  return {
    converged: true,
    temperature,
    pressure,
    vaporFraction,
    phases: {
      Vapor: {
        phaseLabel: "Vapor",
        phaseFraction: vaporFraction,
        composition: { ...material.composition },
      },
      Liquid: {
        phaseLabel: "Liquid",
        phaseFraction: liquidFraction,
        composition: { ...material.composition },
      },
    },
  };
}

/**
 * Wrap a thermo/flash evaluator into a CAPE-OPEN 1.1/1.2 `CapeOpenPropertyPackage`.
 */
export function createCapeOpenPropertyPackageAdapter(config: CapeOpenPropertyPackageConfig): CapeOpenPropertyPackage {
  if (config.compounds.length === 0) {
    throw new Error("CAPE-OPEN property package requires at least one compound.");
  }

  const compounds = config.compounds.map((c) => ({ ...c }));
  const compoundIds = new Set(compounds.map((c) => c.id));
  const phases = config.phases ? [...config.phases] : ["Vapor", "Liquid"];
  const phaseSet = new Set(phases);

  const evalSingle = config.evaluateSinglePhaseProp ?? config.evaluator?.evaluateSinglePhaseProp;
  const evalEq = config.evaluateEquilibrium ?? config.evaluator?.evaluateEquilibrium;

  const metadata: CapeOpenMetadata = {
    ...config.metadata,
    capeVersion: config.metadata.capeVersion ?? "1.2",
    categories: config.metadata.categories ?? [CAPE_OPEN_CATEGORY_IDS.THERMO_PROPERTY_PACKAGE],
  };

  return {
    metadata,
    getCompoundList() {
      return compounds.map((c) => ({ ...c }));
    },
    getPhaseList() {
      return [...phases];
    },
    calcSinglePhaseProp(props, phaseLabel, material) {
      if (!phaseSet.has(phaseLabel) && phaseLabel !== "Overall") {
        throw new Error(`CAPE-OPEN unknown phase '${phaseLabel}'. Available phases: ${phases.join(", ")}.`);
      }
      validateMaterialInput(material, compoundIds);
      if (evalSingle) {
        return evalSingle(props, phaseLabel, material, compounds);
      }
      return defaultSinglePhaseEval(props, phaseLabel, material, compounds);
    },
    calcEquilibrium(specification, material) {
      validateMaterialInput(material, compoundIds);
      if (evalEq) {
        return evalEq(specification, material, compounds);
      }
      return defaultEquilibriumEval(specification, material);
    },
  };
}

/**
 * Generate a CAPE-OPEN Process Modeling Component (PMC) registration XML document.
 */
export function exportCapeOpenMetadataXml(meta: CapeOpenMetadata): string {
  const capeVersion = meta.capeVersion ?? "1.2";
  const clsid = meta.clsid ?? "00000000-0000-0000-0000-000000000000";
  const componentVersion = meta.componentVersion ?? "1.0.0";
  const categories =
    meta.categories && meta.categories.length > 0 ? meta.categories : [CAPE_OPEN_CATEGORY_IDS.THERMO_PROPERTY_PACKAGE];

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<CapeOpenRegistration capeVersion="${escapeXml(capeVersion)}">`,
    `  <Name>${escapeXml(meta.name)}</Name>`,
  ];

  if (meta.description !== undefined) {
    lines.push(`  <Description>${escapeXml(meta.description)}</Description>`);
  }
  lines.push(`  <CLSID>${escapeXml(clsid)}</CLSID>`);
  if (meta.progId !== undefined) {
    lines.push(`  <ProgID>${escapeXml(meta.progId)}</ProgID>`);
  }
  lines.push(`  <ComponentVersion>${escapeXml(componentVersion)}</ComponentVersion>`);
  if (meta.vendor !== undefined) {
    lines.push(`  <Vendor>${escapeXml(meta.vendor)}</Vendor>`);
  }
  if (meta.about !== undefined) {
    lines.push(`  <About>${escapeXml(meta.about)}</About>`);
  }
  if (meta.helpUrl !== undefined) {
    lines.push(`  <HelpURL>${escapeXml(meta.helpUrl)}</HelpURL>`);
  }

  lines.push("  <Categories>");
  for (const catId of categories) {
    lines.push(`    <CategoryID>${escapeXml(catId)}</CategoryID>`);
  }
  lines.push("  </Categories>");
  lines.push("</CapeOpenRegistration>");

  return lines.join("\n");
}
