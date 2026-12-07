// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpToolsetProfile } from "./profiles.js";
import { registerProfiledToolModules } from "./tools/registry.js";
import type { ServerContext } from "./types.js";

/**
 * Registers ModelScript MCP domain toolsets onto the provided MCP server instance,
 * optionally filtered by active `profiles` (defaults to registering all tools).
 */
export function registerTools(
  server: McpServer,
  ctx: ServerContext,
  profiles?: Set<McpToolsetProfile> | undefined,
): void {
  registerProfiledToolModules(server, ctx, profiles);
}
