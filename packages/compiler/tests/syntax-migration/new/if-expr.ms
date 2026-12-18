// phase: 1
export function main(): i32 {
  let a: i32 = 3;
  let b: i32 = 10 if a > 2 else 20;
  let c: i32 = (1 if a < 2 else 2) + b;
  let d: i32 = 0 if a == 0 else 7 if a == 3 else 9;
  return c - 12 + d - 7;
}
