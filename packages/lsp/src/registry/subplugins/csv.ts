// SPDX-License-Identifier: AGPL-3.0-or-later

import csvLangFallback from "@modelscript/csv/language";
import { FIELD_NAMES as csvFieldNames, SYNTAX_NAMES as csvSyntaxNames } from "@modelscript/csv/parser";
import type { PluginCodeLensContext } from "../LanguageRegistry.js";
import { type CorePluginsOptions, type DocInput, docText, registerParserBackedPlugin } from "../core-plugin-helpers.js";

export function registerCsvCorePlugin(options: CorePluginsOptions): void {
  options.parserService?.registerSyntaxTables?.({
    csv: { syntaxNames: csvSyntaxNames, fieldNames: csvFieldNames },
  });

  registerParserBackedPlugin(options, {
    id: "csv",
    name: "CSV",
    extensions: [".csv"],
    languageDef: csvLangFallback,
    customHandlers: {
      codeLens: (_doc: DocInput, ctx?: PluginCodeLensContext) => ({
        appendUniversal: true,
        lenses: ctx?.flags?.["showSimulate"]
          ? [
              {
                range: ctx.headerRange ?? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                command: {
                  title: "📊 Plot CSV Telemetry Series",
                  command: "modelscript.openSimulationView",
                  arguments: [ctx?.uri ?? ""],
                },
              },
            ]
          : [],
      }),
      validate: async (doc: DocInput) => {
        const { lintCsv } = await import("@modelscript/csv/csv-parser");
        return lintCsv(docText(doc));
      },
    },
  });
}
