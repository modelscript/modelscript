// SPDX-License-Identifier: AGPL-3.0-or-later

import { EventEmitter } from "node:events";
import { type RealtimePubSubBus, realtimePubSubBus } from "./realtime-pubsub.js";

export const SYSML2_EVENTS_CHANNEL = "sysml2:events";

export interface SysML2EventEnvelope {
  type: "commit.created" | "branch.created" | "branch.updated" | "merge.completed" | "element.modified";
  projectId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export class SysML2EventBus extends EventEmitter {
  private readonly pubSubBus: RealtimePubSubBus;
  private readonly unsubscribePubSub: () => void;

  constructor(pubSubBus: RealtimePubSubBus = realtimePubSubBus) {
    super();
    this.pubSubBus = pubSubBus;
    this.unsubscribePubSub = this.pubSubBus.subscribe<SysML2EventEnvelope>(
      SYSML2_EVENTS_CHANNEL,
      (remoteEvent) => {
        if (remoteEvent && typeof remoteEvent.projectId === "string") {
          this.emitLocally(remoteEvent);
        }
      },
      { ignoreSelf: true },
    );
  }

  private emitLocally(event: SysML2EventEnvelope): void {
    this.emit("event", event);
    this.emit(`project:${event.projectId}`, event);
  }

  public emitEvent(event: SysML2EventEnvelope): void {
    this.emitLocally(event);
    void this.pubSubBus.publish(SYSML2_EVENTS_CHANNEL, event).catch(() => {
      // Best-effort cross-node fan-out
    });
  }

  public onProjectEvent(projectId: string, listener: (event: SysML2EventEnvelope) => void): () => void {
    const channel = `project:${projectId}`;
    this.on(channel, listener);
    return () => {
      this.off(channel, listener);
    };
  }

  public dispose(): void {
    this.unsubscribePubSub();
  }
}

export const sysml2EventBus = new SysML2EventBus();
