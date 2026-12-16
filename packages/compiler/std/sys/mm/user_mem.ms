// SPDX-License-Identifier: AGPL-3.0-or-later
// Safe, architecture-neutral kernel<->user-space memory boundary validation and copying.
import {
  halCopyFromUser,
  halCopyToUser,
  halUserValidate,
} from "../arch/hal";
import {
  KERR_FAULT,
  KERR_INVAL,
  KERR_OK,
  KERR_PERM,
} from "../core/types";

export struct UserSlice {
  halPtr: usize;
  userPtr: usize;
  len: i32;
  writable: bool;

  fn isValid(self: UserSlice): bool {
    return halUserValidate(self.halPtr, self.userPtr, self.len, self.writable);
  }

  fn isEmpty(self: UserSlice): bool {
    return self.userPtr == 0 || self.len <= 0;
  }

  fn copyToKernel(self: UserSlice, kernelDst: usize, bytes: i32): i32 {
    if (bytes < 0 || bytes > self.len) return KERR_INVAL;
    return userCopyFrom(self.halPtr, kernelDst, self.userPtr, bytes);
  }

  fn copyFromKernel(self: UserSlice, kernelSrc: usize, bytes: i32): i32 {
    if (!self.writable) return KERR_PERM;
    if (bytes < 0 || bytes > self.len) return KERR_INVAL;
    return userCopyTo(self.halPtr, self.userPtr, kernelSrc, bytes);
  }
}

export fn userSlice(
  halPtr: usize,
  userPtr: usize,
  len: i32,
  writable: bool
): UserSlice {
  return UserSlice {
    halPtr: halPtr,
    userPtr: userPtr,
    len: len > 0 ? len : 0,
    writable: writable,
  };
}

export function userCopyFrom(
  halPtr: usize,
  kernelDst: usize,
  userSrc: usize,
  len: i32
): i32 {
  if (halPtr == 0 || kernelDst == 0 || len < 0) return KERR_INVAL;
  let checkLen: i32 = len > 0 ? len : 1;
  if (!halUserValidate(halPtr, userSrc, checkLen, false)) return KERR_FAULT;
  if (len == 0) return KERR_OK;
  return halCopyFromUser(halPtr, kernelDst, userSrc, len);
}

export function userCopyTo(
  halPtr: usize,
  userDst: usize,
  kernelSrc: usize,
  len: i32
): i32 {
  if (halPtr == 0 || kernelSrc == 0 || len < 0) return KERR_INVAL;
  let checkLen: i32 = len > 0 ? len : 1;
  if (!halUserValidate(halPtr, userDst, checkLen, true)) return KERR_FAULT;
  if (len == 0) return KERR_OK;
  return halCopyToUser(halPtr, userDst, kernelSrc, len);
}

export function userCopyString(
  halPtr: usize,
  kernelDst: usize,
  userSrc: usize,
  maxLen: i32
): i32 {
  if (halPtr == 0 || kernelDst == 0 || maxLen <= 0) return KERR_INVAL;
  if (userSrc == 0) return KERR_FAULT;

  let i: i32 = 0;
  while (i < maxLen) {
    let curVa: usize = userSrc + (i as usize);
    if (curVa < userSrc || !halUserValidate(halPtr, curVa, 1, false)) {
      store<u8>(kernelDst + (i as usize), 0 as u8);
      return KERR_FAULT;
    }
    let chPtr: usize = kernelDst + (i as usize);
    let rc: i32 = halCopyFromUser(halPtr, chPtr, curVa, 1);
    if (rc != KERR_OK) {
      store<u8>(chPtr, 0 as u8);
      return rc;
    }
    if (load<u8>(chPtr) == (0 as u8)) {
      return i;
    }
    i += 1;
  }

  store<u8>(kernelDst + ((maxLen - 1) as usize), 0 as u8);
  return KERR_INVAL;
}
