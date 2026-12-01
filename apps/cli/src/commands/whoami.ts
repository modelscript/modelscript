// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";
import { getToken } from "../util/auth.js";

interface WhoAmIArgs {
  apiUrl?: string | undefined;
  registry?: string | undefined;
  json?: boolean | undefined;
}

export const WhoAmI: CommandModule<{}, WhoAmIArgs> = {
  command: "whoami",
  describe: "Display information about the currently authenticated user",
  builder: (yargs) => {
    return yargs
      .option("api-url", {
        alias: ["r", "registry"],
        description: "ModelScript API URL to query against",
        type: "string",
      })
      .option("json", {
        description: "Output in JSON format",
        type: "boolean",
        default: false,
      });
  },
  handler: async (args) => {
    const token = getToken();
    if (!token) {
      if (args.json) {
        console.log(JSON.stringify({ authenticated: false, error: "Not logged in" }, null, 2));
      } else {
        console.error("Not logged in. Run 'msx login' to authenticate.");
      }
      process.exit(1);
    }

    const apiUrl = normalizeApiUrl(args.apiUrl || args.registry);

    let data: ApiPaths["/api/v1/auth/me"]["get"]["responses"][200];
    try {
      data = await apiRequest(apiUrl, "get", "/api/v1/auth/me");
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 401) {
          if (args.json) {
            console.log(JSON.stringify({ authenticated: false, error: "Session expired or invalid token" }, null, 2));
          } else {
            console.error("❌ Session expired or invalid token. Run 'msx login' to re-authenticate.");
          }
          process.exit(1);
        }
        console.error(`Failed to fetch user profile: ${e.message}`);
        process.exit(1);
      }
      console.error(`Error connecting to registry at ${apiUrl}: ${(e as Error).message}`);
      process.exit(1);
    }

    const user = data.user;
    if (!user) {
      console.error("Failed to fetch user profile: missing user payload");
      process.exit(1);
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            authenticated: true,
            registry: apiUrl,
            user,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`👤 Username:    ${user.username}`);
    if (user.display_name) {
      console.log(`📛 Name:        ${user.display_name}`);
    }
    console.log(`📧 Email:       ${user.email}`);
    console.log(`🏷️  Role:        ${user.role || "user"}`);
    console.log(`🔐 2FA:         ${user.totp_enabled ? "Enabled" : "Disabled"}`);
    console.log(`🌐 Registry:    ${apiUrl}`);
  },
};
