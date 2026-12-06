// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getChildren,
  getSpan,
  getText,
  lowerCidocCrmCst,
  parseCidocCrmSource,
  parseEdtfInterval,
  type CidocCrmDocument,
  type CidocEntityDecl,
  type CidocTimespanDecl,
  type EdtfInterval,
  type GenericSyntaxNode,
} from "./ast.js";
import { CidocCrmErrorCode } from "./errors.js";
import { isCrmSubclassOf, lookupCrmClass, lookupCrmProperty, normalizeCrmIdentifier } from "./registry.js";

export interface CidocCrmLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const PARTICIPATION_PROPERTIES = new Set([
  "P14_carried_out_by",
  "P11_had_participant",
  "P22_transferred_title_to",
  "P23_transferred_title_from",
]);

function collectParseErrors(
  rootNode: GenericSyntaxNode,
  sourceText: string | undefined,
  diagnostics: CidocCrmLintDiagnostic[],
): void {
  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const span = getSpan(n);
      diagnostics.push({
        code: CidocCrmErrorCode.PARSE_ERROR.code,
        rule: CidocCrmErrorCode.PARSE_ERROR.rule,
        severity: CidocCrmErrorCode.PARSE_ERROR.severity,
        message: CidocCrmErrorCode.PARSE_ERROR.message(getText(n, sourceText).slice(0, 32)),
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === CidocCrmErrorCode.PARSE_ERROR.code)) {
    const span = getSpan(rootNode);
    diagnostics.push({
      code: CidocCrmErrorCode.PARSE_ERROR.code,
      rule: CidocCrmErrorCode.PARSE_ERROR.rule,
      severity: CidocCrmErrorCode.PARSE_ERROR.severity,
      message: "CIDOC-CRM syntax error in document.",
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  }
}

/**
 * Runs semantic CIDOC-CRM / LRMoo validation on a lowered `CidocCrmDocument`:
 * - `CRM2001`: Unknown CRM / LRMoo class
 * - `CRM2002`: Unknown CRM / LRMoo property
 * - `CRM2003`: Undefined entity / timespan reference
 * - `CRM2004`: Duplicate entity / timespan declaration
 * - `CRM3001`: Property domain mismatch (with transitive subclass inheritance)
 * - `CRM3002`: Property range mismatch (with transitive subclass inheritance)
 * - `CRM4001`: Temporal anachronism (activity involving a person outside Birth–Death lifespan)
 * - `CRM4002`: Invalid EDTF date/interval expression
 */
export function lintCidocCrmAst(doc: CidocCrmDocument): CidocCrmLintDiagnostic[] {
  const diagnostics: CidocCrmLintDiagnostic[] = [];
  const entityMap = new Map<string, CidocEntityDecl>();
  const timespanMap = new Map<string, CidocTimespanDecl>();
  const entityIntervals = new Map<string, EdtfInterval>();

  // 1. Index timespan declarations
  for (const ts of doc.timespans) {
    if (timespanMap.has(ts.id) || entityMap.has(ts.id)) {
      diagnostics.push({
        code: CidocCrmErrorCode.DUPLICATE_ENTITY.code,
        rule: CidocCrmErrorCode.DUPLICATE_ENTITY.rule,
        severity: CidocCrmErrorCode.DUPLICATE_ENTITY.severity,
        message: CidocCrmErrorCode.DUPLICATE_ENTITY.message(ts.id),
        startOffset: ts.idSpan.startOffset,
        endOffset: ts.idSpan.endOffset,
      });
    } else {
      timespanMap.set(ts.id, ts);
    }

    const parsed = parseEdtfInterval(ts.edtf);
    if (!parsed) {
      diagnostics.push({
        code: CidocCrmErrorCode.INVALID_EDTF.code,
        rule: CidocCrmErrorCode.INVALID_EDTF.rule,
        severity: CidocCrmErrorCode.INVALID_EDTF.severity,
        message: CidocCrmErrorCode.INVALID_EDTF.message(ts.edtf),
        startOffset: ts.edtfSpan.startOffset,
        endOffset: ts.edtfSpan.endOffset,
      });
    } else {
      entityIntervals.set(ts.id, parsed);
    }
  }

  // 2. Index entity declarations & validate CRM classes
  for (const ent of doc.entities) {
    if (entityMap.has(ent.id) || timespanMap.has(ent.id)) {
      diagnostics.push({
        code: CidocCrmErrorCode.DUPLICATE_ENTITY.code,
        rule: CidocCrmErrorCode.DUPLICATE_ENTITY.rule,
        severity: CidocCrmErrorCode.DUPLICATE_ENTITY.severity,
        message: CidocCrmErrorCode.DUPLICATE_ENTITY.message(ent.id),
        startOffset: ent.idSpan.startOffset,
        endOffset: ent.idSpan.endOffset,
      });
    } else {
      entityMap.set(ent.id, ent);
    }

    const classSpec = lookupCrmClass(ent.className);
    if (!classSpec) {
      diagnostics.push({
        code: CidocCrmErrorCode.UNKNOWN_CRM_CLASS.code,
        rule: CidocCrmErrorCode.UNKNOWN_CRM_CLASS.rule,
        severity: CidocCrmErrorCode.UNKNOWN_CRM_CLASS.severity,
        message: CidocCrmErrorCode.UNKNOWN_CRM_CLASS.message(ent.className),
        startOffset: ent.classSpan.startOffset,
        endOffset: ent.classSpan.endOffset,
      });
    }

    if (ent.timespan !== undefined && ent.timespanSpan) {
      if (ent.timespanIsLiteral) {
        const parsed = parseEdtfInterval(ent.timespan);
        if (!parsed) {
          diagnostics.push({
            code: CidocCrmErrorCode.INVALID_EDTF.code,
            rule: CidocCrmErrorCode.INVALID_EDTF.rule,
            severity: CidocCrmErrorCode.INVALID_EDTF.severity,
            message: CidocCrmErrorCode.INVALID_EDTF.message(ent.timespan),
            startOffset: ent.timespanSpan.startOffset,
            endOffset: ent.timespanSpan.endOffset,
          });
        } else {
          entityIntervals.set(ent.id, parsed);
        }
      } else {
        const tsRef = ent.timespan;
        if (!timespanMap.has(tsRef) && !entityMap.has(tsRef)) {
          // Defer check until after all entities are indexed (handled below)
        }
      }
    }
  }

  // Deferred check for entity.timespan reference (handles forward references)
  for (const ent of doc.entities) {
    if (ent.timespan !== undefined && !ent.timespanIsLiteral && ent.timespanSpan) {
      const tsRef = ent.timespan;
      if (!timespanMap.has(tsRef) && !entityMap.has(tsRef)) {
        diagnostics.push({
          code: CidocCrmErrorCode.UNDEFINED_ENTITY.code,
          rule: CidocCrmErrorCode.UNDEFINED_ENTITY.rule,
          severity: CidocCrmErrorCode.UNDEFINED_ENTITY.severity,
          message: CidocCrmErrorCode.UNDEFINED_ENTITY.message(tsRef),
          startOffset: ent.timespanSpan.startOffset,
          endOffset: ent.timespanSpan.endOffset,
        });
      } else {
        const interval = entityIntervals.get(tsRef);
        if (interval) {
          entityIntervals.set(ent.id, interval);
        }
      }
    }
  }

  const getEntityClass = (id: string): string | undefined => {
    const ent = entityMap.get(id);
    if (ent) return ent.className;
    if (timespanMap.has(id)) return "E52_Time-Span";
    return undefined;
  };

  // 3. Validate triples (existence, property existence, domain/range compatibility)
  for (const triple of doc.triples) {
    const subjClass = getEntityClass(triple.subject);
    if (subjClass === undefined && !triple.subject.startsWith("<")) {
      diagnostics.push({
        code: CidocCrmErrorCode.UNDEFINED_ENTITY.code,
        rule: CidocCrmErrorCode.UNDEFINED_ENTITY.rule,
        severity: CidocCrmErrorCode.UNDEFINED_ENTITY.severity,
        message: CidocCrmErrorCode.UNDEFINED_ENTITY.message(triple.subject),
        startOffset: triple.subjectSpan.startOffset,
        endOffset: triple.subjectSpan.endOffset,
      });
    }

    const propSpec = lookupCrmProperty(triple.predicate);
    if (!propSpec) {
      diagnostics.push({
        code: CidocCrmErrorCode.UNKNOWN_CRM_PROPERTY.code,
        rule: CidocCrmErrorCode.UNKNOWN_CRM_PROPERTY.rule,
        severity: CidocCrmErrorCode.UNKNOWN_CRM_PROPERTY.severity,
        message: CidocCrmErrorCode.UNKNOWN_CRM_PROPERTY.message(triple.predicate),
        startOffset: triple.predicateSpan.startOffset,
        endOffset: triple.predicateSpan.endOffset,
      });
    }

    let objClass: string | undefined;
    if (triple.objectKind === "ref") {
      objClass = getEntityClass(triple.object);
      if (objClass === undefined) {
        diagnostics.push({
          code: CidocCrmErrorCode.UNDEFINED_ENTITY.code,
          rule: CidocCrmErrorCode.UNDEFINED_ENTITY.rule,
          severity: CidocCrmErrorCode.UNDEFINED_ENTITY.severity,
          message: CidocCrmErrorCode.UNDEFINED_ENTITY.message(triple.object),
          startOffset: triple.objectSpan.startOffset,
          endOffset: triple.objectSpan.endOffset,
        });
      }
    } else if (triple.objectKind === "literal") {
      objClass = "E62_String";
    } else if (triple.objectKind === "number") {
      objClass = "E60_Number";
    }

    if (propSpec) {
      if (subjClass !== undefined && lookupCrmClass(subjClass)) {
        if (!isCrmSubclassOf(subjClass, propSpec.domain)) {
          diagnostics.push({
            code: CidocCrmErrorCode.DOMAIN_MISMATCH.code,
            rule: CidocCrmErrorCode.DOMAIN_MISMATCH.rule,
            severity: CidocCrmErrorCode.DOMAIN_MISMATCH.severity,
            message: CidocCrmErrorCode.DOMAIN_MISMATCH.message(
              triple.subject,
              normalizeCrmIdentifier(subjClass),
              propSpec.id,
              propSpec.domain,
            ),
            startOffset: triple.subjectSpan.startOffset,
            endOffset: triple.subjectSpan.endOffset,
          });
        }
      }

      if (objClass !== undefined && lookupCrmClass(objClass)) {
        if (!isCrmSubclassOf(objClass, propSpec.range)) {
          diagnostics.push({
            code: CidocCrmErrorCode.RANGE_MISMATCH.code,
            rule: CidocCrmErrorCode.RANGE_MISMATCH.rule,
            severity: CidocCrmErrorCode.RANGE_MISMATCH.severity,
            message: CidocCrmErrorCode.RANGE_MISMATCH.message(
              triple.object,
              normalizeCrmIdentifier(objClass),
              propSpec.id,
              propSpec.range,
            ),
            startOffset: triple.objectSpan.startOffset,
            endOffset: triple.objectSpan.endOffset,
          });
        }
      }

      // Propagate P4_has_time-span intervals onto temporal entities
      if (propSpec.id === "P4_has_time-span" && triple.objectKind === "ref") {
        const tsInterval = entityIntervals.get(triple.object);
        if (tsInterval && !entityIntervals.has(triple.subject)) {
          entityIntervals.set(triple.subject, tsInterval);
        }
      }
    }
  }

  // 4. Temporal anachronism checks (CRM4001)
  interface LifespanBounds {
    startKey: number;
    endKey: number;
    birthRaw?: string | undefined;
    deathRaw?: string | undefined;
    directRaw?: string | undefined;
  }
  const lifespans = new Map<string, LifespanBounds>();

  // Seed direct timespan on E21_Person if provided
  for (const ent of doc.entities) {
    if (lookupCrmClass(ent.className) && isCrmSubclassOf(ent.className, "E21_Person")) {
      const iv = entityIntervals.get(ent.id);
      if (iv) {
        lifespans.set(ent.id, {
          startKey: iv.startKey,
          endKey: iv.endKey,
          directRaw: iv.raw,
        });
      }
    }
  }

  // Collect E67_Birth (P98_brought_into_life) and E69_Death (P100_was_death_of) bounds
  for (const triple of doc.triples) {
    if (triple.objectKind !== "ref") continue;
    const propNorm = normalizeCrmIdentifier(triple.predicate);
    const subjClass = getEntityClass(triple.subject);
    const subjInterval = entityIntervals.get(triple.subject);
    if (!subjClass || !subjInterval) continue;

    if (propNorm === "P98_brought_into_life" && lookupCrmClass(subjClass) && isCrmSubclassOf(subjClass, "E67_Birth")) {
      const prev = lifespans.get(triple.object) ?? {
        startKey: -Infinity,
        endKey: Infinity,
      };
      lifespans.set(triple.object, {
        ...prev,
        startKey: subjInterval.startKey,
        birthRaw: subjInterval.raw,
      });
    } else if (
      propNorm === "P100_was_death_of" &&
      lookupCrmClass(subjClass) &&
      isCrmSubclassOf(subjClass, "E69_Death")
    ) {
      const prev = lifespans.get(triple.object) ?? {
        startKey: -Infinity,
        endKey: Infinity,
      };
      lifespans.set(triple.object, {
        ...prev,
        endKey: subjInterval.endKey,
        deathRaw: subjInterval.raw,
      });
    }
  }

  // Check activities carried out by / involving persons against their lifespans
  for (const triple of doc.triples) {
    if (triple.objectKind !== "ref") continue;
    const propNorm = normalizeCrmIdentifier(triple.predicate);
    if (!PARTICIPATION_PROPERTIES.has(propNorm)) continue;

    const activityInterval = entityIntervals.get(triple.subject);
    const personSpan = lifespans.get(triple.object);
    if (!activityInterval || !personSpan) continue;

    const subjClass = getEntityClass(triple.subject);
    if (!subjClass || !lookupCrmClass(subjClass) || !isCrmSubclassOf(subjClass, "E5_Event")) {
      continue;
    }

    if (activityInterval.endKey < personSpan.startKey || activityInterval.startKey > personSpan.endKey) {
      const lifespanDesc =
        personSpan.birthRaw && personSpan.deathRaw
          ? `${personSpan.birthRaw} .. ${personSpan.deathRaw}`
          : personSpan.birthRaw
            ? `${personSpan.birthRaw} ..`
            : personSpan.deathRaw
              ? `.. ${personSpan.deathRaw}`
              : (personSpan.directRaw ?? "unknown");

      diagnostics.push({
        code: CidocCrmErrorCode.TEMPORAL_ANACHRONISM.code,
        rule: CidocCrmErrorCode.TEMPORAL_ANACHRONISM.rule,
        severity: CidocCrmErrorCode.TEMPORAL_ANACHRONISM.severity,
        message: CidocCrmErrorCode.TEMPORAL_ANACHRONISM.message(
          triple.subject,
          activityInterval.raw,
          triple.object,
          lifespanDesc,
        ),
        startOffset: triple.span.startOffset,
        endOffset: triple.span.endOffset,
      });
    }
  }

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/cidoc-crm` WASM GLR CST.
 */
export function lintCidocCrmDocument(rootNode: GenericSyntaxNode, sourceText?: string): CidocCrmLintDiagnostic[] {
  const diagnostics: CidocCrmLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const doc = lowerCidocCrmCst(rootNode, sourceText);
  diagnostics.push(...lintCidocCrmAst(doc));
  return diagnostics;
}

/**
 * Parses and lints a raw CIDOC-CRM DSL string synchronously.
 */
export function lintCidocCrmSource(sourceText: string): CidocCrmLintDiagnostic[] {
  const doc = parseCidocCrmSource(sourceText);
  return lintCidocCrmAst(doc);
}
