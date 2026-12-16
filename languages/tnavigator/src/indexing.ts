// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseTNavigator } from "./parser/tnavigator-parser.js";
import type { TNavigatorDeck } from "./types.js";

/**
 * Declarative multi-file workspace indexer for RFD tNavigator decks (.tnav, .data, .dat, .inc).
 */
export function canIndexTNavigator(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".tnav")) return true;
  if (lower.endsWith(".data") || lower.endsWith(".inc")) {
    if (!text) return true;
    return /\b(ARITHMETIC|USER_FUNCTION|UNCERTAINTY|HM_PARAMETER|HM_OBJECTIVE|PYTHON_SCRIPT|RUNSPEC|DIMENS|WELSPECS)\b/i.test(
      text,
    );
  }
  if (lower.endsWith(".dat") && text) {
    return /\b(ARITHMETIC|USER_FUNCTION|UNCERTAINTY|HM_PARAMETER|HM_OBJECTIVE|PYTHON_SCRIPT|RUNSPEC|DIMENS|WELSPECS|COMPDAT|SWOF|PVDO)\b/i.test(
      text,
    );
  }
  return false;
}

export function indexTNavigatorDocument(ctx: DslIndexFileContext): void {
  const { uri, text } = ctx;
  try {
    const deck = parseTNavigator(text, uri);
    ctx.setParsedModel(deck);

    const ecl = deck.eclipse;
    const rootName = ecl.title || "TNavigatorReservoirModel";
    const rootId = ctx.addSymbol(
      rootName,
      "package",
      null,
      0,
      text.length,
      {
        units: ecl.units,
        startDate: ecl.startDate,
        dimensions: ecl.dimensions,
        uncertaintyCount: deck.uncertaintyParams.length,
        hmObjectiveCount: deck.hmObjectives.length,
        arithmeticCount: deck.arithmeticBlocks.length,
        userFunctionCount: deck.userFunctions.length,
        workflowCount: deck.workflowScripts.length,
      },
      { ruleName: "tnavigator_symbol", namePath: rootName },
    );

    if (ecl.grid) {
      const start = ecl.grid.range?.startOffset ?? 0;
      const end = ecl.grid.range?.endOffset ?? 50;
      ctx.addSymbol(
        "ReservoirGrid",
        "struct",
        rootId,
        start,
        end,
        {
          nx: ecl.dimensions.nx,
          ny: ecl.dimensions.ny,
          nz: ecl.dimensions.nz,
          poro: ecl.grid.poro,
          permX: ecl.grid.permX,
        },
        { ruleName: "tnavigator_symbol", namePath: "ReservoirGrid" },
      );
    }

    if (ecl.props) {
      const start = ecl.props.range?.startOffset ?? 0;
      const end = ecl.props.range?.endOffset ?? 50;
      ctx.addSymbol(
        "PVT_Props",
        "class",
        rootId,
        start,
        end,
        {
          pvdoEntries: ecl.props.pvdo.length,
          swofEntries: ecl.props.swof.length,
        },
        { ruleName: "tnavigator_symbol", namePath: "PVT_Props" },
      );
    }

    for (const [name, well] of ecl.wells) {
      const start = well.range?.startOffset ?? 0;
      const end = well.range?.endOffset ?? 50;
      ctx.addSymbol(
        name,
        "component",
        rootId,
        start,
        end,
        {
          preferredPhase: well.preferredPhase,
          completions: well.completions.length,
          isProducer: Boolean(well.productionControl),
          isInjector: Boolean(well.injectionControl),
        },
        { ruleName: "tnavigator_symbol", namePath: name },
      );
    }

    for (const param of deck.uncertaintyParams) {
      const start = param.range?.startOffset ?? 0;
      const end = param.range?.endOffset ?? 50;
      ctx.addSymbol(
        param.name,
        "parameter",
        rootId,
        start,
        end,
        {
          targetProperty: param.targetProperty,
          distribution: param.distribution,
          min: param.min,
          max: param.max,
        },
        { ruleName: "tnavigator_uncertainty", namePath: param.name },
      );
    }

    for (const obj of deck.hmObjectives) {
      const start = obj.range?.startOffset ?? 0;
      const end = obj.range?.endOffset ?? 50;
      ctx.addSymbol(
        obj.name,
        "field",
        rootId,
        start,
        end,
        {
          metric: obj.metric,
          wellName: obj.wellName,
          observedValue: obj.observedValue,
          weight: obj.weight,
        },
        { ruleName: "tnavigator_hm_objective", namePath: obj.name },
      );
    }

    for (const fn of deck.userFunctions) {
      const start = fn.range?.startOffset ?? 0;
      const end = fn.range?.endOffset ?? 50;
      ctx.addSymbol(
        fn.name,
        "function",
        rootId,
        start,
        end,
        {
          args: fn.args,
          body: fn.body,
        },
        { ruleName: "tnavigator_user_function", namePath: fn.name },
      );
    }
  } catch {
    // Ignore partial parse errors during workspace indexing
  }
}

export function getTNavigatorDeck(workspace: UnifiedWorkspace, uri: string): TNavigatorDeck | undefined {
  return workspace.getParsedModel<TNavigatorDeck>(uri);
}
