// phase: 1
struct Box<T> { v: T; }
export function main(): i32 {
  let b: Box<Box<i32>> = Box<Box<i32>> { v: Box<i32> { v: 4 } };
  return b.v.v - 4 + (8 >> 3) - 1;
}
