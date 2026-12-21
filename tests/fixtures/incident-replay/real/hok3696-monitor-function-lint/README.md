# HOK-3696: valid monitor bash reported as undefined functions

On 2026-12-15 the regex call scan in `tests/check-shell.sh` failed preflight on
correct code, and each failure spent a Ready-remediation attempt. These are the
shapes it misread, reduced from the PRs, plus the case a check must still catch.

| Snippet | Source | Name wrongly reported |
|---------|--------|-----------------------|
| `arithmetic-or.sh` | HOK-3654, PR #1970 | `launch_rc` |
| `case-alternatives.sh` | HOK-3679, PR #1972 | `advanced` |
| `arithmetic-and.sh` | commit `eb20cac7` (2026-08-27) | `streak` |
| `undefined-call.sh` | negative case | must report `no_such_fn` |

`tests/monitor-function-resolution.test.sh` runs each one in its own bash with
the not-found handler from `tests/fakes/lib.sh`.
