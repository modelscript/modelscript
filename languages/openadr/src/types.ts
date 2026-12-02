// SPDX-License-Identifier: AGPL-3.0-or-later

export interface SourceSpan {
  line: number;
  col: number;
  endLine: number;
  endCol: number;
}

export type OadrEventStatus = "near" | "active" | "completed" | "cancelled";

export type OadrSignalType = "level" | "price" | "setpoint" | "delta" | "multiplier";

export interface OadrInterval {
  start: string;
  durationSeconds: number;
  payload: number;
  line: number;
  span?: SourceSpan | undefined;
  fieldSpans?: Record<string, SourceSpan> | undefined;
}

export interface OadrEvent {
  id: string;
  programId?: string | undefined;
  status: OadrEventStatus;
  signalType: OadrSignalType;
  targetVenId?: string | undefined;
  intervals: OadrInterval[];
  line: number;
  span?: SourceSpan | undefined;
  fieldSpans?: Record<string, SourceSpan> | undefined;
}

export interface OadrProgram {
  id: string;
  name?: string | undefined;
  events: OadrEvent[];
  line: number;
  span?: SourceSpan | undefined;
}

export interface OpenAdrDeck {
  programs: OadrProgram[];
  events: OadrEvent[];
}

export interface CurtailmentSchedulePoint {
  timeSeconds: number;
  activeLimitKW: number;
  signalType: OadrSignalType;
}
