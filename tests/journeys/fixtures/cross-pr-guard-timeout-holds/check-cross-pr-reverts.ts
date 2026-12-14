import { readFileSync, writeFileSync } from 'node:fs';

const callsFile = process.env.CROSS_PR_GUARD_CALLS!;
let calls = 0;
try { calls = Number(readFileSync(callsFile, 'utf8')); } catch {}
calls += 1;
writeFileSync(callsFile, String(calls));
if (calls <= 3) {
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  process.exit(0);
}
console.log(JSON.stringify({ unacknowledged: [] }));
