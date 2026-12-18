// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests public, private, and protected member visibility on classes and structs.
class BankAccount {
  private balance: i32;
  protected tag: i32;
  public id: i32;

  constructor(id: i32, initial: i32) {
    this.id = id;
    this.balance = initial;
    this.tag = 7;
  }

  private static fee(): i32 {
    return 2;
  }

  private addInternal(delta: i32): void {
    this.balance += delta;
  }

  public deposit(amount: i32): void {
    this.addInternal(amount - BankAccount.fee());
  }

  public getBalance(): i32 {
    return this.balance + this.tag - this.tag;
  }
}

export function test_visibility_ok(): i32 {
  let acc = new BankAccount(1, 100);
  if (acc.id != 1) return 1;
  acc.deposit(50);
  if (acc.getBalance() != 148) return 2;
  return 0;
}
