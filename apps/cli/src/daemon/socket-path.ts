// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function getSocketPath(): string {
  const rawUid =
    typeof process.getuid === "function" ? process.getuid() : process.env["USERNAME"] || process.env["USER"] || "user";
  const uid = String(rawUid).replace(/[^a-zA-Z0-9._-]/g, "_");
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\modelscript-${uid}`;
  }
  const runtimeDir = process.env["XDG_RUNTIME_DIR"]?.trim();
  const socketDir = runtimeDir
    ? path.join(runtimeDir, "modelscript")
    : path.join(os.homedir(), ".cache", "modelscript");
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(socketDir, 0o700);
  } catch {
    // ignore chmod failures on restricted filesystems
  }
  return path.join(socketDir, `modelscript-${uid}.sock`);
}
