// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type PkgAdminAction =
  | "collaborators"
  | "add-collaborator"
  | "rm-collaborator"
  | "transfer"
  | "transfers"
  | "accept-transfer"
  | "cancel-transfer";

interface PkgAdminArgs {
  action?: string | undefined;
  target?: string | undefined;
  subtarget?: string | undefined;
  pkg?: string | undefined;
  transferId?: string | undefined;
  username?: string | undefined;
  userId?: number | string | undefined;
  permission?: string | undefined;
  to?: string | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

type AddCollaboratorBody = ApiPaths["/api/v1/libraries/{name}/collaborators"]["post"]["body"];
type CollaboratorPermission = NonNullable<AddCollaboratorBody["permission"]>;

const VALID_PERMISSIONS: readonly CollaboratorPermission[] = ["admin", "write", "read"];

function parsePermission(raw: string | undefined): CollaboratorPermission | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if ((VALID_PERMISSIONS as readonly string[]).includes(trimmed)) {
    return trimmed as CollaboratorPermission;
  }
  throw new Error(`Invalid permission '${trimmed}'. Expected one of: ${VALID_PERMISSIONS.join(", ")}.`);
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

/**
 * Splits a package identifier into optional `@scope` and `name` segments so
 * scoped packages (`@scope/name`) route to `/{scope}/{name}/...` templates
 * without breaking `/` separators during `encodeURIComponent` interpolation.
 */
function splitPackageName(pkg: string): { scope?: string; name: string } {
  const segments = pkg
    .trim()
    .split("/")
    .filter((segment) => segment.length > 0);
  if (segments.length >= 2) {
    return {
      scope: segments[0]!,
      name: segments.slice(1).join("/"),
    };
  }
  return { name: segments[0] ?? pkg.trim() };
}

export const PkgAdminCommand: CommandModule<Record<string, unknown>, PkgAdminArgs> = {
  command: "pkg-admin <action> [target] [subtarget]",
  describe: "Manage package collaborators and package ownership transfers",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe:
          "Action to perform: collaborators | add-collaborator | rm-collaborator | transfer | transfers | accept-transfer | cancel-transfer",
        choices: [
          "collaborators",
          "add-collaborator",
          "rm-collaborator",
          "transfer",
          "transfers",
          "accept-transfer",
          "cancel-transfer",
        ] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Package name (e.g. Modelica or @scope/pkg) or transfer ID",
      })
      .positional("subtarget", {
        type: "string",
        describe: "Collaborator user ID (for rm-collaborator)",
      })
      .option("username", {
        type: "string",
        describe: "Collaborator username (for add-collaborator)",
      })
      .option("user-id", {
        type: "number",
        describe: "Collaborator numeric user ID (for add-collaborator)",
      })
      .option("permission", {
        type: "string",
        describe: "Collaborator permission: admin | write | read (for add-collaborator)",
      })
      .option("to", {
        type: "string",
        describe: "Target username to transfer package ownership to (for transfer)",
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
  handler: async (args: ArgumentsCamelCase<PkgAdminArgs>) => {
    const action = (args.action ?? "").toLowerCase() as PkgAdminAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "transfers") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/libraries/transfers/pending");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const transfers = data.transfers ?? [];
        if (transfers.length === 0) {
          console.log("No pending package ownership transfers.");
          return;
        }
        console.log(`\nPending Package Transfers (${transfers.length}):\n`);
        console.log("ID".padEnd(8) + "PACKAGE".padEnd(28) + "FROM".padEnd(16) + "TO".padEnd(16) + "STATUS");
        console.log("-".repeat(78));
        for (const tr of transfers) {
          const id = String(tr.id).padEnd(8);
          const pkg = tr.package_name.slice(0, 26).padEnd(28);
          const from = (tr.from_username ?? String(tr.from_user_id)).slice(0, 14).padEnd(16);
          const to = (tr.to_username ?? String(tr.to_user_id)).slice(0, 14).padEnd(16);
          console.log(`${id}${pkg}${from}${to}${tr.status}`);
        }
        console.log("");
        return;
      }

      if (action === "accept-transfer" || action === "cancel-transfer") {
        const transferId = (args.target ?? args.transferId ?? "").trim();
        if (!transferId) {
          console.error(`Error: <transferId> is required for 'msx pkg-admin ${action} <transferId>'.`);
          process.exitCode = 1;
          return;
        }
        const data =
          action === "accept-transfer"
            ? await apiRequest(apiUrl, "post", "/api/v1/libraries/transfers/{id}/accept", {
                params: { id: transferId },
              })
            : await apiRequest(apiUrl, "post", "/api/v1/libraries/transfers/{id}/cancel", {
                params: { id: transferId },
              });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(data.message);
        return;
      }

      const rawPkg = (args.target ?? args.pkg ?? "").trim();
      if (!rawPkg) {
        console.error(`Error: Package <pkg> is required for 'msx pkg-admin ${action}'.`);
        process.exitCode = 1;
        return;
      }
      const pkgParts = splitPackageName(rawPkg);

      if (action === "collaborators") {
        const data = pkgParts.scope
          ? await apiRequest(apiUrl, "get", "/api/v1/libraries/{scope}/{name}/collaborators", {
              params: { scope: pkgParts.scope, name: pkgParts.name },
            })
          : await apiRequest(apiUrl, "get", "/api/v1/libraries/{name}/collaborators", {
              params: { scope: "", name: pkgParts.name },
            });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const collaborators = data.collaborators ?? [];
        if (collaborators.length === 0) {
          console.log(`No collaborators found for package '${data.package}'.`);
          return;
        }
        console.log(`\nCollaborators for ${data.package} (${collaborators.length}):\n`);
        console.log("USER ID".padEnd(10) + "USERNAME".padEnd(24) + "PERMISSION".padEnd(14) + "ADDED");
        console.log("-".repeat(64));
        for (const c of collaborators) {
          const userId = String(c.user_id).padEnd(10);
          const username = (c.username ?? "-").slice(0, 22).padEnd(24);
          const perm = c.permission.padEnd(14);
          const added = (c.created_at ?? "").slice(0, 10);
          console.log(`${userId}${username}${perm}${added}`);
        }
        console.log("");
        return;
      }

      if (action === "add-collaborator") {
        const username = args.username?.trim();
        const userId = args.userId !== undefined ? Number(args.userId) : undefined;
        if (!username && (userId === undefined || Number.isNaN(userId))) {
          console.error("Error: --username or --user-id is required for 'msx pkg-admin add-collaborator <pkg>'.");
          process.exitCode = 1;
          return;
        }
        const permission = parsePermission(args.permission);
        const body: AddCollaboratorBody = {};
        if (username) body.username = username;
        if (userId !== undefined && !Number.isNaN(userId)) body.userId = userId;
        if (permission !== undefined) body.permission = permission;

        const data = pkgParts.scope
          ? await apiRequest(apiUrl, "post", "/api/v1/libraries/{scope}/{name}/collaborators", {
              params: { scope: pkgParts.scope, name: pkgParts.name },
              body,
            })
          : await apiRequest(apiUrl, "post", "/api/v1/libraries/{name}/collaborators", {
              params: { scope: "", name: pkgParts.name },
              body,
            });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(data.message);
        return;
      }

      if (action === "rm-collaborator") {
        const rawUserId =
          args.subtarget !== undefined
            ? String(args.subtarget).trim()
            : args.userId !== undefined
              ? String(args.userId).trim()
              : "";
        if (!rawUserId) {
          console.error("Error: <userId> is required for 'msx pkg-admin rm-collaborator <pkg> <userId>'.");
          process.exitCode = 1;
          return;
        }
        const data = pkgParts.scope
          ? await apiRequest(apiUrl, "delete", "/api/v1/libraries/{scope}/{name}/collaborators/{userId}", {
              params: { scope: pkgParts.scope, name: pkgParts.name, userId: rawUserId },
            })
          : await apiRequest(apiUrl, "delete", "/api/v1/libraries/{name}/collaborators/{userId}", {
              params: { scope: "", name: pkgParts.name, userId: rawUserId },
            });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(data.message);
        return;
      }

      if (action === "transfer") {
        const targetUsername = args.to?.trim();
        if (!targetUsername) {
          console.error("Error: --to <username> is required for 'msx pkg-admin transfer <pkg>'.");
          process.exitCode = 1;
          return;
        }
        const data = pkgParts.scope
          ? await apiRequest(apiUrl, "post", "/api/v1/libraries/{scope}/{name}/transfer-ownership", {
              params: { scope: pkgParts.scope, name: pkgParts.name },
              body: { targetUsername },
            })
          : await apiRequest(apiUrl, "post", "/api/v1/libraries/{name}/transfer-ownership", {
              params: { scope: "", name: pkgParts.name },
              body: { targetUsername },
            });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(
          `Initiated ownership transfer #${data.transferId} for '${data.package}' to '${data.toUser}' (${data.status}).`,
        );
        return;
      }

      console.error(`Error: Unknown pkg-admin action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err: unknown) {
      handleCommandError(err);
    }
  },
};
