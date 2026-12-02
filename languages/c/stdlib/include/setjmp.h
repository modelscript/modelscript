/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <setjmp.h> — ISO C11 Nonlocal Jumps.
 */
#ifndef _MODELSCRIPT_SETJMP_H
#define _MODELSCRIPT_SETJMP_H

typedef struct __jmp_buf_tag {
  long _regs[8];
} jmp_buf[1];

int setjmp(jmp_buf env);
void longjmp(jmp_buf env, int val);

#endif /* _MODELSCRIPT_SETJMP_H */
