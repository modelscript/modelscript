; Csound Unit-Generator Orchestra
sr = 44100
kr = 4410
ksmps = 10
nchnls = 1

instr 1
  iamp = p4
  icps = p5
  aenv linen iamp, 0.05, p3, 0.1
  asig oscil aenv, icps, 1
  out asig
endin
