// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import { registerTypedRoute, type TypedRouteContext } from "../../middleware/typed-route.js";
import {
  defaultMailer,
  type EmailTemplateId,
  type EmailTemplateOverride,
  type EmailThemeConfig,
  type MailerDriverPreference,
  type MailerRuntimeConfig,
  type SentMailRecord,
  type SmtpTlsMode,
} from "../../services/mailer.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { adminAuth, isValidCssColor, isValidHttpUrl, type AdminRouteContext } from "./admin-helpers.js";

const SENSITIVE_OUTBOX_TEMPLATES = new Set(["password_reset", "verification", "invite", "security_alert", "custom"]);

function redactSensitiveTokensInBody(raw: string): string {
  return raw
    .replace(/([?&](?:token|code|reset_token|invite|secret)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/\b(ms_pat_|ms_bot_)[A-Za-z0-9_-]{8,}\b/g, "$1[REDACTED]");
}

function sanitizeOutboxEntryForAdmin(entry: SentMailRecord): SentMailRecord {
  const shouldRedact = !entry.templateId || SENSITIVE_OUTBOX_TEMPLATES.has(entry.templateId);
  if (!shouldRedact) {
    return entry;
  }
  return {
    ...entry,
    text: redactSensitiveTokensInBody(entry.text),
    ...(entry.html !== undefined ? { html: redactSensitiveTokensInBody(entry.html) } : {}),
  };
}

const EMAIL_TEMPLATE_IDS = [
  "verification",
  "password_reset",
  "invite",
  "security_alert",
  "social_notification",
  "digest",
] as const;

const EMAIL_TEMPLATE_DEFINITION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", enum: EMAIL_TEMPLATE_IDS, required: true },
    name: { type: "string", required: true },
    description: { type: "string", required: true },
    availableVariables: { type: "array", required: true, items: { type: "string" } },
    subject: { type: "string", required: true },
    heading: { type: "string", required: true },
    body: { type: "string", required: true },
    ctaLabel: { type: "string", required: true },
    enabled: { type: "boolean", required: true },
  },
} as const;

const EMAIL_TEMPLATE_OVERRIDE_SCHEMA = {
  type: "object",
  properties: {
    subject: { type: "string" },
    heading: { type: "string" },
    body: { type: "string" },
    ctaLabel: { type: "string" },
    enabled: { type: "boolean" },
  },
} as const;

const EMAIL_CONFIG_VIEW_SCHEMA = {
  type: "object",
  properties: {
    driver: { type: "string", enum: ["auto", "console", "smtp", "sendgrid", "resend"] as const, required: true },
    activeDriver: { type: "string", enum: ["console", "smtp", "sendgrid", "resend"] as const, required: true },
    configuredForLiveDelivery: { type: "boolean", required: true },
    airgapEnforced: { type: "boolean", required: true },
    fromName: { type: "string", required: true },
    fromEmail: { type: "string", required: true },
    replyTo: { type: "string", required: true },
    smtpHost: { type: "string", required: true },
    smtpPort: { type: "number", required: true },
    smtpUser: { type: "string", required: true },
    smtpPassConfigured: { type: "boolean", required: true },
    smtpPassMasked: { type: "string", required: true },
    smtpTlsMode: { type: "string", enum: ["starttls", "implicit", "none"] as const, required: true },
    smtpTlsRejectUnauthorized: { type: "boolean", required: true },
    smtpCaCertPath: { type: "string", required: true },
    sendgridApiKeyConfigured: { type: "boolean", required: true },
    sendgridApiKeyMasked: { type: "string", required: true },
    resendApiKeyConfigured: { type: "boolean", required: true },
    resendApiKeyMasked: { type: "string", required: true },
    theme: {
      type: "object",
      required: true,
      properties: {
        headerBgColor: { type: "string" },
        accentColor: { type: "string" },
        logoUrl: { type: "string" },
        footerText: { type: "string" },
      },
    },
    templates: {
      type: "object",
      required: true,
      properties: {
        verification: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        password_reset: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        invite: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        security_alert: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        social_notification: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        digest: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
      },
    },
    defaultTemplates: {
      type: "object",
      required: true,
      properties: {
        verification: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        password_reset: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        invite: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        security_alert: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        social_notification: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
        digest: { ...EMAIL_TEMPLATE_DEFINITION_SCHEMA, required: true },
      },
    },
    templateOverrides: {
      type: "object",
      required: true,
      properties: {
        verification: EMAIL_TEMPLATE_OVERRIDE_SCHEMA,
        password_reset: EMAIL_TEMPLATE_OVERRIDE_SCHEMA,
        invite: EMAIL_TEMPLATE_OVERRIDE_SCHEMA,
        security_alert: EMAIL_TEMPLATE_OVERRIDE_SCHEMA,
        social_notification: EMAIL_TEMPLATE_OVERRIDE_SCHEMA,
        digest: EMAIL_TEMPLATE_OVERRIDE_SCHEMA,
      },
    },
    lockedByEnv: { type: "array", required: true, items: { type: "string" } },
  },
} as const;

const EMAIL_OUTBOX_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    to: { type: "string", required: true },
    subject: { type: "string", required: true },
    text: { type: "string", required: true },
    html: { type: "string" },
    from: { type: "string" },
    replyTo: { type: "string" },
    templateId: {
      type: "string",
      enum: [
        "verification",
        "password_reset",
        "invite",
        "security_alert",
        "social_notification",
        "digest",
        "custom",
        "test",
      ] as const,
    },
    timestamp: { type: "string", required: true },
    status: { type: "string", enum: ["sent", "failed"] as const, required: true },
    driver: { type: "string", enum: ["console", "smtp", "sendgrid", "resend"] as const, required: true },
    latencyMs: { type: "number", required: true },
    error: { type: "string" },
  },
} as const;

const EMAIL_CONFIG_UPDATE_BODY_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: true,
} as const;

const EMAIL_CONFIG_UPDATE_RESPONSES = {
  200: {
    description: "Updated email configuration",
    schema: {
      type: "object",
      properties: {
        success: { type: "boolean", required: true },
        config: { ...EMAIL_CONFIG_VIEW_SCHEMA, required: true },
      },
    } as const,
  },
} as const;

export function createEmailAndOutboxRouter({ database, verifyAdminSudo }: AdminRouteContext): Router {
  const router = express.Router();

  /**
   * POST /api/v1/admin/system/test-email
   * Dispatches a live diagnostic test email using the active MailerService driver (or renders a specific templateId)
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/system/test-email",
      summary: "Send a diagnostic test email",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          recipientEmail: { type: "string" },
          templateId: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Diagnostic test email dispatched",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              driver: { type: "string", required: true },
              recipient: { type: "string", required: true },
              templateId: { type: "string", required: true },
              messageId: { type: "string" },
              sentAt: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        database.syncMailerFromDatabase();
        const settings = database.getInstanceSettings();
        const recipient =
          (typeof body?.recipientEmail === "string" && body.recipientEmail.trim()) ||
          req.user?.email ||
          settings.contactEmail ||
          "admin@modelscript.org";

        const rawTemplateId = typeof body?.templateId === "string" ? body.templateId.trim() : "";
        const validTemplateIds: EmailTemplateId[] = [...EMAIL_TEMPLATE_IDS];

        let mailResult: { success: boolean; messageId?: string | undefined; error?: string | undefined };
        if (validTemplateIds.includes(rawTemplateId as EmailTemplateId)) {
          const tplId = rawTemplateId as EmailTemplateId;
          const preview = defaultMailer.previewTemplate(tplId, {
            variables: {
              instanceName: settings.instanceName,
              username: req.user?.username || "admin",
            },
          });
          mailResult = await defaultMailer.sendMail({
            to: recipient,
            subject: `[TEST] ${preview.subject}`,
            text: preview.text,
            html: preview.html,
            templateId: tplId,
          });
        } else {
          mailResult = await defaultMailer.sendMail({
            to: recipient,
            subject: `[${settings.instanceName}] Outbound Mailer Diagnostic Test`,
            text: `This is an automated diagnostic test email from ${settings.instanceName} (driver: ${defaultMailer.getDriver()}) triggered at ${new Date().toISOString()}.`,
            templateId: "test",
          });
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.test_email_sent",
          resourceType: "system",
          resourceId: recipient,
          ipAddress: getClientIp(req),
          details: {
            recipient,
            templateId: rawTemplateId || "test",
            driver: defaultMailer.getDriver(),
            success: mailResult.success,
            messageId: mailResult.messageId,
            error: mailResult.error,
          },
        });

        if (!mailResult.success) {
          res.status(502).json({
            success: false,
            driver: defaultMailer.getDriver(),
            recipient,
            error: mailResult.error || "Outbound email delivery failed",
          });
          return;
        }

        send(200, {
          success: true,
          driver: defaultMailer.getDriver(),
          recipient,
          templateId: rawTemplateId || "test",
          messageId: mailResult.messageId,
          sentAt: new Date().toISOString(),
        });
      } catch (err: unknown) {
        logger.error("[AdminEmail] POST /admin/system/test-email error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to dispatch test email") });
      }
    },
  );

  // ── Admin Email Transport, SMTP Handshake Diagnostics, Template Studio & Outbox ──

  /**
   * GET /api/v1/admin/email/config
   * Returns current email transport settings, masked secret state, customizable templates, and recent outbox deliveries
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/email/config",
      summary: "Get admin email transport configuration and outbox",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Email transport configuration and outbox",
          schema: {
            type: "object",
            properties: {
              config: { ...EMAIL_CONFIG_VIEW_SCHEMA, required: true },
              outbox: { type: "array", required: true, items: EMAIL_OUTBOX_ITEM_SCHEMA },
              outboxCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const config = database.getEmailConfig();
        const outbox = defaultMailer.getSentMails().slice().reverse().map(sanitizeOutboxEntryForAdmin);
        send(200, {
          config,
          outbox,
          outboxCount: outbox.length,
        });
      } catch (err: unknown) {
        logger.error("[AdminEmail] GET /admin/email/config error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to load admin email configuration") });
      }
    },
  );

  /**
   * PUT / PATCH /api/v1/admin/email/config
   * Updates email transport settings, encrypts secrets at rest, saves template overrides, and hot-reloads defaultMailer
   */
  const handleUpdateEmailConfig = ({
    req,
    body,
    res,
    send,
  }: TypedRouteContext<
    Record<string, string>,
    Record<string, never>,
    Record<string, unknown>,
    typeof EMAIL_CONFIG_UPDATE_RESPONSES
  >): void => {
    try {
      const patch = body && typeof body === "object" ? body : {};
      const themePatch = patch["theme"] as Record<string, unknown> | undefined;
      if (themePatch && typeof themePatch === "object") {
        if (typeof themePatch["logoUrl"] === "string" && themePatch["logoUrl"].trim()) {
          if (!isValidHttpUrl(themePatch["logoUrl"].trim())) {
            res.status(400).json({ error: "theme.logoUrl must use http: or https: protocol" });
            return;
          }
        }
        if (typeof themePatch["headerBgColor"] === "string" && themePatch["headerBgColor"].trim()) {
          if (!isValidCssColor(themePatch["headerBgColor"])) {
            res.status(400).json({ error: "Invalid theme.headerBgColor value" });
            return;
          }
        }
        if (typeof themePatch["accentColor"] === "string" && themePatch["accentColor"].trim()) {
          if (!isValidCssColor(themePatch["accentColor"])) {
            res.status(400).json({ error: "Invalid theme.accentColor value" });
            return;
          }
        }
      }

      const config = database.updateEmailConfig(patch, req.user?.id ?? null);

      const redactedDetails: Record<string, unknown> = { ...patch };
      delete redactedDetails["sudoToken"];
      if ("smtpPass" in redactedDetails) redactedDetails["smtpPass"] = "[REDACTED]";
      if ("sendgridApiKey" in redactedDetails) redactedDetails["sendgridApiKey"] = "[REDACTED]";
      if ("resendApiKey" in redactedDetails) redactedDetails["resendApiKey"] = "[REDACTED]";

      database.logAudit({
        actorId: req.user?.id || null,
        action: "admin.email_config_updated",
        resourceType: "instance_settings",
        resourceId: "email_config",
        ipAddress: getClientIp(req),
        details: redactedDetails,
      });

      send(200, {
        success: true,
        config,
      });
    } catch (err: unknown) {
      logger.error("[AdminEmail] Update email config error", { error: err });
      res.status(500).json({ error: publicErrorMessage(err, "Failed to update email configuration") });
    }
  };

  for (const method of ["put", "patch"] as const) {
    registerTypedRoute(
      router,
      {
        method,
        mountPath: "/api/v1",
        path: "/admin/email/config",
        summary: "Update admin email transport configuration and template overrides",
        tags: ["admin"],
        security: AUTH_SECURITY,
        middleware: [adminAuth, express.json(), verifyAdminSudo],
        body: EMAIL_CONFIG_UPDATE_BODY_SCHEMA,
        responses: EMAIL_CONFIG_UPDATE_RESPONSES,
      },
      handleUpdateEmailConfig,
    );
  }

  /**
   * POST /api/v1/admin/email/test-connection
   * Runs step-by-step DNS, TCP, EHLO, STARTTLS, and AUTH diagnostics against the active or candidate SMTP/API configuration
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/email/test-connection",
      summary: "Test SMTP or email provider connection diagnostics",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      body: {
        type: "object",
        properties: {},
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Email connection diagnostic report",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              driver: { type: "string", enum: ["console", "smtp", "sendgrid", "resend"] as const, required: true },
              host: { type: "string" },
              port: { type: "number" },
              tlsMode: { type: "string", enum: ["starttls", "implicit", "none"] as const },
              totalLatencyMs: { type: "number", required: true },
              steps: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    step: {
                      type: "string",
                      enum: ["dns", "tcp", "ehlo", "starttls", "auth", "provider_api", "airgap"] as const,
                      required: true,
                    },
                    label: { type: "string", required: true },
                    status: { type: "string", enum: ["ok", "warning", "error", "skipped"] as const, required: true },
                    latencyMs: { type: "number", required: true },
                    detail: { type: "string", required: true },
                  },
                },
              },
              testedAt: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        database.syncMailerFromDatabase();
        const rawBody = body && typeof body === "object" ? body : {};
        let parsedPort: number | undefined;
        if (rawBody["smtpPort"] !== undefined && rawBody["smtpPort"] !== null && rawBody["smtpPort"] !== "") {
          parsedPort = Number(rawBody["smtpPort"]);
          if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            res.status(400).json({ error: "smtpPort must be an integer between 1 and 65535" });
            return;
          }
        }
        const overrideConfig: MailerRuntimeConfig = {
          ...(typeof rawBody["driver"] === "string" ? { driver: rawBody["driver"] as MailerDriverPreference } : {}),
          ...(typeof rawBody["smtpHost"] === "string" ? { smtpHost: rawBody["smtpHost"] } : {}),
          ...(parsedPort !== undefined ? { smtpPort: parsedPort } : {}),
          ...(typeof rawBody["smtpUser"] === "string" ? { smtpUser: rawBody["smtpUser"] } : {}),
          ...(typeof rawBody["smtpPass"] === "string" && rawBody["smtpPass"] ? { smtpPass: rawBody["smtpPass"] } : {}),
          ...(typeof rawBody["smtpTlsMode"] === "string" ? { smtpTlsMode: rawBody["smtpTlsMode"] as SmtpTlsMode } : {}),
          ...(rawBody["smtpTlsRejectUnauthorized"] !== undefined
            ? { smtpTlsRejectUnauthorized: Boolean(rawBody["smtpTlsRejectUnauthorized"]) }
            : {}),
          ...(typeof rawBody["sendgridApiKey"] === "string" && rawBody["sendgridApiKey"]
            ? { sendgridApiKey: rawBody["sendgridApiKey"] }
            : {}),
          ...(typeof rawBody["resendApiKey"] === "string" && rawBody["resendApiKey"]
            ? { resendApiKey: rawBody["resendApiKey"] }
            : {}),
        };

        const diagnostic = await defaultMailer.testConnection(overrideConfig);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.email_connection_tested",
          resourceType: "system",
          resourceId: diagnostic.driver,
          ipAddress: getClientIp(req),
          details: {
            driver: diagnostic.driver,
            host: diagnostic.host,
            port: diagnostic.port,
            success: diagnostic.success,
            totalLatencyMs: diagnostic.totalLatencyMs,
          },
        });

        send(200, diagnostic);
      } catch (err: unknown) {
        logger.error("[AdminEmail] POST /admin/email/test-connection error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to run connection diagnostics") });
      }
    },
  );

  /**
   * POST /api/v1/admin/email/preview
   * Renders a live HTML and plaintext preview of an email template with sample or custom variables and theme overrides
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/email/preview",
      summary: "Render a live preview of an email template",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          templateId: { type: "string", required: true },
          templateOverride: EMAIL_TEMPLATE_OVERRIDE_SCHEMA,
          themeOverride: {
            type: "object",
            properties: {
              headerBgColor: { type: "string" },
              accentColor: { type: "string" },
              logoUrl: { type: "string" },
              footerText: { type: "string" },
            },
          },
          variables: { type: "object", properties: {}, additionalProperties: { type: "string" } },
        },
      } as const,
      responses: {
        200: {
          description: "Rendered email template preview",
          schema: {
            type: "object",
            properties: {
              templateId: { type: "string", enum: EMAIL_TEMPLATE_IDS, required: true },
              subject: { type: "string", required: true },
              text: { type: "string", required: true },
              html: { type: "string", required: true },
              sampleVariables: {
                type: "object",
                required: true,
                properties: {},
                additionalProperties: { type: "string" },
              },
            },
          } as const,
        },
      },
    },
    ({ body, res, send }) => {
      try {
        database.syncMailerFromDatabase();
        const rawTemplateId = typeof body?.templateId === "string" ? body.templateId.trim() : "verification";
        const validIds: EmailTemplateId[] = [...EMAIL_TEMPLATE_IDS];
        const templateId: EmailTemplateId = validIds.includes(rawTemplateId as EmailTemplateId)
          ? (rawTemplateId as EmailTemplateId)
          : "verification";

        const templateOverride =
          body?.templateOverride && typeof body.templateOverride === "object"
            ? (body.templateOverride as EmailTemplateOverride)
            : undefined;
        const themeOverride =
          body?.themeOverride && typeof body.themeOverride === "object"
            ? (body.themeOverride as EmailThemeConfig)
            : undefined;
        const variables =
          body?.variables && typeof body.variables === "object"
            ? (body.variables as Record<string, string>)
            : undefined;

        if (themeOverride?.logoUrl && !isValidHttpUrl(themeOverride.logoUrl.trim())) {
          res.status(400).json({ error: "themeOverride.logoUrl must use http: or https: protocol" });
          return;
        }
        if (themeOverride?.headerBgColor && !isValidCssColor(themeOverride.headerBgColor)) {
          res.status(400).json({ error: "Invalid themeOverride.headerBgColor value" });
          return;
        }
        if (themeOverride?.accentColor && !isValidCssColor(themeOverride.accentColor)) {
          res.status(400).json({ error: "Invalid themeOverride.accentColor value" });
          return;
        }
        if (variables?.["actionUrl"] && !isValidHttpUrl(variables["actionUrl"].trim())) {
          res.status(400).json({ error: "variables.actionUrl must use http: or https: protocol" });
          return;
        }

        const preview = defaultMailer.previewTemplate(templateId, {
          variables,
          templateOverride,
          themeOverride,
        });

        send(200, {
          templateId,
          ...preview,
        });
      } catch (err: unknown) {
        logger.error("[AdminEmail] POST /admin/email/preview error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to render email template preview") });
      }
    },
  );

  /**
   * GET /api/v1/admin/email/outbox
   * Returns recent outbound email deliveries and statuses
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/email/outbox",
      summary: "List recent outbound emails from the outbox",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Recent outbound emails",
          schema: {
            type: "object",
            properties: {
              items: { type: "array", required: true, items: EMAIL_OUTBOX_ITEM_SCHEMA },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const items = defaultMailer.getSentMails().slice().reverse().map(sanitizeOutboxEntryForAdmin);
        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.email_outbox_viewed",
          resourceType: "system",
          resourceId: "email_outbox",
          ipAddress: getClientIp(req),
          details: { count: items.length },
        });
        send(200, {
          items,
          count: items.length,
        });
      } catch (err: unknown) {
        logger.error("[AdminEmail] GET /admin/email/outbox error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch email outbox") });
      }
    },
  );

  /**
   * POST /api/v1/admin/email/outbox/:id/retry
   * Retries a recent outbound email from the outbox
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/email/outbox/:id/retry",
      summary: "Retry a failed outbound email from the outbox",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Outbox email retried",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              originalId: { type: "string", required: true },
              messageId: { type: "string" },
              outbox: { type: "array", required: true, items: EMAIL_OUTBOX_ITEM_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, params, res, send }) => {
      try {
        database.syncMailerFromDatabase();
        const id = String(params.id || "").trim();
        const result = await defaultMailer.retryMail(id);
        if (!result.success) {
          res.status(result.error?.includes("not found") ? 404 : 502).json({
            success: false,
            error: result.error || "Retry failed",
          });
          return;
        }
        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.email_outbox_retried",
          resourceType: "system",
          resourceId: id,
          ipAddress: getClientIp(req),
          details: { originalId: id, newMessageId: result.messageId },
        });
        send(200, {
          success: true,
          originalId: id,
          messageId: result.messageId,
          outbox: defaultMailer.getSentMails().slice().reverse().map(sanitizeOutboxEntryForAdmin),
        });
      } catch (err: unknown) {
        logger.error("[AdminEmail] POST /admin/email/outbox/:id/retry error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to retry email") });
      }
    },
  );

  /**
   * POST /api/v1/admin/email/dispatch-digests
   * Compiles and sends pending daily/weekly notification digest emails
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/email/dispatch-digests",
      summary: "Dispatch daily or weekly email notification digests",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          frequency: { type: "string", enum: ["daily", "weekly"] as const },
        },
      } as const,
      responses: {
        200: {
          description: "Email digest dispatch summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              dispatchedUsers: { type: "number", required: true },
              totalItemsCompiled: { type: "number", required: true },
              results: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    userId: { type: "number", required: true },
                    username: { type: "string", required: true },
                    email: { type: "string", required: true },
                    frequency: { type: "string", enum: ["daily", "weekly"] as const, required: true },
                    itemCount: { type: "number", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        database.syncMailerFromDatabase();
        const rawFreq = typeof body?.frequency === "string" ? body.frequency.trim().toLowerCase() : undefined;
        const frequency: "daily" | "weekly" | undefined =
          rawFreq === "daily" || rawFreq === "weekly" ? rawFreq : undefined;

        const digestResult = await database.dispatchEmailDigests(frequency);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.email_digests_dispatched",
          resourceType: "system",
          resourceId: frequency || "all",
          ipAddress: getClientIp(req),
          details: {
            frequency: frequency || "all",
            dispatchedUsers: digestResult.dispatchedUsers,
            totalItemsCompiled: digestResult.totalItemsCompiled,
          },
        });

        send(200, {
          success: true,
          ...digestResult,
        });
      } catch (err: unknown) {
        logger.error("[AdminEmail] POST /admin/email/dispatch-digests error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to dispatch email digests") });
      }
    },
  );

  return router;
}
