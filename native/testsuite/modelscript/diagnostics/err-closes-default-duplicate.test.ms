// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot have multiple @closes("default") methods
class BadTx {
  id: i32;
  @closes("default")
  commit(): void {}
  @closes("default")
  rollback(): void {}
}

export function main(): i32 {
  let tx = new BadTx { id: 1 };
  return tx.id;
}
