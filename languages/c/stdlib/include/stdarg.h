/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <stdarg.h> — ISO C11 Freestanding Variable Arguments.
 */
#ifndef _MODELSCRIPT_STDARG_H
#define _MODELSCRIPT_STDARG_H

typedef void *va_list;

#define va_start(ap, last) ((void)((ap) = (void *)&(last)))
#define va_arg(ap, type) (*(type *)(ap))
#define va_end(ap) ((void)((ap) = (void *)0))
#define va_copy(dest, src) ((void)((dest) = (src)))

#endif /* _MODELSCRIPT_STDARG_H */
