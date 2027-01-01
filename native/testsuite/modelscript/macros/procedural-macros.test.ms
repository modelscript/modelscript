// SPDX-License-Identifier: AGPL-3.0-or-later
// Track D tests: procedural `macro function` bodies with bounded loops,
// branches, local `let` mutation, and string manipulation.

macro function emitPower(base: i32, exp: i32): i32 {
  let acc = 1;
  let i = 0;
  while (i < exp) {
    acc = acc * base;
    i = i + 1;
  }
  return quote { ${acc}; };
}

macro function chooseOp(kind: i32, x: i32, y: i32): i32 {
  if (kind == 0) {
    return quote { $x + $y; };
  } else if (kind == 1) {
    return quote { $x * $y; };
  }
  return quote { $x - $y; };
}

macro function countCsvParts(s: u8*): i32 {
  let cnt = strSplitCount(s, ",");
  return quote { ${cnt}; };
}

macro function splitPartLen(s: u8*, idx: i32): i32 {
  let part = strSplitAt(s, ",", idx);
  let n = strLen(part);
  return quote { ${n}; };
}

macro function emitArrowPos(s: u8*): i32 {
  let pos = strFind(s, "-");
  return quote { ${pos}; };
}

macro function emitByteAt(s: u8*, idx: i32): i32 {
  let b = strAt(s, idx);
  return quote { ${b}; };
}

macro function buildLinear(dst: i32, coeffs: i32): void {
  // Unroll `dst += 1; dst += 2; ... dst += coeffs;` using for-in range.
  let stmts = stmtList();
  for (k in 1..=coeffs) {
    if (k % 2 == 1) {
      stmts.push(quote { $dst = $dst + ${k * 10}; });
    } else {
      stmts.push(quote { $dst = $dst + ${k}; });
    }
  }
  return quote { $...stmts; };
}

export function test_procedural_macros(): i32 {
  // while loop + local mutation
  if (emitPower(2, 10) != 1024) return 1;
  if (emitPower(3, 4) != 81) return 2;

  // if / else if / else branching
  if (chooseOp(0, 12, 5) != 17) return 3;
  if (chooseOp(1, 12, 5) != 60) return 4;
  if (chooseOp(2, 12, 5) != 7) return 5;

  // compile-time string inspection & splitting inside macro functions
  if (countCsvParts("ij,jk,kl") != 3) return 6;
  if (splitPartLen("ij,jkl,m", 1) != 3) return 7;
  if (emitArrowPos("ij,jk->ik") != 5) return 8;
  // 'j' == 106
  if (emitByteAt("ij,jk->ik", 1) != 106) return 9;

  // for-in range + conditional statement splicing
  let total: i32 = 0;
  // k=1:+10, k=2:+2, k=3:+30, k=4:+4 => 46
  buildLinear(total, 4);
  if (total != 46) return 10;

  return 0;
}
