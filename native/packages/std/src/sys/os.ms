// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable OS metadata and standard directory queries (`@modelscript/std/sys/os`).
import {
  palArchName,
  palCwdEnvVar,
  palDefaultTempDir,
  palHomeEnvVar,
  palNewline,
  palPathSeparator,
  palPlatformName,
} from "@modelscript/std/sys/pal/os";
import { String } from "@modelscript/std/text/string";
import { getEnvironment } from "./env";

export { setEnv, unsetEnv } from "./env";

export struct OsInfo {
  platform: String;
  arch: String;
  pathSeparator: String;
  newline: String;
}

export function osInfo(): OsInfo {
  return OsInfo {
    platform: String.fromCString(palPlatformName() as usize),
    arch: String.fromCString(palArchName() as usize),
    pathSeparator: String.fromCString(palPathSeparator() as usize),
    newline: String.fromCString(palNewline() as usize),
  };
}

// Returns `$TMPDIR` (or platform equivalent) when set and non-empty, otherwise the PAL default.
export function tempDir(): String {
  let val = getEnvironment("TMPDIR");
  if (val != null && val.len > 0) return val;
  let winTmp = getEnvironment("TEMP");
  if (winTmp != null && winTmp.len > 0) return winTmp;
  return String.fromCString(palDefaultTempDir() as usize);
}

// Returns `$HOME` (or `%USERPROFILE%` on Win32) when set and non-empty, otherwise `null`.
export function homeDir(): String? {
  let key = String.fromCString(palHomeEnvVar() as usize);
  let val = getEnvironment(key);
  if (val != null && val.len > 0) return val;
  return null;
}

// Returns `$PWD` (or platform equivalent) when set and non-empty, otherwise `"."`.
export function cwd(): String {
  let key = String.fromCString(palCwdEnvVar() as usize);
  let val = getEnvironment(key);
  if (val != null && val.len > 0) return val;
  return ".";
}
