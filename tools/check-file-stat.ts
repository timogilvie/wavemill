#!/usr/bin/env -S npx tsx
// Guard enforcement for exclusive file-stat reader (HOK-3767).

import { runGuard } from "./lib/source-guard"
import { FILE_STAT_GUARD } from "../shared/lib/file-stat-guard"

runGuard(FILE_STAT_GUARD)
