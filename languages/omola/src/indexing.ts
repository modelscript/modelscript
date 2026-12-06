// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/omola — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes OMOLA (1989, Lund University) models (.om, .omola) into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseOmola } from "./parser/index.js";

export const omolaIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".om") || lower.endsWith(".omola")) {
      return true;
    }
    if (!text) return false;
    return /\bISA\b/.test(text) && (/\bVARIABLE\b/.test(text) || /\bEQUATION\b/.test(text));
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseOmola(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    if (program.classes.length === 0) {
      ctx.addSymbol(
        "OmolaModel",
        "Package",
        null,
        0,
        ctx.text.length,
        { empty: true },
        { ruleName: "Program", namePath: "OmolaModel" },
      );
      return;
    }

    for (const cls of program.classes) {
      const classId = ctx.addSymbol(
        cls.name,
        "Class",
        null,
        cls.span.startOffset,
        cls.span.endOffset,
        {
          ...(cls.superClass !== undefined ? { superClass: cls.superClass } : {}),
          parameterCount: cls.parameters.length,
          variableCount: cls.variables.length,
          terminalCount: cls.terminals.length,
          equationCount: cls.equations.length,
        },
        {
          ruleName: "ClassDecl",
          namePath: cls.name,
          ...(cls.superClass !== undefined ? { inherits: [cls.superClass] } : {}),
        },
      );

      for (const param of cls.parameters) {
        ctx.addSymbol(
          param.name,
          "Constant",
          classId,
          param.span.startOffset,
          param.span.endOffset,
          {
            kind: "PARAMETER",
            ...(param.baseType !== undefined ? { baseType: param.baseType } : {}),
            ...(param.value !== undefined ? { value: param.value } : {}),
          },
          { ruleName: "ParameterDecl", namePath: `${cls.name}.${param.name}` },
        );
      }

      for (const terminal of cls.terminals) {
        ctx.addSymbol(
          terminal.name,
          "Property",
          classId,
          terminal.span.startOffset,
          terminal.span.endOffset,
          {
            kind: "TERMINAL",
            causality: terminal.causality,
            ...(terminal.baseType !== undefined ? { baseType: terminal.baseType } : {}),
          },
          { ruleName: "TerminalDecl", namePath: `${cls.name}.${terminal.name}` },
        );
      }

      for (const variable of cls.variables) {
        ctx.addSymbol(
          variable.name,
          "Variable",
          classId,
          variable.span.startOffset,
          variable.span.endOffset,
          {
            kind: "VARIABLE",
            variability: variable.variability,
            ...(variable.baseType !== undefined ? { baseType: variable.baseType } : {}),
            ...(variable.startValue !== undefined ? { startValue: variable.startValue } : {}),
          },
          { ruleName: "VariableDecl", namePath: `${cls.name}.${variable.name}` },
        );
      }

      for (const comp of cls.components) {
        ctx.addSymbol(
          comp.name,
          "Field",
          classId,
          comp.span.startOffset,
          comp.span.endOffset,
          {
            kind: "COMPONENT",
            typeName: comp.typeName,
          },
          { ruleName: "ComponentDecl", namePath: `${cls.name}.${comp.name}` },
        );
      }

      for (let idx = 0; idx < cls.events.length; idx++) {
        const evt = cls.events[idx]!;
        const evtName = evt.name ?? `event_${idx + 1}`;
        ctx.addSymbol(
          evtName,
          "Event",
          classId,
          evt.span.startOffset,
          evt.span.endOffset,
          {
            kind: "EVENT",
            condition: evt.rawCondition,
          },
          { ruleName: "EventDecl", namePath: `${cls.name}.${evtName}` },
        );
      }
    }
  },
};
