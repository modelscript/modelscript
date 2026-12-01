// SPDX-License-Identifier: AGPL-3.0-or-later

import { createInterface } from "node:readline";
import type { Argv, CommandModule } from "yargs";
import { getApiUrl, saveApiUrl, saveHostAuth, saveToken } from "../util/auth.js";

interface LoginArgs {
  email?: string | undefined;
  password?: string | undefined;
  token?: string | undefined;
  otp?: string | undefined;
  apiUrl?: string | undefined;
  registry?: string | undefined;
  host?: string | undefined;
}

interface AuthResponsePayload {
  error?: string | undefined;
  token?: string | undefined;
  requires2FA?: boolean | undefined;
  tempToken?: string | undefined;
  user?:
    | {
        username?: string | undefined;
        email?: string | undefined;
      }
    | undefined;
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
        description: "Email address or username",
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
    const apiUrl = (resolvedApiArg || getApiUrl()).replace(/\/+$/, "");
    if (resolvedApiArg) {
      saveApiUrl(apiUrl);
    }

    // Direct token authentication
    if (args.token) {
      try {
        const res = await fetch(`${apiUrl}/api/v1/auth/me`, {
          headers: {
            Authorization: `Bearer ${args.token}`,
            Accept: "application/json",
          },
        });

        if (!res.ok) {
          console.error(`Invalid token: ${res.statusText}`);
          process.exit(1);
        }

        const data = (await res.json()) as AuthResponsePayload;
        saveToken(args.token);
        console.log(`✅ Logged in as ${data.user?.username} (${data.user?.email})`);
        console.log(`🌐 Registry: ${apiUrl}`);
        return;
      } catch (e) {
        console.error(`Error connecting to registry at ${apiUrl}: ${(e as Error).message}`);
        process.exit(1);
      }
    }

    // Interactive credentials prompt
    const email = args.email || (await prompt("Email: "));
    const password = args.password || (await prompt("Password: ", true));

    if (!email || !password) {
      console.error("Email and password are required.");
      process.exit(1);
    }

    try {
      const res = await fetch(`${apiUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });

      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as AuthResponsePayload;
        console.error(`Login failed: ${data.error || res.statusText}`);
        process.exit(1);
      }

      const data = (await res.json()) as AuthResponsePayload;

      // Handle 2FA challenge if required
      if (data.requires2FA) {
        console.log("🔐 Two-Factor Authentication required.");
        const code = args.otp || (await prompt("Enter 6-digit authenticator or backup recovery code: "));
        if (!code) {
          console.error("Authentication code required.");
          process.exit(1);
        }

        const challengeRes = await fetch(`${apiUrl}/api/v1/auth/2fa/challenge`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tempToken: data.tempToken, code }),
        });

        if (!challengeRes.ok) {
          const challengeData = (await challengeRes.json().catch(() => ({}))) as AuthResponsePayload;
          console.error(`Verification failed: ${challengeData.error || challengeRes.statusText}`);
          process.exit(1);
        }

        const sessionData = (await challengeRes.json()) as AuthResponsePayload;
        saveToken(sessionData.token ?? "");
        console.log(`✅ Logged in as ${sessionData.user?.username} (${sessionData.user?.email})`);
        console.log(`🌐 Registry: ${apiUrl}`);
        return;
      }

      saveToken(data.token ?? "");
      console.log(`✅ Logged in as ${data.user?.username} (${data.user?.email})`);
      console.log(`🌐 Registry: ${apiUrl}`);
    } catch (e) {
      console.error(`Error connecting to registry at ${apiUrl}: ${(e as Error).message}`);
      process.exit(1);
    }
  },
};
