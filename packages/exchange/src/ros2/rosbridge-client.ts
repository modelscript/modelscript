// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  ActionResultMsg,
  Ros2GraphSnapshot,
  Ros2TopicInfo,
  RosbridgeMessage,
  RosbridgeTransport,
  RosbridgeTransportFactory,
  ServiceResponseMsg,
} from "./types.js";

export interface RosbridgeClientOptions {
  readonly transportFactory?: RosbridgeTransportFactory | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}

interface PendingRpc<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;

function createDefaultWebSocketTransport(url: string): RosbridgeTransport {
  const GlobalWs = (globalThis as { WebSocket?: typeof WebSocket | undefined }).WebSocket;
  if (!GlobalWs) {
    throw new Error("Global WebSocket is unavailable in this runtime; provide a custom transportFactory.");
  }
  const ws = new GlobalWs(url);
  return {
    get readyState(): number {
      return ws.readyState;
    },
    send(data: string): void {
      ws.send(data);
    },
    close(): void {
      ws.close();
    },
    onMessage(cb: (data: string) => void): void {
      ws.addEventListener("message", (evt: MessageEvent) => {
        cb(typeof evt.data === "string" ? evt.data : String(evt.data));
      });
    },
    onOpen(cb: () => void): void {
      ws.addEventListener("open", () => cb());
    },
    onClose(cb: (code?: number, reason?: string) => void): void {
      ws.addEventListener("close", (evt: CloseEvent) => cb(evt.code, evt.reason));
    },
    onError(cb: (err: unknown) => void): void {
      ws.addEventListener("error", (evt: Event) => cb(evt));
    },
  };
}

/**
 * Pure-TS ROS 2 rosbridge v2 WebSocket client supporting topic pub/sub,
 * bounded echo, service calls, action goals, and `/rosapi` graph introspection.
 */
export class RosbridgeClient {
  private readonly transportFactory: RosbridgeTransportFactory;
  private readonly defaultTimeoutMs: number;
  private transport: RosbridgeTransport | null = null;
  private url: string | null = null;
  private nextId = 1;
  private readonly advertisedTypes = new Map<string, string>();
  private readonly topicCallbacks = new Map<string, Set<(msg: Record<string, unknown>) => void>>();
  private readonly pendingServices = new Map<string, PendingRpc<ServiceResponseMsg>>();
  private readonly pendingActions = new Map<string, PendingRpc<ActionResultMsg>>();

  constructor(options: RosbridgeClientOptions = {}) {
    this.transportFactory = options.transportFactory ?? createDefaultWebSocketTransport;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5000;
  }

  public isConnected(): boolean {
    return this.transport !== null && this.transport.readyState === WS_OPEN;
  }

  public getUrl(): string | null {
    return this.url;
  }

  public async connect(url: string, timeoutMs = this.defaultTimeoutMs): Promise<void> {
    if (this.transport) {
      this.disconnect();
    }
    const transport = this.transportFactory(url);
    this.transport = transport;
    this.url = url;

    transport.onMessage((raw) => this.handleIncomingMessage(raw));
    transport.onClose(() => {
      if (this.transport === transport) {
        this.rejectAllPending(new Error("rosbridge connection closed"));
        this.transport = null;
      }
    });

    if (transport.readyState === WS_OPEN) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.disconnect();
        reject(new Error(`Timed out connecting to rosbridge at ${url} after ${timeoutMs}ms`));
      }, timeoutMs);

      transport.onOpen(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });

      transport.onError((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.disconnect();
        reject(new Error(`Failed to connect to rosbridge at ${url}: ${String(err)}`));
      });
    });
  }

  public disconnect(): void {
    this.rejectAllPending(new Error("rosbridge client disconnected"));
    this.advertisedTypes.clear();
    this.topicCallbacks.clear();
    if (this.transport) {
      try {
        this.transport.close();
      } catch {
        // Ignore close errors during teardown
      }
      this.transport = null;
    }
    this.url = null;
  }

  public advertise(topic: string, type: string): void {
    this.ensureConnected();
    if (this.advertisedTypes.get(topic) === type) return;
    this.advertisedTypes.set(topic, type);
    this.sendRaw({ op: "advertise", topic, type });
  }

  public unadvertise(topic: string): void {
    if (!this.isConnected()) return;
    this.advertisedTypes.delete(topic);
    this.sendRaw({ op: "unadvertise", topic });
  }

  public publish(topic: string, msg: Record<string, unknown>, type?: string): void {
    this.ensureConnected();
    if (type && this.advertisedTypes.get(topic) !== type) {
      this.advertise(topic, type);
    }
    this.sendRaw({ op: "publish", topic, msg });
  }

  public subscribe(
    topic: string,
    cb: (msg: Record<string, unknown>) => void,
    opts?: { type?: string | undefined; throttleRate?: number | undefined; queueLength?: number | undefined },
  ): () => void {
    this.ensureConnected();
    let listeners = this.topicCallbacks.get(topic);
    const isFirst = !listeners || listeners.size === 0;
    if (!listeners) {
      listeners = new Set();
      this.topicCallbacks.set(topic, listeners);
    }
    listeners.add(cb);

    if (isFirst) {
      this.sendRaw({
        op: "subscribe",
        topic,
        type: opts?.type,
        throttle_rate: opts?.throttleRate,
        queue_length: opts?.queueLength,
      });
    }

    return () => {
      const set = this.topicCallbacks.get(topic);
      if (!set) return;
      set.delete(cb);
      if (set.size === 0) {
        this.topicCallbacks.delete(topic);
        if (this.isConnected()) {
          this.sendRaw({ op: "unsubscribe", topic });
        }
      }
    };
  }

  public async echo(
    topic: string,
    opts: { count?: number | undefined; timeoutMs?: number | undefined; type?: string | undefined } = {},
  ): Promise<Record<string, unknown>[]> {
    this.ensureConnected();
    const targetCount = Math.max(1, Math.min(100, opts.count ?? 5));
    const timeoutMs = opts.timeoutMs ?? 3000;

    return new Promise<Record<string, unknown>[]>((resolve) => {
      const captured: Record<string, unknown>[] = [];
      let unsub: (() => void) | null = null;
      let done = false;

      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (unsub) unsub();
        resolve(captured);
      };

      const timer = setTimeout(finish, timeoutMs);
      unsub = this.subscribe(
        topic,
        (msg) => {
          captured.push(msg);
          if (captured.length >= targetCount) {
            finish();
          }
        },
        { type: opts.type },
      );
    });
  }

  public async callService(
    service: string,
    args?: Record<string, unknown> | unknown[],
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<ServiceResponseMsg> {
    this.ensureConnected();
    const id = `svc_${this.nextId++}`;
    return new Promise<ServiceResponseMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingServices.delete(id);
        reject(new Error(`Service call '${service}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingServices.set(id, { resolve, reject, timer });
      this.sendRaw({ op: "call_service", id, service, args });
    });
  }

  public async sendActionGoal(
    action: string,
    actionType: string,
    args?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<ActionResultMsg> {
    this.ensureConnected();
    const id = `act_${this.nextId++}`;
    return new Promise<ActionResultMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingActions.delete(id);
        reject(new Error(`Action goal '${action}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingActions.set(id, { resolve, reject, timer });
      this.sendRaw({
        op: "send_action_goal",
        id,
        action,
        action_type: actionType,
        args,
        feedback: false,
      });
    });
  }

  public cancelActionGoal(action: string, goalId: string): void {
    this.ensureConnected();
    this.sendRaw({ op: "cancel_action_goal", action, id: goalId });
  }

  public async introspect(timeoutMs = this.defaultTimeoutMs): Promise<Ros2GraphSnapshot> {
    this.ensureConnected();
    const [topicsRes, nodesRes, servicesRes] = await Promise.allSettled([
      this.callService("/rosapi/topics", {}, timeoutMs),
      this.callService("/rosapi/nodes", {}, timeoutMs),
      this.callService("/rosapi/services", {}, timeoutMs),
    ]);

    const topics: Ros2TopicInfo[] = [];
    if (topicsRes.status === "fulfilled") {
      const vals = topicsRes.value.values ?? {};
      const topicNames = Array.isArray(vals["topics"]) ? (vals["topics"] as unknown[]).map(String) : [];
      const topicTypes = Array.isArray(vals["types"]) ? (vals["types"] as unknown[]).map(String) : [];
      for (let i = 0; i < topicNames.length; i++) {
        topics.push({
          topic: topicNames[i]!,
          type: topicTypes[i] ?? "unknown",
        });
      }
    }

    const nodes =
      nodesRes.status === "fulfilled" && Array.isArray(nodesRes.value.values?.["nodes"])
        ? (nodesRes.value.values!["nodes"] as unknown[]).map(String)
        : [];

    const services =
      servicesRes.status === "fulfilled" && Array.isArray(servicesRes.value.values?.["services"])
        ? (servicesRes.value.values!["services"] as unknown[]).map(String)
        : [];

    // Action servers in ROS 2 expose `/_action/send_goal` services
    const actions = Array.from(
      new Set(
        services.filter((s) => s.endsWith("/_action/send_goal")).map((s) => s.slice(0, -"/_action/send_goal".length)),
      ),
    );

    return { topics, nodes, services, actions };
  }

  private ensureConnected(): void {
    if (!this.isConnected()) {
      throw new Error("RosbridgeClient is not connected.");
    }
  }

  private sendRaw(msg: RosbridgeMessage): void {
    this.ensureConnected();
    this.transport!.send(JSON.stringify(msg));
  }

  private handleIncomingMessage(raw: string): void {
    let msg: RosbridgeMessage;
    try {
      msg = JSON.parse(raw) as RosbridgeMessage;
    } catch {
      return;
    }

    if (msg.op === "publish" && typeof msg["topic"] === "string") {
      const listeners = this.topicCallbacks.get(msg["topic"]);
      if (listeners && msg["msg"] && typeof msg["msg"] === "object") {
        const payload = msg["msg"] as Record<string, unknown>;
        for (const cb of listeners) {
          cb(payload);
        }
      }
      return;
    }

    if (msg.op === "service_response" && typeof msg.id === "string") {
      const pending = this.pendingServices.get(msg.id);
      if (pending) {
        this.pendingServices.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg as ServiceResponseMsg);
      }
      return;
    }

    if (msg.op === "action_result" && typeof msg.id === "string") {
      const pending = this.pendingActions.get(msg.id);
      if (pending) {
        this.pendingActions.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg as ActionResultMsg);
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, p] of this.pendingServices.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingServices.delete(id);
    }
    for (const [id, p] of this.pendingActions.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingActions.delete(id);
    }
  }
}
