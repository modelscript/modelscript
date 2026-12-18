// phase: 2
export function main(): i32 {
  let a: i32 = 3;
  let v: i32 = do { let t: i32 = a * 2; t + 1 } if a > 2 else do { 0 };
  return v - 7;
}
