// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multiplayer CRDT PCB Collaboration & Time Machine WebSocket Relay + REST API.
 *
 * Coordinates real-time multi-user PCB layout editing rooms backed by
 * `PcbCollabSession`, Lamport-ordered CRDT operations, live peer presence,
 * and Time Machine snapshots, diffs, and CRDT-safe rollbacks.
 */

import {
  PcbCollabSession,
  type BoardComment,
  type CollabPeerPresence,
  type PCBLayout,
  type PcbCollabOp,
  type SnapshotDiff,
  type TimeMachineSnapshot,
} from "@modelscript/eda/ecad";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  type Router,
} from "express";
import crypto from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { WebSocketServer, type WebSocket as WsWebSocket } from "ws";
import {
  getAuthDatabase,
  isAccountBlocked,
  isIpTrustedProxy,
  optionalAuth,
  verifySessionJwt,
} from "../middleware/auth-middleware.js";
import { isStrictAirgapEnv } from "../util/tier-presets.js";

// ── Protocol Types ──

export type PcbCollabPresenceInput = Omit<CollabPeerPresence, "peerId" | "updatedAtMs"> & {
  peerId?: string | undefined;
  updatedAtMs?: number | undefined;
};

export type PcbCollabClientMessage =
  | { type: "ops"; ops: PcbCollabOp[] }
  | { type: "presence"; presence: PcbCollabPresenceInput }
  | { type: "snapshot_create"; label: string }
  | { type: "snapshot_diff"; fromId: string; toId: string }
  | { type: "snapshot_rollback"; snapshotId: string }
  | { type: "sync_request"; sinceLamport?: number | undefined };

export type PcbCollabServerMessage =
  | {
      type: "sync_state";
      boardId: string;
      layout: PCBLayout;
      comments: BoardComment[];
      snapshots: TimeMachineSnapshot[];
      peers: CollabPeerPresence[];
      ops: PcbCollabOp[];
    }
  | {
      type: "ops_broadcast";
      boardId: string;
      fromPeerId: string;
      ops: PcbCollabOp[];
    }
  | {
      type: "presence_broadcast";
      boardId: string;
      peers: CollabPeerPresence[];
    }
  | {
      type: "snapshot_created";
      boardId: string;
      snapshot: TimeMachineSnapshot;
    }
  | {
      type: "snapshot_diff";
      boardId: string;
      diff: SnapshotDiff;
    }
  | {
      type: "error";
      message: string;
    };

export type PcbCollabPeerSink = (message: PcbCollabServerMessage) => void;

export interface PcbCollabRoom {
  session: PcbCollabSession;
  peers: Map<string, PcbCollabPeerSink>;
}

export interface PcbCollabRoomHubOptions {
  keepEmptyRooms?: boolean | undefined;
  maxRooms?: number | undefined;
  maxPeersPerRoom?: number | undefined;
}

export type PcbCollabWsIncomingMessage =
  | PcbCollabClientMessage
  | {
      type: "join";
      boardId: string;
      peerId?: string | undefined;
      initialLayout?: PCBLayout | undefined;
    };

export interface PcbCollabAppLike {
  get: (path: string, ...handlers: RequestHandler[]) => unknown;
  post: (path: string, ...handlers: RequestHandler[]) => unknown;
  use?: (...handlers: RequestHandler[]) => unknown;
  locals?: Record<string, unknown>;
  ws?: (path: string, handler: (ws: WsWebSocket, req: IncomingMessage) => void) => unknown;
}

const MAX_PCB_ROOMS = 200;
const MAX_PCB_PEERS_PER_ROOM = 50;
const MAX_PCB_COLLAB_CONNECTIONS = 1000;

function createEmptyPcbLayout(): PCBLayout {
  return {
    traces: [],
    pads: [],
    vias: [],
    outline: null,
    netlist: {
      nets: [],
      components: [],
      totalPins: 0,
      totalConnections: 0,
    },
  };
}

function isPcbLayoutLike(value: unknown): value is PCBLayout {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PCBLayout>;
  return (
    Array.isArray(candidate.traces) &&
    Array.isArray(candidate.pads) &&
    Array.isArray(candidate.vias) &&
    candidate.netlist !== null &&
    typeof candidate.netlist === "object"
  );
}

// ── Room Hub ──

/**
 * In-memory multiplayer CRDT room hub for PCB collaboration sessions.
 */
export class PcbCollabRoomHub {
  private readonly rooms = new Map<string, PcbCollabRoom>();
  private readonly keepEmptyRooms: boolean;
  private readonly maxRooms: number;
  private readonly maxPeersPerRoom: number;

  constructor(options?: PcbCollabRoomHubOptions) {
    this.keepEmptyRooms = options?.keepEmptyRooms ?? true;
    this.maxRooms = options?.maxRooms ?? MAX_PCB_ROOMS;
    this.maxPeersPerRoom = options?.maxPeersPerRoom ?? MAX_PCB_PEERS_PER_ROOM;
  }

  getRoomSession(boardId: string): PcbCollabSession | undefined {
    return this.rooms.get(boardId)?.session;
  }

  getOrCreateRoom(boardId: string, initialLayout: PCBLayout = createEmptyPcbLayout()): PcbCollabRoom {
    let room = this.rooms.get(boardId);
    if (!room) {
      if (this.rooms.size >= this.maxRooms) {
        let evicted = false;
        for (const [candidateId, candidateRoom] of this.rooms.entries()) {
          if (candidateRoom.peers.size === 0) {
            this.rooms.delete(candidateId);
            evicted = true;
            break;
          }
        }
        if (!evicted) {
          throw new Error("Maximum active PCB collaboration rooms reached");
        }
      }
      room = {
        session: new PcbCollabSession(initialLayout, "hub"),
        peers: new Map(),
      };
      this.rooms.set(boardId, room);
    }
    return room;
  }

  joinRoom(
    boardId: string,
    peerId: string,
    initialLayout: PCBLayout,
    sendFn: PcbCollabPeerSink,
  ): { session: PcbCollabSession; initialSync: PcbCollabServerMessage } {
    const cleanBoardId = boardId.trim();
    const cleanPeerId = peerId.trim();
    if (!cleanBoardId) {
      throw new Error("boardId is required");
    }
    if (!cleanPeerId) {
      throw new Error("peerId is required");
    }

    const room = this.getOrCreateRoom(cleanBoardId, initialLayout);
    if (!room.peers.has(cleanPeerId) && room.peers.size >= this.maxPeersPerRoom) {
      throw new Error("Maximum peers per room reached");
    }

    room.peers.set(cleanPeerId, sendFn);

    const initialSync: PcbCollabServerMessage = {
      type: "sync_state",
      boardId: cleanBoardId,
      layout: room.session.getLayout(),
      comments: room.session.getComments(),
      snapshots: room.session.listSnapshots(),
      peers: room.session.getActivePeers(),
      ops: room.session.exportOpsSince(0),
    };

    try {
      sendFn(initialSync);
    } catch (err) {
      void err;
    }

    return { session: room.session, initialSync };
  }

  leaveRoom(boardId: string, peerId: string): void {
    const room = this.rooms.get(boardId);
    if (!room) return;

    const removedSink = room.peers.delete(peerId);
    const removedPresence = room.session.removePeer(peerId);

    if (removedSink || removedPresence) {
      this.broadcast(room, {
        type: "presence_broadcast",
        boardId,
        peers: room.session.getActivePeers(),
      });
    }

    if (!this.keepEmptyRooms && room.peers.size === 0) {
      this.rooms.delete(boardId);
    }
  }

  handleMessage(boardId: string, peerId: string, msg: PcbCollabClientMessage): PcbCollabServerMessage {
    const room = this.rooms.get(boardId);
    if (!room) {
      return { type: "error", message: `PCB collab room '${boardId}' not found` };
    }

    switch (msg.type) {
      case "ops": {
        if (!Array.isArray(msg.ops)) {
          return { type: "error", message: "Invalid 'ops' payload: expected an array" };
        }
        try {
          room.session.mergeRemoteOps(msg.ops);
        } catch (err) {
          return { type: "error", message: err instanceof Error ? err.message : String(err) };
        }
        const broadcastMsg: PcbCollabServerMessage = {
          type: "ops_broadcast",
          boardId,
          fromPeerId: peerId,
          ops: msg.ops,
        };
        if (msg.ops.length > 0) {
          this.broadcast(room, broadcastMsg, peerId);
        }
        return broadcastMsg;
      }

      case "presence": {
        if (!msg.presence || !Array.isArray(msg.presence.cursorMm) || msg.presence.cursorMm.length < 2) {
          return { type: "error", message: "Invalid 'presence' payload" };
        }
        try {
          room.session.updatePeerPresence({
            ...msg.presence,
            peerId,
          });
        } catch (err) {
          return { type: "error", message: err instanceof Error ? err.message : String(err) };
        }
        const broadcastMsg: PcbCollabServerMessage = {
          type: "presence_broadcast",
          boardId,
          peers: room.session.getActivePeers(),
        };
        this.broadcast(room, broadcastMsg, peerId);
        return broadcastMsg;
      }

      case "snapshot_create": {
        if (typeof msg.label !== "string") {
          return { type: "error", message: "Invalid 'snapshot_create' payload: expected string label" };
        }
        const snapshot = room.session.createSnapshot(msg.label);
        const createdMsg: PcbCollabServerMessage = {
          type: "snapshot_created",
          boardId,
          snapshot,
        };
        this.broadcast(room, createdMsg, peerId);
        return createdMsg;
      }

      case "snapshot_diff": {
        try {
          const diff = room.session.diffSnapshots(msg.fromId, msg.toId);
          return { type: "snapshot_diff", boardId, diff };
        } catch (err) {
          return { type: "error", message: err instanceof Error ? err.message : String(err) };
        }
      }

      case "snapshot_rollback": {
        try {
          const existingOps = room.session.exportOpsSince(0);
          const lamportBefore = existingOps.length > 0 ? existingOps[existingOps.length - 1]!.lamport : 0;
          const rollbackSnapshot = room.session.rollbackToSnapshot(msg.snapshotId);
          const compensatingOps = room.session.exportOpsSince(lamportBefore);
          const opsMsg: PcbCollabServerMessage = {
            type: "ops_broadcast",
            boardId,
            fromPeerId: peerId,
            ops: compensatingOps,
          };
          this.broadcast(room, opsMsg);
          return { type: "snapshot_created", boardId, snapshot: rollbackSnapshot };
        } catch (err) {
          return { type: "error", message: err instanceof Error ? err.message : String(err) };
        }
      }

      case "sync_request": {
        const sinceLamport =
          typeof msg.sinceLamport === "number" && Number.isFinite(msg.sinceLamport) ? msg.sinceLamport : 0;
        return {
          type: "sync_state",
          boardId,
          layout: room.session.getLayout(),
          comments: room.session.getComments(),
          snapshots: room.session.listSnapshots(),
          peers: room.session.getActivePeers(),
          ops: room.session.exportOpsSince(sinceLamport),
        };
      }

      default: {
        const unknownType = (msg as { type?: unknown }).type;
        return { type: "error", message: `Unsupported PCB collab message type: ${String(unknownType)}` };
      }
    }
  }

  private broadcast(room: PcbCollabRoom, message: PcbCollabServerMessage, excludePeerId?: string): void {
    for (const [targetPeerId, sink] of room.peers.entries()) {
      if (excludePeerId !== undefined && targetPeerId === excludePeerId) continue;
      try {
        sink(message);
      } catch (err) {
        void err;
      }
    }
  }
}

export const defaultPcbCollabHub = new PcbCollabRoomHub();

// ── WebSocket Auth & Connection Handling ──

interface PcbCollabSocketAuth {
  userId?: number | undefined;
  username?: string | undefined;
  isAdmin: boolean;
}

const pcbSocketAuthState = new WeakMap<WsWebSocket, PcbCollabSocketAuth>();

function sendJson(ws: WsWebSocket, payload: PcbCollabServerMessage): void {
  if (ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    void err;
  }
}

function resolvePcbCollabUpgradeAuth(req: IncomingMessage): { authenticated: boolean; auth: PcbCollabSocketAuth } {
  const authDb = getAuthDatabase();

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
    } catch (err) {
      void err;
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

    const decoded = verifySessionJwt(token, {
      database: authDb,
      allowMissingUserInTest: true,
    });
    if (decoded) {
      const dbUser = authDb ? authDb.getUserById(decoded.id) : undefined;
      if (dbUser) {
        return {
          authenticated: true,
          auth: {
            userId: dbUser.id,
            username: dbUser.username,
            isAdmin: dbUser.account_type === "admin",
          },
        };
      }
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

  return { authenticated: false, auth: { isAdmin: false } };
}

function parseWsTargetFromRequest(req: IncomingMessage): { boardId?: string | undefined; peerId?: string | undefined } {
  if (!req.url) return {};
  try {
    const parsed = new URL(req.url, "http://localhost");
    const boardParam = parsed.searchParams.get("boardId") || undefined;
    const peerParam = parsed.searchParams.get("peerId") || undefined;
    const pathMatch = /^\/api\/v1\/pcb-collab\/([^/]+)\/(?:ws|stream)$/.exec(parsed.pathname);
    const pathBoardId = pathMatch?.[1] ? decodeURIComponent(pathMatch[1]) : undefined;
    return {
      ...(pathBoardId || boardParam ? { boardId: pathBoardId || boardParam } : {}),
      ...(peerParam ? { peerId: peerParam } : {}),
    };
  } catch {
    return {};
  }
}

function handlePcbCollabSocketConnection(
  ws: WsWebSocket,
  req: IncomingMessage,
  hub: PcbCollabRoomHub,
  auth?: PcbCollabSocketAuth,
): void {
  const socketAuth = auth ?? pcbSocketAuthState.get(ws) ?? { isAdmin: false };
  const urlTarget = parseWsTargetFromRequest(req);
  let joinedBoardId: string | null = null;
  let joinedPeerId: string | null = null;

  const sink: PcbCollabPeerSink = (message) => {
    sendJson(ws, message);
  };

  if (urlTarget.boardId && (urlTarget.peerId || socketAuth.username)) {
    const peerId = (urlTarget.peerId || socketAuth.username)!.slice(0, 128);
    try {
      hub.joinRoom(urlTarget.boardId, peerId, createEmptyPcbLayout(), sink);
      joinedBoardId = urlTarget.boardId;
      joinedPeerId = peerId;
    } catch (err) {
      sendJson(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  const cleanupSocket = () => {
    if (joinedBoardId && joinedPeerId) {
      hub.leaveRoom(joinedBoardId, joinedPeerId);
    }
    joinedBoardId = null;
    joinedPeerId = null;
  };

  ws.on("message", (raw: Buffer | string) => {
    let msg: PcbCollabWsIncomingMessage;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as PcbCollabWsIncomingMessage;
    } catch {
      sendJson(ws, { type: "error", message: "Invalid JSON payload" });
      return;
    }

    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
      sendJson(ws, { type: "error", message: "Invalid PCB collaboration message" });
      return;
    }

    if (msg.type === "join") {
      const targetBoardId = String(msg.boardId || urlTarget.boardId || "").trim();
      if (!targetBoardId) {
        sendJson(ws, { type: "error", message: "boardId is required to join a PCB collaboration room" });
        return;
      }
      const targetPeerId = String(
        msg.peerId || urlTarget.peerId || socketAuth.username || `peer-${crypto.randomUUID().slice(0, 8)}`,
      ).slice(0, 128);

      if (joinedBoardId && joinedPeerId && (joinedBoardId !== targetBoardId || joinedPeerId !== targetPeerId)) {
        hub.leaveRoom(joinedBoardId, joinedPeerId);
      }

      const initialLayout = isPcbLayoutLike(msg.initialLayout) ? msg.initialLayout : createEmptyPcbLayout();
      try {
        hub.joinRoom(targetBoardId, targetPeerId, initialLayout, sink);
        joinedBoardId = targetBoardId;
        joinedPeerId = targetPeerId;
      } catch (err) {
        sendJson(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (!joinedBoardId || !joinedPeerId) {
      sendJson(ws, { type: "error", message: "Must send 'join' message before collaborating" });
      return;
    }

    const response = hub.handleMessage(joinedBoardId, joinedPeerId, msg);
    if (
      response.type === "error" ||
      response.type === "sync_state" ||
      response.type === "snapshot_diff" ||
      response.type === "snapshot_created"
    ) {
      sendJson(ws, response);
    }
  });

  ws.on("close", cleanupSocket);
  ws.on("error", cleanupSocket);
}

/**
 * Attaches the PCB multiplayer CRDT WebSocket relay onto an HTTP server,
 * compatible with `attachCollabWebSocket` in `collab-ws.ts`.
 */
export function attachPcbCollabWebSocket(
  server: Server,
  hub: PcbCollabRoomHub = defaultPcbCollabHub,
  path = "/api/v1/pcb-collab/stream",
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  wss.on("connection", (ws: WsWebSocket, req: IncomingMessage) => {
    handlePcbCollabSocketConnection(ws, req, hub, pcbSocketAuthState.get(ws));
  });

  server.on("upgrade", (req, socket, head) => {
    if (socket.destroyed || !socket.writable) {
      return;
    }
    const pathname = (req.url ?? "").split("?")[0] ?? "";
    const isPcbCollabUpgrade =
      pathname === path ||
      pathname === "/api/v1/pcb-collab/ws" ||
      /^\/api\/v1\/pcb-collab\/[^/]+\/(?:ws|stream)$/.test(pathname);

    if (!isPcbCollabUpgrade) {
      return;
    }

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

    if (wss.clients.size >= MAX_PCB_COLLAB_CONNECTIONS) {
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nMaximum collaborative connections reached\r\n",
      );
      socket.destroy();
      return;
    }

    const resolved = resolvePcbCollabUpgradeAuth(req);
    if (
      (process.env["NODE_ENV"] === "production" ||
        process.env["COLLAB_REQUIRE_AUTH"] === "true" ||
        process.env["PCB_COLLAB_REQUIRE_AUTH"] === "true") &&
      !resolved.authenticated
    ) {
      socket.write(
        "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nAuthentication required for PCB collaborative editing\r\n",
      );
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      pcbSocketAuthState.set(ws, resolved.auth);
      wss.emit("connection", ws, req);
    });
  });

  return wss;
}

// ── Express REST + WebSocket Route Registration ──

/**
 * Registers the PCB collaboration REST endpoints (and optional WebSocket handlers)
 * on the given Express application or router.
 */
export function registerPcbCollabRoutes(
  app: Express | Router | PcbCollabAppLike,
  hub: PcbCollabRoomHub = defaultPcbCollabHub,
  server?: Server,
): PcbCollabRoomHub {
  const jsonParser = express.json({ limit: "4mb" });
  const ensureJsonBody = (req: Request, res: Response, next: NextFunction): void => {
    if (req.body !== undefined) {
      next();
      return;
    }
    jsonParser(req, res, next);
  };

  const targetApp = app as PcbCollabAppLike;
  if (targetApp.locals && typeof targetApp.locals === "object") {
    targetApp.locals["pcbCollabHub"] = hub;
  }

  const requireAuthInStrictMode = (req: Request, res: Response): boolean => {
    const strictAuth =
      process.env["NODE_ENV"] === "production" ||
      process.env["COLLAB_REQUIRE_AUTH"] === "true" ||
      process.env["PCB_COLLAB_REQUIRE_AUTH"] === "true";
    if (strictAuth && !req.user) {
      res.status(401).json({ error: "Authentication required for PCB collaborative editing" });
      return false;
    }
    return true;
  };

  const resolveParamBoardId = (req: Request, res: Response): string | null => {
    const rawBoardId = req.params["boardId"];
    const boardId = typeof rawBoardId === "string" ? rawBoardId.trim() : "";
    if (!boardId) {
      res.status(400).json({ error: "Missing boardId" });
      return null;
    }
    return boardId;
  };

  // GET /api/v1/pcb-collab/:boardId/state
  targetApp.get("/api/v1/pcb-collab/:boardId/state", optionalAuth, (req: Request, res: Response) => {
    const boardId = resolveParamBoardId(req, res);
    if (!boardId) return;

    const session = hub.getRoomSession(boardId);
    if (!session) {
      res.status(404).json({ error: `PCB collab room '${boardId}' not found.` });
      return;
    }

    const rawSince = req.query["sinceLamport"];
    const parsedSince = typeof rawSince === "string" ? Number(rawSince) : 0;
    const sinceLamport = Number.isFinite(parsedSince) && parsedSince > 0 ? parsedSince : 0;

    res.json({
      boardId,
      layout: session.getLayout(),
      comments: session.getComments(),
      snapshots: session.listSnapshots(),
      peers: session.getActivePeers(),
      ops: session.exportOpsSince(sinceLamport),
    });
  });

  // POST /api/v1/pcb-collab/:boardId/ops
  targetApp.post("/api/v1/pcb-collab/:boardId/ops", optionalAuth, ensureJsonBody, (req: Request, res: Response) => {
    if (!requireAuthInStrictMode(req, res)) return;
    const boardId = resolveParamBoardId(req, res);
    if (!boardId) return;

    const rawBody = req.body as unknown;
    const bodyObj =
      rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as { ops?: unknown; peerId?: unknown; initialLayout?: unknown })
        : undefined;
    const opsCandidate = Array.isArray(rawBody) ? rawBody : bodyObj?.ops;
    if (!Array.isArray(opsCandidate)) {
      res.status(400).json({ error: "Request body must include an 'ops' array." });
      return;
    }

    let session = hub.getRoomSession(boardId);
    if (!session) {
      if (bodyObj && isPcbLayoutLike(bodyObj.initialLayout)) {
        session = hub.getOrCreateRoom(boardId, bodyObj.initialLayout).session;
      } else {
        res.status(404).json({ error: `PCB collab room '${boardId}' not found.` });
        return;
      }
    }

    const peerId =
      typeof bodyObj?.peerId === "string" && bodyObj.peerId.trim()
        ? bodyObj.peerId.trim()
        : (req.user?.username ?? "http-api");

    const ops = opsCandidate as PcbCollabOp[];
    const result = hub.handleMessage(boardId, peerId, { type: "ops", ops });
    if (result.type === "error") {
      res.status(400).json({ error: result.message });
      return;
    }

    res.json({
      ok: true,
      boardId,
      fromPeerId: peerId,
      ops,
      layout: session.getLayout(),
      comments: session.getComments(),
    });
  });

  // POST /api/v1/pcb-collab/:boardId/snapshots
  targetApp.post(
    "/api/v1/pcb-collab/:boardId/snapshots",
    optionalAuth,
    ensureJsonBody,
    (req: Request, res: Response) => {
      if (!requireAuthInStrictMode(req, res)) return;
      const boardId = resolveParamBoardId(req, res);
      if (!boardId) return;

      const bodyObj =
        req.body && typeof req.body === "object"
          ? (req.body as { label?: unknown; peerId?: unknown; initialLayout?: unknown })
          : {};

      let session = hub.getRoomSession(boardId);
      if (!session) {
        if (isPcbLayoutLike(bodyObj.initialLayout)) {
          session = hub.getOrCreateRoom(boardId, bodyObj.initialLayout).session;
        } else {
          res.status(404).json({ error: `PCB collab room '${boardId}' not found.` });
          return;
        }
      }

      const label =
        typeof bodyObj.label === "string" && bodyObj.label.trim() ? bodyObj.label.trim() : `Snapshot ${Date.now()}`;
      const peerId =
        typeof bodyObj.peerId === "string" && bodyObj.peerId.trim()
          ? bodyObj.peerId.trim()
          : (req.user?.username ?? "http-api");

      const result = hub.handleMessage(boardId, peerId, { type: "snapshot_create", label });
      if (result.type !== "snapshot_created") {
        res.status(400).json({ error: result.type === "error" ? result.message : "Failed to create snapshot" });
        return;
      }

      res.status(201).json({
        boardId,
        snapshot: result.snapshot,
      });
    },
  );

  // GET /api/v1/pcb-collab/:boardId/snapshots
  targetApp.get("/api/v1/pcb-collab/:boardId/snapshots", optionalAuth, (req: Request, res: Response) => {
    const boardId = resolveParamBoardId(req, res);
    if (!boardId) return;

    const session = hub.getRoomSession(boardId);
    if (!session) {
      res.status(404).json({ error: `PCB collab room '${boardId}' not found.` });
      return;
    }

    res.json({
      boardId,
      snapshots: session.listSnapshots(),
    });
  });

  if (typeof targetApp.ws === "function") {
    targetApp.ws("/api/v1/pcb-collab/stream", (ws, req) => {
      handlePcbCollabSocketConnection(ws, req, hub);
    });
    targetApp.ws("/api/v1/pcb-collab/:boardId/ws", (ws, req) => {
      handlePcbCollabSocketConnection(ws, req, hub);
    });
  }

  if (server) {
    attachPcbCollabWebSocket(server, hub);
  }

  return hub;
}
