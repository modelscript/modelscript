// phase: 0
export fn main(): i32 {
  let a: i32 = 3;
  let b: i32 = a > 2 ? 10 : 20;
  let c: i32 = (a < 2 ? 1 : 2) + b;
  return c - 12;
}
