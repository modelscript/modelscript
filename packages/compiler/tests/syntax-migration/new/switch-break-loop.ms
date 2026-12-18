// phase: 5
// `break` inside switch exits the enclosing loop.
export function main(): i32 {
  let n: i32 = 0;
  for (let i: i32 = 0; i < 10; i++) {
    switch (i) {
      case 3: break;
      default: n += 1;
    }
  }
  return n - 3;
}
