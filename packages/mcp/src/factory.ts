// SPDX-License-Identifier: AGPL-3.0-or-later

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { PolyglotMcpHost } from "./polyglot-server.js";
import {
  CORE_MCP_TOOLS,
  InvalidMcpProfileError,
  isProfileEnabled,
  parseMcpProfiles,
  resolveMcpProfile,
  searchMcpCatalog,
  type McpToolsetProfile,
} from "./profiles.js";
import { registerResources } from "./resources.js";
import { SANDBOXED_TOOL_SYMBOL, withSandbox } from "./sandbox.js";
import { MCP_TOOL_MODULES, registerProfiledToolModules } from "./tools/registry.js";
import { runWithWorkspaceRoot } from "./tools/shared.js";
import type { ServerContext } from "./types.js";

export interface CreateMcpServerOptions {
  name?: string | undefined;
  version?: string | undefined;
  /** Optional toolset profile filter (e.g. "core", "ecad", "cad", "modelica", "ecad,cad", or "all"). */
  profile?: string | McpToolsetProfile | readonly McpToolsetProfile[] | undefined;
}

/**
 * Centralized credit cost table (in compute credits) for metered simulation and synthesis MCP tools.
 */
export const TOOL_CREDIT_COSTS: Record<string, number> = {
  modelica_simulate: 0.1,
  hybrid_simulate: 0.2,
  olga_simulate: 0.25,
  pscad_simulate: 0.25,
  cad_fea_closed_loop_size: 0.3,
  run_uq: 0.25,
  modelscript_closed_loop_synthesize: 0.3,
  mfg_simulate_plan: 0.2,
  epanet_solve_hydraulics: 0.15,
  swmm_flood_routing: 0.2,
};

const READ_ONLY_VERB_PREFIXES: readonly string[] = [
  "parse",
  "lint",
  "inspect",
  "analyze",
  "list",
  "read",
  "query",
  "search",
  "get",
  "check",
  "validate",
  "verify",
  "eval",
  "audit",
  "diff",
  "status",
  "summary",
  "diagnose",
  "explain",
  "discover",
  "catalog",
];

const DESTRUCTIVE_VERB_PREFIXES: readonly string[] = [
  "delete",
  "remove",
  "write",
  "patch",
  "create",
  "migrate",
  "flash",
  "publish",
  "install",
  "order",
  "deploy",
  "reset",
  "cancel",
  "disconnect",
];

function matchesVerbPrefix(tokens: readonly string[], prefixes: readonly string[]): boolean {
  return tokens.some((token) => prefixes.some((prefix) => token === prefix || token.startsWith(prefix)));
}

/**
 * Infers MCP `ToolAnnotations` behavioral hints from a tool name using verb/prefix classification.
 */
export function inferToolAnnotations(name: string): ToolAnnotations {
  const tokens = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);

  if (matchesVerbPrefix(tokens, DESTRUCTIVE_VERB_PREFIXES)) {
    return {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    };
  }

  if (matchesVerbPrefix(tokens, READ_ONLY_VERB_PREFIXES)) {
    return {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
  }

  return {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
}

type TaggedToolHandler = ((...args: unknown[]) => unknown) & {
  [SANDBOXED_TOOL_SYMBOL]?: boolean | undefined;
};

type RegisterToolConfig = {
  title?: string | undefined;
  description?: string | undefined;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: ToolAnnotations | undefined;
  _meta?: Record<string, unknown> | undefined;
};

function isZodTypeLike(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    "parse" in value &&
    typeof (value as { parse?: unknown }).parse === "function" &&
    "safeParse" in value &&
    typeof (value as { safeParse?: unknown }).safeParse === "function"
  );
}

function isZodSchemaInstance(obj: object): boolean {
  return "_def" in obj || "_zod" in obj || isZodTypeLike(obj);
}

function isZodRawShapeCompat(obj: unknown): boolean {
  if (typeof obj !== "object" || obj === null) {
    return false;
  }
  if (isZodSchemaInstance(obj)) {
    return false;
  }
  const values = Object.values(obj);
  if (values.length === 0) {
    return true;
  }
  return values.some(isZodTypeLike);
}

function createSkippedRegisteredTool(handler: unknown): RegisteredTool {
  return {
    handler: handler as RegisteredTool["handler"],
    enabled: false,
    enable() {},
    disable() {},
    update() {},
    remove() {},
  };
}

function isErrorToolResult(result: unknown): boolean {
  return (
    result !== null &&
    typeof result === "object" &&
    "isError" in result &&
    Boolean((result as { isError?: unknown }).isError)
  );
}

function extractExtraSignal(extra: unknown): AbortSignal | undefined {
  if (extra && typeof extra === "object" && "signal" in extra) {
    const sig = (extra as { signal?: unknown }).signal;
    if (sig instanceof AbortSignal) return sig;
  }
  return undefined;
}

function mergeAbortSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a && b) {
    return a === b ? a : AbortSignal.any([a, b]);
  }
  return a ?? b;
}

/**
 * Wraps `server.tool` and `server.registerTool` so every registered tool routes through
 * `registerTool` with inferred `ToolAnnotations`, executes inside the tenant's `workspaceRoot`
 * AsyncLocalStorage scope, enforces deterministic sandbox limits and centralized compute
 * credit metering, and respects `--profile=core` tool filtering.
 */
function installGlobalToolWrappers(
  server: McpServer,
  ctx: ServerContext,
  isCoreOnlyFilter: () => boolean,
): { registeredToolNames: Set<string> } {
  const wrappedHandlers = new WeakSet<object>();
  const registeredToolNames = new Set<string>();
  const registeredTools = (server as unknown as { _registeredTools?: Record<string, RegisteredTool> })._registeredTools;

  const wrapHandler = (
    name: string,
    rawHandler: TaggedToolHandler,
    getHasInputSchema: () => boolean,
  ): TaggedToolHandler => {
    const alreadySandboxed = Boolean(rawHandler[SANDBOXED_TOOL_SYMBOL]);

    const invokeOriginal = (args: Record<string, unknown>, extra: unknown, signal?: AbortSignal): Promise<unknown> => {
      return runWithWorkspaceRoot(ctx.workspaceRoot, () => {
        const mergedSignal = mergeAbortSignals(extractExtraSignal(extra), signal);
        const forwardedExtra =
          mergedSignal !== undefined
            ? extra && typeof extra === "object" && !Array.isArray(extra)
              ? { ...(extra as Record<string, unknown>), signal: mergedSignal }
              : { signal: mergedSignal }
            : extra;

        if (!getHasInputSchema()) {
          return Promise.resolve((rawHandler as (e?: unknown) => unknown)(forwardedExtra));
        }
        return Promise.resolve(
          forwardedExtra !== undefined
            ? (rawHandler as (a: Record<string, unknown>, e: unknown) => unknown)(args, forwardedExtra)
            : (rawHandler as (a: Record<string, unknown>) => unknown)(args),
        );
      });
    };

    const guarded = alreadySandboxed
      ? async (args: Record<string, unknown>, extra?: unknown): Promise<unknown> =>
          invokeOriginal(args, extra, ctx.sandboxLimits?.signal)
      : withSandbox<Record<string, unknown>, unknown>(
          name,
          async (args, signal, extra) => invokeOriginal(args, extra, signal),
          () => ctx.sandboxLimits,
        );

    const wrapped: TaggedToolHandler = async (firstArg?: unknown, secondArg?: unknown): Promise<unknown> => {
      const creditCost = TOOL_CREDIT_COSTS[name];
      if (creditCost !== undefined && ctx.checkQuota) {
        const quota = await ctx.checkQuota({ toolName: name, profile: "standard" });
        if (!quota.allowed) {
          const creditBalance = (quota as { creditBalance?: number | undefined }).creditBalance;
          return {
            content: [
              {
                type: "text" as const,
                text: `Payment Required (402) - Insufficient Compute Credits: ${quota.reason || "Credit balance insufficient"}. Required: ${quota.required ?? creditCost}, Balance: ${creditBalance ?? "?"}. Top up at /settings.`,
              },
            ],
            isError: true,
          };
        }
      }

      const result = await (getHasInputSchema()
        ? guarded(
            typeof firstArg === "object" && firstArg !== null && !Array.isArray(firstArg)
              ? (firstArg as Record<string, unknown>)
              : {},
            secondArg,
          )
        : guarded({}, firstArg));

      if (creditCost !== undefined && ctx.deductCredits && !isErrorToolResult(result)) {
        await ctx.deductCredits({
          toolName: name,
          costCredits: creditCost,
          details: { metered: true },
        });
      }

      return result;
    };

    wrapped[SANDBOXED_TOOL_SYMBOL] = true;
    wrappedHandlers.add(wrapped);
    return wrapped;
  };

  const origTool = server.tool.bind(server);
  const origRegisterTool = server.registerTool.bind(server);

  const registerNormalizedTool = (name: string, config: RegisterToolConfig, cb: unknown): RegisteredTool => {
    if (isCoreOnlyFilter() && !CORE_MCP_TOOLS.has(name)) {
      return createSkippedRegisteredTool(cb);
    }

    if (registeredToolNames.has(name) || registeredTools?.[name]) {
      registeredToolNames.add(name);
      return registeredTools?.[name] ?? createSkippedRegisteredTool(cb);
    }

    const inferredAnnotations = inferToolAnnotations(name);
    const mergedAnnotations: ToolAnnotations = config.annotations
      ? { ...inferredAnnotations, ...config.annotations }
      : inferredAnnotations;
    const normalizedConfig: RegisterToolConfig = {
      ...config,
      annotations: mergedAnnotations,
    };

    if (typeof cb !== "function" || wrappedHandlers.has(cb)) {
      const registered = (origRegisterTool as (...args: unknown[]) => RegisteredTool)(name, normalizedConfig, cb);
      registeredToolNames.add(name);
      return registered;
    }

    let hasInputSchema = config.inputSchema !== undefined;
    const wrapped = wrapHandler(name, cb as TaggedToolHandler, () => hasInputSchema);
    const registered = (origRegisterTool as (...args: unknown[]) => RegisteredTool)(name, normalizedConfig, wrapped);
    hasInputSchema = Boolean(registered?.inputSchema);
    registeredToolNames.add(name);
    return registered;
  };

  server.tool = ((name: string, ...rest: unknown[]): RegisteredTool => {
    if (rest.length === 0) {
      return (origTool as (...args: unknown[]) => RegisteredTool)(name, ...rest);
    }

    const args = [...rest];
    let description: string | undefined;
    let inputSchema: unknown;
    let annotations: ToolAnnotations | undefined;

    if (typeof args[0] === "string" && args.length > 1) {
      description = args.shift() as string;
    }

    if (args.length > 1) {
      const firstArg = args[0];
      if (
        isZodRawShapeCompat(firstArg) ||
        (typeof firstArg === "object" && firstArg !== null && isZodSchemaInstance(firstArg))
      ) {
        inputSchema = args.shift();
        if (
          args.length > 1 &&
          typeof args[0] === "object" &&
          args[0] !== null &&
          !isZodRawShapeCompat(args[0]) &&
          !isZodSchemaInstance(args[0])
        ) {
          annotations = args.shift() as ToolAnnotations;
        }
      } else if (typeof firstArg === "object" && firstArg !== null) {
        if (Object.values(firstArg).some((v) => typeof v === "object" && v !== null)) {
          throw new Error(`Tool ${name} expected a Zod schema or ToolAnnotations, but received an unrecognized object`);
        }
        annotations = args.shift() as ToolAnnotations;
      }
    }

    const rawHandler = args[0];
    return registerNormalizedTool(
      name,
      {
        ...(description !== undefined ? { description } : {}),
        ...(inputSchema !== undefined ? { inputSchema } : {}),
        ...(annotations !== undefined ? { annotations } : {}),
      },
      rawHandler,
    );
  }) as unknown as typeof server.tool;

  server.registerTool = ((name: string, config: RegisterToolConfig, cb: unknown): RegisteredTool => {
    return registerNormalizedTool(name, config ?? {}, cb);
  }) as unknown as typeof server.registerTool;

  return { registeredToolNames };
}

/**
 * Registers the core progressive discovery & profile activation meta-tools
 * (`modelscript_search_tools` and `modelscript_activate_profile`).
 */
function registerCoreDiscoveryTools(
  server: McpServer,
  ctx: ServerContext,
  state: {
    activeProfiles: Set<McpToolsetProfile>;
    registeredModuleKeys: Set<string>;
    registeredToolNames: Set<string>;
    setCoreOnlyFilter: (enabled: boolean) => void;
  },
): void {
  const { activeProfiles, registeredModuleKeys, registeredToolNames, setCoreOnlyFilter } = state;

  server.tool(
    "modelscript_search_tools",
    "Search available MCP toolset profiles, domain modules, categories, and tool names without loading full tool schemas.",
    {
      query: z
        .string()
        .optional()
        .describe("Optional search query matching profile names, module descriptions, categories, or tool names"),
      profile: z
        .string()
        .optional()
        .describe(
          "Optional profile or alias filter (e.g. 'ecad', 'cad', 'modelica', 'grid', 'fluids', 'formal', 'robotics', 'rlvr', 'systems', 'core', 'all')",
        ),
    },
    async ({ query, profile }) => {
      const result = searchMcpCatalog({
        query,
        profile,
        activeProfiles,
        registeredModules: registeredModuleKeys,
        registeredToolNames,
      });
      const payload = {
        ...result,
        totalRegisteredTools: registeredToolNames.size,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    },
  );

  server.tool(
    "modelscript_activate_profile",
    "Dynamically activate an MCP toolset profile (or comma-separated profiles/aliases) on the active server, registering newly enabled modules without duplicating already-registered tools.",
    {
      profile: z
        .string()
        .describe(
          "Profile or alias to activate (e.g. 'ecad', 'cad', 'modelica', 'grid', 'fluids', 'formal', 'robotics', 'rlvr', 'systems', 'core', 'all', or comma-separated list)",
        ),
    },
    async ({ profile }) => {
      let resolved: Set<McpToolsetProfile>;
      try {
        resolved = resolveMcpProfile(profile);
      } catch (err: unknown) {
        const message =
          err instanceof InvalidMcpProfileError ? err.message : err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: message }],
          isError: true,
        };
      }

      const beforeToolCount = registeredToolNames.size;
      const newlyEnabledModules: string[] = [];

      if (resolved.has("core") && !resolved.has("all") && !activeProfiles.has("core") && !activeProfiles.has("all")) {
        setCoreOnlyFilter(true);
        try {
          for (const mod of MCP_TOOL_MODULES) {
            if (!registeredModuleKeys.has(mod.id)) {
              mod.register(server, ctx);
            }
          }
        } finally {
          setCoreOnlyFilter(false);
        }
      }

      if (resolved.has("all")) {
        for (const mod of MCP_TOOL_MODULES) {
          if (!registeredModuleKeys.has(mod.id)) {
            mod.register(server, ctx);
            registeredModuleKeys.add(mod.id);
            newlyEnabledModules.push(mod.id);
          }
        }
      } else {
        const domainProfiles = new Set<McpToolsetProfile>(Array.from(resolved).filter((entry) => entry !== "core"));
        if (domainProfiles.size > 0) {
          for (const mod of MCP_TOOL_MODULES) {
            if (!registeredModuleKeys.has(mod.id) && isProfileEnabled(domainProfiles, ...mod.profiles)) {
              mod.register(server, ctx);
              registeredModuleKeys.add(mod.id);
              newlyEnabledModules.push(mod.id);
            }
          }
        }
      }

      for (const entry of resolved) {
        activeProfiles.add(entry);
      }

      const addedToolCount = registeredToolNames.size - beforeToolCount;
      if (server.isConnected() && addedToolCount > 0) {
        server.sendToolListChanged();
      }

      const payload = {
        activatedProfile: Array.from(resolved).join(","),
        newlyEnabledModules,
        addedToolCount,
        totalRegisteredTools: registeredToolNames.size,
        activeProfiles: Array.from(activeProfiles),
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    },
  );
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

  const resolvedProfiles =
    options?.profile !== undefined
      ? parseMcpProfiles(options.profile)
      : ctx.profiles && ctx.profiles.size > 0
        ? ctx.profiles
        : parseMcpProfiles(undefined);
  const activeProfiles = new Set<McpToolsetProfile>(resolvedProfiles);
  ctx.profiles = activeProfiles;

  const hasCoreProfile = (activeProfiles as Set<string>).has("core");
  const hasAllProfile = activeProfiles.has("all");
  const hasExplicitDomainProfile = Array.from(activeProfiles as Set<string>).some(
    (profile) => profile !== "core" && profile !== "all",
  );

  let coreOnlyFilter = false;
  const { registeredToolNames } = installGlobalToolWrappers(server, ctx, () => coreOnlyFilter);
  const registeredModuleKeys = new Set<string>();

  const host = new PolyglotMcpHost(server, ctx);
  ctx.polyglotHost = host;

  registerCoreDiscoveryTools(server, ctx, {
    activeProfiles,
    registeredModuleKeys,
    registeredToolNames,
    setCoreOnlyFilter: (enabled) => {
      coreOnlyFilter = enabled;
    },
  });

  if (!hasCoreProfile || hasAllProfile || hasExplicitDomainProfile) {
    const domainProfiles =
      hasCoreProfile && !hasAllProfile
        ? new Set(Array.from(activeProfiles).filter((profile) => profile !== "core"))
        : activeProfiles;
    registerProfiledToolModules(server, ctx, domainProfiles);
    for (const mod of MCP_TOOL_MODULES) {
      if (isProfileEnabled(domainProfiles, ...mod.profiles)) {
        registeredModuleKeys.add(mod.id);
      }
    }
  }

  if (hasCoreProfile && !hasAllProfile) {
    coreOnlyFilter = true;
    try {
      registerProfiledToolModules(server, ctx, activeProfiles);
    } finally {
      coreOnlyFilter = false;
    }
  }

  (registerResources as (s: McpServer, c: ServerContext, p?: Set<McpToolsetProfile>) => void)(
    server,
    ctx,
    activeProfiles,
  );

  return server;
}
