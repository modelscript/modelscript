// SPDX-License-Identifier: AGPL-3.0-or-later

export type PetabTsvRow = Record<string, string>;
export type PetabTsvRowInput = Record<string, string | number | boolean | null | undefined>;

export type PetabParameterScale = "lin" | "log" | "log10";
export type PetabNoiseDistribution = "normal" | "laplace";

export interface PetabParameter {
  parameterId: string;
  parameterName?: string | undefined;
  parameterScale: PetabParameterScale | (string & {});
  lowerBound: number;
  upperBound: number;
  nominalValue: number;
  estimate: boolean;
  objectivePriorType?: string | undefined;
  objectivePriorParameters?: string | undefined;
  initializationPriorType?: string | undefined;
  initializationPriorParameters?: string | undefined;
  raw: PetabTsvRow;
}

export interface PetabCondition {
  conditionId: string;
  conditionName?: string | undefined;
  overrides: Record<string, string>;
  raw: PetabTsvRow;
}

export interface PetabObservable {
  observableId: string;
  observableName?: string | undefined;
  observableFormula: string;
  observableTransformation?: PetabParameterScale | (string & {}) | undefined;
  noiseFormula: string;
  noiseDistribution?: PetabNoiseDistribution | (string & {}) | undefined;
  raw: PetabTsvRow;
}

export interface PetabMeasurement {
  observableId: string;
  simulationConditionId: string;
  preequilibrationConditionId?: string | undefined;
  time: number;
  measurement: number;
  observableParameters?: string | undefined;
  noiseParameters?: string | undefined;
  datasetId?: string | undefined;
  replicateId?: string | undefined;
  raw: PetabTsvRow;
}

export interface PetabYamlMetadata {
  formatVersion?: string | undefined;
  parameterFile?: string | undefined;
  sbmlFiles: string[];
  conditionFiles: string[];
  observableFiles: string[];
  measurementFiles: string[];
}

export interface PetabProblemFiles {
  yaml?: string | undefined;
  parametersTsv: string;
  conditionsTsv: string;
  observablesTsv: string;
  measurementsTsv: string;
}

export interface PetabProblem {
  yaml?: PetabYamlMetadata | undefined;
  parameters: PetabParameter[];
  conditions: PetabCondition[];
  observables: PetabObservable[];
  measurements: PetabMeasurement[];
}

export interface PetabValidationIssue {
  severity: "error" | "warning";
  code: string;
  table: "yaml" | "parameters" | "conditions" | "observables" | "measurements";
  rowIndex?: number | undefined;
  id?: string | undefined;
  message: string;
}

export interface PetabValidationResult {
  valid: boolean;
  issues: PetabValidationIssue[];
}

const VALID_SCALES = new Set<string>(["lin", "log", "log10"]);
const VALID_NOISE_DISTRIBUTIONS = new Set<string>(["normal", "laplace"]);

function parsePetabNumber(rawValue: string | undefined): number {
  if (rawValue === undefined) return Number.NaN;
  const trimmed = rawValue.trim();
  if (!trimmed) return Number.NaN;
  const lower = trimmed.toLowerCase();
  if (lower === "inf" || lower === "+inf" || lower === "infinity" || lower === "+infinity") {
    return Number.POSITIVE_INFINITY;
  }
  if (lower === "-inf" || lower === "-infinity") {
    return Number.NEGATIVE_INFINITY;
  }
  if (lower === "nan") return Number.NaN;
  return Number(trimmed);
}

function parsePetabBool(rawValue: string | undefined, defaultValue = true): boolean {
  if (rawValue === undefined || rawValue.trim() === "") return defaultValue;
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  return defaultValue;
}

/**
 * Parse a PEtab TSV string into an array of row objects keyed by column header.
 */
export function parsePetabTsv(tsv: string): PetabTsvRow[] {
  const lines = tsv
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) return [];
  const headerLine = lines[0] ?? "";
  const headers = headerLine.split("\t").map((h) => h.trim());
  const rows: PetabTsvRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const cells = line.split("\t");
    const row: PetabTsvRow = {};
    for (let c = 0; c < headers.length; c++) {
      const col = headers[c];
      if (!col) continue;
      row[col] = (cells[c] ?? "").trim();
    }
    rows.push(row);
  }

  return rows;
}

/**
 * Serialize row objects to a PEtab TSV string with an explicit (or inferred) column list.
 */
export function serializePetabTsv(rows: readonly PetabTsvRowInput[], columns?: readonly string[]): string {
  const resolvedColumns: string[] = columns ? [...columns] : [];
  if (resolvedColumns.length === 0) {
    const seen = new Set<string>();
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        if (!seen.has(key)) {
          seen.add(key);
          resolvedColumns.push(key);
        }
      }
    }
  }

  if (resolvedColumns.length === 0) return "";

  const headerLine = resolvedColumns.join("\t");
  const dataLines = rows.map((row) =>
    resolvedColumns
      .map((col) => {
        const val = row[col];
        if (val === undefined || val === null) return "";
        return String(val).replace(/[\t\r\n]/g, " ");
      })
      .join("\t"),
  );

  return [headerLine, ...dataLines].join("\n");
}

function parsePetabYaml(yaml: string): PetabYamlMetadata {
  const meta: PetabYamlMetadata = {
    sbmlFiles: [],
    conditionFiles: [],
    observableFiles: [],
    measurementFiles: [],
  };

  let activeListKey:
    keyof Pick<PetabYamlMetadata, "sbmlFiles" | "conditionFiles" | "observableFiles" | "measurementFiles"> | null =
    null;

  for (const rawLine of yaml.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    if (line.startsWith("- ") && activeListKey) {
      const val = line
        .slice(2)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (val) meta[activeListKey].push(val);
      continue;
    }

    const kvMatch = /^([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1] ?? "";
    const val = (kvMatch[2] ?? "").trim().replace(/^["']|["']$/g, "");

    activeListKey = null;
    switch (key) {
      case "format_version":
        meta.formatVersion = val;
        break;
      case "parameter_file":
        meta.parameterFile = val;
        break;
      case "sbml_files":
        activeListKey = "sbmlFiles";
        if (val.startsWith("[") && val.endsWith("]")) {
          meta.sbmlFiles.push(...parseInlineYamlList(val));
        } else if (val) {
          meta.sbmlFiles.push(val);
        }
        break;
      case "condition_files":
        activeListKey = "conditionFiles";
        if (val.startsWith("[") && val.endsWith("]")) {
          meta.conditionFiles.push(...parseInlineYamlList(val));
        } else if (val) {
          meta.conditionFiles.push(val);
        }
        break;
      case "observable_files":
        activeListKey = "observableFiles";
        if (val.startsWith("[") && val.endsWith("]")) {
          meta.observableFiles.push(...parseInlineYamlList(val));
        } else if (val) {
          meta.observableFiles.push(val);
        }
        break;
      case "measurement_files":
        activeListKey = "measurementFiles";
        if (val.startsWith("[") && val.endsWith("]")) {
          meta.measurementFiles.push(...parseInlineYamlList(val));
        } else if (val) {
          meta.measurementFiles.push(val);
        }
        break;
      default:
        break;
    }
  }

  return meta;
}

function parseInlineYamlList(val: string): string[] {
  return val
    .slice(1, -1)
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter((s) => s.length > 0);
}

/**
 * Parse a complete PEtab problem bundle (YAML metadata + parameter, condition,
 * observable, and measurement TSV tables).
 */
export function parsePetabProblem(files: PetabProblemFiles): PetabProblem {
  const paramRows = parsePetabTsv(files.parametersTsv);
  const condRows = parsePetabTsv(files.conditionsTsv);
  const obsRows = parsePetabTsv(files.observablesTsv);
  const measRows = parsePetabTsv(files.measurementsTsv);

  const parameters: PetabParameter[] = paramRows.map((row) => ({
    parameterId: row["parameterId"] ?? "",
    parameterName: row["parameterName"] || undefined,
    parameterScale: row["parameterScale"] || "lin",
    lowerBound: parsePetabNumber(row["lowerBound"]),
    upperBound: parsePetabNumber(row["upperBound"]),
    nominalValue: parsePetabNumber(row["nominalValue"]),
    estimate: parsePetabBool(row["estimate"], true),
    objectivePriorType: row["objectivePriorType"] || undefined,
    objectivePriorParameters: row["objectivePriorParameters"] || undefined,
    initializationPriorType: row["initializationPriorType"] || undefined,
    initializationPriorParameters: row["initializationPriorParameters"] || undefined,
    raw: row,
  }));

  const conditions: PetabCondition[] = condRows.map((row) => {
    const overrides: Record<string, string> = {};
    for (const [key, val] of Object.entries(row)) {
      if (key !== "conditionId" && key !== "conditionName") {
        overrides[key] = val;
      }
    }
    return {
      conditionId: row["conditionId"] ?? "",
      conditionName: row["conditionName"] || undefined,
      overrides,
      raw: row,
    };
  });

  const observables: PetabObservable[] = obsRows.map((row) => ({
    observableId: row["observableId"] ?? "",
    observableName: row["observableName"] || undefined,
    observableFormula: row["observableFormula"] ?? "",
    observableTransformation: row["observableTransformation"] || undefined,
    noiseFormula: row["noiseFormula"] ?? "",
    noiseDistribution: row["noiseDistribution"] || undefined,
    raw: row,
  }));

  const measurements: PetabMeasurement[] = measRows.map((row) => ({
    observableId: row["observableId"] ?? "",
    simulationConditionId: row["simulationConditionId"] ?? "",
    preequilibrationConditionId: row["preequilibrationConditionId"] || undefined,
    time: parsePetabNumber(row["time"]),
    measurement: parsePetabNumber(row["measurement"]),
    observableParameters: row["observableParameters"] || undefined,
    noiseParameters: row["noiseParameters"] || undefined,
    datasetId: row["datasetId"] || undefined,
    replicateId: row["replicateId"] || undefined,
    raw: row,
  }));

  return {
    yaml: files.yaml ? parsePetabYaml(files.yaml) : undefined,
    parameters,
    conditions,
    observables,
    measurements,
  };
}

/**
 * Validate a parsed PEtab problem for referential integrity, unique IDs,
 * valid parameter scales/bounds, and valid measurement entries.
 */
export function validatePetabProblem(problem: PetabProblem): PetabValidationResult {
  const issues: PetabValidationIssue[] = [];

  const paramIds = new Set<string>();
  problem.parameters.forEach((param, idx) => {
    if (!param.parameterId.trim()) {
      issues.push({
        severity: "error",
        code: "PETAB_EMPTY_PARAMETER_ID",
        table: "parameters",
        rowIndex: idx,
        message: `Parameter row ${idx} is missing 'parameterId'.`,
      });
    } else if (paramIds.has(param.parameterId)) {
      issues.push({
        severity: "error",
        code: "PETAB_DUPLICATE_PARAMETER_ID",
        table: "parameters",
        rowIndex: idx,
        id: param.parameterId,
        message: `Duplicate parameterId '${param.parameterId}'.`,
      });
    } else {
      paramIds.add(param.parameterId);
    }

    if (!VALID_SCALES.has(param.parameterScale)) {
      issues.push({
        severity: "error",
        code: "PETAB_INVALID_PARAMETER_SCALE",
        table: "parameters",
        rowIndex: idx,
        id: param.parameterId,
        message: `Invalid parameterScale '${param.parameterScale}' for parameter '${param.parameterId}'. Expected 'lin', 'log', or 'log10'.`,
      });
    }

    if (Number.isNaN(param.lowerBound) || Number.isNaN(param.upperBound)) {
      issues.push({
        severity: "error",
        code: "PETAB_INVALID_BOUNDS",
        table: "parameters",
        rowIndex: idx,
        id: param.parameterId,
        message: `Parameter '${param.parameterId}' has non-numeric lowerBound or upperBound.`,
      });
    } else {
      if (param.lowerBound > param.upperBound) {
        issues.push({
          severity: "error",
          code: "PETAB_BOUNDS_INVERTED",
          table: "parameters",
          rowIndex: idx,
          id: param.parameterId,
          message: `Parameter '${param.parameterId}' has lowerBound (${param.lowerBound}) > upperBound (${param.upperBound}).`,
        });
      }

      if ((param.parameterScale === "log" || param.parameterScale === "log10") && param.lowerBound <= 0) {
        issues.push({
          severity: "error",
          code: "PETAB_LOG_SCALE_NONPOSITIVE_BOUND",
          table: "parameters",
          rowIndex: idx,
          id: param.parameterId,
          message: `Log-scaled parameter '${param.parameterId}' (${param.parameterScale}) must have lowerBound > 0, got ${param.lowerBound}.`,
        });
      }
    }

    if (Number.isNaN(param.nominalValue)) {
      issues.push({
        severity: "error",
        code: "PETAB_INVALID_NOMINAL_VALUE",
        table: "parameters",
        rowIndex: idx,
        id: param.parameterId,
        message: `Parameter '${param.parameterId}' has non-numeric nominalValue.`,
      });
    } else {
      if (
        !Number.isNaN(param.lowerBound) &&
        !Number.isNaN(param.upperBound) &&
        (param.nominalValue < param.lowerBound || param.nominalValue > param.upperBound)
      ) {
        issues.push({
          severity: "error",
          code: "PETAB_NOMINAL_OUT_OF_BOUNDS",
          table: "parameters",
          rowIndex: idx,
          id: param.parameterId,
          message: `Parameter '${param.parameterId}' nominalValue (${param.nominalValue}) is outside [${param.lowerBound}, ${param.upperBound}].`,
        });
      }
      if ((param.parameterScale === "log" || param.parameterScale === "log10") && param.nominalValue <= 0) {
        issues.push({
          severity: "error",
          code: "PETAB_LOG_SCALE_NONPOSITIVE_NOMINAL",
          table: "parameters",
          rowIndex: idx,
          id: param.parameterId,
          message: `Log-scaled parameter '${param.parameterId}' (${param.parameterScale}) must have nominalValue > 0, got ${param.nominalValue}.`,
        });
      }
    }
  });

  const conditionIds = new Set<string>();
  problem.conditions.forEach((cond, idx) => {
    if (!cond.conditionId.trim()) {
      issues.push({
        severity: "error",
        code: "PETAB_EMPTY_CONDITION_ID",
        table: "conditions",
        rowIndex: idx,
        message: `Condition row ${idx} is missing 'conditionId'.`,
      });
    } else if (conditionIds.has(cond.conditionId)) {
      issues.push({
        severity: "error",
        code: "PETAB_DUPLICATE_CONDITION_ID",
        table: "conditions",
        rowIndex: idx,
        id: cond.conditionId,
        message: `Duplicate conditionId '${cond.conditionId}'.`,
      });
    } else {
      conditionIds.add(cond.conditionId);
    }
  });

  const observableIds = new Set<string>();
  problem.observables.forEach((obs, idx) => {
    if (!obs.observableId.trim()) {
      issues.push({
        severity: "error",
        code: "PETAB_EMPTY_OBSERVABLE_ID",
        table: "observables",
        rowIndex: idx,
        message: `Observable row ${idx} is missing 'observableId'.`,
      });
    } else if (observableIds.has(obs.observableId)) {
      issues.push({
        severity: "error",
        code: "PETAB_DUPLICATE_OBSERVABLE_ID",
        table: "observables",
        rowIndex: idx,
        id: obs.observableId,
        message: `Duplicate observableId '${obs.observableId}'.`,
      });
    } else {
      observableIds.add(obs.observableId);
    }

    if (!obs.observableFormula.trim()) {
      issues.push({
        severity: "error",
        code: "PETAB_EMPTY_OBSERVABLE_FORMULA",
        table: "observables",
        rowIndex: idx,
        id: obs.observableId,
        message: `Observable '${obs.observableId}' is missing 'observableFormula'.`,
      });
    }

    if (!obs.noiseFormula.trim()) {
      issues.push({
        severity: "error",
        code: "PETAB_EMPTY_NOISE_FORMULA",
        table: "observables",
        rowIndex: idx,
        id: obs.observableId,
        message: `Observable '${obs.observableId}' is missing 'noiseFormula'.`,
      });
    }

    if (obs.observableTransformation !== undefined && !VALID_SCALES.has(obs.observableTransformation)) {
      issues.push({
        severity: "error",
        code: "PETAB_INVALID_OBSERVABLE_TRANSFORMATION",
        table: "observables",
        rowIndex: idx,
        id: obs.observableId,
        message: `Invalid observableTransformation '${obs.observableTransformation}' on observable '${obs.observableId}'.`,
      });
    }

    if (obs.noiseDistribution !== undefined && !VALID_NOISE_DISTRIBUTIONS.has(obs.noiseDistribution)) {
      issues.push({
        severity: "error",
        code: "PETAB_INVALID_NOISE_DISTRIBUTION",
        table: "observables",
        rowIndex: idx,
        id: obs.observableId,
        message: `Invalid noiseDistribution '${obs.noiseDistribution}' on observable '${obs.observableId}'.`,
      });
    }
  });

  problem.measurements.forEach((meas, idx) => {
    if (!meas.observableId.trim() || !observableIds.has(meas.observableId)) {
      issues.push({
        severity: "error",
        code: "PETAB_UNKNOWN_OBSERVABLE_REF",
        table: "measurements",
        rowIndex: idx,
        id: meas.observableId,
        message: `Measurement row ${idx} references unknown observableId '${meas.observableId}'.`,
      });
    }

    if (!meas.simulationConditionId.trim() || !conditionIds.has(meas.simulationConditionId)) {
      issues.push({
        severity: "error",
        code: "PETAB_UNKNOWN_CONDITION_REF",
        table: "measurements",
        rowIndex: idx,
        id: meas.simulationConditionId,
        message: `Measurement row ${idx} references unknown simulationConditionId '${meas.simulationConditionId}'.`,
      });
    }

    if (
      meas.preequilibrationConditionId !== undefined &&
      meas.preequilibrationConditionId.trim() !== "" &&
      !conditionIds.has(meas.preequilibrationConditionId)
    ) {
      issues.push({
        severity: "error",
        code: "PETAB_UNKNOWN_PREEQ_CONDITION_REF",
        table: "measurements",
        rowIndex: idx,
        id: meas.preequilibrationConditionId,
        message: `Measurement row ${idx} references unknown preequilibrationConditionId '${meas.preequilibrationConditionId}'.`,
      });
    }

    if (Number.isNaN(meas.time)) {
      issues.push({
        severity: "error",
        code: "PETAB_INVALID_MEASUREMENT_TIME",
        table: "measurements",
        rowIndex: idx,
        message: `Measurement row ${idx} has invalid time.`,
      });
    }

    if (!Number.isFinite(meas.measurement)) {
      issues.push({
        severity: "error",
        code: "PETAB_INVALID_MEASUREMENT_VALUE",
        table: "measurements",
        rowIndex: idx,
        message: `Measurement row ${idx} has non-finite measurement value.`,
      });
    }
  });

  return {
    valid: issues.every((i) => i.severity !== "error"),
    issues,
  };
}
