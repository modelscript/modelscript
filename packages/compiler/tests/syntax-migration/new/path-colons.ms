// phase: 1
enum Color { Red, Green }
export function main(): i32 {
  let c: Color = Color::Green;
  return 0 if c == Color::Green else 1;
}
