; LISP 1.5 Horner Polynomial Evaluation
(SETQ A0 1.5)
(SETQ A1 -2.0)
(SETQ A2 0.75)
(DEFUN EVAL-POLY (X)
  (+ A0 (* X (+ A1 (* X A2)))))
