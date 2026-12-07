// SPDX-License-Identifier: AGPL-3.0-or-later

import axios, { type InternalAxiosRequestConfig } from "axios";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import api, { getCsrfHeaders, getCsrfToken } from "../src/api/client";

interface InterceptorHandler<T = unknown> {
  fulfilled?: (value: T) => T | Promise<T>;
  rejected?: (error: unknown) => unknown;
}

interface InterceptorManagerInternal<T = unknown> {
  handlers: InterceptorHandler<T>[];
}

describe("Axios Interceptors, CSRF Protection & Auth Lifecycle", () => {
  let dom: JSDOM;

  beforeEach(() => {
    dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
      url: "https://modelscript.org/",
    });
    const g = globalThis as unknown as Record<string, unknown>;
    g["window"] = dom.window;
    g["document"] = dom.window.document;
    g["localStorage"] = dom.window.localStorage;
    g["sessionStorage"] = dom.window.sessionStorage;
    g["CustomEvent"] = dom.window.CustomEvent;
  });

  it("extracts and decodes ms_csrf_token via getCsrfToken and builds headers via getCsrfHeaders", () => {
    assert.equal(getCsrfToken(), null);
    assert.deepEqual(getCsrfHeaders({ "Content-Type": "application/json" }), {
      "Content-Type": "application/json",
    });

    dom.window.document.cookie = "other_cookie=ignored; path=/";
    dom.window.document.cookie = `ms_csrf_token=${encodeURIComponent("csrf+abc/123==")}; path=/`;

    assert.equal(getCsrfToken(), "csrf+abc/123==");
    assert.deepEqual(getCsrfHeaders({ "Content-Type": "application/json" }), {
      "Content-Type": "application/json",
      "X-CSRF-Token": "csrf+abc/123==",
    });

    // Does not overwrite explicit X-CSRF-Token header
    assert.deepEqual(getCsrfHeaders({ "X-CSRF-Token": "explicit-token" }), {
      "X-CSRF-Token": "explicit-token",
    });
  });

  it("sets withCredentials=true, never injects Bearer from localStorage, and injects X-CSRF-Token on mutating requests", async () => {
    localStorage.setItem("modelscript-auth-token", "legacy-jwt-should-not-be-sent");
    localStorage.setItem("token", "legacy-token-should-not-be-sent");
    dom.window.document.cookie = `ms_csrf_token=${encodeURIComponent("csrf-secret-xyz")}; path=/`;

    const requestManager = api.interceptors
      .request as unknown as InterceptorManagerInternal<InternalAxiosRequestConfig>;
    const handler = requestManager.handlers[0]?.fulfilled;
    assert.ok(handler, "Request interceptor handler must be registered");

    for (const method of ["post", "put", "patch", "delete"]) {
      const config: InternalAxiosRequestConfig = {
        method,
        url: "/posts",
        headers: new axios.AxiosHeaders(),
      };
      const transformed = await handler(config);
      assert.equal(transformed.withCredentials, true);
      assert.equal(transformed.headers["Authorization"], undefined);
      assert.equal(transformed.headers["X-CSRF-Token"], "csrf-secret-xyz");
    }

    // Safe GET request should have withCredentials=true but no X-CSRF-Token injected
    const getConfig: InternalAxiosRequestConfig = {
      method: "get",
      url: "/posts",
      headers: new axios.AxiosHeaders(),
    };
    const transformedGet = await handler(getConfig);
    assert.equal(transformedGet.withCredentials, true);
    assert.equal(transformedGet.headers["Authorization"], undefined);
    assert.equal(transformedGet.headers["X-CSRF-Token"], undefined);

    // Explicit X-CSRF-Token is preserved
    const explicitConfig: InternalAxiosRequestConfig = {
      method: "post",
      url: "/posts",
      headers: new axios.AxiosHeaders({ "X-CSRF-Token": "custom-csrf" }),
    };
    const transformedExplicit = await handler(explicitConfig);
    assert.equal(transformedExplicit.headers["X-CSRF-Token"], "custom-csrf");
  });

  it("scrubs legacy localStorage keys and dispatches modelscript:auth-expired on 401 when session was active", async () => {
    localStorage.setItem("modelscript-auth-token", "legacy-expired-token");
    localStorage.setItem("token", "legacy-token");
    localStorage.setItem("modelscript-auth-user", JSON.stringify({ id: 1, username: "alice" }));

    let eventFired = false;
    dom.window.addEventListener("modelscript:auth-expired", () => {
      eventFired = true;
    });

    const responseManager = api.interceptors.response as unknown as InterceptorManagerInternal;
    const errorHandler = responseManager.handlers[0]?.rejected;
    assert.ok(errorHandler, "Response interceptor error handler must be registered");

    const mock401Error = {
      config: { method: "get", url: "/social/feed" },
      response: {
        status: 401,
        statusText: "Unauthorized",
        data: { error: "Token expired" },
      },
    };

    await assert.rejects(async () => {
      await errorHandler(mock401Error);
    });

    assert.equal(localStorage.getItem("modelscript-auth-token"), null);
    assert.equal(localStorage.getItem("token"), null);
    assert.equal(eventFired, true);
  });

  it("scrubs legacy localStorage keys on 401 without dispatching auth-expired for anonymous or credential-check requests", async () => {
    localStorage.setItem("modelscript-auth-token", "stale-token");
    localStorage.setItem("token", "stale-token-2");

    let eventFired = false;
    dom.window.addEventListener("modelscript:auth-expired", () => {
      eventFired = true;
    });

    const responseManager = api.interceptors.response as unknown as InterceptorManagerInternal;
    const errorHandler = responseManager.handlers[0]?.rejected;
    assert.ok(errorHandler);

    // Anonymous 401 (no modelscript-auth-user / user)
    await assert.rejects(async () => {
      await errorHandler({
        config: { method: "get", url: "/auth/me" },
        response: { status: 401, data: {} },
      });
    });
    assert.equal(localStorage.getItem("modelscript-auth-token"), null);
    assert.equal(localStorage.getItem("token"), null);
    assert.equal(eventFired, false);

    // Credential check 401 even when user cached
    localStorage.setItem("user", JSON.stringify({ id: 1, username: "alice" }));
    await assert.rejects(async () => {
      await errorHandler({
        config: { method: "post", url: "/auth/login" },
        response: { status: 401, data: {} },
      });
    });
    assert.equal(eventFired, false);
  });

  it("dispatches modelscript:branding-updated and modelscript:maintenance-503 events on 503 Maintenance response", async () => {
    let brandingPayload: Record<string, unknown> | null = null;
    let maint503Payload: Record<string, unknown> | null = null;

    dom.window.addEventListener("modelscript:branding-updated", (e: Event) => {
      brandingPayload = (e as CustomEvent<Record<string, unknown>>).detail;
    });
    dom.window.addEventListener("modelscript:maintenance-503", (e: Event) => {
      maint503Payload = (e as CustomEvent<Record<string, unknown>>).detail;
    });

    const responseManager = api.interceptors.response as unknown as InterceptorManagerInternal;
    const errorHandler = responseManager.handlers[0]?.rejected;
    assert.ok(errorHandler);

    const mock503Error = {
      config: { method: "get", url: "/social/feed" },
      response: {
        status: 503,
        statusText: "Service Unavailable",
        data: {
          error: "Instance is undergoing hard lockdown maintenance.",
          maintenanceMode: true,
          maintenanceLevel: "lockdown",
          maintenanceEta: "2026-10-30T03:00:00Z",
          retryAfterSeconds: 600,
        },
      },
    };

    await assert.rejects(async () => {
      await errorHandler(mock503Error);
    });

    assert.equal(brandingPayload?.["maintenanceMode"], true);
    assert.equal(brandingPayload?.["maintenanceLevel"], "lockdown");
    assert.equal(brandingPayload?.["maintenanceEta"], "2026-10-30T03:00:00Z");
    assert.equal(maint503Payload?.["maintenanceLevel"], "lockdown");
    assert.equal(maint503Payload?.["retryAfterSeconds"], 600);
  });

  it("dispatches modelscript:rate-limited with parsed Retry-After on 429 response", async () => {
    let rateLimitPayload: Record<string, unknown> | null = null;
    dom.window.addEventListener("modelscript:rate-limited", (e: Event) => {
      rateLimitPayload = (e as CustomEvent<Record<string, unknown>>).detail;
    });

    const responseManager = api.interceptors.response as unknown as InterceptorManagerInternal;
    const errorHandler = responseManager.handlers[0]?.rejected;
    assert.ok(errorHandler);

    await assert.rejects(async () => {
      await errorHandler({
        config: { method: "post", url: "/auth/login" },
        response: {
          status: 429,
          statusText: "Too Many Requests",
          headers: { "retry-after": "45" },
          data: { error: "Rate limit exceeded." },
        },
      });
    });

    assert.equal(rateLimitPayload?.["retryAfterSeconds"], 45);
    assert.equal(rateLimitPayload?.["message"], "Rate limit exceeded.");
  });
});
