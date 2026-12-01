// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  DataRangeSpec,
  FacetKind,
  NumericFacetKind,
  NumericInterval,
  StringConstraint,
  StringFacetKind,
} from "./types.js";

export const INTEGER_DATATYPES = new Set([
  "xsd:integer",
  "xsd:long",
  "xsd:int",
  "xsd:short",
  "xsd:byte",
  "xsd:nonNegativeInteger",
  "xsd:positiveInteger",
  "xsd:nonPositiveInteger",
  "xsd:negativeInteger",
  "xsd:unsignedLong",
  "xsd:unsignedInt",
  "xsd:unsignedShort",
  "xsd:unsignedByte",
]);

export function createDefaultInterval(datatypeIri = "xsd:double"): NumericInterval {
  const shortDt = datatypeIri.includes("#") ? `xsd:${datatypeIri.split("#").pop()}` : datatypeIri;
  const integerOnly = INTEGER_DATATYPES.has(shortDt);
  let min = -Infinity;
  let max = Infinity;
  if (
    shortDt === "xsd:nonNegativeInteger" ||
    shortDt === "xsd:unsignedLong" ||
    shortDt === "xsd:unsignedInt" ||
    shortDt === "xsd:unsignedShort" ||
    shortDt === "xsd:unsignedByte"
  ) {
    min = 0;
  } else if (shortDt === "xsd:positiveInteger") {
    min = 1;
  } else if (shortDt === "xsd:nonPositiveInteger") {
    max = 0;
  } else if (shortDt === "xsd:negativeInteger") {
    max = -1;
  }
  return {
    min,
    max,
    minInclusive: true,
    maxInclusive: true,
    integerOnly,
  };
}

export function isNumericFacet(facet: FacetKind): facet is NumericFacetKind {
  return facet === "minInclusive" || facet === "maxInclusive" || facet === "minExclusive" || facet === "maxExclusive";
}

export function isStringFacet(facet: FacetKind): facet is StringFacetKind {
  return facet === "minLength" || facet === "maxLength" || facet === "length" || facet === "pattern";
}

export function hasStringFacets(range: DataRangeSpec): boolean {
  return range.facets.some((f) => isStringFacet(f.facet));
}

export function hasNumericFacets(range: DataRangeSpec): boolean {
  return range.facets.some((f) => isNumericFacet(f.facet));
}

export function createDefaultStringConstraint(): StringConstraint {
  return { minLength: 0, maxLength: Infinity, patterns: [] };
}

export function intersectStringConstraintWithRange(base: StringConstraint, range: DataRangeSpec): StringConstraint {
  let minLength = base.minLength;
  let maxLength = base.maxLength;
  const patterns = [...base.patterns];
  if (range.negated) {
    return { minLength, maxLength, patterns };
  }
  for (const f of range.facets) {
    if (f.facet === "minLength") {
      const n = Number(f.value);
      if (!Number.isNaN(n)) minLength = Math.max(minLength, Math.ceil(n));
    } else if (f.facet === "maxLength") {
      const n = Number(f.value);
      if (!Number.isNaN(n)) maxLength = Math.min(maxLength, Math.floor(n));
    } else if (f.facet === "length") {
      const n = Number(f.value);
      if (!Number.isNaN(n)) {
        minLength = Math.max(minLength, Math.ceil(n));
        maxLength = Math.min(maxLength, Math.floor(n));
      }
    } else if (f.facet === "pattern") {
      const pat = String(f.value);
      if (!patterns.includes(pat)) patterns.push(pat);
    }
  }
  return { minLength, maxLength, patterns };
}

export function testXsdPattern(val: string, pattern: string): boolean {
  try {
    return new RegExp(`^(?:${pattern})$`).test(val);
  } catch {
    return true;
  }
}

export function isStringConstraintSatisfiable(sc: StringConstraint): boolean {
  if (sc.maxLength < 0 || sc.minLength > sc.maxLength) return false;
  if (sc.maxLength === 0) {
    for (const pat of sc.patterns) {
      if (!testXsdPattern("", pat)) return false;
    }
  }
  return true;
}

export function valueSatisfiesStringConstraint(val: string, sc: StringConstraint): boolean {
  if (val.length < sc.minLength || val.length > sc.maxLength) return false;
  for (const pat of sc.patterns) {
    if (!testXsdPattern(val, pat)) return false;
  }
  return true;
}

export function isNumericDatatypeIri(dt: string): boolean {
  const short = dt.includes("#") ? `xsd:${dt.split("#").pop()}` : dt;
  return (
    INTEGER_DATATYPES.has(short) ||
    short === "xsd:decimal" ||
    short === "xsd:double" ||
    short === "xsd:float" ||
    short === "owl:real"
  );
}

export function valueSatisfiesDataRange(rawVal: string, range: DataRangeSpec): boolean {
  const positiveRange: DataRangeSpec = range.negated ? { datatypeIri: range.datatypeIri, facets: range.facets } : range;
  let matches = true;

  const shortDt = positiveRange.datatypeIri.includes("#")
    ? `xsd:${positiveRange.datatypeIri.split("#").pop()}`
    : positiveRange.datatypeIri;

  if (hasNumericFacets(positiveRange) || isNumericDatatypeIri(positiveRange.datatypeIri)) {
    const num = Number(rawVal);
    if (rawVal.trim() === "" || Number.isNaN(num)) {
      matches = false;
    } else {
      const iv = intersectIntervalWithRange(createDefaultInterval(positiveRange.datatypeIri), positiveRange);
      if (!valueSatisfiesInterval(num, iv)) matches = false;
    }
  } else if (shortDt === "xsd:boolean") {
    if (rawVal !== "true" && rawVal !== "false" && rawVal !== "1" && rawVal !== "0") {
      matches = false;
    }
  }

  if (matches && hasStringFacets(positiveRange)) {
    const sc = intersectStringConstraintWithRange(createDefaultStringConstraint(), positiveRange);
    if (!valueSatisfiesStringConstraint(rawVal, sc)) matches = false;
  }

  return range.negated ? !matches : matches;
}

export function intersectIntervalWithRange(base: NumericInterval, range: DataRangeSpec): NumericInterval {
  if (range.negated) return { ...base };
  const dtInit = createDefaultInterval(range.datatypeIri);
  let min = Math.max(base.min, dtInit.min);
  let max = Math.min(base.max, dtInit.max);
  let minInc = base.minInclusive;
  let maxInc = base.maxInclusive;
  const integerOnly = base.integerOnly || dtInit.integerOnly;

  for (const f of range.facets) {
    if (!isNumericFacet(f.facet)) continue;
    const fVal = Number(f.value);
    if (Number.isNaN(fVal)) continue;
    if (f.facet === "minInclusive") {
      if (fVal > min) {
        min = fVal;
        minInc = true;
      }
    } else if (f.facet === "minExclusive") {
      if (fVal > min || (fVal === min && minInc)) {
        min = fVal;
        minInc = false;
      }
    } else if (f.facet === "maxInclusive") {
      if (fVal < max) {
        max = fVal;
        maxInc = true;
      }
    } else if (f.facet === "maxExclusive") {
      if (fVal < max || (fVal === max && maxInc)) {
        max = fVal;
        maxInc = false;
      }
    }
  }

  return { min, max, minInclusive: minInc, maxInclusive: maxInc, integerOnly };
}

export function isIntervalSatisfiable(iv: NumericInterval): boolean {
  if (iv.min > iv.max) return false;
  if (iv.min === iv.max && (!iv.minInclusive || !iv.maxInclusive)) return false;
  if (iv.integerOnly) {
    const lowInt = iv.minInclusive ? Math.ceil(iv.min) : Math.floor(iv.min) + 1;
    const highInt = iv.maxInclusive ? Math.floor(iv.max) : Math.ceil(iv.max) - 1;
    if (lowInt > highInt) return false;
  }
  return true;
}

export function valueSatisfiesInterval(val: number, iv: NumericInterval): boolean {
  if (Number.isNaN(val)) return false;
  if (iv.integerOnly && !Number.isInteger(val)) return false;
  if (val < iv.min || (val === iv.min && !iv.minInclusive)) return false;
  if (val > iv.max || (val === iv.max && !iv.maxInclusive)) return false;
  return true;
}

export function datatypeFamily(dt: string): "numeric" | "string" | "boolean" | "other" {
  const short = dt.includes("#") ? `xsd:${dt.split("#").pop()}` : dt;
  if (
    INTEGER_DATATYPES.has(short) ||
    short === "xsd:decimal" ||
    short === "xsd:double" ||
    short === "xsd:float" ||
    short === "owl:real"
  ) {
    return "numeric";
  }
  if (short === "xsd:string" || short === "rdf:PlainLiteral") return "string";
  if (short === "xsd:boolean") return "boolean";
  return "other";
}
