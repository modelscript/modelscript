// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintStepContent, type StepDiagnosticTag, type StepRelatedLocation } from "./lints/step-linter.js";
import { parseStepReferences, scanStepEntities, STEP_SCHEMA } from "./schema.js";
import { splitStepArgs } from "./step-utils.js";

function isWsCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isUpperAsciiOrDigitOrUnderscore(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95;
}

function skipWs(text: string, start: number): number {
  let i = start;
  while (i < text.length && isWsCode(text.charCodeAt(i))) i++;
  return i;
}

function offsetToPos(text: string, offset: number): { line: number; character: number } {
  let line = 0;
  let lastNl = -1;
  const clamped = Math.max(0, Math.min(text.length, offset));
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, character: clamped - lastNl - 1 };
}

function isStepEntityIdToken(token: string): boolean {
  if (token.length < 2 || token[0] !== "#") return false;
  for (let i = 1; i < token.length; i++) {
    if (!isDigitCode(token.charCodeAt(i))) return false;
  }
  return true;
}

function isUpperStepTypeToken(token: string): boolean {
  if (token.length < 2) return false;
  const c0 = token.charCodeAt(0);
  if (c0 < 65 || c0 > 90) return false;
  for (let i = 1; i < token.length; i++) {
    if (!isUpperAsciiOrDigitOrUnderscore(token.charCodeAt(i))) return false;
  }
  return true;
}

// ── STEP Hover ───────────────────────────────────────────────────────────────

export function getStepHover(offset: number, text: string, _uri?: string) {
  let start = offset;
  while (start > 0 && (isUpperAsciiOrDigitOrUnderscore(text.charCodeAt(start - 1)) || text[start - 1] === "#")) {
    start--;
  }
  let end = offset;
  while (end < text.length && isUpperAsciiOrDigitOrUnderscore(text.charCodeAt(end))) {
    end++;
  }

  const token = text.slice(start, end);

  if (isStepEntityIdToken(token)) {
    const entity = scanStepEntities(text).find((e) => e.id === token);
    if (entity) {
      return {
        contents: {
          kind: "markdown" as const,
          value: ["```step", text.slice(entity.startOffset, entity.endOffset).trim(), "```"].join("\n"),
        },
        range: {
          start: offsetToPos(text, start),
          end: offsetToPos(text, end),
        },
      };
    }
    return null;
  }

  if (isUpperStepTypeToken(token)) {
    const schema = STEP_SCHEMA[token];
    if (schema) {
      return {
        contents: {
          kind: "markdown" as const,
          value: [
            `**${token}**`,
            "",
            schema.description,
            "",
            "**Parameters:**",
            ...schema.parameters.map((p, i: number) => `${i + 1}. \`${p.name}\` — \`${p.type}\``),
          ].join("\n"),
        },
        range: {
          start: offsetToPos(text, start),
          end: offsetToPos(text, end),
        },
      };
    }
  }

  return null;
}

// ── STEP Signature Help ──────────────────────────────────────────────────────

function findEnclosingStepCall(textBefore: string): { entityName: string; argsStr: string } | undefined {
  let depth = 0;
  let inStr = false;
  for (let i = textBefore.length - 1; i >= 0; i--) {
    const ch = textBefore[i]!;
    if (ch === "'") {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === ")") {
      depth++;
    } else if (ch === "(") {
      if (depth > 0) {
        depth--;
        continue;
      }
      let nameEnd = i;
      while (nameEnd > 0 && isWsCode(textBefore.charCodeAt(nameEnd - 1))) nameEnd--;
      let nameStart = nameEnd;
      while (nameStart > 0 && isUpperAsciiOrDigitOrUnderscore(textBefore.charCodeAt(nameStart - 1))) nameStart--;
      if (nameStart < nameEnd) {
        const c0 = textBefore.charCodeAt(nameStart);
        if (c0 >= 65 && c0 <= 90) {
          return {
            entityName: textBefore.slice(nameStart, nameEnd),
            argsStr: textBefore.slice(i + 1),
          };
        }
      }
      return undefined;
    }
  }
  return undefined;
}

export function getStepSignatureHelp(
  document: { getText: () => string; offsetAt: (pos: { line: number; character: number }) => number },
  position: { line: number; character: number },
) {
  const text = document.getText();
  const offset = document.offsetAt(position);
  const searchStart = Math.max(0, offset - 2000);
  const textBefore = text.slice(searchStart, offset);
  const call = findEnclosingStepCall(textBefore);
  if (!call) return null;

  const { entityName, argsStr } = call;
  const schema = STEP_SCHEMA[entityName];
  if (!schema) return null;

  let activeParameter = 0;
  let depth = 0;
  let inStr = false;
  for (const ch of argsStr) {
    if (ch === "'") inStr = !inStr;
    else if (!inStr && ch === "(") depth++;
    else if (!inStr && ch === ")") depth--;
    else if (!inStr && depth === 0 && ch === ",") activeParameter++;
  }

  return {
    signatures: [
      {
        label: `${entityName}(${schema.parameters.map((p) => p.name).join(", ")})`,
        documentation: schema.description,
        parameters: schema.parameters.map((p) => ({
          label: p.name,
          documentation: `Type: ${p.type}`,
        })),
      },
    ],
    activeSignature: 0,
    activeParameter,
  };
}

// ── STEP Formatting ──────────────────────────────────────────────────────────

function formatStepArgsCompact(args: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < args.length) {
    const ch = args[i]!;
    if (ch === "'") {
      out += ch;
      if (inString && args[i + 1] === "'") {
        out += args[i + 1]!;
        i += 2;
        continue;
      }
      inString = !inString;
      i++;
      continue;
    }
    if (inString) {
      out += ch;
      i++;
      continue;
    }
    if (ch === "," || ch === "=") {
      while (out.length > 0 && isWsCode(out.charCodeAt(out.length - 1))) {
        out = out.slice(0, -1);
      }
      out += ch;
      i = skipWs(args, i + 1);
      continue;
    }
    if (ch === "(") {
      out += ch;
      i = skipWs(args, i + 1);
      continue;
    }
    if (ch === ")") {
      while (out.length > 0 && isWsCode(out.charCodeAt(out.length - 1))) {
        out = out.slice(0, -1);
      }
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

const STEP_SECTION_PREFIXES = [
  "ISO-10303-21;",
  "END-ISO-10303-21;",
  "HEADER;",
  "ANCHOR;",
  "REFERENCE;",
  "SIGNATURE;",
  "ENDSEC;",
];

function pushStepGapLines(segment: string, out: string[]): void {
  const pushLine = (trimmed: string) => {
    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      return;
    }
    out.push(trimmed);
  };

  for (const rawLine of segment.split("\n")) {
    let rem = rawLine.trim();
    if (!rem) {
      pushLine("");
      continue;
    }
    while (rem.length > 0) {
      let matchedSection = false;
      for (const kw of STEP_SECTION_PREFIXES) {
        if (rem.startsWith(kw)) {
          pushLine(kw);
          rem = rem.slice(kw.length).trimStart();
          matchedSection = true;
          break;
        }
      }
      if (matchedSection) continue;

      if (rem.startsWith("DATA")) {
        let p = skipWs(rem, 4);
        if (rem[p] === "(") {
          let depth = 0;
          let inStr = false;
          while (p < rem.length) {
            const c = rem[p]!;
            if (c === "'") {
              if (inStr && rem[p + 1] === "'") {
                p += 2;
                continue;
              }
              inStr = !inStr;
            } else if (!inStr) {
              if (c === "(") depth++;
              else if (c === ")" && --depth === 0) {
                p++;
                break;
              }
            }
            p++;
          }
          p = skipWs(rem, p);
        }
        if (rem[p] === ";") {
          pushLine(rem.slice(0, p + 1));
          rem = rem.slice(p + 1).trimStart();
          continue;
        }
      }

      let nextCut = rem.length;
      for (const kw of STEP_SECTION_PREFIXES) {
        const idx = rem.indexOf(kw);
        if (idx > 0 && idx < nextCut) nextCut = idx;
      }
      const dataIdx = rem.indexOf("DATA");
      if (dataIdx > 0 && dataIdx < nextCut) {
        const afterData = skipWs(rem, dataIdx + 4);
        if (rem[afterData] === ";" || rem[afterData] === "(") nextCut = dataIdx;
      }
      pushLine(rem.slice(0, nextCut).trim());
      rem = rem.slice(nextCut).trimStart();
    }
  }
}

export function formatStepDocument(document: {
  getText: () => string;
  lineCount: number;
  offsetAt: (pos: { line: number; character: number }) => number;
}) {
  const normalized = document.getText().replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const entities = scanStepEntities(normalized);
  const resultLines: string[] = [];

  let cursor = 0;
  for (const entity of entities) {
    if (entity.startOffset > cursor) {
      pushStepGapLines(normalized.slice(cursor, entity.startOffset), resultLines);
    }
    const typePrefix = entity.type === "COMPLEX_ENTITY" ? "" : entity.type;
    resultLines.push(`${entity.id}=${typePrefix}(${formatStepArgsCompact(entity.args)});`);
    cursor = entity.endOffset;
  }
  if (cursor < normalized.length) {
    pushStepGapLines(normalized.slice(cursor), resultLines);
  }

  while (resultLines.length > 0 && resultLines[0] === "") resultLines.shift();
  while (resultLines.length > 0 && resultLines[resultLines.length - 1] === "") resultLines.pop();

  const result = resultLines.join("\n") + "\n";

  const lastLine = document.lineCount - 1;
  const lastChar = document.getText().length - document.offsetAt({ line: lastLine, character: 0 });

  return [
    {
      range: {
        start: { line: 0, character: 0 },
        end: { line: lastLine, character: lastChar },
      },
      newText: result,
    },
  ];
}

export interface StepCodeLensContext {
  uri?: string | undefined;
  flags?: {
    showCadMetrics?: boolean | undefined;
    showDiagram?: boolean | undefined;
    showFileConversions?: boolean | undefined;
  };
  workspaceManager?: {
    getThreadsForUri?: (uri: string) => Array<{ domain?: string; meta?: { properties?: Record<string, unknown> } }>;
  };
}

function countStepEntities(text: string): number {
  let count = 0;
  let i = 0;
  while (i < text.length) {
    const hashIdx = text.indexOf("#", i);
    if (hashIdx === -1) break;
    let p = hashIdx + 1;
    const digitStart = p;
    while (p < text.length) {
      const code = text.charCodeAt(p);
      if (code < 48 || code > 57) break;
      p++;
    }
    if (p > digitStart) {
      while (p < text.length && (text[p] === " " || text[p] === "\t")) p++;
      if (text[p] === "=") count++;
    }
    i = Math.max(p, hashIdx + 1);
  }
  return count;
}

/**
 * Generates CodeLens actions for ISO-10303-21 STEP CAD documents.
 */
export function getStepCodeLenses(
  text: string,
  uri: string,
  ctx: StepCodeLensContext = {},
): Array<{
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  command?: { title: string; command: string; arguments?: unknown[] };
}> {
  const lenses: Array<{
    range: { start: { line: number; character: number }; end: { line: number; character: number } };
    command?: { title: string; command: string; arguments?: unknown[] };
  }> = [];
  const headerRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const showCadMetrics = ctx.flags?.showCadMetrics ?? false;
  const showDiagram = ctx.flags?.showDiagram ?? false;
  const showFileConversions = ctx.flags?.showFileConversions ?? false;

  if (showCadMetrics) {
    const entityCount = countStepEntities(text);
    const threadEntries = ctx.workspaceManager?.getThreadsForUri?.(uri) ?? [];
    const threadProps = threadEntries[0]?.meta?.properties;
    const nodes = threadProps?.["nodes"];
    const elements = threadProps?.["elements"];
    const stepTitle =
      nodes !== undefined && elements !== undefined
        ? `📐 3D B-Rep Solid Geometry: ${Number(nodes).toLocaleString()} Nodes, ${Number(elements).toLocaleString()} Elements`
        : `📐 3D B-Rep Solid Geometry (${entityCount} STEP Entities)`;
    lenses.push({
      range: headerRange,
      command: {
        title: stepTitle,
        command: "modelscript.openStepViewer",
        arguments: [uri],
      },
    });
  }
  if (showDiagram) {
    lenses.push({
      range: headerRange,
      command: {
        title: "⊞ Open Interactive Diagram",
        command: "modelscript.openDiagram",
        arguments: [uri],
      },
    });
  }
  if (showFileConversions) {
    lenses.push({
      range: headerRange,
      command: {
        title: "🕸️ Discretize CAD to FEA Mesh (.inp)",
        command: "modelscript.generateFeaMesh",
        arguments: [uri],
      },
    });
    lenses.push({
      range: headerRange,
      command: {
        title: "🌪️ Discretize CAD to CFD Mesh (.su2)",
        command: "modelscript.generateCfdMesh",
        arguments: [uri],
      },
    });
  }
  return lenses;
}

export interface StepLspDiagnostic {
  severity: 1 | 2 | 3 | 4;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  code?: string | number | undefined;
  rule?: string | undefined;
  message: string;
  source: string;
  tags?: StepDiagnosticTag[] | undefined;
  relatedInformation?: StepRelatedLocation[] | undefined;
}

const KNOWN_ISO10303_ENTITIES = new Set<string>([
  "APPLICATION_CONTEXT",
  "APPLICATION_PROTOCOL_DEFINITION",
  "PRODUCT_CONTEXT",
  "PRODUCT_DEFINITION_CONTEXT",
  "PRODUCT_RELATED_PRODUCT_CATEGORY",
  "PRODUCT_CATEGORY",
  "DESIGN_CONTEXT",
  "MECHANICAL_CONTEXT",
  "SHAPE_DEFINITION_REPRESENTATION",
  "SHAPE_REPRESENTATION",
  "SHAPE_REPRESENTATION_RELATIONSHIP",
  "SHAPE_ASPECT",
  "SHAPE_ASPECT_RELATIONSHIP",
  "MANIFOLD_SURFACE_SHAPE_REPRESENTATION",
  "GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION",
  "GEOMETRICALLY_BOUNDED_WIREFRAME_SHAPE_REPRESENTATION",
  "REPRESENTATION_CONTEXT",
  "GEOMETRIC_REPRESENTATION_CONTEXT",
  "GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT",
  "GLOBAL_UNIT_ASSIGNED_CONTEXT",
  "UNCERTAINTY_MEASURE_WITH_UNIT",
  "MEASURE_WITH_UNIT",
  "LENGTH_MEASURE_WITH_UNIT",
  "PLANE_ANGLE_MEASURE_WITH_UNIT",
  "CONVERSION_BASED_UNIT",
  "DIMENSIONAL_EXPONENTS",
  "SI_UNIT",
  "LENGTH_UNIT",
  "PLANE_ANGLE_UNIT",
  "SOLID_ANGLE_UNIT",
  "NAMED_UNIT",
  "DERIVED_UNIT",
  "DERIVED_UNIT_ELEMENT",
  "MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION",
  "PRESENTATION_LAYER_ASSIGNMENT",
  "PRESENTATION_STYLE_ASSIGNMENT",
  "SURFACE_STYLE_USAGE",
  "SURFACE_SIDE_STYLE",
  "SURFACE_STYLE_FILL_AREA",
  "SURFACE_STYLE_RENDERING_WITH_PROPERTIES",
  "SURFACE_STYLE_TRANSPARENT",
  "FILL_AREA_STYLE",
  "FILL_AREA_STYLE_COLOUR",
  "COLOUR_RGB",
  "DRAUGHTING_PRE_DEFINED_COLOUR",
  "DRAUGHTING_PRE_DEFINED_CURVE_FONT",
  "CURVE_STYLE",
  "STYLED_ITEM",
  "OVER_RIDING_STYLED_ITEM",
  "CONICAL_SURFACE",
  "SPHERICAL_SURFACE",
  "TOROIDAL_SURFACE",
  "DEGENERATE_TOROIDAL_SURFACE",
  "B_SPLINE_CURVE",
  "B_SPLINE_CURVE_WITH_KNOTS",
  "RATIONAL_B_SPLINE_CURVE",
  "B_SPLINE_SURFACE",
  "B_SPLINE_SURFACE_WITH_KNOTS",
  "RATIONAL_B_SPLINE_SURFACE",
  "BOUNDED_CURVE",
  "BOUNDED_SURFACE",
  "TRIMMED_CURVE",
  "COMPOSITE_CURVE",
  "COMPOSITE_CURVE_SEGMENT",
  "SURFACE_CURVE",
  "SEAM_CURVE",
  "PCURVE",
  "DEFINITIONAL_REPRESENTATION",
  "ELLIPSE",
  "PARABOLA",
  "HYPERBOLA",
  "POLYLINE",
  "OFFSET_CURVE_3D",
  "OFFSET_SURFACE",
  "SWEPT_SURFACE",
  "SURFACE_OF_LINEAR_EXTRUSION",
  "SURFACE_OF_REVOLUTION",
  "OPEN_SHELL",
  "SHELL_BASED_SURFACE_MODEL",
  "BREP_WITH_VOIDS",
  "ORIENTED_CLOSED_SHELL",
  "FACE_BOUND",
  "VERTEX_LOOP",
  "POLY_LOOP",
  "GEOMETRIC_SET",
  "GEOMETRIC_CURVE_SET",
  "TESSELLATED_SOLID",
  "TESSELLATED_SHELL",
  "TRIANGULATED_FACE",
  "COORDINATES_LIST",
  "DATUM",
  "DATUM_FEATURE",
  "DATUM_REFERENCE",
  "DATUM_REFERENCE_COMPARTMENT",
  "DATUM_REFERENCE_ELEMENT",
  "DATUM_SYSTEM",
  "DATUM_TARGET",
  "PLACED_DATUM_TARGET_FEATURE",
  "GEOMETRIC_TOLERANCE",
  "GEOMETRIC_TOLERANCE_WITH_DATUM_REFERENCE",
  "GEOMETRIC_TOLERANCE_WITH_MODIFIERS",
  "FLATNESS_TOLERANCE",
  "STRAIGHTNESS_TOLERANCE",
  "ROUNDNESS_TOLERANCE",
  "CYLINDRICITY_TOLERANCE",
  "PERPENDICULARITY_TOLERANCE",
  "PARALLELISM_TOLERANCE",
  "ANGULARITY_TOLERANCE",
  "POSITION_TOLERANCE",
  "CONCENTRICITY_TOLERANCE",
  "SYMMETRY_TOLERANCE",
  "SURFACE_PROFILE_TOLERANCE",
  "LINE_PROFILE_TOLERANCE",
  "CIRCULAR_RUNOUT_TOLERANCE",
  "TOTAL_RUNOUT_TOLERANCE",
  "DIMENSIONAL_SIZE",
  "DIMENSIONAL_LOCATION",
  "DIMENSIONAL_CHARACTERISTIC_REPRESENTATION",
  "DESCRIPTIVE_REPRESENTATION_ITEM",
  "PROPERTY_DEFINITION",
  "PROPERTY_DEFINITION_REPRESENTATION",
  "ITEM_DEFINED_TRANSFORMATION",
  "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION",
  "SECURITY_CLASSIFICATION",
  "SECURITY_CLASSIFICATION_LEVEL",
  "PERSON",
  "ORGANIZATION",
  "PERSON_AND_ORGANIZATION",
  "PERSON_AND_ORGANIZATION_ROLE",
  "CC_DESIGN_PERSON_AND_ORGANIZATION_ASSIGNMENT",
  "CC_DESIGN_DATE_AND_TIME_ASSIGNMENT",
  "CC_DESIGN_APPROVAL",
  "CC_DESIGN_SECURITY_CLASSIFICATION",
  "APPROVAL",
  "APPROVAL_STATUS",
  "APPROVAL_ROLE",
  "APPROVAL_PERSON_ORGANIZATION",
  "APPROVAL_DATE_TIME",
  "CALENDAR_DATE",
  "LOCAL_TIME",
  "COORDINATED_UNIVERSAL_TIME_OFFSET",
  "DATE_AND_TIME",
  "DATE_TIME_ROLE",
]);

/**
 * Validates STEP entity references and schema argument arity against STEP_SCHEMA.
 */
export function validateStepReferencesAndSchema(
  text: string,
  positionAt: (offset: number) => { line: number; character: number },
): StepLspDiagnostic[] {
  const diagnostics: StepLspDiagnostic[] = [];
  const { definitions, references } = parseStepReferences(text);

  for (const ref of references) {
    if (!definitions.has(ref.id)) {
      diagnostics.push({
        severity: 1,
        range: { start: positionAt(ref.startOffset), end: positionAt(ref.endOffset) },
        code: "T1005",
        rule: "unresolved-entity-reference",
        message: `Reference to undefined entity '${ref.id}'`,
        source: "step",
      });
    }
  }

  for (const [, def] of definitions.entries()) {
    const schema = STEP_SCHEMA[def.type];
    if (schema) {
      const typeMatchIndex = def.text.indexOf(def.type);
      const typeStartOffset = typeMatchIndex !== -1 ? def.startOffset + typeMatchIndex : def.startOffset;
      let i = typeStartOffset + def.type.length;
      while (i < def.endOffset && isWsCode(text.charCodeAt(i))) i++;
      if (text[i] === "(") {
        const argsStart = i;
        let depth = 0;
        let inStr = false;
        let argCount = 0;
        let hasContent = false;

        for (i = argsStart; i < text.length; i++) {
          const ch = text[i]!;
          if (ch === "'") {
            if (inStr && text[i + 1] === "'") {
              i++;
            } else {
              inStr = !inStr;
            }
            hasContent = true;
          } else if (!inStr && ch === "(") {
            if (depth > 0) hasContent = true;
            depth++;
          } else if (!inStr && ch === ")") {
            depth--;
            if (depth === 0) {
              if (hasContent || argCount > 0) argCount++;
              break;
            }
            hasContent = true;
          } else if (!inStr && depth === 1 && ch === ",") {
            argCount++;
            hasContent = false;
          } else if (depth > 0 && !isWsCode(ch.charCodeAt(0))) {
            hasContent = true;
          }
        }

        const minArgs = schema.minParameters ?? schema.parameters.length;
        const maxArgs = schema.parameters.length;
        if (argCount < minArgs || argCount > maxArgs) {
          const expectedLabel = minArgs === maxArgs ? `${maxArgs}` : `${minArgs}..${maxArgs}`;
          diagnostics.push({
            severity: 1,
            range: {
              start: positionAt(typeStartOffset),
              end: positionAt(typeStartOffset + def.type.length),
            },
            code: "T1001",
            rule: "step-schema-arity",
            message: `Schema violation for ${def.type}: expected ${expectedLabel} arguments, got ${argCount}.`,
            source: "step",
          });
        }
      }
    } else if (
      def.type !== "COMPLEX_ENTITY" &&
      def.type !== "EXTERNAL_REFERENCE" &&
      !KNOWN_ISO10303_ENTITIES.has(def.type)
    ) {
      const typeMatchIndex = def.text.indexOf(def.type);
      const typeStartOffset = typeMatchIndex !== -1 ? def.startOffset + typeMatchIndex : def.startOffset;
      diagnostics.push({
        severity: 2,
        range: {
          start: positionAt(typeStartOffset),
          end: positionAt(typeStartOffset + def.type.length),
        },
        code: "T1008",
        rule: "undefined-step-entity-type",
        message: `Undefined STEP entity type '${def.type}'`,
        source: "step",
      });
    }
  }

  return diagnostics;
}

/**
 * Validates STEP content with both reference/schema checks and `lintStepContent`,
 * propagating `code`, `rule`, `tags`, and `relatedInformation`.
 */
export function validateStep(
  text: string,
  positionAt: (offset: number) => { line: number; character: number } = (off) => offsetToPos(text, off),
): StepLspDiagnostic[] {
  const refSchemaDiags = validateStepReferencesAndSchema(text, positionAt);
  const lines = text.split(/\r?\n/);
  const lintDiags: StepLspDiagnostic[] = lintStepContent(text)
    .filter((d) => d.code !== "T1005")
    .map((d) => {
      const startLine = Math.max(0, d.line - 1);
      const startChar = Math.max(0, d.column - 1);
      const endLine = Math.max(startLine, (d.endLine ?? d.line) - 1);
      let endChar =
        d.endColumn !== undefined
          ? Math.max(startLine === endLine ? startChar + 1 : 0, d.endColumn - 1)
          : Math.max(startChar + 1, (lines[endLine] ?? "").trimEnd().length);
      if (endLine === startLine && endChar <= startChar) {
        endChar = Math.max(startChar + 1, (lines[startLine] ?? "").trimEnd().length);
      }
      return {
        severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
        range: {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        },
        code: d.code,
        rule: d.rule,
        message: d.message,
        source: "step",
        ...(d.tags ? { tags: d.tags } : {}),
        ...(d.relatedInformation ? { relatedInformation: d.relatedInformation } : {}),
      };
    });

  return [...refSchemaDiags, ...lintDiags];
}

export function findStepEntityDefSpanInDocuments(
  stepDocs: ReadonlyArray<{ uri: string; text: string }>,
  currentUri: string,
  entityNum: string,
  targetFile?: string,
): { uri: string; text: string; startOffset: number; endOffset: number } | null {
  const sorted = targetFile
    ? [...stepDocs].sort((a, b) => (b.uri.includes(targetFile) ? 1 : 0) - (a.uri.includes(targetFile) ? 1 : 0))
    : stepDocs;
  const wantedId = entityNum.startsWith("#") ? entityNum : `#${entityNum}`;
  for (const sDoc of sorted) {
    if (sDoc.uri === currentUri) continue;
    const entity = scanStepEntities(sDoc.text).find((e) => e.id === wantedId);
    if (entity) {
      const eqIdx = sDoc.text.indexOf("=", entity.startOffset);
      const defEnd = eqIdx !== -1 ? eqIdx + 1 : entity.startOffset + wantedId.length;
      return { uri: sDoc.uri, text: sDoc.text, startOffset: entity.startOffset, endOffset: defEnd };
    }
  }
  return null;
}

export function findStepProductDefSpanInDocuments(
  stepDocs: ReadonlyArray<{ uri: string; text: string }>,
  currentUri: string,
  candidateName: string,
): { uri: string; text: string; startOffset: number; endOffset: number } | null {
  const candLower = candidateName.toLowerCase();
  for (const sDoc of stepDocs) {
    if (sDoc.uri === currentUri) continue;
    for (const entity of scanStepEntities(sDoc.text)) {
      if (entity.type.toUpperCase() !== "PRODUCT") continue;
      const firstArg = splitStepArgs(entity.args)[0]?.trim();
      if (!firstArg || !firstArg.startsWith("'") || !firstArg.endsWith("'")) continue;
      const productName = firstArg.slice(1, -1).replaceAll("''", "'");
      if (productName.toLowerCase() === candLower) {
        const quoteEnd = sDoc.text.indexOf(firstArg, entity.startOffset);
        const spanEnd = quoteEnd !== -1 ? quoteEnd + firstArg.length : entity.endOffset;
        const prodOffset = sDoc.text.toUpperCase().indexOf("PRODUCT", entity.startOffset);
        const spanStart = prodOffset !== -1 ? prodOffset : entity.startOffset;
        return { uri: sDoc.uri, text: sDoc.text, startOffset: spanStart, endOffset: spanEnd };
      }
    }
  }
  return null;
}

export function findStepLocalEntityDefSpan(text: string, offset: number): { start: number; end: number } | null {
  let start = offset;
  while (start > 0 && text.charCodeAt(start - 1) >= 48 && text.charCodeAt(start - 1) <= 57) start--;
  if (start > 0 && text[start - 1] === "#") start--;
  let end = offset;
  if (text[end] === "#") end++;
  while (end < text.length && text.charCodeAt(end) >= 48 && text.charCodeAt(end) <= 57) end++;
  const token = text.slice(start, end);
  if (!token.startsWith("#") || token.length <= 1) return null;
  const entity = scanStepEntities(text).find((e) => e.id === token);
  if (!entity) return null;
  const eqIdx = text.indexOf("=", entity.startOffset);
  const defEnd = eqIdx !== -1 ? eqIdx + 1 : entity.startOffset + token.length;
  return { start: entity.startOffset, end: defEnd };
}

// ── STEP Completions ─────────────────────────────────────────────────────────

export interface StepCompletionItem {
  label: string;
  kind: number;
  detail?: string;
  documentation?: string | { kind: "markdown"; value: string };
  insertText?: string;
  insertTextFormat?: 1 | 2;
  filterText?: string;
  sortText?: string;
}

const STEP_ENTITY_SNIPPETS: Record<string, { detail: string; insertText: string; doc?: string }> = {
  CARTESIAN_POINT: {
    detail: "CARTESIAN_POINT(name, (x, y, z))",
    insertText: "CARTESIAN_POINT('${1:origin}', (${2:0.0}, ${3:0.0}, ${4:0.0}))",
  },
  DIRECTION: {
    detail: "DIRECTION(name, (dx, dy, dz))",
    insertText: "DIRECTION('${1:axis}', (${2:0.0}, ${3:0.0}, ${4:1.0}))",
  },
  VECTOR: {
    detail: "VECTOR(name, #direction, magnitude)",
    insertText: "VECTOR('${1:vec}', ${2:#10}, ${3:1.0})",
  },
  AXIS2_PLACEMENT_3D: {
    detail: "AXIS2_PLACEMENT_3D(name, #location, #axis, #ref_direction)",
    insertText: "AXIS2_PLACEMENT_3D('${1:placement}', ${2:#10}, ${3:#20}, ${4:#30})",
  },
  VERTEX_POINT: {
    detail: "VERTEX_POINT(name, #cartesian_point)",
    insertText: "VERTEX_POINT('${1:v}', ${2:#10})",
  },
  LINE: {
    detail: "LINE(name, #point, #vector)",
    insertText: "LINE('${1:line}', ${2:#10}, ${3:#20})",
  },
  CIRCLE: {
    detail: "CIRCLE(name, #axis2_placement_3d, radius)",
    insertText: "CIRCLE('${1:circle}', ${2:#10}, ${3:10.0})",
  },
  EDGE_CURVE: {
    detail: "EDGE_CURVE(name, #v_start, #v_end, #curve, same_sense)",
    insertText: "EDGE_CURVE('${1:edge}', ${2:#10}, ${3:#20}, ${4:#30}, ${5:.T.})",
  },
  ORIENTED_EDGE: {
    detail: "ORIENTED_EDGE(name, *, *, #edge_curve, orientation)",
    insertText: "ORIENTED_EDGE('${1:}', *, *, ${2:#10}, ${3:.T.})",
  },
  EDGE_LOOP: {
    detail: "EDGE_LOOP(name, (#oriented_edges...))",
    insertText: "EDGE_LOOP('${1:loop}', (${2:#10}))",
  },
  FACE_OUTER_BOUND: {
    detail: "FACE_OUTER_BOUND(name, #edge_loop, orientation)",
    insertText: "FACE_OUTER_BOUND('${1:bound}', ${2:#10}, ${3:.T.})",
  },
  FACE_BOUND: {
    detail: "FACE_BOUND(name, #edge_loop, orientation)",
    insertText: "FACE_BOUND('${1:inner}', ${2:#10}, ${3:.T.})",
  },
  ADVANCED_FACE: {
    detail: "ADVANCED_FACE(name, (#bounds...), #surface, same_sense)",
    insertText: "ADVANCED_FACE('${1:face}', (${2:#10}), ${3:#20}, ${4:.T.})",
  },
  CLOSED_SHELL: {
    detail: "CLOSED_SHELL(name, (#advanced_faces...))",
    insertText: "CLOSED_SHELL('${1:shell}', (${2:#10}))",
  },
  MANIFOLD_SOLID_BREP: {
    detail: "MANIFOLD_SOLID_BREP(name, #closed_shell)",
    insertText: "MANIFOLD_SOLID_BREP('${1:Solid}', ${2:#10})",
  },
  PLANE: {
    detail: "PLANE(name, #axis2_placement_3d)",
    insertText: "PLANE('${1:plane}', ${2:#10})",
  },
  CYLINDRICAL_SURFACE: {
    detail: "CYLINDRICAL_SURFACE(name, #axis2_placement_3d, radius)",
    insertText: "CYLINDRICAL_SURFACE('${1:cyl}', ${2:#10}, ${3:10.0})",
  },
  SPHERICAL_SURFACE: {
    detail: "SPHERICAL_SURFACE(name, #axis2_placement_3d, radius)",
    insertText: "SPHERICAL_SURFACE('${1:sphere}', ${2:#10}, ${3:10.0})",
  },
  CONICAL_SURFACE: {
    detail: "CONICAL_SURFACE(name, #axis2_placement_3d, radius, semi_angle)",
    insertText: "CONICAL_SURFACE('${1:cone}', ${2:#10}, ${3:10.0}, ${4:0.25})",
  },
  TOROIDAL_SURFACE: {
    detail: "TOROIDAL_SURFACE(name, #axis2_placement_3d, major_r, minor_r)",
    insertText: "TOROIDAL_SURFACE('${1:torus}', ${2:#10}, ${3:20.0}, ${4:5.0})",
  },
  PRODUCT: {
    detail: "PRODUCT(id, name, description, (#product_context))",
    insertText: "PRODUCT('${1:Part_1}', '${2:Part_1}', '${3:}', (${4:#10}))",
  },
  PRODUCT_DEFINITION_FORMATION: {
    detail: "PRODUCT_DEFINITION_FORMATION(id, description, #product)",
    insertText: "PRODUCT_DEFINITION_FORMATION('${1:1}', '${2:}', ${3:#10})",
  },
  PRODUCT_DEFINITION: {
    detail: "PRODUCT_DEFINITION(id, description, #formation, #context)",
    insertText: "PRODUCT_DEFINITION('${1:design}', '${2:}', ${3:#10}, ${4:#20})",
  },
  PRODUCT_DEFINITION_SHAPE: {
    detail: "PRODUCT_DEFINITION_SHAPE(name, description, #product_definition)",
    insertText: "PRODUCT_DEFINITION_SHAPE('${1:}', '${2:}', ${3:#10})",
  },
  NEXT_ASSEMBLY_USAGE_OCCURRENCE: {
    detail: "NEXT_ASSEMBLY_USAGE_OCCURRENCE(id, name, desc, #parent_pd, #child_pd, $)",
    insertText: "NEXT_ASSEMBLY_USAGE_OCCURRENCE('${1:NAUO_1}', '${2:Instance}', '${3:}', ${4:#10}, ${5:#20}, $)",
  },
  ITEM_DEFINED_TRANSFORMATION: {
    detail: "ITEM_DEFINED_TRANSFORMATION(name, desc, #placement_1, #placement_2)",
    insertText: "ITEM_DEFINED_TRANSFORMATION('${1:transform}', '${2:}', ${3:#10}, ${4:#20})",
  },
  ADVANCED_BREP_SHAPE_REPRESENTATION: {
    detail: "ADVANCED_BREP_SHAPE_REPRESENTATION(name, (#items...), #context)",
    insertText: "ADVANCED_BREP_SHAPE_REPRESENTATION('${1:Part}', (${2:#10}), ${3:#20})",
  },
  SHAPE_DEFINITION_REPRESENTATION: {
    detail: "SHAPE_DEFINITION_REPRESENTATION(#product_definition_shape, #shape_rep)",
    insertText: "SHAPE_DEFINITION_REPRESENTATION(${1:#10}, ${2:#20})",
  },
  DATUM_FEATURE: {
    detail: "DATUM_FEATURE(name, description, #of_shape, .T.)",
    insertText: "DATUM_FEATURE('${1:Datum_A}', '${2:Primary datum plane}', ${3:#10}, ${4:.T.})",
  },
  DATUM: {
    detail: "DATUM(name, description, #of_shape, identification)",
    insertText: "DATUM('${1:Datum A}', '${2:}', ${3:#10}, '${4:A}')",
  },
  DATUM_SYSTEM: {
    detail: "DATUM_SYSTEM(name, (#datums...))",
    insertText: "DATUM_SYSTEM('${1:DRF_ABC}', (${2:#10}))",
  },
  FLATNESS_TOLERANCE: {
    detail: "FLATNESS_TOLERANCE(name, desc, #magnitude, #shape_aspect)",
    insertText: "FLATNESS_TOLERANCE('${1:Flatness}', '${2:}', ${3:#10}, ${4:#20})",
  },
  PERPENDICULARITY_TOLERANCE: {
    detail: "PERPENDICULARITY_TOLERANCE(name, desc, #magnitude, #shape_aspect, #datum_system)",
    insertText: "PERPENDICULARITY_TOLERANCE('${1:Perp}', '${2:}', ${3:#10}, ${4:#20}, ${5:#30})",
  },
  PARALLELISM_TOLERANCE: {
    detail: "PARALLELISM_TOLERANCE(name, desc, #magnitude, #shape_aspect, #datum_system)",
    insertText: "PARALLELISM_TOLERANCE('${1:Parallel}', '${2:}', ${3:#10}, ${4:#20}, ${5:#30})",
  },
  POSITION_TOLERANCE: {
    detail: "POSITION_TOLERANCE(name, desc, #magnitude, #shape_aspect, #datum_system)",
    insertText: "POSITION_TOLERANCE('${1:TruePos}', '${2:}', ${3:#10}, ${4:#20}, ${5:#30})",
  },
  CYLINDRICITY_TOLERANCE: {
    detail: "CYLINDRICITY_TOLERANCE(name, desc, #magnitude, #shape_aspect)",
    insertText: "CYLINDRICITY_TOLERANCE('${1:Cylindricity}', '${2:}', ${3:#10}, ${4:#20})",
  },
  SURFACE_PROFILE_TOLERANCE: {
    detail: "SURFACE_PROFILE_TOLERANCE(name, desc, #magnitude, #shape_aspect, #datum_system)",
    insertText: "SURFACE_PROFILE_TOLERANCE('${1:Profile}', '${2:}', ${3:#10}, ${4:#20}, ${5:#30})",
  },
  LENGTH_MEASURE_WITH_UNIT: {
    detail: "LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(value), #unit)",
    insertText: "LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(${1:0.05}), ${2:#10})",
  },
};

const STEP_SECTION_COMPLETIONS: StepCompletionItem[] = [
  {
    label: "ISO-10303-21;",
    kind: 14,
    detail: "STEP Part 21 exchange file opening header tag",
    insertText: "ISO-10303-21;",
    insertTextFormat: 1,
    sortText: "0_ISO-10303-21",
  },
  {
    label: "HEADER;",
    kind: 14,
    detail: "STEP Part 21 HEADER section",
    insertText:
      "HEADER;\nFILE_DESCRIPTION(('${1:STEP AP242 Model}'),'2;1');\nFILE_NAME('${2:model.step}','${3:2026-01-01T00:00:00}',('${4:Author}'),('${5:Org}'),'ModelScript','ModelScript','');\nFILE_SCHEMA(('${6:AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF}'));\nENDSEC;",
    insertTextFormat: 2,
    sortText: "0_HEADER",
  },
  {
    label: "DATA;",
    kind: 14,
    detail: "STEP Part 21 DATA section",
    insertText: "DATA;\n$0\nENDSEC;",
    insertTextFormat: 2,
    sortText: "0_DATA",
  },
  {
    label: "ENDSEC;",
    kind: 14,
    detail: "Closes current HEADER or DATA section",
    insertText: "ENDSEC;",
    insertTextFormat: 1,
    sortText: "0_ENDSEC",
  },
  {
    label: "END-ISO-10303-21;",
    kind: 14,
    detail: "STEP Part 21 exchange file closing tag",
    insertText: "END-ISO-10303-21;",
    insertTextFormat: 1,
    sortText: "0_END-ISO-10303-21",
  },
];

function buildStepSchemaSnippet(name: string, params: ReadonlyArray<{ name: string; type: string }>): string {
  const placeholders = params.map((p, idx) => {
    const tab = idx + 1;
    if (p.type === "string") return `'$\{${tab}:${p.name}}'`;
    if (p.type === "boolean") return `$\{${tab}:.T.}`;
    if (p.type === "number" || p.type === "integer") return `$\{${tab}:0.0}`;
    if (p.type.endsWith("[]")) return `($\{${tab}:})`;
    if (p.type === "any") return `$\{${tab}:$}`;
    return `$\{${tab}:#10}`;
  });
  return `${name}(${placeholders.join(", ")})`;
}

/**
 * Provides LSP completion items for ISO 10303-21 STEP documents:
 * - `#id` entity reference completions from defined entities when typing `#`
 * - Common AP203 / AP214 / AP242 entity templates and section keywords
 */
export function getStepCompletions(text: string, offset: number): StepCompletionItem[] {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let start = clamped;
  while (start > 0) {
    const code = text.charCodeAt(start - 1);
    const ch = text[start - 1]!;
    if (isUpperAsciiOrDigitOrUnderscore(code) || (code >= 97 && code <= 122) || ch === "#" || ch === "-") {
      start--;
    } else {
      break;
    }
  }
  const prefix = text.slice(start, clamped);

  // 1. `#id` entity reference completions when typing `#`
  if (prefix.startsWith("#")) {
    const entities = scanStepEntities(text);
    const items: StepCompletionItem[] = [];
    const seen = new Set<string>();
    for (const ent of entities) {
      if (seen.has(ent.id)) continue;
      seen.add(ent.id);
      if (prefix.length > 1 && !ent.id.startsWith(prefix)) continue;
      const numericId = Number.parseInt(ent.id.slice(1), 10);
      const compactArgs = ent.args.replace(/\s+/g, " ").trim();
      const preview = compactArgs.length > 52 ? `${compactArgs.slice(0, 49)}...` : compactArgs;
      const rawDef = text.slice(ent.startOffset, ent.endOffset).trim();
      items.push({
        label: ent.id,
        kind: 18, // Reference
        detail: `${ent.type}(${preview})`,
        documentation: {
          kind: "markdown",
          value: ["```step", rawDef, "```"].join("\n"),
        },
        insertText: ent.id,
        insertTextFormat: 1,
        filterText: ent.id,
        sortText: Number.isFinite(numericId) ? String(numericId).padStart(8, "0") : ent.id,
      });
    }
    items.sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label));
    return items;
  }

  // 2. STEP AP203 / AP214 / AP242 entity templates + section keywords
  const upperPrefix = prefix.toUpperCase();
  const items: StepCompletionItem[] = [];
  const added = new Set<string>();

  for (const kw of STEP_SECTION_COMPLETIONS) {
    if (!upperPrefix || kw.label.toUpperCase().includes(upperPrefix)) {
      const starts = upperPrefix && kw.label.toUpperCase().startsWith(upperPrefix);
      items.push({ ...kw, sortText: `${starts ? "0" : "2"}_${kw.label}` });
      added.add(kw.label);
    }
  }

  // Curated snippet entities first
  for (const [entityName, tmpl] of Object.entries(STEP_ENTITY_SNIPPETS)) {
    if (upperPrefix && !entityName.includes(upperPrefix)) continue;
    const schema = STEP_SCHEMA[entityName];
    const starts = !upperPrefix || entityName.startsWith(upperPrefix);
    const docLines = [
      `**${entityName}**`,
      "",
      tmpl.doc ?? schema?.description ?? `ISO 10303 STEP entity \`${entityName}\`.`,
    ];
    if (schema?.parameters.length) {
      docLines.push(
        "",
        "**Parameters:**",
        ...schema.parameters.map((p, idx) => `${idx + 1}. \`${p.name}\` — \`${p.type}\``),
      );
    }
    items.push({
      label: entityName,
      kind: 7, // Class / Entity
      detail: tmpl.detail,
      documentation: { kind: "markdown", value: docLines.join("\n") },
      insertText: tmpl.insertText,
      insertTextFormat: 2,
      filterText: entityName,
      sortText: `${starts ? "1" : "3"}_${entityName}`,
    });
    added.add(entityName);
  }

  // Remaining STEP_SCHEMA entries
  for (const [entityName, schema] of Object.entries(STEP_SCHEMA)) {
    if (added.has(entityName)) continue;
    if (upperPrefix && !entityName.includes(upperPrefix)) continue;
    const starts = !upperPrefix || entityName.startsWith(upperPrefix);
    items.push({
      label: entityName,
      kind: 7,
      detail: `${entityName}(${schema.parameters.map((p) => p.name).join(", ")})`,
      documentation: {
        kind: "markdown",
        value: [
          `**${entityName}**`,
          "",
          schema.description,
          "",
          "**Parameters:**",
          ...schema.parameters.map((p, idx) => `${idx + 1}. \`${p.name}\` — \`${p.type}\``),
        ].join("\n"),
      },
      insertText: buildStepSchemaSnippet(entityName, schema.parameters),
      insertTextFormat: 2,
      filterText: entityName,
      sortText: `${starts ? "1" : "3"}_${entityName}`,
    });
    added.add(entityName);
  }

  // Remaining KNOWN_ISO10303_ENTITIES
  for (const entityName of KNOWN_ISO10303_ENTITIES) {
    if (added.has(entityName)) continue;
    if (upperPrefix && !entityName.includes(upperPrefix)) continue;
    const starts = !upperPrefix || entityName.startsWith(upperPrefix);
    items.push({
      label: entityName,
      kind: 7,
      detail: `ISO 10303 entity ${entityName}`,
      insertText: `${entityName}($0)`,
      insertTextFormat: 2,
      filterText: entityName,
      sortText: `${starts ? "2" : "4"}_${entityName}`,
    });
    added.add(entityName);
  }

  items.sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label));
  return items;
}

// ── STEP Code Actions (Quick Fixes) ──────────────────────────────────────────

export interface StepCodeAction {
  title: string;
  kind: "quickfix";
  diagnostics?: unknown[];
  isPreferred?: boolean;
  edit: {
    changes: Record<
      string,
      Array<{
        range: { start: { line: number; character: number }; end: { line: number; character: number } };
        newText: string;
      }>
    >;
  };
}

function inferStepEntityStub(text: string, entityId: string): { entityType: string; declaration: string } {
  const entities = scanStepEntities(text);
  for (const ent of entities) {
    const args = splitStepArgs(ent.args);
    const schema = STEP_SCHEMA[ent.type];
    for (let idx = 0; idx < args.length; idx++) {
      const arg = args[idx] ?? "";
      const escapedId = entityId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const hasRef = new RegExp(`${escapedId}(?!\\d)`).test(arg);
      if (!hasRef) continue;
      const paramType = schema?.parameters[idx]?.type?.replace(/\[\]$/, "") ?? "";
      switch (paramType) {
        case "CARTESIAN_POINT":
          return { entityType: "CARTESIAN_POINT", declaration: `${entityId} = CARTESIAN_POINT('',(0.0,0.0,0.0));` };
        case "DIRECTION":
          return { entityType: "DIRECTION", declaration: `${entityId} = DIRECTION('',(0.0,0.0,1.0));` };
        case "VECTOR":
          return { entityType: "VECTOR", declaration: `${entityId} = VECTOR('',$,1.0);` };
        case "AXIS2_PLACEMENT_3D":
          return { entityType: "AXIS2_PLACEMENT_3D", declaration: `${entityId} = AXIS2_PLACEMENT_3D('',$,$,$);` };
        case "VERTEX_POINT":
          return { entityType: "VERTEX_POINT", declaration: `${entityId} = VERTEX_POINT('',$);` };
        case "CLOSED_SHELL":
          return { entityType: "CLOSED_SHELL", declaration: `${entityId} = CLOSED_SHELL('',());` };
        case "ADVANCED_FACE":
          return { entityType: "ADVANCED_FACE", declaration: `${entityId} = ADVANCED_FACE('',(),$,.T.);` };
        case "EDGE_LOOP":
          return { entityType: "EDGE_LOOP", declaration: `${entityId} = EDGE_LOOP('',());` };
        case "EDGE_CURVE":
          return { entityType: "EDGE_CURVE", declaration: `${entityId} = EDGE_CURVE('',$,$,$,.T.);` };
        case "ORIENTED_EDGE":
          return { entityType: "ORIENTED_EDGE", declaration: `${entityId} = ORIENTED_EDGE('',*,*,$,.T.);` };
        case "FACE_BOUND":
          return { entityType: "FACE_BOUND", declaration: `${entityId} = FACE_BOUND('',$,.T.);` };
        case "SURFACE":
          return { entityType: "PLANE", declaration: `${entityId} = PLANE('',$);` };
        case "CURVE":
          return { entityType: "LINE", declaration: `${entityId} = LINE('',$,$);` };
        case "PRODUCT":
          return { entityType: "PRODUCT", declaration: `${entityId} = PRODUCT('Part','Part','',());` };
        case "PRODUCT_DEFINITION_FORMATION":
          return {
            entityType: "PRODUCT_DEFINITION_FORMATION",
            declaration: `${entityId} = PRODUCT_DEFINITION_FORMATION('1','', $);`,
          };
        case "PRODUCT_DEFINITION":
          return {
            entityType: "PRODUCT_DEFINITION",
            declaration: `${entityId} = PRODUCT_DEFINITION('design','',$,$);`,
          };
        case "SHAPE_ASPECT":
          return { entityType: "SHAPE_ASPECT", declaration: `${entityId} = SHAPE_ASPECT('Aspect','',$,.T.);` };
        case "DATUM":
          return { entityType: "DATUM_FEATURE", declaration: `${entityId} = DATUM_FEATURE('A','',$,.T.);` };
        case "DATUM_SYSTEM":
          return { entityType: "DATUM_SYSTEM", declaration: `${entityId} = DATUM_SYSTEM('DRF',());` };
        case "LENGTH_MEASURE_WITH_UNIT":
          return {
            entityType: "LENGTH_MEASURE_WITH_UNIT",
            declaration: `${entityId} = LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.05),$);`,
          };
        default:
          break;
      }
    }
  }
  return { entityType: "CARTESIAN_POINT", declaration: `${entityId} = CARTESIAN_POINT('',(0.0,0.0,0.0));` };
}

function findDataSectionEndOffset(text: string): number {
  const upper = text.toUpperCase();
  const dataIdx = upper.indexOf("DATA;");
  if (dataIdx !== -1) {
    const endSecIdx = upper.indexOf("ENDSEC;", dataIdx + 5);
    if (endSecIdx !== -1) return endSecIdx;
  }
  const endTagIdx = upper.lastIndexOf("END-ISO-10303-21;");
  if (endTagIdx !== -1) return endTagIdx;
  return text.length;
}

/**
 * Provides QuickFix Code Actions for ISO 10303-21 STEP diagnostics:
 * - Missing `ISO-10303-21;` / `END-ISO-10303-21;` exchange file framing
 * - Missing `HEADER;` / `FILE_SCHEMA` / `DATA;` sections
 * - Stub entity declaration for unresolved `#id` references
 */
export function getStepCodeActions(
  text: string,
  diagnostics: Array<{ code?: string | number | undefined; message?: string | undefined }>,
  uri = "model.step",
): StepCodeAction[] {
  const actions: StepCodeAction[] = [];
  const seenTitles = new Set<string>();
  const docEndPos = offsetToPos(text, text.length);

  const pushAction = (action: StepCodeAction) => {
    if (seenTitles.has(action.title)) return;
    seenTitles.add(action.title);
    actions.push(action);
  };

  for (const diag of diagnostics ?? []) {
    const code = String(diag?.code ?? "");
    const message = String(diag?.message ?? "");

    // 1. Missing opening `ISO-10303-21;` framing
    if (
      (message.includes("ISO-10303-21;") && !message.includes("END-ISO-10303-21;")) ||
      (code === "T1001" && !text.trimStart().startsWith("ISO-10303-21;"))
    ) {
      pushAction({
        title: "Insert missing 'ISO-10303-21;' opening tag",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: "ISO-10303-21;\n",
              },
            ],
          },
        },
      });
    }

    // 2. Missing closing `END-ISO-10303-21;` framing
    if (message.includes("END-ISO-10303-21;") || (code === "T1001" && !text.trimEnd().endsWith("END-ISO-10303-21;"))) {
      const prefix = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
      pushAction({
        title: "Append missing 'END-ISO-10303-21;' closing tag",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [
              {
                range: { start: docEndPos, end: docEndPos },
                newText: `${prefix}END-ISO-10303-21;\n`,
              },
            ],
          },
        },
      });
    }

    // 3. Missing HEADER section
    if (code === "T1002" || message.includes("'HEADER;'")) {
      const upper = text.toUpperCase();
      const isoIdx = upper.indexOf("ISO-10303-21;");
      const insertOffset = isoIdx !== -1 ? isoIdx + "ISO-10303-21;".length : 0;
      const insertPos = offsetToPos(text, insertOffset);
      const headerSnippet =
        `${isoIdx !== -1 ? "\n" : ""}` +
        "HEADER;\n" +
        "FILE_DESCRIPTION(('STEP AP242 Model'),'2;1');\n" +
        "FILE_NAME('model.step','2026-01-01T00:00:00',('Author'),('Org'),'ModelScript','ModelScript','');\n" +
        "FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));\n" +
        "ENDSEC;\n";
      pushAction({
        title: "Insert minimal STEP AP242 'HEADER;' section",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [
              {
                range: { start: insertPos, end: insertPos },
                newText: headerSnippet,
              },
            ],
          },
        },
      });
    }

    // 4. Missing FILE_SCHEMA declaration
    if (code === "T1003" || message.includes("FILE_SCHEMA")) {
      const upper = text.toUpperCase();
      const headerIdx = upper.indexOf("HEADER;");
      const headerEndIdx = headerIdx !== -1 ? upper.indexOf("ENDSEC;", headerIdx + 7) : -1;
      const insertOffset = headerEndIdx !== -1 ? headerEndIdx : 0;
      const insertPos = offsetToPos(text, insertOffset);
      pushAction({
        title: "Insert AP242 'FILE_SCHEMA' header declaration",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [
              {
                range: { start: insertPos, end: insertPos },
                newText: "FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));\n",
              },
            ],
          },
        },
      });
    }

    // 5. Missing DATA section
    if (code === "T1004" || message.includes("'DATA;'")) {
      const upper = text.toUpperCase();
      const endTagIdx = upper.lastIndexOf("END-ISO-10303-21;");
      const insertOffset = endTagIdx !== -1 ? endTagIdx : text.length;
      const insertPos = offsetToPos(text, insertOffset);
      const needsLeadingNl = insertOffset > 0 && text[insertOffset - 1] !== "\n";
      pushAction({
        title: "Insert missing 'DATA;' section",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [
              {
                range: { start: insertPos, end: insertPos },
                newText: `${needsLeadingNl ? "\n" : ""}DATA;\nENDSEC;\n`,
              },
            ],
          },
        },
      });
    }

    // 6. Unresolved `#id` reference (T1005 or validateStepReferencesAndSchema)
    if (code === "T1005" || /undefined entity\s+'?#(\d+)'?|entity\s+'?#(\d+)'?\s+is not defined/i.test(message)) {
      const idMatch = message.match(/#(\d+)/);
      if (idMatch?.[1]) {
        const refId = `#${idMatch[1]}`;
        const stub = inferStepEntityStub(text, refId);
        const insertOffset = findDataSectionEndOffset(text);
        const insertPos = offsetToPos(text, insertOffset);
        const needsLeadingNl = insertOffset > 0 && text[insertOffset - 1] !== "\n";
        pushAction({
          title: `Create stub ${stub.entityType} entity for ${refId}`,
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: insertPos, end: insertPos },
                  newText: `${needsLeadingNl ? "\n" : ""}${stub.declaration}\n`,
                },
              ],
            },
          },
        });
      }
    }
  }

  return actions;
}
