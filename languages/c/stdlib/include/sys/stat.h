/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <sys/stat.h> — POSIX.1-2017 File Status and Permissions.
 */
#ifndef _MODELSCRIPT_SYS_STAT_H
#define _MODELSCRIPT_SYS_STAT_H

#include <sys/types.h>

struct stat {
  unsigned long st_dev;
  unsigned long st_ino;
  mode_t st_mode;
  unsigned long st_nlink;
  uid_t st_uid;
  gid_t st_gid;
  off_t st_size;
  time_t st_atime;
  time_t st_mtime;
  time_t st_ctime;
};

#define S_IRUSR 0400
#define S_IWUSR 0200
#define S_IXUSR 0100
#define S_IRWXU 0700

int stat(const char *pathname, struct stat *statbuf);
int fstat(int fd, struct stat *statbuf);
int mkdir(const char *pathname, mode_t mode);
int chmod(const char *pathname, mode_t mode);

#endif /* _MODELSCRIPT_SYS_STAT_H */
