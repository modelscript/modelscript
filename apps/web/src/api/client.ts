// SPDX-License-Identifier: AGPL-3.0-or-later

import axios, { type InternalAxiosRequestConfig } from "axios";

export const api = axios.create({
  baseURL: "/api/v1",
  timeout: 20000,
  withCredentials: true,
});

let inMemorySudoToken: string | null = null;
let gatewayUnreachableUntil = 0;

function isViteDevEnv(): boolean {
  try {
    return Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
  } catch {
    return false;
  }
}

function isPassiveBootProbe(url?: string): boolean {
  if (!url) return false;
  return (
    url.includes("/instance/capabilities") ||
    url.includes("/instance/banner") ||
    url.includes("/instance/branding") ||
    url.endsWith("/flags") ||
    url.includes("/flags?") ||
    url.includes("/analytics/pageview")
  );
}

export function getAdminSudoToken(): string | null {
  return inMemorySudoToken;
}

export function setAdminSudoToken(token: string | null): void {
  inMemorySudoToken = token;
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      sessionStorage.removeItem("modelscript-admin-sudo-token");
    }
  } catch {
    // Ignore storage access errors
  }
}

export function getCsrfToken(): string | null {
  if (typeof document === "undefined") return null;
  try {
    const cookies = document.cookie ? document.cookie.split(";") : [];
    for (const entry of cookies) {
      const eqIdx = entry.indexOf("=");
      if (eqIdx === -1) continue;
      const name = entry.slice(0, eqIdx).trim();
      if (name === "ms_csrf_token") {
        const rawValue = entry.slice(eqIdx + 1).trim();
        return rawValue ? decodeURIComponent(rawValue) : null;
      }
    }
  } catch {
    // Ignore cookie access or malformed URI sequences
  }
  return null;
}

export function getCsrfHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const csrfToken = getCsrfToken();
  if (csrfToken && !headers["X-CSRF-Token"] && !headers["x-csrf-token"]) {
    headers["X-CSRF-Token"] = csrfToken;
  }
  return headers;
}

export interface SudoRequiredEventDetail {
  message?: string;
  handled?: boolean;
  resolve: (sudoToken: string) => void;
  reject: (err: unknown) => void;
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Automatically send HttpOnly session cookies and inject X-CSRF-Token / X-Admin-Sudo-Token headers when present
api.interceptors.request.use((config) => {
  if (config.withCredentials === undefined) {
    config.withCredentials = true;
  }
  if (gatewayUnreachableUntil > Date.now() && isPassiveBootProbe(config.url)) {
    const fastFailErr = Object.assign(new Error("Backend gateway temporarily unreachable"), {
      config,
      isAxiosError: true,
      response: { status: 502, data: {} },
    });
    return Promise.reject(fastFailErr);
  }
  try {
    const reqUrl = String(config.url || "");
    if (reqUrl.includes("/auth/")) {
      config.headers["X-Auth-Transport"] = "cookie";
    }
    const method = String(config.method || "GET").toUpperCase();
    if (MUTATING_METHODS.has(method)) {
      const csrfToken = getCsrfToken();
      if (csrfToken && !config.headers["X-CSRF-Token"] && !config.headers["x-csrf-token"]) {
        config.headers["X-CSRF-Token"] = csrfToken;
      }
    }
    const sudoToken = getAdminSudoToken();
    if (sudoToken && !config.headers["X-Admin-Sudo-Token"]) {
      config.headers["X-Admin-Sudo-Token"] = sudoToken;
    }
  } catch {
    // Ignore SecurityError when running inside a cross-origin or sandboxed iframe
  }
  return config;
});

// Global response interceptor to handle token expiry / 401 Unauthorized, 403 SUDO_REQUIRED & 503 Maintenance Mode
api.interceptors.response.use(
  (response) => {
    if (gatewayUnreachableUntil > 0) {
      gatewayUnreachableUntil = 0;
      try {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("modelscript:api-unreachable", { detail: { unreachable: false } }));
        }
      } catch {
        // Ignore in non-DOM environments
      }
    }
    return response;
  },
  (error) => {
    if (error.response && error.response.status === 401) {
      try {
        if (typeof window !== "undefined" && window.localStorage) {
          const reqUrl = String(error.config?.url || "");
          const reqMethod = String(error.config?.method || "").toUpperCase();
          const isCredentialCheck =
            reqUrl.includes("/auth/login") ||
            reqUrl.includes("/admin/sudo") ||
            reqUrl.includes("/users/me/password") ||
            reqUrl.includes("/account/password") ||
            reqUrl.includes("/auth/password") ||
            reqUrl.includes("/auth/account") ||
            (reqMethod === "DELETE" && (reqUrl.includes("/users/me") || reqUrl.includes("/account")));
          const hadActiveSession = Boolean(
            localStorage.getItem("modelscript-auth-user") || localStorage.getItem("user"),
          );
          localStorage.removeItem("modelscript-auth-token");
          localStorage.removeItem("token");
          if (!isCredentialCheck && hadActiveSession) {
            window.dispatchEvent(new CustomEvent("modelscript:auth-expired"));
          }
        }
      } catch {
        // Ignore SecurityError in sandboxed iframe
      }
    } else if (
      error.response &&
      error.response.status === 403 &&
      error.response.data?.code === "SUDO_REQUIRED" &&
      error.config &&
      !(error.config as InternalAxiosRequestConfig & { _sudoRetried?: boolean })._sudoRetried
    ) {
      if (typeof window !== "undefined") {
        let handled = false;
        let resolvePromise!: (sudoToken: string) => void;
        let rejectPromise!: (err: unknown) => void;
        const retryPromise = new Promise<string>((resolve, reject) => {
          resolvePromise = resolve;
          rejectPromise = reject;
        });
        const detail: SudoRequiredEventDetail = {
          message: error.response.data?.error || "Step-up administrator authentication required.",
          handled: false,
          resolve: resolvePromise,
          reject: rejectPromise,
        };
        window.dispatchEvent(new CustomEvent("modelscript:sudo-required", { detail }));
        handled = Boolean(detail.handled);
        if (handled) {
          return retryPromise.then((newSudoToken) => {
            const retryConfig = error.config as InternalAxiosRequestConfig & { _sudoRetried?: boolean };
            retryConfig._sudoRetried = true;
            retryConfig.headers["X-Admin-Sudo-Token"] = newSudoToken;
            return api.request(retryConfig);
          });
        }
      }
    } else if (error.response && error.response.status === 503 && error.response.data?.maintenanceMode) {
      try {
        if (typeof window !== "undefined") {
          const data = error.response.data;
          window.dispatchEvent(
            new CustomEvent("modelscript:branding-updated", {
              detail: {
                maintenanceMode: true,
                maintenanceLevel: data.maintenanceLevel || "read_only",
                maintenanceEta: data.maintenanceEta || "",
                ...(data.message ? { announcementBanner: data.message } : {}),
              },
            }),
          );
          window.dispatchEvent(
            new CustomEvent("modelscript:maintenance-503", {
              detail: {
                error: data.error || "Instance is currently undergoing maintenance.",
                maintenanceLevel: data.maintenanceLevel || "read_only",
                maintenanceEta: data.maintenanceEta || null,
                retryAfterSeconds: data.retryAfterSeconds || 300,
              },
            }),
          );
        }
      } catch {
        // Ignore in non-DOM environments
      }
    } else if (error.response && error.response.status === 429) {
      try {
        if (typeof window !== "undefined") {
          const body = error.response.data as
            { error?: string; message?: string; retryAfterSeconds?: number } | undefined;
          const headers = error.response.headers as Record<string, string | undefined> | undefined;
          const rawRetryAfter = headers?.["retry-after"] ?? headers?.["Retry-After"];
          const parsedHeader = rawRetryAfter ? Number.parseInt(String(rawRetryAfter), 10) : Number.NaN;
          const retryAfterSeconds =
            typeof body?.retryAfterSeconds === "number" && Number.isFinite(body.retryAfterSeconds)
              ? body.retryAfterSeconds
              : Number.isFinite(parsedHeader) && parsedHeader > 0
                ? parsedHeader
                : null;
          const message =
            body?.error ||
            body?.message ||
            (retryAfterSeconds
              ? `Too many requests. Please wait ${retryAfterSeconds}s and try again.`
              : "Too many requests. Please wait a moment and try again.");
          window.dispatchEvent(
            new CustomEvent("modelscript:rate-limited", {
              detail: { message, retryAfterSeconds },
            }),
          );
        }
      } catch {
        // Ignore in non-DOM environments
      }
    } else if (
      error.response &&
      (error.response.status === 402 || error.response.status === 403 || error.response.status === 501)
    ) {
      try {
        if (typeof window !== "undefined") {
          const body = error.response.data;
          const code = typeof body?.code === "string" ? body.code : "";
          const isEeGate =
            code === "EE_LICENSE_REQUIRED" ||
            code === "EE_LICENSE_EXPIRED" ||
            code === "EE_LICENSE_INVALID" ||
            code === "EE_FEATURE_NOT_ENTITLED" ||
            code === "EE_EDITION_REQUIRED" ||
            code === "EE_FEATURE_LOCKED" ||
            code === "EE_SEAT_LIMIT_EXCEEDED" ||
            code === "FEATURE_REQUIRES_EE" ||
            (error.response.status === 501 && body?.edition === "ce");
          if (isEeGate) {
            window.dispatchEvent(
              new CustomEvent("modelscript:ee-upgrade-required", {
                detail: { ...body, status: error.response.status },
              }),
            );
          }
        }
      } catch {
        // Ignore in non-DOM environments
      }
    } else if (
      error.response &&
      (error.response.status === 502 || error.response.status === 504) &&
      error.config &&
      (error.config.method?.toUpperCase() === "GET" || error.config.method?.toUpperCase() === "HEAD")
    ) {
      const wasAlreadyTripped = gatewayUnreachableUntil > Date.now();
      gatewayUnreachableUntil = Date.now() + 8000;
      try {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("modelscript:api-unreachable", { detail: { unreachable: true } }));
        }
      } catch {
        // Ignore in non-DOM environments
      }
      if (!isViteDevEnv() && !wasAlreadyTripped) {
        const retryConfig = error.config as InternalAxiosRequestConfig & { _gatewayRetryCount?: number };
        const currentRetries = retryConfig._gatewayRetryCount ?? 0;
        if (currentRetries < 1) {
          retryConfig._gatewayRetryCount = currentRetries + 1;
          return new Promise((resolve) => setTimeout(resolve, 400)).then(() => api.request(retryConfig));
        }
      }
    }
    if (error.response && error.response.status >= 200 && error.response.status < 500) {
      if (gatewayUnreachableUntil > 0) {
        gatewayUnreachableUntil = 0;
        try {
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("modelscript:api-unreachable", { detail: { unreachable: false } }));
          }
        } catch {
          // Ignore in non-DOM environments
        }
      }
    }
    return Promise.reject(error);
  },
);

export default api;
