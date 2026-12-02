/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <dirent.h> — POSIX.1-2017 Format of Directory Entries.
 */
#ifndef _MODELSCRIPT_DIRENT_H
#define _MODELSCRIPT_DIRENT_H

#include <sys/types.h>

struct dirent {
  unsigned long d_ino;
  unsigned char d_type;
  char d_name[256];
};

typedef struct __DIR {
  int _fd;
  long _pos;
} DIR;

#define DT_UNKNOWN 0
#define DT_DIR 4
#define DT_REG 8

DIR *opendir(const char *name);
struct dirent *readdir(DIR *dirp);
int closedir(DIR *dirp);
void rewinddir(DIR *dirp);

#endif /* _MODELSCRIPT_DIRENT_H */
