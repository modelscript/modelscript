// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Structured JSON logger, recursive secret redactor, and pluggable error reporter hook.
 *
 * Emits single-line JSON records matching `app.ts` structured logs so external log
 * aggregators (Loki, Datadog, CloudWatch, Splunk) can index fields without regex parsing,
 * while ensuring credentials, tokens, and cookies never leak into logs or error telemetry.
 */

export type LogLevel = "info" | "warn" | "error" | "fatal";

export interface StructuredLogger {
  readonly component: string;
  info(message: string, meta?: Record<string, unknown> | unknown): void;
  warn(message: string, meta?: Record<string, unknown> | unknown): void;
  error(message: string, meta?: Record<string, unknown> | unknown): void;
  fatal(message: string, meta?: Record<string, unknown> | unknown): void;
  child(component: string): StructuredLogger;
}

export type ErrorReporter = (error: unknown, context?: Record<string, unknown>) => void | Promise<void>;

const REDACTED = "[REDACTED]";

/** Normalized (lowercase, no `_` or `-`) exact key names whose values must always be redacted. */
const SENSITIVE_EXACT_KEYS = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "jwt",
  "apikey",
  "xapikey",
  "xauthtoken",
  "accesskey",
  "secretkey",
  "privatekey",
  "signingkey",
  "encryptionkey",
  "embedtoken",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "csrftoken",
  "clientsecret",
  "jwtsecret",
  "sessionsecret",
  "webhooksecret",
  "totpsecret",
  "mfasecret",
  "credentials",
]);

/** Normalized key suffixes that reliably indicate secret material without matching counters like `tokenVersion`. */
const SENSITIVE_KEY_SUFFIXES = [
  "password",
  "passwd",
  "passphrase",
  "secret",
  "apikey",
  "accesskey",
  "privatekey",
  "secretkey",
  "signingkey",
  "encryptionkey",
  "embedtoken",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "csrftoken",
];

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, "");
  if (SENSITIVE_EXACT_KEYS.has(normalized)) {
    return true;
  }
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const PAT_PATTERN = /\bms_pat_[A-Za-z0-9_.-]+/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}(?:\.[A-Za-z0-9_-]*)?/g;
const QUERY_OR_KV_TOKEN_PATTERN =
  /(^|[?&\s;,])((?:embed_token|access_token|refresh_token|id_token|auth_token|api_key|apikey|client_secret|secret|password|token|jwt)=)([^&#\s&;"']+)/gi;
const URL_USERINFO_PATTERN = /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;

/**
 * Redacts known secret patterns (Bearer tokens, `ms_pat_*` PATs, JWTs, sensitive query/KV
 * parameters, and URL userinfo credentials) from an arbitrary string.
 */
export function redactString(input: string): string {
  return input
    .replace(URL_USERINFO_PATTERN, `$1${REDACTED}:${REDACTED}@`)
    .replace(BEARER_PATTERN, `Bearer ${REDACTED}`)
    .replace(PAT_PATTERN, REDACTED)
    .replace(JWT_PATTERN, REDACTED)
    .replace(QUERY_OR_KV_TOKEN_PATTERN, `$1$2${REDACTED}`);
}

function redactRecursive(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "symbol" || typeof value === "function") {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }

  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);

    if (value instanceof Error) {
      const errorObj: Record<string, unknown> = {
        name: value.name,
        message: redactString(value.message),
      };
      if (value.stack) {
        errorObj["stack"] = redactString(value.stack);
      }
      for (const [k, v] of Object.entries(value)) {
        errorObj[k] = isSensitiveKey(k) ? (v === undefined ? undefined : REDACTED) : redactRecursive(v, seen);
      }
      seen.delete(value);
      return errorObj;
    }

    if (Array.isArray(value)) {
      const arr = value.map((item) => redactRecursive(item, seen));
      seen.delete(value);
      return arr;
    }

    if (value instanceof Map) {
      const mapped: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) {
        const keyStr = String(k);
        mapped[keyStr] = isSensitiveKey(keyStr) ? (v === undefined ? undefined : REDACTED) : redactRecursive(v, seen);
      }
      seen.delete(value);
      return mapped;
    }

    if (value instanceof Set) {
      const items = Array.from(value.values()).map((item) => redactRecursive(item, seen));
      seen.delete(value);
      return items;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (isSensitiveKey(k)) {
        out[k] = REDACTED;
      } else {
        out[k] = redactRecursive(v, seen);
      }
    }
    seen.delete(value);
    return out;
  }

  return value;
}

/**
 * Recursively redacts sensitive keys (`authorization`, `cookie`, `password`, `secret`, `token`,
 * `embed_token`, `apiKey`, `accessKey`, `privateKey`, etc.) and sensitive string patterns
 * (`Bearer ...`, `ms_pat_...`, `eyJ...` JWTs, `?token=...`, `embed_token=...`) from any value.
 */
export function redactSecrets(value: unknown): unknown {
  return redactRecursive(value, new WeakSet<object>());
}

function emitLog(level: LogLevel, component: string, message: string, meta?: unknown): void {
  const record: Record<string, unknown> = {
    level,
    timestamp: new Date().toISOString(),
    component,
    message: redactString(message),
  };

  if (meta !== undefined) {
    if (meta instanceof Error) {
      record["error"] = redactSecrets(meta);
    } else if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
      const redacted = redactSecrets(meta) as Record<string, unknown>;
      for (const [k, v] of Object.entries(redacted)) {
        if (k === "level" || k === "timestamp" || k === "message") continue;
        if (k === "component" && typeof v === "string" && v.length > 0) {
          record["component"] = v;
          continue;
        }
        if (v !== undefined) {
          record[k] = v;
        }
      }
    } else {
      record["meta"] = redactSecrets(meta);
    }
  }

  const line = JSON.stringify(record);
  if (level === "error" || level === "fatal") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Creates a component-scoped structured JSON logger.
 */
export function createLogger(component = "api"): StructuredLogger {
  return {
    component,
    info(message: string, meta?: unknown): void {
      emitLog("info", component, message, meta);
    },
    warn(message: string, meta?: unknown): void {
      emitLog("warn", component, message, meta);
    },
    error(message: string, meta?: unknown): void {
      emitLog("error", component, message, meta);
    },
    fatal(message: string, meta?: unknown): void {
      emitLog("fatal", component, message, meta);
    },
    child(subComponent: string): StructuredLogger {
      const childName = component === "api" ? subComponent : `${component}:${subComponent}`;
      return createLogger(childName);
    },
  };
}

/** Default structured JSON logger for the API service. */
export const logger: StructuredLogger = createLogger("api");

let activeErrorReporter: ErrorReporter | null = null;

/**
 * Registers an external error reporting hook (e.g., Sentry or OpenTelemetry) without hardcoding
 * vendor SDKs. Pass `null` to clear, or invoke the returned function to unregister.
 */
export function registerErrorReporter(fn: ErrorReporter | null): () => void {
  activeErrorReporter = fn;
  return () => {
    if (activeErrorReporter === fn) {
      activeErrorReporter = null;
    }
  };
}

function sanitizeErrorForReporter(err: unknown): unknown {
  if (err instanceof Error) {
    const redactedMsg = redactString(err.message);
    const redactedStack = err.stack ? redactString(err.stack) : undefined;
    if (redactedMsg === err.message && redactedStack === err.stack) {
      return err;
    }
    const sanitized = new Error(redactedMsg);
    sanitized.name = err.name;
    if (redactedStack !== undefined) {
      sanitized.stack = redactedStack;
    }
    return sanitized;
  }
  return redactSecrets(err);
}

/**
 * Reports an error and optional redacted context to the registered error reporter hook, if any.
 * Reporter exceptions and rejected promises are swallowed so error telemetry never crashes callers.
 */
export function reportError(err: unknown, context?: Record<string, unknown>): void {
  const reporter = activeErrorReporter;
  if (!reporter) return;
  try {
    const sanitizedErr = sanitizeErrorForReporter(err);
    const redactedContext = context !== undefined ? (redactSecrets(context) as Record<string, unknown>) : undefined;
    const result = redactedContext !== undefined ? reporter(sanitizedErr, redactedContext) : reporter(sanitizedErr);
    if (result && typeof (result as Promise<void>).catch === "function") {
      void (result as Promise<void>).catch(() => {
        // Never allow reporter failures to crash the caller
      });
    }
  } catch {
    // Never allow reporter failures to crash the caller
  }
}
