// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_reactive_signals(): i32 {
  signal count = 1;
  derived doubled = count * 2;
  derived plusTen = doubled + 10;
  let runs = 0;
  let last = 0;
  effect {
    runs += 1;
    last = plusTen;
  }

  // Initial state: effect ran once, deriveds computed
  if (doubled != 2) return 1;
  if (plusTen != 12) return 2;
  if (runs != 1) return 3;
  if (last != 12) return 4;

  // Direct signal mutation propagates through transitive derived chain and triggers effect
  count = 5;
  if (doubled != 10) return 5;
  if (plusTen != 20) return 6;
  if (runs != 2) return 7;
  if (last != 20) return 8;

  // Mutation inside a loop triggers transitive deriveds & effect on every update
  for (let i = 0; i < 3; i += 1) {
    count += 3;
  }
  // count: 5 -> 8 -> 11 -> 14; doubled: 28; plusTen: 38; runs: 2 + 3 = 5
  if (count != 14) return 9;
  if (doubled != 28) return 10;
  if (plusTen != 38) return 11;
  if (runs != 5) return 12;
  if (last != 38) return 13;

  // Unrelated signal mutation must NOT trigger count's effect
  signal other = 99;
  other = 100;
  if (other != 100) return 14;
  if (runs != 5) return 15;
  if (last != 38) return 16;

  // Contextual keywords must NOT steal user identifiers
  let signal = 1;
  let derived = 2;
  let effect = 3;
  signal = 10;
  if (signal + derived + effect != 15) return 17;

  return 0;
}
