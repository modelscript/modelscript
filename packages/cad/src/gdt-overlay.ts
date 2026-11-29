// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ASME Y14.5 / ISO 1101 / QIF 3.0 3D GD&T Feature Control Frame & Datum schema
 * and STEP AP242 PMI extractor shared by Docs, ModelScript, and ModelScript 3D viewers.
 */

export type GdtCharacteristicType =
  | "position"
  | "profile_surface"
  | "profile_line"
  | "total_runout"
  | "circular_runout"
  | "concentricity"
  | "perpendicularity"
  | "parallelism"
  | "flatness"
  | "cylindricity"
  | "straightness";

export type GdtMaterialModifier = "RFS" | "MMC" | "LMC";

export interface GdtDatumRef {
  readonly label: string;
  readonly modifier?: GdtMaterialModifier | undefined;
}

export interface GdtCallout3D {
  readonly id: string;
  readonly label: string;
  readonly characteristic: GdtCharacteristicType;
  readonly symbol: string;
  readonly diametrical?: boolean | undefined;
  readonly tolerance: number;
  readonly unit: string;
  readonly materialCondition?: GdtMaterialModifier | undefined;
  readonly datums: readonly GdtDatumRef[];
  readonly anchor: readonly [number, number, number];
  readonly measured?: number | undefined;
  readonly status?: "PASS" | "MARGINAL" | "FAIL" | undefined;
  readonly sourceRef?: string | undefined;
  readonly note?: string | undefined;
}

export interface GdtDatumFeature3D {
  readonly label: string;
  readonly name: string;
  readonly anchor: readonly [number, number, number];
  readonly normal?: readonly [number, number, number] | undefined;
  readonly sourceRef?: string | undefined;
}

export interface GdtOverlayPayload {
  readonly datums: readonly GdtDatumFeature3D[];
  readonly callouts: readonly GdtCallout3D[];
}

export const GDT_CHAR_SYMBOLS: Record<GdtCharacteristicType, string> = {
  position: "⌖",
  profile_surface: "⌓",
  profile_line: "⌒",
  total_runout: "⌰",
  circular_runout: "↗",
  concentricity: "◎",
  perpendicularity: "⊥",
  parallelism: "∥",
  flatness: "⏥",
  cylindricity: "⌭",
  straightness: "⎯",
};

export function formatMaterialModifierGlyph(mod?: GdtMaterialModifier): string {
  if (mod === "MMC") return "Ⓜ";
  if (mod === "LMC") return "Ⓛ";
  return "";
}

/**
 * Formats an ASME Y14.5 Feature Control Frame into a readable ASCII/Unicode box string,
 * e.g. `[⌖ | ⌀0.05 Ⓜ | A | B | C]`.
 */
export function formatFeatureControlFrameText(callout: GdtCallout3D): string {
  const diam = callout.diametrical ? "⌀" : "";
  const mod = formatMaterialModifierGlyph(callout.materialCondition);
  const tolPart = `${diam}${callout.tolerance}${mod ? ` ${mod}` : ""}`;
  const datumParts = callout.datums.map((d) => `${d.label}${formatMaterialModifierGlyph(d.modifier)}`);
  return `[${callout.symbol} | ${tolPart}${datumParts.length > 0 ? ` | ${datumParts.join(" | ")}` : ""}]`;
}

function mapStepTolType(entityType: string): GdtCharacteristicType | null {
  if (entityType.includes("POSITION")) return "position";
  if (entityType.includes("SURFACE_PROFILE")) return "profile_surface";
  if (entityType.includes("LINE_PROFILE")) return "profile_line";
  if (entityType.includes("TOTAL_RUNOUT")) return "total_runout";
  if (entityType.includes("CIRCULAR_RUNOUT") || entityType.includes("RUNOUT")) return "circular_runout";
  if (entityType.includes("CONCENTRICITY") || entityType.includes("COAXIALITY")) return "concentricity";
  if (entityType.includes("PERPENDICULARITY")) return "perpendicularity";
  if (entityType.includes("PARALLELISM")) return "parallelism";
  if (entityType.includes("FLATNESS")) return "flatness";
  if (entityType.includes("CYLINDRICITY")) return "cylindricity";
  if (entityType.includes("STRAIGHTNESS")) return "straightness";
  if (entityType === "GEOMETRIC_TOLERANCE") return "profile_surface";
  return null;
}

/**
 * Parses lightweight QIF 3.0 `CHARACTERISTIC` and `ACTUAL` lines so `extractStepGdtOverlay`
 * can enrich extracted STEP AP242 PMI callouts with live CMM measured deviations and PASS/MARGINAL/FAIL status.
 */
function parseQifActualsSummary(qifText: string): Array<{
  id: string;
  title: string;
  zone?: number;
  actual?: number;
  explicitStatus?: "PASS" | "MARGINAL" | "FAIL";
}> {
  const byId = new Map<
    string,
    { id: string; title: string; zone?: number; actual?: number; explicitStatus?: "PASS" | "MARGINAL" | "FAIL" }
  >();
  const trimmed = qifText.trim();

  // 1. JSON QIF format
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        characteristics?: Array<{ id?: string; name?: string; title?: string; toleranceZone?: number; zone?: number }>;
        actuals?: Array<{ characteristicId?: string; characteristic?: string; value?: number; status?: string }>;
      };
      for (const c of parsed.characteristics ?? []) {
        if (!c?.id) continue;
        const zone = typeof c.toleranceZone === "number" ? c.toleranceZone : c.zone;
        byId.set(c.id, {
          id: c.id,
          title: c.name ?? c.title ?? c.id,
          ...(typeof zone === "number" ? { zone } : {}),
        });
      }
      for (const a of parsed.actuals ?? []) {
        const cid = a?.characteristicId ?? a?.characteristic;
        if (!cid || !byId.has(cid)) continue;
        const entry = byId.get(cid)!;
        if (typeof a.value === "number") entry.actual = a.value;
        if (a.status && /^(PASS|MARGINAL|FAIL)$/i.test(a.status)) {
          entry.explicitStatus = a.status.toUpperCase() as "PASS" | "MARGINAL" | "FAIL";
        }
      }
      if (byId.size > 0) return [...byId.values()];
    } catch {
      // Fall through to XML / DSL parsing
    }
  }

  // 2. QIF 3.0 XML format (<QIFDocument>...)
  if (trimmed.startsWith("<")) {
    const itemRe = /<([A-Za-z0-9_:]*Characteristic(?:Item|Nominal))\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/gi;
    let im: RegExpExecArray | null;
    while ((im = itemRe.exec(trimmed)) !== null) {
      const id = im[2]!;
      const body = im[3] ?? "";
      const nameM = /<Name>([^<]+)<\/Name>/i.exec(body);
      const zoneM = /<Tolerance(?:Value|Zone)[^>]*>([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)<\/Tolerance(?:Value|Zone)>/i.exec(
        body,
      );
      byId.set(id, {
        id,
        title: nameM?.[1]?.trim() || id,
        ...(zoneM?.[1] ? { zone: parseFloat(zoneM[1]) } : {}),
      });
    }
    const actRe = /<([A-Za-z0-9_:]*Characteristic(?:Measurement|Actual))\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    let am: RegExpExecArray | null;
    while ((am = actRe.exec(trimmed)) !== null) {
      const attrs = am[2] ?? "";
      const body = am[3] ?? "";
      const refM =
        /characteristicNominalId="([^"]+)"/i.exec(attrs) ??
        /<CharacteristicItemId[^>]*>([^<]+)<\/CharacteristicItemId>/i.exec(body);
      const valM = /<(?:MeasuredValue|Value)[^>]*>([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)<\/(?:MeasuredValue|Value)>/i.exec(
        body,
      );
      const stM =
        /<Status[^>]*>\s*(PASS|FAIL|MARGINAL)\s*<\/Status>/i.exec(body) ??
        /<Status[^>]*>[\s\S]*?<(PASS|FAIL|MARGINAL)[^>]*\/?>/i.exec(body) ??
        /<CharacteristicStatusEnum>([^<]+)<\/CharacteristicStatusEnum>/i.exec(body);
      const cid = refM?.[1]?.trim();
      if (!cid) continue;
      const entry = byId.get(cid) ?? { id: cid, title: cid };
      if (valM?.[1]) entry.actual = parseFloat(valM[1]);
      if (stM?.[1] && /^(PASS|MARGINAL|FAIL)$/i.test(stM[1].trim())) {
        entry.explicitStatus = stM[1].trim().toUpperCase() as "PASS" | "MARGINAL" | "FAIL";
      }
      byId.set(cid, entry);
    }
    if (byId.size > 0) return [...byId.values()];
  }

  // 3. Lightweight QIF DSL format
  for (const rawLine of qifText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//") || line.startsWith("#")) continue;
    if (line.startsWith("CHARACTERISTIC ")) {
      const m = /^CHARACTERISTIC\s+(\S+)\s+\S+\s+"([^"]*)"/.exec(line);
      if (m) {
        const id = m[1]!;
        const title = m[2]!;
        const zm = /\bzone=([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/.exec(line);
        byId.set(id, zm ? { id, title, zone: parseFloat(zm[1]!) } : { id, title });
      }
    } else if (line.startsWith("ACTUAL ")) {
      const charM = /\bcharacteristic=(\S+)/.exec(line);
      const valM = /\bvalue=([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/.exec(line);
      const stM = /\bstatus=(PASS|MARGINAL|FAIL)/i.exec(line);
      const charId = charM?.[1];
      if (charId && byId.has(charId)) {
        const entry = byId.get(charId)!;
        if (valM?.[1]) entry.actual = parseFloat(valM[1]);
        if (stM?.[1]) entry.explicitStatus = stM[1].toUpperCase() as "PASS" | "MARGINAL" | "FAIL";
      }
    }
  }
  return [...byId.values()];
}

/**
 * Extracts ASME Y14.5 datum features and geometric tolerances from a STEP AP242 Part 21 file
 * so CadStepViewer, CadViewer, and docs hero viewports render 3D PMI Feature Control Frames automatically.
 */
export function extractStepGdtOverlay(stepText: string, qifText?: string): GdtOverlayPayload {
  const points = new Map<string, [number, number, number]>();
  const placements = new Map<string, [number, number, number]>();
  const datumFeatures = new Map<string, { label: string; name: string; refs: string[] }>();
  const datumRefs = new Map<string, string>();
  const measureValues = new Map<string, number>();

  const entities: Array<{ id: string; type: string; name: string; args: string; refs: string[] }> = [];
  const stmtRe = /#(\d+)\s*=\s*([A-Za-z0-9_]+)\s*\(([\s\S]*?)\)\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = stmtRe.exec(stepText)) !== null) {
    const id = `#${m[1]!}`;
    const type = m[2]!.toUpperCase();
    const args = m[3] ?? "";
    const name = /'([^']*)'/.exec(args)?.[1]?.trim() || type;
    const refs = Array.from(args.matchAll(/#(\d+)/g), (r) => `#${r[1]!}`);
    entities.push({ id, type, name, args, refs });

    if (type === "CARTESIAN_POINT") {
      const coords =
        /\(\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\)/.exec(
          args,
        );
      if (coords) {
        points.set(id, [parseFloat(coords[1]!), parseFloat(coords[2]!), parseFloat(coords[3]!)]);
      }
    } else if (type === "LENGTH_MEASURE_WITH_UNIT" || type === "MEASURE_WITH_UNIT") {
      const numMatch = /(?:LENGTH_MEASURE|VALUE)\s*\(\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\)/i.exec(args);
      if (numMatch) {
        measureValues.set(id, parseFloat(numMatch[1]!));
      }
    } else if (type === "DATUM" || type === "DATUM_FEATURE") {
      const labelMatch = /'([A-Z])'/.exec(args) ?? /'([^']{1,4})'/.exec(args);
      const label = labelMatch?.[1]?.trim() || "A";
      datumFeatures.set(id, { label, name, refs });
      datumRefs.set(id, label);
    } else if (type === "DATUM_REFERENCE" || type === "DATUM_REFERENCE_ELEMENT") {
      const labelMatch = /'([A-Z])'/.exec(args);
      if (labelMatch?.[1]) {
        datumRefs.set(id, labelMatch[1]);
      } else {
        for (const r of refs) {
          const existing = datumRefs.get(r);
          if (existing) {
            datumRefs.set(id, existing);
            break;
          }
        }
      }
    }
  }

  const entityById = new Map<string, { id: string; type: string; name: string; args: string; refs: string[] }>();
  for (const ent of entities) {
    entityById.set(ent.id, ent);
    if (ent.type === "AXIS2_PLACEMENT_3D") {
      for (const r of ent.refs) {
        const pt = points.get(r);
        if (pt) {
          placements.set(ent.id, pt);
          break;
        }
      }
    }
  }

  // Build reverse association graph from SHAPE_ASPECT / DATUM_FEATURE to referenced B-Rep faces / entities
  // covering standard ISO 10303-242 entities such as GEOMETRIC_ITEM_SPECIFIC_USAGE,
  // ITEM_IDENTIFIED_REPRESENTATION_USAGE, DRAUGHTING_MODEL_ITEM_ASSOCIATION, and SHAPE_ASPECT_RELATIONSHIP.
  const aspectToLinkedIds = new Map<string, string[]>();
  const linkAspect = (aspectId: string, targetId: string): void => {
    if (aspectId === targetId) return;
    let list = aspectToLinkedIds.get(aspectId);
    if (!list) {
      list = [];
      aspectToLinkedIds.set(aspectId, list);
    }
    if (!list.includes(targetId)) list.push(targetId);
  };

  const isFaceType = (t: string): boolean => t === "ADVANCED_FACE" || t === "FACE_SURFACE";
  const isAspectLikeType = (t: string): boolean =>
    t === "SHAPE_ASPECT" ||
    t === "COMPOSITE_GROUP_SHAPE_ASPECT" ||
    t === "COMPOSITE_SHAPE_ASPECT" ||
    t === "DATUM_FEATURE" ||
    t === "DATUM";

  for (const ent of entities) {
    if (
      ent.type === "GEOMETRIC_ITEM_SPECIFIC_USAGE" ||
      ent.type === "ITEM_IDENTIFIED_REPRESENTATION_USAGE" ||
      ent.type === "DRAUGHTING_MODEL_ITEM_ASSOCIATION" ||
      ent.type === "PROPERTY_DEFINITION_REPRESENTATION" ||
      ent.type === "SHAPE_DEFINITION_REPRESENTATION"
    ) {
      const aspectRefs = ent.refs.filter((r) => {
        const t = entityById.get(r)?.type;
        return t !== undefined && isAspectLikeType(t);
      });
      const targetRefs = ent.refs.filter((r) => {
        const t = entityById.get(r)?.type;
        return (
          t !== undefined &&
          (isFaceType(t) ||
            t === "CONNECTED_FACE_SET" ||
            t === "CLOSED_SHELL" ||
            t === "OPEN_SHELL" ||
            t === "GEOMETRIC_SET" ||
            t === "AXIS2_PLACEMENT_3D" ||
            t === "CARTESIAN_POINT")
        );
      });
      for (const aId of aspectRefs) {
        for (const tId of targetRefs) {
          linkAspect(aId, tId);
        }
      }
    } else if (ent.type === "SHAPE_ASPECT_RELATIONSHIP") {
      const aspectRefs = ent.refs.filter((r) => {
        const t = entityById.get(r)?.type;
        return t !== undefined && isAspectLikeType(t);
      });
      if (aspectRefs.length >= 2) {
        linkAspect(aspectRefs[0]!, aspectRefs[1]!);
        linkAspect(aspectRefs[1]!, aspectRefs[0]!);
      }
    }
  }

  // Computes exact B-Rep face centroid by tracing:
  // ADVANCED_FACE -> FACE_OUTER_BOUND / FACE_BOUND -> EDGE_LOOP -> ORIENTED_EDGE -> EDGE_CURVE -> VERTEX_POINT -> CARTESIAN_POINT
  const faceCentroidCache = new Map<string, [number, number, number] | null>();
  const computeFaceCentroid = (faceId: string): [number, number, number] | null => {
    if (faceCentroidCache.has(faceId)) return faceCentroidCache.get(faceId)!;
    const face = entityById.get(faceId);
    if (!face || !isFaceType(face.type)) {
      faceCentroidCache.set(faceId, null);
      return null;
    }

    const uniquePts = new Map<string, [number, number, number]>();
    const collectVertexPoint = (vpId: string): void => {
      const vp = entityById.get(vpId);
      if (!vp) return;
      if (vp.type === "CARTESIAN_POINT") {
        const pt = points.get(vp.id);
        if (pt) uniquePts.set(vp.id, pt);
        return;
      }
      if (vp.type === "VERTEX_POINT") {
        for (const ptRef of vp.refs) {
          const pt = points.get(ptRef);
          if (pt) uniquePts.set(ptRef, pt);
        }
      }
    };

    const collectEdgeCurve = (ecId: string): void => {
      const ec = entityById.get(ecId);
      if (!ec) return;
      if (ec.type === "EDGE_CURVE" || ec.type === "SUBEDGE") {
        for (const r of ec.refs) {
          const sub = entityById.get(r);
          if (sub && (sub.type === "VERTEX_POINT" || sub.type === "CARTESIAN_POINT")) {
            collectVertexPoint(r);
          }
        }
      }
    };

    const collectOrientedEdge = (oeId: string): void => {
      const oe = entityById.get(oeId);
      if (!oe) return;
      if (oe.type === "ORIENTED_EDGE") {
        for (const r of oe.refs) {
          const sub = entityById.get(r);
          if (sub && (sub.type === "EDGE_CURVE" || sub.type === "SUBEDGE")) {
            collectEdgeCurve(r);
          } else if (sub && sub.type === "VERTEX_POINT") {
            collectVertexPoint(r);
          }
        }
      } else if (oe.type === "EDGE_CURVE") {
        collectEdgeCurve(oeId);
      }
    };

    const collectLoop = (loopId: string): void => {
      const loop = entityById.get(loopId);
      if (!loop) return;
      if (loop.type === "EDGE_LOOP") {
        for (const r of loop.refs) {
          collectOrientedEdge(r);
        }
      } else if (loop.type === "POLY_LOOP") {
        for (const r of loop.refs) {
          const pt = points.get(r);
          if (pt) uniquePts.set(r, pt);
        }
      } else if (loop.type === "VERTEX_LOOP") {
        for (const r of loop.refs) {
          collectVertexPoint(r);
        }
      }
    };

    for (const r of face.refs) {
      const bound = entityById.get(r);
      if (!bound) continue;
      if (bound.type === "FACE_OUTER_BOUND" || bound.type === "FACE_BOUND") {
        for (const loopRef of bound.refs) {
          collectLoop(loopRef);
        }
      }
    }

    if (uniquePts.size > 0) {
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (const pt of uniquePts.values()) {
        sx += pt[0];
        sy += pt[1];
        sz += pt[2];
      }
      const n = uniquePts.size;
      const centroid: [number, number, number] = [sx / n, sy / n, sz / n];
      faceCentroidCache.set(faceId, centroid);
      return centroid;
    }

    // Fallback to underlying surface AXIS2_PLACEMENT_3D origin if face has no vertex bounds
    for (const r of face.refs) {
      const surf = entityById.get(r);
      if (!surf) continue;
      for (const sr of surf.refs) {
        const pl = placements.get(sr);
        if (pl) {
          faceCentroidCache.set(faceId, pl);
          return pl;
        }
      }
    }

    faceCentroidCache.set(faceId, null);
    return null;
  };

  const resolveBRepAnchor = (seedRefs: string[], skipDatumRefs: boolean): [number, number, number] | null => {
    const visited = new Set<string>();
    const queue: string[] = [];
    const faceIds: string[] = [];
    let placementFallback: [number, number, number] | null = null;

    for (const r of seedRefs) {
      const ent = entityById.get(r);
      if (
        skipDatumRefs &&
        ent &&
        (ent.type === "DATUM" ||
          ent.type === "DATUM_FEATURE" ||
          ent.type === "DATUM_REFERENCE" ||
          ent.type === "DATUM_REFERENCE_ELEMENT")
      ) {
        continue;
      }
      if (!visited.has(r)) {
        visited.add(r);
        queue.push(r);
      }
    }

    while (queue.length > 0) {
      const curId = queue.shift()!;
      const directPt = placements.get(curId) ?? points.get(curId);
      if (directPt) {
        if (!placementFallback) placementFallback = directPt;
        continue;
      }

      const ent = entityById.get(curId);
      if (!ent) continue;

      if (isFaceType(ent.type)) {
        faceIds.push(ent.id);
        continue;
      }

      // Traverse reverse AP242 links attached to SHAPE_ASPECT / DATUM_FEATURE
      const linked = aspectToLinkedIds.get(curId);
      if (linked) {
        for (const nextId of linked) {
          if (!visited.has(nextId)) {
            visited.add(nextId);
            queue.push(nextId);
          }
        }
      }

      // Traverse forward references through SHAPE_ASPECT, shells, and geometric sets
      if (
        isAspectLikeType(ent.type) ||
        ent.type === "CONNECTED_FACE_SET" ||
        ent.type === "CLOSED_SHELL" ||
        ent.type === "OPEN_SHELL" ||
        ent.type === "GEOMETRIC_SET" ||
        ent.type === "MANIFOLD_SOLID_BREP" ||
        ent.type === "ADVANCED_BREP_SHAPE_REPRESENTATION" ||
        ent.type === "SHAPE_REPRESENTATION"
      ) {
        for (const nextId of ent.refs) {
          if (visited.has(nextId)) continue;
          const nextEnt = entityById.get(nextId);
          if (
            skipDatumRefs &&
            nextEnt &&
            (nextEnt.type === "DATUM" ||
              nextEnt.type === "DATUM_FEATURE" ||
              nextEnt.type === "DATUM_REFERENCE" ||
              nextEnt.type === "DATUM_REFERENCE_ELEMENT")
          ) {
            continue;
          }
          visited.add(nextId);
          queue.push(nextId);
        }
      }
    }

    if (faceIds.length > 0) {
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let count = 0;
      for (const fId of faceIds) {
        const c = computeFaceCentroid(fId);
        if (c) {
          sx += c[0];
          sy += c[1];
          sz += c[2];
          count++;
        }
      }
      if (count > 0) {
        return [sx / count, sy / count, sz / count];
      }
    }

    return placementFallback;
  };

  const resolveAnchor = (refs: string[], fallbackIdx: number, skipDatumRefs = false): [number, number, number] => {
    for (const r of refs) {
      const p = placements.get(r) ?? points.get(r);
      if (p) return p;
    }
    const brepCentroid = resolveBRepAnchor(refs, skipDatumRefs);
    if (brepCentroid) return brepCentroid;

    const spread = (fallbackIdx - 1) * 0.75;
    return [spread, 0.8 + (fallbackIdx % 2) * 0.25, 0];
  };

  const datums: GdtDatumFeature3D[] = [];
  const seenDatumLabels = new Set<string>();
  let datumIdx = 0;
  for (const [id, d] of datumFeatures) {
    if (seenDatumLabels.has(d.label)) continue;
    seenDatumLabels.add(d.label);
    datums.push({
      label: d.label,
      name: d.name,
      anchor: resolveAnchor([id, ...d.refs], datumIdx++, false),
      sourceRef: id,
    });
  }

  const qifChars = qifText ? parseQifActualsSummary(qifText) : [];
  const callouts: GdtCallout3D[] = [];
  let tolIdx = 0;
  for (const ent of entities) {
    const characteristic = mapStepTolType(ent.type);
    if (!characteristic) continue;

    let tolerance = 0.05;
    for (const r of ent.refs) {
      const val = measureValues.get(r);
      if (val !== undefined) {
        tolerance = val;
        break;
      }
    }
    if (tolerance === 0.05) {
      const inlineNum = /(?:^|[,(])\s*(0\.\d+|[1-9]\d*\.\d+)\s*(?:[,)])/.exec(
        ent.args.replace(/'[^']*'/g, " ").replace(/#\d+/g, " "),
      );
      if (inlineNum?.[1]) {
        tolerance = parseFloat(inlineNum[1]);
      }
    }

    const dRefs: GdtDatumRef[] = [];
    for (const r of ent.refs) {
      const lbl = datumRefs.get(r);
      if (lbl && !dRefs.some((x) => x.label === lbl)) {
        dRefs.push({ label: lbl });
      }
    }

    const hasMmc = /\.MAXIMUM_MATERIAL_CONDITION\.|\bMMC\b/i.test(ent.args);
    const hasLmc = /\.LEAST_MATERIAL_CONDITION\.|\bLMC\b/i.test(ent.args);
    const materialCondition: GdtMaterialModifier | undefined = hasMmc ? "MMC" : hasLmc ? "LMC" : undefined;

    const matchedQif = qifChars.find(
      (q) =>
        ent.args.includes(q.id) ||
        q.title.toLowerCase() === ent.name.toLowerCase() ||
        q.title.replace(/\W+/g, "_").toLowerCase() === ent.name.replace(/\W+/g, "_").toLowerCase(),
    );
    const effectiveTol = matchedQif?.zone ?? tolerance;
    const measured = matchedQif?.actual;
    let status: "PASS" | "MARGINAL" | "FAIL" = "PASS";
    if (measured !== undefined) {
      if (measured > effectiveTol || matchedQif?.explicitStatus === "FAIL") {
        status = "FAIL";
      } else if (measured >= effectiveTol * 0.75 || matchedQif?.explicitStatus === "MARGINAL") {
        status = "MARGINAL";
      }
    }

    callouts.push({
      id: matchedQif ? matchedQif.id : ent.id,
      label: ent.name,
      characteristic,
      symbol: GDT_CHAR_SYMBOLS[characteristic],
      diametrical: characteristic === "position" || characteristic === "concentricity" || /DIAMETER/i.test(ent.args),
      tolerance: effectiveTol,
      unit: "mm",
      materialCondition,
      datums: dRefs,
      anchor: resolveAnchor(ent.refs, tolIdx++, true),
      measured,
      status,
      sourceRef: matchedQif ? matchedQif.id : ent.id,
    });
  }

  return { datums, callouts };
}
