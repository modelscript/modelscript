// SPDX-License-Identifier: AGPL-3.0-or-later
// Win32 PAL capability: OS metadata and standard environment conventions.

export function palPlatformName(): u8* {
  return "win32" as u8*;
}

export function palArchName(): u8* {
  return "x86_64" as u8*;
}

export function palPathSeparator(): u8* {
  return "\\" as u8*;
}

export function palNewline(): u8* {
  return "\r\n" as u8*;
}

export function palDefaultTempDir(): u8* {
  return "C:\\Windows\\Temp" as u8*;
}

export function palHomeEnvVar(): u8* {
  return "USERPROFILE" as u8*;
}

export function palCwdEnvVar(): u8* {
  return "CD" as u8*;
}
