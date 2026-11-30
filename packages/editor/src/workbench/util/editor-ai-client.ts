// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ensureSharedLocalAiEngine,
  getLastLocalAiError,
  isSharedLocalWebLLMLoaded,
  isWebGpuAvailable,
} from "../../internal/local-ai-runtime";
import {
  EDITOR_CORE_TOOLS,
  EDITOR_EXTENDED_TOOLS,
  executeEditorToolCall,
  type EditorDiagnosticSummary,
  type EditorToolCall,
  type EditorToolDefinition,
  type EditorToolHost,
  type EditorToolResult,
} from "./editor-tool-bridge";

export type ModelScriptAiProviderMode = "auto" | "local" | "local-endpoint" | "editor" | "custom";
export type EditorCustomProtocol = "openai" | "anthropic";

export interface ModelScriptAiSettings {
  mode: ModelScriptAiProviderMode;
  localEndpointUrl: string;
  localEndpointModel: string;
  customProtocol: EditorCustomProtocol;
  customBaseUrl: string;
  customApiKey: string;
  customModel: string;
  directBrowserCustom: boolean;
}

const SETTINGS_STORAGE_KEY = "modelscript:editor_ai_settings";
const API_KEY_SESSION_STORAGE_KEY = "modelscript:editor_ai_api_key";

export const DEFAULT_MODELSCRIPT_AI_SETTINGS: ModelScriptAiSettings = {
  mode: "auto",
  localEndpointUrl: "http://127.0.0.1:11434/v1",
  localEndpointModel: "qwen2.5-coder:7b",
  customProtocol: "openai",
  customBaseUrl: "https://api.openai.com/v1",
  customApiKey: "",
  customModel: "gpt-4o-mini",
  directBrowserCustom: false,
};

export function loadModelScriptAiSettings(): ModelScriptAiSettings {
  if (typeof window === "undefined") return DEFAULT_MODELSCRIPT_AI_SETTINGS;
  let sessionApiKey = "";
  try {
    sessionApiKey = window.sessionStorage?.getItem(API_KEY_SESSION_STORAGE_KEY) ?? "";
  } catch {
    sessionApiKey = "";
  }

  let parsed: Partial<ModelScriptAiSettings> | null = null;
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw) {
      parsed = JSON.parse(raw) as Partial<ModelScriptAiSettings>;
    }
  } catch {
    parsed = null;
  }

  const legacyApiKey =
    parsed && typeof parsed.customApiKey === "string" && parsed.customApiKey.length > 0 ? parsed.customApiKey : "";
  if (legacyApiKey) {
    if (!sessionApiKey) {
      sessionApiKey = legacyApiKey;
      try {
        window.sessionStorage?.setItem(API_KEY_SESSION_STORAGE_KEY, legacyApiKey);
      } catch {
        // Ignore storage errors
      }
    }
    try {
      const { customApiKey: _scrubbed, ...rest } = parsed!;
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ ...rest, customApiKey: "" }));
    } catch {
      // Ignore storage errors
    }
  }

  return {
    ...DEFAULT_MODELSCRIPT_AI_SETTINGS,
    ...(parsed ?? {}),
    customApiKey: sessionApiKey,
  };
}

export function saveModelScriptAiSettings(settings: ModelScriptAiSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ ...settings, customApiKey: "" }));
  } catch {
    // Ignore storage errors
  }
  try {
    if (settings.customApiKey) {
      window.sessionStorage?.setItem(API_KEY_SESSION_STORAGE_KEY, settings.customApiKey);
    } else {
      window.sessionStorage?.removeItem(API_KEY_SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export interface EditorChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string | undefined;
  name?: string | undefined;
  toolCalls?: EditorToolCall[] | undefined;
}

export type EditorComputeDial = "fast-m0" | "auto-escalate" | "certified-m32";

export interface EditorMemoryRetrievalSource {
  chunkId: string;
  sourceKind: string;
  sourceUri: string;
  packageName?: string | undefined;
  packageVersion?: string | undefined;
  dialect: string;
  score: number;
  formalVerified: boolean;
}

export interface EditorMemoryRetrievalEvent {
  type: "memory_retrieval";
  computeDial: EditorComputeDial;
  backend: "diskann";
  latencyMs: number;
  chunkCount: number;
  sources: EditorMemoryRetrievalSource[];
}

export interface EditorTraceCreatedEvent {
  type: "trace_created";
  traceId: string;
  deltaTBefore?: number | undefined;
  deltaTAfter?: number | undefined;
  creditsCharged?: number | undefined;
}

export interface ModelScriptAiContextSnapshot {
  fileName: string;
  dialect: string;
  code: string;
  selectedComponent?: string | undefined;
  diagnostics: EditorDiagnosticSummary[];
}

export interface ModelScriptAiTurnCallbacks {
  onTextDelta?: ((delta: string) => void) | undefined;
  onToolCall?: ((call: EditorToolCall) => void) | undefined;
  onToolResult?: ((result: EditorToolResult) => void) | undefined;
  onMemoryRetrieval?: ((event: EditorMemoryRetrievalEvent) => void) | undefined;
  onTraceCreated?: ((event: EditorTraceCreatedEvent) => void) | undefined;
  onLocalProgress?: ((message: string) => void) | undefined;
  computeDial?: EditorComputeDial | undefined;
  packagePins?: Record<string, string> | undefined;
  allowTrainingOptIn?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface ModelScriptAiTurnResult {
  content: string;
  model: string;
  providerUsed: ModelScriptAiProviderMode;
  traceId?: string | undefined;
  toolResults: EditorToolResult[];
  memoryRetrieval?: EditorMemoryRetrievalEvent | undefined;
}

export interface EditorProvidersInfo {
  editorAvailable: boolean;
  airgapMode: boolean;
  defaultModel: string;
  supportedProtocols: ("openai" | "anthropic" | "mcp-sse")[];
  ollamaQualityModel?: string | undefined;
}

export async function fetchEditorProvidersInfo(signal?: AbortSignal): Promise<EditorProvidersInfo | null> {
  try {
    const res = await fetch("/api/v1/ai/providers", { signal });
    if (!res.ok) return null;
    return (await res.json()) as EditorProvidersInfo;
  } catch {
    return null;
  }
}

export function isEditorLocalWebGpuAvailable(): boolean {
  return isWebGpuAvailable();
}

function stripThinkBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>\s*/gi, "")
    .replace(/<think>[\s\S]*/gi, "")
    .trim();
}

function buildLocalToolPrompt(context: ModelScriptAiContextSnapshot, tools: EditorToolDefinition[]): string {
  const toolDesc = tools
    .map((t) => `- ${t.function.name}: ${t.function.description} params=${JSON.stringify(t.function.parameters)}`)
    .join("\n");
  const diags = context.diagnostics
    .slice(0, 8)
    .map((d) => `[${d.severity}] L${d.line ?? "?"}: ${d.message}`)
    .join("\n");

  return [
    "You are Editor AI, an expert physical modeling assistant.",
    `Active file: ${context.fileName} (${context.dialect})`,
    diags ? `Diagnostics:\n${diags}` : "Diagnostics: none",
    `Source:\n\`\`\`${context.dialect}\n${context.code.slice(0, 4000)}\n\`\`\``,
    'Available tools (to call a tool, respond ONLY with JSON: {"tool":"<name>","arguments":{...}}):',
    toolDesc,
  ].join("\n\n");
}

function tryParseLocalToolCall(text: string): EditorToolCall | null {
  const trimmed = stripThinkBlocks(text);
  const match = trimmed.match(/\{[\s\S]*"tool"\s*:\s*"([^"]+)"[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { tool?: string; arguments?: Record<string, unknown> };
    if (typeof parsed.tool === "string" && parsed.tool.length > 0) {
      return {
        id: `local_${Date.now()}`,
        name: parsed.tool,
        arguments: parsed.arguments ?? {},
      };
    }
  } catch {
    return null;
  }
  return null;
}

interface StreamTurnResponse {
  content: string;
  toolCalls: EditorToolCall[];
  model: string;
  memoryRetrieval?: EditorMemoryRetrievalEvent | undefined;
  traceId?: string | undefined;
}

async function consumeSseResponse(
  res: Response,
  defaultModel: string,
  onTextDelta?: (delta: string) => void,
  onMemoryRetrieval?: (event: EditorMemoryRetrievalEvent) => void,
  onTraceCreated?: (event: EditorTraceCreatedEvent) => void,
): Promise<StreamTurnResponse> {
  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => "");
    throw new Error(`AI request failed (${res.status}): ${errText.slice(0, 300)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let model = defaultModel;
  let memoryRetrieval: EditorMemoryRetrievalEvent | undefined;
  let traceId: string | undefined;
  const toolCalls: EditorToolCall[] = [];
  const openAiPendingTools = new Map<number, { id?: string | undefined; name: string; argsText: string }>();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }

        // 1. Editor SSE format
        if (parsed["type"] === "trace_created" && typeof parsed["traceId"] === "string") {
          traceId = parsed["traceId"];
          onTraceCreated?.({
            type: "trace_created",
            traceId,
            deltaTBefore: typeof parsed["deltaTBefore"] === "number" ? parsed["deltaTBefore"] : undefined,
            deltaTAfter: typeof parsed["deltaTAfter"] === "number" ? parsed["deltaTAfter"] : undefined,
            creditsCharged: typeof parsed["creditsCharged"] === "number" ? parsed["creditsCharged"] : undefined,
          });
          continue;
        }
        if (parsed["type"] === "memory_retrieval" && parsed["backend"] === "diskann") {
          const rawDial = parsed["computeDial"];
          const computeDial: EditorComputeDial =
            rawDial === "fast-m0" || rawDial === "certified-m32" ? rawDial : "auto-escalate";
          const evt: EditorMemoryRetrievalEvent = {
            type: "memory_retrieval",
            computeDial,
            backend: "diskann",
            latencyMs: typeof parsed["latencyMs"] === "number" ? parsed["latencyMs"] : 0,
            chunkCount: typeof parsed["chunkCount"] === "number" ? parsed["chunkCount"] : 0,
            sources: Array.isArray(parsed["sources"]) ? (parsed["sources"] as EditorMemoryRetrievalSource[]) : [],
          };
          memoryRetrieval = evt;
          onMemoryRetrieval?.(evt);
          continue;
        }
        if (parsed["type"] === "text" && typeof parsed["delta"] === "string") {
          content += parsed["delta"];
          onTextDelta?.(parsed["delta"]);
          continue;
        }
        if (parsed["type"] === "tool_calls" && Array.isArray(parsed["toolCalls"])) {
          for (const tc of parsed["toolCalls"] as EditorToolCall[]) {
            toolCalls.push(tc);
          }
          continue;
        }
        if (parsed["type"] === "done" && typeof parsed["model"] === "string") {
          model = parsed["model"];
          continue;
        }
        if (parsed["type"] === "error" && typeof parsed["message"] === "string") {
          throw new Error(parsed["message"]);
        }

        // 2. Direct OpenAI SSE format (local-endpoint / directBrowserCustom)
        if (typeof parsed["model"] === "string") {
          model = parsed["model"];
        }
        const choices = parsed["choices"] as
          | {
              delta?: {
                content?: string | null;
                tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
              };
            }[]
          | undefined;
        const delta = choices?.[0]?.delta;
        if (delta?.content) {
          content += delta.content;
          onTextDelta?.(delta.content);
        }
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const entry = openAiPendingTools.get(idx) ?? { id: tc.id, name: "", argsText: "" };
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name += tc.function.name;
            if (tc.function?.arguments) entry.argsText += tc.function.arguments;
            openAiPendingTools.set(idx, entry);
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (openAiPendingTools.size > 0) {
    for (const [, tc] of Array.from(openAiPendingTools.entries()).sort(([a], [b]) => a - b)) {
      if (!tc.name) continue;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.argsText || "{}") as Record<string, unknown>;
      } catch {
        args = {};
      }
      toolCalls.push({ id: tc.id, name: tc.name, arguments: args });
    }
  }

  return {
    content,
    toolCalls,
    model,
    ...(memoryRetrieval ? { memoryRetrieval } : {}),
    ...(traceId ? { traceId } : {}),
  };
}

function getAuthHeader(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const token =
      window.localStorage.getItem("modelscript-auth-token") ||
      window.localStorage.getItem("token") ||
      window.localStorage.getItem("auth_token");
    if (token) return { Authorization: `Bearer ${token}` };
  } catch {
    // ignore
  }
  return {};
}

export async function runModelScriptAiTurn(
  history: EditorChatMessage[],
  host: EditorToolHost,
  settings: ModelScriptAiSettings,
  callbacks: ModelScriptAiTurnCallbacks = {},
): Promise<ModelScriptAiTurnResult> {
  const MAX_TOOL_ROUNDS = 6;
  const toolResults: EditorToolResult[] = [];
  const context: ModelScriptAiContextSnapshot = {
    fileName: host.getFileName(),
    dialect: host.getDialect(),
    code: host.getCode(),
    selectedComponent: host.getSelectedComponent(),
    diagnostics: host.getDiagnostics(),
  };

  let effectiveMode: ModelScriptAiProviderMode = settings.mode;
  if (effectiveMode === "auto") {
    effectiveMode = isSharedLocalWebLLMLoaded() ? "local" : "editor";
  }

  // 1. Local browser mode (WebLLM / Prompt API)
  if (effectiveMode === "local") {
    const localEngine = await ensureSharedLocalAiEngine(
      callbacks.onLocalProgress,
      "You are Editor AI, an engineering modeling assistant.",
    );
    if (!localEngine) {
      if (settings.mode === "local") {
        const detail = getLastLocalAiError();
        throw new Error(
          detail
            ? `Local browser AI unavailable: ${detail}`
            : "Local browser AI (WebGPU or Chrome Prompt API) is unavailable in this browser.",
        );
      }
      effectiveMode = "editor";
    } else {
      const systemPrompt = buildLocalToolPrompt(context, EDITOR_CORE_TOOLS);
      const loopMessages = [...history];
      let finalContent = "";

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        let replyText = "";
        if (localEngine.kind === "prompt-api") {
          const promptInput = [systemPrompt, ...loopMessages.map((m) => `${m.role.toUpperCase()}: ${m.content}`)].join(
            "\n\n",
          );
          replyText = await localEngine.session.prompt(promptInput);
        } else {
          const res = await localEngine.engine.chat.completions.create({
            messages: [
              { role: "system", content: `${systemPrompt}\n/no_think` },
              ...loopMessages.map((m) => ({
                role: (m.role === "tool" ? "user" : m.role) as "system" | "user" | "assistant",
                content: m.content,
              })),
            ],
            temperature: 0.2,
            max_tokens: 1024,
            stream: false,
            extra_body: { enable_thinking: false },
          });
          replyText = res.choices?.[0]?.message?.content || "";
        }

        const cleaned = stripThinkBlocks(replyText);
        const maybeTool = tryParseLocalToolCall(cleaned);
        if (!maybeTool) {
          finalContent = cleaned;
          callbacks.onTextDelta?.(cleaned);
          break;
        }

        callbacks.onToolCall?.(maybeTool);
        const toolRes = await executeEditorToolCall(host, maybeTool);
        toolResults.push(toolRes);
        callbacks.onToolResult?.(toolRes);

        loopMessages.push({ role: "assistant", content: cleaned, toolCalls: [maybeTool] });
        loopMessages.push({
          role: "tool",
          toolCallId: maybeTool.id,
          name: maybeTool.name,
          content: toolRes.output,
        });
      }

      return {
        content: finalContent,
        model: localEngine.kind === "webllm" ? localEngine.model : "browser-prompt-api",
        providerUsed: "local",
        toolResults,
      };
    }
  }

  // 2. Remote / Local-Endpoint / Editor / Custom OpenAI-or-Anthropic loop
  const workingMessages: EditorChatMessage[] = [...history];
  let finalContent = "";
  let lastMemoryRetrieval: EditorMemoryRetrievalEvent | undefined;
  let lastTraceId: string | undefined;
  let resolvedModel =
    effectiveMode === "local-endpoint"
      ? settings.localEndpointModel
      : effectiveMode === "custom"
        ? settings.customModel
        : "editor-auto";

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    let turnRes: StreamTurnResponse;

    if (
      effectiveMode === "local-endpoint" ||
      (effectiveMode === "custom" && settings.directBrowserCustom && settings.customProtocol === "openai")
    ) {
      const baseUrl = (effectiveMode === "local-endpoint" ? settings.localEndpointUrl : settings.customBaseUrl).replace(
        /\/+$/,
        "",
      );
      const apiKey = effectiveMode === "local-endpoint" ? "ollama" : settings.customApiKey;
      const model = effectiveMode === "local-endpoint" ? settings.localEndpointModel : settings.customModel;

      const systemMsg: EditorChatMessage = {
        role: "system",
        content: buildLocalToolPrompt(context, EDITOR_EXTENDED_TOOLS),
      };
      const wireMessages = [systemMsg, ...workingMessages].map((m) => {
        if (m.role === "tool") {
          return { role: "tool", content: m.content, tool_call_id: m.toolCallId, name: m.name };
        }
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: "assistant",
            content: m.content || null,
            tool_calls: m.toolCalls.map((tc, i) => ({
              id: tc.id || `call_${i}`,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
            })),
          };
        }
        return { role: m.role, content: m.content };
      });

      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: wireMessages,
          tools: EDITOR_EXTENDED_TOOLS,
          tool_choice: "auto",
          stream: true,
        }),
        signal: callbacks.signal,
      });
      turnRes = await consumeSseResponse(res, model, callbacks.onTextDelta, callbacks.onMemoryRetrieval);
    } else {
      // ModelScript Cloud or Backend-proxied Custom BYOK
      const res = await fetch("/api/v1/ai/editor/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...getAuthHeader(),
        },
        body: JSON.stringify({
          messages: workingMessages,
          tools: EDITOR_EXTENDED_TOOLS,
          context: {
            fileName: host.getFileName(),
            dialect: host.getDialect(),
            code: host.getCode(),
            selectedComponent: host.getSelectedComponent(),
            diagnostics: host.getDiagnostics(),
          },
          computeDial: callbacks.computeDial ?? "auto-escalate",
          ...(callbacks.packagePins && Object.keys(callbacks.packagePins).length > 0
            ? { packagePins: callbacks.packagePins }
            : {}),
          ...(callbacks.allowTrainingOptIn !== undefined ? { allowTrainingOptIn: callbacks.allowTrainingOptIn } : {}),
          providerMode: effectiveMode === "custom" ? "custom" : "editor",
          ...(effectiveMode === "custom"
            ? {
                customProvider: {
                  protocol: settings.customProtocol,
                  baseUrl: settings.customBaseUrl,
                  apiKey: settings.customApiKey,
                  model: settings.customModel,
                },
              }
            : {}),
        }),
        signal: callbacks.signal,
      });
      turnRes = await consumeSseResponse(
        res,
        resolvedModel,
        callbacks.onTextDelta,
        callbacks.onMemoryRetrieval,
        callbacks.onTraceCreated,
      );
    }

    resolvedModel = turnRes.model;
    if (turnRes.memoryRetrieval) {
      lastMemoryRetrieval = turnRes.memoryRetrieval;
    }
    if (turnRes.traceId) {
      lastTraceId = turnRes.traceId;
    }
    if (turnRes.content) {
      finalContent += (finalContent ? "\n" : "") + turnRes.content;
    }

    if (turnRes.toolCalls.length === 0) {
      break;
    }

    workingMessages.push({
      role: "assistant",
      content: turnRes.content,
      toolCalls: turnRes.toolCalls,
    });

    for (const tc of turnRes.toolCalls) {
      callbacks.onToolCall?.(tc);
      const toolRes = await executeEditorToolCall(host, tc);
      toolResults.push(toolRes);
      callbacks.onToolResult?.(toolRes);
      workingMessages.push({
        role: "tool",
        toolCallId: tc.id,
        name: tc.name,
        content: toolRes.output,
      });
    }
  }

  return {
    content: finalContent.trim(),
    model: resolvedModel,
    providerUsed: effectiveMode,
    toolResults,
    ...(lastMemoryRetrieval ? { memoryRetrieval: lastMemoryRetrieval } : {}),
    ...(lastTraceId ? { traceId: lastTraceId } : {}),
  };
}

export function fallbackTaskTitle(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim();
  if (!cleaned) return "New AI Task";
  return cleaned.length > 42 ? `${cleaned.slice(0, 39)}…` : cleaned;
}

function sanitizeGeneratedTitle(raw: string, prompt: string): string {
  const cleaned = stripThinkBlocks(raw)
    .replace(/^["'`“”]+|["'`“”.!?:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > 72) {
    return fallbackTaskTitle(prompt);
  }
  return cleaned;
}

export async function generateEditorTaskTitle(
  prompt: string,
  settings: ModelScriptAiSettings,
  signal?: AbortSignal,
): Promise<string> {
  const instruction =
    "Generate a concise 3 to 6 word title for this engineering modeling task. Reply with ONLY the title, no quotes or trailing punctuation.";
  const userContent = prompt.slice(0, 500);

  let effectiveMode: ModelScriptAiProviderMode = settings.mode;
  if (effectiveMode === "auto") {
    effectiveMode = isSharedLocalWebLLMLoaded() ? "local" : "editor";
  }

  try {
    if (effectiveMode === "local") {
      const localEngine = await ensureSharedLocalAiEngine(undefined, instruction);
      if (localEngine?.kind === "prompt-api") {
        const text = await localEngine.session.prompt(`${instruction}\n\n${userContent}`);
        return sanitizeGeneratedTitle(text, prompt);
      }
      if (localEngine?.kind === "webllm") {
        const res = await localEngine.engine.chat.completions.create({
          messages: [
            { role: "system", content: `${instruction}\n/no_think` },
            { role: "user", content: userContent },
          ],
          temperature: 0.2,
          max_tokens: 32,
          stream: false,
          extra_body: { enable_thinking: false },
        });
        return sanitizeGeneratedTitle(res.choices?.[0]?.message?.content || "", prompt);
      }
      return fallbackTaskTitle(prompt);
    }

    if (
      effectiveMode === "local-endpoint" ||
      (effectiveMode === "custom" && settings.directBrowserCustom && settings.customProtocol === "openai")
    ) {
      const baseUrl = (effectiveMode === "local-endpoint" ? settings.localEndpointUrl : settings.customBaseUrl).replace(
        /\/+$/,
        "",
      );
      const apiKey = effectiveMode === "local-endpoint" ? "ollama" : settings.customApiKey;
      const model = effectiveMode === "local-endpoint" ? settings.localEndpointModel : settings.customModel;
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: instruction },
            { role: "user", content: userContent },
          ],
          temperature: 0.2,
          max_tokens: 32,
          stream: false,
        }),
        signal,
      });
      if (!res.ok) return fallbackTaskTitle(prompt);
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      return sanitizeGeneratedTitle(data.choices?.[0]?.message?.content || "", prompt);
    }

    const res = await fetch("/api/v1/ai/editor/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...getAuthHeader(),
      },
      body: JSON.stringify({
        messages: [
          {
            role: "user",
            content: `${instruction}\n\nTask prompt: ${userContent}`,
          },
        ],
        maxTokens: 32,
        temperature: 0.2,
        computeDial: "fast-m0",
        providerMode: effectiveMode === "custom" ? "custom" : "editor",
        ...(effectiveMode === "custom"
          ? {
              customProvider: {
                protocol: settings.customProtocol,
                baseUrl: settings.customBaseUrl,
                apiKey: settings.customApiKey,
                model: settings.customModel,
              },
            }
          : {}),
      }),
      signal,
    });
    const streamRes = await consumeSseResponse(res, "title");
    return sanitizeGeneratedTitle(streamRes.content, prompt);
  } catch {
    return fallbackTaskTitle(prompt);
  }
}

export interface EditorTurnFeedbackPayload {
  userRating?: "up" | "down" | null | undefined;
  failureTags?: string[] | undefined;
  editOutcome?: "none" | "accepted" | "reverted" | "manual_fixed" | undefined;
  userFixedCode?: string | undefined;
  allowTrainingOptIn?: boolean | undefined;
}

export async function submitEditorTurnFeedback(
  traceId: string,
  payload: EditorTurnFeedbackPayload,
): Promise<{
  updated: boolean;
  harvestedToDiskAnn?: boolean;
  creditsAwarded?: number;
  provenanceCid?: string;
} | null> {
  try {
    const res = await fetch(`/api/v1/ai/traces/${encodeURIComponent(traceId)}/feedback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...getAuthHeader(),
      },
      credentials: "include",
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return (await res.json()) as {
      updated: boolean;
      harvestedToDiskAnn?: boolean;
      creditsAwarded?: number;
      provenanceCid?: string;
    };
  } catch {
    return null;
  }
}

export async function escalateEditorTurnToArena(
  traceId: string,
  payload?: {
    title?: string | undefined;
    challengeType?: "fix_it_bounty" | "pairwise_arena" | "tolerance_labeling" | undefined;
  },
): Promise<{ challengeId: number; annotateUrl: string } | null> {
  try {
    const res = await fetch(`/api/v1/ai/traces/${encodeURIComponent(traceId)}/escalate-arena`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...getAuthHeader(),
      },
      credentials: "include",
      body: JSON.stringify(payload ?? {}),
    });
    if (!res.ok) return null;
    return (await res.json()) as { challengeId: number; annotateUrl: string };
  } catch {
    return null;
  }
}
