// phase: 0
@inline
function one(): i32 { return 1; }
@ui(widget="slider", min=0.0)
function two(): i32 { return 2; }
export function main(): i32 { return one() + one() - two(); }
