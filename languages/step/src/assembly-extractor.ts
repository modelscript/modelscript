// SPDX-License-Identifier: AGPL-3.0-or-later

import { tessellateStepWithOcct } from "./occt-tessellator.js";
import type {
  StepAssemblyEdge,
  StepAssemblyModel,
  StepDatum,
  StepDatumSystem,
  StepGeometricTolerance,
  StepKinematicJoint,
  StepMassProperties,
  StepPart,
  StepPlacement,
  StepToleranceType,
} from "./physical-data.js";
import { scanStepEntities } from "./schema.js";
import { computeMeshMassProperties, type StepSolidMesh, type StepTessellationOptions } from "./step-utils.js";

/**
 * Extract assembly hierarchy, placements, kinematics, mass properties, and 3D PMI from STEP text.
 * When `precomputedMesh` (e.g. from OCCT) is supplied, closed-mesh divergence-theorem mass properties
 * are computed for B-Rep solids lacking explicit STEP mass declarations.
 */
export function extractStepAssembly(text: string, precomputedMesh?: StepSolidMesh): StepAssemblyModel {
  const parts = new Map<string, StepPart>();
  const edges: StepAssemblyEdge[] = [];
  const joints: StepKinematicJoint[] = [];
  const massProperties = new Map<string, StepMassProperties>();
  const tolerances: StepGeometricTolerance[] = [];
  const datums = new Map<string, StepDatum>();
  const datumSystems: StepDatumSystem[] = [];

  // First pass: collect all entities into a map for easy cross-referencing
  const entities = new Map<string, { type: string; args: string }>();
  const entityList = scanStepEntities(text);
  for (const ent of entityList) {
    entities.set(ent.id, { type: ent.type, args: ent.args });
  }

  /**
   * Splits a top-level comma-separated STEP argument list while respecting nested parentheses and quoted strings.
   */
  const parseArgs = (argsStr: string): string[] => {
    const args: string[] = [];
    let current = "";
    let depth = 0;
    let inString = false;
    for (let i = 0; i < argsStr.length; i++) {
      const char = argsStr[i];
      if (char === "'") {
        if (inString && argsStr[i + 1] === "'") {
          current += "''";
          i++;
          continue;
        }
        inString = !inString;
        current += char;
      } else if (!inString && char === "(") {
        depth++;
        current += char;
      } else if (!inString && char === ")") {
        depth--;
        current += char;
      } else if (!inString && char === "," && depth === 0) {
        args.push(current.trim());
        current = "";
      } else {
        current += char;
      }
    }
    args.push(current.trim());
    return args;
  };

  /** Extracts all '#123' entity references from an argument string without regex. */
  const extractEntityReferences = (argsStr: string | undefined): string[] => {
    if (!argsStr) return [];
    const refs: string[] = [];
    let i = 0;
    while (i < argsStr.length) {
      if (argsStr[i] === "#") {
        const start = i;
        i++;
        while (i < argsStr.length && argsStr.charCodeAt(i) >= 48 && argsStr.charCodeAt(i) <= 57) {
          i++;
        }
        if (i > start + 1) {
          refs.push(argsStr.substring(start, i));
        }
      } else {
        i++;
      }
    }
    return refs;
  };

  /** Looks up a parsed STEP entity record by its `#id` instance handle. */
  const resolveEntity = (ref: string) => entities.get(ref);

  /**
   * Dereferences a `DIRECTION` or `CARTESIAN_POINT` entity handle and returns its `[x, y, z]` coordinates.
   */
  const getVector = (ref: string): [number, number, number] | null => {
    const ent = resolveEntity(ref);
    if (!ent || (ent.type !== "DIRECTION" && ent.type !== "CARTESIAN_POINT")) return null;
    const args = parseArgs(ent.args);
    // Usually the second arg is the tuple: ('name', (1.0, 0.0, 0.0))
    if (args.length >= 2 && args[1]?.startsWith("(")) {
      const nums = args[1]
        .slice(1, -1)
        .split(",")
        .map((s) => parseFloat(s));
      if (nums.length >= 3) return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
    }
    return null;
  };

  /**
   * Dereferences an `AXIS2_PLACEMENT_3D` entity handle into its origin `location`, Z `axis`, and X `refDirection`.
   */
  const getPlacement = (ref: string): StepPlacement | null => {
    const ent = resolveEntity(ref);
    if (!ent || ent.type !== "AXIS2_PLACEMENT_3D") return null;
    const args = parseArgs(ent.args);
    if (args.length < 2) return null;

    // args: [name, location, axis?, ref_direction?]
    const location = getVector(args[1] ?? "") || [0, 0, 0];
    const axis = getVector(args[2] ?? "") || [0, 0, 1];
    const refDirection = getVector(args[3] ?? "") || [1, 0, 0];

    return { location, axis, refDirection };
  };

  // Detect STEP length unit conversion factor (default 1.0 = metres; .MILLI. = 1e-3, .CENTI. = 1e-2, INCH = 0.0254, FOOT = 0.3048)
  let lengthScale = 1.0;
  if (/SI_UNIT\s*\(\s*\.MILLI\.\s*,\s*\.METRE\.\s*\)/i.test(text)) {
    lengthScale = 1e-3;
  } else if (/SI_UNIT\s*\(\s*\.CENTI\.\s*,\s*\.METRE\.\s*\)/i.test(text)) {
    lengthScale = 1e-2;
  } else if (/CONVERSION_BASED_UNIT\s*\(\s*'INCH'/i.test(text)) {
    lengthScale = 0.0254;
  } else if (/CONVERSION_BASED_UNIT\s*\(\s*'FOOT'/i.test(text)) {
    lengthScale = 0.3048;
  }

  // Find products
  for (const [id, ent] of entities.entries()) {
    if (ent.type === "PRODUCT") {
      const args = parseArgs(ent.args);
      const nameMatch = args[0]?.match(/'((?:[^']|'')*)'/);
      if (nameMatch) {
        parts.set(id, { id, name: nameMatch[1]!.replace(/''/g, "'") });
      }
    }
  }

  // Map PRODUCT_DEFINITION_FORMATION and PRODUCT_DEFINITION handles back to their owning PRODUCT handle
  const formationToProduct = new Map<string, string>();
  for (const [id, ent] of entities.entries()) {
    if (ent.type.startsWith("PRODUCT_DEFINITION_FORMATION")) {
      const refs = extractEntityReferences(ent.args);
      for (const ref of refs) {
        if (parts.has(ref)) {
          formationToProduct.set(id, ref);
          break;
        }
      }
    }
  }
  const prodDefToProduct = new Map<string, string>();
  for (const [id, ent] of entities.entries()) {
    if (ent.type === "PRODUCT_DEFINITION") {
      const refs = extractEntityReferences(ent.args);
      for (const ref of refs) {
        if (formationToProduct.has(ref)) {
          prodDefToProduct.set(id, formationToProduct.get(ref)!);
          break;
        }
        if (parts.has(ref)) {
          prodDefToProduct.set(id, ref);
          break;
        }
      }
    }
  }
  const resolvePartId = (ref: string): string => prodDefToProduct.get(ref) ?? formationToProduct.get(ref) ?? ref;

  // Helper to build orthonormal basis [x, y, z] from placement
  const buildOrthonormalBasis = (
    p: StepPlacement,
  ): [[number, number, number], [number, number, number], [number, number, number]] => {
    const norm = (v: [number, number, number]): [number, number, number] => {
      const len = Math.hypot(v[0], v[1], v[2]);
      return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 1];
    };
    const cross = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    const z = norm(p.axis);
    const dotRZ = p.refDirection[0] * z[0] + p.refDirection[1] * z[1] + p.refDirection[2] * z[2];
    const xRaw: [number, number, number] = [
      p.refDirection[0] - dotRZ * z[0],
      p.refDirection[1] - dotRZ * z[1],
      p.refDirection[2] - dotRZ * z[2],
    ];
    const x: [number, number, number] = Math.hypot(xRaw[0], xRaw[1], xRaw[2]) > 1e-9 ? norm(xRaw) : [1, 0, 0];
    const y = norm(cross(z, x));
    return [x, y, z];
  };

  // Collect placements from ITEM_DEFINED_TRANSFORMATION and AXIS2_PLACEMENT_3D
  const transformationPlacements: StepPlacement[] = [];
  const idtById = new Map<string, StepPlacement>();
  for (const [id, ent] of entities.entries()) {
    if (ent.type === "ITEM_DEFINED_TRANSFORMATION") {
      const args = parseArgs(ent.args);
      if (args.length >= 4) {
        const p1 = getPlacement(args[2] ?? "");
        const p2 = getPlacement(args[3] ?? "");
        let placement: StepPlacement | null = null;
        if (p1 && p2) {
          // Rigid body transformation T(x) = R2 * R1^T * (x - t1) + t2 => translation t = t2 - R * t1
          const [x1, y1, z1] = buildOrthonormalBasis(p1);
          const [x2, y2, z2] = buildOrthonormalBasis(p2);
          // Coordinates of t1 in frame 1: c = R1^T * t1
          const cx = x1[0] * p1.location[0] + x1[1] * p1.location[1] + x1[2] * p1.location[2];
          const cy = y1[0] * p1.location[0] + y1[1] * p1.location[1] + y1[2] * p1.location[2];
          const cz = z1[0] * p1.location[0] + z1[1] * p1.location[1] + z1[2] * p1.location[2];
          // R2 * c
          const rotT1: [number, number, number] = [
            x2[0] * cx + y2[0] * cy + z2[0] * cz,
            x2[1] * cx + y2[1] * cy + z2[1] * cz,
            x2[2] * cx + y2[2] * cy + z2[2] * cz,
          ];
          placement = {
            location: [
              (p2.location[0] - rotT1[0]) * lengthScale,
              (p2.location[1] - rotT1[1]) * lengthScale,
              (p2.location[2] - rotT1[2]) * lengthScale,
            ],
            axis: p2.axis,
            refDirection: p2.refDirection,
          };
        } else if (p2) {
          placement = {
            location: [p2.location[0] * lengthScale, p2.location[1] * lengthScale, p2.location[2] * lengthScale],
            axis: p2.axis,
            refDirection: p2.refDirection,
          };
        } else if (p1) {
          placement = {
            location: [p1.location[0] * lengthScale, p1.location[1] * lengthScale, p1.location[2] * lengthScale],
            axis: p1.axis,
            refDirection: p1.refDirection,
          };
        }
        if (placement) {
          transformationPlacements.push(placement);
          idtById.set(id, placement);
        }
      }
    }
  }

  // Link ITEM_DEFINED_TRANSFORMATION to NEXT_ASSEMBLY_USAGE_OCCURRENCE via CONTEXT_DEPENDENT_SHAPE_REPRESENTATION
  const nauoToPlacement = new Map<string, StepPlacement>();
  for (const [, ent] of entities.entries()) {
    if (ent.type === "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION") {
      const refs = extractEntityReferences(ent.args);
      let foundIdt: StepPlacement | undefined;
      let foundNauo: string | undefined;
      for (const ref of refs) {
        const childEnt = entities.get(ref);
        if (!childEnt) continue;
        const subRefs = extractEntityReferences(childEnt.args);
        for (const sr of [ref, ...subRefs]) {
          if (idtById.has(sr)) foundIdt = idtById.get(sr);
          const srEnt = entities.get(sr);
          if (srEnt?.type === "NEXT_ASSEMBLY_USAGE_OCCURRENCE") foundNauo = sr;
        }
      }
      if (foundIdt && foundNauo) {
        nauoToPlacement.set(foundNauo, foundIdt);
      }
    }
  }

  // Find assemblies
  let edgeIdx = 0;
  for (const [id, ent] of entities.entries()) {
    if (ent.type === "NEXT_ASSEMBLY_USAGE_OCCURRENCE") {
      const args = parseArgs(ent.args);
      if (args.length >= 6) {
        const parentRef = resolvePartId(args[3] ?? "");
        const childRef = resolvePartId(args[4] ?? "");
        const placement = nauoToPlacement.get(id) ??
          transformationPlacements[edgeIdx] ?? {
            location: [0, 0, 0],
            axis: [0, 0, 1],
            refDirection: [1, 0, 0],
          };
        edgeIdx++;
        edges.push({
          parentPartId: parentRef,
          childPartId: childRef,
          placement,
        });
      }
    }
  }

  // Find kinematic pairs
  for (const [, ent] of entities.entries()) {
    if (ent.type === "KINEMATIC_PAIR" || ent.type.endsWith("_PAIR")) {
      const args = parseArgs(ent.args);
      if (args.length >= 4) {
        const typeMatch = ent.type.match(/^([A-Z]+)_PAIR$/);
        const jointType = typeMatch && typeMatch[1] ? typeMatch[1].toLowerCase() : "fixed";
        let axis: [number, number, number] = [0, 0, 1];
        let origin: [number, number, number] = [0, 0, 0];
        for (const arg of args) {
          if (arg.startsWith("#")) {
            const pl = getPlacement(arg);
            if (pl) {
              origin = [pl.location[0] * lengthScale, pl.location[1] * lengthScale, pl.location[2] * lengthScale];
              axis = pl.axis;
              break;
            }
          }
        }

        joints.push({
          type: jointType as StepKinematicJoint["type"],
          partA: resolvePartId(args[2] ?? ""),
          partB: resolvePartId(args[3] ?? ""),
          axis,
          origin,
        });
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Find mass properties & 3D inertia tensors (AP242 / AP214)
  // ─────────────────────────────────────────────────────────────────────────
  // Build entity -> partId ownership map across STEP representation chains:
  // PRODUCT <- PRODUCT_DEFINITION_FORMATION <- PRODUCT_DEFINITION <-
  // PRODUCT_DEFINITION_SHAPE / PROPERTY_DEFINITION <-
  // SHAPE_DEFINITION_REPRESENTATION / PROPERTY_DEFINITION_REPRESENTATION -> REPRESENTATION -> items
  const entityToPartId = new Map<string, string>();
  for (const partId of parts.keys()) {
    entityToPartId.set(partId, partId);
  }
  for (const [fId, pId] of formationToProduct.entries()) {
    entityToPartId.set(fId, pId);
  }
  for (const [pdId, pId] of prodDefToProduct.entries()) {
    entityToPartId.set(pdId, pId);
  }
  // Multi-pass propagation through STEP definition and representation links
  for (let pass = 0; pass < 6; pass++) {
    for (const [id, ent] of entities.entries()) {
      if (ent.type === "NEXT_ASSEMBLY_USAGE_OCCURRENCE") continue;
      const refs = extractEntityReferences(ent.args);
      let foundPartId = entityToPartId.get(id);
      if (!foundPartId) {
        for (const ref of refs) {
          const mapped = entityToPartId.get(ref);
          if (mapped) {
            foundPartId = mapped;
            break;
          }
        }
      }
      if (!foundPartId) {
        // Also check if entity name matches a known part name
        for (const [pId, pObj] of parts.entries()) {
          if (pObj.name && ent.args.includes(`'${pObj.name}'`)) {
            foundPartId = pId;
            break;
          }
        }
      }
      if (foundPartId) {
        if (!entityToPartId.has(id)) {
          entityToPartId.set(id, foundPartId);
        }
        if (
          ent.type.includes("REPRESENTATION") ||
          ent.type === "PROPERTY_DEFINITION" ||
          ent.type === "PRODUCT_DEFINITION_SHAPE"
        ) {
          for (const ref of refs) {
            if (!entityToPartId.has(ref)) {
              entityToPartId.set(ref, foundPartId);
            }
          }
        }
      }
    }
  }

  const defaultPartId = parts.keys().next().value || "#1";
  const perPartAccum = new Map<
    string,
    {
      mass?: number | undefined;
      volume?: number | undefined;
      centerOfMass?: [number, number, number] | undefined;
      inertiaTensor?: StepMassProperties["inertiaTensor"] | undefined;
    }
  >();
  const getPartAccum = (partId: string) => {
    let acc = perPartAccum.get(partId);
    if (!acc) {
      acc = {};
      perPartAccum.set(partId, acc);
    }
    return acc;
  };

  let unassignedMass: number | undefined;
  let unassignedVolume: number | undefined;
  let unassignedCoM: [number, number, number] | undefined;
  let unassignedInertia: StepMassProperties["inertiaTensor"] | undefined;
  const allPoints: [number, number, number][] = [];

  for (const [id, ent] of entities.entries()) {
    const rawText = ent.args;
    // Strip entity #IDs and quoted strings when scanning for numeric literals
    const cleanNumericText = rawText.replace(/'[^']*'/g, "''").replace(/#\d+/g, "");
    const mappedPartId = entityToPartId.get(id);
    const ownerPartId = mappedPartId ?? defaultPartId;

    // 1. Mass measure (explicit mass measure entity or property definition)
    if (
      ent.type !== "CARTESIAN_POINT" &&
      ent.type !== "AXIS2_PLACEMENT_3D" &&
      (ent.type === "MASS_MEASURE_WITH_UNIT" ||
        ent.type.includes("MASS_") ||
        /MASS_MEASURE\s*\(/i.test(rawText) ||
        (ent.type === "MEASURE_REPRESENTATION_ITEM" && /'mass'/i.test(rawText)) ||
        (ent.type === "PROPERTY_DEFINITION" && /'mass'/i.test(rawText)))
    ) {
      const numMatch =
        cleanNumericText.match(/MASS_MEASURE\s*\(\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*\)/i) ||
        cleanNumericText.match(/=\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/) ||
        cleanNumericText.match(/,\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*[,)]/);
      if (numMatch && numMatch[1] && !isNaN(parseFloat(numMatch[1]))) {
        const candidate = parseFloat(numMatch[1]);
        if (candidate > 0) {
          if (!mappedPartId) unassignedMass = candidate;
          getPartAccum(ownerPartId).mass = candidate;
        }
      }
    }

    // 2. Center of mass (CARTESIAN_POINT or CENTRE_OF_SYMMETRY with exact word-boundary 'com' / 'centre of mass')
    if (ent.type === "CARTESIAN_POINT" || ent.type === "CENTRE_OF_SYMMETRY") {
      const coords = getVector(id);
      if (coords) {
        const scaledCoords: [number, number, number] = [
          coords[0] * lengthScale,
          coords[1] * lengthScale,
          coords[2] * lengthScale,
        ];
        allPoints.push(scaledCoords);
        const ptArgs = parseArgs(rawText);
        const ptName = ptArgs[0]?.match(/'([^']*)'/)?.[1]?.trim() ?? "";
        const isCoM =
          ent.type === "CENTRE_OF_SYMMETRY" ||
          /cent(?:re|er)[\s_]+of[\s_]+(?:mass|gravity|symmetry)/i.test(ptName) ||
          /(?:^|[\s_-])(?:com|cog|cg)(?:$|[\s_-])/i.test(ptName);
        if (isCoM) {
          if (!mappedPartId) unassignedCoM = scaledCoords;
          getPartAccum(ownerPartId).centerOfMass = scaledCoords;
        }
      }
    }

    // 3. Volume measure
    if (rawText.toLowerCase().includes("volume") || /VOLUME_MEASURE\s*\(/i.test(rawText)) {
      const volMatch =
        cleanNumericText.match(/VOLUME_MEASURE\s*\(\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*\)/i) ||
        cleanNumericText.match(/,\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*[,)]/);
      if (volMatch && volMatch[1]) {
        const vol = parseFloat(volMatch[1]);
        if (!isNaN(vol) && vol > 0) {
          if (!mappedPartId) unassignedVolume = vol;
          getPartAccum(ownerPartId).volume = vol;
        }
      }
    }

    // 4. 3D Inertia Tensor matrix
    if (
      ent.type === "MOMENT_OF_INERTIA_MEASURE_WITH_UNIT" ||
      ent.type === "INERTIA_MATRIX" ||
      ent.type === "MOMENTS_OF_INERTIA" ||
      rawText.toLowerCase().includes("inertia")
    ) {
      // Look for 6 numbers representing I_11, I_22, I_33, I_21, I_31, I_32
      const nums = (cleanNumericText.match(/-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g) || [])
        .map((s) => parseFloat(s))
        .filter((n) => !isNaN(n));

      if (nums.length >= 6) {
        const inertia = {
          I_11: nums[0] ?? 1.0,
          I_22: nums[1] ?? 1.0,
          I_33: nums[2] ?? 1.0,
          I_21: nums[3] ?? 0.0,
          I_31: nums[4] ?? 0.0,
          I_32: nums[5] ?? 0.0,
        };
        if (!mappedPartId) unassignedInertia = inertia;
        getPartAccum(ownerPartId).inertiaTensor = inertia;
      }
    }
  }

  // Compute exact closed-mesh polyhedral divergence-theorem mass properties when precomputed B-Rep mesh is present
  const solidMesh = precomputedMesh;
  const meshMassProps =
    solidMesh && solidMesh.triangleCount > 0
      ? computeMeshMassProperties(solidMesh, { lengthScale, density: 2700.0 })
      : undefined;

  // Bind extracted mass properties to each associated part
  if (perPartAccum.size > 0) {
    for (const [partId, acc] of perPartAccum.entries()) {
      const vol =
        acc.volume ?? unassignedVolume ?? (meshMassProps && meshMassProps.volume > 0 ? meshMassProps.volume : 0.001);
      const mass =
        acc.mass ??
        unassignedMass ??
        (meshMassProps && meshMassProps.mass > 0 ? Number(meshMassProps.mass.toFixed(6)) : 1.0);
      massProperties.set(partId, {
        mass,
        centerOfMass:
          acc.centerOfMass ??
          unassignedCoM ??
          (meshMassProps && meshMassProps.volume > 0 ? meshMassProps.centerOfMass : [0, 0, 0]),
        inertiaTensor:
          acc.inertiaTensor ??
          unassignedInertia ??
          (meshMassProps && meshMassProps.volume > 0
            ? meshMassProps.inertiaTensor
            : { I_11: 1.0, I_22: 1.0, I_33: 1.0, I_21: 0, I_31: 0, I_32: 0 }),
        volume: vol,
      });
    }
  } else if (unassignedMass !== undefined || unassignedCoM !== undefined || unassignedInertia !== undefined) {
    massProperties.set(defaultPartId, {
      mass: unassignedMass ?? (meshMassProps && meshMassProps.mass > 0 ? Number(meshMassProps.mass.toFixed(6)) : 1.0),
      centerOfMass:
        unassignedCoM ?? (meshMassProps && meshMassProps.volume > 0 ? meshMassProps.centerOfMass : [0, 0, 0]),
      inertiaTensor:
        unassignedInertia ??
        (meshMassProps && meshMassProps.volume > 0
          ? meshMassProps.inertiaTensor
          : { I_11: 1.0, I_22: 1.0, I_33: 1.0, I_21: 0, I_31: 0, I_32: 0 }),
      volume: unassignedVolume ?? (meshMassProps && meshMassProps.volume > 0 ? meshMassProps.volume : 0.001),
    });
  } else if (meshMassProps && meshMassProps.volume > 0 && solidMesh) {
    const targetPartIds = parts.size > 0 ? [...parts.keys()] : [defaultPartId];
    for (let idx = 0; idx < targetPartIds.length; idx++) {
      const partId = targetPartIds[idx]!;
      const subSolid = solidMesh.solids[idx];
      const props =
        subSolid && subSolid.triangleCount > 0 && targetPartIds.length > 1
          ? computeMeshMassProperties(subSolid, { lengthScale, density: 2700.0 })
          : meshMassProps;
      massProperties.set(partId, {
        mass: Math.max(1e-6, Number(props.mass.toFixed(6))),
        centerOfMass: props.centerOfMass,
        inertiaTensor: props.inertiaTensor,
        volume: props.volume,
      });
    }
  } else if (allPoints.length >= 4 && parts.size > 0) {
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (const [px, py, pz] of allPoints) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (pz < minZ) minZ = pz;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
      if (pz > maxZ) maxZ = pz;
    }
    const dx = Math.max(1e-3, maxX - minX);
    const dy = Math.max(1e-3, maxY - minY);
    const dz = Math.max(1e-3, maxZ - minZ);
    const vol = unassignedVolume ?? dx * dy * dz;
    const estMass = Math.max(0.01, Number((vol * 1000).toFixed(4)));
    massProperties.set(defaultPartId, {
      mass: estMass,
      centerOfMass: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2],
      inertiaTensor: {
        I_11: Number(((estMass * (dy * dy + dz * dz)) / 12).toFixed(6)),
        I_22: Number(((estMass * (dx * dx + dz * dz)) / 12).toFixed(6)),
        I_33: Number(((estMass * (dx * dx + dy * dy)) / 12).toFixed(6)),
        I_21: 0,
        I_31: 0,
        I_32: 0,
      },
      volume: vol,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Find Semantic 3D PMI / GD&T (AP242)
  // ─────────────────────────────────────────────────────────────────────────
  // 1. Datums (DATUM & AP242 DATUM_FEATURE)
  for (const [id, ent] of entities.entries()) {
    if (ent.type === "DATUM" || ent.type === "DATUM_FEATURE") {
      const args = parseArgs(ent.args);
      // DATUM('name', 'description', #shape_aspect, identification) or DATUM_FEATURE('A', #placement)
      const labelMatch = args[3]?.match(/'([^']*)'/) || args[0]?.match(/'([^']*)'/);
      const datumName = labelMatch ? labelMatch[1]! : `D_${id.replace("#", "")}`;
      const featureRef = args.length <= 2 ? args[1] : args[2];
      datums.set(id, {
        id,
        name: datumName,
        featureRef: featureRef ?? undefined,
      });
    }
  }

  // 2. Datum Systems
  for (const [id, ent] of entities.entries()) {
    if (ent.type === "DATUM_SYSTEM") {
      const args = parseArgs(ent.args);
      const dRefs = extractEntityReferences(args[1]);
      const primary = dRefs[0] ? datums.get(dRefs[0])?.name || dRefs[0] : "A";
      const secondary = dRefs[1] ? datums.get(dRefs[1])?.name || dRefs[1] : undefined;
      const tertiary = dRefs[2] ? datums.get(dRefs[2])?.name || dRefs[2] : undefined;

      datumSystems.push({
        id,
        name: args[0]?.replace(/'/g, "") || undefined,
        primaryDatum: primary,
        secondaryDatum: secondary,
        tertiaryDatum: tertiary,
      });
    }
  }

  // 3. Geometric Tolerances
  const tolTypeMap: Record<string, StepToleranceType> = {
    FLATNESS_TOLERANCE: "flatness",
    ROUNDNESS_TOLERANCE: "roundness",
    CIRCULARITY_TOLERANCE: "roundness",
    CYLINDRICITY_TOLERANCE: "cylindricity",
    PERPENDICULARITY_TOLERANCE: "perpendicularity",
    PARALLELISM_TOLERANCE: "parallelism",
    POSITION_TOLERANCE: "position",
    SURFACE_PROFILE_TOLERANCE: "surface_profile",
    PROFILE_OF_SURFACE_TOLERANCE: "surface_profile",
    CONCENTRICITY_TOLERANCE: "concentricity",
    COAXIALITY_TOLERANCE: "concentricity",
    RUNOUT_TOLERANCE: "runout",
    TOTAL_RUNOUT_TOLERANCE: "runout",
  };

  for (const [id, ent] of entities.entries()) {
    const matchedType = tolTypeMap[ent.type];
    if (matchedType || ent.type === "GEOMETRIC_TOLERANCE") {
      const args = parseArgs(ent.args);
      // Args typically: (name, description, #magnitude_measure, #shape_aspect_or_datum_system)
      const tolName = args[0]?.replace(/'/g, "") || ent.type;
      let mag = 0.05; // default fallback

      // Resolve magnitude measure
      const magRef = args[2] ?? "";
      if (magRef.startsWith("#")) {
        const magEnt = resolveEntity(magRef);
        if (magEnt) {
          const num = magEnt.args.match(/([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/);
          if (num && !isNaN(parseFloat(num[1]!))) mag = parseFloat(num[1]!);
        }
      } else {
        const num = parseFloat(magRef);
        if (!isNaN(num)) mag = num;
      }

      // Collect datum references
      const datumRefs: string[] = [];
      for (const arg of args) {
        if (arg.startsWith("#") && datums.has(arg)) {
          datumRefs.push(datums.get(arg)!.name);
        }
      }

      tolerances.push({
        id,
        name: tolName,
        type: matchedType || "position",
        magnitude: mag,
        datumReferences: datumRefs,
        appliedShapeAspect: args[3] ?? undefined,
      });
    }
  }

  return { parts, edges, joints, massProperties, tolerances, datums, datumSystems };
}

/**
 * Async variant of {@link extractStepAssembly} that tessellates B-Rep geometry via OpenCascade
 * (`occt-import-js`) first so closed-mesh volume, center of mass, and inertia tensors are exact.
 */
export async function extractStepAssemblyWithMass(
  text: string,
  options?: StepTessellationOptions & { serverDistBase?: string | null },
): Promise<StepAssemblyModel> {
  const solidMesh = await tessellateStepWithOcct(text, options);
  return extractStepAssembly(text, solidMesh.triangleCount > 0 ? solidMesh : undefined);
}
