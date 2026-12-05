// SPDX-License-Identifier: AGPL-3.0-or-later

import lasLangFallback from "@modelscript/las/language";
import { FIELD_NAMES as lasFieldNames, SYNTAX_NAMES as lasSyntaxNames } from "@modelscript/las/parser";
import { type CorePluginsOptions, docText, registerParserBackedPlugin } from "../core-plugin-helpers.js";

export function registerLasCorePlugin(options: CorePluginsOptions): void {
  options.parserService?.registerSyntaxTables?.({
    las: { syntaxNames: lasSyntaxNames, fieldNames: lasFieldNames },
  });

  registerParserBackedPlugin(options, {
    id: "las",
    name: "LAS Well Log",
    extensions: [".las"],
    languageDef: lasLangFallback,
    customHandlers: {
      validate: async (doc: { getText?(): string } | string) => {
        const { lintLas } = await import("@modelscript/las/las-parser");
        return lintLas(docText(doc));
      },
    },
  });
}
