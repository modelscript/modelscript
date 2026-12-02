/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <fenv.h> — ISO C11 Floating-Point Environment.
 */
#ifndef _MODELSCRIPT_FENV_H
#define _MODELSCRIPT_FENV_H

typedef unsigned int fexcept_t;

typedef struct fenv_t {
  unsigned int _cw;
  unsigned int _sw;
} fenv_t;

#define FE_INVALID 0x01
#define FE_DIVBYZERO 0x04
#define FE_OVERFLOW 0x08
#define FE_UNDERFLOW 0x10
#define FE_INEXACT 0x20
#define FE_ALL_EXCEPT 0x3D

#define FE_TONEAREST 0x0000
#define FE_DOWNWARD 0x0400
#define FE_UPWARD 0x0800
#define FE_TOWARDZERO 0x0C00

int feclearexcept(int excepts);
int fegetexceptflag(fexcept_t *flagp, int excepts);
int feraiseexcept(int excepts);
int fesetexceptflag(const fexcept_t *flagp, int excepts);
int fetestexcept(int excepts);

int fegetround(void);
int fesetround(int round);

int fegetenv(fenv_t *envp);
int feholdexcept(fenv_t *envp);
int fesetenv(const fenv_t *envp);
int feupdateenv(const fenv_t *envp);

#endif /* _MODELSCRIPT_FENV_H */
