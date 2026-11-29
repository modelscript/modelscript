// SPDX-License-Identifier: AGPL-3.0-or-later

export interface StepEntity {
  id: string;
  type: string;
  args: string;
  startOffset: number;
  endOffset: number;
}

export interface StepAnchorItem {
  anchorUri: string;
  value: string;
  entityRefs: string[];
  startOffset: number;
  endOffset: number;
}

export interface StepExternalReference {
  id: string;
  uri: string;
  startOffset: number;
  endOffset: number;
}

export interface StepSignatureBlock {
  content: string;
  startOffset: number;
  endOffset: number;
}

export interface StepBinaryLiteral {
  raw: string;
  value: string;
  isValidHex: boolean;
  startOffset: number;
  endOffset: number;
}

export interface StepEd3Sections {
  anchors: StepAnchorItem[];
  references: StepExternalReference[];
  signatures: StepSignatureBlock[];
  binaryLiterals: StepBinaryLiteral[];
}

export function isValidStepBinaryLiteral(raw: string): boolean {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return false;
  const inner = raw.slice(1, -1);
  return /^[0-9A-Fa-f]*$/.test(inner);
}

function findStepSectionBounds(
  text: string,
  sectionKeyword: string,
): Array<{ bodyStart: number; bodyEnd: number; headerStart: number; closed: boolean }> {
  const results: Array<{ bodyStart: number; bodyEnd: number; headerStart: number; closed: boolean }> = [];
  const kwRe = new RegExp(`(?:^|[\\s;])${sectionKeyword}(?:\\s*;|\\s+)`, "gi");
  const endRe = /\bENDSEC\s*;/gi;
  let m: RegExpExecArray | null;
  while ((m = kwRe.exec(text)) !== null) {
    const kwIdx = text.toUpperCase().indexOf(sectionKeyword.toUpperCase(), m.index);
    if (kwIdx === -1) continue;
    const bodyStart = m.index + m[0].length;
    endRe.lastIndex = bodyStart;
    const endMatch = endRe.exec(text);
    if (endMatch) {
      results.push({
        headerStart: kwIdx,
        bodyStart,
        bodyEnd: endMatch.index,
        closed: true,
      });
    } else {
      results.push({
        headerStart: kwIdx,
        bodyStart,
        bodyEnd: text.length,
        closed: false,
      });
    }
  }
  return results;
}

/**
 * Scans ISO 10303-21 Edition 3 `ANCHOR;`, `REFERENCE;`, `SIGNATURE;` sections
 * and `"..."` binary hex literals.
 */
export function scanStepEd3Sections(text: string): StepEd3Sections {
  const anchors: StepAnchorItem[] = [];
  const references: StepExternalReference[] = [];
  const signatures: StepSignatureBlock[] = [];
  const binaryLiterals: StepBinaryLiteral[] = [];

  for (const sec of findStepSectionBounds(text, "ANCHOR")) {
    if (!sec.closed) continue;
    const body = text.slice(sec.bodyStart, sec.bodyEnd);
    const anchorRe = /<([^>\r\n]*)>\s*=\s*([^;]+);/g;
    let am: RegExpExecArray | null;
    while ((am = anchorRe.exec(body)) !== null) {
      const val = am[2]!.trim();
      const entityRefs: string[] = [];
      const refMatches = val.match(/#[0-9]+/g);
      if (refMatches) {
        // Filter out # inside '...' or <...>
        let inStr = false;
        let inUri = false;
        for (let k = 0; k < val.length; k++) {
          const ch = val[k]!;
          if (ch === "'" && !inUri) {
            if (inStr && val[k + 1] === "'") {
              k++;
              continue;
            }
            inStr = !inStr;
            continue;
          }
          if (!inStr && ch === "<") {
            inUri = true;
            continue;
          }
          if (!inStr && ch === ">") {
            inUri = false;
            continue;
          }
          if (!inStr && !inUri && ch === "#") {
            let end = k + 1;
            while (end < val.length && val[end]! >= "0" && val[end]! <= "9") end++;
            if (end > k + 1) entityRefs.push(val.slice(k, end));
            k = end - 1;
          }
        }
      }
      anchors.push({
        anchorUri: am[1]!,
        value: val,
        entityRefs,
        startOffset: sec.bodyStart + am.index,
        endOffset: sec.bodyStart + am.index + am[0].length,
      });
    }
  }

  for (const sec of findStepSectionBounds(text, "REFERENCE")) {
    if (!sec.closed) continue;
    const body = text.slice(sec.bodyStart, sec.bodyEnd);
    const refRe = /([#@][0-9]+)\s*=\s*<([^>\r\n]*)>\s*;/g;
    let rm: RegExpExecArray | null;
    while ((rm = refRe.exec(body)) !== null) {
      references.push({
        id: rm[1]!,
        uri: rm[2]!,
        startOffset: sec.bodyStart + rm.index,
        endOffset: sec.bodyStart + rm.index + rm[0].length,
      });
    }
  }

  for (const sec of findStepSectionBounds(text, "SIGNATURE")) {
    if (!sec.closed) continue;
    signatures.push({
      content: text.slice(sec.bodyStart, sec.bodyEnd).trim(),
      startOffset: sec.bodyStart,
      endOffset: sec.bodyEnd,
    });
  }

  // Scan "..." binary literals outside '...' strings, /* ... */ comments, and <...> URIs
  let inSingle = false;
  let inUri = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (!inSingle && !inUri && ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (!inUri && ch === "'") {
      if (inSingle && text[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === "<") {
      inUri = true;
      continue;
    }
    if (!inSingle && ch === ">") {
      inUri = false;
      continue;
    }
    if (!inSingle && !inUri && ch === '"') {
      const start = i;
      i++;
      while (i < text.length && text[i] !== '"' && text[i] !== "\n" && text[i] !== "\r") {
        i++;
      }
      const closed = i < text.length && text[i] === '"';
      const end = closed ? i + 1 : i;
      const raw = text.slice(start, end);
      const inner = closed ? raw.slice(1, -1) : raw.slice(1);
      binaryLiterals.push({
        raw,
        value: inner,
        isValidHex: closed && /^[0-9A-Fa-f]*$/.test(inner),
        startOffset: start,
        endOffset: end,
      });
    }
  }

  return { anchors, references, signatures, binaryLiterals };
}

/**
 * High-performance, zero-regex scanner that parses all `#ID = TYPE(ARGS);` entities
 * from STEP ISO 10303-21 clear text, correctly respecting comments, quoted strings, and nested parentheses.
 */
export function scanStepEntities(text: string): StepEntity[] {
  const entities: StepEntity[] = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    // Skip whitespace
    while (i < len && text.charCodeAt(i) <= 32) i++;
    if (i >= len) break;

    // Skip comments /* ... */
    if (text.charCodeAt(i) === 47 /* / */ && text.charCodeAt(i + 1) === 42 /* * */) {
      i += 2;
      while (i < len && !(text.charCodeAt(i) === 42 /* * */ && text.charCodeAt(i + 1) === 47 /* / */)) i++;
      i += 2;
      continue;
    }

    // Look for `#`
    if (text.charCodeAt(i) === 35 /* # */) {
      const startOffset = i;
      i++;
      const numStart = i;
      while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
      if (i === numStart) continue; // Not a valid entity ID

      const id = `#${text.slice(numStart, i)}`;

      // Skip whitespace to '='
      while (
        i < len &&
        (text.charCodeAt(i) === 32 ||
          text.charCodeAt(i) === 9 ||
          text.charCodeAt(i) === 13 ||
          text.charCodeAt(i) === 10)
      )
        i++;
      if (i >= len || text.charCodeAt(i) !== 61 /* = */) continue;
      i++; // skip '='

      while (i < len && text.charCodeAt(i) <= 32) i++;
      if (i >= len) break;

      // Check for '(' in complex entity, or keyword
      let type = "";
      if (text.charCodeAt(i) === 40 /* ( */) {
        type = "COMPLEX_ENTITY";
      } else {
        const typeStart = i;
        while (
          i < len &&
          ((text.charCodeAt(i) >= 65 && text.charCodeAt(i) <= 90) ||
            (text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) ||
            text.charCodeAt(i) === 95)
        ) {
          i++;
        }
        type = text.slice(typeStart, i);
      }

      // Skip to '('
      while (i < len && text.charCodeAt(i) <= 32) i++;
      if (i >= len || text.charCodeAt(i) !== 40 /* ( */) continue;
      i++; // skip '('

      const argsStart = i;
      let depth = 1;
      let inString = false;
      while (i < len && depth > 0) {
        const ch = text.charCodeAt(i);
        if (ch === 39 /* ' */) {
          if (inString && text.charCodeAt(i + 1) === 39) {
            i += 2;
            continue;
          }
          inString = !inString;
        } else if (!inString) {
          if (ch === 40 /* ( */) depth++;
          else if (ch === 41 /* ) */) {
            depth--;
            if (depth === 0) break;
          } else if (ch === 59 /* ; */) break;
        }
        i++;
      }

      const args = text.slice(argsStart, i);
      if (i < len && text.charCodeAt(i) === 41 /* ) */) i++;

      // Skip to ';'
      while (i < len && text.charCodeAt(i) <= 32) i++;
      if (i < len && text.charCodeAt(i) === 59 /* ; */) i++;
      const endOffset = i;

      entities.push({
        id,
        type,
        args,
        startOffset,
        endOffset,
      });
      continue;
    }

    i++;
  }

  return entities;
}

/**
 * Scans raw STEP ISO 10303-21 text to extract all `#N = ENTITY(...)` instance definitions
 * and `#N` entity reference occurrences (skipping comments and single-quoted strings).
 */
export function parseStepReferences(text: string) {
  const definitions = new Map<string, { startOffset: number; endOffset: number; text: string; type: string }>();
  const references: { id: string; startOffset: number; endOffset: number }[] = [];

  // Pass 1: index all `#id = KEYWORD(...)` or complex `#id = (...)` definitions using zero-regex scanner
  // plus ISO 10303-21 Ed. 3 `REFERENCE;` `#id = <uri>;` external definitions
  const entityList = scanStepEntities(text);
  for (const ent of entityList) {
    definitions.set(ent.id, {
      startOffset: ent.startOffset,
      endOffset: ent.endOffset,
      text: text.slice(ent.startOffset, ent.endOffset),
      type: ent.type,
    });
  }
  const ed3 = scanStepEd3Sections(text);
  for (const extRef of ed3.references) {
    if (extRef.id.startsWith("#") && !definitions.has(extRef.id)) {
      definitions.set(extRef.id, {
        startOffset: extRef.startOffset,
        endOffset: extRef.endOffset,
        text: text.slice(extRef.startOffset, extRef.endOffset),
        type: "EXTERNAL_REFERENCE",
      });
    }
  }

  // Pass 2: scan for `#id` references outside `/* ... */` comments, `'...'` strings, `"..."` binary literals, and `<...>` URIs
  let inString = false;
  let inBinary = false;
  let inUri = false;
  for (let i = 0; i < text.length; i++) {
    if (!inString && !inBinary && !inUri && text[i] === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i++;
      continue;
    }
    if (!inBinary && !inUri && text[i] === "'") {
      if (inString && text[i + 1] === "'") {
        i++;
        continue;
      }
      inString = !inString;
      continue;
    }
    if (!inString && !inUri && text[i] === '"') {
      inBinary = !inBinary;
      continue;
    }
    if (!inString && !inBinary && text[i] === "<") {
      inUri = true;
      continue;
    }
    if (!inString && !inBinary && text[i] === ">") {
      inUri = false;
      continue;
    }
    if (!inString && !inBinary && !inUri && text[i] === "#") {
      const start = i;
      i++;
      let idStr = "#";
      while (i < text.length && text[i]! >= "0" && text[i]! <= "9") {
        idStr += text[i];
        i++;
      }
      if (idStr.length > 1) {
        let j = i;
        while (j < text.length && (text[j] === " " || text[j] === "\t")) {
          j++;
        }
        // Only record as a reference if not followed by `=` (which marks a definition LHS)
        if (text[j] !== "=") {
          references.push({
            id: idStr,
            startOffset: start,
            endOffset: i,
          });
        }
      }
      i--;
    }
  }

  return { definitions, references };
}

/**
 * EXPRESS schema catalog for common STEP AP203 / AP214 / AP242 geometric, topological,
 * product structure, and representation entities used for hover documentation and completion.
 */
export const STEP_SCHEMA: Record<
  string,
  { description: string; minParameters?: number; parameters: { name: string; type: string }[] }
> = {
  CARTESIAN_POINT: {
    description: "A point defined by its coordinates in a rectangular Cartesian coordinate system.",
    parameters: [
      { name: "name", type: "string" },
      { name: "coordinates", type: "number[]" },
    ],
  },
  DIRECTION: {
    description: "A direction in 2D or 3D space.",
    parameters: [
      { name: "name", type: "string" },
      { name: "direction_ratios", type: "number[]" },
    ],
  },
  VECTOR: {
    description: "A vector defined by a direction and a magnitude.",
    parameters: [
      { name: "name", type: "string" },
      { name: "orientation", type: "DIRECTION" },
      { name: "magnitude", type: "number" },
    ],
  },
  AXIS2_PLACEMENT_3D: {
    description: "A 3D placement defined by a location and two directions (axis and ref_direction).",
    parameters: [
      { name: "name", type: "string" },
      { name: "location", type: "CARTESIAN_POINT" },
      { name: "axis", type: "DIRECTION" },
      { name: "ref_direction", type: "DIRECTION" },
    ],
  },
  PRODUCT: {
    description: "A product is the identification of a part or an assembly.",
    parameters: [
      { name: "id", type: "string" },
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "frame_of_reference", type: "MECHANICAL_CONTEXT" },
    ],
  },
  PRODUCT_DEFINITION: {
    description: "A product definition.",
    parameters: [
      { name: "id", type: "string" },
      { name: "description", type: "string" },
      { name: "formation", type: "PRODUCT_DEFINITION_FORMATION" },
      { name: "frame_of_reference", type: "PRODUCT_DEFINITION_CONTEXT" },
    ],
  },
  NEXT_ASSEMBLY_USAGE_OCCURRENCE: {
    description: "Defines a parent-child relationship in an assembly.",
    parameters: [
      { name: "id", type: "string" },
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "relating_product_definition", type: "PRODUCT_DEFINITION" },
      { name: "related_product_definition", type: "PRODUCT_DEFINITION" },
      { name: "reference_designator", type: "string" },
    ],
  },
  ITEM_DEFINED_TRANSFORMATION: {
    description: "A transformation between two geometric contexts.",
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "transform_item_1", type: "AXIS2_PLACEMENT_3D" },
      { name: "transform_item_2", type: "AXIS2_PLACEMENT_3D" },
    ],
  },
  MANIFOLD_SOLID_BREP: {
    description: "A solid model represented by its bounding surfaces.",
    parameters: [
      { name: "name", type: "string" },
      { name: "outer", type: "CLOSED_SHELL" },
    ],
  },
  LINE: {
    description: "A line defined by a point and a direction.",
    parameters: [
      { name: "name", type: "string" },
      { name: "pnt", type: "CARTESIAN_POINT" },
      { name: "dir", type: "VECTOR" },
    ],
  },
  CIRCLE: {
    description: "A circle defined by a placement and a radius.",
    parameters: [
      { name: "name", type: "string" },
      { name: "position", type: "AXIS2_PLACEMENT_3D" },
      { name: "radius", type: "number" },
    ],
  },
  VERTEX_POINT: {
    description: "A vertex defined by a point in space.",
    parameters: [
      { name: "name", type: "string" },
      { name: "vertex_geometry", type: "CARTESIAN_POINT" },
    ],
  },
  EDGE_CURVE: {
    description: "An edge defined by a curve and bounded by two vertices.",
    parameters: [
      { name: "name", type: "string" },
      { name: "edge_start", type: "VERTEX_POINT" },
      { name: "edge_end", type: "VERTEX_POINT" },
      { name: "edge_geometry", type: "CURVE" },
      { name: "same_sense", type: "boolean" },
    ],
  },
  ORIENTED_EDGE: {
    description:
      "An edge used in a loop with a specified orientation. Inherits edge_start/edge_end from EDGE (use * for derived).",
    parameters: [
      { name: "name", type: "string" },
      { name: "edge_start", type: "VERTEX_POINT | *" },
      { name: "edge_end", type: "VERTEX_POINT | *" },
      { name: "edge_element", type: "EDGE_CURVE" },
      { name: "orientation", type: "boolean" },
    ],
  },
  EDGE_LOOP: {
    description: "A loop defined by a list of oriented edges.",
    parameters: [
      { name: "name", type: "string" },
      { name: "edge_list", type: "ORIENTED_EDGE[]" },
    ],
  },
  POLY_LOOP: {
    description: "A loop defined by a closed polygon of Cartesian points.",
    parameters: [
      { name: "name", type: "string" },
      { name: "polygon", type: "CARTESIAN_POINT[]" },
    ],
  },
  FACE_BOUND: {
    description: "A boundary of a face, defined by a loop and an orientation.",
    parameters: [
      { name: "name", type: "string" },
      { name: "bound", type: "EDGE_LOOP" },
      { name: "orientation", type: "boolean" },
    ],
  },
  FACE_OUTER_BOUND: {
    description: "The outer boundary of a face.",
    parameters: [
      { name: "name", type: "string" },
      { name: "bound", type: "EDGE_LOOP" },
      { name: "orientation", type: "boolean" },
    ],
  },
  ADVANCED_FACE: {
    description: "A face with explicit geometry and bounds.",
    parameters: [
      { name: "name", type: "string" },
      { name: "bounds", type: "FACE_BOUND[]" },
      { name: "face_geometry", type: "SURFACE" },
      { name: "same_sense", type: "boolean" },
    ],
  },
  CLOSED_SHELL: {
    description: "A closed set of faces forming a watertight shell.",
    parameters: [
      { name: "name", type: "string" },
      { name: "cfs_faces", type: "ADVANCED_FACE[]" },
    ],
  },
  PLANE: {
    description: "An infinite plane defined by a placement.",
    parameters: [
      { name: "name", type: "string" },
      { name: "position", type: "AXIS2_PLACEMENT_3D" },
    ],
  },
  CYLINDRICAL_SURFACE: {
    description: "A cylindrical surface defined by a placement and a radius.",
    parameters: [
      { name: "name", type: "string" },
      { name: "position", type: "AXIS2_PLACEMENT_3D" },
      { name: "radius", type: "number" },
    ],
  },
  CONICAL_SURFACE: {
    description: "A conical surface defined by a placement, radius and semi-angle.",
    parameters: [
      { name: "name", type: "string" },
      { name: "position", type: "AXIS2_PLACEMENT_3D" },
      { name: "radius", type: "number" },
      { name: "semi_angle", type: "number" },
    ],
  },
  SPHERICAL_SURFACE: {
    description: "A spherical surface defined by a placement and a radius.",
    parameters: [
      { name: "name", type: "string" },
      { name: "position", type: "AXIS2_PLACEMENT_3D" },
      { name: "radius", type: "number" },
    ],
  },
  TOROIDAL_SURFACE: {
    description: "A toroidal surface defined by a placement and two radii.",
    parameters: [
      { name: "name", type: "string" },
      { name: "position", type: "AXIS2_PLACEMENT_3D" },
      { name: "major_radius", type: "number" },
      { name: "minor_radius", type: "number" },
    ],
  },
  B_SPLINE_CURVE_WITH_KNOTS: {
    description: "A B-spline curve defined by control points and knots.",
    parameters: [
      { name: "name", type: "string" },
      { name: "degree", type: "integer" },
      { name: "control_points_list", type: "CARTESIAN_POINT[]" },
      { name: "curve_form", type: "enum" },
      { name: "closed_curve", type: "boolean" },
      { name: "self_intersect", type: "boolean" },
      { name: "knot_multiplicities", type: "integer[]" },
      { name: "knots", type: "number[]" },
      { name: "knot_spec", type: "enum" },
    ],
  },
  SHAPE_REPRESENTATION: {
    description: "A representation of a shape as a collection of items.",
    parameters: [
      { name: "name", type: "string" },
      { name: "items", type: "REPRESENTATION_ITEM[]" },
      { name: "context_of_items", type: "REPRESENTATION_CONTEXT" },
    ],
  },
  ADVANCED_BREP_SHAPE_REPRESENTATION: {
    description: "An advanced B-rep shape representation.",
    parameters: [
      { name: "name", type: "string" },
      { name: "items", type: "REPRESENTATION_ITEM[]" },
      { name: "context_of_items", type: "REPRESENTATION_CONTEXT" },
    ],
  },
  SHAPE_DEFINITION_REPRESENTATION: {
    description: "Links a product definition shape to its representation.",
    parameters: [
      { name: "definition", type: "PRODUCT_DEFINITION_SHAPE" },
      { name: "used_representation", type: "SHAPE_REPRESENTATION" },
    ],
  },
  PRODUCT_DEFINITION_SHAPE: {
    description: "The shape of a product definition.",
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "definition", type: "PRODUCT_DEFINITION" },
    ],
  },
  PRODUCT_DEFINITION_FORMATION: {
    description: "A particular version of a product.",
    parameters: [
      { name: "id", type: "string" },
      { name: "description", type: "string" },
      { name: "of_product", type: "PRODUCT" },
    ],
  },
  APPLICATION_CONTEXT: {
    description: "The context in which product data is used.",
    parameters: [{ name: "application", type: "string" }],
  },
  APPLICATION_PROTOCOL_DEFINITION: {
    description: "Identifies an application protocol and its version.",
    parameters: [
      { name: "status", type: "string" },
      { name: "application_interpreted_model_schema_name", type: "string" },
      { name: "application_protocol_year", type: "integer" },
      { name: "application", type: "APPLICATION_CONTEXT" },
    ],
  },
  PRODUCT_CONTEXT: {
    description: "The context for a product.",
    parameters: [
      { name: "name", type: "string" },
      { name: "frame_of_reference", type: "APPLICATION_CONTEXT" },
      { name: "discipline_type", type: "string" },
    ],
  },
  DESIGN_CONTEXT: {
    description: "Identifies the design stage of a product definition.",
    parameters: [
      { name: "name", type: "string" },
      { name: "frame_of_reference", type: "APPLICATION_CONTEXT" },
      { name: "life_cycle_stage", type: "string" },
    ],
  },
  PRODUCT_DEFINITION_CONTEXT: {
    description: "The context for a product definition.",
    parameters: [
      { name: "name", type: "string" },
      { name: "frame_of_reference", type: "APPLICATION_CONTEXT" },
      { name: "life_cycle_stage", type: "string" },
    ],
  },
  PRODUCT_RELATED_PRODUCT_CATEGORY: {
    description: "A category applied to a set of products.",
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "products", type: "PRODUCT[]" },
    ],
  },
  SHAPE_REPRESENTATION_RELATIONSHIP: {
    description: "A relationship between two shape representations.",
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "rep_1", type: "SHAPE_REPRESENTATION" },
      { name: "rep_2", type: "SHAPE_REPRESENTATION" },
    ],
  },
  UNCERTAINTY_MEASURE_WITH_UNIT: {
    description: "An uncertainty measure with an associated unit.",
    parameters: [
      { name: "value_component", type: "any" },
      { name: "unit_component", type: "any" },
      { name: "name", type: "string" },
      { name: "description", type: "string" },
    ],
  },
  LENGTH_MEASURE_WITH_UNIT: {
    description: "A length measure paired with an associated unit.",
    parameters: [
      { name: "value_component", type: "any" },
      { name: "unit_component", type: "any" },
    ],
  },
  MASS_MEASURE_WITH_UNIT: {
    description: "A mass measure paired with an associated unit.",
    parameters: [
      { name: "value_component", type: "any" },
      { name: "unit_component", type: "any" },
    ],
  },
  PLANE_ANGLE_MEASURE_WITH_UNIT: {
    description: "A plane angle measure paired with an associated unit.",
    parameters: [
      { name: "value_component", type: "any" },
      { name: "unit_component", type: "any" },
    ],
  },
  REPRESENTATION: {
    description: "A named collection of representation items in a geometric or measurement context.",
    parameters: [
      { name: "name", type: "string" },
      { name: "items", type: "REPRESENTATION_ITEM[]" },
      { name: "context_of_items", type: "REPRESENTATION_CONTEXT" },
    ],
  },
  DEFINITIONAL_REPRESENTATION: {
    description: "A representation that defines a geometric element within its local parameterization context.",
    parameters: [
      { name: "name", type: "string" },
      { name: "items", type: "REPRESENTATION_ITEM[]" },
      { name: "context_of_items", type: "REPRESENTATION_CONTEXT" },
    ],
  },
  SHAPE_ASPECT: {
    description: "An identifiable element of a product shape used for datums and geometric tolerances.",
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "of_shape", type: "PRODUCT_DEFINITION_SHAPE" },
      { name: "product_definitional", type: "boolean" },
    ],
  },
  PROPERTY_DEFINITION: {
    description: "Associates a named property or engineering attribute with a product definition or shape aspect.",
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "definition", type: "any" },
    ],
  },
  INERTIA_MATRIX: {
    description: "Symmetric 3x3 inertia tensor components (Ixx, Iyy, Izz, Ixy, Ixz, Iyz).",
    parameters: [
      { name: "name", type: "string" },
      { name: "components", type: "number[]" },
    ],
  },
  DATUM: {
    description: "An AP242 semantic GD&T datum reference derived from a datum feature or shape aspect.",
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "of_shape", type: "any" },
      { name: "identification", type: "string" },
    ],
  },
  DATUM_FEATURE: {
    description: "A physical shape feature designated as an AP242 GD&T datum.",
    minParameters: 2,
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "of_shape", type: "any" },
      { name: "product_definitional", type: "boolean" },
    ],
  },
  DATUM_TARGET: {
    description: "A point, line, or limited area on a part used to establish a datum.",
    parameters: [
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "of_shape", type: "any" },
      { name: "product_definitional", type: "boolean" },
    ],
  },
  DATUM_SYSTEM: {
    description: "Ordered Datum Reference Frame (DRF) combining primary, secondary, and tertiary datums.",
    parameters: [
      { name: "name", type: "string" },
      { name: "constituents", type: "DATUM[]" },
    ],
  },
  ...Object.fromEntries(
    [
      ["GEOMETRIC_TOLERANCE", "Base ISO 10303-242 geometric tolerance entity."],
      ["FLATNESS_TOLERANCE", "AP242 flatness tolerance controlling surface planar deviation."],
      ["STRAIGHTNESS_TOLERANCE", "AP242 straightness tolerance controlling line or axis deviation."],
      ["ROUNDNESS_TOLERANCE", "AP242 circularity (roundness) tolerance controlling cross-sectional form."],
      ["CIRCULARITY_TOLERANCE", "AP242 circularity tolerance controlling cross-sectional form."],
      ["CYLINDRICITY_TOLERANCE", "AP242 cylindricity tolerance controlling radial, circular, and straightness form."],
      ["PERPENDICULARITY_TOLERANCE", "AP242 perpendicularity orientation tolerance relative to datum(s)."],
      ["PARALLELISM_TOLERANCE", "AP242 parallelism orientation tolerance relative to datum(s)."],
      ["ANGULARITY_TOLERANCE", "AP242 angularity orientation tolerance relative to datum(s)."],
      ["POSITION_TOLERANCE", "AP242 true position tolerance zone relative to datum reference frame."],
      ["SURFACE_PROFILE_TOLERANCE", "AP242 profile of a surface tolerance envelope."],
      ["PROFILE_OF_SURFACE_TOLERANCE", "AP242 profile of a surface tolerance envelope."],
      ["LINE_PROFILE_TOLERANCE", "AP242 profile of a line tolerance envelope."],
      ["CONCENTRICITY_TOLERANCE", "AP242 concentricity / coaxiality tolerance relative to datum axis."],
      ["COAXIALITY_TOLERANCE", "AP242 coaxiality tolerance relative to datum axis."],
      ["SYMMETRY_TOLERANCE", "AP242 symmetry location tolerance relative to datum plane."],
      ["RUNOUT_TOLERANCE", "AP242 circular runout tolerance relative to datum axis."],
      ["TOTAL_RUNOUT_TOLERANCE", "AP242 total runout composite tolerance envelope relative to datum axis."],
    ].map(([entityName, description]) => [
      entityName,
      {
        description,
        minParameters: 4,
        parameters: [
          { name: "name", type: "string" },
          { name: "description", type: "string" },
          { name: "magnitude", type: "LENGTH_MEASURE_WITH_UNIT" },
          { name: "toleranced_shape_aspect", type: "SHAPE_ASPECT" },
          { name: "datum_system", type: "DATUM_SYSTEM" },
        ],
      },
    ]),
  ),
};
