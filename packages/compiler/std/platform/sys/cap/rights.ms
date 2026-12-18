// SPDX-License-Identifier: AGPL-3.0-or-later
// Capability Rights Bitmasks, Monotonic Attenuation, and W^X-Safe MMU Flag Mapping.

import {
  MM_EXEC,
  MM_NONE,
  MM_READ,
  MM_USER,
  MM_WRITE,
  mmFlagsValidWx,
} from "../core/types";

export const CAP_NONE: i32 = 0;
export const CAP_READ: i32 = 1;
export const CAP_WRITE: i32 = 2;
export const CAP_EXEC: i32 = 4;
export const CAP_SEND: i32 = 8;
export const CAP_RECV: i32 = 16;
export const CAP_MAP: i32 = 32;
export const CAP_GRANT: i32 = 64;
export const CAP_DERIVE: i32 = 128;
export const CAP_REVOKE: i32 = 256;
export const CAP_IRQ_ACK: i32 = 512;
export const CAP_WAIT: i32 = 1024;
export const CAP_ALL: i32 = 0x7FF;

// Returns true iff `held` (masked to valid CAP_ALL bits) contains every bit in `required`.
export function rightsContains(held: i32, required: i32): bool {
  let h: i32 = held & CAP_ALL;
  return (h & required) == required;
}

// Monotonically attenuates capability rights: result is always a subset of both `held` and `mask`,
// and strictly within `CAP_ALL`. Never amplifies rights.
export function rightsAttenuate(held: i32, mask: i32): i32 {
  return (held & mask) & CAP_ALL;
}

// Maps capability data/code rights (`CAP_READ | CAP_WRITE | CAP_EXEC`) to `MM_*` flags,
// enforcing Write XOR Execute (W^X): fails closed (`MM_NONE`) if both write and exec are set.
export function rightsToMmFlags(rights: i32, userMode: bool): i32 {
  let r: i32 = rights & CAP_ALL;
  if ((r & (CAP_WRITE | CAP_EXEC)) == (CAP_WRITE | CAP_EXEC)) {
    return MM_NONE;
  }
  let flags: i32 = MM_NONE;
  if ((r & CAP_READ) != 0) flags = flags | MM_READ;
  if ((r & CAP_WRITE) != 0) flags = flags | MM_WRITE;
  if ((r & CAP_EXEC) != 0) flags = flags | MM_EXEC;
  if (flags == MM_NONE) return MM_NONE;
  if (userMode) flags = flags | MM_USER;
  if (!mmFlagsValidWx(flags)) return MM_NONE;
  return flags;
}
