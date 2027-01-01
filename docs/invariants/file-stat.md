---
title: File-stat reader
rule: "All mtime/size/birth reads use wavemill_file_mtime/wavemill_file_size/wavemill_file_birth; no bare `stat -f` / `stat -c` calls outside the reader."
guard: tools/check-file-stat.ts
group: ops
---

# File-stat reader

One GNU-first/BSD-fallback reader for file metadata (HOK-3767, HOK-3744):

- **`wavemill_file_mtime`** — epoch mtime, or 0 when unreadable.
- **`wavemill_file_size`** — size in bytes, or 0 when unreadable.
- **`wavemill_file_birth`** — epoch birth time, or 0 when unreadable or unsupported.

## The GNU `-f` footgun

On GNU `stat`, `-f` means `--file-system` (filesystem status report), not a format flag. The BSD `stat -f %m FILE` command misinterprets this on Linux and prints:

```
File: "…" ID: … Namelen: …
```

to stdout, then exits non-zero. An unguarded `stat -f %m FILE || stat -c %Y FILE` chain captures the report text in the caller's variable. Under `set -u`, arithmetic on the text fails.

Each reader function:
1. Tries the GNU format (`%s` mtime, `%W` birth, `%Y` mtime depending on context).
2. Fallbacks to BSD format (`%m`, `%B`, `%z`).
3. Validates with `[[ $out =~ ^[0-9]+$ ]]` before emitting.
4. Returns `0` (the value, not exit code) if both attempts fail.

All callers accept `0` as "unreadable/unsupported" (e.g. birth time on filesystems without birth-time support).

Do not add new `stat -f` / `stat -c` calls outside these three functions. Permission-bit probing in `wavemill-worktree-deps.sh` is a documented exception (reads octal bits, not epoch/size).
