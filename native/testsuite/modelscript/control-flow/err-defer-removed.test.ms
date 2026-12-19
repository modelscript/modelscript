// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: unexpected
function f(): void {
  defer {
    let x = 1;
  }
}
