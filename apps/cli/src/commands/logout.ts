// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Argv, CommandModule } from "yargs";
import { apiRequest, normalizeApiUrl } from "../util/api-client.js";
import { clearHostAuth, clearToken, getToken } from "../util/auth.js";

interface LogoutArgs {
  apiUrl?: string | undefined;
  registry?: string | undefined;
  host?: string | undefined;
  all?: boolean | undefined;
}

export const Logout: CommandModule<{}, LogoutArgs> = {
  command: "logout",
  describe: "Log out from the ModelScript Package Registry or an external ALM host",
  builder: (yargs) => {
    return yargs
      .option("host", {
        alias: "H",
        description: "External ALM host to remove stored credentials for",
        type: "string",
      })
      .option("api-url", {
        alias: ["r", "registry"],
        description: "ModelScript API URL to log out from",
        type: "string",
      })
      .option("all", {
        description: "Clear all saved registry preferences and credentials",
        type: "boolean",
        default: false,
      }) as unknown as Argv<LogoutArgs>;
  },
  handler: async (args) => {
    if (args.host) {
      const normalizedHost = args.host
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .trim();
      const removed = clearHostAuth(normalizedHost);
      console.log(
        removed
          ? `✅ Cleared credentials for ALM host '${normalizedHost}'.`
          : `No stored credentials for '${normalizedHost}'.`,
      );
      return;
    }

    const token = getToken();
    if (!token) {
      console.log("You are not logged in.");
      return;
    }

    const apiUrl = normalizeApiUrl(args.apiUrl || args.registry);

    // Optionally notify server to invalidate session cookie/token if reachable
    try {
      await apiRequest(apiUrl, "post", "/api/v1/auth/logout", {
        headers: { "Content-Type": "application/json" },
      }).catch(() => {});
    } catch {
      // Ignore network errors on logout
    }

    clearToken();
    console.log("✅ Logged out successfully.");
  },
};
