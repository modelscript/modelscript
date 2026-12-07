// SPDX-License-Identifier: AGPL-3.0-or-later

import { Context } from "@modelscript/modelica/context";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { NodeFileSystem } from "../util/filesystem.js";
import { ensureModelicaParser } from "../util/parser-bootstrap.js";

/** CLI arguments for the `msx instantiate` command. */
interface InstantiateArgs {
  /** Fully-qualified name of the Modelica class to instantiate. */
  name: string;
  /** File or library paths to load into the compilation context. */
  paths: string[];
}

/**
 * `msx instantiate <name> <paths...>` CLI command module for instantiating a Modelica class
 * and dumping its resolved structural AST representation as JSON.
 */
export const Instantiate: CommandModule<{}, InstantiateArgs> = {
  command: "instantiate <name> <paths...>",
  describe: "Instantiate and query AST structure of a Modelica model",
  builder: (yargs) => {
    return yargs
      .positional("name", {
        demandOption: true,
        description: "name of class to instantiate",
        type: "string",
      })
      .positional("paths", {
        array: true,
        demandOption: true,
        description: "path of library and module to load",
        type: "string",
      });
  },
  handler: async (args) => {
    await ensureModelicaParser();
    const context = Context.createBatch(new NodeFileSystem());

    // Build mapping from absolute resolved paths to user-provided paths
    const pathMap = new Map<string, string>();
    for (const p of args.paths) {
      pathMap.set(path.resolve(p), p);
    }

    for (const p of args.paths) await context.addLibrary(p);
    const instance = context.query(args.name);
    if (!instance) {
      throw new CliError(`'${args.name}' not found`, {
        exitCode: 1,
        code: "MODEL_NOT_FOUND",
        details: { model: args.name },
      });
    }

    // Output
    const json = JSON.stringify(instance, null, 2);
    console.log(json);
  },
};
