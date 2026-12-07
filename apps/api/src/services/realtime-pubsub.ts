// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { URL } from "node:url";
import { logger } from "../util/logger.js";

export interface RealtimePubSubEnvelope<T = unknown> {
  originNodeId: string;
  channel: string;
  payload: T;
}

export interface RealtimePubSubTransport {
  publish(channel: string, message: string): Promise<void> | void;
  subscribe(channel: string, listener: (message: string) => void): () => void;
  close?(): Promise<void> | void;
}

export interface RealtimePubSubSubscribeOptions {
  ignoreSelf?: boolean | undefined;
}

/**
 * Single-node in-memory pub/sub transport backed by Node EventEmitter.
 */
export class InMemoryPubSubTransport implements RealtimePubSubTransport {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  public publish(channel: string, message: string): void {
    this.emitter.emit(channel, message);
  }

  public subscribe(channel: string, listener: (message: string) => void): () => void {
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  public close(): void {
    this.emitter.removeAllListeners();
  }
}

interface RespParseResult {
  value: unknown;
  bytesRead: number;
  error?: Error;
}

function parseResp(buf: Buffer): RespParseResult | null {
  if (buf.length === 0) return null;
  const type = buf[0];
  const crlfIndex = buf.indexOf("\r\n");
  if (crlfIndex === -1) return null;

  if (type === 43) {
    // '+' Simple String
    return { value: buf.subarray(1, crlfIndex).toString("utf8"), bytesRead: crlfIndex + 2 };
  }
  if (type === 45) {
    // '-' Error
    return {
      value: null,
      bytesRead: crlfIndex + 2,
      error: new Error(buf.subarray(1, crlfIndex).toString("utf8")),
    };
  }
  if (type === 58) {
    // ':' Integer
    return {
      value: Number.parseInt(buf.subarray(1, crlfIndex).toString("utf8"), 10),
      bytesRead: crlfIndex + 2,
    };
  }
  if (type === 36) {
    // '$' Bulk String
    const len = Number.parseInt(buf.subarray(1, crlfIndex).toString("utf8"), 10);
    if (len === -1) {
      return { value: null, bytesRead: crlfIndex + 2 };
    }
    const dataStart = crlfIndex + 2;
    const dataEnd = dataStart + len;
    if (buf.length < dataEnd + 2) return null;
    return {
      value: buf.subarray(dataStart, dataEnd).toString("utf8"),
      bytesRead: dataEnd + 2,
    };
  }
  if (type === 42) {
    // '*' Array
    const count = Number.parseInt(buf.subarray(1, crlfIndex).toString("utf8"), 10);
    if (count === -1) {
      return { value: null, bytesRead: crlfIndex + 2 };
    }
    let offset = crlfIndex + 2;
    const items: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const sub = parseResp(buf.subarray(offset));
      if (!sub) return null;
      items.push(sub.value);
      offset += sub.bytesRead;
    }
    return { value: items, bytesRead: offset };
  }

  return null;
}

function encodeRespCommand(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, "utf8")];
  for (const arg of args) {
    const argBuf = Buffer.from(arg, "utf8");
    parts.push(Buffer.from(`$${argBuf.length}\r\n`, "utf8"), argBuf, Buffer.from("\r\n", "utf8"));
  }
  return Buffer.concat(parts);
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * Zero-dependency Redis RESP2 pub/sub transport over TCP or TLS (`redis://` / `rediss://`).
 * Maintains dedicated publisher and subscriber sockets (both `.unref()`'d so test processes exit cleanly)
 * and transparently falls back to `InMemoryPubSubTransport` if Redis is unavailable or fails.
 */
export class RedisPubSubTransport implements RealtimePubSubTransport {
  private readonly fallback = new InMemoryPubSubTransport();
  private readonly channelListeners = new Map<string, Set<(message: string) => void>>();
  private readonly url: URL | null = null;
  private readonly isTls: boolean = false;
  private readonly username?: string;
  private readonly password?: string;
  private readonly dbIndex?: number;

  private closed = false;
  private loggedFallback = false;

  private pubSocket: net.Socket | tls.TLSSocket | null = null;
  private pubReady = false;
  private pubConnecting: Promise<boolean> | null = null;
  private pubBuffer = Buffer.alloc(0);
  private readonly pubPending: PendingCommand[] = [];

  private subSocket: net.Socket | tls.TLSSocket | null = null;
  private subReady = false;
  private subConnecting: Promise<boolean> | null = null;
  private subBuffer = Buffer.alloc(0);
  private readonly subHandshakePending: PendingCommand[] = [];
  private readonly subscribedChannelsOnSocket = new Set<string>();

  constructor(redisUrl: string) {
    try {
      const parsed = new URL(redisUrl);
      this.url = parsed;
      this.isTls = parsed.protocol === "rediss:";
      if (parsed.username) {
        this.username = decodeURIComponent(parsed.username);
      }
      if (parsed.password) {
        this.password = decodeURIComponent(parsed.password);
      }
      const pathPart = parsed.pathname.replace(/^\//, "");
      if (pathPart && /^\d+$/.test(pathPart)) {
        this.dbIndex = Number.parseInt(pathPart, 10);
      }
    } catch (err) {
      this.warnFallbackOnce("Invalid REDIS_URL; falling back to in-memory pub/sub", err);
    }
  }

  public async publish(channel: string, message: string): Promise<void> {
    if (this.closed) return;
    if (!this.url) {
      this.fallback.publish(channel, message);
      return;
    }

    try {
      const connected = await this.ensurePubConnected();
      if (!connected || !this.pubSocket || this.closed) {
        this.fallback.publish(channel, message);
        return;
      }
      await this.sendSocketCommand(this.pubSocket, this.pubPending, ["PUBLISH", channel, message]);
    } catch (err) {
      this.warnFallbackOnce("Redis PUBLISH failed; falling back to in-memory pub/sub", err);
      this.resetPubSocket();
      this.fallback.publish(channel, message);
    }
  }

  public subscribe(channel: string, listener: (message: string) => void): () => void {
    let listeners = this.channelListeners.get(channel);
    const isFirstForChannel = !listeners || listeners.size === 0;
    if (!listeners) {
      listeners = new Set();
      this.channelListeners.set(channel, listeners);
    }
    listeners.add(listener);

    const fallbackUnsub = this.fallback.subscribe(channel, listener);

    if (!this.closed && this.url && isFirstForChannel) {
      void this.ensureSubAndSubscribe(channel);
    }

    return () => {
      fallbackUnsub();
      const set = this.channelListeners.get(channel);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) {
        this.channelListeners.delete(channel);
        if (this.subReady && this.subSocket && this.subscribedChannelsOnSocket.has(channel)) {
          this.subscribedChannelsOnSocket.delete(channel);
          try {
            this.subSocket.write(encodeRespCommand(["UNSUBSCRIBE", channel]));
          } catch {
            // Ignore write errors during teardown
          }
        }
      }
    };
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.resetPubSocket();
    this.resetSubSocket();
    this.channelListeners.clear();
    this.fallback.close();
  }

  private warnFallbackOnce(message: string, err: unknown): void {
    if (this.loggedFallback) return;
    this.loggedFallback = true;
    logger.warn(message, {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  private createSocket(host: string, port: number): net.Socket | tls.TLSSocket {
    const socket = this.isTls ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    socket.unref();
    return socket;
  }

  private sendSocketCommand(
    socket: net.Socket | tls.TLSSocket,
    queue: PendingCommand[],
    args: string[],
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      queue.push({ resolve, reject });
      try {
        socket.write(encodeRespCommand(args));
      } catch (err) {
        const popped = queue.pop();
        popped?.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async authenticateAndSelect(socket: net.Socket | tls.TLSSocket, queue: PendingCommand[]): Promise<void> {
    if (this.password !== undefined) {
      if (this.username) {
        await this.sendSocketCommand(socket, queue, ["AUTH", this.username, this.password]);
      } else {
        await this.sendSocketCommand(socket, queue, ["AUTH", this.password]);
      }
    }
    if (typeof this.dbIndex === "number") {
      await this.sendSocketCommand(socket, queue, ["SELECT", String(this.dbIndex)]);
    }
  }

  private async ensurePubConnected(): Promise<boolean> {
    if (this.closed || !this.url) return false;
    if (this.pubReady && this.pubSocket) return true;
    if (this.pubConnecting) return this.pubConnecting;

    const url = this.url;
    const host = url.hostname || "127.0.0.1";
    const port = Number(url.port) || 6379;

    this.pubConnecting = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.pubConnecting = null;
        resolve(ok);
      };

      let socket: net.Socket | tls.TLSSocket;
      try {
        socket = this.createSocket(host, port);
      } catch (err) {
        this.warnFallbackOnce("Redis publisher socket creation failed", err);
        finish(false);
        return;
      }

      this.pubSocket = socket;
      const connectEvent = this.isTls ? "secureConnect" : "connect";

      socket.on("data", (chunk: Buffer) => {
        this.handlePubData(chunk);
      });

      socket.on("error", (err) => {
        this.warnFallbackOnce("Redis publisher connection failed; using in-memory fallback", err);
        this.resetPubSocket();
        finish(false);
      });

      socket.on("close", () => {
        this.resetPubSocket();
        finish(false);
      });

      socket.once(connectEvent, async () => {
        if (this.closed || this.pubSocket !== socket) {
          this.resetPubSocket();
          finish(false);
          return;
        }
        try {
          await this.authenticateAndSelect(socket, this.pubPending);
          if (this.closed || this.pubSocket !== socket) {
            finish(false);
            return;
          }
          this.pubReady = true;
          finish(true);
        } catch (err) {
          this.warnFallbackOnce("Redis publisher handshake failed; using in-memory fallback", err);
          this.resetPubSocket();
          finish(false);
        }
      });
    });

    return this.pubConnecting;
  }

  private handlePubData(chunk: Buffer): void {
    this.pubBuffer = Buffer.concat([this.pubBuffer, chunk]);
    while (this.pubBuffer.length > 0) {
      const parsed = parseResp(this.pubBuffer);
      if (!parsed) break;
      this.pubBuffer = this.pubBuffer.subarray(parsed.bytesRead);
      const pending = this.pubPending.shift();
      if (pending) {
        if (parsed.error) {
          pending.reject(parsed.error);
        } else {
          pending.resolve(parsed.value);
        }
      }
    }
  }

  private resetPubSocket(): void {
    this.pubReady = false;
    if (this.pubSocket) {
      try {
        this.pubSocket.removeAllListeners();
        this.pubSocket.destroy();
      } catch {
        // ignore
      }
      this.pubSocket = null;
    }
    this.pubBuffer = Buffer.alloc(0);
    this.rejectPending(this.pubPending, new Error("Redis publisher socket closed"));
  }

  private async ensureSubAndSubscribe(channel: string): Promise<void> {
    const ok = await this.ensureSubConnected();
    if (!ok || !this.subSocket || !this.subReady || this.closed) return;
    if (!this.channelListeners.has(channel) || this.subscribedChannelsOnSocket.has(channel)) return;

    this.subscribedChannelsOnSocket.add(channel);
    try {
      this.subSocket.write(encodeRespCommand(["SUBSCRIBE", channel]));
    } catch {
      this.subscribedChannelsOnSocket.delete(channel);
    }
  }

  private async ensureSubConnected(): Promise<boolean> {
    if (this.closed || !this.url) return false;
    if (this.subReady && this.subSocket) return true;
    if (this.subConnecting) return this.subConnecting;

    const url = this.url;
    const host = url.hostname || "127.0.0.1";
    const port = Number(url.port) || 6379;

    this.subConnecting = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.subConnecting = null;
        resolve(ok);
      };

      let socket: net.Socket | tls.TLSSocket;
      try {
        socket = this.createSocket(host, port);
      } catch (err) {
        this.warnFallbackOnce("Redis subscriber socket creation failed", err);
        finish(false);
        return;
      }

      this.subSocket = socket;
      const connectEvent = this.isTls ? "secureConnect" : "connect";

      socket.on("data", (chunk: Buffer) => {
        this.handleSubData(chunk);
      });

      socket.on("error", (err) => {
        this.warnFallbackOnce("Redis subscriber connection failed; using in-memory fallback", err);
        this.resetSubSocket();
        finish(false);
      });

      socket.on("close", () => {
        this.resetSubSocket();
        finish(false);
      });

      socket.once(connectEvent, async () => {
        if (this.closed || this.subSocket !== socket) {
          this.resetSubSocket();
          finish(false);
          return;
        }
        try {
          await this.authenticateAndSelect(socket, this.subHandshakePending);
          if (this.closed || this.subSocket !== socket) {
            finish(false);
            return;
          }
          this.subReady = true;
          const channelsToSubscribe = [...this.channelListeners.keys()];
          for (const ch of channelsToSubscribe) {
            if (!this.subscribedChannelsOnSocket.has(ch)) {
              this.subscribedChannelsOnSocket.add(ch);
              socket.write(encodeRespCommand(["SUBSCRIBE", ch]));
            }
          }
          finish(true);
        } catch (err) {
          this.warnFallbackOnce("Redis subscriber handshake failed; using in-memory fallback", err);
          this.resetSubSocket();
          finish(false);
        }
      });
    });

    return this.subConnecting;
  }

  private handleSubData(chunk: Buffer): void {
    this.subBuffer = Buffer.concat([this.subBuffer, chunk]);
    while (this.subBuffer.length > 0) {
      const parsed = parseResp(this.subBuffer);
      if (!parsed) break;
      this.subBuffer = this.subBuffer.subarray(parsed.bytesRead);

      if (!this.subReady && this.subHandshakePending.length > 0) {
        const pending = this.subHandshakePending.shift();
        if (pending) {
          if (parsed.error) {
            pending.reject(parsed.error);
          } else {
            pending.resolve(parsed.value);
          }
        }
        continue;
      }

      if (Array.isArray(parsed.value) && parsed.value.length >= 3) {
        const kind = typeof parsed.value[0] === "string" ? parsed.value[0].toLowerCase() : "";
        if (kind === "message") {
          const channel = parsed.value[1];
          const message = parsed.value[2];
          if (typeof channel === "string" && typeof message === "string") {
            this.dispatchChannelMessage(channel, message);
          }
        } else if (kind === "pmessage" && parsed.value.length >= 4) {
          const channel = parsed.value[2];
          const message = parsed.value[3];
          if (typeof channel === "string" && typeof message === "string") {
            this.dispatchChannelMessage(channel, message);
          }
        }
      }
    }
  }

  private dispatchChannelMessage(channel: string, message: string): void {
    const listeners = this.channelListeners.get(channel);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener(message);
      } catch {
        // Isolate listener failures
      }
    }
  }

  private resetSubSocket(): void {
    this.subReady = false;
    this.subscribedChannelsOnSocket.clear();
    if (this.subSocket) {
      try {
        this.subSocket.removeAllListeners();
        this.subSocket.destroy();
      } catch {
        // ignore
      }
      this.subSocket = null;
    }
    this.subBuffer = Buffer.alloc(0);
    this.rejectPending(this.subHandshakePending, new Error("Redis subscriber socket closed"));
  }

  private rejectPending(queue: PendingCommand[], err: Error): void {
    while (queue.length > 0) {
      const item = queue.shift();
      item?.reject(err);
    }
  }
}

interface SubscriptionEntry<T = unknown> {
  handler: (payload: T, envelope: RealtimePubSubEnvelope<T>) => void;
  ignoreSelf: boolean;
}

/**
 * Multi-node real-time pub/sub bus wrapping a pluggable transport (`InMemoryPubSubTransport`
 * for single-node/tests, `RedisPubSubTransport` for multi-replica deployments).
 * Stamps outgoing envelopes with `originNodeId` so replicas can opt into `{ ignoreSelf: true }`.
 */
export class RealtimePubSubBus {
  public readonly originNodeId: string;
  private transport: RealtimePubSubTransport;
  private readonly subscriptions = new Map<string, Set<SubscriptionEntry<unknown>>>();
  private readonly transportUnsubs = new Map<string, () => void>();

  constructor(transport?: RealtimePubSubTransport, originNodeId = crypto.randomUUID()) {
    this.transport = transport ?? new InMemoryPubSubTransport();
    this.originNodeId = originNodeId;
  }

  public async publish<T = unknown>(channel: string, payload: T): Promise<void> {
    const envelope: RealtimePubSubEnvelope<T> = {
      originNodeId: this.originNodeId,
      channel,
      payload,
    };
    await this.transport.publish(channel, JSON.stringify(envelope));
  }

  public subscribe<T = unknown>(
    channel: string,
    handler: (payload: T, envelope: RealtimePubSubEnvelope<T>) => void,
    options?: RealtimePubSubSubscribeOptions,
  ): () => void {
    const entry: SubscriptionEntry<unknown> = {
      handler: handler as (payload: unknown, envelope: RealtimePubSubEnvelope<unknown>) => void,
      ignoreSelf: Boolean(options?.ignoreSelf),
    };

    let entries = this.subscriptions.get(channel);
    if (!entries) {
      entries = new Set();
      this.subscriptions.set(channel, entries);
    }
    entries.add(entry);

    if (!this.transportUnsubs.has(channel)) {
      this.bindTransportChannel(channel);
    }

    return () => {
      const current = this.subscriptions.get(channel);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) {
        this.subscriptions.delete(channel);
        const unsub = this.transportUnsubs.get(channel);
        if (unsub) {
          this.transportUnsubs.delete(channel);
          unsub();
        }
      }
    };
  }

  public setTransport(transport: RealtimePubSubTransport): void {
    for (const unsub of this.transportUnsubs.values()) {
      unsub();
    }
    this.transportUnsubs.clear();
    this.transport = transport;
    for (const channel of this.subscriptions.keys()) {
      this.bindTransportChannel(channel);
    }
  }

  public async close(): Promise<void> {
    for (const unsub of this.transportUnsubs.values()) {
      unsub();
    }
    this.transportUnsubs.clear();
    this.subscriptions.clear();
    await this.transport.close?.();
  }

  private bindTransportChannel(channel: string): void {
    const unsub = this.transport.subscribe(channel, (rawMessage) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawMessage);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const envelope = parsed as Partial<RealtimePubSubEnvelope<unknown>>;
      if (typeof envelope.originNodeId !== "string" || !("payload" in envelope)) return;
      if (typeof envelope.channel === "string" && envelope.channel !== channel) return;

      const fullEnvelope: RealtimePubSubEnvelope<unknown> = {
        originNodeId: envelope.originNodeId,
        channel,
        payload: envelope.payload,
      };

      const entries = this.subscriptions.get(channel);
      if (!entries || entries.size === 0) return;

      for (const entry of [...entries]) {
        if (entry.ignoreSelf && fullEnvelope.originNodeId === this.originNodeId) {
          continue;
        }
        try {
          entry.handler(fullEnvelope.payload, fullEnvelope);
        } catch {
          // Isolate handler errors
        }
      }
    });
    this.transportUnsubs.set(channel, unsub);
  }
}

const configuredRedisUrl = process.env["REDIS_URL"];
const defaultTransport: RealtimePubSubTransport =
  configuredRedisUrl && process.env["NODE_ENV"] !== "test"
    ? new RedisPubSubTransport(configuredRedisUrl)
    : new InMemoryPubSubTransport();

export const realtimePubSubBus = new RealtimePubSubBus(defaultTransport);
