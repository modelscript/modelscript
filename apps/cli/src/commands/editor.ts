// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { registerShutdownHandler } from "../util/signals.js";

export { getCompilerWorkerJs, getIndexHtml, getLspWorkerJs } from "@modelscript/editor-dev";

export const Editor: CommandModule = {
  command: "editor [lang]",
  describe: "Launch a lightweight single-language UI editor (or dual-editor grammar workbench when omitted)",
  builder: (yargs) =>
    yargs
      .positional("lang", {
        type: "string",
        describe: "Language ID or directory (e.g. olga, psse, fea, epanet) to open in lightweight UI editor mode",
      })
      .option("grammar", {
        type: "boolean",
        default: false,
        describe: "Launch the legacy dual-editor grammar-DSL workbench",
      })
      .option("port", {
        alias: "p",
        type: "number",
        describe: "Dev server port (default: 5179 for language editor, 3002 for grammar workbench)",
      })
      .option("file", {
        alias: "f",
        type: "string",
        describe: "Initial source file to load in language editor mode",
      })
      .option("mode", {
        alias: "m",
        type: "string",
        choices: ["workbench", "inspector", "artifact"] as const,
        describe: "Initial host mode (workbench | inspector | artifact)",
      })
      .option("theme", {
        alias: "t",
        type: "string",
        choices: ["dark", "light"] as const,
        describe: "Initial color theme (dark | light)",
      })
      .option("open", {
        type: "boolean",
        default: false,
        describe: "Open browser automatically",
      })
      .option("editor", {
        type: "boolean",
        default: false,
        describe: "Launch the full Editor web editor locked to this single language (?lang=<id>&single=1)",
      }),
  handler: async (argv) => {
    let editorDev: typeof import("@modelscript/editor-dev");
    try {
      editorDev = await import("@modelscript/editor-dev");
    } catch (err: unknown) {
      throw new CliError(
        "Failed to load '@modelscript/editor-dev'. Ensure workspace dependencies are installed and built.",
        {
          exitCode: 1,
          code: "EDITOR_DEV_UNAVAILABLE",
          cause: err,
        },
      );
    }

    try {
      await editorDev.runEditorServer({
        lang: typeof argv["lang"] === "string" ? argv["lang"] : undefined,
        grammar: Boolean(argv["grammar"]),
        port: typeof argv["port"] === "number" ? argv["port"] : undefined,
        file: typeof argv["file"] === "string" ? argv["file"] : undefined,
        mode:
          argv["mode"] === "workbench" || argv["mode"] === "inspector" || argv["mode"] === "artifact"
            ? argv["mode"]
            : undefined,
        theme: argv["theme"] === "dark" || argv["theme"] === "light" ? argv["theme"] : undefined,
        open: Boolean(argv["open"]),
        editor: Boolean(argv["editor"]),
        onShutdownCleanup: registerShutdownHandler,
      });
    } catch (err: unknown) {
      if (err instanceof CliError) throw err;
      throw new CliError(err instanceof Error ? err.message : String(err), {
        exitCode: 1,
        code: "EDITOR_LAUNCH_FAILED",
        cause: err,
      });
    }
  },
};
