// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Browser Agent Harness Worker.
 *
 * Manages per-slot public-only workspaces (`Map<string, string>` with O(1) CoW fork),
 * enforces strict path-traversal & `editablePaths` sandboxing (never holding `hiddenFiles`),
 * executes engineering tool calls (`read_file`, `edit_file`, `apply_patch`,
 * `check_diagnostics`, `run_public_sim`, `read_skill`, `submit`), truncates tool outputs,
 * and auto-compacts context at `compactionTurnInterval` or 75% `maxContextTokens`.
 */

import { certifyModalityExample } from "@modelscript/ml";

export type BuiltinHarnessToolName =
  "read_file" | "edit_file" | "apply_patch" | "check_diagnostics" | "run_public_sim" | "read_skill" | "submit";

export type HarnessToolName = BuiltinHarnessToolName | (string & {});

export interface McpToolDefinition {
  name: string;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
  fuelCost?: number | undefined;
}

export interface McpToolInvokeContext {
  slotId: number;
  envId: string;
  dialect: string;
  files: Record<string, string>;
  fuelRemaining: number;
}

export interface McpToolInvokeResult {
  ok: boolean;
  output: string;
  error?: string | undefined;
  fuelUsed?: number | undefined;
  diagnostics?: HarnessToolDiagnostic[] | undefined;
}

export type McpToolInvoker = (
  toolName: string,
  args: Record<string, unknown>,
  context: McpToolInvokeContext,
) => Promise<McpToolInvokeResult> | McpToolInvokeResult;

export interface MessagePortLike {
  postMessage(message: unknown): void;
  addEventListener?: ((type: string, listener: (ev: { data: unknown }) => void) => void) | undefined;
  removeEventListener?: ((type: string, listener: (ev: { data: unknown }) => void) => void) | undefined;
  start?: (() => void) | undefined;
  on?: ((event: string, listener: (data: unknown) => void) => void) | undefined;
  off?: ((event: string, listener: (data: unknown) => void) => void) | undefined;
  close?: (() => void) | undefined;
}

export interface BrowserHarnessWorkerOptions {
  mcpInvoker?: McpToolInvoker | undefined;
  mcpPort?: MessagePortLike | undefined;
  mcpTools?: readonly McpToolDefinition[] | undefined;
  fuelBudget?: number | undefined;
}

export interface HarnessToolCall {
  callId?: string | undefined;
  tool: HarnessToolName;
  args: Record<string, unknown>;
}

export interface HarnessToolDiagnostic {
  severity: "error" | "warning" | "info";
  code?: string | undefined;
  message: string;
  file?: string | undefined;
}

export interface HarnessToolResult {
  callId?: string | undefined;
  tool: HarnessToolName;
  ok: boolean;
  output: string;
  truncated: boolean;
  error?: string | undefined;
  diagnostics?: HarnessToolDiagnostic[] | undefined;
  submitted?: boolean | undefined;
}

export interface PublicSimRunnerResult {
  ok: boolean;
  summary: string;
  metrics?: Record<string, number | boolean | string> | undefined;
}

export type PublicSimRunnerFn = (
  files: Record<string, string>,
  dialect: string,
) => Promise<PublicSimRunnerResult> | PublicSimRunnerResult;

export interface BrowserHarnessConfig {
  envId?: string | undefined;
  dialect?: string | undefined;
  maxTurns?: number | undefined;
  maxContextTokens?: number | undefined;
  maxToolOutputChars?: number | undefined;
  compactionTurnInterval?: number | undefined;
  editablePaths?: readonly string[] | undefined;
  allowFork?: boolean | undefined;
  fuelBudget?: number | undefined;
  skills?: Record<string, string> | undefined;
  publicSimRunner?: PublicSimRunnerFn | undefined;
}

export type HarnessWorkerRequest =
  | {
      id: string;
      type: "episode_start";
      slotId: number;
      config?: BrowserHarnessConfig | undefined;
      publicFiles: Record<string, string>;
      skills?: Record<string, string> | undefined;
      initialPrompt?: string | undefined;
    }
  | {
      id: string;
      type: "register_mcp_tools";
      tools: readonly McpToolDefinition[];
      replace?: boolean | undefined;
    }
  | {
      id: string;
      type: "tool_calls";
      slotId: number;
      calls: readonly HarnessToolCall[];
      currentContextTokens?: number | undefined;
    }
  | {
      id: string;
      type: "fork_slot";
      srcSlotId: number;
      dstSlotId: number;
      editedFile?: { path: string; content: string } | undefined;
    }
  | {
      id: string;
      type: "get_workspace";
      slotId: number;
    }
  | {
      id: string;
      type: "reset_slot";
      slotId: number;
    };

export interface HarnessTurnResponsePayload {
  slotId: number;
  turnCount: number;
  results: HarnessToolResult[];
  submitted: boolean;
  compacted: boolean;
  compactedSummary?: string | undefined;
  estimatedContextTokens: number;
  workspaceDiff?: Record<string, string> | undefined;
  publicSnapshot?: Record<string, string> | undefined;
  diagnostics: HarnessToolDiagnostic[];
  fuelUsed?: number | undefined;
}

export interface HarnessForkResponsePayload {
  srcSlotId: number;
  dstSlotId: number;
  forkDepth: number;
  editedPath?: string | undefined;
}

export interface HarnessWorkspacePayload {
  slotId: number;
  files: Record<string, string>;
  workspaceDiff: Record<string, string>;
}

export type HarnessWorkerResult =
  | { slotId: number; initialized: boolean; fileCount: number }
  | { registeredTools: string[]; totalTools: number }
  | HarnessTurnResponsePayload
  | HarnessForkResponsePayload
  | HarnessWorkspacePayload
  | { slotId: number; reset: boolean };

export interface HarnessWorkerResponse {
  id: string;
  type: "done" | "error";
  result?: HarnessWorkerResult | undefined;
  error?: string | undefined;
}

export type HarnessWorkerPostMessageFn = (msg: HarnessWorkerResponse) => void;

export interface HarnessWorkerMessageHandler {
  (eventOrRequest: HarnessWorkerRequest | { data: HarnessWorkerRequest }): Promise<void>;
  attachMcpPort(port: MessagePortLike): McpMessagePortBridge;
}

interface McpPendingCall {
  resolve: (value: McpToolInvokeResult) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Bidirectional `MessagePort` RPC bridge routing unknown harness tool calls
 * to an external MCP or LSP worker/host over JSON-RPC style messages.
 */
export class McpMessagePortBridge {
  private readonly port: MessagePortLike;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, McpPendingCall>();
  private reqSeq = 0;
  private disposed = false;
  private readonly onWebMessage: (ev: { data: unknown }) => void;
  private readonly onNodeMessage: (data: unknown) => void;

  constructor(port: MessagePortLike, options: { timeoutMs?: number | undefined } = {}) {
    this.port = port;
    this.timeoutMs = Math.max(50, options.timeoutMs ?? 10_000);

    const handleRaw = (raw: unknown) => {
      const msg = (raw && typeof raw === "object" ? raw : null) as Record<string, unknown> | null;
      if (!msg || typeof msg["id"] !== "string") return;
      const pending = this.pending.get(msg["id"]);
      if (!pending) return;
      this.pending.delete(msg["id"]);
      clearTimeout(pending.timer);

      if (msg["error"] !== undefined && msg["error"] !== null) {
        const errObj = msg["error"];
        const errText =
          typeof errObj === "string"
            ? errObj
            : typeof (errObj as { message?: unknown })?.message === "string"
              ? String((errObj as { message: unknown }).message)
              : JSON.stringify(errObj);
        pending.resolve({ ok: false, output: errText, error: errText });
        return;
      }

      const res = msg["result"];
      if (res && typeof res === "object") {
        const rec = res as Record<string, unknown>;
        if (Array.isArray(rec["content"])) {
          const textParts = (rec["content"] as unknown[])
            .map((item) =>
              item && typeof item === "object" && typeof (item as Record<string, unknown>)["text"] === "string"
                ? String((item as Record<string, unknown>)["text"])
                : JSON.stringify(item),
            )
            .join("\n");
          const isError = Boolean(rec["isError"]);
          pending.resolve({
            ok: !isError,
            output: textParts,
            ...(isError ? { error: textParts } : {}),
            ...(typeof rec["fuelUsed"] === "number" ? { fuelUsed: rec["fuelUsed"] } : {}),
          });
          return;
        }
        const ok = typeof rec["ok"] === "boolean" ? rec["ok"] : true;
        const output = typeof rec["output"] === "string" ? rec["output"] : JSON.stringify(rec);
        const errorStr = typeof rec["error"] === "string" ? rec["error"] : undefined;
        pending.resolve({
          ok,
          output,
          ...(errorStr !== undefined ? { error: errorStr } : {}),
          ...(typeof rec["fuelUsed"] === "number" ? { fuelUsed: rec["fuelUsed"] } : {}),
          ...(Array.isArray(rec["diagnostics"]) ? { diagnostics: rec["diagnostics"] as HarnessToolDiagnostic[] } : {}),
        });
        return;
      }

      pending.resolve({
        ok: true,
        output: res === undefined ? "" : String(res),
      });
    };

    this.onWebMessage = (ev: { data: unknown }) => handleRaw(ev.data);
    this.onNodeMessage = (data: unknown) => handleRaw(data);

    if (typeof port.addEventListener === "function") {
      port.addEventListener("message", this.onWebMessage);
      port.start?.();
    } else if (typeof port.on === "function") {
      port.on("message", this.onNodeMessage);
    }
  }

  public readonly invoker: McpToolInvoker = async (
    toolName: string,
    args: Record<string, unknown>,
    context: McpToolInvokeContext,
  ): Promise<McpToolInvokeResult> => {
    if (this.disposed) {
      return { ok: false, output: "MCP MessagePort bridge is disposed.", error: "MCP MessagePort bridge is disposed." };
    }
    this.reqSeq += 1;
    const id = `mcp-${this.reqSeq}`;
    return new Promise<McpToolInvokeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          ok: false,
          output: `MCP tool '${toolName}' timed out after ${this.timeoutMs}ms.`,
          error: `MCP tool '${toolName}' timed out after ${this.timeoutMs}ms.`,
        });
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.port.postMessage({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args,
            context,
          },
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        const msg = err instanceof Error ? err.message : String(err);
        resolve({ ok: false, output: msg, error: msg });
      }
    });
  };

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`MCP MessagePort bridge disposed before call '${id}' completed.`));
    }
    this.pending.clear();
    if (typeof this.port.removeEventListener === "function") {
      this.port.removeEventListener("message", this.onWebMessage);
    } else if (typeof this.port.off === "function") {
      this.port.off("message", this.onNodeMessage);
    }
  }
}

/**
 * Attaches an `McpMessagePortBridge` to a `MessagePortLike` endpoint.
 */
export function attachMcpPort(
  port: MessagePortLike,
  options?: { timeoutMs?: number | undefined },
): McpMessagePortBridge {
  return new McpMessagePortBridge(port, options);
}

interface CowWorkspaceNode {
  parent: CowWorkspaceNode | null;
  overlay: Map<string, string | null>;
  depth: number;
}

interface SlotHarnessState {
  slotId: number;
  config: {
    envId: string;
    dialect: string;
    maxTurns: number;
    maxContextTokens: number;
    maxToolOutputChars: number;
    compactionTurnInterval: number;
    editablePaths: readonly string[] | null;
    allowFork: boolean;
    publicSimRunner?: PublicSimRunnerFn | undefined;
  };
  initialPublicFiles: Map<string, string>;
  workspace: CowWorkspaceNode;
  skills: Map<string, string>;
  turnCount: number;
  estimatedContextTokens: number;
  fuelUsed: number;
  fuelBudget: number;
  submitted: boolean;
  historyNotes: string[];
  lastDiagnostics: HarnessToolDiagnostic[];
}

const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_CONTEXT_TOKENS = 2048;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 2000;
const DEFAULT_COMPACTION_INTERVAL = 6;
const DEFAULT_FUEL_BUDGET = 50_000;

function unwrapHarnessRequest(
  eventOrRequest: HarnessWorkerRequest | { data: HarnessWorkerRequest },
): HarnessWorkerRequest {
  if ("data" in eventOrRequest && eventOrRequest.data && typeof eventOrRequest.data === "object") {
    return eventOrRequest.data;
  }
  return eventOrRequest as HarnessWorkerRequest;
}

/**
 * Validates and normalizes a workspace-relative path, rejecting traversal (`..`),
 * absolute paths, drive letters, backslashes, and null bytes.
 */
export function validateSafeWorkspacePath(rawPath: unknown): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof rawPath !== "string") {
    return { ok: false, error: "Path traversal rejected: path must be a non-empty string." };
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Path traversal rejected: empty path." };
  }
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    return { ok: false, error: `Path traversal rejected: illegal character in '${trimmed}'.` };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("~") || /^[A-Za-z]:/.test(trimmed)) {
    return { ok: false, error: `Path traversal rejected: absolute path '${trimmed}' is not allowed.` };
  }
  const rawSegments = trimmed.split("/");
  const cleanSegments: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    if (seg === "" || seg === ".") {
      if (i === 0 && seg === ".") continue;
      return { ok: false, error: `Path traversal rejected: invalid segment in '${trimmed}'.` };
    }
    if (seg === "..") {
      return { ok: false, error: `Path traversal rejected: parent traversal '..' in '${trimmed}'.` };
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    return { ok: false, error: `Path traversal rejected: '${trimmed}' resolves to empty path.` };
  }
  return { ok: true, path: cleanSegments.join("/") };
}

function cowReadFile(node: CowWorkspaceNode, path: string): string | undefined {
  let cur: CowWorkspaceNode | null = node;
  while (cur !== null) {
    if (cur.overlay.has(path)) {
      const val = cur.overlay.get(path);
      return val === null ? undefined : val;
    }
    cur = cur.parent;
  }
  return undefined;
}

function cowWriteFile(node: CowWorkspaceNode, path: string, content: string): void {
  node.overlay.set(path, content);
}

function cowFork(node: CowWorkspaceNode): CowWorkspaceNode {
  return {
    parent: node,
    overlay: new Map<string, string | null>(),
    depth: node.depth + 1,
  };
}

function cowMaterialize(node: CowWorkspaceNode): Record<string, string> {
  const chain: CowWorkspaceNode[] = [];
  let cur: CowWorkspaceNode | null = node;
  while (cur !== null) {
    chain.push(cur);
    cur = cur.parent;
  }
  const merged = new Map<string, string>();
  for (let i = chain.length - 1; i >= 0; i--) {
    for (const [k, v] of chain[i]!.overlay.entries()) {
      if (v === null) {
        merged.delete(k);
      } else {
        merged.set(k, v);
      }
    }
  }
  const out: Record<string, string> = {};
  for (const [k, v] of merged.entries()) {
    out[k] = v;
  }
  return out;
}

function computeWorkspaceDiff(
  initialFiles: Map<string, string>,
  currentNode: CowWorkspaceNode,
): Record<string, string> {
  const current = cowMaterialize(currentNode);
  const diff: Record<string, string> = {};
  for (const [path, content] of Object.entries(current)) {
    if (initialFiles.get(path) !== content) {
      diff[path] = content;
    }
  }
  return diff;
}

function truncateToolOutput(text: string, maxChars: number): { output: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { output: text, truncated: false };
  }
  const suffix = "\n...[truncated]";
  const keep = Math.max(0, maxChars - suffix.length);
  return {
    output: text.slice(0, keep) + suffix,
    truncated: true,
  };
}

function applyUnifiedOrSimplePatch(
  original: string,
  patchText: string,
): { ok: true; content: string } | { ok: false; error: string } {
  const normalizedPatch = patchText.replace(/\r\n/g, "\n");
  const hunkHeaderRe = /^@@\s*-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s*@@/;
  const patchLines = normalizedPatch.split("\n");
  const hasUnifiedHunks = patchLines.some((l) => hunkHeaderRe.test(l));

  if (!hasUnifiedHunks) {
    // Support search/replace blocks: <<<<<<< SEARCH\n...\n=======\n...\n>>>>>>> REPLACE
    const srMatch = normalizedPatch.match(/<<<<<<<[^\n]*\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>>[^\n]*/);
    if (srMatch) {
      const search = srMatch[1]!;
      const replace = srMatch[2]!;
      if (!original.includes(search)) {
        return { ok: false, error: "Patch search block not found in target file." };
      }
      return { ok: true, content: original.replace(search, replace) };
    }
    return { ok: false, error: "Unsupported patch format: expected unified diff @@ hunks or search/replace markers." };
  }

  const origLines = original.length === 0 ? [] : original.replace(/\r\n/g, "\n").split("\n");
  const outLines: string[] = [];
  let origCursor = 0;
  let i = 0;

  while (i < patchLines.length) {
    const line = patchLines[i]!;
    const m = line.match(hunkHeaderRe);
    if (!m) {
      i++;
      continue;
    }
    const oldStart = Math.max(1, Number(m[1])) - 1;
    while (origCursor < oldStart && origCursor < origLines.length) {
      outLines.push(origLines[origCursor]!);
      origCursor++;
    }
    i++;
    while (i < patchLines.length) {
      const hl = patchLines[i]!;
      if (hunkHeaderRe.test(hl)) break;
      if (hl.startsWith("--- ") || hl.startsWith("+++ ")) {
        i++;
        continue;
      }
      if (hl.startsWith("-")) {
        const expected = hl.slice(1);
        if (origCursor >= origLines.length || origLines[origCursor] !== expected) {
          return { ok: false, error: `Patch hunk mismatch at line ${origCursor + 1}: expected '${expected}'.` };
        }
        origCursor++;
      } else if (hl.startsWith("+")) {
        outLines.push(hl.slice(1));
      } else if (hl.startsWith(" ")) {
        const expected = hl.slice(1);
        if (origCursor >= origLines.length || origLines[origCursor] !== expected) {
          return { ok: false, error: `Patch context mismatch at line ${origCursor + 1}: expected '${expected}'.` };
        }
        outLines.push(origLines[origCursor]!);
        origCursor++;
      } else if (hl === "" && i === patchLines.length - 1) {
        // Trailing newline in patch string
      } else {
        return { ok: false, error: `Malformed unified diff line: '${hl}'.` };
      }
      i++;
    }
  }

  while (origCursor < origLines.length) {
    outLines.push(origLines[origCursor]!);
    origCursor++;
  }
  return { ok: true, content: outLines.join("\n") };
}

function inferDialectFromPath(path: string, fallback: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".scad")) return "scad";
  if (lower.endsWith(".sysml")) return "sysml2";
  if (lower.endsWith(".sp") || lower.endsWith(".cir")) return "spice";
  return fallback;
}

function checkEditable(slot: SlotHarnessState, safePath: string): string | null {
  if (!slot.config.editablePaths || slot.config.editablePaths.length === 0) {
    return null;
  }
  if (slot.config.editablePaths.includes(safePath)) {
    return null;
  }
  return `Write rejected: '${safePath}' is not in editablePaths.`;
}

function buildCompactedSummary(slot: SlotHarnessState): string {
  const diff = computeWorkspaceDiff(slot.initialPublicFiles, slot.workspace);
  const modified = Object.keys(diff);
  const recentNotes = slot.historyNotes.slice(-6).join(" | ");
  const diagErrors = slot.lastDiagnostics.filter((d) => d.severity === "error").length;
  return [
    `[Compacted Context @ turn ${slot.turnCount}]`,
    `env=${slot.config.envId}`,
    `modifiedFiles=${modified.length > 0 ? modified.join(",") : "none"}`,
    `diagErrors=${diagErrors}`,
    recentNotes ? `recent=${recentNotes}` : "",
  ]
    .filter((s) => s.length > 0)
    .join(" ");
}

/**
 * Creates a stateful browser harness worker handler managing public-only slot
 * workspaces, O(1) CoW slot forking, tool execution, truncation, and compaction.
 */
export function createBrowserHarnessWorkerHandler(
  postMessage: HarnessWorkerPostMessageFn,
  options: BrowserHarnessWorkerOptions = {},
): HarnessWorkerMessageHandler {
  const slots = new Map<number, SlotHarnessState>();
  const mcpTools = new Map<string, McpToolDefinition>();
  for (const t of options.mcpTools ?? []) {
    mcpTools.set(t.name, t);
  }
  let mcpBridge: McpMessagePortBridge | null = options.mcpPort ? attachMcpPort(options.mcpPort) : null;
  const mcpInvoker: McpToolInvoker | undefined = options.mcpInvoker;

  const attachPortToHandler = (port: MessagePortLike): McpMessagePortBridge => {
    mcpBridge?.dispose();
    mcpBridge = attachMcpPort(port);
    return mcpBridge;
  };

  const requireSlot = (slotId: number): SlotHarnessState => {
    const slot = slots.get(slotId);
    if (!slot) {
      throw new Error(`Harness slot ${slotId} is not initialized. Call episode_start first.`);
    }
    return slot;
  };

  const executeToolCall = async (slot: SlotHarnessState, call: HarnessToolCall): Promise<HarnessToolResult> => {
    const maxChars = slot.config.maxToolOutputChars;
    const args = call.args ?? {};

    const makeResult = (
      ok: boolean,
      rawOutput: string,
      extra?: {
        error?: string | undefined;
        diagnostics?: HarnessToolDiagnostic[] | undefined;
        submitted?: boolean | undefined;
      },
    ): HarnessToolResult => {
      const { output, truncated } = truncateToolOutput(rawOutput, maxChars);
      return {
        ...(call.callId !== undefined ? { callId: call.callId } : {}),
        tool: call.tool,
        ok,
        output,
        truncated,
        ...(extra?.error !== undefined ? { error: extra.error } : {}),
        ...(extra?.diagnostics !== undefined ? { diagnostics: extra.diagnostics } : {}),
        ...(extra?.submitted !== undefined ? { submitted: extra.submitted } : {}),
      };
    };

    switch (call.tool) {
      case "read_file": {
        const pathCheck = validateSafeWorkspacePath(args["path"]);
        if (!pathCheck.ok) {
          return makeResult(false, pathCheck.error, { error: pathCheck.error });
        }
        const content = cowReadFile(slot.workspace, pathCheck.path);
        if (content === undefined) {
          const err = `File not found in public workspace: '${pathCheck.path}'.`;
          return makeResult(false, err, { error: err });
        }
        slot.historyNotes.push(`read(${pathCheck.path})`);
        return makeResult(true, content);
      }

      case "edit_file": {
        const pathCheck = validateSafeWorkspacePath(args["path"]);
        if (!pathCheck.ok) {
          return makeResult(false, pathCheck.error, { error: pathCheck.error });
        }
        const editErr = checkEditable(slot, pathCheck.path);
        if (editErr) {
          return makeResult(false, editErr, { error: editErr });
        }

        if (typeof args["content"] === "string") {
          cowWriteFile(slot.workspace, pathCheck.path, args["content"]);
          slot.historyNotes.push(`edit(${pathCheck.path})`);
          return makeResult(true, `Updated '${pathCheck.path}' (${args["content"].length} chars).`);
        }

        if (typeof args["target"] === "string" && typeof args["replacement"] === "string") {
          const prev = cowReadFile(slot.workspace, pathCheck.path);
          if (prev === undefined) {
            const err = `Cannot edit missing file '${pathCheck.path}'.`;
            return makeResult(false, err, { error: err });
          }
          if (!prev.includes(args["target"])) {
            const err = `Target snippet not found in '${pathCheck.path}'.`;
            return makeResult(false, err, { error: err });
          }
          const next = prev.replace(args["target"], args["replacement"]);
          cowWriteFile(slot.workspace, pathCheck.path, next);
          slot.historyNotes.push(`edit(${pathCheck.path})`);
          return makeResult(true, `Replaced target in '${pathCheck.path}' (${next.length} chars).`);
        }

        const err = "edit_file requires either 'content' or ('target' and 'replacement').";
        return makeResult(false, err, { error: err });
      }

      case "apply_patch": {
        const pathCheck = validateSafeWorkspacePath(args["path"]);
        if (!pathCheck.ok) {
          return makeResult(false, pathCheck.error, { error: pathCheck.error });
        }
        const editErr = checkEditable(slot, pathCheck.path);
        if (editErr) {
          return makeResult(false, editErr, { error: editErr });
        }
        const prev = cowReadFile(slot.workspace, pathCheck.path);
        if (prev === undefined) {
          const err = `Cannot patch missing file '${pathCheck.path}'.`;
          return makeResult(false, err, { error: err });
        }
        if (typeof args["patch"] !== "string") {
          const err = "apply_patch requires a string 'patch' argument.";
          return makeResult(false, err, { error: err });
        }
        const patched = applyUnifiedOrSimplePatch(prev, args["patch"]);
        if (!patched.ok) {
          return makeResult(false, patched.error, { error: patched.error });
        }
        cowWriteFile(slot.workspace, pathCheck.path, patched.content);
        slot.historyNotes.push(`patch(${pathCheck.path})`);
        return makeResult(true, `Patched '${pathCheck.path}' (${patched.content.length} chars).`);
      }

      case "check_diagnostics": {
        const files = cowMaterialize(slot.workspace);
        let targetPaths: string[];
        if (args["path"] !== undefined) {
          const pathCheck = validateSafeWorkspacePath(args["path"]);
          if (!pathCheck.ok) {
            return makeResult(false, pathCheck.error, { error: pathCheck.error });
          }
          if (files[pathCheck.path] === undefined) {
            const err = `File not found for diagnostics: '${pathCheck.path}'.`;
            return makeResult(false, err, { error: err });
          }
          targetPaths = [pathCheck.path];
        } else {
          targetPaths = Object.keys(files).sort();
        }

        const diags: HarnessToolDiagnostic[] = [];
        for (const p of targetPaths) {
          const src = files[p] ?? "";
          const dialect = inferDialectFromPath(p, slot.config.dialect);
          const cert = certifyModalityExample({
            source: src,
            uri: `harness://${slot.config.envId}/${p}`,
            dialect,
          });
          for (const reason of cert.reasons) {
            diags.push({ severity: "error", message: reason, file: p });
          }
        }
        slot.lastDiagnostics = diags;
        slot.historyNotes.push(`diag(errors=${diags.length})`);
        const summary =
          diags.length === 0
            ? `Diagnostics clean across ${targetPaths.length} file(s).`
            : diags.map((d) => `[${d.severity}] ${d.file ?? ""}: ${d.message}`).join("\n");
        return makeResult(diags.length === 0, summary, { diagnostics: diags });
      }

      case "run_public_sim": {
        const files = cowMaterialize(slot.workspace);
        if (slot.config.publicSimRunner) {
          const simRes = await slot.config.publicSimRunner(files, slot.config.dialect);
          slot.historyNotes.push(`sim(ok=${simRes.ok})`);
          return makeResult(simRes.ok, simRes.summary);
        }
        const combined = Object.entries(files)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, content]) => content)
          .join("\n\n");
        const cert = certifyModalityExample({
          source: combined,
          uri: `harness://${slot.config.envId}/public_sim.${slot.config.dialect}`,
          dialect: slot.config.dialect,
        });
        slot.historyNotes.push(`sim(passed=${cert.passed})`);
        const msg = cert.passed
          ? `Public simulation readiness passed (fingerprint=${cert.physicalFingerprint}).`
          : `Public simulation failed: ${cert.reasons.join("; ")}`;
        return makeResult(cert.passed, msg);
      }

      case "read_skill": {
        const skillNameRaw = args["name"] ?? args["skill"];
        const pathCheck = validateSafeWorkspacePath(skillNameRaw);
        if (!pathCheck.ok) {
          return makeResult(false, pathCheck.error, { error: pathCheck.error });
        }
        const body = slot.skills.get(pathCheck.path);
        if (body === undefined) {
          const err = `Skill '${pathCheck.path}' not found.`;
          return makeResult(false, err, { error: err });
        }
        slot.historyNotes.push(`skill(${pathCheck.path})`);
        return makeResult(true, body);
      }

      case "submit": {
        slot.submitted = true;
        slot.historyNotes.push("submit");
        const diff = computeWorkspaceDiff(slot.initialPublicFiles, slot.workspace);
        return makeResult(true, `Submitted ${Object.keys(diff).length} modified file(s) for verification.`, {
          submitted: true,
        });
      }

      default: {
        const invoker = mcpInvoker ?? mcpBridge?.invoker;
        if (!invoker) {
          const err = `Unsupported harness tool '${String(call.tool)}'.`;
          return makeResult(false, err, { error: err });
        }
        if (mcpTools.size > 0 && !mcpTools.has(call.tool)) {
          const err = `Unsupported harness tool '${String(call.tool)}'.`;
          return makeResult(false, err, { error: err });
        }

        const sanitizedArgs: Record<string, unknown> = { ...args };
        if (sanitizedArgs["path"] !== undefined) {
          const pathCheck = validateSafeWorkspacePath(sanitizedArgs["path"]);
          if (!pathCheck.ok) {
            return makeResult(false, pathCheck.error, { error: pathCheck.error });
          }
          sanitizedArgs["path"] = pathCheck.path;
        }
        if (Array.isArray(sanitizedArgs["paths"])) {
          const cleanPaths: string[] = [];
          for (const rawP of sanitizedArgs["paths"]) {
            const pathCheck = validateSafeWorkspacePath(rawP);
            if (!pathCheck.ok) {
              return makeResult(false, pathCheck.error, { error: pathCheck.error });
            }
            cleanPaths.push(pathCheck.path);
          }
          sanitizedArgs["paths"] = cleanPaths;
        }

        const toolDef = mcpTools.get(call.tool);
        const baseFuel = Math.max(1, toolDef?.fuelCost ?? 50);
        const fuelRemaining = Math.max(0, slot.fuelBudget - slot.fuelUsed);
        if (fuelRemaining < baseFuel) {
          const err = `Fuel budget exhausted for MCP tool '${call.tool}' (remaining=${fuelRemaining}, required=${baseFuel}).`;
          return makeResult(false, err, { error: err });
        }

        const mcpRes = await invoker(call.tool, sanitizedArgs, {
          slotId: slot.slotId,
          envId: slot.config.envId,
          dialect: slot.config.dialect,
          files: cowMaterialize(slot.workspace),
          fuelRemaining,
        });
        const consumed = Math.max(baseFuel, Math.floor(mcpRes.fuelUsed ?? baseFuel));
        slot.fuelUsed += consumed;
        slot.historyNotes.push(`mcp(${call.tool},fuel=${consumed})`);
        if (mcpRes.diagnostics && mcpRes.diagnostics.length > 0) {
          slot.lastDiagnostics = mcpRes.diagnostics;
        }
        return makeResult(mcpRes.ok, mcpRes.output, {
          ...(mcpRes.error !== undefined ? { error: mcpRes.error } : {}),
          ...(mcpRes.diagnostics !== undefined ? { diagnostics: mcpRes.diagnostics } : {}),
        });
      }
    }
  };

  const handlerFn = async (eventOrRequest: HarnessWorkerRequest | { data: HarnessWorkerRequest }): Promise<void> => {
    const req = unwrapHarnessRequest(eventOrRequest);

    try {
      if (req.type === "register_mcp_tools") {
        if (req.replace) {
          mcpTools.clear();
        }
        for (const t of req.tools) {
          mcpTools.set(t.name, t);
        }
        postMessage({
          id: req.id,
          type: "done",
          result: {
            registeredTools: req.tools.map((t) => t.name),
            totalTools: mcpTools.size,
          },
        });
        return;
      }

      if (req.type === "episode_start") {
        const cfg = req.config ?? {};
        const initialPublicFiles = new Map<string, string>();
        const rootOverlay = new Map<string, string | null>();
        for (const [rawKey, val] of Object.entries(req.publicFiles ?? {})) {
          const check = validateSafeWorkspacePath(rawKey);
          if (!check.ok) {
            throw new Error(check.error);
          }
          const text = String(val);
          initialPublicFiles.set(check.path, text);
          rootOverlay.set(check.path, text);
        }

        const skillsMap = new Map<string, string>();
        const mergedSkills = { ...(cfg.skills ?? {}), ...(req.skills ?? {}) };
        for (const [rawSkill, body] of Object.entries(mergedSkills)) {
          const check = validateSafeWorkspacePath(rawSkill);
          if (check.ok) {
            skillsMap.set(check.path, String(body));
          }
        }

        const initialPromptChars = req.initialPrompt?.length ?? 0;
        const slotState: SlotHarnessState = {
          slotId: req.slotId,
          config: {
            envId: cfg.envId ?? "default-env",
            dialect: cfg.dialect ?? "modelica",
            maxTurns: Math.max(1, cfg.maxTurns ?? DEFAULT_MAX_TURNS),
            maxContextTokens: Math.max(64, cfg.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS),
            maxToolOutputChars: Math.max(32, cfg.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS),
            compactionTurnInterval: Math.max(1, cfg.compactionTurnInterval ?? DEFAULT_COMPACTION_INTERVAL),
            editablePaths: cfg.editablePaths ? [...cfg.editablePaths] : null,
            allowFork: cfg.allowFork ?? true,
            ...(cfg.publicSimRunner !== undefined ? { publicSimRunner: cfg.publicSimRunner } : {}),
          },
          initialPublicFiles,
          workspace: {
            parent: null,
            overlay: rootOverlay,
            depth: 0,
          },
          skills: skillsMap,
          turnCount: 0,
          estimatedContextTokens: Math.ceil(initialPromptChars / 4),
          fuelUsed: 0,
          fuelBudget: Math.max(100, cfg.fuelBudget ?? options.fuelBudget ?? DEFAULT_FUEL_BUDGET),
          submitted: false,
          historyNotes: [],
          lastDiagnostics: [],
        };
        slots.set(req.slotId, slotState);

        postMessage({
          id: req.id,
          type: "done",
          result: {
            slotId: req.slotId,
            initialized: true,
            fileCount: initialPublicFiles.size,
          },
        });
        return;
      }

      if (req.type === "fork_slot") {
        const src = requireSlot(req.srcSlotId);
        if (!src.config.allowFork) {
          throw new Error(`Forking is disabled for env '${src.config.envId}'.`);
        }

        const forkedWorkspace = cowFork(src.workspace);
        let editedPath: string | undefined;
        if (req.editedFile) {
          const check = validateSafeWorkspacePath(req.editedFile.path);
          if (!check.ok) {
            throw new Error(check.error);
          }
          const editErr = checkEditable(src, check.path);
          if (editErr) {
            throw new Error(editErr);
          }
          cowWriteFile(forkedWorkspace, check.path, req.editedFile.content);
          editedPath = check.path;
        }

        const dstState: SlotHarnessState = {
          slotId: req.dstSlotId,
          config: { ...src.config },
          initialPublicFiles: src.initialPublicFiles, // shared immutable reference
          workspace: forkedWorkspace,
          skills: src.skills,
          turnCount: src.turnCount,
          estimatedContextTokens: src.estimatedContextTokens,
          fuelUsed: src.fuelUsed,
          fuelBudget: src.fuelBudget,
          submitted: false,
          historyNotes: [...src.historyNotes, ...(editedPath ? [`fork_edit(${editedPath})`] : ["fork"])],
          lastDiagnostics: [...src.lastDiagnostics],
        };
        slots.set(req.dstSlotId, dstState);

        postMessage({
          id: req.id,
          type: "done",
          result: {
            srcSlotId: req.srcSlotId,
            dstSlotId: req.dstSlotId,
            forkDepth: forkedWorkspace.depth,
            ...(editedPath !== undefined ? { editedPath } : {}),
          },
        });
        return;
      }

      if (req.type === "tool_calls") {
        const slot = requireSlot(req.slotId);
        slot.turnCount += 1;

        const results: HarnessToolResult[] = [];
        let outputChars = 0;
        for (let i = 0; i < req.calls.length; i++) {
          const res = await executeToolCall(slot, req.calls[i]!);
          results.push(res);
          outputChars += res.output.length;
        }

        if (req.currentContextTokens !== undefined) {
          slot.estimatedContextTokens = Math.max(0, req.currentContextTokens);
        } else {
          slot.estimatedContextTokens += Math.max(1, Math.ceil(outputChars / 4));
        }

        const hitInterval = slot.turnCount > 0 && slot.turnCount % slot.config.compactionTurnInterval === 0;
        const hitTokenBudget = slot.estimatedContextTokens >= Math.floor(0.75 * slot.config.maxContextTokens);

        let compacted = false;
        let compactedSummary: string | undefined;
        if (hitInterval || hitTokenBudget) {
          compacted = true;
          compactedSummary = buildCompactedSummary(slot);
          slot.estimatedContextTokens = Math.ceil(compactedSummary.length / 4);
        }

        const payload: HarnessTurnResponsePayload = {
          slotId: slot.slotId,
          turnCount: slot.turnCount,
          results,
          submitted: slot.submitted,
          compacted,
          ...(compactedSummary !== undefined ? { compactedSummary } : {}),
          estimatedContextTokens: slot.estimatedContextTokens,
          diagnostics: [...slot.lastDiagnostics],
          fuelUsed: slot.fuelUsed,
          ...(slot.submitted
            ? {
                workspaceDiff: computeWorkspaceDiff(slot.initialPublicFiles, slot.workspace),
                publicSnapshot: cowMaterialize(slot.workspace),
              }
            : {}),
        };

        postMessage({
          id: req.id,
          type: "done",
          result: payload,
        });
        return;
      }

      if (req.type === "get_workspace") {
        const slot = requireSlot(req.slotId);
        postMessage({
          id: req.id,
          type: "done",
          result: {
            slotId: slot.slotId,
            files: cowMaterialize(slot.workspace),
            workspaceDiff: computeWorkspaceDiff(slot.initialPublicFiles, slot.workspace),
          },
        });
        return;
      }

      if (req.type === "reset_slot") {
        slots.delete(req.slotId);
        postMessage({
          id: req.id,
          type: "done",
          result: { slotId: req.slotId, reset: true },
        });
        return;
      }

      postMessage({
        id: (req as { id: string }).id,
        type: "error",
        error: `Unsupported harness worker request type: '${String((req as { type?: unknown }).type)}'.`,
      });
    } catch (err) {
      postMessage({
        id: req.id,
        type: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handle: HarnessWorkerMessageHandler = Object.assign(handlerFn, {
    attachMcpPort: attachPortToHandler,
  });
  return handle;
}

// Auto-register when executed inside a browser DedicatedWorkerGlobalScope
const workerGlobal = globalThis as {
  DedicatedWorkerGlobalScope?: unknown;
  postMessage?: ((message: HarnessWorkerResponse) => void) | undefined;
  addEventListener?: ((type: string, listener: (ev: { data: HarnessWorkerRequest }) => void) => void) | undefined;
};

if (
  typeof workerGlobal.DedicatedWorkerGlobalScope === "function" &&
  workerGlobal instanceof (workerGlobal.DedicatedWorkerGlobalScope as new () => object) &&
  typeof workerGlobal.postMessage === "function" &&
  typeof workerGlobal.addEventListener === "function"
) {
  const handleMessage = createBrowserHarnessWorkerHandler((msg) => {
    workerGlobal.postMessage!(msg);
  });
  workerGlobal.addEventListener("message", (ev) => {
    void handleMessage(ev);
  });
}
