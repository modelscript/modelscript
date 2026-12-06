// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  AssemblyJoinConstraint,
  ManufacturingFeatureKind,
  ProductAssemblySpec,
  ProductFeatureSpec,
  ProductPartSpec,
} from "./product-spec.js";

interface ParsedQifCharacteristic {
  qifCharacteristicId: string;
  label: string;
  kind: ManufacturingFeatureKind;
  nominalMm: number;
  tolerancePlusMm: number;
  toleranceMinusMm: number;
  targetRoughnessRaUm?: number | undefined;
  partHint?: string | undefined;
}

interface ParsedStepProduct {
  partNumber: string;
  name: string;
  description: string;
}

interface ParsedSysmlPart {
  partId: string;
  typeName: string;
  partNumber?: string | undefined;
  materialHint?: string | undefined;
  massKg?: number | undefined;
  annualVolume?: number | undefined;
  featureKinds: ManufacturingFeatureKind[];
}

function slugifyId(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function inferFeatureKindFromText(
  text: string,
  fallback: ManufacturingFeatureKind = "planar_face",
): ManufacturingFeatureKind {
  const lower = text.toLowerCase();
  if (
    lower.includes("overhang") ||
    lower.includes("freeform") ||
    lower.includes("lattice") ||
    lower.includes("b_spline")
  ) {
    return "overhang";
  }
  if (lower.includes("solder") || lower.includes("pad") || lower.includes("smt") || lower.includes("land")) {
    return "solder_pad";
  }
  if (lower.includes("bend") || lower.includes("flange") || lower.includes("sheet")) {
    return "sheet_bend";
  }
  if (lower.includes("thin") || lower.includes("wall") || lower.includes("rib")) {
    return "thin_wall";
  }
  if (lower.includes("boss") || lower.includes("stud") || lower.includes("post")) {
    return "boss";
  }
  if (lower.includes("bore") || lower.includes("hole") || lower.includes("diameter") || lower.includes("cyl")) {
    return "bore";
  }
  if (lower.includes("pocket") || lower.includes("cavity") || lower.includes("slot")) {
    return "pocket";
  }
  if (lower.includes("plane") || lower.includes("planar") || lower.includes("face") || lower.includes("flat")) {
    return "planar_face";
  }
  return fallback;
}

function inferMaterialHintFromText(text: string, fallback = "Al-7075-T6"): string {
  const lower = text.toLowerCase();
  if (/ti[-_\s]?6al[-_\s]?4v|ti64|titanium/.test(lower)) return "Ti-6Al-4V";
  if (/in718|inconel/.test(lower)) return "IN718";
  if (/peek/.test(lower)) return "PEEK 450G";
  if (/sac305|fr4|pcb|solder/.test(lower)) return "FR4 / SAC305";
  if (/5052/.test(lower)) return "Al-5052-H32";
  if (/7075|aluminum|aluminium/.test(lower)) return "Al-7075-T6";
  if (/polymer|plastic|abs|nylon|pa12|polycarbonate/.test(lower)) return "PEEK 450G";
  return fallback;
}

function estimateDensityKgM3(materialHint: string): number {
  const lower = materialHint.toLowerCase();
  if (lower.includes("ti")) return 4430;
  if (lower.includes("in718") || lower.includes("inconel")) return 8190;
  if (lower.includes("peek") || lower.includes("polymer")) return 1300;
  if (lower.includes("fr4") || lower.includes("pcb") || lower.includes("sac")) return 1850;
  return 2810;
}

function computeTightestTolerance(features: readonly ProductFeatureSpec[]): number {
  let minTol = Infinity;
  for (const f of features) {
    const t = Math.min(Math.abs(f.tolerancePlusMm), Math.abs(f.toleranceMinusMm));
    if (t > 0 && t < minTol) {
      minTol = t;
    }
  }
  return Number.isFinite(minTol) ? minTol : 0.05;
}

function computeTargetRoughness(features: readonly ProductFeatureSpec[]): number {
  let minRa = Infinity;
  for (const f of features) {
    if (f.targetRoughnessRaUm !== undefined && f.targetRoughnessRaUm > 0 && f.targetRoughnessRaUm < minRa) {
      minRa = f.targetRoughnessRaUm;
    }
  }
  return Number.isFinite(minRa) ? minRa : 1.6;
}

function parseStepProducts(stepText: string): ParsedStepProduct[] {
  const products: ParsedStepProduct[] = [];
  const productRegex = /PRODUCT\s*\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'/gi;
  let match: RegExpExecArray | null;
  while ((match = productRegex.exec(stepText)) !== null) {
    const partNumber = (match[1] ?? "").trim();
    const name = (match[2] ?? "").trim() || partNumber;
    const description = (match[3] ?? "").trim();
    products.push({
      partNumber: partNumber || `STEP-PART-${products.length + 1}`,
      name: name || `Part ${products.length + 1}`,
      description,
    });
  }
  return products;
}

function parseStepBoundingBox(stepText: string): [number, number, number] {
  const pointRegex =
    /CARTESIAN_POINT\s*\(\s*'[^']*'\s*,\s*\(\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*\)\s*\)/gi;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let count = 0;

  let match: RegExpExecArray | null;
  while ((match = pointRegex.exec(stepText)) !== null) {
    const x = Number(match[1]);
    const y = Number(match[2]);
    const z = Number(match[3]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      maxZ = Math.max(maxZ, z);
      count += 1;
    }
  }

  if (count >= 2) {
    const dx = Math.max(1, Number((maxX - minX).toFixed(3)));
    const dy = Math.max(1, Number((maxY - minY).toFixed(3)));
    const dz = Math.max(1, Number((maxZ - minZ).toFixed(3)));
    if (dx > 1 || dy > 1 || dz > 1) {
      return [dx, dy, dz];
    }
  }
  return [100, 80, 40];
}

function parseStepFeatures(stepText: string, prefix: string): ProductFeatureSpec[] {
  const features: ProductFeatureSpec[] = [];
  let idx = 1;

  const bsplineRegex = /B_SPLINE_SURFACE(?:_WITH_KNOTS)?\s*\(\s*'([^']*)'/gi;
  let match: RegExpExecArray | null;
  while ((match = bsplineRegex.exec(stepText)) !== null) {
    const label = (match[1] ?? "").trim();
    const kind = inferFeatureKindFromText(label, "overhang");
    features.push({
      featureId: `${prefix}-step-${idx++}`,
      kind,
      nominalMm: 40,
      tolerancePlusMm: 0.1,
      toleranceMinusMm: 0.1,
      targetRoughnessRaUm: kind === "overhang" ? 6.3 : 1.6,
    });
  }

  const cylRegex = /CYLINDRICAL_SURFACE\s*\(\s*'([^']*)'\s*,\s*#[0-9]+\s*(?:,\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?))?/gi;
  while ((match = cylRegex.exec(stepText)) !== null) {
    const label = (match[1] ?? "").trim();
    const radius = match[2] !== undefined ? Number(match[2]) : NaN;
    const nominalMm = Number.isFinite(radius) && radius > 0 ? Number((radius * 2).toFixed(4)) : 16;
    const kind = inferFeatureKindFromText(label, "bore");
    features.push({
      featureId: `${prefix}-step-${idx++}`,
      kind,
      nominalMm,
      tolerancePlusMm: 0.025,
      toleranceMinusMm: 0.025,
      targetRoughnessRaUm: 0.8,
    });
  }

  const faceRegex = /ADVANCED_FACE\s*\(\s*'([^']*)'/gi;
  while ((match = faceRegex.exec(stepText)) !== null) {
    const label = (match[1] ?? "").trim();
    if (label.length === 0 && features.length > 0) {
      continue;
    }
    const kind = inferFeatureKindFromText(label, "planar_face");
    if (label.length === 0 && kind === "planar_face" && features.length > 0) {
      continue;
    }
    // Avoid duplicating bore/overhang already extracted from surface entities unless named specifically
    const alreadyHasKind = features.some((f) => f.kind === kind);
    if (alreadyHasKind && (kind === "bore" || kind === "overhang")) {
      continue;
    }
    features.push({
      featureId: `${prefix}-step-${idx++}`,
      kind,
      nominalMm: kind === "thin_wall" ? 2.0 : kind === "boss" ? 6.0 : 25.0,
      tolerancePlusMm: 0.05,
      toleranceMinusMm: 0.05,
      targetRoughnessRaUm: 1.6,
    });
  }

  return features;
}

function readXmlTag(block: string, tagName: string): string | undefined {
  const regex = new RegExp(`<(?:\\w+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:\\w+:)?${tagName}>`, "i");
  const m = regex.exec(block);
  return m?.[1]?.trim();
}

function readNumericXmlTag(block: string, tagName: string): number | undefined {
  const raw = readXmlTag(block, tagName);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseQifCharacteristics(qifXml: string): ParsedQifCharacteristic[] {
  const results: ParsedQifCharacteristic[] = [];
  const blockRegex = /<(?:\w+:)?CharacteristicDefinition\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?CharacteristicDefinition>/gi;
  let match: RegExpExecArray | null;
  let idx = 1;

  while ((match = blockRegex.exec(qifXml)) !== null) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const idAttr = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    const nameTag =
      readXmlTag(body, "Name") ?? readXmlTag(body, "FeatureName") ?? readXmlTag(body, "CharacteristicType");
    const qifCharacteristicId = idAttr ?? readXmlTag(body, "QIFId") ?? `QIF-${idx}`;
    const label = nameTag ?? qifCharacteristicId;

    const nominalMm = readNumericXmlTag(body, "NominalValue") ?? 20;
    const plusRaw = readNumericXmlTag(body, "PlusTolerance");
    const minusRaw = readNumericXmlTag(body, "MinusTolerance");
    const tolerancePlusMm = plusRaw !== undefined && plusRaw > 0 ? Math.abs(plusRaw) : 0.05;
    const toleranceMinusMm = minusRaw !== undefined && minusRaw !== 0 ? Math.abs(minusRaw) : tolerancePlusMm;
    const roughness =
      readNumericXmlTag(body, "TargetRoughness") ??
      readNumericXmlTag(body, "RoughnessRa") ??
      readNumericXmlTag(body, "SurfaceRoughness");
    const partHint = readXmlTag(body, "PartNumber") ?? readXmlTag(body, "PartId");

    results.push({
      qifCharacteristicId,
      label,
      kind: inferFeatureKindFromText(`${label} ${body}`, "planar_face"),
      nominalMm,
      tolerancePlusMm,
      toleranceMinusMm,
      ...(roughness !== undefined ? { targetRoughnessRaUm: roughness } : {}),
      ...(partHint !== undefined ? { partHint } : {}),
    });
    idx += 1;
  }

  return results;
}

function mergeStepAndQifFeatures(
  partId: string,
  stepFeatures: ProductFeatureSpec[],
  qifChars: readonly ParsedQifCharacteristic[],
): ProductFeatureSpec[] {
  const merged = stepFeatures.map((f) => ({ ...f }));
  let extraIdx = 1;

  for (const qc of qifChars) {
    const targetIdx = merged.findIndex(
      (f) => f.qifCharacteristicId === undefined && (f.kind === qc.kind || f.kind === "planar_face"),
    );
    if (targetIdx >= 0) {
      const existing = merged[targetIdx];
      if (existing) {
        merged[targetIdx] = {
          ...existing,
          kind: existing.kind === "planar_face" ? qc.kind : existing.kind,
          nominalMm: qc.nominalMm,
          tolerancePlusMm: qc.tolerancePlusMm,
          toleranceMinusMm: qc.toleranceMinusMm,
          qifCharacteristicId: qc.qifCharacteristicId,
          ...(qc.targetRoughnessRaUm !== undefined
            ? { targetRoughnessRaUm: qc.targetRoughnessRaUm }
            : existing.targetRoughnessRaUm !== undefined
              ? { targetRoughnessRaUm: existing.targetRoughnessRaUm }
              : {}),
        };
      }
    } else {
      merged.push({
        featureId: `${partId}-qif-${extraIdx++}`,
        kind: qc.kind,
        nominalMm: qc.nominalMm,
        tolerancePlusMm: qc.tolerancePlusMm,
        toleranceMinusMm: qc.toleranceMinusMm,
        qifCharacteristicId: qc.qifCharacteristicId,
        ...(qc.targetRoughnessRaUm !== undefined ? { targetRoughnessRaUm: qc.targetRoughnessRaUm } : {}),
      });
    }
  }

  if (merged.length === 0) {
    merged.push({
      featureId: `${partId}-face-1`,
      kind: "planar_face",
      nominalMm: 25,
      tolerancePlusMm: 0.05,
      toleranceMinusMm: 0.05,
      targetRoughnessRaUm: 1.6,
    });
  }

  return merged;
}

/**
 * Extracts a normalized `ProductAssemblySpec` from STEP geometry entities (`PRODUCT`,
 * `ADVANCED_FACE`, `CYLINDRICAL_SURFACE`, `B_SPLINE_SURFACE`) and QIF XML metrology
 * definitions (`CharacteristicDefinition`, `NominalValue`, `PlusTolerance`, `MinusTolerance`).
 */
export function extractProductSpecFromStepAndQif(input: {
  assemblyName: string;
  stepText?: string | undefined;
  qifXml?: string | undefined;
  targetUnitsPerYear?: number | undefined;
}): ProductAssemblySpec {
  const stepText = input.stepText ?? "";
  const qifXml = input.qifXml ?? "";
  const targetUnitsPerYear = Math.max(1, input.targetUnitsPerYear ?? 1000);

  const stepProducts = stepText.length > 0 ? parseStepProducts(stepText) : [];
  const qifChars = qifXml.length > 0 ? parseQifCharacteristics(qifXml) : [];
  const bbox = stepText.length > 0 ? parseStepBoundingBox(stepText) : ([100, 80, 40] as [number, number, number]);
  const volumeMm3 = Number((bbox[0] * bbox[1] * bbox[2] * 0.45).toFixed(2));
  const stepLevelMaterial = inferMaterialHintFromText(`${stepText} ${qifXml}`, "Al-7075-T6");

  const rawProducts: ParsedStepProduct[] =
    stepProducts.length > 0
      ? stepProducts
      : [
          {
            partNumber: `${slugifyId(input.assemblyName, "part").toUpperCase()}-001`,
            name: input.assemblyName,
            description: "",
          },
        ];

  const parts: ProductPartSpec[] = rawProducts.map((prod, idx) => {
    const partId = slugifyId(prod.name || prod.partNumber, `part-${idx + 1}`);
    const stepFeatures = stepText.length > 0 ? parseStepFeatures(stepText, partId) : [];
    const matchingQif = qifChars.filter((qc) => {
      if (rawProducts.length === 1) return true;
      if (qc.partHint) {
        const hint = qc.partHint.toLowerCase();
        return hint === prod.partNumber.toLowerCase() || hint === partId;
      }
      return idx === 0;
    });

    const features = mergeStepAndQifFeatures(partId, idx === 0 ? stepFeatures : [], matchingQif);
    const materialHint = inferMaterialHintFromText(`${prod.name} ${prod.description} ${stepText}`, stepLevelMaterial);
    const density = estimateDensityKgM3(materialHint);
    const massKg = Number((volumeMm3 * 1e-9 * density).toFixed(5));

    return {
      partId,
      partNumber: prod.partNumber,
      name: prod.name,
      materialHint,
      boundingBoxMm: bbox,
      volumeMm3,
      massKg,
      annualVolume: targetUnitsPerYear,
      features,
      tightestToleranceMm: computeTightestTolerance(features),
      targetRoughnessRaUm: computeTargetRoughness(features),
    };
  });

  const joins: AssemblyJoinConstraint[] = [];
  if (parts.length > 1) {
    const nauoRegex = /NEXT_ASSEMBLY_USAGE_OCCURRENCE\s*\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'/gi;
    let nauoIdx = 1;
    let match: RegExpExecArray | null;
    while ((match = nauoRegex.exec(stepText)) !== null && nauoIdx < parts.length) {
      const parent = parts[0];
      const child = parts[nauoIdx];
      if (parent && child) {
        const joinText = `${match[2] ?? ""} ${match[3] ?? ""}`.toLowerCase();
        const joinKind: AssemblyJoinConstraint["joinKind"] = joinText.includes("weld")
          ? "weld"
          : joinText.includes("solder")
            ? "solder"
            : joinText.includes("press")
              ? "press_fit"
              : joinText.includes("adhesive")
                ? "adhesive"
                : "fastener";
        joins.push({
          joinId: slugifyId(match[1] ?? `join-${nauoIdx}`, `join-${nauoIdx}`),
          parentPartId: parent.partId,
          childPartId: child.partId,
          joinKind,
        });
      }
      nauoIdx += 1;
    }
  }

  return {
    assemblyId: slugifyId(input.assemblyName, "step-qif-assembly"),
    name: input.assemblyName,
    targetUnitsPerYear,
    shiftsPerDay: 2,
    operatingDaysPerYear: 250,
    parts,
    joins,
  };
}

function defaultFeaturesForBomKind(
  partId: string,
  kind: "metal" | "polymer" | "sheet" | "pcb" | undefined,
  materialHint: string,
): ProductFeatureSpec[] {
  const matLower = materialHint.toLowerCase();
  if (kind === "pcb" || matLower.includes("fr4") || matLower.includes("sac305") || matLower.includes("solder")) {
    return [
      {
        featureId: `${partId}-pad-1`,
        kind: "solder_pad",
        nominalMm: 0.5,
        tolerancePlusMm: 0.05,
        toleranceMinusMm: 0.05,
        targetRoughnessRaUm: 1.6,
      },
    ];
  }
  if (kind === "sheet" || matLower.includes("5052")) {
    return [
      {
        featureId: `${partId}-bend-1`,
        kind: "sheet_bend",
        nominalMm: 90,
        tolerancePlusMm: 0.1,
        toleranceMinusMm: 0.1,
        targetRoughnessRaUm: 1.6,
      },
    ];
  }
  if (kind === "polymer" || matLower.includes("peek")) {
    return [
      {
        featureId: `${partId}-wall-1`,
        kind: "thin_wall",
        nominalMm: 2.0,
        tolerancePlusMm: 0.05,
        toleranceMinusMm: 0.05,
        targetRoughnessRaUm: 0.8,
      },
      {
        featureId: `${partId}-boss-1`,
        kind: "boss",
        nominalMm: 6.0,
        tolerancePlusMm: 0.05,
        toleranceMinusMm: 0.05,
        targetRoughnessRaUm: 1.6,
      },
    ];
  }
  if (matLower.includes("ti-6al-4v") || matLower.includes("ti64") || matLower.includes("in718")) {
    return [
      {
        featureId: `${partId}-overhang-1`,
        kind: "overhang",
        nominalMm: 40,
        tolerancePlusMm: 0.1,
        toleranceMinusMm: 0.1,
        targetRoughnessRaUm: 6.3,
      },
      {
        featureId: `${partId}-bore-1`,
        kind: "bore",
        nominalMm: 20,
        tolerancePlusMm: 0.02,
        toleranceMinusMm: 0.02,
        targetRoughnessRaUm: 0.8,
      },
    ];
  }
  return [
    {
      featureId: `${partId}-face-1`,
      kind: "planar_face",
      nominalMm: 50,
      tolerancePlusMm: 0.05,
      toleranceMinusMm: 0.05,
      targetRoughnessRaUm: 1.6,
    },
    {
      featureId: `${partId}-bore-1`,
      kind: "bore",
      nominalMm: 16,
      tolerancePlusMm: 0.02,
      toleranceMinusMm: 0.02,
      targetRoughnessRaUm: 0.8,
    },
  ];
}

function parseSysmlAttributes(body: string): {
  partNumber?: string | undefined;
  materialHint?: string | undefined;
  massKg?: number | undefined;
  annualVolume?: number | undefined;
  featureKinds: ManufacturingFeatureKind[];
} {
  const partNumber =
    /attribute\s+partNumber\s*(?::\s*\w+\s*)?=\s*"([^"]+)"/i.exec(body)?.[1] ??
    /attribute\s+part_number\s*(?::\s*\w+\s*)?=\s*"([^"]+)"/i.exec(body)?.[1];
  const materialHint = /attribute\s+material\s*(?::\s*\w+\s*)?=\s*"([^"]+)"/i.exec(body)?.[1];
  const massRaw = /attribute\s+mass\s*(?::\s*\w+\s*)?=\s*([0-9.]+)/i.exec(body)?.[1];
  const volRaw = /attribute\s+annualVolume\s*(?::\s*\w+\s*)?=\s*([0-9.]+)/i.exec(body)?.[1];

  const featureKinds: ManufacturingFeatureKind[] = [];
  const featureMatches = body.matchAll(/(?:attribute\s+features?\s*=\s*"([^"]+)"|feature\s+([a-zA-Z0-9_]+))/gi);
  for (const fm of featureMatches) {
    const raw = (fm[1] ?? fm[2] ?? "").split(/[\s,;]+/);
    for (const token of raw) {
      if (token.trim().length > 0) {
        featureKinds.push(inferFeatureKindFromText(token));
      }
    }
  }

  return {
    ...(partNumber !== undefined ? { partNumber } : {}),
    ...(materialHint !== undefined ? { materialHint } : {}),
    ...(massRaw !== undefined && Number.isFinite(Number(massRaw)) ? { massKg: Number(massRaw) } : {}),
    ...(volRaw !== undefined && Number.isFinite(Number(volRaw)) ? { annualVolume: Number(volRaw) } : {}),
    featureKinds,
  };
}

/**
 * Extracts SysML v2 `part def`, `part`, and `connect` relationships and merges optional
 * BOM rows into a normalized `ProductAssemblySpec`.
 */
export function extractProductSpecFromSysmlAndBom(input: {
  assemblyName: string;
  sysmlText: string;
  bomRows?:
    | readonly {
        partNumber: string;
        material: string;
        annualVolume?: number | undefined;
        kind?: "metal" | "polymer" | "sheet" | "pcb" | undefined;
      }[]
    | undefined;
  targetUnitsPerYear?: number | undefined;
}): ProductAssemblySpec {
  const sysml = input.sysmlText;
  const partDefProps = new Map<string, ReturnType<typeof parseSysmlAttributes>>();

  // Extract part def blocks (non-nested attributes)
  const partDefRegex = /\bpart\s+def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
  let defMatch: RegExpExecArray | null;
  const leafDefs: string[] = [];
  while ((defMatch = partDefRegex.exec(sysml)) !== null) {
    const defName = defMatch[1] ?? "";
    const defBody = defMatch[2] ?? "";
    if (!/\bpart\s+[A-Za-z_]/.test(defBody)) {
      leafDefs.push(defName);
    }
    partDefProps.set(defName, parseSysmlAttributes(defBody));
  }

  // Extract part usages: `part foo : Bar { ... }` or `part foo : Bar;` or `part foo;`
  const usages: ParsedSysmlPart[] = [];
  const usageRegex =
    /\bpart\s+(?!def\b)([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([A-Za-z_][A-Za-z0-9_]*))?\s*(?:\{([^}]*)\}|;)/g;
  let usageMatch: RegExpExecArray | null;
  while ((usageMatch = usageRegex.exec(sysml)) !== null) {
    const usageName = usageMatch[1] ?? "";
    const typeName = usageMatch[2] ?? usageName;
    const inlineBody = usageMatch[3] ?? "";
    const defProps = partDefProps.get(typeName);
    const inlineProps = parseSysmlAttributes(inlineBody);

    const combinedFeatures = [...(defProps?.featureKinds ?? []), ...inlineProps.featureKinds];

    usages.push({
      partId: slugifyId(usageName, `part-${usages.length + 1}`),
      typeName,
      partNumber: inlineProps.partNumber ?? defProps?.partNumber,
      materialHint: inlineProps.materialHint ?? defProps?.materialHint,
      massKg: inlineProps.massKg ?? defProps?.massKg,
      annualVolume: inlineProps.annualVolume ?? defProps?.annualVolume,
      featureKinds: combinedFeatures,
    });
  }

  // Fallback to leaf `part def` declarations if no `part` usages were present
  if (usages.length === 0) {
    for (const defName of leafDefs) {
      const props = partDefProps.get(defName);
      usages.push({
        partId: slugifyId(defName, `part-${usages.length + 1}`),
        typeName: defName,
        partNumber: props?.partNumber,
        materialHint: props?.materialHint,
        massKg: props?.massKg,
        annualVolume: props?.annualVolume,
        featureKinds: props?.featureKinds ?? [],
      });
    }
  }

  // Extract `connect` relationships
  const rawJoins: AssemblyJoinConstraint[] = [];
  const connectRegex =
    /(?:connection\s+([A-Za-z_][A-Za-z0-9_]*)\s*)?\bconnect\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z0-9_.]+))?\s+to\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z0-9_.]+))?/gi;
  let connMatch: RegExpExecArray | null;
  let connIdx = 1;
  while ((connMatch = connectRegex.exec(sysml)) !== null) {
    const connName = connMatch[1] ?? "";
    const lhsPart = slugifyId(connMatch[2] ?? "", `part-1`);
    const lhsPort = connMatch[3] ?? "";
    const rhsPart = slugifyId(connMatch[4] ?? "", `part-2`);
    const rhsPort = connMatch[5] ?? "";
    const hint = `${connName} ${lhsPort} ${rhsPort}`.toLowerCase();
    const joinKind: AssemblyJoinConstraint["joinKind"] = hint.includes("solder")
      ? "solder"
      : hint.includes("weld")
        ? "weld"
        : hint.includes("press")
          ? "press_fit"
          : hint.includes("adhesive") || hint.includes("bond") || hint.includes("glue")
            ? "adhesive"
            : "fastener";
    rawJoins.push({
      joinId: slugifyId(connName || `join-${connIdx}`, `join-${connIdx}`),
      parentPartId: lhsPart,
      childPartId: rhsPart,
      joinKind,
    });
    connIdx += 1;
  }

  // Merge BOM rows
  const bomRows = input.bomRows ?? [];
  const matchedBomIndices = new Set<number>();

  const parts: ProductPartSpec[] = usages.map((u, idx) => {
    let bomIdx = bomRows.findIndex(
      (b, bIdx) =>
        !matchedBomIndices.has(bIdx) &&
        u.partNumber !== undefined &&
        b.partNumber.toLowerCase() === u.partNumber.toLowerCase(),
    );
    if (bomIdx < 0) {
      bomIdx = bomRows.findIndex(
        (b, bIdx) =>
          !matchedBomIndices.has(bIdx) &&
          (u.partId.includes(slugifyId(b.partNumber, "")) ||
            u.typeName.toLowerCase().includes(b.partNumber.toLowerCase())),
      );
    }
    if (bomIdx < 0 && idx < bomRows.length && !matchedBomIndices.has(idx)) {
      bomIdx = idx;
    }

    const bom = bomIdx >= 0 ? bomRows[bomIdx] : undefined;
    if (bomIdx >= 0) {
      matchedBomIndices.add(bomIdx);
    }

    const materialHint = bom?.material ?? u.materialHint ?? "Al-7075-T6";
    const partNumber = bom?.partNumber ?? u.partNumber ?? `SYSML-${idx + 1}`;
    const annualVolume = bom?.annualVolume ?? u.annualVolume ?? input.targetUnitsPerYear ?? 1000;

    const explicitFeatures: ProductFeatureSpec[] = u.featureKinds.map((kind, fIdx) => ({
      featureId: `${u.partId}-sysml-${fIdx + 1}`,
      kind,
      nominalMm: kind === "thin_wall" ? 2.0 : kind === "solder_pad" ? 0.5 : 20,
      tolerancePlusMm: kind === "bore" ? 0.02 : 0.05,
      toleranceMinusMm: kind === "bore" ? 0.02 : 0.05,
      targetRoughnessRaUm: kind === "overhang" ? 6.3 : 0.8,
    }));

    const features =
      explicitFeatures.length > 0 ? explicitFeatures : defaultFeaturesForBomKind(u.partId, bom?.kind, materialHint);

    const volumeMm3 = bom?.kind === "pcb" ? 7680 : 35000;
    const density = estimateDensityKgM3(materialHint);
    const massKg = u.massKg ?? Number((volumeMm3 * 1e-9 * density).toFixed(5));

    return {
      partId: u.partId,
      partNumber,
      name: u.typeName,
      materialHint,
      boundingBoxMm: bom?.kind === "pcb" ? [80, 60, 1.6] : [100, 75, 35],
      volumeMm3,
      massKg,
      annualVolume,
      features,
      tightestToleranceMm: computeTightestTolerance(features),
      targetRoughnessRaUm: computeTargetRoughness(features),
    };
  });

  // Append any unmatched BOM rows as standalone parts
  bomRows.forEach((bom, bIdx) => {
    if (matchedBomIndices.has(bIdx)) return;
    const partId = slugifyId(bom.partNumber, `bom-part-${parts.length + 1}`);
    const features = defaultFeaturesForBomKind(partId, bom.kind, bom.material);
    const volumeMm3 = bom.kind === "pcb" ? 7680 : 35000;
    const density = estimateDensityKgM3(bom.material);
    parts.push({
      partId,
      partNumber: bom.partNumber,
      name: bom.partNumber,
      materialHint: bom.material,
      boundingBoxMm: bom.kind === "pcb" ? [80, 60, 1.6] : [100, 75, 35],
      volumeMm3,
      massKg: Number((volumeMm3 * 1e-9 * density).toFixed(5)),
      annualVolume: bom.annualVolume ?? input.targetUnitsPerYear ?? 1000,
      features,
      tightestToleranceMm: computeTightestTolerance(features),
      targetRoughnessRaUm: computeTargetRoughness(features),
    });
  });

  const partIds = new Set(parts.map((p) => p.partId));
  const joins = rawJoins.filter((j) => partIds.has(j.parentPartId) && partIds.has(j.childPartId));

  const maxPartVolume = parts.reduce((acc, p) => Math.max(acc, p.annualVolume), 0);
  const targetUnitsPerYear = Math.max(1, input.targetUnitsPerYear ?? (maxPartVolume > 0 ? maxPartVolume : 1000));

  return {
    assemblyId: slugifyId(input.assemblyName, "sysml-bom-assembly"),
    name: input.assemblyName,
    targetUnitsPerYear,
    shiftsPerDay: 2,
    operatingDaysPerYear: 250,
    parts,
    joins,
  };
}
