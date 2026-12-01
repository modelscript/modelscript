// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AxiosRequestConfig } from "axios";

import type { ApiPaths } from "../generated/api-types";
import { api } from "./client";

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

type EmptyObj = Record<never, never>;

type WidenQueryValue<T> = [T] extends [string | undefined] ? string | number | undefined : T;
type WidenQuery<Q> = { [K in keyof Q]: WidenQueryValue<Q[K]> };

type ApiOperationParts<Op> = ("params" extends keyof Op ? { params: Op["params"] } : unknown) &
  ("query" extends keyof Op
    ? EmptyObj extends Op["query"]
      ? { query?: WidenQuery<Op["query"]> | undefined }
      : { query: WidenQuery<Op["query"]> }
    : unknown) &
  ("body" extends keyof Op
    ? undefined extends Op["body"]
      ? { body?: Op["body"] }
      : EmptyObj extends Op["body"]
        ? { body?: Op["body"] | undefined }
        : { body: Op["body"] }
    : unknown);

export interface TypedApiBaseOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeout?: number;
}

export type TypedApiOptions<P extends ApiPath, M extends ApiMethod<P>> = TypedApiBaseOptions &
  ApiOperationParts<Operation<P, M>>;

type TypedApiArgs<P extends ApiPath, M extends ApiMethod<P>> =
  EmptyObj extends ApiOperationParts<Operation<P, M>>
    ? [options?: TypedApiOptions<P, M>]
    : [options: TypedApiOptions<P, M>];

function interpolatePathTemplate(pathTemplate: string, params: Record<string, unknown> | undefined): string {
  const interpolated = pathTemplate.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => {
    const value = params?.[key];
    if (value === undefined || value === null) {
      throw new Error(`Missing required path parameter '${key}' for '${pathTemplate}'`);
    }
    return encodeURIComponent(String(value));
  });
  // `api` already sets `baseURL: "/api/v1"`.
  return interpolated.startsWith("/api/v1/")
    ? interpolated.slice("/api/v1".length)
    : interpolated === "/api/v1"
      ? "/"
      : interpolated;
}

/**
 * Strongly typed Axios wrapper bound to generated OpenAPI `ApiPaths`.
 */
export async function typedApiRequest<P extends ApiPath, M extends ApiMethod<P>>(
  method: M,
  pathTemplate: P,
  ...args: TypedApiArgs<P, M>
): Promise<ApiResponse<P, M>> {
  const opts = (args[0] ?? {}) as {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeout?: number;
    params?: Record<string, unknown>;
    query?: Record<string, unknown>;
    body?: unknown;
  };

  const url = interpolatePathTemplate(String(pathTemplate), opts.params);
  const config: AxiosRequestConfig = {};
  if (opts.query !== undefined) config.params = opts.query;
  if (opts.headers !== undefined) config.headers = opts.headers;
  if (opts.signal !== undefined) config.signal = opts.signal;
  if (opts.timeout !== undefined) config.timeout = opts.timeout;
  const hasConfig = Object.keys(config).length > 0;
  const methodKey = String(method).toLowerCase();

  if (methodKey === "get") {
    const res = await api.get<ApiResponse<P, M>>(url, hasConfig ? config : undefined);
    return res.data;
  }
  if (methodKey === "delete") {
    if (opts.body !== undefined) {
      const res = await api.delete<ApiResponse<P, M>>(url, { ...config, data: opts.body });
      return res.data;
    }
    const res = await api.delete<ApiResponse<P, M>>(url, hasConfig ? config : undefined);
    return res.data;
  }
  if (methodKey === "post") {
    const res = await api.post<ApiResponse<P, M>>(url, opts.body, hasConfig ? config : undefined);
    return res.data;
  }
  if (methodKey === "put") {
    const res = await api.put<ApiResponse<P, M>>(url, opts.body, hasConfig ? config : undefined);
    return res.data;
  }
  if (methodKey === "patch") {
    const res = await api.patch<ApiResponse<P, M>>(url, opts.body, hasConfig ? config : undefined);
    return res.data;
  }

  const response = await api.request<ApiResponse<P, M>>({
    ...config,
    method: methodKey.toUpperCase(),
    url,
    ...(opts.body !== undefined ? { data: opts.body } : {}),
  });
  return response.data;
}
