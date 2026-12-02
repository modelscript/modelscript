/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <assert.h> — ISO C11 Diagnostics and Assertions.
 */
#ifndef _MODELSCRIPT_ASSERT_H
#define _MODELSCRIPT_ASSERT_H

void __ms_assert_fail(const char *expr, const char *file, int line);

#ifdef NDEBUG
#define assert(expr) ((void)0)
#else
#define assert(expr) ((expr) ? (void)0 : __ms_assert_fail(#expr, "", 0))
#endif

#define static_assert _Static_assert

#endif /* _MODELSCRIPT_ASSERT_H */
