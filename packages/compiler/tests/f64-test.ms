struct Vec2 {
  x: f64;
  y: f64;
}

function dot(a: Vec2, b: Vec2): f64 {
  return a.x * b.x + a.y * b.y;
}

function integrateStep(x: f64, v: f64, dt: f64): f64 {
  return x + v * dt;
}

export function main(): i32 {
  let a: f64 = 1.5e2; // 150.0
  let b: f64 = 2.5;
  let c: f64 = a / b; // 60.0
  let d: f64 = integrateStep(10.0, 20.0, 0.5); // 20.0
  let sum: f64 = c + d; // 80.0
  let res: i32 = sum as i32;
  if (res == 80 && sum > 79.9 && sum < 80.1) {
    return 0;
  }
  return 1;
}
