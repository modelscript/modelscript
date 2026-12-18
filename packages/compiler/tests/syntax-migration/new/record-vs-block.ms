// phase: 1
// `{` after `if (c)` is a block; records need a type name or parentheses.
struct P { x: i32; }
export function main(): i32 {
  let p: P = P { x: 1 } if true else P { x: 2 };
  return p.x - 1;
}
