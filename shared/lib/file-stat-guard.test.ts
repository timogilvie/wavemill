// Guard test for file-stat reader (HOK-3767).
import * as assert from "node:assert"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { runGuardOnString } from "./source-guard"
import { FILE_STAT_GUARD } from "./file-stat-guard"

describe("FILE_STAT_GUARD", () => {
  it("flags bare stat -f in shell code", () => {
    const code = `
      mtime=$(stat -f %m "$file" 2>/dev/null)
    `
    const findings = runGuardOnString(code, "test.sh", FILE_STAT_GUARD)
    assert.ok(findings.length > 0, "should flag bare stat -f")
  })

  it("flags bare stat -c in shell code", () => {
    const code = `
      mtime=$(stat -c %Y "$file" 2>/dev/null)
    `
    const findings = runGuardOnString(code, "test.sh", FILE_STAT_GUARD)
    assert.ok(findings.length > 0, "should flag bare stat -c")
  })

  it("allows stat -f in wavemill-worktree-deps.sh (permission bits)", () => {
    const code = `
      mode=$(stat -f %A "$dir" 2>/dev/null)
    `
    const findings = runGuardOnString(code, "shared/lib/wavemill-worktree-deps.sh", FILE_STAT_GUARD)
    assert.strictEqual(findings.length, 0, "should not flag permission bits in wavemill-worktree-deps.sh")
  })

  it("allows reader usage in file-stat.sh", () => {
    const code = readFileSync("shared/lib/file-stat.sh", "utf-8")
    const findings = runGuardOnString(code, "shared/lib/file-stat.sh", FILE_STAT_GUARD)
    assert.strictEqual(findings.length, 0, "reader itself should not flag")
  })
})
