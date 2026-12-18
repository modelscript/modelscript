// phase: 5
// expect-error: match
enum Color { Red }
export fn main(): i32 {
  let c: Color = Color.Red;
  match (c) { Red => { return 0; }, _ => { return 1; } }
  return 1;
}
