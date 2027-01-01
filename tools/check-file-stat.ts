#!/usr/bin/env -S npx tsx
// Guard enforcement for exclusive file-stat reader (HOK-3767).

import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { runGuardCli } from "./lib/source-guard.ts"
import { FILE_STAT_GUARD } from "../shared/lib/file-stat-guard.ts"

const filename = fileURLToPath(import.meta.url)
if (process.argv[1] === filename) runGuardCli(FILE_STAT_GUARD, process.argv[2] ?? join(dirname(filename), ".."))
