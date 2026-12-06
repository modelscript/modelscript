// SPDX-License-Identifier: AGPL-3.0-or-later

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAdvancedAlgorithmTools } from "./advanced-algorithm-tools.js";
import { registerAlmTools } from "./alm-tools.js";
import { registerCanvasTools } from "./canvas-tools.js";
import { registerCrossDisciplineTools } from "./cross-discipline-tools.js";
import { registerMagicDrawTools } from "./magicdraw-tools.js";
import { PolyglotMcpHost } from "./polyglot-server.js";
import { registerResources } from "./resources.js";
import { withSandbox } from "./sandbox.js";
import { registerSysmlVerificationTools } from "./sysml-verification-tools.js";
import { registerTools } from "./tools.js";
import { runWithWorkspaceRoot } from "./tools/shared.js";
import type { ServerContext } from "./types.js";
import { registerUqTools } from "./uq-tools.js";

export interface CreateMcpServerOptions {
  name?: string | undefined;
  version?: string | undefined;
}

const SANDBOXED_TOOL_SYMBOL = Symbol.for("modelscript.mcp.sandboxed");

type TaggedToolHandler = ((...args: unknown[]) => unknown) & {
  [SANDBOXED_TOOL_SYMBOL]?: boolean | undefined;
};

/**
 * Wraps `server.tool` and `server.registerTool` so every registered tool handler
 * executes inside the tenant's `workspaceRoot` AsyncLocalStorage scope and enforces
 * deterministic sandbox timeout/memory limits.
 */
function installGlobalToolWrappers(server: McpServer, ctx: ServerContext): void {
  const wrappedHandlers = new WeakSet<object>();

  const wrapHandler = (
    name: string,
    rawHandler: TaggedToolHandler,
    getHasInputSchema: () => boolean,
  ): TaggedToolHandler => {
    const alreadySandboxed = Boolean(rawHandler[SANDBOXED_TOOL_SYMBOL]);

    const invokeOriginal = (args: Record<string, unknown>, extra: unknown): Promise<unknown> => {
      return runWithWorkspaceRoot(ctx.workspaceRoot, () => {
        if (!getHasInputSchema()) {
          return Promise.resolve((rawHandler as (e?: unknown) => unknown)(extra));
        }
        return Promise.resolve(
          extra !== undefined
            ? (rawHandler as (a: Record<string, unknown>, e: unknown) => unknown)(args, extra)
            : (rawHandler as (a: Record<string, unknown>) => unknown)(args),
        );
      });
    };

    const guarded = alreadySandboxed
      ? async (args: Record<string, unknown>, extra?: unknown): Promise<unknown> => invokeOriginal(args, extra)
      : withSandbox<Record<string, unknown>, unknown>(
          name,
          async (args, _signal, extra) => invokeOriginal(args, extra),
          () => ctx.sandboxLimits,
        );

    const wrapped: TaggedToolHandler = (firstArg?: unknown, secondArg?: unknown): Promise<unknown> => {
      if (!getHasInputSchema()) {
        return guarded({}, firstArg);
      }
      const safeArgs =
        typeof firstArg === "object" && firstArg !== null && !Array.isArray(firstArg)
          ? (firstArg as Record<string, unknown>)
          : {};
      return guarded(safeArgs, secondArg);
    };

    wrapped[SANDBOXED_TOOL_SYMBOL] = true;
    wrappedHandlers.add(wrapped);
    return wrapped;
  };

  const origTool = server.tool.bind(server);
  server.tool = ((name: string, ...rest: unknown[]): RegisteredTool => {
    if (rest.length === 0) {
      return (origTool as (...args: unknown[]) => RegisteredTool)(name, ...rest);
    }
    const cbIndex = rest.length - 1;
    const rawHandler = rest[cbIndex];
    if (typeof rawHandler !== "function" || wrappedHandlers.has(rawHandler)) {
      return (origTool as (...args: unknown[]) => RegisteredTool)(name, ...rest);
    }

    let hasInputSchema = true;
    rest[cbIndex] = wrapHandler(name, rawHandler as TaggedToolHandler, () => hasInputSchema);
    const registered = (origTool as (...args: unknown[]) => RegisteredTool)(name, ...rest);
    hasInputSchema = Boolean(registered?.inputSchema);
    return registered;
  }) as unknown as typeof server.tool;

  const origRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((
    name: string,
    config: {
      title?: string | undefined;
      description?: string | undefined;
      inputSchema?: unknown;
      outputSchema?: unknown;
      annotations?: Record<string, unknown> | undefined;
      _meta?: Record<string, unknown> | undefined;
    },
    cb: unknown,
  ): RegisteredTool => {
    if (typeof cb !== "function" || wrappedHandlers.has(cb)) {
      return (origRegisterTool as (...args: unknown[]) => RegisteredTool)(name, config, cb);
    }
    let hasInputSchema = Boolean(config?.inputSchema);
    const wrapped = wrapHandler(name, cb as TaggedToolHandler, () => hasInputSchema);
    const registered = (origRegisterTool as (...args: unknown[]) => RegisteredTool)(name, config, wrapped);
    hasInputSchema = Boolean(registered?.inputSchema);
    return registered;
  }) as unknown as typeof server.registerTool;
}

/**
 * Creates and initializes a ModelScript McpServer with all polyglot
 * tools and resources registered for a given ServerContext.
 */
export function createModelScriptMcpServer(ctx: ServerContext, options?: CreateMcpServerOptions): McpServer {
  const server = new McpServer({
    name: options?.name ?? "modelscript-hub",
    version: options?.version ?? "0.1.0",
  });

  installGlobalToolWrappers(server, ctx);

  const host = new PolyglotMcpHost(server, ctx);
  ctx.polyglotHost = host;

  registerTools(server, ctx);
  registerAlmTools(server, ctx);
  registerCanvasTools(server, ctx);
  registerMagicDrawTools(server, ctx);
  registerUqTools(server, ctx);
  registerAdvancedAlgorithmTools(server, ctx);
  registerSysmlVerificationTools(server, ctx);
  registerCrossDisciplineTools(server, ctx);
  registerResources(server, ctx);

  return server;
}
