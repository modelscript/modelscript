// phase: 0
enum Color { Red, Green }
export fn main(): i32 {
  let c: Color = Color.Green;
  let r: i32 = 0;
  match (c) {
    Red => { r = 1; },
    Green => { r = 2; },
    _ => { r = 3; }
  }
  return r - 2;
}
