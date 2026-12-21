// SPDX-License-Identifier: AGPL-3.0-or-later
// Log severity levels (`@modelscript/std/log/level`).
import { String } from "@modelscript/std/text/string";

export enum LogLevel {
  Trace = 0,
  Debug = 1,
  Info = 2,
  Warn = 3,
  Error = 4,
}

export function logLevelName(level: LogLevel): String {
  switch (level) {
    case LogLevel.Trace: return "TRACE";
    case LogLevel.Debug: return "DEBUG";
    case LogLevel.Info: return "INFO";
    case LogLevel.Warn: return "WARN";
    case LogLevel.Error: return "ERROR";
    default: return "INFO";
  }
}
