// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser WASM32 PAL capability: OS metadata and standard environment conventions.

export function palPlatformName(): u8* {
  return "browser" as u8*;
}

export function palArchName(): u8* {
  return "wasm32" as u8*;
}

export function palPathSeparator(): u8* {
  return "/" as u8*;
}

export function palNewline(): u8* {
  return "\n" as u8*;
}

export function palDefaultTempDir(): u8* {
  return "/tmp" as u8*;
}

export function palHomeEnvVar(): u8* {
  return "HOME" as u8*;
}

export function palCwdEnvVar(): u8* {
  return "PWD" as u8*;
}
