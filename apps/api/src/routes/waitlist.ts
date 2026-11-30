// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../database.js";
import { type ObjectSchema, registerOpenApiOperation, validateBody } from "../middleware/validate.js";
import { isDisposableEmail } from "../util/email-filter.js";

const waitlistApplySchema: ObjectSchema = {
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
  },
};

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

registerOpenApiOperation("post", "/api/v1/waitlist/apply", {
  summary: "Submit a waitlist access application",
  description: "Public endpoint allowing engineers, researchers, and students to request access keys.",
  tags: ["waitlist"],
  requestBody: waitlistApplySchema,
  responses: {
    "201": {
      description: "Waitlist submission recorded (idempotent for repeat email addresses).",
    },
    "400": {
      description: "Waitlist disabled, invalid email, or disposable email rejected.",
      content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
    },
    "500": {
      description: "Failed to record waitlist submission.",
      content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
    },
  },
});

export function waitlistRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

  /**
   * POST /api/v1/waitlist/apply
   * Public endpoint allowing engineers, researchers, and students to request access keys,
   * early-access plans, commercial pilots, or submit product feedback.
   */
  router.post("/apply", validateBody(waitlistApplySchema), (req: Request, res: Response) => {
    try {
      const settings = database.getInstanceSettings();
      if (!settings.waitlistEnabled) {
        res.status(400).json({ error: "Waitlist applications are currently disabled on this instance" });
        return;
      }

      const clientIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "127.0.0.1";
      const now = Date.now();
      const bucket = rateLimitBuckets.get(clientIp);
      if (bucket && bucket.resetAt > now) {
        if (bucket.count >= RATE_LIMIT_MAX_REQUESTS) {
          res.status(429).json({ error: "Too many requests. Please try again in a few minutes." });
          return;
        }
        bucket.count += 1;
      } else {
        if (rateLimitBuckets.size >= RATE_LIMIT_MAX_KEYS) {
          rateLimitBuckets.clear();
        }
        rateLimitBuckets.set(clientIp, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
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
      } = req.body ?? {};

      // Silently accept honeypot-triggered bot submissions without persisting them
      if (typeof website === "string" && website.trim().length > 0) {
        res.status(201).json({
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

      res.status(201).json({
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
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to record waitlist submission",
      });
    }
  });

  return router;
}
