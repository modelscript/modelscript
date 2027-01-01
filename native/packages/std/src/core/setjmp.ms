// SPDX-License-Identifier: AGPL-3.0-or-later
// C-compatible non-local jump buffer for `setjmp` / `longjmp`.

@repr(C)
export struct JmpBuf {
  regs: u64[32];
}
