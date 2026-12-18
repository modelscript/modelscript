// phase: 1
function clamp(v: i32, lo: i32, hi: i32): i32 { return lo if v < lo else hi if v > hi else v; }
export function main(): i32 { return clamp(v: 50, lo: 0, hi: 10) - 10; }
