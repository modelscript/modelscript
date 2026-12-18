import { mul2 } from "./math-lib";

function helper(): i32 {
  return 22;
}

ir(ssa) pick(cond: bool, a: i32, b: i32): i32 {
  entry:
    jump done(a) if cond else done(b);
  done(res: i32):
    return res;
}

export ir(ssa) main(): i32 {
  entry:
    let x: i32 = mul2(10); // 20
    let y: i32 = pick(false, 1, helper()); // 22
    return x + y; // 42
}
