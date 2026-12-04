// SPDX-License-Identifier: AGPL-3.0-or-later

function extractHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.includes("://")) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
  try {
    return new URL(`https://${trimmed}`).hostname.toLowerCase();
  } catch {
    return trimmed.split(":")[0] || "";
  }
}

function getAllowedCaptchaHostnames(): Set<string> {
  const hostnames = new Set<string>();
  const addHostname = (raw?: string) => {
    if (!raw) return;
    const host = extractHostname(raw);
    if (host) hostnames.add(host);
  };

  addHostname(process.env["PUBLIC_DOMAIN"]);
  addHostname(process.env["DOCS_DOMAIN"]);
  addHostname(process.env["PUBLIC_URL"]);

  for (const origin of (process.env["CORS_ALLOWED_ORIGINS"] || "").split(",")) {
    addHostname(origin);
  }
  for (const host of (process.env["TURNSTILE_ALLOWED_HOSTNAMES"] || "").split(",")) {
    addHostname(host);
  }
  return hostnames;
}

/**
 * Cloudflare Turnstile / Bot mitigation verification helper.
 */
export async function verifyCaptchaToken(
  token?: string,
  clientIp?: string,
  secretKey: string = process.env["TURNSTILE_SECRET_KEY"] || "",
): Promise<{ success: boolean; error?: string | undefined }> {
  const isAirgap = process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true";

  // In airgapped / enterprise appliance deployments, external Cloudflare Turnstile is unreachable
  if (isAirgap) {
    if (token === "invalid-captcha" || (token && token.startsWith("fail"))) {
      return { success: false, error: "Invalid captcha challenge token" };
    }
    return { success: true };
  }

  // Fail-closed guardrail in production mode: reject if secret key is missing or mock
  if (process.env["NODE_ENV"] === "production") {
    if (!secretKey || (secretKey.startsWith("mock-") && process.env["ALLOW_MOCK_CAPTCHA"] !== "true")) {
      return {
        success: false,
        error: "FATAL: Bot mitigation is not configured on this server (TURNSTILE_SECRET_KEY missing or invalid).",
      };
    }
  }

  // If mock secret is configured (for testing production flows) or running under tests
  if (!secretKey || secretKey.startsWith("mock-") || process.env["NODE_ENV"] === "test") {
    if (!token) {
      return { success: false, error: "Captcha token is required" };
    }
    if (token === "invalid-captcha" || token.startsWith("fail")) {
      return { success: false, error: "Invalid captcha challenge token" };
    }
    return { success: true };
  }

  if (!token) {
    return { success: false, error: "Captcha token is required" };
  }

  try {
    const formData = new URLSearchParams();
    formData.append("secret", secretKey);
    formData.append("response", token);
    if (clientIp) {
      formData.append("remoteip", clientIp);
    }

    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: formData,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });

    if (!response.ok) {
      return {
        success: false,
        error: `Captcha service error: HTTP ${response.status}`,
      };
    }

    const data = (await response.json()) as {
      success: boolean;
      hostname?: string | undefined;
      "error-codes"?: string[] | undefined;
    };

    if (!data.success) {
      return {
        success: false,
        error: `Captcha verification failed: ${(data["error-codes"] || []).join(", ") || "invalid token"}`,
      };
    }

    const allowedHostnames = getAllowedCaptchaHostnames();
    if (allowedHostnames.size > 0) {
      const verifiedHost = (data.hostname || "").trim().toLowerCase();
      if (!verifiedHost || !allowedHostnames.has(verifiedHost)) {
        return {
          success: false,
          error: "Captcha verification failed: hostname mismatch",
        };
      }
    }

    return { success: true };
  } catch (err: unknown) {
    return {
      success: false,
      error: `Captcha service error: ${(err as Error).message}`,
    };
  }
}
