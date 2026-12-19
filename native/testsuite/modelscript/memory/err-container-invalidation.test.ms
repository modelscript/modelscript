// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: used after backing container
class SimpleBuf {
  len: i32;
  constructor() { this.len = 0; }
  asView(): i32 { return this.len; }
  push(v: i32): void { this.len += 1; }
}

export function main(): i32 {
  let buf = new SimpleBuf();
  let v = buf.asView();
  buf.push(42);
  return v;
}
