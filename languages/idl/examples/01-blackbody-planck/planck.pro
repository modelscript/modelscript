; IDL Planck Blackbody Curve
PRO planck_spectrum, temp, lambda_um, rad
  h = 6.626e-34
  c = 2.998e8
  k = 1.381e-23
  wl = lambda_um * 1.0e-6
  rad = (2.0 * h * c^2) / (wl^5 * (EXP((h * c) / (wl * k * temp)) - 1.0))
END
