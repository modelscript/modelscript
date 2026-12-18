struct Box {
  val: i32;
}

export function main(): i32 {
  let sum: i32 = 0;
  for (let i: i32 = 0; i < 10; i += 1) {
    if (i == 3) continue;
    if (i == 8) break;
    sum += i;
  }
  // 0+1+2+4+5+6+7 = 25
  let raw: usize = Box { val: 17 } as usize;
  let b: Box = raw as Box;
  return sum + b.val; // 25 + 17 = 42
}
