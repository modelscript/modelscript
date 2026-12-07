// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/zener — UnifiedWorkspace File Indexer.
 */

import type { DslIndexFileContext } from "@modelscript/dsl";
import { evaluateZener } from "./evaluator.js";

function deriveName(uri: string): string {
  const filename = uri.split("/").pop() ?? "board.zen";
  return filename.replace(/\.zen$/i, "");
}

export function canIndexZenerFile(uri: string, text = ""): boolean {
  if (/\.zen$/i.test(uri)) return true;
  return /^\s*(?:load\s*\(|(?:Resistor|Capacitor|Component|Module|Power|Ground|Net)\s*\()/m.test(text);
}

export function indexZenerFile(ctx: DslIndexFileContext): void {
  const title = deriveName(ctx.uri);
  const elab = evaluateZener(ctx.text, { moduleName: title });
  ctx.setParsedModel(elab);

  const rootId = ctx.addSymbol(
    title,
    "Package",
    null,
    0,
    ctx.text.length,
    { language: "zener", componentCount: elab.components.length, netCount: elab.nets.length },
    { ruleName: "zener_file", namePath: title },
  );

  for (const fn of elab.functions) {
    ctx.addSymbol(
      fn.name,
      "Function",
      rootId,
      0,
      ctx.text.length,
      { language: "zener", params: fn.params },
      { ruleName: "zener_function", namePath: `${title}.${fn.name}` },
    );
  }

  for (const comp of elab.components) {
    ctx.addSymbol(
      comp.refDes,
      "Component",
      rootId,
      0,
      ctx.text.length,
      { language: "zener", kind: comp.kind, footprint: comp.footprint },
      { ruleName: "zener_component", namePath: `${title}.${comp.refDes}` },
    );
  }
}
