// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ApiPaths } from "../generated/api-types.js";
import { getApiUrl, getToken, validateRegistryUrl } from "./auth.js";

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
  const res = await fetch(`${baseUrl}/api/v1/admin/sudo/verify`, {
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

export async function apiFetchJson<T>(
  apiUrl: string,
  endpoint: string,
  init: RequestInit & { token?: string | undefined; sudoToken?: string | undefined } = {},
): Promise<T> {
  const baseUrl = normalizeApiUrl(apiUrl);
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const { token, sudoToken, headers: initHeaders, ...rest } = init;
  const mergedHeaders = buildApiHeaders({
    token,
    sudoToken,
    contentType: rest.body && typeof rest.body === "string" ? "application/json" : undefined,
    extra:
      initHeaders && !Array.isArray(initHeaders) && !(initHeaders instanceof Headers)
        ? (initHeaders as Record<string, string>)
        : undefined,
  });

  const res = await fetch(`${baseUrl}${path}`, {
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
    params?: Record<string, unknown> | undefined;
    query?: Record<string, unknown> | undefined;
    body?: unknown;
  };

  const resolvedPath = interpolatePathTemplate(String(pathTemplate), opts.params);
  const queryString = buildQueryString(opts.query);
  const endpoint = `${resolvedPath}${queryString}`;

  const init: RequestInit & { token?: string | undefined; sudoToken?: string | undefined } = {
    method: method.toUpperCase(),
  };
  if (opts.token !== undefined) init.token = opts.token;
  if (opts.sudoToken !== undefined) init.sudoToken = opts.sudoToken;
  if (opts.headers !== undefined) init.headers = opts.headers;
  if (opts.body !== undefined) {
    init.body = JSON.stringify(opts.body);
  }

  return apiFetchJson<ApiResponse<P, M>>(apiUrl, endpoint, init);
}
