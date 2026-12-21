// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable OS metadata and standard directory queries (`@modelscript/std/sys/os`).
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
    platform: "wasi",
    arch: "wasm32",
    pathSeparator: "/",
    newline: "\n",
  };
}

// Returns `$TMPDIR` when set and non-empty, otherwise `"/tmp"`.
export function tempDir(): String {
  let val = getEnvironment("TMPDIR");
  if (val != null && val.len > 0) return val;
  return "/tmp";
}

// Returns `$HOME` when set and non-empty, otherwise `null`.
export function homeDir(): String? {
  let val = getEnvironment("HOME");
  if (val != null && val.len > 0) return val;
  return null;
}

// Returns `$PWD` when set and non-empty, otherwise `"."`.
export function cwd(): String {
  let val = getEnvironment("PWD");
  if (val != null && val.len > 0) return val;
  return ".";
}
