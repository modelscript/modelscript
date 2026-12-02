// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core TypeScript data structures for MCAP / ROS 2 bag recordings (.mcap).
 */

import type { OpenScenarioDocument } from "@modelscript/openscenario";

export interface McapHeader {
  profile: string;
  library: string;
}

export interface McapSchema {
  id: number;
  name: string;
  encoding: string;
  data: Uint8Array;
}

export interface McapChannel {
  id: number;
  schemaId: number;
  topic: string;
  messageEncoding: string;
  metadata: Record<string, string>;
}

export interface McapMessage {
  channelId: number;
  sequence: number;
  logTime: bigint;
  publishTime: bigint;
  data: Uint8Array;
}

export interface McapChunk {
  messageStartTime: bigint;
  messageEndTime: bigint;
  compression: string;
  uncompressedSize: bigint;
  uncompressedCrc?: number | undefined;
}

export interface McapStatistics {
  messageCount: bigint;
  schemaCount: number;
  channelCount: number;
  attachmentCount: number;
  metadataCount: number;
  chunkCount: number;
  messageStartTime: bigint;
  messageEndTime: bigint;
  channelMessageCounts: Record<number, bigint>;
}

export interface McapParseError {
  code: string;
  message: string;
  offset?: number | undefined;
}

export interface McapDecodedPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  vx: number;
  vy: number;
  speed: number;
}

export interface McapDocument {
  header: McapHeader;
  schemas: Map<number, McapSchema>;
  channels: Map<number, McapChannel>;
  messages: McapMessage[];
  chunks: McapChunk[];
  statistics?: McapStatistics | undefined;
  parseErrors: McapParseError[];
}

export interface McapSchemaInput {
  id: number;
  name: string;
  encoding?: string | undefined;
  data?: Uint8Array | string | undefined;
}

export interface McapChannelInput {
  id: number;
  schemaId: number;
  topic: string;
  messageEncoding?: string | undefined;
  metadata?: Record<string, string> | undefined;
}

export interface McapMessageInput {
  channelId: number;
  sequence?: number | undefined;
  logTime: bigint | number;
  publishTime?: bigint | number | undefined;
  data: Uint8Array;
}

export interface McapWriteSpec {
  header?: Partial<McapHeader> | undefined;
  schemas?: readonly McapSchemaInput[] | undefined;
  channels?: readonly McapChannelInput[] | undefined;
  messages?: readonly McapMessageInput[] | undefined;
}

export interface McapWriteOptions {
  /** Write messages inside Chunk (`0x06`) records (default: false). */
  chunked?: boolean | undefined;
  /** Chunk compression algorithm when `chunked: true` (`""` or `"zlib"`, default: `""`). */
  compression?: "" | "zlib" | undefined;
  /** Maximum messages per Chunk when `chunked: true` (default: all in one chunk). */
  maxChunkMessages?: number | undefined;
}

export type McapTopicMap =
  | Record<string, string>
  | readonly string[]
  | {
      topics?: Record<string, string> | readonly string[] | undefined;
      relativeTime?: boolean | undefined;
    };

export interface McapScenarioExtractionOptions {
  startTimeSec?: number | undefined;
  endTimeSec?: number | undefined;
  egoTopic?: string | undefined;
  egoName?: string | undefined;
  actorTopics?: Record<string, string> | undefined;
  scenarioDescription?: string | undefined;
  author?: string | undefined;
}

export interface McapExtractedScenario {
  xosc: string;
  document: OpenScenarioDocument;
  egoName: string;
  actorNames: string[];
  startTimeSec: number;
  endTimeSec: number;
}
