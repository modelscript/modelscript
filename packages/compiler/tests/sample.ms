struct Point {
  x: i32;
  y: i32;
}

function add(a: i32, b: i32): i32 {
  return a + b;
}

export function main(): i32 {
  let i: i32 = 0;
  let sum: i32 = 0;
  while (i < 10) {
    sum += add(i, 1);
    i += 1;
  }
  return sum;
}
