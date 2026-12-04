// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CanvasCrdtStore,
  createCanonicalPolyglotDemoBoard,
  createEmptyCanvasDocument,
  deserializeCanvasDocument,
  exportCanvasToSspXml,
  serializeCanvasDocument,
  validateCanvasDocument,
  type CanvasDocument,
  type CanvasPeerPresence,
  type CanvasWsMessage,
} from "@modelscript/canvas";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket as WsWebSocket } from "ws";
import { JWT_SECRET, getAuthDatabase, isAccountBlocked, isIpTrustedProxy } from "../middleware/auth-middleware.js";
import { isStrictAirgapEnv } from "../util/tier-presets.js";

export interface CanvasBoardSummary {
  id: string;
  name: string;
  tileCount: number;
  wireCount: number;
  activePeerCount: number;
  updatedAt: string;
}

export const MAX_ROOMS = 500;
export const MAX_PEERS_PER_ROOM = 50;
export const MAX_TOTAL_CONNECTIONS = 1000;
const PERSIST_DEBOUNCE_MS = 250;

export interface CanvasSocketAuth {
  userId?: number | undefined;
  username?: string | undefined;
  isAdmin: boolean;
}

interface CanvasPersistedMetadata {
  ownerId?: number | undefined;
  collaboratorIds?: number[] | undefined;
}

interface CanvasRoom {
  boardId: string;
  ownerId?: number | undefined;
  collaboratorIds?: Set<number> | undefined;
  store: CanvasCrdtStore;
  sockets: Map<string, WsWebSocket>;
  lastAccessedAt: number;
}

function sendCanvasError(ws: WsWebSocket, message: string): void {
  if (ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify({ type: "error", message }));
  } catch {
    // Ignore errors on closing socket
  }
}

function withRoomMetadata(doc: CanvasDocument, room?: Pick<CanvasRoom, "ownerId" | "collaboratorIds">): CanvasDocument {
  const baseMeta = { ...(doc.metadata as CanvasDocument["metadata"] & CanvasPersistedMetadata) };
  delete baseMeta.ownerId;
  delete baseMeta.collaboratorIds;

  if (room?.ownerId !== undefined) {
    baseMeta.ownerId = room.ownerId;
  }
  if (room?.collaboratorIds && room.collaboratorIds.size > 0) {
    baseMeta.collaboratorIds = Array.from(room.collaboratorIds).sort((a, b) => a - b);
  }
  return {
    ...doc,
    metadata: baseMeta as CanvasDocument["metadata"],
  };
}

/**
 * Manages live multiplayer Polyglot Infinite Spatial Canvas rooms backed by
 * `CanvasCrdtStore`, with optional durable `.mscanvas` directory persistence.
 */
export class CanvasRoomManager {
  private readonly rooms = new Map<string, CanvasRoom>();
  private readonly storageDir: string | null;
  private readonly pendingPersistTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingPersistDocs = new Map<string, CanvasDocument>();
  private readonly persistInFlight = new Map<string, Promise<void>>();
  private readonly activeSockets = new Set<WsWebSocket>();

  constructor(options: { storageDir?: string | undefined } = {}) {
    if (options.storageDir) {
      this.storageDir = options.storageDir;
      fs.mkdirSync(this.storageDir, { recursive: true });
      for (const entry of fs.readdirSync(this.storageDir)) {
        if (!entry.endsWith(".mscanvas")) continue;
        if (this.rooms.size >= MAX_ROOMS) break;
        try {
          const raw = fs.readFileSync(path.join(this.storageDir, entry), "utf8");
          const doc = deserializeCanvasDocument(raw);
          const meta = doc.metadata as CanvasDocument["metadata"] & CanvasPersistedMetadata;
          const ownerId =
            typeof meta?.ownerId === "number" && Number.isInteger(meta.ownerId) ? meta.ownerId : undefined;
          const collabIds = Array.isArray(meta?.collaboratorIds)
            ? new Set(meta.collaboratorIds.filter((id): id is number => typeof id === "number" && Number.isInteger(id)))
            : undefined;
          this.rooms.set(doc.id, {
            boardId: doc.id,
            ownerId,
            ...(collabIds && collabIds.size > 0 ? { collaboratorIds: collabIds } : {}),
            store: new CanvasCrdtStore("server", doc),
            sockets: new Map(),
            lastAccessedAt: Date.now(),
          });
        } catch {
          // Skip corrupt board files
        }
      }
    } else {
      this.storageDir = null;
    }

    // Seed the canonical 6-artifact polyglot demo board if not already persisted
    const demo = createCanonicalPolyglotDemoBoard();
    if (!this.rooms.has(demo.id)) {
      this.evictIfNeeded();
      this.rooms.set(demo.id, {
        boardId: demo.id,
        store: new CanvasCrdtStore("server", demo),
        sockets: new Map(),
        lastAccessedAt: Date.now(),
      });
      this.persistBoard(demo);
    }
  }

  /**
   * Synchronously flushes all pending debounced board writes to disk.
   */
  public flushAllSync(): void {
    for (const timer of this.pendingPersistTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingPersistTimers.clear();

    if (!this.storageDir) {
      this.pendingPersistDocs.clear();
      return;
    }

    for (const doc of this.pendingPersistDocs.values()) {
      try {
        this.persistBoardSync(doc);
      } catch {
        // Best-effort flush on shutdown
      }
    }
    this.pendingPersistDocs.clear();
  }

  public close(): void {
    this.flushAllSync();
  }

  /**
   * Clean shutdown hook: flushes all pending board writes synchronously.
   */
  public shutdown(): void {
    this.flushAllSync();
  }

  private evictIfNeeded(): void {
    while (this.rooms.size >= MAX_ROOMS) {
      let oldestIdleId: string | null = null;
      let oldestTime = Infinity;
      for (const [id, room] of this.rooms.entries()) {
        if (room.sockets.size === 0 && room.lastAccessedAt < oldestTime) {
          oldestTime = room.lastAccessedAt;
          oldestIdleId = id;
        }
      }
      if (!oldestIdleId) {
        // All rooms currently have active clients
        break;
      }
      const timer = this.pendingPersistTimers.get(oldestIdleId);
      if (timer) {
        clearTimeout(timer);
        this.pendingPersistTimers.delete(oldestIdleId);
      }
      const pendingDoc = this.pendingPersistDocs.get(oldestIdleId);
      this.pendingPersistDocs.delete(oldestIdleId);
      if (pendingDoc) {
        void this.persistBoardAsync(pendingDoc);
      }
      this.rooms.delete(oldestIdleId);
    }
  }

  private persistBoard(doc: CanvasDocument): void {
    if (!this.storageDir) return;
    const room = this.rooms.get(doc.id);
    const enrichedDoc = withRoomMetadata(doc, room);
    this.pendingPersistDocs.set(doc.id, enrichedDoc);
    const existing = this.pendingPersistTimers.get(doc.id);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.pendingPersistTimers.delete(doc.id);
      const latestDoc = this.pendingPersistDocs.get(doc.id);
      this.pendingPersistDocs.delete(doc.id);
      if (latestDoc) {
        void this.persistBoardAsync(latestDoc);
      }
    }, PERSIST_DEBOUNCE_MS);
    timer.unref?.();
    this.pendingPersistTimers.set(doc.id, timer);
  }

  private persistBoardAsync(doc: CanvasDocument): Promise<void> {
    if (!this.storageDir) return Promise.resolve();
    const storageDir = this.storageDir;
    const prev = this.persistInFlight.get(doc.id) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const safeId = doc.id.replace(/[^a-zA-Z0-9._-]/g, "_");
        const targetPath = path.join(storageDir, `${safeId}.mscanvas`);
        const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
        try {
          await fs.promises.writeFile(tmpPath, serializeCanvasDocument(doc), "utf8");
          await fs.promises.rename(tmpPath, targetPath);
        } catch {
          try {
            await fs.promises.unlink(tmpPath);
          } catch {
            // Ignore temp file cleanup errors
          }
        }
      });
    this.persistInFlight.set(doc.id, next);
    void next.finally(() => {
      if (this.persistInFlight.get(doc.id) === next) {
        this.persistInFlight.delete(doc.id);
      }
    });
    return next;
  }

  private persistBoardSync(doc: CanvasDocument): void {
    if (!this.storageDir) return;
    const safeId = doc.id.replace(/[^a-zA-Z0-9._-]/g, "_");
    const targetPath = path.join(this.storageDir, `${safeId}.mscanvas`);
    const tmpPath = `${targetPath}.tmp`;
    fs.writeFileSync(tmpPath, serializeCanvasDocument(doc), "utf8");
    fs.renameSync(tmpPath, targetPath);
  }

  public listBoards(): CanvasBoardSummary[] {
    const list: CanvasBoardSummary[] = [];
    for (const room of this.rooms.values()) {
      const doc = room.store.toDocument();
      list.push({
        id: doc.id,
        name: doc.name,
        tileCount: Object.keys(doc.tiles).length,
        wireCount: Object.keys(doc.wires).length,
        activePeerCount: room.sockets.size,
        updatedAt: doc.metadata.updatedAt,
      });
    }
    return list;
  }

  public getOrCreateRoom(boardId: string, name?: string, ownerId?: number): CanvasRoom {
    let room = this.rooms.get(boardId);
    if (!room) {
      this.evictIfNeeded();
      const doc = createEmptyCanvasDocument(boardId, name ?? boardId);
      room = {
        boardId,
        ownerId,
        store: new CanvasCrdtStore("server", doc),
        sockets: new Map(),
        lastAccessedAt: Date.now(),
      };
      this.rooms.set(boardId, room);
      this.persistBoard(doc);
    } else {
      room.lastAccessedAt = Date.now();
    }
    return room;
  }

  public getBoard(boardId: string): CanvasDocument | null {
    const room = this.rooms.get(boardId);
    if (!room) return null;
    room.lastAccessedAt = Date.now();
    return withRoomMetadata(room.store.toDocument(), room);
  }

  public getBoardOwner(boardId: string): number | undefined {
    return this.rooms.get(boardId)?.ownerId;
  }

  public getBoardCollaborators(boardId: string): number[] {
    const room = this.rooms.get(boardId);
    return room?.collaboratorIds ? Array.from(room.collaboratorIds) : [];
  }

  public addCollaborator(boardId: string, userId: number): boolean {
    const room = this.rooms.get(boardId);
    if (!room) return false;
    if (!room.collaboratorIds) {
      room.collaboratorIds = new Set();
    }
    room.collaboratorIds.add(userId);
    this.persistBoard(room.store.toDocument());
    return true;
  }

  public removeCollaborator(boardId: string, userId: number): boolean {
    const room = this.rooms.get(boardId);
    if (!room?.collaboratorIds) return false;
    const removed = room.collaboratorIds.delete(userId);
    if (removed) {
      this.persistBoard(room.store.toDocument());
    }
    return removed;
  }

  public canUserWriteBoard(boardId: string, userId?: number, isAdmin?: boolean): boolean {
    if (isAdmin) return true;
    const room = this.rooms.get(boardId);
    if (!room || room.ownerId === undefined) {
      return false;
    }
    if (userId === undefined) return false;
    return room.ownerId === userId || Boolean(room.collaboratorIds?.has(userId));
  }

  public canUserJoinBoard(boardId: string, auth?: CanvasSocketAuth): boolean {
    if (auth?.isAdmin) return true;
    const room = this.rooms.get(boardId);
    if (room) {
      if (room.ownerId !== undefined) {
        return (
          auth?.userId !== undefined &&
          (room.ownerId === auth.userId || Boolean(room.collaboratorIds?.has(auth.userId)))
        );
      }
      // Fail closed for persisted/unowned boards unless running the unauthenticated demo board in test mode
      const isUnauthDemoInTest =
        process.env["NODE_ENV"] === "test" &&
        process.env["CANVAS_REQUIRE_AUTH"] !== "true" &&
        auth?.userId === undefined &&
        boardId === "demo-polyglot-actuator";
      return isUnauthDemoInTest;
    }
    if (process.env["NODE_ENV"] === "production" || process.env["CANVAS_REQUIRE_AUTH"] === "true") {
      return auth?.userId !== undefined;
    }
    return true;
  }

  public createBoard(params: {
    id: string;
    name: string;
    template?: "empty" | "demo" | undefined;
    ownerId?: number | undefined;
  }): CanvasDocument {
    const baseDoc =
      params.template === "demo"
        ? { ...createCanonicalPolyglotDemoBoard(), id: params.id, name: params.name }
        : createEmptyCanvasDocument(params.id, params.name);
    if (!this.rooms.has(params.id)) {
      this.evictIfNeeded();
    }
    const existing = this.rooms.get(params.id);
    const room: CanvasRoom = {
      boardId: params.id,
      ownerId: params.ownerId ?? existing?.ownerId,
      ...(existing?.collaboratorIds ? { collaboratorIds: existing.collaboratorIds } : {}),
      store: new CanvasCrdtStore("server", baseDoc),
      sockets: existing?.sockets ?? new Map(),
      lastAccessedAt: Date.now(),
    };
    this.rooms.set(params.id, room);
    const doc = withRoomMetadata(baseDoc, room);
    this.persistBoard(doc);
    return doc;
  }

  public replaceBoard(
    boardId: string,
    rawDoc: unknown,
    options?: { ownerId?: number | undefined },
  ): { ok: true; doc: CanvasDocument } | { ok: false; errors: string[] } {
    const issues = validateCanvasDocument(rawDoc);
    if (issues.length > 0) {
      return { ok: false, errors: issues.map((i) => `${i.path}: ${i.message}`) };
    }
    const existing = this.rooms.get(boardId);
    const resolvedRoomMeta: Pick<CanvasRoom, "ownerId" | "collaboratorIds"> = existing
      ? { ownerId: existing.ownerId, collaboratorIds: existing.collaboratorIds }
      : { ownerId: options?.ownerId };
    const doc = withRoomMetadata({ ...(rawDoc as CanvasDocument), id: boardId }, resolvedRoomMeta);
    const store = new CanvasCrdtStore("server", doc);
    if (existing) {
      existing.store = store;
      existing.lastAccessedAt = Date.now();
      const syncMsg: CanvasWsMessage = {
        type: "full_sync",
        boardId,
        delta: store.exportFullDelta(),
        peers: store.getActivePeers(),
      };
      this.broadcast(existing, syncMsg);
    } else {
      this.evictIfNeeded();
      this.rooms.set(boardId, {
        boardId,
        ownerId: options?.ownerId,
        store,
        sockets: new Map(),
        lastAccessedAt: Date.now(),
      });
    }
    this.persistBoard(doc);
    return { ok: true, doc };
  }

  public exportBoardSsp(boardId: string): string | null {
    const doc = this.getBoard(boardId);
    return doc ? exportCanvasToSspXml(doc) : null;
  }

  public handleSocketConnection(ws: WsWebSocket, auth?: CanvasSocketAuth): void {
    if (this.activeSockets.size >= MAX_TOTAL_CONNECTIONS) {
      ws.close(1013, "Maximum concurrent canvas connections reached");
      return;
    }
    this.activeSockets.add(ws);

    let joinedBoardId: string | null = null;
    let joinedPeerId: string | null = null;

    const cleanupSocket = () => {
      this.activeSockets.delete(ws);
      if (joinedBoardId && joinedPeerId) {
        const room = this.rooms.get(joinedBoardId);
        if (room) {
          room.lastAccessedAt = Date.now();
          room.sockets.delete(joinedPeerId);
          room.store.removePeer(joinedPeerId);
          this.broadcast(room, {
            type: "peer_leave",
            boardId: joinedBoardId,
            peerId: joinedPeerId,
          });
        }
      }
      joinedBoardId = null;
      joinedPeerId = null;
    };

    ws.on("message", (raw: Buffer | string) => {
      try {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        const msg = JSON.parse(text) as CanvasWsMessage;
        if (!msg || typeof msg.type !== "string" || typeof msg.boardId !== "string") return;

        switch (msg.type) {
          case "join": {
            if (typeof msg.peerId !== "string" || msg.peerId.trim().length === 0) {
              sendCanvasError(ws, "Invalid peerId");
              return;
            }
            if (!this.canUserJoinBoard(msg.boardId, auth)) {
              sendCanvasError(ws, "Forbidden: insufficient permissions for canvas board");
              return;
            }
            const room = this.getOrCreateRoom(msg.boardId, undefined, auth?.userId);
            if (room.sockets.has(msg.peerId) && room.sockets.get(msg.peerId) !== ws) {
              sendCanvasError(ws, `PeerId '${msg.peerId}' is already in use by another connection`);
              return;
            }
            if (!room.sockets.has(msg.peerId) && room.sockets.size >= MAX_PEERS_PER_ROOM) {
              sendCanvasError(ws, "Maximum peers per room reached");
              return;
            }

            if (joinedBoardId && joinedPeerId && (joinedBoardId !== msg.boardId || joinedPeerId !== msg.peerId)) {
              const prevRoom = this.rooms.get(joinedBoardId);
              if (prevRoom) {
                prevRoom.sockets.delete(joinedPeerId);
                prevRoom.store.removePeer(joinedPeerId);
                this.broadcast(prevRoom, { type: "peer_leave", boardId: joinedBoardId, peerId: joinedPeerId });
              }
            }

            joinedBoardId = msg.boardId;
            joinedPeerId = msg.peerId;
            room.sockets.set(msg.peerId, ws);

            const peerPresence: CanvasPeerPresence = {
              peerId: msg.peerId,
              userName: auth?.username || msg.userName,
              color: msg.color ?? "#38bdf8",
              lastActiveMs: Date.now(),
            };
            room.store.updatePeerPresence(peerPresence);

            // Send full CRDT state to the joining peer
            const syncMsg: CanvasWsMessage = {
              type: "full_sync",
              boardId: msg.boardId,
              delta: room.store.exportFullDelta(),
              peers: room.store.getActivePeers(),
            };
            if (ws.readyState === 1) {
              ws.send(JSON.stringify(syncMsg));
            }
            // Announce join to other peers
            this.broadcast(room, { type: "presence", boardId: msg.boardId, presence: peerPresence }, msg.peerId);
            break;
          }

          case "delta": {
            if (!joinedBoardId || !joinedPeerId || msg.boardId !== joinedBoardId) {
              sendCanvasError(ws, "Must join canvas board before sending delta updates");
              return;
            }
            if (!this.canUserJoinBoard(joinedBoardId, auth)) {
              sendCanvasError(ws, "Forbidden: insufficient permissions to modify canvas board");
              return;
            }
            const room = this.rooms.get(joinedBoardId);
            if (!room || !msg.delta || typeof msg.delta !== "object") return;
            const normalizedDelta = { ...msg.delta, originPeerId: joinedPeerId };
            room.lastAccessedAt = Date.now();
            room.store.mergeDelta(normalizedDelta);
            this.persistBoard(room.store.toDocument());
            this.broadcast(room, { ...msg, delta: normalizedDelta }, joinedPeerId);
            break;
          }

          case "presence": {
            if (!joinedBoardId || !joinedPeerId || msg.boardId !== joinedBoardId) {
              sendCanvasError(ws, "Must join canvas board before sending presence updates");
              return;
            }
            const room = this.rooms.get(joinedBoardId);
            if (!room || !msg.presence || typeof msg.presence !== "object") return;
            const normalizedPresence: CanvasPeerPresence = {
              ...msg.presence,
              peerId: joinedPeerId,
              ...(auth?.username ? { userName: auth.username } : {}),
            };
            room.lastAccessedAt = Date.now();
            room.store.updatePeerPresence(normalizedPresence);
            this.broadcast(room, { ...msg, presence: normalizedPresence }, joinedPeerId);
            break;
          }

          case "peer_leave": {
            if (!joinedPeerId || !joinedBoardId || msg.boardId !== joinedBoardId) {
              break;
            }
            if (typeof msg.peerId === "string" && msg.peerId !== joinedPeerId) {
              break;
            }
            const room = this.rooms.get(joinedBoardId);
            if (room) {
              room.sockets.delete(joinedPeerId);
              room.store.removePeer(joinedPeerId);
              this.broadcast(room, { type: "peer_leave", boardId: joinedBoardId, peerId: joinedPeerId }, joinedPeerId);
            }
            joinedBoardId = null;
            joinedPeerId = null;
            break;
          }

          case "full_sync":
            break;
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on("close", cleanupSocket);
    ws.on("error", cleanupSocket);
  }

  private broadcast(room: CanvasRoom, msg: CanvasWsMessage, excludePeerId?: string): void {
    const payload = JSON.stringify(msg);
    for (const [peerId, sock] of room.sockets.entries()) {
      if (excludePeerId && peerId === excludePeerId) continue;
      if (sock.readyState === 1) {
        try {
          sock.send(payload);
        } catch {
          // Ignore dead socket
        }
      }
    }
  }
}

const defaultStorageDir =
  process.env["CANVAS_STORAGE_DIR"] ??
  (process.env["NODE_ENV"] === "test" ? undefined : path.join(process.cwd(), "data", "canvas-boards"));

export const defaultCanvasRoomManager = new CanvasRoomManager({ storageDir: defaultStorageDir });

const canvasSocketAuthMap = new WeakMap<WsWebSocket, CanvasSocketAuth>();

function resolveCanvasUpgradeAuth(req: IncomingMessage): { authenticated: boolean; auth: CanvasSocketAuth } {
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

/**
 * Attaches the Polyglot Spatial Canvas multiplayer WebSocket gateway at `/api/v1/canvas/stream`.
 */
export function attachCanvasWebSocket(
  server: Server,
  manager: CanvasRoomManager = defaultCanvasRoomManager,
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  wss.on("connection", (ws: WsWebSocket) => {
    manager.handleSocketConnection(ws, canvasSocketAuthMap.get(ws));
  });

  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    if (socket.destroyed || !socket.writable) {
      return;
    }
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname === "/api/v1/canvas/stream") {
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

      if (wss.clients.size >= MAX_TOTAL_CONNECTIONS) {
        socket.write(
          "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nMaximum concurrent canvas connections reached\r\n",
        );
        socket.destroy();
        return;
      }

      const resolved = resolveCanvasUpgradeAuth(req);
      if (
        (process.env["NODE_ENV"] === "production" || process.env["CANVAS_REQUIRE_AUTH"] === "true") &&
        !resolved.authenticated
      ) {
        socket.write(
          "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nAuthentication required for spatial canvas collaboration\r\n",
        );
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        canvasSocketAuthMap.set(ws, resolved.auth);
        wss.emit("connection", ws, req);
      });
    }
  });

  return wss;
}
