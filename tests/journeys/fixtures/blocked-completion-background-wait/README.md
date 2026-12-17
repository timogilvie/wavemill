# Blocked completion waits for owned background work

This journey reuses the production-shaped Claude fake from the idle-background-job journey. The coder ends its turn while a child test process remains active, then writes a valid `.coding-blocked-completion.json` after that child exits.

The shared stage disposition must keep the task waiting without `needs-user` while the child runs, then the mill must launch review without an operator `advance`. The journey uses shared fakes and monitor-tick budgets.
