/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <ctype.h> — ISO C11 Character Classification and Mapping.
 */
#ifndef _MODELSCRIPT_CTYPE_H
#define _MODELSCRIPT_CTYPE_H

int isalnum(int c);
int isalpha(int c);
int isblank(int c);
int iscntrl(int c);
int isdigit(int c);
int isgraph(int c);
int islower(int c);
int isprint(int c);
int ispunct(int c);
int isspace(int c);
int isupper(int c);
int isxdigit(int c);
int tolower(int c);
int toupper(int c);

#endif /* _MODELSCRIPT_CTYPE_H */
