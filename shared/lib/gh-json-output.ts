/**
 * Parse the JSON a `gh … --json` command printed when its stderr was folded
 * into the captured text (`2>&1`). Callers fold stderr so gh's error messages
 * ("no pull requests found", transient network text) can be classified, but
 * gh also writes advisory text to stderr: since December 2026 `gh pr view` on
 * an open PR appends a multi-line "hint: … gh event listen …" block. Folded
 * in, that block made every parse fail, so tend could never verify a PR head
 * and waited out its check deadline on every merge.
 *
 * `--json` output is a single line beginning with `{` or `[`, so the first
 * such line that parses is the payload; anything else is gh's commentary.
 * Throws the original parse error when no line parses, so callers keep their
 * existing error classification.
 */
export function parseGhJsonOutput(raw: string): unknown {
  const text = String(raw);
  try {
    return JSON.parse(text);
  } catch (error) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
      try {
        return JSON.parse(trimmed);
      } catch {
        // Not the payload; keep looking.
      }
    }
    throw error;
  }
}
