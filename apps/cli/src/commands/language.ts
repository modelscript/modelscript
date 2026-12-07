// SPDX-License-Identifier: AGPL-3.0-or-later

import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  getRegistryDir,
  listAllLanguages,
  registerLanguageFromDirectory,
  unregisterLanguage,
} from "../util/language-registry.js";

export interface LanguageArgs {
  action: "list" | "register" | "unregister";
  target?: string | undefined;
}

export const Language: CommandModule<{}, LanguageArgs> = {
  command: "language <action> [target]",
  aliases: ["lang"],
  describe: "Manage registered language DSLs (list, register, unregister)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform: 'list', 'register', or 'unregister'",
        choices: ["list", "register", "unregister"],
        demandOption: true,
        type: "string",
      })
      .positional("target", {
        description: "Target directory (for register) or language ID (for unregister)",
        type: "string",
      }) as unknown as Argv<LanguageArgs>;
  },
  handler: async (args) => {
    const { action, target } = args;

    if (action === "list") {
      const { builtIn, userRegistered } = listAllLanguages();
      console.log("\n=== ModelScript Language Registry ===");
      console.log(`Registry Directory: ${getRegistryDir()}\n`);

      console.log("Built-in Languages:");
      for (const b of builtIn) {
        console.log(`  • ${b.name.padEnd(16)} [${b.id}]  extensions: ${b.extensions.join(", ")}`);
      }

      console.log("\nUser-Registered Languages:");
      if (userRegistered.length === 0) {
        console.log("  (None registered yet. Use 'msx language register <path>' or 'msx build --register')");
      } else {
        for (const u of userRegistered) {
          console.log(
            `  • ${u.name.padEnd(16)} [${u.id}]  extensions: ${u.extensions.join(", ")}  (wasm: ${u.wasmPath || "none"})`,
          );
        }
      }
      console.log("");
      return;
    }

    if (action === "register") {
      const targetDir = path.resolve(process.cwd(), target || ".");
      console.log(`Registering language from: ${targetDir}...`);
      try {
        const manifest = await registerLanguageFromDirectory(targetDir);
        console.log(
          `✔ Successfully registered language '${manifest.name}' [${manifest.id}] for extensions: ${manifest.extensions.join(", ")}`,
        );
        console.log(`  Installed at: ${path.join(getRegistryDir(), manifest.id)}`);
      } catch (err: unknown) {
        throw new CliError(`Failed to register language: ${err instanceof Error ? err.message : String(err)}`, {
          exitCode: 1,
          code: "LANGUAGE_REGISTER_FAILED",
          cause: err,
        });
      }
      return;
    }

    if (action === "unregister") {
      if (!target) {
        throw new CliError(
          "Error: Please specify the language ID to unregister (e.g. 'msx language unregister mylang').",
          {
            exitCode: 1,
            code: "MISSING_LANGUAGE_ID",
          },
        );
      }
      const success = unregisterLanguage(target);
      if (success) {
        console.log(`✔ Successfully unregistered language '${target}'.`);
      } else {
        console.warn(`Language '${target}' not found in user registry.`);
      }
      return;
    }
  },
};
