// SPDX-License-Identifier: AGPL-3.0-or-later

function runVm(ops: i32[]): i32 {
  let acc: i32 = 0;
  let ip: i32 = 0;
  let n: i32 = ops.len as i32;
  while (ip < n) {
    let op: i32 = ops[ip];
    let imm: i32 = ops[ip + 1];
    ip += 2;
    @threaded switch (op) {
      case 0:
        acc = imm;
        break;
      case 1:
        acc = acc + imm;
        break;
      case 2:
        acc = acc * imm;
        break;
      case 3:
        acc = acc - imm;
        break;
      case 4:
        return acc;
      default:
        return -1;
    }
  }
  return acc;
}

export function test_threaded_switch(): i32 {
  // (((10 + 5) * 3) - 3) == 42
  let prog = [
    0, 10,
    1, 5,
    2, 3,
    3, 3,
    4, 0
  ];
  let r: i32 = runVm(prog[0..10]);
  if (r != 42) return 1;
  return 0;
}
