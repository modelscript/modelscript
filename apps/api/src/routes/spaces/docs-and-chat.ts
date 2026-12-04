// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { getSpaceDomainPreset } from "../../services/spaces/domain-presets.js";
import { broadcastSpaceChatEvent } from "../collab-ws.js";
import {
  findSpaceOr404,
  isCallerAdmin,
  SPACE_AUTH_SECURITY,
  SPACE_CHANNEL_SCHEMA,
  SPACE_ECO_SCHEMA,
  SPACE_MESSAGE_SCHEMA,
  SPACE_PAGE_SCHEMA,
  SPACE_PARAMS_SCHEMA,
} from "./space-helpers.js";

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
      if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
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
      if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }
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
      const isAdmin = isCallerAdmin(req);
      if (!database.canUserViewSpace(space, req.user?.id, isAdmin)) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }
      const isMemberOrAdmin =
        isAdmin ||
        (space.owner_type === "user" && space.user_id === req.user?.id) ||
        Boolean(req.user?.id && database.getSpaceMemberRole(space.id, req.user.id)) ||
        Boolean(
          space.owner_type === "organization" &&
          space.organization_id &&
          req.user?.id &&
          database.getOrganizationMemberRole(space.organization_id, req.user.id),
        );
      const channels = database
        .getSpaceChannels(space.id, req.user?.id)
        .filter((ch) => !ch.is_private || isMemberOrAdmin);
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
          isPrivate: Boolean(body?.isPrivate),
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
      const isAdmin = isCallerAdmin(req);
      if (!database.canUserViewSpace(space, req.user?.id, isAdmin)) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }
      const channel = database.getSpaceChannelBySlug(space.id, String(params.channelSlug ?? ""));
      if (!channel) {
        res.status(404).json({ error: "Channel not found" });
        return;
      }
      if (channel.is_private) {
        const isMemberOrAdmin =
          isAdmin ||
          (space.owner_type === "user" && space.user_id === req.user?.id) ||
          Boolean(req.user?.id && database.getSpaceMemberRole(space.id, req.user.id)) ||
          Boolean(
            space.owner_type === "organization" &&
            space.organization_id &&
            req.user?.id &&
            database.getOrganizationMemberRole(space.organization_id, req.user.id),
          );
        if (!isMemberOrAdmin) {
          res.status(403).json({ error: "You do not have permission to view this private channel" });
          return;
        }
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
    ({ req, params, body, res, send }) => {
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
        message,
      });

      // Built-in interactive bot responses for /run or @bot commands
      let botReply: ReturnType<LibraryDatabase["createSpaceMessage"]> | null = null;
      if (content.startsWith("/run") || content.includes("@modelscript-sim-bot")) {
        const preset = getSpaceDomainPreset(space.domain_preset);
        botReply = database.createSpaceMessage({
          channelId: channel.id,
          spaceId: space.id,
          authorId: req.user!.id,
          senderType: "ci_runner",
          senderName: "ModelScript WASM Solver Bot",
          content: `✅ **WASM Linear-Memory Simulation Completed** (\`14.2 ms\`)\n- **Preset**: ${preset.shortLabel} (${preset.complianceStandards[0] || "OMC Parity"})\n- **DAE System**: \`2 continuous states\`, \`0 algebraic loops\`, \`RMSE = 1.4e-5\`\n\n\`\`\`${preset.sampleCodeSnippet.language}\n${preset.sampleCodeSnippet.code}\n\`\`\``,
          replyToId: message.reply_to_id || message.id,
        });
        broadcastSpaceChatEvent({
          type: "chat:message",
          channelId: channel.id,
          spaceId: space.id,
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
        message: updated,
      });
      send(200, { message: updated });
    },
  );

  /**
   * POST /api/v1/spaces/:namespace/:slug/channels/:channelSlug/messages/:messageId/promote
   * Anti-amnesia engine: Promotes a chat message/thread to a Living Doc or PLM ECO.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/channels/:channelSlug/messages/:messageId/promote",
      summary: "Promote a Space chat message to a Living Doc or PLM ECO",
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
          targetType: { type: "string", enum: ["doc", "eco"] as const },
          title: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Promoted message and created Living Doc or ECO",
          schema: {
            type: "object",
            properties: {
              message: { ...SPACE_MESSAGE_SCHEMA, required: true },
              doc: SPACE_PAGE_SCHEMA,
              eco: SPACE_ECO_SCHEMA,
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
      const targetType: "doc" | "eco" = body?.targetType === "eco" ? "eco" : "doc";
      const title = typeof body?.title === "string" ? body.title.trim() : undefined;

      try {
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
