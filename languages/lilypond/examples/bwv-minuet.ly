\version "2.24.0"

\header {
  title = "Chorale Fragment"
  composer = "J. S. Bach"
  tagline = ##f
}

\score {
  \new Staff {
    \clef treble
    \key g \major
    \time 4/4
    \relative c' {
      d4 g8 a b4 c |
      d2 g,4 r |
      <b d g>2 fis''8. e16 d4 |
    }
  }
  \layout { }
}
