// Guard spec for exclusive file-stat reader (HOK-3767).
// Ensures all mtime/size/birth reads use wavemill_file_mtime/size/birth,
// preventing bare stat probes that could leak filesystem reports.

import { GuardSpec } from "./source-guard"

export const FILE_STAT_GUARD: GuardSpec = {
  invariantPaths: [
    "shared/lib/file-stat.sh",
    "shared/lib/file-stat-guard.ts",
    "tools/check-file-stat.ts",
  ],
  patterns: [
    {
      lang: "both",
      re: /\bstat\s+-[fc]\b/,
      description:
        "stat -f or stat -c must use wavemill_file_mtime/size/birth reader",
      severity: "error",
    },
  ],
  excludePaths: ["shared/lib/wavemill-worktree-deps.sh"],
  allowlistFile: "tools/file-stat-allowlist.txt",
  invariantDocs: ["docs/invariants/file-stat.md"],
}
