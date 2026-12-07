#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Context } from "@modelscript/modelica/context";
import { createWasmParser } from "@modelscript/modelica/parser";
import { createRequire } from "node:module";
import { format } from "node:util";
import { createModelScriptMcpServer } from "./factory.js";
import { InvalidMcpProfileError, MCP_TOOLSET_PROFILES } from "./profiles.js";
import { installSkills, listBundledSkills, type SkillTarget } from "./skills-installer.js";
import { createServerContext, disposeServerContext } from "./types.js";

const SERVER_VERSION = "0.1.0";
const args = process.argv.slice(2);

function readFlagValue(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (token === flag && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (token.startsWith(`${flag}=`)) {
      return token.slice(flag.length + 1);
    }
  }
  return undefined;
}

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`@modelscript/mcp v${SERVER_VERSION}\n`);
  process.exit(0);
}

if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(
    [
      `@modelscript/mcp v${SERVER_VERSION} — ModelScript Model Context Protocol (MCP) Server`,
      "",
      "Usage:",
      "  npx -y @modelscript/mcp [--profile=<profiles>]",
      "  modelscript-mcp [--profile=<profiles>]",
      "  modelscript-mcp skills list",
      "  modelscript-mcp skills install [--target claude|cursor|codex] [--skill <name>] [--dest <dir>]",
      "",
      `Available Profiles (${MCP_TOOLSET_PROFILES.join(", ")}):`,
      "  --profile=core          Default profile; registers <=20 essential core engineering tools",
      "  --profile=all           Register all domain tools across every engineering discipline",
      "  --profile=ecad          Register only focused ECAD/PCB/Atopile/KiCad harness tools",
      "  --profile=ecad,cad      Combine multiple comma-separated domain profiles",
      "  MODELSCRIPT_MCP_PROFILE Environment fallback for --profile (defaults to 'core')",
      "",
      "Client Setup:",
      '  VS Code CLI:    code --add-mcp \'{"name":"modelscript","command":"npx","args":["-y","@modelscript/mcp","--profile=ecad"]}\'',
      "  Claude Code:    claude mcp add modelscript -- npx -y @modelscript/mcp --profile=ecad",
      '  VS Code JSON:   Add to .vscode/mcp.json under "servers"',
      '  Cursor / Wind:  Add to .cursor/mcp.json under "mcpServers"',
      "",
    ].join("\n"),
  );
  process.exit(0);
}

if (args[0] === "skills") {
  const subcmd = args[1] ?? "list";
  if (subcmd === "list") {
    const skills = listBundledSkills();
    process.stdout.write(`${JSON.stringify(skills, null, 2)}\n`);
    process.exit(0);
  }
  if (subcmd === "install") {
    const rawTarget = (readFlagValue(args.slice(2), "--target") ?? "claude").toLowerCase();
    if (rawTarget !== "claude" && rawTarget !== "cursor" && rawTarget !== "codex") {
      process.stderr.write(`Invalid --target '${rawTarget}'. Expected 'claude', 'cursor', or 'codex'.\n`);
      process.exit(1);
    }
    const skillName = readFlagValue(args.slice(2), "--skill");
    const destDir = readFlagValue(args.slice(2), "--dest");
    const result = installSkills({
      target: rawTarget as SkillTarget,
      ...(skillName
        ? {
            skills: skillName
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          }
        : {}),
      ...(destDir ? { destDir } : {}),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(0);
  }
  process.stderr.write(`Unknown skills subcommand '${subcmd}'. Expected 'list' or 'install'.\n`);
  process.exit(1);
}

// Initialize WASM GLR parser
const require = createRequire(import.meta.url);
let modelicaWasmPath: string;
try {
  modelicaWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
} catch {
  modelicaWasmPath = require.resolve("@modelscript/modelica/dist/parser.tables.bin");
}
const { parser } = await createWasmParser(modelicaWasmPath);
Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);

// Shared mutable context — populated by modelica_load tool
const ctx = createServerContext();
const profileArg = readFlagValue(args, "--profile") ?? process.env["MODELSCRIPT_MCP_PROFILE"] ?? "core";

// Create MCP server (delegating to shared factory for full tool parity with HTTP/SSE)
let server: ReturnType<typeof createModelScriptMcpServer>;
try {
  server = createModelScriptMcpServer(ctx, {
    name: "modelscript",
    version: SERVER_VERSION,
    profile: profileArg,
  });
} catch (err) {
  if (err instanceof InvalidMcpProfileError) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
  throw err;
}

// Redirect console logging methods to stderr so stray dependency logs never corrupt stdio JSON-RPC
const writeStderrLog = (...logArgs: unknown[]): void => {
  process.stderr.write(`${format(...logArgs)}\n`);
};
console.log = writeStderrLog;
console.info = writeStderrLog;
console.warn = writeStderrLog;
console.debug = writeStderrLog;

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    ctx.jobManager?.cancelAll();
    await disposeServerContext(ctx);
    await server.close();
  } catch (err) {
    process.stderr.write(`Error during MCP server shutdown: ${err instanceof Error ? err.message : String(err)}\n`);
  } finally {
    process.exit(0);
  }
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

// Connect via stdio transport
const transport = new StdioServerTransport();
await server.connect(transport);
