// phase: 1
enum Color { Red, Green }
export function main(): i32 {
  let c: Color = Color.Green;
  let r: i32 = switch (c) {
    Red => 1,
    Green => 2,
  };
  return r - 2;
}
