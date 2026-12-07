// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ApiPaths } from "../generated/api-types.js";
import { getApiUrl, getToken, validateRegistryUrl } from "./auth.js";

export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_USER_AGENT = "modelscript-cli";
const DEFAULT_MAX_RETRIES = 2;
const MAX_RETRIES_BOUND = 5;
const DEFAULT_RETRY_BASE_DELAY_MS = 200;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_AFTER_MS = 5_000;

const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);
const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

export interface FetchWithTimeoutInit extends RequestInit {
  timeoutMs?: number | undefined;
  retries?: number | undefined;
  retryable?: boolean | undefined;
  retryBaseDelayMs?: number | undefined;
}

function resolveHttpTimeoutMs(overrideMs?: number): number {
  if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
    return overrideMs;
  }
  const envRaw = process.env["MODELSCRIPT_HTTP_TIMEOUT_MS"];
  if (envRaw) {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_HTTP_TIMEOUT_MS;
}

function combineAbortSignals(
  callerSignal: AbortSignal | null | undefined,
  timeoutSignal: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!callerSignal) {
    return { signal: timeoutSignal, cleanup: () => {} };
  }

  const abortSignalCtor = AbortSignal as typeof AbortSignal & {
    any?: (signals: AbortSignal[]) => AbortSignal;
  };
  if (typeof abortSignalCtor.any === "function") {
    return {
      signal: abortSignalCtor.any([callerSignal, timeoutSignal]),
      cleanup: () => {},
    };
  }

  const controller = new AbortController();
  const onCallerAbort = (): void => {
    controller.abort(callerSignal.reason);
  };
  const onTimeoutAbort = (): void => {
    controller.abort(timeoutSignal.reason);
  };

  if (callerSignal.aborted) {
    controller.abort(callerSignal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (timeoutSignal.aborted) {
    controller.abort(timeoutSignal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }

  callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      callerSignal.removeEventListener("abort", onCallerAbort);
      timeoutSignal.removeEventListener("abort", onTimeoutAbort);
    },
  };
}

function isAbortOrTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (isAbortOrTimeoutError(err)) return false;

  const withCause = err as { code?: unknown; cause?: { code?: unknown } };
  const code = withCause.code ?? withCause.cause?.code;
  if (code === "ERR_INVALID_URL") return false;
  if (typeof code === "string") {
    return TRANSIENT_NETWORK_ERROR_CODES.has(code);
  }
  return err instanceof TypeError && /fetch failed|network/i.test(err.message);
}

function parseSmallRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    if (Number.isFinite(ms) && ms >= 0 && ms <= MAX_RETRY_AFTER_MS) {
      return ms;
    }
    return undefined;
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const deltaMs = dateMs - Date.now();
    if (deltaMs <= 0) return 0;
    if (deltaMs <= MAX_RETRY_AFTER_MS) return deltaMs;
  }
  return undefined;
}

function computeRetryDelayMs(attempt: number, baseDelayMs: number, retryAfterHeader: string | null): number {
  const retryAfterMs = parseSmallRetryAfterMs(retryAfterHeader);
  if (retryAfterMs !== undefined) {
    return retryAfterMs;
  }
  return Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal.aborted ? Promise.reject(signal.reason) : Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Fetch wrapper enforcing a timeout (`MODELSCRIPT_HTTP_TIMEOUT_MS` or 30s default),
 * merging `User-Agent: modelscript-cli`, and performing bounded exponential-backoff
 * retries for idempotent (or explicitly retryable) requests on 429/502/503/504 or
 * transient network errors.
 */
export async function fetchWithTimeout(url: string | URL, init: FetchWithTimeoutInit = {}): Promise<Response> {
  const {
    timeoutMs: timeoutOverrideMs,
    retries: retriesOverride,
    retryable,
    retryBaseDelayMs: baseDelayOverrideMs,
    headers: initHeaders,
    signal: callerSignal,
    ...restInit
  } = init;

  const timeoutMs = resolveHttpTimeoutMs(timeoutOverrideMs);
  const method = (restInit.method ?? "GET").toUpperCase();
  const isIdempotent = method === "GET" || method === "HEAD";
  const allowRetry = retryable ?? isIdempotent;
  const maxRetries = allowRetry ? Math.max(0, Math.min(retriesOverride ?? DEFAULT_MAX_RETRIES, MAX_RETRIES_BOUND)) : 0;
  const baseDelayMs =
    typeof baseDelayOverrideMs === "number" && Number.isFinite(baseDelayOverrideMs) && baseDelayOverrideMs >= 0
      ? baseDelayOverrideMs
      : DEFAULT_RETRY_BASE_DELAY_MS;

  const headers = new Headers(initHeaders);
  if (!headers.has("user-agent")) {
    headers.set("User-Agent", DEFAULT_USER_AGENT);
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const { signal, cleanup } = combineAbortSignals(callerSignal, timeoutSignal);

  try {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          ...restInit,
          headers,
          signal,
        });

        if (RETRYABLE_STATUS_CODES.has(res.status) && attempt < maxRetries) {
          const retryAfter = res.headers.get("retry-after");
          await res.body?.cancel().catch(() => {});
          const delayMs = computeRetryDelayMs(attempt, baseDelayMs, retryAfter);
          await sleepWithSignal(delayMs, signal);
          continue;
        }

        return res;
      } catch (err) {
        if (signal.aborted || isAbortOrTimeoutError(err) || !isTransientNetworkError(err) || attempt >= maxRetries) {
          throw err;
        }
        const delayMs = computeRetryDelayMs(attempt, baseDelayMs, null);
        await sleepWithSignal(delayMs, signal);
      }
    }

    throw new Error("Unreachable retry loop termination");
  } finally {
    cleanup();
  }
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string | undefined;
  public readonly body?: unknown;

  constructor(message: string, status: number, code?: string, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function normalizeApiUrl(url?: string): string {
  return validateRegistryUrl(url || getApiUrl());
}

export interface ApiHeaderOptions {
  token?: string | undefined;
  sudoToken?: string | undefined;
  contentType?: string | undefined;
  extra?: Record<string, string> | undefined;
}

export function buildApiHeaders(opts: ApiHeaderOptions = {}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (opts.contentType) {
    headers["Content-Type"] = opts.contentType;
  }
  const token = opts.token ?? getToken();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  const sudoToken = opts.sudoToken ?? process.env["MODELSCRIPT_SUDO_TOKEN"];
  if (sudoToken) {
    headers["X-Admin-Sudo-Token"] = sudoToken.trim();
  }
  if (opts.extra) {
    Object.assign(headers, opts.extra);
  }
  return headers;
}

export async function verifyAdminSudo(
  apiUrl: string,
  token: string,
  creds: { password?: string | undefined; totpCode?: string | undefined },
): Promise<string> {
  const baseUrl = normalizeApiUrl(apiUrl);
  const res = await fetchWithTimeout(`${baseUrl}/api/v1/admin/sudo/verify`, {
    method: "POST",
    headers: buildApiHeaders({ token, contentType: "application/json" }),
    body: JSON.stringify({
      ...(creds.password ? { password: creds.password } : {}),
      ...(creds.totpCode ? { totpCode: creds.totpCode } : {}),
    }),
  });

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { error: text };
    }
  }

  if (!res.ok) {
    const errMsg = typeof parsed["error"] === "string" ? parsed["error"] : res.statusText;
    const code = typeof parsed["code"] === "string" ? parsed["code"] : undefined;
    throw new ApiError(`Admin sudo verification failed (${res.status}): ${errMsg}`, res.status, code, parsed);
  }

  const sudoToken = parsed["sudoToken"];
  if (typeof sudoToken !== "string" || !sudoToken) {
    throw new ApiError("Admin sudo verification succeeded but did not return sudoToken", res.status, undefined, parsed);
  }
  return sudoToken;
}

function normalizeHeadersRecord(headers: RequestInit["headers"] | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (key !== undefined && value !== undefined) {
        out[key] = value;
      }
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export async function apiFetchJson<T>(
  apiUrl: string,
  endpoint: string,
  init: FetchWithTimeoutInit & { token?: string | undefined; sudoToken?: string | undefined } = {},
): Promise<T> {
  const baseUrl = normalizeApiUrl(apiUrl);
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const { token, sudoToken, headers: initHeaders, ...rest } = init;
  const mergedHeaders = buildApiHeaders({
    token,
    sudoToken,
    contentType: rest.body && typeof rest.body === "string" ? "application/json" : undefined,
    extra: normalizeHeadersRecord(initHeaders),
  });

  const res = await fetchWithTimeout(`${baseUrl}${path}`, {
    ...rest,
    headers: mergedHeaders,
  });

  let parsed: unknown = {};
  if (typeof res.text === "function") {
    const text = await res.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text };
      }
    }
  } else if (typeof res.json === "function") {
    parsed = await res.json();
  }

  if (!res.ok) {
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const msg = typeof obj["error"] === "string" ? obj["error"] : res.statusText || `HTTP ${res.status}`;
    const code = typeof obj["code"] === "string" ? obj["code"] : undefined;
    throw new ApiError(msg, res.status, code, parsed);
  }

  return parsed as T;
}

export type ApiPath = keyof ApiPaths;
export type ApiMethod<P extends ApiPath> = keyof ApiPaths[P] & string;
type Operation<P extends ApiPath, M extends ApiMethod<P>> = ApiPaths[P][M];
type SuccessStatus = 200 | 201 | 202 | 204;

/**
 * Resolve the typed 2xx response payload for an OpenAPI path template and HTTP method.
 */
export type ApiResponse<P extends ApiPath, M extends ApiMethod<P>> =
  Operation<P, M> extends {
    responses: infer R;
  }
    ? Extract<keyof R, SuccessStatus> extends never
      ? unknown
      : R[Extract<keyof R, SuccessStatus>]
    : unknown;

export interface ApiRequestBaseOptions {
  token?: string | undefined;
  sudoToken?: string | undefined;
  headers?: Record<string, string> | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  retries?: number | undefined;
  retryable?: boolean | undefined;
  retryBaseDelayMs?: number | undefined;
}

type EmptyObj = Record<never, never>;

type ApiOperationParts<Op> = ("params" extends keyof Op ? { params: Op["params"] } : unknown) &
  ("query" extends keyof Op
    ? EmptyObj extends Op["query"]
      ? { query?: Op["query"] | undefined }
      : { query: Op["query"] }
    : unknown) &
  ("body" extends keyof Op
    ? undefined extends Op["body"]
      ? { body?: Op["body"] }
      : EmptyObj extends Op["body"]
        ? { body?: Op["body"] | undefined }
        : { body: Op["body"] }
    : unknown);

export type ApiRequestOptions<P extends ApiPath, M extends ApiMethod<P>> = ApiRequestBaseOptions &
  ApiOperationParts<Operation<P, M>>;

type ApiRequestArgs<P extends ApiPath, M extends ApiMethod<P>> =
  EmptyObj extends ApiOperationParts<Operation<P, M>>
    ? [options?: ApiRequestOptions<P, M>]
    : [options: ApiRequestOptions<P, M>];

function interpolatePathTemplate(pathTemplate: string, params: Record<string, unknown> | undefined): string {
  return pathTemplate.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => {
    const value = params?.[key];
    if (value === undefined || value === null) {
      throw new Error(`Missing required path parameter '${key}' for '${pathTemplate}'`);
    }
    return encodeURIComponent(String(value));
  });
}

function buildQueryString(query: Record<string, unknown> | undefined): string {
  if (!query) {
    return "";
  }
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

/**
 * Strongly typed REST client wrapper bound to generated OpenAPI `ApiPaths`.
 * Enforces path params, query params, JSON request body, and 2xx response shape at compile time.
 */
export async function apiRequest<P extends ApiPath, M extends ApiMethod<P>>(
  apiUrl: string,
  method: M,
  pathTemplate: P,
  ...args: ApiRequestArgs<P, M>
): Promise<ApiResponse<P, M>> {
  const opts = (args[0] ?? {}) as {
    token?: string | undefined;
    sudoToken?: string | undefined;
    headers?: Record<string, string> | undefined;
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    retries?: number | undefined;
    retryable?: boolean | undefined;
    retryBaseDelayMs?: number | undefined;
    params?: Record<string, unknown> | undefined;
    query?: Record<string, unknown> | undefined;
    body?: unknown;
  };

  const resolvedPath = interpolatePathTemplate(String(pathTemplate), opts.params);
  const queryString = buildQueryString(opts.query);
  const endpoint = `${resolvedPath}${queryString}`;

  const init: FetchWithTimeoutInit & { token?: string | undefined; sudoToken?: string | undefined } = {
    method: method.toUpperCase(),
  };
  if (opts.token !== undefined) init.token = opts.token;
  if (opts.sudoToken !== undefined) init.sudoToken = opts.sudoToken;
  if (opts.headers !== undefined) init.headers = opts.headers;
  if (opts.timeoutMs !== undefined) init.timeoutMs = opts.timeoutMs;
  if (opts.signal !== undefined) init.signal = opts.signal;
  if (opts.retries !== undefined) init.retries = opts.retries;
  if (opts.retryable !== undefined) init.retryable = opts.retryable;
  if (opts.retryBaseDelayMs !== undefined) init.retryBaseDelayMs = opts.retryBaseDelayMs;
  if (opts.body !== undefined) {
    init.body = JSON.stringify(opts.body);
  }

  return apiFetchJson<ApiResponse<P, M>>(apiUrl, endpoint, init);
}
