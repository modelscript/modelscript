// phase: 1
export function main(): i32 {
  let cc: i32 = 0;
  let op: i32 = 2;
  switch (op) {
    case 1: cc = 10;
    case 2 | 3: cc = 20;
    default: cc = 30;
  }
  return cc - 20;
}
