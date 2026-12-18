// phase: 0
export function main(): i32 {
  let cc: i32 = 0;
  let op: i32 = 2;
  switch (op) {
    case 1: cc = 10; break;
    case 2: cc = 20; break;
    default: cc = 30; break;
  }
  return cc - 20;
}
