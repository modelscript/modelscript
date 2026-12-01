// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type SshKeyAction = "list" | "add" | "delete";

interface SshKeyArgs {
  action?: string | undefined;
  target?: string | undefined;
  id?: string | undefined;
  keyId?: string | undefined;
  publicKey?: string | undefined;
  device?: string | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

function handleCommandError(err: unknown): void {
  if (err instanceof ApiError) {
    const codePart = err.code ? ` [${err.code}]` : "";
    console.error(`Error (${err.status}${codePart}): ${err.message}`);
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
}

function resolvePublicKeyInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes("\n") && !trimmed.includes("\0")) {
    const candidatePath = path.resolve(trimmed.replace(/^~(?=$|\/|\\)/, homedir()));
    if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
      return fs.readFileSync(candidatePath, "utf8").trim();
    }
  }
  return trimmed;
}

export const SshKeyCommand: CommandModule<Record<string, unknown>, SshKeyArgs> = {
  command: "ssh-key <action> [target]",
  describe: "Manage SSH/PEM public keys for account authentication",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: list | add | delete",
        choices: ["list", "add", "delete"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Public key numeric ID (for delete)",
      })
      .option("key-id", {
        type: "string",
        describe: "Key identifier string (for add)",
      })
      .option("public-key", {
        type: "string",
        describe: "Raw PEM/public key string or path to a public key file on disk (for add)",
      })
      .option("device", {
        type: "string",
        describe: "Human-readable device name (for add)",
      })
      .option("api-url", {
        type: "string",
        describe: "ModelScript API server URL",
      })
      .option("json", {
        type: "boolean",
        describe: "Output result as JSON",
        default: false,
      });
  },
  handler: async (args: ArgumentsCamelCase<SshKeyArgs>) => {
    const action = (args.action ?? "").toLowerCase() as SshKeyAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "list") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/auth/keys");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const keys = data.keys ?? [];
        if (keys.length === 0) {
          console.log("No SSH/public keys registered.");
          return;
        }
        console.log(`\nRegistered Public Keys (${keys.length}):\n`);
        console.log("ID".padEnd(8) + "KEY ID".padEnd(28) + "DEVICE".padEnd(20) + "CREATED");
        console.log("-".repeat(76));
        for (const k of keys) {
          const id = String(k.id).padEnd(8);
          const keyId = k.key_id_string.slice(0, 26).padEnd(28);
          const device = (k.device_name ?? "-").slice(0, 18).padEnd(20);
          const created = (k.created_at ?? "").slice(0, 10);
          console.log(`${id}${keyId}${device}${created}`);
        }
        console.log("");
        return;
      }

      if (action === "add") {
        const keyIdString = args.keyId?.trim();
        const rawPubKey = args.publicKey;
        if (!keyIdString || !rawPubKey || rawPubKey.trim().length === 0) {
          console.error("Error: --key-id and --public-key are required for 'msx ssh-key add'.");
          process.exitCode = 1;
          return;
        }
        const publicKeyPem = resolvePublicKeyInput(rawPubKey);
        if (!publicKeyPem) {
          console.error("Error: --public-key resolved to an empty key.");
          process.exitCode = 1;
          return;
        }

        const payload: ApiPaths["/api/v1/auth/keys"]["post"]["body"] = {
          key_id_string: keyIdString,
          public_key_pem: publicKeyPem,
        };
        if (args.device !== undefined) payload.device_name = args.device.trim();

        const data = await apiRequest(apiUrl, "post", "/api/v1/auth/keys", {
          body: payload,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`Added public key #${data.id} (${data.key_id_string}).`);
        return;
      }

      if (action === "delete") {
        const keyId = (args.target ?? args.id ?? "").trim();
        if (!keyId) {
          console.error("Error: Key <id> is required for 'msx ssh-key delete <id>'.");
          process.exitCode = 1;
          return;
        }
        const data = await apiRequest(apiUrl, "delete", "/api/v1/auth/keys/{id}", {
          params: { id: keyId },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`Deleted public key #${keyId}.`);
        return;
      }

      console.error(`Error: Unknown ssh-key action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err: unknown) {
      handleCommandError(err);
    }
  },
};
