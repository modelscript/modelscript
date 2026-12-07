// SPDX-License-Identifier: AGPL-3.0-or-later

const SENSITIVE_SETTINGS_KEYS = new Set(["apiToken", "webhookSecret", "secret", "token"]);

function redactRecursive(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (SENSITIVE_SETTINGS_KEYS.has(k)) {
      continue;
    }
    out[k] = redactRecursive(v);
  }
  return out;
}

/**
 * Strips any transient secret-shaped keys from Space settings before persisting
 * so ModelScript never stores secrets in the database.
 */
export function redactSpaceSettings(settings: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!settings || typeof settings !== "object") {
    return {};
  }
  return redactRecursive(settings) as Record<string, unknown>;
}
