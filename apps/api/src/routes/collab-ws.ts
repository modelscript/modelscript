// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebSocket Co-Editing & Presence Synchronization Hub (`/api/v1/collab/stream`).
 *
 * Coordinates real-time multi-user document editing rooms, Lamport-clocked
 * operational text splicing, live peer cursor/selection presence, and
 * symbol-granularity concurrent edit collision notifications.
 */

import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { WebSocketServer, type WebSocket as WsWebSocket } from "ws";
import { checkCollabSessionEntitlement } from "../ee-loader.js";
import { JWT_SECRET, getAuthDatabase, isAccountBlocked, isIpTrustedProxy } from "../middleware/auth-middleware.js";
import { isStrictAirgapEnv } from "../util/tier-presets.js";

export interface CollabPeerState {
  peerId: string;
  displayName: string;
  color: string;
  documentUri: string;
  cursorOffset: number;
  selectionEndOffset: number;
  line?: number | undefined;
  column?: number | undefined;
  activeSymbolName?: string | undefined;
  lastUpdated: number;
}

export interface CollabSymbolSpan {
  name: string;
  kind: string;
  startOffset: number;
  endOffset: number;
}

export interface CollabTextOperation {
  id: string;
  peerId: string;
  baseVersion: number;
  startOffset: number;
  endOffset: number;
  insertText: string;
  transformedStartOffset: number;
  transformedEndOffset: number;
  resultingVersion: number;
}

interface CollabRoom {
  documentUri: string;
  content: string;
  version: number;
  peers: Map<string, CollabPeerState>;
  sockets: Map<string, WsWebSocket>;
  opLog: CollabTextOperation[];
  symbolSpans: CollabSymbolSpan[];
}

const PEER_COLORS = ["#38bdf8", "#f472b6", "#34d399", "#fbbf24", "#a78bfa", "#fb7185", "#2dd4bf", "#f97316"];

function findSymbolAtOffset(spans: CollabSymbolSpan[], offset: number): CollabSymbolSpan | undefined {
  let best: CollabSymbolSpan | undefined;
  for (const s of spans) {
    if (offset >= s.startOffset && offset <= s.endOffset) {
      if (!best || s.endOffset - s.startOffset <= best.endOffset - best.startOffset) {
        best = s;
      }
    }
  }
  return best;
}

function computeCollisions(room: CollabRoom) {
  const collisions: {
    symbolName: string;
    symbolKind: string;
    startOffset: number;
    endOffset: number;
    peers: { peerId: string; displayName: string; color: string }[];
    message: string;
  }[] = [];

  for (const span of room.symbolSpans) {
    const activePeers: { peerId: string; displayName: string; color: string }[] = [];
    for (const peer of room.peers.values()) {
      if (peer.activeSymbolName === span.name) {
        activePeers.push({
          peerId: peer.peerId,
          displayName: peer.displayName,
          color: peer.color,
        });
      }
    }
    if (activePeers.length >= 2) {
      collisions.push({
        symbolName: span.name,
        symbolKind: span.kind,
        startOffset: span.startOffset,
        endOffset: span.endOffset,
        peers: activePeers,
        message: `Concurrent editing on ${span.kind} '${span.name}' by ${activePeers.map((p) => p.displayName).join(", ")}.`,
      });
    }
  }
  return collisions;
}

function sendJson(ws: WsWebSocket, payload: unknown): void {
  if (ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Ignore errors on closing sockets
  }
}

function broadcastToRoom(room: CollabRoom, payload: unknown, excludePeerId?: string): void {
  for (const [peerId, sock] of room.sockets.entries()) {
    if (excludePeerId && peerId === excludePeerId) continue;
    sendJson(sock, payload);
  }
}

const MAX_ROOMS = 200;
const MAX_PEERS_PER_ROOM = 50;
const MAX_COLLAB_CONNECTIONS = 1000;
const MAX_DOC_BYTES = 2 * 1024 * 1024;
const MAX_SYMBOL_SPANS = 2000;

interface CollabSocketAuth {
  userId?: number | undefined;
  username?: string | undefined;
  isAdmin: boolean;
}

const socketAuthState = new WeakMap<WsWebSocket, CollabSocketAuth>();

function resolveCollabUpgradeAuth(req: IncomingMessage): { authenticated: boolean; auth: CollabSocketAuth } {
  const authDb = getAuthDatabase();

  // 1. Check trusted enterprise reverse-proxy header
  if (process.env["ENTERPRISE_HEADER_AUTH"] === "true") {
    const remoteAddr = req.socket?.remoteAddress || "";
    const forwardedFor = String(req.headers["x-forwarded-for"] || "")
      .split(",")[0]
      ?.trim();
    const checkIp =
      process.env["NODE_ENV"] === "test" && process.env["TRUST_PROXY"] === "true" && forwardedFor
        ? forwardedFor
        : remoteAddr;
    const rawProxyUser = req.headers["x-forwarded-user"] || req.headers["x-remote-user"];
    const proxyUser = Array.isArray(rawProxyUser) ? rawProxyUser[0] : rawProxyUser;
    if (proxyUser && isIpTrustedProxy(checkIp)) {
      const cleanUsername = String(proxyUser)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_.-]/g, "_");
      if (cleanUsername) {
        const dbUser = authDb ? authDb.getUserByUsername(cleanUsername) : undefined;
        if (dbUser) {
          if (!isAccountBlocked(dbUser.status)) {
            return {
              authenticated: true,
              auth: {
                userId: dbUser.id,
                username: dbUser.username,
                isAdmin: dbUser.account_type === "admin",
              },
            };
          }
        } else if (!authDb || process.env["NODE_ENV"] === "test") {
          return {
            authenticated: true,
            auth: { username: cleanUsername, isAdmin: false },
          };
        }
      }
    }
  }

  // 2. Check Bearer token, query token, or session cookie
  let token = "";
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    token = authHeader.slice(7).trim();
  }
  const allowQueryStringToken =
    process.env["NODE_ENV"] !== "production" || process.env["ALLOW_QUERY_STRING_TOKEN"] === "true";
  if (!token && allowQueryStringToken && req.url) {
    try {
      const parsedReqUrl = new URL(req.url, "http://localhost");
      token = parsedReqUrl.searchParams.get("token") || "";
    } catch {
      // ignore
    }
  }
  if (!token && req.headers.cookie) {
    for (const pair of req.headers.cookie.split(";")) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) continue;
      const k = pair.slice(0, eqIdx).trim();
      const v = pair.slice(eqIdx + 1).trim();
      if (k === "modelscript_token" && v) {
        try {
          token = decodeURIComponent(v);
        } catch {
          token = v;
        }
        break;
      }
    }
  }

  if (token) {
    if (token.startsWith("ms_pat_") && authDb) {
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      const tokenRecord = authDb.getApiTokenByHash(tokenHash);
      if (tokenRecord) {
        const expires = tokenRecord.expires_at ? new Date(tokenRecord.expires_at).getTime() : NaN;
        const isExpired = Boolean(tokenRecord.expires_at) && !Number.isNaN(expires) && expires < Date.now();
        if (!isExpired) {
          const dbUser = authDb.getUserById(tokenRecord.user_id);
          if (dbUser && !isAccountBlocked(dbUser.status)) {
            const hasAdminScope =
              !tokenRecord.scopes || tokenRecord.scopes.includes("*") || tokenRecord.scopes.includes("admin");
            return {
              authenticated: true,
              auth: {
                userId: dbUser.id,
                username: dbUser.username,
                isAdmin: dbUser.account_type === "admin" && hasAdminScope,
              },
            };
          }
        }
      }
      return { authenticated: false, auth: { isAdmin: false } };
    }

    try {
      const secret = process.env["JWT_SECRET"] || JWT_SECRET;
      const decoded = jwt.verify(token, secret, { algorithms: ["HS256"] }) as {
        id?: number;
        username?: string;
        role?: string;
        accountType?: string;
        scope?: string;
        purpose?: string;
        tokenVersion?: number;
      };
      if (decoded && decoded.scope !== "2fa_challenge" && decoded.purpose !== "2fa_challenge") {
        const dbUser = authDb && decoded.id ? authDb.getUserById(decoded.id) : undefined;
        if (dbUser) {
          if (!isAccountBlocked(dbUser.status) && (decoded.tokenVersion ?? 1) === (dbUser.token_version ?? 1)) {
            return {
              authenticated: true,
              auth: {
                userId: dbUser.id,
                username: dbUser.username,
                isAdmin: dbUser.account_type === "admin",
              },
            };
          }
        } else if (!authDb || process.env["NODE_ENV"] === "test") {
          return {
            authenticated: true,
            auth: {
              userId: typeof decoded.id === "number" ? decoded.id : undefined,
              username: typeof decoded.username === "string" ? decoded.username : undefined,
              isAdmin: !authDb && (decoded.accountType === "admin" || decoded.role === "admin"),
            },
          };
        }
      }
    } catch {
      return { authenticated: false, auth: { isAdmin: false } };
    }
  }

  return { authenticated: false, auth: { isAdmin: false } };
}

function authorizeSpaceSubscriptionTarget(
  authDb: NonNullable<ReturnType<typeof getAuthDatabase>>,
  targetId: string,
  auth: CollabSocketAuth,
): boolean {
  const channel = authDb.spaces.getSpaceChannelById(targetId);
  if (channel) {
    const space = authDb.getSpaceById(channel.space_id);
    if (!space || !authDb.canUserViewSpace(space, auth.userId, auth.isAdmin)) {
      return false;
    }
    if (channel.is_private) {
      if (!auth.userId) return false;
      if (auth.isAdmin) return true;
      if (space.owner_type === "user" && space.user_id === auth.userId) return true;
      if (authDb.getSpaceMemberRole(space.id, auth.userId)) return true;
      if (space.owner_type === "organization" && space.organization_id) {
        const orgRole = authDb.getOrganizationMemberRole(space.organization_id, auth.userId);
        return orgRole === "owner" || orgRole === "maintainer";
      }
      return false;
    }
    return true;
  }

  const space = authDb.getSpaceById(targetId);
  if (space) {
    return authDb.canUserViewSpace(space, auth.userId, auth.isAdmin);
  }
  return false;
}

function resolveDocumentAccess(
  documentUri: string,
  auth: CollabSocketAuth,
): { allowed: boolean; canWrite: boolean; reason?: string } {
  const authDb = getAuthDatabase();
  const trimmed = documentUri.trim();

  let spaceIdCandidate: string | null = null;
  let spaceNsSlug: [string, string] | null = null;
  let pkgNameCandidate: string | null = null;
  let repoNamespaceProject: [string, string] | null = null;

  if (trimmed.startsWith("space://") || trimmed.startsWith("ms-space://")) {
    const rest = trimmed.replace(/^(?:ms-)?space:\/\//, "").split(/[?#]/)[0] ?? "";
    const parts = rest.split("/").filter(Boolean);
    if (parts.length >= 2) {
      spaceNsSlug = [parts[0]!, parts[1]!];
    }
    if (parts.length >= 1) {
      spaceIdCandidate = parts[0]!;
    }
  } else if (trimmed.startsWith("space:")) {
    const rest = trimmed.slice("space:".length).split(/[?#]/)[0] ?? "";
    const parts = rest.split("/").filter(Boolean);
    if (parts.length >= 2) {
      spaceNsSlug = [parts[0]!, parts[1]!];
    } else if (parts.length === 1) {
      spaceIdCandidate = parts[0]!;
    }
  } else if (trimmed.startsWith("/spaces/") || trimmed.startsWith("spaces/")) {
    const rest = trimmed.replace(/^\/?spaces\//, "").split(/[?#]/)[0] ?? "";
    const parts = rest.split("/").filter(Boolean);
    if (parts.length >= 2) {
      spaceNsSlug = [parts[0]!, parts[1]!];
    } else if (parts.length === 1) {
      spaceIdCandidate = parts[0]!;
    }
  } else if (trimmed.startsWith("pkg://") || trimmed.startsWith("package://") || trimmed.startsWith("modelscript://")) {
    const rest = trimmed.replace(/^(?:pkg|package|modelscript):\/\//, "").split(/[?#]/)[0] ?? "";
    const parts = rest.split("/").filter(Boolean);
    if (parts.length >= 2 && parts[0]!.startsWith("@")) {
      pkgNameCandidate = `${parts[0]}/${parts[1]}`;
    } else if (parts.length >= 1) {
      pkgNameCandidate = parts[0]!;
    }
  } else if (trimmed.startsWith("repo://") || trimmed.startsWith("/repos/") || trimmed.startsWith("repos/")) {
    const rest = trimmed.replace(/^(?:repo:\/\/|\/?repos\/)/, "").split(/[?#]/)[0] ?? "";
    const parts = rest.split("/").filter(Boolean);
    if (parts.length >= 2) {
      repoNamespaceProject = [parts[0]!, parts[1]!];
    }
  }

  const isSpaceRef = Boolean(spaceIdCandidate || spaceNsSlug);
  if (isSpaceRef) {
    if (!authDb) {
      return { allowed: false, canWrite: false, reason: "Authorization database unavailable for space access" };
    }
    const space =
      (spaceIdCandidate ? authDb.getSpaceById(spaceIdCandidate) : null) ??
      (spaceNsSlug ? authDb.getSpaceByNamespaceAndSlug(spaceNsSlug[0], spaceNsSlug[1]) : null);
    if (!space) {
      return { allowed: false, canWrite: false, reason: "Space not found" };
    }
    if (!authDb.canUserViewSpace(space, auth.userId, auth.isAdmin)) {
      return { allowed: false, canWrite: false, reason: "Forbidden: insufficient permissions to view space" };
    }
    return {
      allowed: true,
      canWrite: authDb.canUserWriteSpace(space, auth.userId, auth.isAdmin),
    };
  }

  if (pkgNameCandidate && authDb) {
    const pkgRow = authDb.db.prepare(`SELECT id, space_id FROM packages WHERE name = ?`).get(pkgNameCandidate) as
      { id: number; space_id?: string | null } | undefined;
    if (pkgRow?.space_id) {
      const space = authDb.getSpaceById(pkgRow.space_id);
      if (space) {
        if (!authDb.canUserViewSpace(space, auth.userId, auth.isAdmin)) {
          return { allowed: false, canWrite: false, reason: "Forbidden: private package space access denied" };
        }
        return {
          allowed: true,
          canWrite: authDb.canUserWriteSpace(space, auth.userId, auth.isAdmin),
        };
      }
    }
  }

  if (repoNamespaceProject && authDb) {
    const repoRow = authDb.db
      .prepare(
        `SELECT id, user_id, visibility, space_id FROM linked_repos WHERE LOWER(namespace) = ? AND LOWER(project) = ?`,
      )
      .get(repoNamespaceProject[0].toLowerCase(), repoNamespaceProject[1].toLowerCase()) as
      { id: number; user_id: number; visibility?: string | null; space_id?: string | null } | undefined;
    if (repoRow?.space_id) {
      const space = authDb.getSpaceById(repoRow.space_id);
      if (space) {
        if (!authDb.canUserViewSpace(space, auth.userId, auth.isAdmin)) {
          return { allowed: false, canWrite: false, reason: "Forbidden: private repository space access denied" };
        }
        return {
          allowed: true,
          canWrite: authDb.canUserWriteSpace(space, auth.userId, auth.isAdmin),
        };
      }
    }
    if (repoRow && repoRow.visibility && repoRow.visibility !== "public") {
      const isOwnerOrAdmin = Boolean(auth.isAdmin || (auth.userId !== undefined && repoRow.user_id === auth.userId));
      if (!isOwnerOrAdmin) {
        return { allowed: false, canWrite: false, reason: "Forbidden: private repository access denied" };
      }
    }
  }

  return { allowed: true, canWrite: true };
}

export function attachCollabWebSocket(server: Server, path = "/api/v1/collab/stream"): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const rooms = new Map<string, CollabRoom>();

  function getOrCreateRoom(documentUri: string, initialContent = ""): CollabRoom | null {
    let room = rooms.get(documentUri);
    if (!room) {
      if (rooms.size >= MAX_ROOMS) {
        return null;
      }
      room = {
        documentUri,
        content: initialContent.slice(0, MAX_DOC_BYTES),
        version: 0,
        peers: new Map(),
        sockets: new Map(),
        opLog: [],
        symbolSpans: [],
      };
      rooms.set(documentUri, room);
    }
    return room;
  }

  wss.on("connection", (ws: WsWebSocket, _req: IncomingMessage) => {
    let joinedRoomUri: string | null = null;
    let joinedPeerId: string | null = null;
    let joinedCanWrite = true;
    chatSubscriptions.set(ws, new Set<string>());
    const socketAuth = socketAuthState.get(ws) ?? { isAdmin: false };

    const leaveCurrentRoom = () => {
      if (joinedRoomUri && joinedPeerId) {
        const prevRoom = rooms.get(joinedRoomUri);
        if (prevRoom) {
          prevRoom.peers.delete(joinedPeerId);
          prevRoom.sockets.delete(joinedPeerId);
          broadcastToRoom(prevRoom, {
            type: "peer_left",
            documentUri: prevRoom.documentUri,
            peerId: joinedPeerId,
            peers: Array.from(prevRoom.peers.values()),
            collisions: computeCollisions(prevRoom),
          });
          if (prevRoom.peers.size === 0) {
            rooms.delete(joinedRoomUri);
          }
        }
      }
      joinedRoomUri = null;
      joinedPeerId = null;
    };

    ws.on("message", (raw: Buffer | string) => {
      let msg: {
        type?: string | undefined;
        documentUri?: string | undefined;
        peerId?: string | undefined;
        displayName?: string | undefined;
        initialContent?: string | undefined;
        symbolSpans?: CollabSymbolSpan[] | undefined;
        color?: string | undefined;
        cursorOffset?: number | undefined;
        selectionEndOffset?: number | undefined;
        line?: number | undefined;
        column?: number | undefined;
        baseVersion?: number | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        insertText?: string | undefined;
        id?: string | undefined;
      };
      try {
        msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf-8"));
      } catch {
        sendJson(ws, { type: "error", message: "Invalid JSON payload" });
        return;
      }

      if (msg.type === "join") {
        const documentUri = String(msg.documentUri || "untitled:model.mo").slice(0, 512);
        const access = resolveDocumentAccess(documentUri, socketAuth);
        if (!access.allowed) {
          sendJson(ws, { type: "error", message: access.reason || "Forbidden" });
          return;
        }

        const peerId = String(msg.peerId || `peer-${Math.random().toString(36).slice(2, 8)}`).slice(0, 128);
        const displayName = (socketAuth.username || String(msg.displayName || peerId)).slice(0, 128);
        const room = getOrCreateRoom(documentUri, typeof msg.initialContent === "string" ? msg.initialContent : "");
        if (!room) {
          sendJson(ws, { type: "error", message: "Maximum active collaboration rooms reached" });
          return;
        }
        if (room.sockets.has(peerId) && room.sockets.get(peerId) !== ws) {
          sendJson(ws, { type: "error", message: `PeerId '${peerId}' is already in use by another connection` });
          return;
        }
        if (!room.peers.has(peerId) && room.peers.size >= MAX_PEERS_PER_ROOM) {
          sendJson(ws, { type: "error", message: "Maximum peers per room reached" });
          return;
        }

        if (joinedRoomUri && (joinedRoomUri !== documentUri || joinedPeerId !== peerId)) {
          leaveCurrentRoom();
        }

        if (access.canWrite && Array.isArray(msg.symbolSpans)) {
          room.symbolSpans = msg.symbolSpans.slice(0, MAX_SYMBOL_SPANS);
        }

        const color = String(msg.color || PEER_COLORS[room.peers.size % PEER_COLORS.length]);
        const cursorOffset = typeof msg.cursorOffset === "number" ? msg.cursorOffset : 0;
        const activeSymbol = findSymbolAtOffset(room.symbolSpans, cursorOffset);

        const peerState: CollabPeerState = {
          peerId,
          displayName,
          color,
          documentUri,
          cursorOffset,
          selectionEndOffset: typeof msg.selectionEndOffset === "number" ? msg.selectionEndOffset : cursorOffset,
          line: typeof msg.line === "number" ? msg.line : undefined,
          column: typeof msg.column === "number" ? msg.column : undefined,
          activeSymbolName: activeSymbol?.name,
          lastUpdated: Date.now(),
        };

        joinedRoomUri = documentUri;
        joinedPeerId = peerId;
        joinedCanWrite = access.canWrite;
        room.peers.set(peerId, peerState);
        room.sockets.set(peerId, ws);

        const collisions = computeCollisions(room);

        sendJson(ws, {
          type: "sync_state",
          documentUri,
          version: room.version,
          content: room.content,
          self: peerState,
          peers: Array.from(room.peers.values()),
          collisions,
        });

        broadcastToRoom(
          room,
          {
            type: "peer_joined",
            documentUri,
            peer: peerState,
            peers: Array.from(room.peers.values()),
            collisions,
          },
          peerId,
        );
        return;
      }

      if (msg.type === "chat:subscribe") {
        const rawChannels = (msg as { channelIds?: unknown }).channelIds;
        const singleChannel =
          (msg as { channelId?: unknown; roomKey?: unknown }).channelId || (msg as { roomKey?: unknown }).roomKey;
        const list = Array.isArray(rawChannels)
          ? rawChannels.map((c) => String(c)).slice(0, 100)
          : singleChannel
            ? [String(singleChannel)]
            : [];

        const authDb = getAuthDatabase();
        let authorizedList: string[];
        if (!authDb) {
          if (process.env["NODE_ENV"] === "production") {
            sendJson(ws, { type: "error", message: "Forbidden: authorization database unavailable" });
            return;
          }
          authorizedList = list;
        } else {
          authorizedList = list.filter((id) => authorizeSpaceSubscriptionTarget(authDb, id, socketAuth));
          if (list.length > 0 && authorizedList.length === 0) {
            sendJson(ws, { type: "error", message: "Forbidden: cannot subscribe to unauthorized space or channel" });
            return;
          }
        }

        chatSubscriptions.set(ws, new Set(authorizedList));
        sendJson(ws, { type: "chat:subscribed", channelIds: authorizedList });
        return;
      }

      if (msg.type === "chat:typing") {
        const channelId = String((msg as { channelId?: unknown }).channelId || "");
        if (!channelId) return;

        const authDb = getAuthDatabase();
        if (!socketAuth.userId || !socketAuth.username) {
          sendJson(ws, { type: "error", message: "Authentication required to send typing events" });
          return;
        }
        if (!authDb) {
          sendJson(ws, { type: "error", message: "Forbidden: authorization database unavailable" });
          return;
        }
        const channel = authDb.spaces.getSpaceChannelById(channelId);
        const space = channel ? authDb.getSpaceById(channel.space_id) : authDb.getSpaceById(channelId);
        if (!space || !authDb.canUserWriteSpace(space, socketAuth.userId, socketAuth.isAdmin)) {
          sendJson(ws, { type: "error", message: "Forbidden: write access required to send typing events" });
          return;
        }

        broadcastSpaceChatEvent({
          type: "chat:typing",
          channelId,
          spaceId: space.id,
          username: socketAuth.username,
        });
        return;
      }

      if (!joinedRoomUri || !joinedPeerId) {
        sendJson(ws, { type: "error", message: "Must send 'join' message before collaborating" });
        return;
      }

      const room = rooms.get(joinedRoomUri);
      if (!room) return;

      if (msg.type === "symbol_spans" && Array.isArray(msg.symbolSpans)) {
        if (!joinedCanWrite) {
          sendJson(ws, { type: "error", message: "Forbidden: write access required to update symbols" });
          return;
        }
        room.symbolSpans = msg.symbolSpans.slice(0, MAX_SYMBOL_SPANS);
        for (const p of room.peers.values()) {
          p.activeSymbolName = findSymbolAtOffset(room.symbolSpans, p.cursorOffset)?.name;
        }
        const collisions = computeCollisions(room);
        broadcastToRoom(room, {
          type: "symbol_collision",
          documentUri: room.documentUri,
          collisions,
        });
        return;
      }

      if (msg.type === "presence_update") {
        const peer = room.peers.get(joinedPeerId);
        if (!peer) return;

        peer.cursorOffset = Math.max(0, Math.min(Number(msg.cursorOffset ?? peer.cursorOffset), room.content.length));
        peer.selectionEndOffset = Math.max(
          0,
          Math.min(Number(msg.selectionEndOffset ?? peer.cursorOffset), room.content.length),
        );
        if (typeof msg.line === "number") peer.line = msg.line;
        if (typeof msg.column === "number") peer.column = msg.column;
        peer.activeSymbolName = findSymbolAtOffset(room.symbolSpans, peer.cursorOffset)?.name;
        peer.lastUpdated = Date.now();

        const collisions = computeCollisions(room);
        broadcastToRoom(
          room,
          {
            type: "presence_broadcast",
            documentUri: room.documentUri,
            peer,
            collisions,
          },
          joinedPeerId,
        );
        if (collisions.length > 0) {
          sendJson(ws, {
            type: "symbol_collision",
            documentUri: room.documentUri,
            collisions,
          });
        }
        return;
      }

      if (msg.type === "text_operation") {
        if (!joinedCanWrite) {
          sendJson(ws, { type: "error", message: "Forbidden: write access required to edit document" });
          return;
        }
        const baseVersion = typeof msg.baseVersion === "number" ? msg.baseVersion : room.version;
        let start = Number(msg.startOffset ?? 0);
        let end = Number(msg.endOffset ?? start);
        const insertText = String(msg.insertText ?? "");
        const opId = String(msg.id || `${joinedPeerId}-${room.version + 1}`);

        if (baseVersion < room.version) {
          for (const prior of room.opLog) {
            if (prior.resultingVersion <= baseVersion) continue;
            if (prior.id === opId) continue;
            const pStart = prior.transformedStartOffset;
            const pEnd = prior.transformedEndOffset;
            const pLen = prior.insertText.length;
            const pDelta = pLen - (pEnd - pStart);

            if (end < pStart || (end === pStart && start < pStart)) {
              continue;
            } else if (start > pEnd || (start === pEnd && (pStart < pEnd || joinedPeerId >= prior.peerId))) {
              start += pDelta;
              end += pDelta;
            } else if (start === pStart && end === pEnd && pStart === pEnd) {
              if (joinedPeerId >= prior.peerId) {
                start += pLen;
                end += pLen;
              }
            } else {
              const newPriorEnd = pStart + pLen;
              if (start >= pStart && start <= pEnd) start = newPriorEnd;
              else if (start > pEnd) start += pDelta;
              if (end >= pStart && end <= pEnd) end = newPriorEnd;
              else if (end > pEnd) end += pDelta;
              if (end < start) end = start;
            }
          }
        }

        start = Math.max(0, Math.min(start, room.content.length));
        end = Math.max(start, Math.min(end, room.content.length));
        const delta = insertText.length - (end - start);
        if (room.content.length + delta > MAX_DOC_BYTES) {
          sendJson(ws, { type: "error", error: `Document size exceeds maximum limit (${MAX_DOC_BYTES} bytes)` });
          return;
        }

        room.content = room.content.slice(0, start) + insertText + room.content.slice(end);
        room.version += 1;

        for (const span of room.symbolSpans) {
          if (start <= span.startOffset) {
            span.startOffset = Math.max(0, span.startOffset + delta);
            span.endOffset = Math.max(span.startOffset, span.endOffset + delta);
          } else if (start <= span.endOffset) {
            span.endOffset = Math.max(span.startOffset, span.endOffset + delta);
          }
        }

        for (const p of room.peers.values()) {
          if (p.peerId === joinedPeerId) {
            p.cursorOffset = start + insertText.length;
            p.selectionEndOffset = p.cursorOffset;
            p.lastUpdated = Date.now();
          } else {
            if (p.cursorOffset >= end) p.cursorOffset = Math.max(0, p.cursorOffset + delta);
            else if (p.cursorOffset > start) p.cursorOffset = start + insertText.length;
          }
          p.activeSymbolName = findSymbolAtOffset(room.symbolSpans, p.cursorOffset)?.name;
        }

        const appliedOp: CollabTextOperation = {
          id: opId,
          peerId: joinedPeerId,
          baseVersion,
          startOffset: Number(msg.startOffset ?? 0),
          endOffset: Number(msg.endOffset ?? start),
          insertText,
          transformedStartOffset: start,
          transformedEndOffset: end,
          resultingVersion: room.version,
        };

        room.opLog.push(appliedOp);
        if (room.opLog.length > 256) {
          room.opLog.splice(0, room.opLog.length - 256);
        }

        const collisions = computeCollisions(room);

        broadcastToRoom(room, {
          type: "operation_broadcast",
          documentUri: room.documentUri,
          version: room.version,
          operation: appliedOp,
          collisions,
        });
      }
    });

    const handleDisconnect = () => {
      chatSubscriptions.delete(ws);
      if (joinedRoomUri && joinedPeerId) {
        const room = rooms.get(joinedRoomUri);
        if (room) {
          room.peers.delete(joinedPeerId);
          room.sockets.delete(joinedPeerId);
          broadcastToRoom(room, {
            type: "peer_left",
            documentUri: room.documentUri,
            peerId: joinedPeerId,
            peers: Array.from(room.peers.values()),
            collisions: computeCollisions(room),
          });
          if (room.peers.size === 0) {
            rooms.delete(joinedRoomUri);
          }
        }
      }
    };

    ws.on("close", handleDisconnect);
    ws.on("error", handleDisconnect);
  });

  server.on("upgrade", (req, socket, head) => {
    if (socket.destroyed || !socket.writable) {
      return;
    }
    if (req.url?.startsWith(path) || req.url?.startsWith("/api/v1/collab/ws")) {
      const originHeader = req.headers.origin;
      if (originHeader && (isStrictAirgapEnv() || process.env["NODE_ENV"] === "production")) {
        const allowedOrigins = new Set(
          [process.env["PUBLIC_URL"], ...(process.env["CORS_ALLOWED_ORIGINS"] || "").split(",")]
            .map((o) => o?.trim())
            .filter((o): o is string => Boolean(o)),
        );
        let originAllowed = allowedOrigins.has(originHeader);
        if (!originAllowed && req.headers.host) {
          try {
            originAllowed = new URL(originHeader).host === req.headers.host;
          } catch {
            originAllowed = false;
          }
        }
        if (!originAllowed) {
          socket.write(
            "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nCross-Origin WebSocket upgrade forbidden\r\n",
          );
          socket.destroy();
          return;
        }
      }

      if (wss.clients.size >= MAX_COLLAB_CONNECTIONS) {
        socket.write(
          "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nMaximum collaborative connections reached\r\n",
        );
        socket.destroy();
        return;
      }

      const resolved = resolveCollabUpgradeAuth(req);
      if (
        (process.env["NODE_ENV"] === "production" || process.env["COLLAB_REQUIRE_AUTH"] === "true") &&
        !resolved.authenticated
      ) {
        socket.write(
          "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nAuthentication required for collaborative editing\r\n",
        );
        socket.destroy();
        return;
      }

      const entitlement = checkCollabSessionEntitlement();
      if (!entitlement.allowed) {
        const statusLine =
          entitlement.statusCode === 501
            ? "HTTP/1.1 501 Not Implemented"
            : entitlement.statusCode === 402
              ? "HTTP/1.1 402 Payment Required"
              : "HTTP/1.1 403 Forbidden";
        socket.write(
          `${statusLine}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${entitlement.reason ?? "Enterprise Edition Required"}\r\n`,
        );
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        socketAuthState.set(ws, resolved.auth);
        wss.emit("connection", ws, req);
      });
    }
  });

  activeWss = wss;
  return wss;
}

export function attachWebSocketMaintenanceGate(
  server: Server,
  database?: { isOpen(): boolean; getMaintenanceState(): { mode: string } } | null,
): void {
  server.on("upgrade", (_req, socket) => {
    if (database && database.isOpen() && database.getMaintenanceState().mode === "lockdown") {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 120\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  });
}

let activeWss: WebSocketServer | null = null;
const chatSubscriptions = new WeakMap<WsWebSocket, Set<string>>();

export function broadcastBotTyping(event: {
  botId: number;
  botUsername: string;
  postId: number | string;
  status: "thinking" | "simulating" | "done" | "failed";
}): void {
  if (!activeWss) return;
  const message = JSON.stringify({
    type: "bot_typing",
    ...event,
    timestamp: new Date().toISOString(),
  });
  for (const client of activeWss.clients) {
    if (client.readyState === 1) {
      try {
        client.send(message);
      } catch {
        // Ignore dead socket
      }
    }
  }
}

export function broadcastSpaceChatEvent(event: {
  type: "chat:message" | "chat:reaction" | "chat:promoted" | "chat:typing";
  channelId: string;
  spaceId?: string | undefined;
  [key: string]: unknown;
}): void {
  if (!activeWss) return;
  const payload = JSON.stringify({
    ...event,
    timestamp: new Date().toISOString(),
  });
  for (const client of activeWss.clients) {
    if (client.readyState !== 1) continue;
    const subs = chatSubscriptions.get(client);
    if (!subs || subs.size === 0) continue;
    if (subs.has(event.channelId) || (event.spaceId && subs.has(event.spaceId))) {
      try {
        client.send(payload);
      } catch {
        // Ignore dead socket
      }
    }
  }
}
