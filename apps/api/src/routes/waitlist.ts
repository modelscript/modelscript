// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";
import type { LibraryDatabase } from "../database.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { defaultMailer } from "../services/mailer.js";
import { verifyCaptchaToken } from "../util/captcha.js";
import { isDisposableEmail } from "../util/email-filter.js";
import { publicErrorMessage } from "../util/http-error.js";

const WAITLIST_APPLY_SCHEMA = {
  type: "object",
  required: ["email"],
  description: "Public waitlist application payload.",
  properties: {
    email: {
      type: "string",
      required: true,
      minLength: 3,
      maxLength: 254,
      description: "Applicant email address (non-disposable academic or organization email).",
    },
    fullName: {
      type: "string",
      description: "Applicant full name.",
    },
    organization: {
      type: "string",
      description: "Applicant company, university, or research lab.",
    },
    discipline: {
      type: "string",
      description: "Primary engineering or scientific discipline.",
    },
    portfolioUrl: {
      type: "string",
      description: "Optional portfolio, GitHub, or publications URL.",
    },
    statement: {
      type: "string",
      description: "Brief statement describing intended modeling or simulation use cases.",
    },
    plan: {
      type: "string",
      maxLength: 64,
      description:
        "Requested tier or inquiry type (e.g. early-access, pro, team, sdk, enterprise, design-partner, feedback).",
    },
    source: {
      type: "string",
      maxLength: 64,
      description: "Landing page surface or form identifier (e.g. home-cta, pricing, contact).",
    },
    utmSource: {
      type: "string",
      maxLength: 120,
      description: "Optional UTM acquisition source.",
    },
    utmMedium: {
      type: "string",
      maxLength: 120,
      description: "Optional UTM acquisition medium.",
    },
    utmCampaign: {
      type: "string",
      maxLength: 120,
      description: "Optional UTM acquisition campaign.",
    },
    website: {
      type: "string",
      maxLength: 254,
      description: "Hidden anti-spam honeypot field; must remain empty for human submissions.",
    },
    captchaToken: {
      type: "string",
      maxLength: 4096,
      description: "Cloudflare Turnstile CAPTCHA verification token.",
    },
  },
} as const;

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 10;
const RATE_LIMIT_MAX_KEYS = 10_000;

function formatLeadStatement(input: {
  statement?: unknown;
  plan?: unknown;
  source?: unknown;
  utmSource?: unknown;
  utmMedium?: unknown;
  utmCampaign?: unknown;
}): string | null {
  const tags: string[] = [];
  const clean = (v: unknown, max = 120) =>
    typeof v === "string"
      ? v
          .replace(/[\r\n[\]]+/g, " ")
          .trim()
          .slice(0, max)
      : "";

  const plan = clean(input.plan, 64);
  const source = clean(input.source, 64);
  const utmParts = [clean(input.utmSource), clean(input.utmMedium), clean(input.utmCampaign)].filter(Boolean);

  if (plan) tags.push(`[plan: ${plan}]`);
  if (source) tags.push(`[source: ${source}]`);
  if (utmParts.length > 0) tags.push(`[utm: ${utmParts.join("/")}]`);

  const body = typeof input.statement === "string" ? input.statement.trim() : "";
  if (tags.length === 0) return body || null;
  return body ? `${tags.join(" ")}\n${body}` : tags.join(" ");
}

export function waitlistRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

  const checkRateLimit = (clientIp: string): boolean => {
    const now = Date.now();
    const bucket = rateLimitBuckets.get(clientIp);
    if (bucket && bucket.resetAt > now) {
      if (bucket.count >= RATE_LIMIT_MAX_REQUESTS) {
        return true;
      }
      bucket.count += 1;
      return false;
    }
    if (rateLimitBuckets.size >= RATE_LIMIT_MAX_KEYS) {
      rateLimitBuckets.clear();
    }
    rateLimitBuckets.set(clientIp, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  };

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/waitlist",
      path: "/config",
      summary: "Get waitlist and CAPTCHA configuration",
      tags: ["waitlist"],
      responses: {
        200: {
          description: "Waitlist Turnstile CAPTCHA configuration",
          schema: {
            type: "object",
            properties: {
              turnstileEnabled: { type: "boolean", required: true },
              turnstileSiteKey: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      const isAirgap = process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true";
      const turnstileSiteKey = isAirgap
        ? ""
        : (process.env["TURNSTILE_SITE_KEY"] || process.env["VITE_TURNSTILE_SITE_KEY"] || "").trim();
      const turnstileEnabled = !isAirgap && Boolean(process.env["TURNSTILE_SECRET_KEY"] || turnstileSiteKey);
      send(200, { turnstileEnabled, turnstileSiteKey });
    },
  );

  /**
   * POST /api/v1/waitlist/inquiry
   * Stateless, zero-PII-storage lead/feedback forwarding endpoint.
   * Verifies Cloudflare Turnstile CAPTCHA and emails the inquiry directly to the site owner
   * without persisting any applicant PII to SQLite.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/waitlist",
      path: "/inquiry",
      summary: "Submit a stateless lead or feedback inquiry",
      description:
        "Verifies Cloudflare Turnstile CAPTCHA and emails the inquiry directly without persisting applicant PII.",
      tags: ["waitlist"],
      validateRequestBody: true,
      body: WAITLIST_APPLY_SCHEMA,
      responses: {
        200: {
          description: "Inquiry forwarded or accepted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
      errorResponses: {
        "400": {
          description: "Invalid email, disposable email, or failed CAPTCHA verification.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "429": {
          description: "Rate limit exceeded.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "502": {
          description: "Failed to deliver email.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "500": {
          description: "Failed to send inquiry.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
      },
    },
    async ({ req, res, body, send }) => {
      try {
        const clientIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "127.0.0.1";
        if (checkRateLimit(clientIp)) {
          res.status(429).json({ error: "Too many requests. Please try again in a few minutes." });
          return;
        }

        const {
          email,
          fullName,
          organization,
          discipline,
          portfolioUrl,
          statement,
          plan,
          source,
          utmSource,
          utmMedium,
          utmCampaign,
          website,
          captchaToken,
        } = body ?? {};

        // Silently accept honeypot-triggered bot submissions without sending mail
        if (typeof website === "string" && website.trim().length > 0) {
          send(200, {
            success: true,
            message: "Thank you for reaching out. We will follow up by email.",
          });
          return;
        }

        const rawEmail = typeof email === "string" ? email.trim() : "";
        if (!rawEmail || !rawEmail.includes("@") || rawEmail.length > 254) {
          res.status(400).json({ error: "A valid email address is required." });
          return;
        }

        if (isDisposableEmail(rawEmail)) {
          res.status(400).json({
            error:
              "Disposable and temporary email addresses are not permitted. Please use your work or academic email.",
          });
          return;
        }

        const shouldVerifyCaptcha =
          process.env["NODE_ENV"] === "production" || Boolean(process.env["TURNSTILE_SECRET_KEY"]);
        if (shouldVerifyCaptcha) {
          const captchaResult = await verifyCaptchaToken(
            typeof captchaToken === "string" ? captchaToken : undefined,
            clientIp,
          );
          if (!captchaResult.success) {
            res.status(400).json({
              error: captchaResult.error || "Please complete the CAPTCHA verification and try again.",
            });
            return;
          }
        }

        const recipient = (
          process.env["LEAD_INQUIRY_EMAIL"] ||
          process.env["ADMIN_INIT_EMAIL"] ||
          "sales@modelscript.org"
        ).trim();

        const cleanField = (v: unknown, max = 200) =>
          typeof v === "string"
            ? v
                .replace(/[\r\n]+/g, " ")
                .trim()
                .slice(0, max)
            : "";

        const planLabel = cleanField(plan, 64) || "early-access";
        const sourceLabel = cleanField(source, 64) || "modelscript.org";
        const nameLabel = cleanField(fullName, 120);
        const orgLabel = cleanField(organization, 120);
        const disciplineLabel = cleanField(discipline, 120);
        const portfolioLabel = cleanField(portfolioUrl, 300);
        const utmLabel = [cleanField(utmSource, 80), cleanField(utmMedium, 80), cleanField(utmCampaign, 80)]
          .filter(Boolean)
          .join(" / ");
        const messageBody = typeof statement === "string" ? statement.trim().slice(0, 4000) : "";

        const lines = [
          `New ModelScript inquiry (${planLabel}) from ${sourceLabel}`,
          "",
          `Email:        ${rawEmail}`,
          ...(nameLabel ? [`Name:         ${nameLabel}`] : []),
          ...(orgLabel ? [`Organization: ${orgLabel}`] : []),
          ...(disciplineLabel ? [`Domain:       ${disciplineLabel}`] : []),
          ...(portfolioLabel ? [`Link:         ${portfolioLabel}`] : []),
          ...(utmLabel ? [`UTM:          ${utmLabel}`] : []),
          "",
          "Message:",
          messageBody || "(none provided)",
        ];

        const subject = `[ModelScript ${planLabel}] ${orgLabel || nameLabel || rawEmail}`;
        const mailResult = await defaultMailer.sendMail({
          to: recipient,
          replyTo: rawEmail,
          subject,
          text: lines.join("\n"),
        });

        if (!mailResult.success) {
          res.status(502).json({
            error: "Could not deliver your message right now. Please email sales@modelscript.org directly.",
          });
          return;
        }

        send(200, {
          success: true,
          message: "Thanks! Your request has been sent to the ModelScript team — we'll reply to your email shortly.",
        });
      } catch (err: unknown) {
        console.error("[WaitlistRouter] Inquiry error:", err);
        res.status(500).json({
          error: publicErrorMessage(err, "Failed to send inquiry"),
        });
      }
    },
  );

  /**
   * POST /api/v1/waitlist/apply
   * Public endpoint allowing engineers, researchers, and students to request access keys,
   * early-access plans, commercial pilots, or submit product feedback.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/waitlist",
      path: "/apply",
      summary: "Submit a waitlist access application",
      description: "Public endpoint allowing engineers, researchers, and students to request access keys.",
      tags: ["waitlist"],
      validateRequestBody: true,
      body: WAITLIST_APPLY_SCHEMA,
      responses: {
        201: {
          description: "Waitlist submission recorded (idempotent for repeat email addresses).",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              message: { type: "string", required: true },
              submission: {
                type: "object",
                properties: {
                  id: { type: "number", required: true },
                  email: { type: "string", required: true },
                  status: { type: "string", enum: ["pending", "approved", "rejected"] as const, required: true },
                  createdAt: { type: "string" },
                },
              },
            },
          } as const,
        },
      },
      errorResponses: {
        "400": {
          description: "Waitlist disabled, invalid email, or disposable email rejected.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "429": {
          description: "Rate limit exceeded.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "500": {
          description: "Failed to record waitlist submission.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
      },
    },
    ({ req, res, body, send }) => {
      try {
        const settings = database.getInstanceSettings();
        if (!settings.waitlistEnabled) {
          res.status(400).json({ error: "Waitlist applications are currently disabled on this instance" });
          return;
        }

        const clientIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "127.0.0.1";
        if (checkRateLimit(clientIp)) {
          res.status(429).json({ error: "Too many requests. Please try again in a few minutes." });
          return;
        }

        const {
          email,
          fullName,
          organization,
          discipline,
          portfolioUrl,
          statement,
          plan,
          source,
          utmSource,
          utmMedium,
          utmCampaign,
          website,
        } = body ?? {};

        // Silently accept honeypot-triggered bot submissions without persisting them
        if (typeof website === "string" && website.trim().length > 0) {
          send(201, {
            success: true,
            message:
              "Thank you for your interest in ModelScript. We review submissions continuously and will follow up by email.",
          });
          return;
        }

        const rawEmail = typeof email === "string" ? email.trim() : "";

        if (!rawEmail || !rawEmail.includes("@") || rawEmail.length > 254) {
          res.status(400).json({ error: "A valid email address is required" });
          return;
        }

        if (isDisposableEmail(rawEmail)) {
          res.status(400).json({
            error:
              "Disposable and temporary email addresses are not permitted. Please use your academic or organization email.",
          });
          return;
        }

        const formattedStatement = formatLeadStatement({
          statement,
          plan,
          source,
          utmSource,
          utmMedium,
          utmCampaign,
        });

        const submission = database.createWaitlistSubmission({
          email: rawEmail,
          full_name: typeof fullName === "string" ? fullName.trim() : null,
          organization: typeof organization === "string" ? organization.trim() : null,
          discipline: typeof discipline === "string" ? discipline.trim() : null,
          portfolio_url: typeof portfolioUrl === "string" ? portfolioUrl.trim() : null,
          statement: formattedStatement,
          ip_address: clientIp,
        });

        send(201, {
          success: true,
          message:
            "Thank you for your application to ModelScript. We review submissions continuously and will send an invitation code to your email.",
          submission: {
            id: submission.id,
            email: submission.email,
            status: submission.status,
            createdAt: submission.created_at,
          },
        });
      } catch (err: unknown) {
        console.error("[WaitlistRouter] Apply error:", err);
        res.status(500).json({
          error: publicErrorMessage(err, "Failed to record waitlist submission"),
        });
      }
    },
  );

  return router;
}
