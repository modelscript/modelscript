// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies inline parameter `where` refinements and zero-keyword pure-void lemma propagation.

function safeDiv(a: i32, b: i32 where b > 0): i32 {
  ensure result * b <= a;
  return a / b;
}

function addWithDefault(x: i32 where x >= 0, y: i32 where y >= 0 = 5): i32 {
  ensure result >= 0;
  return x + y;
}

// Zero-keyword pure-void lemma: its `ensure` is statically verified at exit
// and injected into callers' verification environment on call.
function proveNonNeg(x: i32 where x >= 10): void {
  ensure x >= 0;
}

function useLemma(a: i32 where a >= 10): i32 {
  proveNonNeg(a);
  require a >= 0;
  return a;
}

export function test_param_where_and_lemma(): i32 {
  if (safeDiv(20, 4) != 5) return 1;
  if (addWithDefault(3) != 8) return 2;
  if (addWithDefault(3, 4) != 7) return 3;
  if (useLemma(15) != 15) return 4;
  return 0;
}
