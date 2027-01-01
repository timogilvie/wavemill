// Guard spec for exclusive file-stat reader (HOK-3767).
// Ensures all mtime/size/birth reads use wavemill_file_mtime/size/birth,
// preventing bare stat probes that could leak filesystem reports.

import type { GuardSpec } from "../../tools/lib/source-guard.ts"

export const FILE_STAT_GUARD: GuardSpec = {
  name: "file-stat",
  findingNoun: "bare stat -f/-c call(s) outside the reader",
  invariantPaths: [
    "shared/lib/file-stat.sh",
    "shared/lib/file-stat-guard.ts",
    "tools/check-file-stat.ts", // install-paths: allow guard spec metadata listing
  ],
  patterns: [
    {
      lang: "both",
      name: "bare-stat-probe",
      re: /\bstat\s+-[fc]\b/,
      description: "stat -f or stat -c must use wavemill_file_mtime/size/birth reader",
      excludePaths: ["shared/lib/wavemill-worktree-deps.sh"],
    },
  ],
  suppressionMarker: "allow-file-stat",
  allowlistFile: "tools/file-stat-allowlist.txt",
  invariantDocs: ["docs/invariants/file-stat.md"],
  remediation: [
    "All file mtime/size/birth reads must use the three readers: wavemill_file_mtime, wavemill_file_size, wavemill_file_birth. See docs/invariants/file-stat.md.",
    "These readers probe GNU first, fall back to BSD, validate to integer, and return 0 on failure — preventing the GNU stat -f footgun where -f means --file-system and leaks filesystem reports.",
  ],
}

