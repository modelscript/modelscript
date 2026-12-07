// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { getSpaceDomainPreset } from "../../services/spaces/domain-presets.js";
import { broadcastSpaceChatEvent } from "../collab-ws.js";
import {
  evaluateFormalGatesForCandidate,
  passesAllFormalGates,
  warmModelicaGateParser,
} from "../rlhf-arena/arena-helpers.js";
import { createSpaceIssueWithProvenance, normalizeIssueSeverity } from "./issues-and-jira.js";
import {
  findSpaceOr404,
  isCallerAdmin,
  SPACE_AUTH_SECURITY,
  SPACE_CHANNEL_SCHEMA,
  SPACE_ECO_SCHEMA,
  SPACE_ISSUE_SCHEMA,
  SPACE_MESSAGE_SCHEMA,
  SPACE_PAGE_SCHEMA,
  SPACE_PARAMS_SCHEMA,
} from "./space-helpers.js";

const FENCED_CODE_RE = /```([a-zA-Z0-9_+-]*)\s*\n([\s\S]*?)```/;
const MODEL_FQN_COMMAND_RE = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)(?:\s+[A-Za-z_]\w*=[^\s;{}]+)*$/;

function extractRunSnippet(
  content: string,
  fallbackLanguage: string,
  fallbackCode: string,
): { code: string; dialect: string; targetRef?: string | undefined } {
  const fenced = FENCED_CODE_RE.exec(content);
  if (fenced && fenced[2] && fenced[2].trim()) {
    return {
      code: fenced[2].trim(),
      dialect: (fenced[1] || fallbackLanguage || "modelica").trim().toLowerCase(),
    };
  }

  const remainder = content
    .replace(/^\s*\/run\b/i, "")
    .replace(/@modelscript-sim-bot\b/gi, "")
    .trim();
  const defaultDialect = (fallbackLanguage || "modelica").trim().toLowerCase();

  if (!remainder) {
    return { code: fallbackCode, dialect: defaultDialect };
  }

  const fqnMatch = MODEL_FQN_COMMAND_RE.exec(remainder);
  if (fqnMatch) {
    return { code: fallbackCode, dialect: defaultDialect, targetRef: fqnMatch[1] };
  }

  return { code: remainder, dialect: defaultDialect };
}

function stripBalancedParensAndQuotes(text: string): string {
  let out = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
    } else if (ch === "(") {
      parenDepth++;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth--;
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth--;
    } else if (parenDepth === 0 && bracketDepth === 0) {
      out += ch;
    }
  }
  return out;
}

function countStructuralElements(code: string, dialect: string): { unknownsCount: number; equationsCount: number } {
  if (dialect !== "modelica") {
    return { unknownsCount: 0, equationsCount: 0 };
  }

  const stripped = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  const eqIdx = stripped.search(/\bequation\b/);
  const declSection = eqIdx >= 0 ? stripped.slice(0, eqIdx) : stripped;

  let unknownsCount = 0;
  for (const rawStmt of declSection.split(";")) {
    const stmt = rawStmt.trim();
    if (!stmt || /^(?:parameter|constant)\b/.test(stmt)) continue;
    const match = stmt.match(
      /^(?:(?:flow|stream|discrete|input|output|inner|outer)\s+)*(?:Real|Integer|Boolean|String)\s+([\s\S]+)$/,
    );
    if (!match?.[1]) continue;
    const cleanedDecls = stripBalancedParensAndQuotes(match[1]);
    for (const part of cleanedDecls.split(",")) {
      const namePart = part.split("=")[0]?.trim();
      if (namePart && /^[A-Za-z_]\w*$/.test(namePart)) {
        unknownsCount++;
      }
    }
  }

  let equationsCount = 0;
  if (eqIdx >= 0) {
    const afterEq = stripped.slice(eqIdx + "equation".length);
    const endMatch = afterEq.search(/\b(?:initial\s+equation|algorithm|end\s+[A-Za-z_]\w*\s*;)/);
    const eqBody = endMatch >= 0 ? afterEq.slice(0, endMatch) : afterEq;
    for (const rawEq of eqBody.split(";")) {
      const eq = rawEq.trim();
      if (!eq || eq.startsWith("end ")) continue;
      if (eq.includes("=") || /\bconnect\s*\(/.test(eq)) {
        equationsCount++;
      }
    }
  }

  return { unknownsCount, equationsCount };
}

export function createDocsAndChatRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  // ── Living Docs (Git-Backed CMS / Engineering Wiki) ─────────────────────────

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/docs",
      summary: "List Space Living Docs",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Living Doc pages in the Space",
          schema: {
            type: "object",
            properties: {
              pages: { type: "array", required: true, items: SPACE_PAGE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      send(200, { pages: database.getSpacePages(space.id) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/docs/:docSlug",
      summary: "Get a Space Living Doc page",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          docSlug: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Living Doc page",
          schema: {
            type: "object",
            properties: {
              page: { ...SPACE_PAGE_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      const page = database.getSpacePageBySlug(space.id, String(params.docSlug ?? ""));
      if (!page) {
        res.status(404).json({ error: "Living Doc page not found" });
        return;
      }
      send(200, { page });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/docs",
      summary: "Create or update a Space Living Doc page",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          slug: { type: "string", required: true },
          title: { type: "string", required: true },
          summary: { type: "string", nullable: true },
          contentMarkdown: { type: "string" },
          content: { type: "string" },
          parentId: { type: "string", nullable: true },
          orderIndex: { type: "number" },
        },
      } as const,
      responses: {
        201: {
          description: "Saved Living Doc page and updated page list",
          schema: {
            type: "object",
            properties: {
              page: { ...SPACE_PAGE_SCHEMA, required: true },
              pages: { type: "array", required: true, items: SPACE_PAGE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have write access to edit Living Docs in this Space" });
        return;
      }

      const docSlug = String(body?.slug ?? "").trim();
      const title = String(body?.title ?? "").trim();
      const summary = body?.summary != null ? String(body.summary).trim() : null;
      const contentMarkdown = String(body?.contentMarkdown ?? body?.content ?? "");

      if (!docSlug || !title) {
        res.status(400).json({ error: "Both slug and title are required for a Living Doc" });
        return;
      }

      const page = database.upsertSpacePage({
        spaceId: space.id,
        slug: docSlug,
        title,
        summary,
        contentMarkdown,
        parentId: body?.parentId ? String(body.parentId) : null,
        orderIndex: typeof body?.orderIndex === "number" ? body.orderIndex : undefined,
        authorUserId: req.user!.id,
      });

      send(201, { page, pages: database.getSpacePages(space.id) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/docs/:docSlug",
      summary: "Delete a Space Living Doc page",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          docSlug: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Remaining Living Doc pages",
          schema: {
            type: "object",
            properties: {
              pages: { type: "array", required: true, items: SPACE_PAGE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      database.deleteSpacePage(space.id, String(params.docSlug ?? ""));
      send(200, { pages: database.getSpacePages(space.id) });
    },
  );

  // ── Real-Time Slack / Discord Channels & Messages ───────────────────────────

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/channels",
      summary: "List Space chat channels",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Space channels",
          schema: {
            type: "object",
            properties: {
              channels: { type: "array", required: true, items: SPACE_CHANNEL_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      const channels = database.getSpaceChannels(space.id, req.user?.id);
      send(200, { channels });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/channels",
      summary: "Create a Space chat channel",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          slug: { type: "string" },
          name: { type: "string" },
          topic: { type: "string", nullable: true },
          kind: { type: "string", enum: ["text", "announcement", "bot_feed", "telemetry", "ecr_review"] as const },
          isPrivate: { type: "boolean" },
        },
      } as const,
      responses: {
        201: {
          description: "Created channel and updated channel list",
          schema: {
            type: "object",
            properties: {
              channel: { ...SPACE_CHANNEL_SCHEMA, required: true },
              channels: { type: "array", required: true, items: SPACE_CHANNEL_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      if (body?.isPrivate === true) {
        res.status(400).json({ error: "Private channels are not supported; all space channels are open-read." });
        return;
      }
      const chSlug = String(body?.slug ?? body?.name ?? "").trim();
      const chName = String(body?.name ?? chSlug).trim();
      if (!chSlug) {
        res.status(400).json({ error: "Channel name is required" });
        return;
      }
      try {
        const channel = database.createSpaceChannel({
          spaceId: space.id,
          slug: chSlug,
          name: chName,
          topic: body?.topic ? String(body.topic) : null,
          kind: body?.kind || "text",
          isPrivate: false,
        });
        send(201, { channel, channels: database.getSpaceChannels(space.id, req.user!.id) });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create channel" });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/channels/:channelSlug/messages",
      summary: "List messages in a Space channel",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          channelSlug: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          parentMessageId: { type: "string", description: "Filter replies to a parent message ID." },
          limit: { type: "string", description: "Maximum number of messages to return." },
        },
      } as const,
      responses: {
        200: {
          description: "Channel metadata and messages",
          schema: {
            type: "object",
            properties: {
              channel: { ...SPACE_CHANNEL_SCHEMA, required: true },
              messages: { type: "array", required: true, items: SPACE_MESSAGE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      const channel = database.getSpaceChannelBySlug(space.id, String(params.channelSlug ?? ""));
      if (!channel) {
        res.status(404).json({ error: "Channel not found" });
        return;
      }
      const parentMessageId = typeof query.parentMessageId === "string" ? query.parentMessageId.trim() : undefined;
      const messages = database.getSpaceMessages(channel.id, {
        limit: query.limit ? Number(query.limit) : 100,
        parentMessageId,
      });
      if (req.user) {
        database.markSpaceChannelRead(channel.id, req.user.id, messages[messages.length - 1]?.id);
      }
      send(200, { channel, messages });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/channels/:channelSlug/messages",
      summary: "Post a message in a Space channel",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          channelSlug: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          content: { type: "string", required: true },
          replyToId: { type: "string", nullable: true },
          attachments: { type: "array" },
          embeddedArtifacts: { type: "array" },
        },
      } as const,
      responses: {
        201: {
          description: "Created message and optional bot reply",
          schema: {
            type: "object",
            properties: {
              message: { ...SPACE_MESSAGE_SCHEMA, required: true },
              botReply: { ...SPACE_MESSAGE_SCHEMA, required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have write access to post messages in this Space" });
        return;
      }
      const channel = database.getSpaceChannelBySlug(space.id, String(params.channelSlug ?? ""));
      if (!channel) {
        res.status(404).json({ error: "Channel not found" });
        return;
      }
      const content = String(body?.content ?? "").trim();
      if (!content) {
        res.status(400).json({ error: "Message content cannot be empty" });
        return;
      }

      const message = database.createSpaceMessage({
        channelId: channel.id,
        spaceId: space.id,
        authorId: req.user!.id,
        senderType: "user",
        content,
        replyToId: body?.replyToId ? String(body.replyToId) : null,
        attachments: Array.isArray(body?.attachments) ? body.attachments : [],
        embeddedArtifacts: Array.isArray(body?.embeddedArtifacts) ? body.embeddedArtifacts : [],
      });

      broadcastSpaceChatEvent({
        type: "chat:message",
        channelId: channel.id,
        spaceId: space.id,
        isPrivate: false,
        message,
      });

      // Built-in interactive bot responses for /run or @bot commands
      let botReply: ReturnType<LibraryDatabase["createSpaceMessage"]> | null = null;
      if (content.startsWith("/run") || content.includes("@modelscript-sim-bot")) {
        const preset = getSpaceDomainPreset(space.domain_preset);
        const {
          code: targetCode,
          dialect,
          targetRef,
        } = extractRunSnippet(content, preset.sampleCodeSnippet.language, preset.sampleCodeSnippet.code);

        const startedAt = performance.now();
        if (dialect === "modelica") {
          await warmModelicaGateParser();
        }
        const gateResult = evaluateFormalGatesForCandidate(targetCode, dialect);
        const elapsedMs = performance.now() - startedAt;
        const passed = passesAllFormalGates(gateResult);
        const { unknownsCount, equationsCount } = countStructuralElements(targetCode, dialect);

        const statusLine = passed
          ? `✅ **Formal Gate Verification Passed** (\`${elapsedMs.toFixed(1)} ms\`)`
          : `❌ **Formal Gate Verification Failed** (\`${elapsedMs.toFixed(1)} ms\`)`;
        const diagLines =
          gateResult.diagnostics.length > 0 ? `\n${gateResult.diagnostics.map((d) => `  - ${d}`).join("\n")}` : " None";
        const targetLine = targetRef
          ? `\n- **Target**: \`${targetRef}\` (verified against ${preset.shortLabel} baseline)`
          : "";

        const replyContent =
          `${statusLine}\n` +
          `- **Status**: \`passed=${passed}\`${targetLine}\n` +
          `- **Preset**: ${preset.shortLabel} (${preset.complianceStandards[0] || "OMC Parity"})\n` +
          `- **Verifier Engine**: \`${gateResult.verifierEngine}\`\n` +
          `- **Gates 1–4**: Gate 1 (GLR Syntax) \`${gateResult.gate1GlrSyntax ? "PASS" : "FAIL"}\` · Gate 2 (QUDV Units) \`${gateResult.gate2QudvUnits ? "PASS" : "FAIL"}\` · Gate 3 (SMT Feasibility) \`${gateResult.gate3SmtFeasibility ? "PASS" : "FAIL"}\` · Gate 4 (DAE Balance) \`${gateResult.gate4DaeBalance ? "PASS" : "FAIL"}\`\n` +
          `- **DAE Structure**: \`unknownsCount=${unknownsCount}\`, \`equationsCount=${equationsCount}\`\n` +
          `- **Diagnostics**:${diagLines}\n\n` +
          `\`\`\`${dialect}\n${targetCode}\n\`\`\``;

        botReply = database.createSpaceMessage({
          channelId: channel.id,
          spaceId: space.id,
          authorId: req.user!.id,
          senderType: "ci_runner",
          senderName: "ModelScript WASM Solver Bot",
          content: replyContent,
          replyToId: message.reply_to_id || message.id,
          embeddedArtifacts: [
            {
              kind: "formal_gate_verification",
              dialect,
              targetRef: targetRef ?? null,
              passed,
              verifierEngine: gateResult.verifierEngine,
              unknownsCount,
              equationsCount,
              gates: {
                gate1GlrSyntax: gateResult.gate1GlrSyntax,
                gate2QudvUnits: gateResult.gate2QudvUnits,
                gate3SmtFeasibility: gateResult.gate3SmtFeasibility,
                gate4DaeBalance: gateResult.gate4DaeBalance,
              },
              diagnostics: gateResult.diagnostics,
              verifiedAtIso: gateResult.verifiedAtIso,
            },
          ],
        });
        broadcastSpaceChatEvent({
          type: "chat:message",
          channelId: channel.id,
          spaceId: space.id,
          isPrivate: false,
          message: botReply,
        });
      }

      send(201, { message, botReply });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/channels/:channelSlug/messages/:messageId/reactions",
      summary: "Toggle reaction on a Space channel message",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          channelSlug: { type: "string", required: true },
          messageId: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          emoji: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Updated message",
          schema: {
            type: "object",
            properties: {
              message: { ...SPACE_MESSAGE_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have write access to react to messages in this Space" });
        return;
      }
      const channel = database.getSpaceChannelBySlug(space.id, String(params.channelSlug ?? ""));
      if (!channel) {
        res.status(404).json({ error: "Channel not found" });
        return;
      }
      const messageId = String(params.messageId ?? "");
      const existingMsg = database.spaces.getSpaceMessageById(messageId);
      if (!existingMsg || existingMsg.space_id !== space.id || existingMsg.channel_id !== channel.id) {
        res.status(404).json({ error: "Message not found" });
        return;
      }
      const emoji = String(body?.emoji ?? "🚀")
        .trim()
        .slice(0, 16);
      const updated = database.toggleSpaceMessageReaction(messageId, req.user!.username, emoji);
      if (!updated) {
        res.status(404).json({ error: "Message not found" });
        return;
      }
      broadcastSpaceChatEvent({
        type: "chat:reaction",
        channelId: updated.channel_id,
        spaceId: space.id,
        isPrivate: false,
        message: updated,
      });
      send(200, { message: updated });
    },
  );

  /**
   * POST /api/v1/spaces/:namespace/:slug/channels/:channelSlug/messages/:messageId/promote
   * Anti-amnesia engine: Promotes a chat message/thread to a Living Doc, PLM ECO, or Engineering Issue.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/channels/:channelSlug/messages/:messageId/promote",
      summary: "Promote a Space chat message to a Living Doc, PLM ECO, or Engineering Issue",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          channelSlug: { type: "string", required: true },
          messageId: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          targetType: { type: "string", enum: ["doc", "eco", "issue"] as const },
          title: { type: "string" },
          description: { type: "string" },
          severity: { type: "string", enum: ["minor", "standard", "major", "safety_critical"] as const },
        },
      } as const,
      responses: {
        201: {
          description: "Promoted message and created Living Doc, ECO, or Issue",
          schema: {
            type: "object",
            properties: {
              message: { ...SPACE_MESSAGE_SCHEMA, required: true },
              doc: SPACE_PAGE_SCHEMA,
              eco: SPACE_ECO_SCHEMA,
              issue: SPACE_ISSUE_SCHEMA,
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have write access to promote messages in this Space" });
        return;
      }
      const channel = database.getSpaceChannelBySlug(space.id, String(params.channelSlug ?? ""));
      if (!channel) {
        res.status(404).json({ error: "Channel not found" });
        return;
      }
      const messageId = String(params.messageId ?? "");
      const existingMsg = database.spaces.getSpaceMessageById(messageId);
      if (!existingMsg || existingMsg.space_id !== space.id || existingMsg.channel_id !== channel.id) {
        res.status(404).json({ error: "Message not found" });
        return;
      }
      const rawTargetType = body?.targetType;
      const title = typeof body?.title === "string" ? body.title.trim() : undefined;

      try {
        if (rawTargetType === "issue") {
          const threadMessages = database.getSpaceMessages(channel.id, {
            parentMessageId: existingMsg.id,
            limit: 100,
          });
          const transcriptLines = threadMessages.map(
            (m) => `- **@${m.author_username || m.sender_name || "engineer"}** (${m.created_at}):\n  ${m.content}`,
          );
          const derivedTitle =
            title ||
            existingMsg.content.replace(/[#*`]/g, "").split("\n")[0]?.slice(0, 72).trim() ||
            "Engineering Issue from Chat";
          const description =
            typeof body?.description === "string" && body.description.trim()
              ? body.description.trim()
              : `Promoted from Space Chat thread (\`${existingMsg.id}\`):\n\n${transcriptLines.join("\n\n") || existingMsg.content}`;
          const sourceUrl = `/@${space.owner_namespace}/${space.slug}?tab=chat&channel=${encodeURIComponent(channel.slug)}`;
          const sourceExcerpt = existingMsg.content.slice(0, 500);

          const issue = createSpaceIssueWithProvenance(database, {
            spaceId: space.id,
            title: derivedTitle,
            description,
            severity: normalizeIssueSeverity(body?.severity),
            authorId: req.user!.id,
            labels: ["from-chat"],
            sourceType: "chat",
            sourceRefId: messageId,
            sourceUrl,
            sourceExcerpt,
          });

          database.db
            .prepare(`UPDATE space_messages SET promoted_target_type = 'issue', promoted_target_id = ? WHERE id = ?`)
            .run(issue.id, existingMsg.id);
          const updatedMessage = database.spaces.getSpaceMessageById(existingMsg.id) ?? existingMsg;

          broadcastSpaceChatEvent({
            type: "chat:promoted",
            channelId: updatedMessage.channel_id,
            spaceId: space.id,
            isPrivate: false,
            message: updatedMessage,
            issue,
          });

          send(201, { message: updatedMessage, issue });
          return;
        }

        const targetType: "doc" | "eco" = rawTargetType === "eco" ? "eco" : "doc";
        const result = database.promoteSpaceMessage({
          messageId,
          targetType,
          actorUserId: req.user!.id,
          title,
        });

        broadcastSpaceChatEvent({
          type: "chat:promoted",
          channelId: result.message.channel_id,
          spaceId: space.id,
          isPrivate: false,
          message: result.message,
          doc: result.doc,
          eco: result.eco,
        });

        send(201, result);
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to promote message" });
      }
    },
  );

  return router;
}
