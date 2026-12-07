// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context } from "@modelscript/modelica/context";
import type { OntologyBuilder } from "@modelscript/ontology";
import type { UnifiedWorkspace } from "@modelscript/runtime";

/**
 * Represents a single instantiated component or subsystem node in a system topology tree.
 */
export interface TopologyNode {
  /** Unique symbol ID of the component usage declaration. */
  usageId: number;
  /** Hierarchical dot-separated instance path (e.g., `"plant.motor.resistor"`). */
  path: string;
  /** Resolved symbol ID of the component's target class definition, or `null` if unresolved. */
  targetClassId: number | null;
  /** Declared type name of the component usage. */
  typeName: string;
  /** Nested child component nodes instantiated within this node. */
  children: TopologyNode[];
  /** Symbol ID of the enclosing parent node, or `null` for top-level root nodes. */
  parentId: number | null;
}

/**
 * Represents a physical or signal connection edge between two nodes in a system topology graph.
 */
export interface TopologyEdge {
  /** Symbol ID of the source component node. */
  sourceId: number;
  /** Optional connector port name on the source component. */
  sourcePort?: string | undefined;
  /** Symbol ID of the target component node. */
  targetId: number;
  /** Optional connector port name on the target component. */
  targetPort?: string | undefined;
  /** Symbol ID of the originating `connect(...)` equation or connection usage. */
  connectionId: number;
}

/**
 * Complete hierarchical and connection topology graph extracted from a system model.
 */
export interface TopologyGraph {
  /** Symbol IDs of the top-level root nodes in the topology. */
  rootIds: number[];
  /** Map from node usage symbol ID to its corresponding {@link TopologyNode}. */
  nodes: Map<number, TopologyNode>;
  /** List of all physical/signal connection edges across the system. */
  edges: TopologyEdge[];
  /** Optional mapping from canonical variable paths to domain-specific variable identifiers. */
  variableMap?: Map<string, string> | undefined;
}

/**
 * Asynchronous hook invoked before executing compute-intensive MCP tools to verify
 * that the caller has sufficient compute quota or credits for the requested profile.
 */
export type ComputeQuotaChecker = (params: { toolName: string; profile?: string | undefined }) => Promise<{
  /** Whether execution of the tool is permitted. */
  allowed: boolean;
  /** Human-readable explanation when execution is denied. */
  reason?: string | undefined;
  /** Caller's current remaining credit balance. */
  creditBalance?: number | undefined;
  /** Minimum credits required to run the requested tool. */
  required?: number | undefined;
  /** Resolved compute profile identifier. */
  profileId?: string | undefined;
}>;

/**
 * Asynchronous hook invoked after a compute-intensive MCP tool completes to deduct
 * consumed compute credits from the caller's account.
 */
export type ComputeCreditDeductor = (params: {
  /** Name of the MCP tool that incurred the compute cost. */
  toolName: string;
  /** Number of compute credits to deduct. */
  costCredits: number;
  /** Optional execution metadata (e.g., solver steps, wall time, sample count). */
  details?: Record<string, unknown> | undefined;
}) => Promise<void>;

/**
 * Competing cross-domain parameter values and admissible physics bounds for a conflicted slot.
 */
export interface PolyglotConflictData {
  sourceDomain: string;
  sourceValue: number;
  sourceUnit: string;
  targetDomain: string;
  targetValue: number;
  targetUnit: string;
  min: number;
  max: number;
}

/**
 * Synchronization descriptor for a single domain node in a digital thread.
 */
export interface PolyglotThreadNodeDescriptor {
  element: string;
  nodeId?: number | undefined;
  kind?: string | undefined;
  status?: string | undefined;
  symbolId?: number | undefined;
  file?: string | undefined;
  satisfies?: string | undefined;
}

/**
 * Structured diagnosis report for a cross-domain digital thread conflict.
 */
export interface PolyglotConflictDiagnosis {
  conflictId: string;
  slot?: number | undefined;
  status: string;
  strategy?: string | undefined;
  sourceProposal?: { domain: string; value: number; unit: string } | undefined;
  targetProposal?: { domain: string; value: number; unit: string } | undefined;
  physicsEnvelope?: { min: number; max: number } | undefined;
  simplexConsensus?: number | undefined;
  recommendation?: string | undefined;
  error?: string | undefined;
}

/**
 * Result of reconciling a conflicted digital thread slot.
 */
export interface PolyglotReconciliationResult {
  conflictId: string;
  status: string;
  strategy: string;
  resolvedValue?: number | undefined;
  isSynchronized: boolean;
  error?: string | undefined;
}

/**
 * Interface for the active Polyglot MCP host managing digital thread conflicts.
 */
export interface PolyglotHostLike {
  registerConflict?: ((conflictId: string, slot: number, data: PolyglotConflictData) => void) | undefined;
  getThread?: ((elementId: string) => Record<string, PolyglotThreadNodeDescriptor> | undefined) | undefined;
  diagnoseConflict?: ((conflictId: string) => PolyglotConflictDiagnosis) | undefined;
  reconcileSlot?:
    | ((conflictId: string, strategy: string, customValue?: number | undefined) => PolyglotReconciliationResult)
    | undefined;
}

/**
 * Structural representation of a Modelica class or component element returned by `Context.query()`.
 */
export interface QueriedModelicaElement {
  name?: string | undefined;
  kind?: string | undefined;
  classKind?: string | undefined;
  description?: string | null | undefined;
  type?: string | undefined;
  isClassInstance?: boolean | undefined;
  isComponentInstance?: boolean | undefined;
  classInstance?: { name?: string | undefined } | null | undefined;
  elements?: Iterable<QueriedModelicaElement> | undefined;
}

/**
 * Shared server context — holds the current compiler Context,
 * lazily populated by the modelica_load tool, and optional
 * quota and accounting hooks for hosted execution.
 */
export interface ServerContext {
  /** Active Modelica compiler context, or `null` if no model/library has been loaded yet. */
  current: Context | null;
  /** Optional polyglot unified workspace indexing symbols across multiple languages. */
  workspace?: UnifiedWorkspace | null | undefined;
  /** Optional list of filesystem root paths searched when loading libraries and models. */
  paths?: string[] | undefined;
  /** Optional OWL2/RDF ontology builder populated from loaded engineering models. */
  ontologyBuilder?: OntologyBuilder | null | undefined;
  /** Optional reference to the active `PolyglotMcpHost` instance managing digital threads. */
  polyglotHost?: unknown | null;
  /** Optional authenticated user ID for multi-tenant hosted sessions. */
  userId?: number | null | undefined;
  /** Optional isolated filesystem workspace root for multi-tenant or scoped tool execution. */
  workspaceRoot?: string | undefined;
  /** Optional pre-execution quota verification callback. */
  checkQuota?: ComputeQuotaChecker | null | undefined;
  /** Optional post-execution compute credit deduction callback. */
  deductCredits?: ComputeCreditDeductor | null | undefined;
  /** Optional social bridge for reading discussions and posting replies. */
  socialBridge?:
    | {
        getPost: (postId: number) => Promise<unknown>;
        getReplies: (postId: number) => Promise<unknown[]>;
        createPost: (params: {
          authorId: number;
          content: string;
          replyToId?: number | undefined;
          artifactViewId?: number | undefined;
        }) => Promise<{ id: number }>;
      }
    | undefined;
  /** Optional sandbox execution resource constraints (timeouts, memory limits) for AI agent tools. */
  sandboxLimits?: import("./sandbox.js").McpExecutionLimits | undefined;
  /** Optional in-memory ECAD board sessions keyed by session ID. */
  ecadBoards?: Map<string, EcadBoardSession> | undefined;
  /** Optional asynchronous job manager for long-running HITL MCP workflows. */
  jobManager?: import("./jobs.js").McpJobManager | undefined;
  /** Optional active toolset profiles controlling which MCP tools are registered. */
  profiles?: Set<import("./profiles.js").McpToolsetProfile> | undefined;
  /** Optional per-context ROS 2 rosbridge sessions keyed by session ID. */
  ros2Sessions?: Map<string, Ros2SessionLike> | undefined;
  /** Optional per-context embedded debug probe sessions keyed by session ID. */
  probeSessions?: Map<string, ProbeSessionLike> | undefined;
  /** Optional per-context FPGA Tcl sessions keyed by session ID. */
  fpgaSessions?: Map<string, FpgaSessionLike> | undefined;
  /** Optional per-context incremental EDA tapeout workspace manager. */
  edaSessionManager?: EdaSessionManagerLike | null | undefined;
  /** Optional disposal hook that closes and clears all per-context sessions. */
  dispose?: (() => Promise<void>) | undefined;
}

/**
 * Minimal structural interface for a per-context ROS 2 rosbridge session.
 */
export interface Ros2SessionLike {
  readonly sessionId: string;
  readonly client: { disconnect: () => void };
}

/**
 * Minimal structural interface for a per-context embedded debug probe session.
 */
export interface ProbeSessionLike {
  readonly sessionId: string;
  readonly probe: { disconnect: () => void };
}

/**
 * Minimal structural interface for a per-context FPGA Tcl session.
 */
export interface FpgaSessionLike {
  readonly sessionId: string;
  readonly session: { close: () => Promise<void> | void };
}

/**
 * Minimal structural interface for a per-context incremental EDA workspace manager.
 */
export interface EdaSessionManagerLike {
  disposeAll?: (() => void) | undefined;
  reset?: ((sessionId?: string | undefined) => number) | undefined;
}

/**
 * Disposes and clears all stateful sessions (ROS 2, debug probes, FPGA Tcl,
 * incremental EDA tapeout manager, and in-memory ECAD boards) attached to a
 * {@link ServerContext}. Safe to call multiple times.
 */
export async function disposeServerContext(ctx: ServerContext): Promise<void> {
  if (ctx.ros2Sessions) {
    for (const sess of ctx.ros2Sessions.values()) {
      try {
        sess.client.disconnect();
      } catch {
        // Ignore errors while tearing down context sessions
      }
    }
    ctx.ros2Sessions.clear();
  }

  if (ctx.probeSessions) {
    for (const entry of ctx.probeSessions.values()) {
      try {
        entry.probe.disconnect();
      } catch {
        // Ignore errors while tearing down context sessions
      }
    }
    ctx.probeSessions.clear();
  }

  if (ctx.fpgaSessions) {
    for (const entry of ctx.fpgaSessions.values()) {
      try {
        await entry.session.close();
      } catch {
        // Ignore errors while tearing down context sessions
      }
    }
    ctx.fpgaSessions.clear();
  }

  if (ctx.edaSessionManager) {
    try {
      if (typeof ctx.edaSessionManager.disposeAll === "function") {
        ctx.edaSessionManager.disposeAll();
      } else if (typeof ctx.edaSessionManager.reset === "function") {
        ctx.edaSessionManager.reset();
      }
    } catch {
      // Ignore errors while tearing down context sessions
    }
    ctx.edaSessionManager = null;
  }

  if (ctx.ecadBoards) {
    ctx.ecadBoards.clear();
  }
}

/**
 * Creates a fresh {@link ServerContext} with `dispose()` wired to {@link disposeServerContext}.
 */
export function createServerContext(init?: Partial<ServerContext>): ServerContext {
  const ctx: ServerContext = {
    current: null,
    ...init,
  };
  if (!ctx.dispose) {
    ctx.dispose = (): Promise<void> => disposeServerContext(ctx);
  }
  return ctx;
}

/**
 * Active in-memory ECAD board session tracked across MCP tool calls.
 */
export interface EcadBoardSession {
  id: string;
  name: string;
  kicadPcb: string;
  kicadSch?: string | undefined;
  updatedAt: string;
  drcSummary?: unknown;
  bomSummary?: unknown;
}

/**
 * Single KPI metric badge emitted by an MCP engineering tool for structured trace display.
 */
export interface McpTraceMetric {
  /** Short metric label (e.g., `"Overshoot"`, `"BLT blocks"`, `"STL robustness ρ"`). */
  label: string;
  /** Formatted metric value with units or thresholds (e.g., `"2.8% (< 4.0%)"`, `"+0.062 PASS"`). */
  value: string;
  /** Visual status indicator for UI badge coloring. */
  status?: "pass" | "info" | "fail" | undefined;
}

/**
 * Standardized structured trace envelope included in MCP tool JSON responses
 * and consumed by the IDE AI Chat panel (`chat-webview.ts`) and docs console (`HomeAiAgent.vue`).
 */
export interface McpStructuredTrace {
  /** Concise single-line summary of the tool execution outcome. */
  resultTitle: string;
  /** Key quantitative engineering metrics produced by the tool step. */
  metrics: McpTraceMetric[];
  /** Optional final compiler/solver certification verdict banner text. */
  verdict?: string | undefined;
}
