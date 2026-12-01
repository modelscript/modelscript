// SPDX-License-Identifier: AGPL-3.0-or-later

import { loadCliEnterpriseModule } from "../ee-loader.js";

export const ENTERPRISE_CLI_COMMANDS = new Set([
  "autosar",
  "plcopen",
  "oslc",
  "reqif",
  "ddp",
  "simulink",
  "gtsuite",
  "adams",
  "easy5",
  "rocets",
  "aspen",
  "olga",
  "relap5",
  "eclipse",
  "psse",
  "pslf",
  "powerfactory",
  "pf",
  "dossier",
  "gatekeeper",
  "dhf",
]);

export class EnterpriseEntitlementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnterpriseEntitlementError";
  }
}

let throwByDefault = false;

export function setEnterpriseEntitlementThrowMode(enabled: boolean): void {
  throwByDefault = enabled;
}

export async function enforceEnterpriseCliEntitlement(
  commandSpec: string | readonly string[],
  options: { throwOnError?: boolean } = {},
): Promise<void> {
  const rawCmd = Array.isArray(commandSpec) ? String(commandSpec[0] ?? "") : String(commandSpec);
  const subcommand = rawCmd.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!ENTERPRISE_CLI_COMMANDS.has(subcommand)) {
    return;
  }

  const shouldThrow = options.throwOnError ?? throwByDefault;
  const fail = (msg: string): never => {
    if (shouldThrow) {
      throw new EnterpriseEntitlementError(msg);
    }
    console.error(msg);
    process.exit(1);
  };

  const editionEnv = (process.env["MSX_EDITION"] || "").toLowerCase().trim();
  if (editionEnv === "ce" || editionEnv === "community") {
    fail(
      `[Enterprise Edition Required] 'msx ${subcommand}' is an Enterprise Edition feature and is disabled when MSX_EDITION=ce.`,
    );
  }

  const eeMod = await loadCliEnterpriseModule();
  if (eeMod) {
    if (typeof eeMod.verifyEnterpriseCliCommand === "function") {
      const check = eeMod.verifyEnterpriseCliCommand(subcommand);
      if (!check.allowed) {
        fail(`[Enterprise License Required] ${check.reason ?? "License check failed."}`);
      }
    }
    return;
  }

  fail(
    `[Enterprise Edition Required] 'msx ${subcommand}' requires ModelScript Enterprise Edition (@modelscript/ee), which is disabled or not included in this distribution.`,
  );
}
