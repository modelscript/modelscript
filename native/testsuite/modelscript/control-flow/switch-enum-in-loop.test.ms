// SPDX-License-Identifier: AGPL-3.0-or-later
enum Op {
  Add = 1,
  Skip = 2,
  Double = 3,
}

function exhaustiveReturn(op: Op): i32 {
  switch (op) {
    case Op.Add: return 10;
    case Op.Skip: return 20;
    default: return 30;
  }
}

export function test_switch_enum_break_in_loop(): i32 {
  let ops = [Op.Add, Op.Skip, Op.Double, Op.Add];
  let acc = 0;
  let afterCount = 0;
  let i = 0;
  while (i < 4) {
    let op = ops[i];
    i += 1;
    switch (op) {
      case Op.Add:
        acc += 5;
        break;
      case Op.Skip:
        acc += 100;
        continue;
      case Op.Double:
        acc = acc * 2;
        break;
      default:
        acc += 1;
        break;
    }
    afterCount += 1;
  }
  // Step 0 (Add): acc=5, after=1
  // Step 1 (Skip): acc=105, continue (after stays 1)
  // Step 2 (Double): acc=210, after=2
  // Step 3 (Add): acc=215, after=3
  if (acc != 215) return 1;
  if (afterCount != 3) return 2;
  return 0;
}

export function test_switch_enum_exhaustive_return(): i32 {
  if (exhaustiveReturn(Op.Add) != 10) return 1;
  if (exhaustiveReturn(Op.Skip) != 20) return 2;
  if (exhaustiveReturn(Op.Double) != 30) return 3;
  return 0;
}
