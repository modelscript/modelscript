// SPDX-License-Identifier: AGPL-3.0-or-later

import { createInterface } from "node:readline";
import type { Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiFetchJson, apiRequest, normalizeApiUrl } from "../util/api-client.js";
import { saveApiUrl, saveHostAuth, saveToken, validateRegistryUrl } from "../util/auth.js";
import { CliError } from "../util/cli-error.js";

interface LoginArgs {
  email?: string | undefined;
  password?: string | undefined;
  token?: string | undefined;
  otp?: string | undefined;
  apiUrl?: string | undefined;
  registry?: string | undefined;
  host?: string | undefined;
}

function prompt(question: string, hidden = false): Promise<string> {
  if (hidden && process.stdin.isTTY) {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    return new Promise((resolve) => {
      let input = "";
      const onData = (ch: string) => {
        if (ch === "\n" || ch === "\r" || ch === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(input);
        } else if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.exit(1);
        } else if (ch === "\u007f" || ch === "\b") {
          if (input.length > 0) {
            input = input.slice(0, -1);
            process.stdout.write("\b \b");
          }
        } else {
          input += ch;
          process.stdout.write("*");
        }
      };
      stdin.on("data", onData);
    });
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export const Login: CommandModule<{}, LoginArgs> = {
  command: "login",
  describe:
    "Log in to the ModelScript Package Registry or an external ALM host (DOORS Next, Jama, Codebeamer, Polarion, Jira)",
  builder: (yargs) => {
    return yargs
      .option("host", {
        alias: "H",
        description: "External ALM host to store credentials for (e.g. 'elm.corp.com', 'corp.atlassian.net')",
        type: "string",
      })
      .option("email", {
        alias: "e",
        description: "Email address",
        type: "string",
      })
      .option("password", {
        alias: "p",
        description: "Password (recommended only in non-interactive/automated environments)",
        type: "string",
      })
      .option("token", {
        alias: "t",
        description: "Authenticate directly with a personal access token or API token",
        type: "string",
      })
      .option("otp", {
        description: "Two-factor authentication code (TOTP or backup recovery code)",
        type: "string",
      })
      .option("api-url", {
        alias: ["r", "registry"],
        description: "ModelScript API URL",
        type: "string",
      }) as unknown as Argv<LoginArgs>;
  },
  handler: async (args) => {
    // Host-scoped ALM credential login
    if (args.host) {
      const normalizedHost = args.host
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .trim();
      let token = args.token;
      const username = args.email;
      const password = args.password;
      if (!token && !password) {
        token = await prompt(`API Token / PAT for ${normalizedHost}: `, true);
      }
      saveHostAuth(normalizedHost, {
        token: token || undefined,
        username: username || undefined,
        password: password || undefined,
      });
      console.log(`✅ Saved credentials for ALM host '${normalizedHost}' in ~/.modelscript/credentials.json`);
      return;
    }

    const resolvedApiArg = args.apiUrl || args.registry;
    const apiUrl = resolvedApiArg ? validateRegistryUrl(resolvedApiArg) : normalizeApiUrl();
    if (resolvedApiArg) {
      saveApiUrl(apiUrl);
    }

    // Direct token authentication
    if (args.token) {
      try {
        const data = await apiRequest(apiUrl, "get", "/api/v1/auth/me", {
          token: args.token,
        });
        saveToken(args.token);
        console.log(`✅ Logged in as ${data.user?.username} (${data.user?.email})`);
        console.log(`🌐 Registry: ${apiUrl}`);
        return;
      } catch (e) {
        if (e instanceof ApiError) {
          throw new CliError(`Invalid token: ${e.message}`, {
            exitCode: 1,
            code: e.code ?? "AUTH_FAILED",
            cause: e,
          });
        }
        throw new CliError(`Error connecting to registry at ${apiUrl}: ${(e as Error).message}`, {
          exitCode: 1,
          code: "NETWORK_ERROR",
          cause: e,
        });
      }
    }

    // Interactive credentials prompt
    const email = args.email || (await prompt("Email: "));
    const password = args.password || (await prompt("Password: ", true));

    if (!email || !password) {
      throw new CliError("Email and password are required.", {
        exitCode: 1,
        code: "INVALID_ARGUMENTS",
      });
    }

    let data: ApiPaths["/api/v1/auth/login"]["post"]["responses"][200];
    try {
      data = await apiRequest(apiUrl, "post", "/api/v1/auth/login", {
        token: "",
        body: { email, password },
      });
    } catch (e) {
      if (e instanceof ApiError) {
        throw new CliError(`Login failed: ${e.message}`, {
          exitCode: 1,
          code: e.code ?? "AUTH_FAILED",
          cause: e,
        });
      }
      throw new CliError(`Error connecting to registry at ${apiUrl}: ${(e as Error).message}`, {
        exitCode: 1,
        code: "NETWORK_ERROR",
        cause: e,
      });
    }

    // Handle 2FA challenge if required
    if (data.requires2FA) {
      console.log("🔐 Two-Factor Authentication required.");
      const code = args.otp || (await prompt("Enter 6-digit authenticator or backup recovery code: "));
      if (!code) {
        throw new CliError("Authentication code required.", {
          exitCode: 1,
          code: "INVALID_ARGUMENTS",
        });
      }

      try {
        const sessionData = await apiFetchJson<{
          token?: string;
          user?: { username?: string; email?: string };
        }>(apiUrl, "/api/v1/auth/2fa/challenge", {
          method: "POST",
          body: JSON.stringify({ tempToken: data.tempToken ?? "", code }),
          token: "",
        });
        saveToken(sessionData.token ?? "");
        console.log(`✅ Logged in as ${sessionData.user?.username} (${sessionData.user?.email})`);
        console.log(`🌐 Registry: ${apiUrl}`);
        return;
      } catch (e) {
        if (e instanceof ApiError) {
          throw new CliError(`Verification failed: ${e.message}`, {
            exitCode: 1,
            code: e.code ?? "AUTH_FAILED",
            cause: e,
          });
        }
        throw new CliError(`Error connecting to registry at ${apiUrl}: ${(e as Error).message}`, {
          exitCode: 1,
          code: "NETWORK_ERROR",
          cause: e,
        });
      }
    }

    saveToken(data.token ?? "");
    console.log(`✅ Logged in as ${data.user?.username} (${data.user?.email})`);
    console.log(`🌐 Registry: ${apiUrl}`);
  },
};
