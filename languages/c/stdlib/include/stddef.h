/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <stddef.h> — ISO C11 Freestanding Standard Definitions.
 */
#ifndef _MODELSCRIPT_STDDEF_H
#define _MODELSCRIPT_STDDEF_H

#ifndef NULL
#define NULL ((void *)0)
#endif

#ifndef __MODELSCRIPT__
typedef unsigned long size_t;
#endif

typedef long ptrdiff_t;
typedef int wchar_t;
typedef long double max_align_t;

#define offsetof(type, member) ((size_t)&(((type *)0)->member))

#endif /* _MODELSCRIPT_STDDEF_H */
