⍝ APL Vector Statistics
X ← 2.5 4.0 3.5 6.0 4.0
N ← ⍴X
MEAN ← (+/X) ÷ N
VAR ← (+/(X - MEAN) ⋆ 2) ÷ N
STD ← VAR ⋆ 0.5
⎕ ← MEAN
